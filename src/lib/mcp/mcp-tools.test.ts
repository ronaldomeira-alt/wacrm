// ============================================================
// WACRM MCP Tools — Unit Tests for 5 Commercial Read Tools
// ============================================================

import { describe, it, expect, vi } from 'vitest';
import { executeObterCandidatosFollowup } from './tools/candidatos-followup';
import { executeObterContextoComercial } from './tools/contexto-comercial';
import { executeObterContextoRecente } from './tools/contexto-recente';
import { executeBuscarMatches } from './tools/buscar-matches';
import { executeConsultarEstado } from './tools/consultar-estado';
import type { McpContext } from './types';

describe('WACRM MCP Tools Unit Tests', () => {
  const context: McpContext = {
    accountId: 'f8d2ae51-e393-4a74-a432-ddab0610837e',
    authMethod: 'token',
  };

  it('1. obter_candidatos_followup_matinal: processa leads com atendimento humano sem excluí-los', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            is: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'conv-1',
                  contact_id: 'lead-1',
                  status: 'open',
                  assigned_agent_id: 'agent-1',
                  last_message_text: 'Olá Thatianna, vi a opção do Bessa',
                  last_message_at: new Date().toISOString(),
                  unread_count: 1,
                  ai_autoreply_disabled: true, // ATENDIMENTO HUMANO
                  needs_review: false,
                  contacts: {
                    id: 'lead-1',
                    name: 'Carlos Oliveira',
                    phone: '5583999991111',
                    ai_score: 8,
                    paused_at: null,
                    archived_at: null,
                  },
                },
              ],
              error: null,
            }),
          };
        }
        if (table === 'lead_intelligence') {
          return {
            select: vi.fn().mockReturnThis(),
            in: vi.fn().mockResolvedValue({
              data: [
                {
                  contact_id: 'lead-1',
                  summary: { purpose: ['investimento'], location: ['Bessa'] },
                  last_analyzed_at: new Date().toISOString(),
                },
              ],
            }),
          };
        }
        if (table === 'action_items' || table === 'appointments' || table === 'property_shares' || table === 'deals') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            in: vi.fn().mockReturnThis(),
            order: vi.fn().mockResolvedValue({ data: [] }),
          };
        }
        if (table === 'profiles') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockResolvedValue({
              data: [{ id: 'agent-1', full_name: 'Thatianna Oliveira', email: 'thatiannaoliveira@hotmail.com' }],
            }),
          };
        }
        return { select: vi.fn().mockReturnThis() };
      }),
    } as any;

    const res = await executeObterCandidatosFollowup(mockDb, context, { limite: 10 });
    expect(res.structuredContent?.ok).toBe(true);
    expect(res.structuredContent?.candidatos).toHaveLength(1);

    const candidato = (res.structuredContent?.candidatos as any[])[0];
    expect(candidato.lead_id).toBe('lead-1');
    expect(candidato.atendimento_humano_ativo).toBe(true);
    expect(candidato.responsavel.nome).toBe('Thatianna Oliveira');
    expect(candidato.autorizacao_disparo_exigida).toContain('Thatianna');
  });

  it('2. obter_contexto_comercial_lead: retorna resumo da Clara e detecta desatualização se há nova mensagem', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'contacts') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'lead-2',
                name: 'Juliana Paes',
                phone: '5583988882222',
                ai_score: 7,
                ai_score_reason: 'Demonstrou forte interesse em flats',
                paused_at: null,
                archived_at: null,
              },
              error: null,
            }),
          };
        }
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'conv-2',
                status: 'open',
                last_message_at: '2026-11-04T12:00:00Z', // Mensagem MAIS NOVA que a análise
              },
            }),
          };
        }
        if (table === 'lead_intelligence') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                summary: {
                  purpose: ['investimento'],
                  property_type: ['Flat'],
                  location: ['Intermares'],
                  price_max: 350000,
                  notes: 'Busca rentabilidade de temporada',
                },
                last_analyzed_at: '2026-11-04T10:00:00Z', // 2 horas antes
              },
            }),
          };
        }
        if (table === 'messages') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            gt: vi.fn().mockResolvedValue({ count: 2 }),
          };
        }
        // Defaults para deals, action_items, appointments, property_shares
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null }),
        };
      }),
    } as any;

    const res = await executeObterContextoComercial(mockDb, context, { lead_id: 'lead-2' });
    expect(res.structuredContent?.ok).toBe(true);

    const intel = res.structuredContent?.resumo_inteligencia as any;
    expect(intel.status).toBe('desatualizado');
    expect(intel.mensagens_novas_pendentes_analise).toBe(2);
    expect(intel.orcamento.maximo).toBe(350000);
    expect(intel.tipologia).toContain('Flat');
  });

  it('3. obter_contexto_recente: diferencia cliente, clara e atendente humano', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-3' } }),
          };
        }
        if (table === 'contact_notes') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'nota-2',
                  note_text: 'Cliente prefere contato à tarde.',
                  created_at: '2026-11-04T10:00:00Z',
                },
                {
                  id: 'nota-1',
                  note_text: 'Lead veio da campanha de flats.',
                  created_at: '2026-11-04T08:00:00Z',
                },
              ],
            }),
          };
        }
        if (table === 'messages') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({
              data: [
                {
                  id: 'm3',
                  sender_type: 'agent',
                  content_type: 'text',
                  content_text: 'Bom dia! Sou a Thatianna.',
                  created_at: '2026-11-04T09:02:00Z',
                },
                {
                  id: 'm2',
                  sender_type: 'bot',
                  content_type: 'text',
                  content_text: 'Olá! Sou a Clara.',
                  created_at: '2026-11-04T09:01:00Z',
                },
                {
                  id: 'm1',
                  sender_type: 'customer',
                  content_type: 'text',
                  content_text: 'Olá, gostaria de saber sobre flats.',
                  created_at: '2026-11-04T09:00:00Z',
                },
              ],
            }),
          };
        }
        return { select: vi.fn().mockReturnThis() };
      }),
    } as any;

    const res = await executeObterContextoRecente(mockDb, context, { lead_id: 'lead-3', limite: 5 });
    expect(res.structuredContent?.ok).toBe(true);

    const msgs = res.structuredContent?.mensagens as any[];
    expect(msgs).toHaveLength(3);
    expect(msgs[0].origem).toBe('cliente');
    expect(msgs[1].origem).toBe('clara');
    expect(msgs[2].origem).toBe('atendente_humano');
    expect(msgs.every((m: any) => m.is_nota_interna === false)).toBe(true);

    const notas = res.structuredContent?.notas_internas as any[];
    expect(notas.map((n) => n.id)).toEqual(['nota-1', 'nota-2']);
    expect(res.structuredContent?.total_notas_internas).toBe(2);
    expect(res.structuredContent?.notas_internas_ok).toBe(true);
  });

  it('3b. obter_contexto_recente: nunca seleciona messages.private (regressão 42703)', async () => {
    const selects: Record<string, string> = {};
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-reg' } }),
          };
        }
        if (table === 'contact_notes') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: [] }),
          };
        }
        return {
          select: vi.fn((cols: string) => {
            selects[table] = cols;
            if (cols.includes('private')) {
              throw new Error('column messages.private does not exist');
            }
            return {
              eq: vi.fn().mockReturnThis(),
              order: vi.fn().mockReturnThis(),
              limit: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: 'm-reg',
                    sender_type: 'customer',
                    content_type: 'text',
                    content_text: 'oi',
                    created_at: '2026-11-04T09:00:00Z',
                  },
                ],
              }),
            };
          }),
        };
      }),
    } as any;

    const res = await executeObterContextoRecente(mockDb, context, { lead_id: 'lead-reg' });
    expect(res.structuredContent?.ok).toBe(true);
    expect(selects.messages).toBeDefined();
    expect(selects.messages.includes('private')).toBe(false);
    expect((res.structuredContent?.mensagens as any[])).toHaveLength(1);
  });

  it('3c. obter_contexto_recente: notas filtram contato e conta, com ordem e teto', async () => {
    const eqCalls: Array<[string, string, string]> = [];
    const notesBuilder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn((col: string, val: string) => {
        eqCalls.push(['contact_notes', col, val]);
        return notesBuilder;
      }),
      order: vi.fn((col: string, opts: any) => {
        eqCalls.push(['contact_notes', 'order', `${col}:${opts?.ascending}`]);
        return notesBuilder;
      }),
      limit: vi.fn().mockResolvedValue({
        data: [
          { id: 'nota-b', note_text: 'B', created_at: '2026-11-04T11:00:00Z' },
          { id: 'nota-a', note_text: 'A', created_at: '2026-11-04T09:00:00Z' },
        ],
      }),
    };
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-notas' } }),
          };
        }
        if (table === 'contact_notes') return notesBuilder;
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({ data: [] }),
        };
      }),
    } as any;

    const res = await executeObterContextoRecente(mockDb, context, { lead_id: 'lead-notas', limite: 7 });
    expect(eqCalls).toContainEqual(['contact_notes', 'contact_id', 'lead-notas']);
    expect(eqCalls).toContainEqual(['contact_notes', 'account_id', context.accountId]);
    expect(eqCalls).toContainEqual(['contact_notes', 'order', 'created_at:false']);
    expect(notesBuilder.limit).toHaveBeenCalledWith(7);
    const notas = res.structuredContent?.notas_internas as any[];
    expect(notas.map((n) => n.id)).toEqual(['nota-a', 'nota-b']);
  });

  it('3d. obter_contexto_recente: falha de notas não derruba as mensagens', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-falha' } }),
          };
        }
        if (table === 'contact_notes') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockResolvedValue({ data: null, error: { message: 'notes down' } }),
          };
        }
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'm1',
                sender_type: 'customer',
                content_type: 'text',
                content_text: 'oi',
                created_at: '2026-11-04T09:00:00Z',
              },
            ],
          }),
        };
      }),
    } as any;

    const res = await executeObterContextoRecente(mockDb, context, { lead_id: 'lead-falha' });
    expect(res.structuredContent?.ok).toBe(true);
    expect((res.structuredContent?.mensagens as any[])).toHaveLength(1);
    expect(res.structuredContent?.notas_internas).toEqual([]);
    expect(res.structuredContent?.total_notas_internas).toBe(0);
    expect(res.structuredContent?.notas_internas_ok).toBe(false);
  });

  it('3e. obter_contexto_recente: nota de outra conta não aparece', async () => {
    let noteContact = '';
    let noteAccount = '';
    const notesBuilder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn((col: string, val: string) => {
        if (col === 'contact_id') noteContact = val;
        if (col === 'account_id') noteAccount = val;
        return notesBuilder;
      }),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn(async () => {
        const isOwnAccount = noteAccount === context.accountId;
        return {
          data: [
            isOwnAccount
              ? { id: 'nota-ok', note_text: 'da conta certa', created_at: '2026-11-04T09:00:00Z' }
              : { id: 'nota-alheia', note_text: 'de outra conta', created_at: '2026-11-04T09:00:00Z' },
          ],
        };
      }),
    };
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { id: 'conv-conta' } }),
          };
        }
        if (table === 'contact_notes') return notesBuilder;
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockResolvedValue({ data: [] }),
        };
      }),
    } as any;

    const res = await executeObterContextoRecente(mockDb, context, { lead_id: 'lead-conta' });
    expect(noteContact).toBe('lead-conta');
    expect(noteAccount).toBe(context.accountId);
    expect((res.structuredContent?.notas_internas as any[]).map((n) => n.id)).toEqual(['nota-ok']);
  });

  it('3f. obter_contexto_recente: erro ao localizar conversa não vira ok:true', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: 'db down' } }),
          };
        }
        throw new Error('não deveria consultar outra tabela');
      }),
    } as any;

    await expect(
      executeObterContextoRecente(mockDb, context, { lead_id: 'lead-erro' })
    ).rejects.toThrow('Falha ao localizar conversa: db down');
  });

  it('4. buscar_matches_lead: retorna correspondências e código Meus Imóveis sem recalcular', async () => {
    const builder: any = {
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      gte: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({
        data: [
          {
            id: 'match-1',
            property_id: 'prop-uuid-1',
            match_score: 92,
            score_breakdown: { reasons: ['Bairro e tipologia compatíveis'], price: 25 },
            match_status: 'novo',
            suppressed: false,
            property_match_projections: {
              id: 'prop-proj-1',
              code: 'alliance-solar-bessa',
              title: 'Solar do Bessa',
              operation: 'venda',
              property_type: 'apartamento',
              neighborhood: 'Bessa',
              price_min: 345000,
              status: 'ativo',
            },
          },
        ],
      }),
    };
    const mockDb = {
      from: vi.fn(() => builder),
    } as any;

    const res = await executeBuscarMatches(mockDb, context, { lead_id: 'lead-4' });
    expect(res.structuredContent?.ok).toBe(true);
    const matches = res.structuredContent?.matches as any[];
    expect(matches).toHaveLength(1);
    expect(matches[0].codigo_meus_imoveis).toBe('alliance-solar-bessa');
    expect(matches[0].score).toBe(92);
    expect(matches[0].imovel.link_previa_meus_imoveis).toBe('https://ronaldomeira.com.br/imovel/alliance-solar-bessa');
  });

  it('5. consultar_estado_lead: retorna estado operacional e validação de bloqueios', async () => {
    const mockDb = {
      from: vi.fn((table: string) => {
        if (table === 'contacts') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'lead-5',
                name: 'Mariana Lima',
                phone: '5583977773333',
                ai_score: 6,
                paused_at: null,
                archived_at: null,
              },
            }),
          };
        }
        if (table === 'conversations') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: {
                id: 'conv-5',
                status: 'open',
                needs_review: true,
                unread_count: 0,
                last_message_at: '2026-11-04T15:00:00Z',
              },
            }),
          };
        }
        const genericBuilder: any = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null }),
        };
        genericBuilder.then = (resolve: any) => Promise.resolve({ data: [] }).then(resolve);
        return genericBuilder;
      }),
    } as any;

    const res = await executeConsultarEstado(mockDb, context, { lead_id: 'lead-5' });
    expect(res.structuredContent?.ok).toBe(true);
    const estado = res.structuredContent as any;
    expect(estado.supervisao.needs_review).toBe(true);
    expect(estado.bloqueios_e_cadencia.pausado_manualmente).toBe(false);
  });
});
