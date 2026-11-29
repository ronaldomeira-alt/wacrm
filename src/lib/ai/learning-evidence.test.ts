import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

import {
  MAX_LEGACY_REVALIDATION_PER_RUN,
  MIN_VERIFIED_CONVERSATIONS,
  evaluatePropertyGate,
  extractQualifiers,
  factHashFor,
  isCommerciallySensitive,
  loadLegacyPropertyPendingBatch,
  loadPropertyEvidenceCorpus,
  markLegacyRevalidated,
  messageSupport,
  bestSupportingClause,
  propertyGroupKey,
  propertyNameGroupKey,
  readPropertyLearningGateMode,
  resolveGatePropertyIdentity,
  splitClauses,
  type EvidenceConversation,
  type EvidenceCorpus,
} from './learning-evidence'

const ACCOUNT = 'account-1'
const AGENT = 'agent-1'
const OTHER_AGENT = 'agent-2'

// ============================================================
// Fake DB mínimo (mesmas semânticas de filtro do PostgREST usadas aqui).
// ============================================================

function fieldValue(row: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') return (acc as Record<string, unknown>)[key]
    return undefined
  }, row)
}

function fakeDb(seed: Record<string, Record<string, unknown>[]> = {}) {
  const tables: Record<string, Record<string, unknown>[]> = {}
  for (const [k, v] of Object.entries(seed)) tables[k] = [...v]
  let counter = 0
  const rowsFor = (t: string) => (tables[t] ??= [])

  function query(table: string, patch?: Record<string, unknown>) {
    const filters: ((r: Record<string, unknown>) => boolean)[] = []
    const orders: { field: string; ascending: boolean; nullsFirst: boolean }[] = []
    let lim: number | null = null
    const matched = () => {
      let rows = rowsFor(table).filter((r) => filters.every((f) => f(r)))
      const range = (api as { __range?: [number, number] }).__range
      if (range) rows = rows.slice(range[0], range[1] + 1)
      if (orders.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const order of orders) {
            const av = fieldValue(a, order.field)
            const bv = fieldValue(b, order.field)
            if (av == null && bv == null) continue
            if (av == null) return order.nullsFirst ? -1 : 1
            if (bv == null) return order.nullsFirst ? 1 : -1
            if (String(av) !== String(bv)) {
              return String(av) < String(bv) ? (order.ascending ? -1 : 1) : order.ascending ? 1 : -1
            }
          }
          return 0
        })
      }
      if (lim !== null) rows = rows.slice(0, lim)
      if (patch) for (const row of rows) Object.assign(row, patch)
      return rows
    }
    const api: Record<string, unknown> = {
      select() { return api },
      or() { return api },
      eq(f: string, v: unknown) { filters.push((r) => fieldValue(r, f) === v); return api },
      in(f: string, v: unknown[]) { filters.push((r) => v.includes(fieldValue(r, f))); return api },
      order(field: string, opts?: { ascending?: boolean; nullsFirst?: boolean }) {
        orders.push({ field, ascending: opts?.ascending ?? true, nullsFirst: opts?.nullsFirst ?? false })
        return api
      },
      limit(n: number) { lim = n; return api },
      not(field: string, _op: string, value: unknown) {
        filters.push((r) => fieldValue(r, field) !== value)
        return api
      },
      range(from: number, to: number) {
        ;(api as { __range?: [number, number] }).__range = [from, to]
        return api
      },
      maybeSingle() { return Promise.resolve({ data: matched()[0] ?? null, error: null }) },
      single() { const r = matched()[0] ?? null; return Promise.resolve({ data: r, error: r ? null : new Error('nf') }) },
      then(resolve: (v: { data: unknown[]; error: null }) => void) {
        return resolve({ data: matched(), error: null })
      },
    }
    return api
  }

  const from = (table: string) => ({
    select: () => query(table),
    insert: (row: Record<string, unknown>) => {
      rowsFor(table).push({ id: `row-${++counter}`, ...row })
      return Promise.resolve({ data: null, error: null })
    },
    upsert: (row: Record<string, unknown> | Record<string, unknown>[]) => {
      for (const r of Array.isArray(row) ? row : [row]) rowsFor(table).push({ id: `row-${++counter}`, ...r })
      return Promise.resolve({ data: null, error: null })
    },
    update: (patch: Record<string, unknown>) => query(table, patch),
    delete: () => {
      const filters: ((r: Record<string, unknown>) => boolean)[] = []
      const api = {
        eq(f: string, v: unknown) { filters.push((r) => fieldValue(r, f) === v); return api },
        then(resolve: (v: { error: null }) => void) {
          const rows = rowsFor(table)
          const keep = rows.filter((r) => !filters.every((f) => f(r)))
          rows.length = 0
          rows.push(...keep)
          resolve({ error: null })
        },
      }
      return api
    },
  })

  return { db: { from } as unknown as SupabaseClient, tables }
}

