import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeAiInference } from './provider-manager'
import { dispatchInboundToLeadAnalysis } from './lead-analysis'
import { emptyLeadSummary } from './lead-analysis-types'
import { DEEPSEEK_LEAD_GENERATION } from './deepseek-lead'

const mocks = vi.hoisted(() => ({ db: vi.fn(), config: vi.fn(), log: vi.fn(), recalc: vi.fn() }))
vi.mock('./admin-client', () => ({ supabaseAdmin: mocks.db }))
vi.mock('./config', () => ({ loadAiConfig: mocks.config }))
vi.mock('./usage', () => ({ logAiUsage: mocks.log }))
vi.mock('@/lib/match/service', () => ({ recalculateMatchesForLead: mocks.recalc }))
vi.mock('./opencode-quota', () => ({ checkOpenCodeGoQuotaGate: async () => ({ allowed: true }) }))
vi.mock('./circuit-breaker', async importOriginal => ({
  ...(await importOriginal<typeof import('./circuit-breaker')>()),
  canUseProvider: async () => ({ allowed: true }),
  recordProviderSuccess: vi.fn(),
  recordProviderFailure: vi.fn(),
}))

const good = {
  summary: emptyLeadSummary(),
  tag_changes: [],
  stage_suggestion: { should_suggest: false, target_stage_name: null, justification: null, score: null },
  lead_score: { value: 4, reason: 'Procura apartamento' },
}
const json = JSON.stringify(good)
const input = { accountId: 'a', contactId: 'c', conversationId: 'k', recovery: true }
const prompt = { systemPrompt: 'JSON', messages: [{ role: 'user' as const, content: 'teste' }] }
const go = { provider: 'opencode_go', model: 'deepseek-v4.1-flash', apiKey: 'test' } as const
const direct = { provider: 'deepseek', model: 'deepseek-flash', apiKey: 'test' } as const

function response(content: string | null, finish: string | null) {
  return Response.json({
    choices: [{ finish_reason: finish, message: { content, reasoning_content: json } }],
    usage: { prompt_tokens: 500, completion_tokens: 1380, completion_tokens_details: { reasoning_tokens: 1100 } },
  })
}

