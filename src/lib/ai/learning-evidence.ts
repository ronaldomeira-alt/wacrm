import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'

import { effectiveMessageText } from './message-text'
import { classifyRelation } from './memory-consolidation'
import { normalizeForMatch } from './property-identity'

// ============================================================
// DEM-008 — Gate determinístico de conhecimento de empreendimento.
//
// A IA propõe o fato; este módulo é quem prova. Nada aqui confia em
// `occurrence_count`, `confidence`, `is_isolated` ou em citação do modelo:
// a prova é o scan das mensagens originais da equipe humana, em conversas
// explicitamente vinculadas ao mesmo `property_id`, contando conversas
// distintas (nunca repetições dentro da mesma conversa).
//
// Fail-closed por construção: qualquer ambiguidade (identidade, autoria,
// negação, qualificador, divergência) mantém a pendência para revisão
// humana. `learning-evidence.test.ts` cobre a matriz do plano/QA.
// ============================================================

/** Conversas distintas com a mesma informação que autorizam a aprovação
 *  automática — nunca `occurrence_count` da IA. */
export const MIN_VERIFIED_CONVERSATIONS = 3

/** Teto de revalidação da fila legada por conta/rodada (cursor próprio). */
export const MAX_LEGACY_REVALIDATION_PER_RUN = 25

export type PropertyGateMode = 'on' | 'shadow' | 'off'

/** Lido em runtime a cada rodada — `off` não restaura o comportamento
 *  antigo (aprovar por recorrência da IA); apenas desliga o gate. */
export function readPropertyLearningGateMode(
  env: Record<string, string | undefined> = process.env,
): PropertyGateMode {
  const raw = (env.PROPERTY_LEARNING_AUTO_APPROVAL ?? '').trim().toLowerCase()
  if (raw === 'shadow') return 'shadow'
  if (raw === 'off') return 'off'
  if (raw === 'on' || !raw) return 'on'
  // Valor desconhecido falha fechado.
  return 'off'
}

// ------------------------------------------------------------
// Normalização / matcher determinístico
// ------------------------------------------------------------

const STOPWORDS = new Set([
  'a', 'o', 'as', 'os', 'de', 'da', 'do', 'das', 'dos', 'em', 'no', 'na',
  'nos', 'nas', 'com', 'para', 'por', 'e', 'que', 'se', 'ao', 'aos', 'um',
  'uma', 'uns', 'umas', 'tem', 'temos', 'sao', 'ser', 'esta', 'estao', 'foi',
  'mais', 'como', 'tambem', 'ja', 'muito', 'bem', 'pelo', 'pela',
])

/** Termos meta do fato/anúncio que nunca provam conteúdo por si. */
const META_TERMS = new Set([
  'empreendimento', 'anuncio', 'imovel', 'produto', 'equipe', 'corretor',
  'corretora', 'opcao', 'opcoes', 'unidade', 'unidades', 'apartamento',
  'apartamentos', 'condominio', 'condominios', 'residencial', 'edificio',
  'predio', 'casa', 'casas', 'projeto', 'planta', 'plantas',
])

/** Meta-verbos: aparecem no fato autoral do modelo e não no WhatsApp. */
const META_VERBS = new Set([
  'conta', 'contam', 'possui', 'possuem', 'dispoe', 'dispoem', 'oferta',
  'ofertam', 'oferece', 'oferecem', 'fica', 'ficam', 'localiza', 'localizam',
  'apresentado', 'apresentada', 'apresenta', 'localizado', 'localizada',
  'situado', 'situada', 'disponibiliza', 'disponibilizam', 'garante',
  'garantem', 'inclui', 'incluem', 'oferecendo',
])

const NEGATION_TOKENS = new Set(['nao', 'nunca', 'sem', 'nem', 'falta', 'faltam'])
const NEGATION_PHRASES = ['deixou de', 'deixaram de', 'nao tem', 'nao possui', 'nao ha']

const QUESTION_PATTERNS = [
  'sera que',
  'voces tem',
  'voce tem',
  'voces possuem',
  'tem como',
  'consigo',
  'quer saber',
  'querem saber',
  'gostaria de saber',
  'gostariam de saber',
  'sabe se',
  'sabem se',
  'me diz se',
  'me diga se',
  'me diz',
  'me diga',
  'quer entender',
  'querem entender',
  'perguntou se',
  'me perguntou',
  'o cliente perguntou',
  'a cliente perguntou',
  'cliente perguntou',
  'ele perguntou',
  'ela perguntou',
  'o cliente disse',
  'a cliente disse',
  'ele falou',
  'ela falou',
  'cliente pediu',
  'o cliente pediu',
  'a cliente pediu',
]