function conversation(
  propertyId: string,
  conversationId: string,
  texts: string[],
  agentId = AGENT,
): EvidenceConversation {
  return {
    conversationId,
    propertyId,
    messages: texts.map((text, i) => ({
      id: `${conversationId}-m${i}`,
      conversationId,
      agentId,
      text,
      createdAt: `2026-01-0${i + 1}T10:00:00Z`,
    })),
  }
}

function corpus(byProperty: Record<string, EvidenceConversation[]>, opts: { authors?: boolean } = {}): EvidenceCorpus {
  const profiles = opts.authors === false ? [] : [{ userId: AGENT, fullName: 'Ronaldo' }]
  return {
    byProperty: new Map(Object.entries(byProperty)),
    profiles,
    hasProfiles: profiles.length > 0,
  }
}

const FACT = 'O empreendimento tem piscina aquecida.'

// ============================================================
// Matcher determinístico
// ============================================================

describe('messageSupport (janela de cláusula, D1)', () => {
  it('sustenta um fato numa descrição longa de condomínio', () => {
    expect(
      messageSupport('Condomínio com piscina aquecida, academia, salão de festas e portaria 24h.', FACT),
    ).toBe('supports')
  })

  it('sustenta quando a cláusula do fato está entre outros atributos', () => {
    expect(
      messageSupport('Apartamento com piscina aquecida, 3 quartos, 2 suítes, 84 m² privativos.', FACT),
    ).toBe('supports')
  })

  it('NÃO sustenta tokens espalhados em cláusulas contrastantes', () => {
    expect(messageSupport('A piscina é pequena, mas a sauna é aquecida.', FACT)).toBeNull()
  })

  it('trata plural/singular e numeral escrito como apoio', () => {
    expect(messageSupport('Tem 3 quartos e tres suites.', 'Tem três quartos e 3 suítes.')).toBe('supports')
  })

  it('singulariza plurais irregulares (andares/andar, suítes/suíte)', () => {
    expect(messageSupport('O prédio tem 12 andar.', 'Tem 12 andares.')).toBe('supports')
    expect(messageSupport('Tem 2 suite.', 'Tem 2 suítes.')).toBe('supports')
    expect(messageSupport('O hotel tem 3 andar.', 'Tem 3 andares.')).toBe('supports')
  })

  it('usa classifyRelation como guarda de conflito depois da cláusula', () => {
    // todos os números aparecem, cobertura 1.0, mas a ordem/valor do
    // atributo diverge: 3 quartos e 2 suítes vs 2 quartos e 3 suítes.
    expect(messageSupport('Tem 3 quartos e 2 suítes.', 'Tem 2 quartos e 3 suítes.')).toBe('contradicts')
  })

  it('exige todos os números do fato', () => {
    expect(messageSupport('Tem 2 quartos.', 'Tem 3 quartos.')).toBeNull()
    expect(messageSupport('Tem 3 quartos.', 'Tem 3 quartos.')).toBe('supports')
  })

  it('não conta pergunta', () => {
    expect(messageSupport('Tem piscina aquecida?', FACT)).toBeNull()
  })

  it('não conta fala relatada do cliente', () => {
    expect(messageSupport('O cliente perguntou se tem piscina aquecida.', FACT)).toBeNull()
    expect(messageSupport('Ele falou que o condomínio tem piscina aquecida.', FACT)).toBeNull()
  })

  it('negação só conflita quando está na cláusula do fato (B1)', () => {
    expect(messageSupport('Tem piscina? Não.', 'Tem piscina.')).toBe('contradicts')
    expect(messageSupport('Não tem piscina aquecida.', FACT)).toBe('contradicts')
    // negação de outro assunto não contamina o fato
    expect(messageSupport('Não tem vaga, mas a piscina é aquecida.', FACT)).toBe('supports')
    expect(messageSupport('Não consegui falar com ele, mas a piscina é aquecida.', FACT)).toBe('supports')
    expect(messageSupport('Tem piscina aquecida. Não é coberta.', FACT)).toBe('supports')
    // falso negativo conhecido, registrado na calibração
    expect(messageSupport('Sem dúvida tem piscina aquecida.', FACT)).toBe('contradicts')
  })

  it('resposta negativa conflita; incerteza e pergunta de outro assunto não', () => {
    expect(messageSupport('Tem piscina? Sim.', FACT)).toBeNull()
    expect(messageSupport('Tem piscina aquecida?', FACT)).toBeNull()
    expect(messageSupport('Tem piscina? Não.', 'Tem piscina.')).toBe('contradicts')
    expect(messageSupport('Tem piscina aquecida? Não, só academia.', FACT)).toBe('contradicts')
    expect(messageSupport('Tem piscina aquecida? Não sei.', FACT)).toBeNull()
    expect(messageSupport('Tem piscina aquecida? Não lembro.', FACT)).toBeNull()
    expect(messageSupport('Tem piscina aquecida? Sim, todas.', FACT)).toBeNull()
    expect(messageSupport('Você viu o contrato? Não chegou ainda.', FACT)).toBeNull()
  })

  it('cláusula comercial não é evidência nem frase gravável (B2)', () => {
    expect(messageSupport('Tem 3 quartos por R$ 250 mil.', 'Tem 3 quartos.')).toBeNull()
    expect(messageSupport('Tem 3 quartos por 250 mil.', 'Tem 3 quartos.')).toBeNull()
    expect(messageSupport('Tem 3 quartos à vista.', 'Tem 3 quartos.')).toBeNull()
    expect(bestSupportingClause('Tem 3 quartos por R$ 250 mil.', 'Tem 3 quartos.')).toBeNull()
    expect(messageSupport('Tem 3 quartos.', 'Tem 3 quartos.')).toBe('supports')
  })

  it('fala relatada em forma de dúvida não conta (B3)', () => {
    expect(messageSupport('O cliente quer saber se tem piscina aquecida.', FACT)).toBeNull()
    expect(messageSupport('Gostaria de saber se tem piscina aquecida.', FACT)).toBeNull()
    expect(messageSupport('Me diz se tem piscina aquecida.', FACT)).toBeNull()
    expect(messageSupport('Sabe se tem piscina aquecida?', FACT)).toBeNull()
    expect(messageSupport('Cliente perguntou do condomínio.', FACT)).toBeNull()
  })

  it('qualificador não pode ser descartado', () => {
    const fact = 'Tem piscina aquecida.'
    const source = 'A piscina é aquecida só nas duplex.'
    // cobertura ok, mas o limitador da fonte não aparece no fato
    expect(messageSupport(source, fact)).toBeNull()
    expect(messageSupport(source, 'Tem piscina aquecida só nas duplex.')).toBe('supports')
  })

  it('extrai os qualificadores canônicos', () => {
    expect(Array.from(extractQualifiers('A partir de 3 quartos, até 4 suítes'))).toEqual(
      expect.arrayContaining(['minimo', 'maximo']),
    )
  })

  it('a frase verificada é a cláusula que sustenta, não a mensagem inteira', () => {
    expect(bestSupportingClause('Condomínio com piscina aquecida, academia e salão.', FACT)).toBe(
      'Condomínio com piscina aquecida',
    )
    expect(bestSupportingClause('A piscina é pequena, mas a sauna é aquecida.', FACT)).toBeNull()
  })

  it('quebra cláusulas por pontuação e contraste', () => {
    expect(splitClauses('Piscina aquecida, academia; mas sauna seca.')).toEqual([
      'piscina aquecida',
      'academia',
      'sauna seca',
    ])
  })
})

