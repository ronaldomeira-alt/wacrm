import { it, expect, vi, afterEach } from 'vitest';
import { generateOpenCodeGo } from './providers/opencode-go';
import { generateDeepSeek } from './providers/deepseek';
import { encrypt } from '@/lib/whatsapp/encryption';
import { dispatchInboundToLeadAnalysis } from './lead-analysis';
const mocks = vi.hoisted(() => ({ db: vi.fn(), infer: vi.fn() }));
vi.mock('./admin-client', () => ({ supabaseAdmin: mocks.db }));
vi.mock('./config', () => ({
  loadAiConfig: async () => ({ isActive: true, autoReplyEnabled: false }),
}));
vi.mock('./provider-manager', () => ({ executeAiInference: mocks.infer }));
vi.mock('./usage', () => ({ logAiUsage: vi.fn() }));
vi.mock('@/lib/match/service', () => ({ recalculateMatchesForLead: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each(['deepseek', 'opencode_go'])(
  'mantém o raciocínio alto e o JSON na análise comercial em %s',
  async (provider) => {
    const fetch = vi
      .spyOn(global, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'stop', message: { content: '{"summary":{}}' } }],
          })
        )
      );
    const go = provider === 'opencode_go';
    await (go ? generateOpenCodeGo : generateDeepSeek)({
      apiKey: 'mock',
      model: go ? 'deepseek-v4.1-flash' : 'deepseek-flash',
      systemPrompt: 'JSON',
      messages: [{ role: 'user', content: 'teste' }],
      timeoutMs: 8000,
      structuredOutputRequired: true,
      leadAnalysis: true,
    });
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
    expect(body).toMatchObject({
      thinking: { type: 'enabled' },
      reasoning_effort: 'high',
      max_tokens: 32768,
      response_format: { type: 'json_object' },
    });
    expect(fetch).toHaveBeenCalledOnce();
  }
);
it.each([
  ['audio', 6, 7, true, 'Quero visitar amanhã', 1],
  ['text', 1, 9, true, 'Podemos marcar a visita?', 1],
  ['text', 8, 2, true, 'Já comprei outro', 0],
  ['text', 1, 2, true, 'Quero outra cidade', 0],
  ['text', 6, 8, false, 'Vim da página e quero proposta', 0],
  ['text', 7, 8, true, 'Gostei da planta', 0],
] as const)(
  'handoff without replies, %s from %i to %i',
  async (type, before, score, ctwa, speech, sends) => {
    const fetch = vi
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ events_received: 1 })));
    const rpc = vi.fn(async (name: string) => {
      if (name === 'claim_qualified_lead')
        return {
          data: {
            lease: 'fence',
            occurred_at: '2026-12-15T09:00:00Z',
            attempts: 1,
          },
        };
      if (name === 'finish_qualified_lead')
        return {
          data: { state: 'accepted', accepted_at: '2026-12-15T09:00:02Z' },
        };
      return { data: true };
    });
    const rows: Record<string, unknown> = {
      conversations: {
        ai_transfer_status: 'transferred',
        ai_autoreply_disabled: true,
        ctwa_referral: ctwa ? { ctwa_clid: 'click' } : null,
      },
      contacts: { ai_score: before },
      tags: [],
      lead_intelligence: {},
      messages: [
        {
          id: 'm',
          content_type: type,
          sender_type: 'customer',
          content_text: type === 'text' ? speech : null,
          transcript_text: type === 'audio' ? speech : null,
        },
      ],
      whatsapp_config: {
        access_token: encrypt('mock'),
        meta_capi_dataset_id: '123',
        waba_id: '456',
      },
    };
    const update = vi.fn().mockReturnThis();
    mocks.db.mockReturnValue({
      rpc,
      from: (name: string) => {
        const chain = {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          in: vi.fn().mockReturnThis(),
          update,
          maybeSingle: vi.fn().mockReturnThis(),
          data: rows[name] ?? null,
        };
        return chain;
      },
    });
    mocks.infer.mockResolvedValue({
      text: JSON.stringify({
        summary: {},
        lead_score: { value: score, reason: 'test' },
      }),
    });
    await dispatchInboundToLeadAnalysis({
      accountId: 'a',
      contactId: 'c',
      conversationId: 'k',
      recovery: true,
    });
    expect(mocks.infer).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'lead_analysis',
        structuredOutputRequired: true,
        messages: [
          expect.objectContaining({ content: expect.stringContaining(speech) }),
        ],
      })
    );
    expect(rpc).toHaveBeenCalledWith(
      'save_lead_score_v2',
      expect.objectContaining({ p_score: score, p_threshold: 7 })
    );
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ last_message_id: 'm' })
    );
    expect(fetch).toHaveBeenCalledTimes(sends);
    if (sends)
      expect(rpc).toHaveBeenCalledWith(
        'finish_qualified_lead',
        expect.objectContaining({ p_state: 'accepted' })
      );
  }
);