/** Qualificadores canônicos: um fato mais amplo que a fonte nunca aprova. */
const QUALIFIER_PATTERNS: { canonical: string; re: RegExp }[] = [
  { canonical: 'restricao', re: /\b(so|somente|apenas|exclusivamente)\b/g },
  { canonical: 'excecao', re: /\b(exceto|exceto para|menos)\b/g },
  { canonical: 'minimo', re: /\b(a partir de|minimo|acima de|no minimo)\b/g },
  { canonical: 'maximo', re: /\b(ate|maximo|abaixo de|no maximo)\b/g },
  { canonical: 'incluso', re: /\b(incluso|inclusa|inclusos|inclusas|incluido|incluida)\b/g },
]

const WRITTEN_NUMBERS: Record<string, number> = {
  um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6,
  sete: 7, oito: 8, nove: 9, dez: 10, onze: 11, doze: 12, treze: 13,
  quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezassete: 17,
  dezessete: 17, dezoito: 18, dezenove: 19, vinte: 20, trinta: 30,
  quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70, oitenta: 80,
  noventa: 90, cem: 100, cento: 100, duzentos: 200, duzentas: 200,
  trezentos: 300, trezentas: 300, quatrocentos: 400, quatrocentas: 400,
  quinhentos: 500, quinhentas: 500, seiscentos: 600, seiscentas: 600,
  setecentos: 700, setecentas: 700, oitocentos: 800, oitocentas: 800,
  novecentos: 900, novecentas: 900, mil: 1000, milhao: 1000000,
  milhoes: 1000000,
}

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