describe('guarda comercial', () => {
  it.each([
    'O valor é R$ 250 mil.',
    'Tem desconto de 5%.',
    'Restam últimas unidades.',
    'Aceita entrada facilitada e financiamento.',
    'Unidade 502 está disponível.',
  ])('bloqueia dado comercial: %s', (info) => {
    expect(isCommerciallySensitive(info)).toBe(true)
  })

  it('não bloqueia conhecimento estável', () => {
    expect(isCommerciallySensitive('O condomínio tem piscina aquecida e academia.')).toBe(false)
  })

  it('bloqueia R$ mesmo com símbolo (regressão da QA)', () => {
    expect(isCommerciallySensitive('R$ 250 mil')).toBe(true)
    expect(isCommerciallySensitive('O apartamento sai por R$ 250 mil.')).toBe(true)
    expect(isCommerciallySensitive('R$250.000')).toBe(true)
    expect(isCommerciallySensitive('R$ 500')).toBe(true)
    expect(isCommerciallySensitive('10% de desconto')).toBe(true)
    expect(isCommerciallySensitive('250 mil')).toBe(true)
    expect(isCommerciallySensitive('À vista por 200 mil')).toBe(true)
    expect(isCommerciallySensitive('Aceita proposta')).toBe(true)
  })

  it('pega preço sem "reais" e condições comuns (B2)', () => {
    expect(isCommerciallySensitive('O imóvel sai por 250 mil')).toBe(true)
    expect(isCommerciallySensitive('Aceita a partir de 250 mil')).toBe(true)
    expect(isCommerciallySensitive('À vista por 200 mil')).toBe(true)
    expect(isCommerciallySensitive('Aceita proposta')).toBe(true)
    expect(isCommerciallySensitive('Valor negociável')).toBe(true)
  })

  it('não confunde número solto de apartamento com 5xx/erro', () => {
    expect(isCommerciallySensitive('Apartamento 502 no Bessa tem varanda.')).toBe(false)
  })
})