function simulate(config: typeof go | typeof direct) {
  const rpc = vi.fn().mockResolvedValue({ data: true })
  const update = vi.fn().mockReturnThis()
  const rows: Record<string, unknown> = {
    contacts: { ai_score: 3 },
    lead_intelligence: { analyzing_since: 'original', last_message_id: null },
    messages: [{ id: 'new', sender_type: 'customer', content_type: 'text', content_text: 'Procuro apartamento' }],
    tags: [],
  }
  mocks.db.mockReturnValue({
    rpc,
    from: (name: string) => ({
      select: vi.fn().mockReturnThis(), eq: vi.fn().mockReturnThis(), in: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(), limit: vi.fn().mockReturnThis(), maybeSingle: vi.fn().mockReturnThis(),
      data: rows[name] ?? null, update,
    }),
  })
  mocks.config.mockResolvedValue({ ...config, primaryTimeoutMs: 45_000 })
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  return { rpc, update, rows, fetch: vi.spyOn(global, 'fetch') }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe.each([go, direct])('$model', config => {
  it.each([
    ['corte mesmo com JSON completo', json, 'length'],
    ['filtrada', json, 'content_filter'],
    ['sem confirmação de término', json, null],
    ['interrupção', json, 'aborted'],
    ['somente raciocínio', null, 'stop'],
    ['em branco', '    ', 'stop'],
    ['JSON cortado', json.slice(0, -1), 'stop'],
    ['JSON entre cercas', '```json\n' + json + '\n```', 'stop'],
    ['sem resumo', JSON.stringify({ lead_score: good.lead_score }), 'stop'],
    ['resumo parcial', JSON.stringify({ ...good, summary: {} }), 'stop'],
    ['nota ausente', JSON.stringify({ ...good, lead_score: null }), 'stop'],
    ['nota fracionária', JSON.stringify({ ...good, lead_score: { value: 6.8, reason: null } }), 'stop'],
    ['nota acima de 10', JSON.stringify({ ...good, lead_score: { value: 11, reason: null } }), 'stop'],
    ['nota negativa', JSON.stringify({ ...good, lead_score: { value: -1, reason: null } }), 'stop'],
    ['nota em texto', JSON.stringify({ ...good, lead_score: { value: '7', reason: null } }), 'stop'],
  ])('bloqueia %s antes do score e do cursor', async (_label, text, finish) => {
    const { rpc, update, fetch } = simulate(config)
    fetch.mockResolvedValue(response(text, finish))
    await dispatchInboundToLeadAnalysis(input)
    expect(fetch).toHaveBeenCalledOnce()
    expect(rpc.mock.calls.map(c => c[0])).toEqual(['claim_lead_analysis_v2'])
    expect(update).not.toHaveBeenCalled()
    expect(mocks.recalc).not.toHaveBeenCalled()
    expect(mocks.log).toHaveBeenCalledOnce()
    expect(mocks.log.mock.calls[0][1]).toMatchObject({
      status: 'failed', usage: { completionTokens: 1380, reasoningTokens: 1100 },
    })
  })

  it('aplica somente a resposta completa acima do teto anterior', async () => {
    const { rpc, update, fetch } = simulate(config)
    fetch.mockResolvedValue(response(json, 'stop'))
    await dispatchInboundToLeadAnalysis(input)
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject(DEEPSEEK_LEAD_GENERATION)
    expect(rpc).toHaveBeenCalledWith('save_lead_score_v2', expect.objectContaining({ p_score: 4, p_threshold: 7 }))
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ last_message_id: 'new' }))
    expect(mocks.log).toHaveBeenCalledOnce()
  })

  it('descarta uma resposta longa substituída por outro lote', async () => {
    vi.useFakeTimers()
    const { rpc, update, rows, fetch } = simulate(config)
    fetch.mockImplementation(async () => {
      vi.advanceTimersByTime(100_000)
      rows.lead_intelligence = { analyzing_since: 'mais recente', last_message_id: 'novo' }
      return response(json, 'stop')
    })
    await dispatchInboundToLeadAnalysis(input)
    expect(fetch).toHaveBeenCalledOnce()
    expect(rpc).toHaveBeenCalledOnce()
    expect(update).not.toHaveBeenCalled()
  })

  it('não amplia a geração ou o tempo da Clara', async () => {
    const timer = vi.spyOn(AbortSignal, 'timeout')
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(response('ok', 'stop'))
    await executeAiInference({ ...prompt, config: { ...config, primaryTimeoutMs: 45_000 }, mode: 'auto_reply' })
    const body = JSON.parse(String(fetch.mock.calls[0][1]?.body))
    expect(body.max_tokens).toBe(1024)
    expect(body.thinking).toBeUndefined()
    expect(body.response_format).toBeUndefined()
    expect(timer).toHaveBeenCalledWith(45_000)
  })
})

it('reserva tempo independente para Go e API direta, inclusive após falha demorada', async () => {
  vi.useFakeTimers()
  const timer = vi.spyOn(AbortSignal, 'timeout')
  const fetch = vi.spyOn(global, 'fetch')
    .mockImplementationOnce(async (_, opts) => {
      vi.advanceTimersByTime(300_000)
      opts?.signal?.throwIfAborted()
      return new Response(null, { status: 503 })
    })
    .mockImplementationOnce(async (_, opts) => {
      vi.advanceTimersByTime(450_000)
      opts?.signal?.throwIfAborted()
      return response(json, 'stop')
    })
  const res = await executeAiInference({
    ...prompt, mode: 'lead_analysis', structuredOutputRequired: true,
    config: {
      ...go, fallbackEnabled: true, secondaryProvider: direct.provider, secondaryModel: direct.model,
      deepseekApiKey: 'test', primaryTimeoutMs: 45_000, secondaryTimeoutMs: 45_000,
    },
  })
  expect(res).toMatchObject({ provider: 'deepseek', text: json, fallbackUsed: true })
  expect(timer.mock.calls).toEqual([[600_000], [600_000]])
  expect(fetch).toHaveBeenCalledTimes(2)
  for (const [, opts] of fetch.mock.calls) expect(JSON.parse(String(opts?.body))).toMatchObject(DEEPSEEK_LEAD_GENERATION)
})