/** Lowercase, sem acento, pontuação → espaço. */
function normalize(raw: string): string {
  return stripAccents(raw.toLowerCase())
    .replace(/m²/g, ' m2 ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Numerais escritos → dígito, inclusive "250 mil" → 250000 e
 *  "1,5 milhão" → 1500000. Usado só para comparar números. */
function normalizeNumbers(raw: string): string {
  let out = ` ${normalize(raw)} `
  out = out.replace(/(\d+(?:[.,]\d+)?)\s+milhoes?\b/g, (_m, n: string) => {
    const value = Number(n.replace(',', '.')) * 1000000
    return ` ${Math.round(value)} `
  })
  out = out.replace(/(\d+(?:[.,]\d+)?)\s+mil\b/g, (_m, n: string) => {
    const value = Number(n.replace(',', '.')) * 1000
    return ` ${Math.round(value)} `
  })
  out = out.replace(/\b([a-z]+)\b/g, (token) => {
    const value = WRITTEN_NUMBERS[token]
    return value === undefined ? token : ` ${value} `
  })
  return out.replace(/\s+/g, ' ').trim()
}

const NUMBER_PATTERN = /\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+,\d+|\d+\.\d+|\d+/g

function parseBrazilianNumber(token: string): number {
  const hasComma = token.includes(',')
  const hasDot = token.includes('.')
  if (hasComma && hasDot) return Number(token.replace(/\./g, '').replace(',', '.'))
  if (hasComma) return Number(token.replace(',', '.'))
  if (hasDot) {
    const parts = token.split('.')
    const isThousandsGrouping = parts.length > 2 || parts[parts.length - 1].length === 3
    return isThousandsGrouping ? Number(token.replace(/\./g, '')) : Number(token)
  }
  return Number(token)
}

export function extractFactNumbers(raw: string): number[] {
  const matches = normalizeNumbers(raw).match(NUMBER_PATTERN)
  return matches ? matches.map(parseBrazilianNumber).filter((n) => Number.isFinite(n)) : []
}

/** `numbersClose` reimplementado aqui (mesma tolerância de
 *  memory-consolidation) para o matcher não depender de export interno. */
export function numbersClose(a: number, b: number): boolean {
  const diff = Math.abs(a - b)
  const tolerance = Math.min(3, Math.max(0.5, 0.08 * Math.max(a, b)))
  return diff <= tolerance
}

/** Plurais irregulares comuns que a regra do "s" final não reduz
 *  corretamente ("andares"→"andare", "hoteis"→"hotei"). */
const IRREGULAR_PLURALS: Record<string, string> = {
  andares: 'andar',
  suites: 'suite',
  paineis: 'painel',
  hoteis: 'hotel',
  moveis: 'movel',
  variaveis: 'variavel',
  possiveis: 'possivel',
}

function singularize(token: string): string {
  const irregular = IRREGULAR_PLURALS[token]
  if (irregular) return irregular
  if (token.length > 3 && token.endsWith('s')) return token.slice(0, -1)
  return token
}

function contentTokens(raw: string): Set<string> {
  const tokens = normalizeNumbers(raw)
    .split(' ')
    .filter(Boolean)
    // número puro nunca é token de conteúdo — é conferido separadamente.
    .filter((t) => !/^\d+([.,]\d+)?$/.test(t))
    .map(singularize)
    .filter((t) => t.length > 1)
    .filter((t) => !STOPWORDS.has(t) && !META_TERMS.has(t) && !META_VERBS.has(t))
  return new Set(tokens)
}

/** Quebra em cláusulas por pontuação e conjunções de contraste. A
 *  conjunção entra como delimitador — "piscina pequena, mas sauna
 *  aquecida" vira duas cláusulas independentes. */
export function splitClauses(raw: string): string[] {
  return stripAccents(raw.toLowerCase())
    .split(/[.,;:!?()\[\]"]+|\b(?:mas|porem|contudo|entretanto|todavia)\b/g)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

/** Mesma quebra, preservando a grafia original — usada para gravar a
 *  frase verificada literalmente no caminho automático. */
export function splitClausesRaw(raw: string): string[] {
  return raw
    .split(/[.,;:!?()\[\]"]+|\b(?:mas|porém|contudo|entretanto|todavia)\b/gi)
    .map((c) => c.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
}

function hasNegation(raw: string): boolean {
  const normalized = ` ${normalize(raw)} `
  if (NEGATION_PHRASES.some((p) => normalized.includes(` ${normalize(p)} `))) return true
  return normalized
    .split(' ')
    .filter(Boolean)
    .some((t) => NEGATION_TOKENS.has(t))
}

function isQuestionOrReport(raw: string): boolean {
  if (raw.includes('?')) return true
  const normalized = normalize(raw)
  // Qualquer mensagem que comece atribuindo a fala ao cliente é relato.
  if (/^(o |a |os |as )?clientes?\b/.test(normalized)) return true
  return QUESTION_PATTERNS.some((p) => normalized.includes(p))
}

export function extractQualifiers(raw: string): Set<string> {
  const normalized = normalize(raw)
  const found = new Set<string>()
  for (const { canonical, re } of QUALIFIER_PATTERNS) {
    re.lastIndex = 0
    if (re.test(normalized)) found.add(canonical)
  }
  return found
}

/** Cobertura dos tokens de conteúdo do fato dentro de uma cláusula. */
export function clauseCoverage(clause: string, fact: string): number {
  const factTokens = contentTokens(fact)
  if (factTokens.size === 0) return 0
  const clauseTokens = contentTokens(clause)
  let hit = 0
  for (const token of factTokens) if (clauseTokens.has(token)) hit++
  return hit / factTokens.size
}

function numbersSatisfied(clause: string, fact: string): boolean {
  const factNumbers = extractFactNumbers(fact).filter((n) => n < 100000000)
  if (factNumbers.length === 0) return true
  const clauseNumbers = extractFactNumbers(clause)
  return factNumbers.every((n) => clauseNumbers.some((m) => numbersClose(n, m)))
}

function qualifiersPreserved(clause: string, fact: string): boolean {
  const source = extractQualifiers(clause)
  if (source.size === 0) return true
  const claimed = extractQualifiers(fact)
  for (const q of source) if (!claimed.has(q)) return false
  return true
}

export const MIN_CLAUSE_COVERAGE = 0.6
/** Barra mais baixa só para NEGAÇÃO: uma cláusula que nega metade do fato
 *  ("tem piscina, mas não é aquecida") já é conflito sobre o assunto. */
export const MIN_NEGATION_COVERAGE = 0.5

export type MessageSupport = 'supports' | 'contradicts' | null

interface MessageEvaluation {
  support: MessageSupport
  /** Cláusula (grafia original) que sustenta/contradiz, quando houver. */
  clause: string | null
}

/**
 * Régua única da mensagem:
 *  - pergunta / fala relatada não sustenta; resposta curta NEGATIVA sobre o
 *    mesmo fato ("Tem piscina? Não.") conflita, mas "não sei"/incerteza e
 *    negação de outro assunto não;
 *  - percorre as cláusulas e só considera as que cobrem o fato (cobertura,
 *    números e qualificadores) e não são comerciais;
 *  - negação/conflito NA CLÁUSULA DO FATO → `contradicts`; negação em
 *    cláusula de outro assunto é ignorada (B1);
 *  - cláusula comercialmente sensível nunca é evidência nem é gravada (B2).
 */
function evaluateMessage(message: string, fact: string): MessageEvaluation {
  if (!message.trim() || !fact.trim()) return { support: null, clause: null }

  if (isQuestionOrReport(message)) {
    // Pergunta não sustenta; a RESPOSTA curta negativa sobre o mesmo fato
    // conflita. Só olha antes/depois do primeiro '?', nunca a mensagem
    // inteira (uma negação de outro assunto não contamina o fato).
    const qIndex = message.indexOf('?')
    if (qIndex === -1) return { support: null, clause: null }
    const questionPart = message.slice(0, qIndex)
    if (clauseCoverage(questionPart, fact) < MIN_CLAUSE_COVERAGE) return { support: null, clause: null }
    const answer = normalize(message.slice(qIndex + 1))
    if (!answer) return { support: null, clause: null }
    // Incerteza ("não sei", "não lembro") não é contradição.
    if (/\b(nao sei|nao sabemos|nao lembro|nao lembramos|nao tenho certeza|nao temos certeza)\b/.test(answer)) {
      return { support: null, clause: null }
    }
    const firstTokens = answer.split(' ').filter(Boolean).slice(0, 3)
    if (firstTokens.some((t) => NEGATION_TOKENS.has(t))) {
      return { support: 'contradicts', clause: null }
    }
    return { support: null, clause: null }
  }

  const factForRelation = fact.replace(/[.!?;:]+\s*$/, '')
  let best: { coverage: number; clause: string } | null = null

  for (const clause of splitClausesRaw(message)) {
    const coverage = clauseCoverage(clause, fact)
    if (coverage < MIN_NEGATION_COVERAGE) continue
    // Negação sobre o mesmo assunto (mesmo que parcial) é conflito, mesmo
    // que a cláusula não chegue à cobertura de suporte.
    if (hasNegation(clause)) return { support: 'contradicts', clause }
    if (coverage < MIN_CLAUSE_COVERAGE) continue
    if (!numbersSatisfied(clause, fact)) continue
    if (!qualifiersPreserved(clause, fact)) continue
    // Preço/condição não é conhecimento estável e não pode ser gravado.
    if (isCommerciallySensitive(clause)) continue
    // Reutiliza a régua de consolidação como guarda de conflito, sem exigir
    // `equivalent` (descrição longa é `unrelated` e continua válida). A
    // pontuação final do fato é removida: o tokenizer considera o ponto
    // como parte do token e derrubaria o Jaccard para `unrelated`.
    if (classifyRelation(clause, factForRelation) === 'conflict') return { support: 'contradicts', clause }
    if (!best || coverage > best.coverage) best = { coverage, clause }
  }

  return best ? { support: 'supports', clause: best.clause } : { support: null, clause: null }
}

/**
 * Devolve a cláusula da mensagem que sustenta o fato (grafia original),
 * ou null. Reaproveita exatamente a régua de `messageSupport`.
 */
export function bestSupportingClause(message: string, fact: string): string | null {
  return evaluateMessage(message, fact).clause
}

export function messageSupport(message: string, fact: string): MessageSupport {
  return evaluateMessage(message, fact).support
}

// ------------------------------------------------------------
// Guarda comercial
// ------------------------------------------------------------

const COMMERCIAL_PATTERNS = [
  /\br\$\s*\d/,
  // "250 mil", "1,5 milhão" sem "reais" também são preço.
  /\b\d[\d.,]*\s*mil\b/,
  /\b\d[\d.,]*\s*milh(ao|oes)\b/,
  /\b\d[\d.,]*\s*(?:reais|milhao|milhoes)\b/,
  /\b(preco|precos|valor|valores|tabela de preco)\b/,
  /\bdesconto|abatimento\b/,
  /\b(entrada|sinal|parcela|parcelas|financiamento|financiar|pagamento|condicao de pagamento|fluxo de pagamento)\b/,
  /\b(a vista|avista)\b/,
  /\b(proposta|negociavel|negociaveis|negociacao|permuta)\b/,
  /\b(promocao|oferta especial|ultimas unidades|ultima unidade|unidades restantes)\b/,
  /\b(disponibilidade|disponivel|indisponivel|reservado|reservada|vendido|vendida|esgotado)\b/,
  /\b(fgts|caixa economica|juros|taxa de juros|ipca|correcao monetaria)\b/,
  /\d+\s*%/,
]

/** Dado comercial nunca é aprovado automaticamente (contrato §3.5).
 *  Roda sobre uma normalização que PRESERVA símbolos ('$', '%'): o
 *  `normalize` do matcher remove pontuação e deixaria "R$"/"%" inalcançáveis. */
export function isCommerciallySensitive(info: string): boolean {
  const normalized = stripAccents(info.toLowerCase()).replace(/\s+/g, ' ').trim()
  return COMMERCIAL_PATTERNS.some((re) => re.test(normalized))
}

// ------------------------------------------------------------
// Corpus de evidência (uma consulta por conta/rodada)
// ------------------------------------------------------------

export interface EvidenceMessage {
  id: string
  conversationId: string
  agentId: string
  text: string
  createdAt: string
}

export interface EvidenceConversation {
  conversationId: string
  propertyId: string
  messages: EvidenceMessage[]
}

export interface EvidenceCorpus {
  byProperty: Map<string, EvidenceConversation[]>
  profiles: { userId: string; fullName: string }[]
  /** true quando a CONTA tem ao menos um profile. Sem profiles não há
   *  autoria confirmável (`no_confirmed_authors`); com profiles e sem
   *  mensagem confirmada no imóvel, o motivo é `insufficient_evidence:0`. */
  hasProfiles: boolean
}

interface CorpusRow {
  id: string
  conversation_id: string
  sender_type: string
  sender_id: string | null
  content_type: string
  content_text: string | null
  transcript_text: string | null
  created_at: string
  conversations: { account_id: string; property_id: string | null }
}

/**
 * Carrega, numa consulta só, as conversas vinculadas a um imóvel e as
 * mensagens de agente delas. `messages` não tem `account_id`: a conta vem
 * sempre por `conversations!inner` (M4).
 */
export async function loadPropertyEvidenceCorpus(
  db: SupabaseClient,
  accountId: string,
): Promise<EvidenceCorpus> {
  const { data: profileRows, error: profileError } = await db
    .from('profiles')
    .select('user_id, full_name')
    .eq('account_id', accountId)
  if (profileError) {
    console.error('[learning evidence] failed to load profiles:', profileError)
    return { byProperty: new Map(), profiles: [], hasProfiles: false }
  }
  const profiles = ((profileRows ?? []) as { user_id: string; full_name: string }[]).map((p) => ({
    userId: p.user_id,
    fullName: p.full_name,
  }))
  const profileIds = new Set(profiles.map((p) => p.userId))

  // Paginação por `range` com desempate por id: nada de teto fixo que
  // truncaria em silêncio (A1). O filtro de vínculo é feito no banco.
  const PAGE_SIZE = 1000
  const msgRows: CorpusRow[] = []
  let from = 0
  for (;;) {
    const { data, error } = await db
      .from('messages')
      .select(
        'id, conversation_id, sender_type, sender_id, content_type, content_text, transcript_text, created_at, conversations!inner(account_id, property_id)',
      )
      .eq('conversations.account_id', accountId)
      .not('conversations.property_id', 'is', null)
      .eq('sender_type', 'agent')
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(from, from + PAGE_SIZE - 1)
    if (error) {
      // Fail-closed: sem corpus não há prova; a rodada não aprova nada.
      console.error('[learning evidence] failed to load agent messages:', error)
      return { byProperty: new Map(), profiles, hasProfiles: profiles.length > 0 }
    }
    const page = (data ?? []) as unknown as CorpusRow[]
    msgRows.push(...page)
    if (page.length < PAGE_SIZE) break
    from += PAGE_SIZE
  }

  const byProperty = new Map<string, Map<string, EvidenceConversation>>()
  for (const row of msgRows) {
    const propertyId = row.conversations?.property_id ?? null
    if (!propertyId) continue
    if (!row.sender_id || !profileIds.has(row.sender_id)) continue
    const text = effectiveMessageText(row)
    if (!text) continue
    let conversations = byProperty.get(propertyId)
    if (!conversations) {
      conversations = new Map()
      byProperty.set(propertyId, conversations)
    }
    let conversation = conversations.get(row.conversation_id)
    if (!conversation) {
      conversation = { conversationId: row.conversation_id, propertyId, messages: [] }
      conversations.set(row.conversation_id, conversation)
    }
    conversation.messages.push({
      id: row.id,
      conversationId: row.conversation_id,
      agentId: row.sender_id,
      text,
      createdAt: row.created_at,
    })
  }

  const grouped = new Map<string, EvidenceConversation[]>()
  for (const [propertyId, conversations] of byProperty) {
    grouped.set(propertyId, Array.from(conversations.values()))
  }
  return { byProperty: grouped, profiles, hasProfiles: profiles.length > 0 }
}

// ------------------------------------------------------------
// Identidade estrita (só property_id seguro)
// ------------------------------------------------------------

export type GateIdentity =
  | { kind: 'resolved'; propertyId: string }
  | { kind: 'ambiguous'; candidates: string[] }
  | { kind: 'no_match' }

interface PropertyRow {
  id: string
  name: string
}

/** Nome serve como identidade só se não for genérico e casar por token
 *  inteiro — nunca substring em texto livre (B1). */
export function isUsablePropertyIdentityName(name: string): boolean {
  const normalized = normalizeForMatch(name)
  if (!normalized) return false
  const tokens = normalized.split(' ')
  if (tokens.length >= 2) return true
  return tokens[0].length > 5
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  const h = ` ${normalizeForMatch(haystack)} `
  const n = ` ${normalizeForMatch(needle)} `
  if (n.trim().length === 0) return false
  return h.includes(n)
}

/**
 * Resolve a identidade do imóvel pelo modo estrito:
 *  1. `property_name` casando exatamente um imóvel da conta (duplicidade
 *     dentro da conta → ambiguous);
 *  2. nome de imóvel presente no próprio `info` (token inteiro, nome não
 *     genérico).
 * Conferência cruzada: se o `info` cita outro imóvel (ou dois), ambiguidade.
 * Nada é criado aqui.
 */
export async function resolveGatePropertyIdentity(
  db: SupabaseClient,
  accountId: string,
  info: string,
  propertyName?: string | null,
): Promise<GateIdentity> {
  const { data, error } = await db
    .from('properties')
    .select('id, name')
    .eq('account_id', accountId)
  if (error) {
    console.error('[learning evidence] failed to load properties:', error)
    return { kind: 'no_match' }
  }
  const properties = (data ?? []) as PropertyRow[]
  if (properties.length === 0) return { kind: 'no_match' }

  const byNormalized = new Map<string, PropertyRow[]>()
  for (const p of properties) {
    const key = normalizeForMatch(p.name)
    if (!key) continue
    const list = byNormalized.get(key)
    if (list) list.push(p)
    else byNormalized.set(key, [p])
  }

  function uniqueId(rows: PropertyRow[]): GateIdentity {
    if (rows.length === 0) return { kind: 'no_match' }
    const ids = Array.from(new Set(rows.map((r) => r.id)))
    if (ids.length > 1) return { kind: 'ambiguous', candidates: ids }
    return { kind: 'resolved', propertyId: ids[0] }
  }

  let resolved: GateIdentity = { kind: 'no_match' }

  if (propertyName && propertyName.trim()) {
    const key = normalizeForMatch(propertyName)
    if (key) resolved = uniqueId(byNormalized.get(key) ?? [])
    if (resolved.kind === 'no_match') {
      // Nome escrito de forma diferente, mas token a token completo.
      const matches = properties.filter(
        (p) => isUsablePropertyIdentityName(p.name) && containsWholePhrase(propertyName, p.name),
      )
      resolved = uniqueId(matches)
    }
  }

  if (resolved.kind === 'no_match' && info) {
    const mentioned = properties.filter(
      (p) => isUsablePropertyIdentityName(p.name) && containsWholePhrase(info, p.name),
    )
    const distinctNames = new Set(mentioned.map((p) => normalizeForMatch(p.name)))
    if (distinctNames.size > 1) {
      return { kind: 'ambiguous', candidates: mentioned.map((p) => p.id) }
    }
    resolved = uniqueId(mentioned)
  }

  if (resolved.kind !== 'resolved') return resolved

  // Conferência cruzada: o info não pode citar outro imóvel.
  const resolvedRow = properties.find((p) => p.id === resolved.propertyId)
  const others = properties.filter(
    (p) =>
      p.id !== resolved.propertyId &&
      isUsablePropertyIdentityName(p.name) &&
      containsWholePhrase(info, p.name),
  )
  if (others.length > 0) {
    return { kind: 'ambiguous', candidates: [resolved.propertyId, ...others.map((p) => p.id)] }
  }
  if (resolvedRow && !containsWholePhrase(info, resolvedRow.name) && propertyName) {
    // Nada a fazer: o nome pode estar ausente do info; a identidade foi
    // resolvida pelo property_name estrito, que é fonte válida.
  }
  return resolved
}

// ------------------------------------------------------------
// Decisão
// ------------------------------------------------------------

export type GateReason =
  | 'commercial_sensitive'
  | 'identity_ambiguous'
  | 'no_confirmed_authors'
  | 'conflict'
  | `insufficient_evidence:${number}`
  | 'gate_off'
  | 'gate_shadow'
  | 'verified_in_3_conversations'

export interface VerifiedEvidence {
  messageId: string
  conversationId: string
  agentId: string
  support: 'supports' | 'contradicts'
}

export interface GateResult {
  decision: 'auto_approved' | 'kept_pending'
  reason: GateReason
  propertyId: string | null
  distinctConversations: number
  evidenceCount: number
  evidence: VerifiedEvidence[]
  /** Texto literal verificado (uma frase por conversa) para o caminho
   *  automático de property_subjective — nunca fusão do LLM. */
  verifiedSentences: string[]
}

export function factHashFor(info: string): string {
  return createHash('sha256').update(normalize(info)).digest('hex')
}

function emptyResult(reason: GateReason, propertyId: string | null = null): GateResult {
  return {
    decision: 'kept_pending',
    reason,
    propertyId,
    distinctConversations: 0,
    evidenceCount: 0,
    evidence: [],
    verifiedSentences: [],
  }
}

/**
 * Avalia um candidato de imóvel contra o corpus. A ordem da tabela de
 * decisão é a do plano §2: comercial → identidade → autoria → conflito →
 * evidência suficiente.
 */
export function evaluatePropertyGate(args: {
  info: string
  corpus: EvidenceCorpus
  identity: GateIdentity
  mode?: PropertyGateMode
}): GateResult {
  const { info, corpus, identity } = args
  const mode = args.mode ?? 'on'
  const propertyId = identity.kind === 'resolved' ? identity.propertyId : null

  if (isCommerciallySensitive(info)) return emptyResult('commercial_sensitive', propertyId)
  if (identity.kind === 'ambiguous') return emptyResult('identity_ambiguous', null)
  if (identity.kind === 'no_match') return emptyResult('identity_ambiguous', null)
  if (!corpus.hasProfiles) return emptyResult('no_confirmed_authors', propertyId)

  const conversations = corpus.byProperty.get(propertyId!) ?? []
  const evidence: VerifiedEvidence[] = []
  const sentencesByConversation = new Map<string, string>()
  const supportingConversations = new Set<string>()
  let contradicts = false

  for (const conversation of conversations) {
    let conversationSupport: 'supports' | 'contradicts' | null = null
    let supportingText: string | null = null
    for (const message of conversation.messages) {
      const support = messageSupport(message.text, info)
      if (support === 'contradicts') {
        conversationSupport = 'contradicts'
        evidence.push({
          messageId: message.id,
          conversationId: message.conversationId,
          agentId: message.agentId,
          support: 'contradicts',
        })
        break
      }
      if (support === 'supports') {
        conversationSupport = 'supports'
        if (!supportingText) supportingText = bestSupportingClause(message.text, info) ?? message.text
        evidence.push({
          messageId: message.id,
          conversationId: message.conversationId,
          agentId: message.agentId,
          support: 'supports',
        })
      }
    }
    if (conversationSupport === 'contradicts') contradicts = true
    if (conversationSupport === 'supports' && supportingText) {
      supportingConversations.add(conversation.conversationId)
      sentencesByConversation.set(conversation.conversationId, supportingText)
    }
  }

  const distinctConversations = supportingConversations.size
  if (contradicts) {
    return {
      decision: 'kept_pending',
      reason: 'conflict',
      propertyId,
      distinctConversations,
      evidenceCount: evidence.length,
      evidence,
      verifiedSentences: [],
    }
  }
  if (distinctConversations < MIN_VERIFIED_CONVERSATIONS) {
    return {
      decision: 'kept_pending',
      reason: `insufficient_evidence:${distinctConversations}`,
      propertyId,
      distinctConversations,
      evidenceCount: evidence.length,
      evidence,
      verifiedSentences: [],
    }
  }

  const verifiedSentences = Array.from(sentencesByConversation.values())
  if (mode === 'shadow') {
    return {
      decision: 'kept_pending',
      reason: 'gate_shadow',
      propertyId,
      distinctConversations,
      evidenceCount: evidence.length,
      evidence,
      verifiedSentences,
    }
  }
  if (mode === 'off') {
    return {
      decision: 'kept_pending',
      reason: 'gate_off',
      propertyId,
      distinctConversations,
      evidenceCount: evidence.length,
      evidence,
      verifiedSentences,
    }
  }
  return {
    decision: 'auto_approved',
    reason: 'verified_in_3_conversations',
    propertyId,
    distinctConversations,
    evidenceCount: evidence.length,
    evidence,
    verifiedSentences,
  }
}

export interface LearningEvidenceSummary {
  status: 'verified' | 'insufficient' | 'blocked'
  distinct_conversations: number
  checked_at: string
  reason: string
}

/** Resumo que vai no payload (sem ids e sem texto de cliente). */
export function evidenceSummary(result: GateResult, checkedAt: string): LearningEvidenceSummary {
  const status =
    result.decision === 'auto_approved'
      ? 'verified'
      : result.reason.startsWith('insufficient_evidence')
        ? 'insufficient'
        : 'blocked'
  return {
    status,
    distinct_conversations: result.distinctConversations,
    checked_at: checkedAt,
    reason: result.reason,
  }
}

// ------------------------------------------------------------
// Persistência (prova + auditoria)
// ------------------------------------------------------------

export async function persistLearningEvidence(
  db: SupabaseClient,
  args: {
    accountId: string
    suggestionId: string
    propertyId: string
    factHash: string
    evidence: VerifiedEvidence[]
  },
): Promise<void> {
  // Prova antiga do mesmo fato é substituída: reescrever evita contar
  // mensagem que deixou de sustentar o fato após uma edição.
  const { error: deleteError } = await db
    .from('learning_evidence')
    .delete()
    .eq('account_id', args.accountId)
    .eq('suggestion_id', args.suggestionId)
  if (deleteError) console.error('[learning evidence] failed to clear evidence:', deleteError)

  if (args.evidence.length === 0) return
  const rows = args.evidence.map((e) => ({
    account_id: args.accountId,
    suggestion_id: args.suggestionId,
    property_id: args.propertyId,
    message_id: e.messageId,
    conversation_id: e.conversationId,
    agent_id: e.agentId,
    support: e.support,
    fact_hash: args.factHash,
    verified_at: new Date().toISOString(),
  }))
  const { error } = await db
    .from('learning_evidence')
    .upsert(rows, { onConflict: 'suggestion_id,message_id' })
  if (error) console.error('[learning evidence] failed to persist evidence:', error)
}

export async function clearLearningEvidence(
  db: SupabaseClient,
  accountId: string,
  suggestionId: string,
): Promise<void> {
  const { error } = await db
    .from('learning_evidence')
    .delete()
    .eq('account_id', accountId)
    .eq('suggestion_id', suggestionId)
  if (error) console.error('[learning evidence] failed to clear evidence:', error)
}

export async function recordLearningAudit(
  db: SupabaseClient,
  args: {
    accountId: string
    suggestionId: string
    propertyId: string | null
    knowledgeType: string
    mode: PropertyGateMode
    decision: 'auto_approved' | 'kept_pending'
    reason: string
    distinctConversations: number
    evidenceCount: number
  },
): Promise<void> {
  const reason = args.reason.slice(0, 120)
  // Índices únicos parciais não são inferíveis por ON CONFLICT (colunas):
  // procura a linha do modo+decisão e atualiza, senão insere.
  const { data: existing, error: selectError } = await db
    .from('learning_approval_audit')
    .select('id')
    .eq('account_id', args.accountId)
    .eq('suggestion_id', args.suggestionId)
    .eq('mode', args.mode)
    .eq('decision', args.decision)
    .maybeSingle()
  if (selectError) {
    console.error('[learning evidence] failed to look up audit:', selectError)
    return
  }
  if (existing) {
    const { error } = await db
      .from('learning_approval_audit')
      .update({
        property_id: args.propertyId,
        knowledge_type: args.knowledgeType,
        reason,
        distinct_conversations: args.distinctConversations,
        evidence_count: args.evidenceCount,
        updated_at: new Date().toISOString(),
      })
      .eq('id', (existing as { id: string }).id)
      .eq('account_id', args.accountId)
    if (error) console.error('[learning evidence] failed to update audit:', error)
    return
  }
  const { error } = await db.from('learning_approval_audit').insert({
    account_id: args.accountId,
    suggestion_id: args.suggestionId,
    property_id: args.propertyId,
    knowledge_type: args.knowledgeType,
    mode: args.mode,
    decision: args.decision,
    reason,
    distinct_conversations: args.distinctConversations,
    evidence_count: args.evidenceCount,
  })
  if (error) console.error('[learning evidence] failed to record audit:', error)
}

// ------------------------------------------------------------
// Fila legada — cursor próprio, 25/conta/rodada
// ------------------------------------------------------------

export interface LegacyPropertySuggestion {
  id: string
  title: string
  payload: Record<string, unknown>
  created_at: string
  last_learning_revalidated_at: string | null
  property_name: string | null
}

export async function loadLegacyPropertyPendingBatch(
  db: SupabaseClient,
  accountId: string,
  limit = MAX_LEGACY_REVALIDATION_PER_RUN,
): Promise<LegacyPropertySuggestion[]> {
  const { data, error } = await db
    .from('ai_suggestions')
    .select('id, title, payload, created_at, last_learning_revalidated_at')
    .eq('account_id', accountId)
    .eq('category', 'learning')
    .eq('status', 'pending')
    // Empurra o recorte para o banco: sem isso, 25 linhas de outros tipos
    // poderiam consumir a página e a fila de imóvel nunca giraria.
    .or('payload->>scope.eq.property,payload->>type.like.property_*')
    .order('last_learning_revalidated_at', { ascending: true, nullsFirst: true })
    .order('created_at', { ascending: true })
    .limit(limit)
  if (error) {
    console.error('[learning evidence] failed to load legacy pending batch:', error)
    return []
  }
  return ((data ?? []) as Record<string, unknown>[])
    .map((row) => {
      const payload = (row.payload ?? {}) as Record<string, unknown>
      const propertyName = typeof payload.property_name === 'string' ? payload.property_name : null
      return {
        id: row.id as string,
        title: row.title as string,
        payload,
        created_at: row.created_at as string,
        last_learning_revalidated_at: (row.last_learning_revalidated_at as string | null) ?? null,
        property_name: propertyName,
      }
    })
    .filter((row) => inferPropertyScope(row.payload))
}

function inferPropertyScope(payload: Record<string, unknown>): boolean {
  const scope = payload.scope
  if (scope === 'property') return true
  const type = payload.type
  return (
    type === 'property_subjective' ||
    type === 'property_fact' ||
    type === 'property_sales_argument' ||
    type === 'property_objection' ||
    type === 'property_market_insight'
  )
}

export async function markLegacyRevalidated(
  db: SupabaseClient,
  accountId: string,
  suggestionId: string,
): Promise<void> {
  const { error } = await db
    .from('ai_suggestions')
    .update({ last_learning_revalidated_at: new Date().toISOString() })
    .eq('id', suggestionId)
    .eq('account_id', accountId)
  if (error) console.error('[learning evidence] failed to mark revalidation cursor:', error)
}

// ------------------------------------------------------------
// Chave estável de agrupamento (D2)
// ------------------------------------------------------------

/** Chave estável conta+escopo+tipo+alvo+título. Para imóvel o alvo é o
 *  `property_id` quando resolvido, senão `name:<normalizado>`. */
export function propertyGroupKey(args: {
  accountId: string
  scope: string
  knowledgeType: string
  propertyId: string | null
  propertyName: string | null
  title: string
}): string {
  const title = normalizeForMatch(args.title)
  const target = args.propertyId
    ? `id:${args.propertyId}`
    : `name:${normalizeForMatch(args.propertyName ?? '')}`
  return [args.accountId, args.scope, args.knowledgeType, target, title].join('|')
}

/** Chave auxiliar por nome — usada para encontrar a linha legada antes de
 *  inserir a versão com id (evita duas pendências do mesmo fato). */
export function propertyNameGroupKey(args: {
  accountId: string
  scope: string
  knowledgeType: string
  propertyName: string | null
  title: string
}): string | null {
  if (!args.propertyName) return null
  return [
    args.accountId,
    args.scope,
    args.knowledgeType,
    `name:${normalizeForMatch(args.propertyName)}`,
    normalizeForMatch(args.title),
  ].join('|')
}