// ============================================================
// Identidade estrita
// ============================================================

describe('resolveGatePropertyIdentity', () => {
  const properties = [
    { id: 'prop-sm', name: 'Santa Maria' },
    { id: 'prop-lp', name: 'Live Park' },
    { id: 'prop-avant', name: 'Avant Home' },
  ]

  it('resolve por property_name exato para um único imóvel da conta', async () => {
    const { db } = fakeDb({ properties: properties.map((p) => ({ ...p, account_id: ACCOUNT })) })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'Fato qualquer.', 'Live Park')).toEqual({
      kind: 'resolved',
      propertyId: 'prop-lp',
    })
  })

  it('duplicidade de nome dentro da conta é ambiguous', async () => {
    const { db } = fakeDb({
      properties: [
        { id: 'p1', name: 'Live Park', account_id: ACCOUNT },
        { id: 'p2', name: 'Live Park', account_id: ACCOUNT },
      ],
    })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'Fato.', 'Live Park')).toEqual({
      kind: 'ambiguous',
      candidates: ['p1', 'p2'],
    })
  })

  it('nome de bairro/característica não resolve identidade', async () => {
    const { db } = fakeDb({ properties: properties.map((p) => ({ ...p, account_id: ACCOUNT })) })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'Apartamento no Bessa com vista mar.')).toEqual({
      kind: 'no_match',
    })
  })

  it('nome de imóvel citado no info resolve por token inteiro', async () => {
    const { db } = fakeDb({ properties: properties.map((p) => ({ ...p, account_id: ACCOUNT })) })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'O Santa Maria tem piscina.')).toEqual({
      kind: 'resolved',
      propertyId: 'prop-sm',
    })
  })

  it('nome genérico de um token não resolve por menção', async () => {
    const { db } = fakeDb({
      properties: [{ id: 'p-park', name: 'Park', account_id: ACCOUNT }],
    })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'O Park fica perto.')).toEqual({ kind: 'no_match' })
  })

  it('info citando dois imóveis é ambiguous (conferência cruzada)', async () => {
    const { db } = fakeDb({ properties: properties.map((p) => ({ ...p, account_id: ACCOUNT })) })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'Live Park e Santa Maria.', 'Live Park')).toEqual({
      kind: 'ambiguous',
      candidates: ['prop-lp', 'prop-sm'],
    })
  })

  it('isola a consulta por conta', async () => {
    const { db } = fakeDb({
      properties: [
        { id: 'p-a', name: 'Live Park', account_id: 'other-account' },
      ],
    })
    expect(await resolveGatePropertyIdentity(db, ACCOUNT, 'Fato.', 'Live Park')).toEqual({ kind: 'no_match' })
  })
})

// ============================================================
// Decisão do gate (matriz A1–A33)
// ============================================================

describe('evaluatePropertyGate', () => {
  const resolved = { kind: 'resolved' as const, propertyId: 'prop-lp' }

  it('A5: 3 conversas vinculadas, autoria confirmada e suporte aprovam', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['A piscina é aquecida.']),
          conversation('prop-lp', 'c2', ['Condomínio com piscina aquecida e academia.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida, portaria 24h.']),
        ],
      }),
    })
    expect(result.decision).toBe('auto_approved')
    expect(result.distinctConversations).toBe(MIN_VERIFIED_CONVERSATIONS)
    expect(result.evidence.filter((e) => e.support === 'supports')).toHaveLength(3)
    expect(result.verifiedSentences).toHaveLength(3)
  })

  it('A3/A4: 2 conversas não aprovam; repetição na mesma conversa conta 1', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['A piscina é aquecida.', 'Tem piscina aquecida.', 'Piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('insufficient_evidence:2')
    expect(result.distinctConversations).toBe(2)
  })

  it('A7: contradição mantém pendente por conflict', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina, mas não é aquecida.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('conflict')
  })

  it('B1: negação de outro assunto em uma conversa não impede a aprovação', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['A piscina é aquecida.']),
          conversation('prop-lp', 'c2', ['Condomínio com piscina aquecida e academia.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c4', ['Não consegui falar com ele ontem.']),
        ],
      }),
    })
    expect(result.decision).toBe('auto_approved')
    expect(result.reason).toBe('verified_in_3_conversations')
  })

  it('QA: info com "R$ 250 mil" em 3 conversas vinculadas NÃO aprova', () => {
    const info = 'O apartamento sai por R$ 250 mil.'
    const result = evaluatePropertyGate({
      info,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', [info]),
          conversation('prop-lp', 'c2', [info]),
          conversation('prop-lp', 'c3', [info]),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('commercial_sensitive')
    expect(result.verifiedSentences).toHaveLength(0)
  })

  it('B2: preço na cláusula impede a aprovação e não vira frase gravada', () => {
    const result = evaluatePropertyGate({
      info: 'Tem 3 quartos.',
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem 3 quartos por R$ 250 mil.']),
          conversation('prop-lp', 'c2', ['Tem 3 quartos por 250 mil.']),
          conversation('prop-lp', 'c3', ['Tem 3 quartos à vista.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('insufficient_evidence:0')
    expect(result.verifiedSentences).toHaveLength(0)
  })

  it('A8: dado comercial permanece pendente mesmo com 3 conversas', () => {
    const result = evaluatePropertyGate({
      info: 'O valor é R$ 250 mil e tem desconto.',
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['O valor é R$ 250 mil.']),
          conversation('prop-lp', 'c2', ['Tem desconto.']),
          conversation('prop-lp', 'c3', ['O valor é R$ 250 mil com desconto.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('commercial_sensitive')
  })

  it('identidade ambígua nunca aprova', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: { kind: 'ambiguous', candidates: ['a', 'b'] },
      corpus: corpus({}),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('identity_ambiguous')
  })

  it('M1: conta com profiles mas sem mensagem confirmada no imóvel → insufficient_evidence:0', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({}),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('insufficient_evidence:0')
  })

  it('A23: conta sem profiles/autoria confirmável não aprova', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus(
        {
          'prop-lp': [
            conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
            conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
            conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
          ],
        },
        { authors: false },
      ),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('no_confirmed_authors')
  })

  it('shadow calcula a prova mas não aprova', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      mode: 'shadow',
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('gate_shadow')
    expect(result.distinctConversations).toBe(3)
  })

  it('off não volta ao comportamento antigo', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      mode: 'off',
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('gate_off')
  })

  it('A10: evidência acumula entre rodadas (2 → 3 conversas)', () => {
    const first = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(first.reason).toBe('insufficient_evidence:2')
    const second = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c2', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
        ],
      }),
    })
    expect(second.decision).toBe('auto_approved')
  })

  it('A6a: o mesmo fato em dois imóveis não se mistura', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: { kind: 'resolved', propertyId: 'prop-a' },
      corpus: corpus({
        'prop-a': [conversation('prop-a', 'c1', ['Tem piscina aquecida.'])],
        'prop-b': [
          conversation('prop-b', 'c2', ['Tem piscina aquecida.']),
          conversation('prop-b', 'c3', ['Tem piscina aquecida.']),
          conversation('prop-b', 'c4', ['Tem piscina aquecida.']),
        ],
      }),
    })
    // só as conversas do imóvel resolvido contam
    expect(result.distinctConversations).toBe(1)
    expect(result.decision).toBe('kept_pending')
  })

  it('A13: não há evidência cruzada entre contas (corpus é por conta)', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({}),
    })
    expect(result.distinctConversations).toBe(0)
  })

  it('A18/A19/A20: pergunta/relato não contam; negação contamina a conversa', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Tem piscina aquecida?']),
          conversation('prop-lp', 'c2', ['O cliente perguntou se tem piscina aquecida.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida.']),
          conversation('prop-lp', 'c4', ['Tem piscina aquecida? Não, só academia.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    // A20: a resposta negativa sobre o mesmo fato conflita
    expect(result.reason).toBe('conflict')
    expect(result.distinctConversations).toBe(1)
  })

  it('pergunta-resposta negativa em 1 de 4 conversas impede a aprovação', () => {
    const result = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['A piscina é aquecida.']),
          conversation('prop-lp', 'c2', ['Condomínio com piscina aquecida e academia.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida em todas as unidades.']),
          conversation('prop-lp', 'c4', ['Tem piscina aquecida? Não, só academia.']),
        ],
      }),
    })
    expect(result.decision).toBe('kept_pending')
    expect(result.reason).toBe('conflict')
  })

  it('A30/A31 pela decisão completa', () => {
    const ok = evaluatePropertyGate({
      info: FACT,
      identity: resolved,
      corpus: corpus({
        'prop-lp': [
          conversation('prop-lp', 'c1', ['Condomínio com piscina aquecida, academia e salão de festas.']),
          conversation('prop-lp', 'c2', ['Apartamento com piscina aquecida, 3 quartos.']),
          conversation('prop-lp', 'c3', ['Tem piscina aquecida e portaria 24h.']),
        ],
      }),
    })
    expect(ok.decision).toBe('auto_approved')
  })
})

describe('modo do kill switch', () => {
  it('padrão on; shadow/off reconhecidos; desconhecido falha fechado', () => {
    expect(readPropertyLearningGateMode({})).toBe('on')
    expect(readPropertyLearningGateMode({ PROPERTY_LEARNING_AUTO_APPROVAL: 'on' })).toBe('on')
    expect(readPropertyLearningGateMode({ PROPERTY_LEARNING_AUTO_APPROVAL: 'shadow' })).toBe('shadow')
    expect(readPropertyLearningGateMode({ PROPERTY_LEARNING_AUTO_APPROVAL: 'off' })).toBe('off')
    expect(readPropertyLearningGateMode({ PROPERTY_LEARNING_AUTO_APPROVAL: 'qualquer' })).toBe('off')
  })
})

// ============================================================
// Corpus: quem conta como evidência
// ============================================================

describe('loadPropertyEvidenceCorpus', () => {
  function messageRow(overrides: Record<string, unknown>) {
    return {
      id: 'm1',
      conversation_id: 'c1',
      sender_type: 'agent',
      sender_id: AGENT,
      content_type: 'text',
      content_text: 'Tem piscina aquecida.',
      transcript_text: null,
      created_at: '2026-01-01T10:00:00Z',
      conversations: { account_id: ACCOUNT, property_id: 'prop-lp' },
      ...overrides,
    }
  }

  it('A1/A2: cliente e Clara não entram; agente sem profile não entra; conversa sem property_id não entra', async () => {
    const { db } = fakeDb({
      profiles: [{ account_id: ACCOUNT, user_id: AGENT, full_name: 'Ronaldo' }],
      messages: [
        messageRow({ id: 'customer', sender_type: 'customer', sender_id: null }),
        messageRow({ id: 'bot', sender_type: 'bot', sender_id: null }),
        messageRow({ id: 'unconfirmed', sender_id: OTHER_AGENT }),
        messageRow({ id: 'unlinked', conversations: { account_id: ACCOUNT, property_id: null } }),
        messageRow({ id: 'ok' }),
      ],
    })
    const result = await loadPropertyEvidenceCorpus(db, ACCOUNT)
    const conversations = result.byProperty.get('prop-lp') ?? []
    expect(conversations).toHaveLength(1)
    expect(conversations[0].messages.map((m) => m.id)).toEqual(['ok'])
    expect(result.hasProfiles).toBe(true)
  })

  it('pagina o corpus inteiro (sem teto fixo) e filtra conversas sem property_id no banco', async () => {
    const total = 1001
    const messages = Array.from({ length: total }, (_, i) => messageRow({
      id: `m-${String(i).padStart(4, '0')}`,
      conversation_id: `c-${i}`,
      content_text: 'Tem piscina aquecida.',
      created_at: `2026-01-01T00:00:${String(i % 60).padStart(2, '0')}Z`,
    }))
    messages.push(messageRow({ id: 'sem-vinculo', conversation_id: 'c-x', conversations: { account_id: ACCOUNT, property_id: null } }))
    const { db } = fakeDb({
      profiles: [{ account_id: ACCOUNT, user_id: AGENT, full_name: 'Ronaldo' }],
      messages,
    })
    const result = await loadPropertyEvidenceCorpus(db, ACCOUNT)
    const conversations = result.byProperty.get('prop-lp') ?? []
    const loaded = conversations.reduce((acc, c) => acc + c.messages.length, 0)
    expect(loaded).toBe(total)
  })

  it('conta sem profiles não tem autoria confirmável', async () => {
    const { db } = fakeDb({
      profiles: [],
      messages: [messageRow({})],
    })
    const result = await loadPropertyEvidenceCorpus(db, ACCOUNT)
    expect(result.hasProfiles).toBe(false)
    expect(result.byProperty.size).toBe(0)
  })
})

// ============================================================
// Chave estável + fila legada + cursor (A9, A25, A32)
// ============================================================

describe('chave de agrupamento por imóvel (D2)', () => {
  it('id e nome convergem quando o id é resolvido', () => {
    const byId = propertyGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_fact',
      propertyId: 'prop-lp',
      propertyName: 'Live Park',
      title: 'Tem piscina.',
    })
    expect(byId).toContain('id:prop-lp')
  })

  it('nome normalizado separa alvos diferentes do mesmo título', () => {
    const a = propertyGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_fact',
      propertyId: null,
      propertyName: 'Live Park',
      title: 'Tem piscina.',
    })
    const b = propertyGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_fact',
      propertyId: null,
      propertyName: 'Santa Maria',
      title: 'Tem piscina.',
    })
    expect(a).not.toBe(b)
    expect(propertyNameGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_fact',
      propertyName: 'Live Park',
      title: 'Tem piscina.',
    })).toBe(a)
  })

  it('título idêntico em tipos diferentes não agrupa', () => {
    const fact = propertyGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_fact',
      propertyId: 'p',
      propertyName: null,
      title: 'Tem piscina.',
    })
    const subjective = propertyGroupKey({
      accountId: ACCOUNT,
      scope: 'property',
      knowledgeType: 'property_subjective',
      propertyId: 'p',
      propertyName: null,
      title: 'Tem piscina.',
    })
    expect(fact).not.toBe(subjective)
  })
})

describe('fila legada (cursor próprio)', () => {
  function suggestion(id: string, createdAt: string, revalidated: string | null, type = 'property_fact') {
    return {
      id,
      account_id: ACCOUNT,
      category: 'learning',
      status: 'pending',
      title: `fato ${id}`,
      created_at: createdAt,
      last_learning_revalidated_at: revalidated,
      payload: { type, scope: 'property', info: 'Tem piscina aquecida.', occurrence_count: 6 },
    }
  }

  it('A9: occurrence_count antigo não é prova — não há promoção sem mensagem', async () => {
    const { db } = fakeDb({
      ai_suggestions: [suggestion('s1', '2026-01-01T00:00:00Z', null)],
    })
    const batch = await loadLegacyPropertyPendingBatch(db, ACCOUNT)
    expect(batch).toHaveLength(1)
    // a decisão sobre esse registro é feita pelo gate (sem corpus → 0 conversas)
    const gate = evaluatePropertyGate({
      info: batch[0].payload.info as string,
      identity: { kind: 'resolved', propertyId: 'prop-lp' },
      corpus: corpus({}),
    })
    expect(gate.decision).toBe('kept_pending')
    expect(gate.reason).toBe('insufficient_evidence:0')
  })

  it('A25: ordena por cursor nulo/mais antigo e limita a 25 por rodada', async () => {
    const rows = Array.from({ length: 30 }, (_, i) =>
      suggestion(`s${i}`, `2026-01-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`, i === 0 ? '2026-02-01T00:00:00Z' : null),
    )
    const { db } = fakeDb({ ai_suggestions: rows })
    const batch = await loadLegacyPropertyPendingBatch(db, ACCOUNT)
    expect(batch).toHaveLength(MAX_LEGACY_REVALIDATION_PER_RUN)
    // a linha já revalidada (cursor preenchido) fica para as próximas
    // rodadas — as 25 mais antigas sem cursor vêm primeiro
    expect(batch.some((r) => r.id === 's0')).toBe(false)
  })

  it('marca a tentativa mesmo quando não aprova', async () => {
    const { db, tables } = fakeDb({
      ai_suggestions: [suggestion('s1', '2026-01-01T00:00:00Z', null)],
    })
    await markLegacyRevalidated(db, ACCOUNT, 's1')
    expect(tables.ai_suggestions[0].last_learning_revalidated_at).toBeTruthy()
  })

  it('ignora pendências que não são de imóvel', async () => {
    const { db } = fakeDb({
      ai_suggestions: [suggestion('s1', '2026-01-01T00:00:00Z', null, 'business_rule')],
    })
    // scope property só está no payload; o tipo genérico sem scope de imóvel
    // continua entrando porque o payload declara scope='property'
    expect(await loadLegacyPropertyPendingBatch(db, ACCOUNT)).toHaveLength(1)

    const { db: db2 } = fakeDb({
      ai_suggestions: [
        { ...suggestion('s2', '2026-01-01T00:00:00Z', null, 'business_rule'), payload: { type: 'business_rule', scope: 'global' } },
      ],
    })
    expect(await loadLegacyPropertyPendingBatch(db2, ACCOUNT)).toHaveLength(0)
  })
})

describe('hash do fato', () => {
  it('muda quando o info muda e é estável para o mesmo texto', () => {
    expect(factHashFor('Tem piscina aquecida.')).toBe(factHashFor('Tem piscina aquecida.'))
    expect(factHashFor('Tem piscina aquecida.')).not.toBe(factHashFor('Tem piscina. '))
  })
})
