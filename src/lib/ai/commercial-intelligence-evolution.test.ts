import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig } from './types'
import { buildConversationalSystemPrompt } from './prompt-builder'
import {
  isHandoffDeclaredInText,
  inferBoundaryTypeFromText,
  parseStructuredDecision,
} from './conversation-engine'
import { latestUserTurnText } from './query'
import { parseLeadAnalysisResult } from './lead-analysis-types'
import { buildLeadAnalysisSystemPrompt } from './lead-analysis-prompt'
import { getLeadContext } from './lead-context'
import { buildProfileFromData } from '@/lib/match/profile-builder'

// ============================================================
// Hoisted mocks for dispatchInboundToAiReply concurrency & handoff tests
// ============================================================
const h = vi.hoisted(() => ({
  loadAiConfig: vi.fn(),
  buildConversationContext: vi.fn(),
  executeConversationalTurn: vi.fn(),
  engineSendText: vi.fn(),
  sendPushToAccount: vi.fn(),
  enqueueAiReplyRecovery: vi.fn(),
  cancelPendingReplyRecovery: vi.fn(),
  state: {
    conv: null as Record<string, unknown> | null,
    freshConv: null as Record<string, unknown> | null,
    customerIdsSequence: [] as string[][],
    customerIdsCallIndex: 0,
    recentHumanMsgs: [] as { id: string }[],
    newerCustomerMsgs: [] as { id: string; created_at: string }[],
    midGenCustomerMsgs: [] as { id: string }[],
    messageById: {} as Record<string, { content_text?: string | null; transcript_text?: string | null }>,
    autoResponders: [] as { id: string }[],
    flowRuns: [] as { id: string }[],
    contact: { name: 'Ana Cliente' } as Record<string, unknown> | null,
    lockAcquired: true,
    updatePayloads: [] as Record<string, unknown>[],
  },
}))

vi.mock('./config', () => ({ loadAiConfig: h.loadAiConfig }))
vi.mock('./context', () => ({ buildConversationContext: h.buildConversationContext }))
vi.mock('./conversation-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./conversation-engine')>()
  return {
    ...actual,
    executeConversationalTurn: h.executeConversationalTurn,
  }
})
vi.mock('@/lib/flows/meta-send', () => ({
  engineSendText: h.engineSendText,
  engineSendMedia: vi.fn(),
}))
vi.mock('@/lib/push/send', () => ({ sendPushToAccount: h.sendPushToAccount }))
vi.mock('./reply-queue', () => ({
  enqueueAiReplyRecovery: h.enqueueAiReplyRecovery,
  cancelPendingReplyRecovery: h.cancelPendingReplyRecovery,
}))

vi.mock('./admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => {
      if (table === 'automations') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: () => chain,
          limit: () => Promise.resolve({ data: h.state.autoResponders, error: null }),
        }
        return chain
      }
      if (table === 'flow_runs') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          limit: () => Promise.resolve({ data: h.state.flowRuns, error: null }),
        }
        return chain
      }
      if (table === 'contacts') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({ data: h.state.contact, error: null }),
            }),
          }),
        }
      }
      if (table === 'properties') {
        return {
          select: () => ({
            eq: () =>
              Promise.resolve({
                data: [
                  { id: 'prop-flat', name: 'Flat Intermares' },
                  { id: 'prop-apto', name: 'Residencial Bessa' },
                ],
                error: null,
              }),
          }),
        }
      }
      if (table === 'ai_usage_log' || table === 'ai_outbound_intents') {
        return {
          insert: () => ({
            select: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'ok' }, error: null }) }),
            then: (res: (v: { error: null }) => unknown) => Promise.resolve({ error: null }).then(res),
          }),
          select: () => ({
            eq: () => ({
              eq: () => ({
                maybeSingle: () => Promise.resolve({ data: null, error: null }),
              }),
            }),
          }),
        }
      }
      if (table === 'messages') {
        let selectedCols = ''
        let eqSenderType: string | null = null
        let eqId: string | null = null
        let usedGt = false
        let usedGte = false
        const msgChain = {
          select: (cols: string) => {
            selectedCols = cols
            return msgChain
          },
          eq: (col: string, val: string) => {
            if (col === 'sender_type') eqSenderType = val
            if (col === 'id') eqId = val
            return msgChain
          },
          gt: () => {
            usedGt = true
            return msgChain
          },
          gte: () => {
            usedGte = true
            return msgChain
          },
          order: () => msgChain,
          maybeSingle: () => {
            if (eqId && h.state.messageById[eqId]) {
              return Promise.resolve({ data: h.state.messageById[eqId], error: null })
            }
            return Promise.resolve({ data: null, error: null })
          },
          limit: () => {
            if (usedGte && eqSenderType === 'agent') {
              return Promise.resolve({ data: h.state.recentHumanMsgs, error: null })
            }
            if (usedGt && eqSenderType === 'customer') {
              return Promise.resolve({
                data: h.state.newerCustomerMsgs.length > 0 ? h.state.newerCustomerMsgs : h.state.midGenCustomerMsgs,
                error: null,
              })
            }
            if (selectedCols.includes('content_text') && eqSenderType === 'customer') {
              const first = Object.values(h.state.messageById)[0]
              return Promise.resolve({ data: first ? [first] : [], error: null })
            }
            if (eqSenderType === 'customer') {
              const seq = h.state.customerIdsSequence
              const idx = Math.min(h.state.customerIdsCallIndex, Math.max(0, seq.length - 1))
              h.state.customerIdsCallIndex += 1
              const ids = seq[idx] ?? []
              return Promise.resolve({ data: ids.map((id) => ({ id })), error: null })
            }
            return Promise.resolve({ data: [], error: null })
          },
        }
        return msgChain
      }
      // conversations
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: () => Promise.resolve({ data: h.state.freshConv ?? h.state.conv, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          h.state.updatePayloads.push(payload)
          return { eq: () => Promise.resolve({ error: null }) }
        },
      }
    },
    rpc: (name: string) => {
      if (name === 'acquire_ai_conversation_lease') {
        return Promise.resolve({
          data: [{ acquired: h.state.lockAcquired, fencing_token: 1 }],
          error: null,
        })
      }
      if (name === 'verify_ai_conversation_lease' || name === 'renew_ai_conversation_lock') {
        return Promise.resolve({ data: true, error: null })
      }
      if (name === 'acquire_ai_conversation_lock') {
        return Promise.resolve({ data: h.state.lockAcquired, error: null })
      }
      if (name === 'release_ai_conversation_lock' || name === 'claim_ai_reply_slot') {
        return Promise.resolve({ data: true, error: null })
      }
      return Promise.resolve({ data: true, error: null })
    },
  }),
}))

import { dispatchInboundToAiReply } from './auto-reply'

const BASE_CONFIG: AiConfig = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  apiKey: 'sk-test-deepseek',
  systemPrompt: null,
  isActive: true,
  autoReplyEnabled: true,
  autoReplyMaxPerConversation: 8,
  safetyMessageLimit: 8,
  handoffAgentId: null,
  embeddingsApiKey: null,
}

describe('WACRM — Commercial Intelligence, Concurrency & Handoff Evolution', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.state.conv = {
      id: 'conv-flat-1',
      assigned_agent_id: null,
      ai_autoreply_disabled: false,
      ai_transfer_status: 'none',
      ai_handoff_summary: null,
      ai_reply_count: 0,
      property_id: 'prop-flat',
      ctwa_referral: { headline: 'Flat mobiliado em Intermares' },
    }
    h.state.freshConv = null
    h.state.customerIdsSequence = []
    h.state.customerIdsCallIndex = 0
    h.state.recentHumanMsgs = []
    h.state.newerCustomerMsgs = []
    h.state.midGenCustomerMsgs = []
    h.state.messageById = {}
    h.state.autoResponders = []
    h.state.flowRuns = []
    h.state.lockAcquired = true
    h.state.updatePayloads = []

    h.loadAiConfig.mockResolvedValue(BASE_CONFIG)
    h.buildConversationContext.mockResolvedValue([
      { role: 'user', content: 'Quero um apartamento.' },
      { role: 'user', content: '2 quartos.' },
    ])
    h.executeConversationalTurn.mockResolvedValue({
      responseText: 'Ah, entendi! Você procura um apartamento de 2 quartos. Podemos verificar outras opções mais alinhadas à sua busca. Você tem preferência por Intermares mesmo?',
      handoff: false,
      decision: {
        response_text: 'Ah, entendi! Você procura um apartamento de 2 quartos. Podemos verificar outras opções mais alinhadas à sua busca. Você tem preferência por Intermares mesmo?',
        transfer_required: false,
        boundary_type: null,
        reason: null,
        context_summary: 'Busca apartamento 2 quartos',
        suggested_next_action: null,
      },
      usage: null,
      validatedMediaToSend: [],
    })
    h.engineSendText.mockResolvedValue({ whatsapp_message_id: 'wa-1' })
    h.sendPushToAccount.mockResolvedValue(undefined)
    h.enqueueAiReplyRecovery.mockResolvedValue(undefined)
    h.cancelPendingReplyRecovery.mockResolvedValue(undefined)
  })

  // =========================================================================
  // 1. APROVEITAMENTO COMERCIAL & ANTI-REPETIÇÃO NO PROMPT (Cenários 1–30)
  // =========================================================================
  describe('Prompt Builder — Commercial Opportunity, Isolation Balance & Anti-Repetition', () => {
    const prompt = buildConversationalSystemPrompt({
      config: BASE_CONFIG,
      mode: 'auto_reply',
      isInitialContact: false,
      property: { id: 'prop-flat', name: 'Flat Intermares', stage: 'Pronto', rawStage: 'pronto' },
      propertyKnowledge: ['Flat mobiliado em Intermares, 25 m².'],
      leadContext: {
        contactName: 'Maria',
        aiScore: 5,
        aiScoreReason: null,
        summary: {
          operation: 'venda',
          purpose: ['moradia'],
          property_type: ['flat'],
          location: ['Intermares'],
          price_min: null,
          price_max: null,
          price_flex_max: null,
          bedrooms: [],
          features: [],
          profile: [],
          intent: 'pesquisa',
          stage_signal: null,
          notes: null,
        },
        tags: [],
        promptExcerpts: 'Tipologia desejada: flat',
      },
      structuredOutputRequired: true,
    })

    it('embeds the commercial opportunity principle across all incompatibility dimensions', () => {
      expect(prompt).toContain('APROVEITAMENTO DE OPORTUNIDADES COMERCIAIS')
      expect(prompt).toContain('NÃO uma atendente exclusiva do imóvel anunciado')
      expect(prompt).toContain('tipologia, quartos, bairro/região, orçamento/faixa de preço, venda vs locação, pronto vs lançamento')
      expect(prompt).toContain('sem nunca inventar estoque, empreendimentos, preços ou disponibilidade')
    })

    it('respects explicit opt-out and closure without unwanted insistence', () => {
      expect(prompt).toContain('RESPEITO AO ENCERRAMENTO EXPLÍCITO')
      expect(prompt).toContain('não tenho mais interesse')
      expect(prompt).toContain('não mande mais mensagens')
    })

    it('eliminates the 80% statistical question obligation and forbids repeating ignored questions', () => {
      expect(prompt).not.toContain('80%')
      expect(prompt).toContain('nunca obrigação mecânica), sem meta percentual')
      expect(prompt).toContain('não repita perguntas respondidas')
      expect(prompt).toContain('perguntas de qualificação que o cliente ignorou ou pulou')
      expect(prompt).toContain('Quero um apartamento." + "2 quartos.')
    })

    it('preserves technical isolation while explicitly allowing commercial pivots', () => {
      expect(prompt).toContain('ISOLAMENTO E ANCORAGEM')
      expect(prompt).toContain('NUNCA presuma ou misture dados de outros empreendimentos')
      expect(prompt).toContain('ATENÇÃO — NÃO ISOLAR OPORTUNIDADES COMERCIAIS')
      expect(prompt).toContain('boundary_type: "incompatible_demand"')
    })

    it('distinguishes ambiguous mismatch, partial need, and defined incompatible demand', () => {
      expect(prompt).toContain('SINAL AMBÍGUO (ex: "Vi agora que era um flat")')
      expect(prompt).toContain('NOVA NECESSIDADE PARCIAL')
      expect(prompt).toContain('NOVA NECESSIDADE DEFINIDA OU VERIFICAÇÃO PELA EQUIPE')
    })

    it('gives recent customer messages precedence over stale pre-extracted lead summaries', () => {
      expect(prompt).toContain('PRECEDÊNCIA TEMPORAL')
      expect(prompt).toContain('a mensagem mais recente do cliente SEMPRE prevalece sobre o resumo antigo')
    })
  })

  // =========================================================================
  // 2. CONSOLIDAÇÃO DE TURNO PARA RAG & RESOLUÇÃO (Cenários 21, 26)
  // =========================================================================
  describe('latestUserTurnText — Fragmented Consecutive Messages', () => {
    it('joins contiguous customer fragments from the active turn ("Quero um apartamento." + "2 quartos.")', () => {
      const turnText = latestUserTurnText([
        { role: 'user', content: 'Olá! Gostaria de saber sobre o flat mobiliado em Intermares.' },
        { role: 'assistant', content: 'Olá, tudo bem? Sou a Clara...' },
        { role: 'user', content: 'Vi agora que era um flat.' },
        { role: 'assistant', content: 'Isso mesmo, é um flat.' },
        { role: 'user', content: 'Quero um apartamento.' },
        { role: 'user', content: '2 quartos.' },
      ])
      expect(turnText).toBe('Quero um apartamento.\n2 quartos.')
    })

    it('caps overly long bursts without throwing', () => {
      const longTurn = latestUserTurnText(
        [{ role: 'user', content: 'a'.repeat(500) }, { role: 'user', content: 'b'.repeat(500) }],
        200,
      )
      expect(longTurn.length).toBeLessThanOrEqual(200)
      expect(longTurn.endsWith('b'.repeat(100))).toBe(true)
    })
  })

  // =========================================================================
  // 3. PROCESSAMENTO DE MENSAGENS CONSECUTIVAS & CONCORRÊNCIA (Cenários 31–47)
  // =========================================================================
  describe('auto-reply — Identity-Based Debounce, Re-Evaluation, Lock & Residual Window', () => {
    it('yields during debounce when a new customer message ID arrives even with delayed/same-second Meta timestamp', async () => {
      // Before debounce: ['msg-1']; After debounce: ['msg-2', 'msg-1']
      // Notice newerCustomerMsgs (timestamp-based) is EMPTY, proving ID-based detection works independently of clocks!
      h.state.customerIdsSequence = [['msg-1'], ['msg-2', 'msg-1']]
      h.state.newerCustomerMsgs = []

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-1',
        debounceMs: 10,
      })

      expect(h.executeConversationalTurn).not.toHaveBeenCalled()
      expect(h.engineSendText).not.toHaveBeenCalled()
    })

    it('discards stale reply and re-evaluates when "2 quartos." arrives during context/property/LLM execution', async () => {
      // 1st call (turn snapshot before context): ['msg-1']
      // 2nd call (post-LLM freshness check): ['msg-2', 'msg-1'] -> triggers re-eval!
      // 3rd call (post-re-eval freshness check): ['msg-2', 'msg-1'] -> fresh!
      // 4th call (post-send residual check): ['msg-2', 'msg-1'] -> clean!
      h.state.customerIdsSequence = [
        ['msg-1'],
        ['msg-2', 'msg-1'],
        ['msg-2', 'msg-1'],
        ['msg-2', 'msg-1'],
      ]

      h.buildConversationContext
        .mockResolvedValueOnce([{ role: 'user', content: 'Quero um apartamento.' }])
        .mockResolvedValueOnce([
          { role: 'user', content: 'Quero um apartamento.' },
          { role: 'user', content: '2 quartos.' },
        ])

      h.executeConversationalTurn
        .mockResolvedValueOnce({
          responseText: 'Quantos quartos você precisa?',
          handoff: false,
          decision: { response_text: 'Quantos quartos você precisa?', transfer_required: false, boundary_type: null, reason: null, context_summary: null, suggested_next_action: null },
          usage: null,
          validatedMediaToSend: [],
        })
        .mockResolvedValueOnce({
          responseText: 'Ah, entendi! Você procura um apartamento de 2 quartos. Você tem preferência por Intermares mesmo?',
          handoff: false,
          decision: { response_text: 'Ah, entendi! Você procura um apartamento de 2 quartos. Você tem preferência por Intermares mesmo?', transfer_required: false, boundary_type: null, reason: null, context_summary: null, suggested_next_action: null },
          usage: null,
          validatedMediaToSend: [],
        })

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-1',
        debounceMs: 0,
      })

      expect(h.executeConversationalTurn).toHaveBeenCalledTimes(2)
      expect(h.engineSendText).toHaveBeenCalledTimes(1)
      expect(h.engineSendText).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('apartamento de 2 quartos'),
        }),
      )
      expect(h.cancelPendingReplyRecovery).toHaveBeenCalledWith(expect.anything(), 'conv-flat-1', 'completed')
    })

    it('discards stale reply and enqueues recovery without silent drop when max re-evaluations are exceeded', async () => {
      // Every freshness check sees a brand-new message ID (msg-2, msg-3, msg-4)
      h.state.customerIdsSequence = [
        ['msg-1'],
        ['msg-2', 'msg-1'],
        ['msg-3', 'msg-2', 'msg-1'],
        ['msg-4', 'msg-3', 'msg-2', 'msg-1'],
      ]

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-1',
        debounceMs: 0,
      })

      // 1 initial + 2 re-evaluations = 3 calls, then defers cleanly without sending stale text
      expect(h.executeConversationalTurn).toHaveBeenCalledTimes(3)
      expect(h.engineSendText).not.toHaveBeenCalled()
      expect(h.enqueueAiReplyRecovery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          conversationId: 'conv-flat-1',
          inboundMessageId: 'msg-4',
          errorCode: 'mid_turn_reeval_limit',
        }),
      )
    })

    it('enqueues recovery safeguard on lock contention so concurrent messages are never silently dropped', async () => {
      h.state.lockAcquired = false

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-2',
        debounceMs: 0,
      })

      expect(h.engineSendText).not.toHaveBeenCalled()
      expect(h.enqueueAiReplyRecovery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          conversationId: 'conv-flat-1',
          inboundMessageId: 'msg-2',
          errorCode: 'lock_contention',
        }),
      )
    })

    it('enqueues recovery when a customer message arrives in the residual window during Meta send', async () => {
      // Turn snapshot: ['msg-1']; pre-send check: ['msg-1']; post-send residual check: ['msg-2', 'msg-1']
      h.state.customerIdsSequence = [['msg-1'], ['msg-1'], ['msg-2', 'msg-1']]

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-1',
        debounceMs: 0,
      })

      expect(h.engineSendText).toHaveBeenCalledTimes(1)
      expect(h.cancelPendingReplyRecovery).not.toHaveBeenCalled()
      expect(h.enqueueAiReplyRecovery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          conversationId: 'conv-flat-1',
          inboundMessageId: 'msg-2',
          errorCode: 'residual_window_message',
        }),
      )
    })
  })

  // =========================================================================
  // 4. ENCAMINHAMENTO HUMANO & CONTINUIDADE PÓS-TRANSFERÊNCIA (Cenários 48–58)
  // =========================================================================
  describe('Human Handoff — incompatible_demand Classification & Post-Handoff Continuity', () => {
    it('does NOT trigger false handoff on exploratory alternative question', () => {
      const exploratory =
        'Ah, entendi! Você procura um apartamento de 2 quartos. Podemos verificar outras opções mais alinhadas à sua busca. Você tem preferência por Intermares mesmo?'
      expect(isHandoffDeclaredInText(exploratory)).toBe(false)

      const parsed = parseStructuredDecision(
        JSON.stringify({
          response_text: exploratory,
          transfer_required: false,
          boundary_type: null,
          reason: null,
          context_summary: 'Busca apartamento 2 quartos',
          suggested_next_action: null,
        }),
      )
      expect(parsed.transfer_required).toBe(false)
    })

    it('forces transfer_required=true and boundary_type=incompatible_demand when Clara promises to route alternative search', () => {
      const promise =
        'Entendi sua busca! Vou encaminhar essas informações para nossa equipe verificar quais opções de apartamentos de 2 quartos podem te atender.'
      expect(isHandoffDeclaredInText(promise)).toBe(true)
      expect(inferBoundaryTypeFromText(promise, 'Quero um apartamento 2 quartos')).toBe('incompatible_demand')

      const parsed = parseStructuredDecision(
        JSON.stringify({
          response_text: promise,
          transfer_required: false, // model forgot to flip flag
          boundary_type: null,
        }),
      )
      expect(parsed.transfer_required).toBe(true)
      expect(parsed.boundary_type).toBe('incompatible_demand')
    })

    it('appends new customer info after pending_human without reactivating Clara or duplicating summary', async () => {
      const initialSummary =
        '[TRANSFERÊNCIA PELA IA]\nFronteira: incompatible_demand\nResumo: Busca apartamento de 2 quartos.'
      h.state.conv = {
        ...h.state.conv!,
        ai_autoreply_disabled: true,
        ai_transfer_status: 'pending_human',
        ai_handoff_summary: initialSummary,
      }
      h.state.messageById['msg-post-1'] = { content_text: 'Pode ser até R$ 600 mil no Bessa.' }

      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-post-1',
        debounceMs: 0,
      })

      // Clara stays silent and sends no duplicate push
      expect(h.executeConversationalTurn).not.toHaveBeenCalled()
      expect(h.engineSendText).not.toHaveBeenCalled()
      expect(h.sendPushToAccount).not.toHaveBeenCalled()

      // Summary was enriched while preserving original note
      expect(h.state.updatePayloads).toContainEqual({
        ai_handoff_summary: `${initialSummary}\n[Atualização pós-encaminhamento]: Pode ser até R$ 600 mil no Bessa.`,
      })

      // Idempotency: calling again with the already-appended summary does NOT duplicate
      h.state.updatePayloads = []
      h.state.conv = {
        ...h.state.conv!,
        ai_handoff_summary: `${initialSummary}\n[Atualização pós-encaminhamento]: Pode ser até R$ 600 mil no Bessa.`,
      }
      await dispatchInboundToAiReply({
        accountId: 'acct-1',
        conversationId: 'conv-flat-1',
        contactId: 'contact-1',
        configOwnerUserId: 'user-1',
        inboundMessageId: 'msg-post-1',
        debounceMs: 0,
      })
      expect(h.state.updatePayloads).toHaveLength(0)
    })
  })

  // =========================================================================
  // 5. CRM, VENDA VS LOCAÇÃO, ORIGEM VS NECESSIDADE ATUAL (Cenários 6–7, 28–30, 69–70)
  // =========================================================================
  describe('CRM Commercial Operation, Lead Analysis & Match Alignment', () => {
    it('extracts and sanitizes operation (venda/locacao/indefinido) in Lead Analysis', () => {
      const sysPrompt = buildLeadAnalysisSystemPrompt()
      expect(sysPrompt).toContain('"operation"')
      expect(sysPrompt).toContain('Never assume the advertised neighborhood or advertised price')

      const rental = parseLeadAnalysisResult(
        JSON.stringify({
          summary: {
            operation: 'aluguel',
            purpose: ['moradia'],
            property_type: ['apartamento'],
            location: ['Bessa'],
            price_min: null,
            price_max: 3500,
            price_flex_max: null,
            bedrooms: [2],
            features: [],
            profile: [],
            intent: 'interesse',
            stage_signal: null,
            notes: 'Não quer flat; busca apartamento de 2 quartos para locação.',
          },
          tag_changes: [],
          stage_suggestion: { should_suggest: false, target_stage_name: null, justification: null, score: null },
          lead_score: { value: 6, reason: 'Definiu tipologia e orçamento' },
        }),
      )
      expect(rental?.summary.operation).toBe('locacao')

      const unknown = parseLeadAnalysisResult(
        JSON.stringify({
          summary: {
            purpose: [],
            property_type: ['apartamento'],
            location: [],
            price_min: null,
            price_max: null,
            price_flex_max: null,
            bedrooms: [2],
            features: [],
            profile: [],
            intent: 'pesquisa',
            stage_signal: null,
            notes: null,
          },
          tag_changes: [],
          stage_suggestion: null,
          lead_score: null,
        }),
      )
      expect(unknown?.summary.operation).toBe('indefinido')
    })

    it('preserves CTWA ad origin while prioritizing current need & excluding rejected flat in Match profile', () => {
      const profile = buildProfileFromData(
        {
          id: 'contact-1',
          account_id: 'acct-1',
          name: 'Ana',
          phone: '5583999999999',
          ai_score: 6,
          paused_at: null,
          archived_at: null,
        },
        {
          summary: {
            operation: 'locacao',
            purpose: ['moradia'],
            property_type: ['apartamento'],
            location: [],
            bedrooms: [2],
            notes: 'Não quer flat; busca apartamento de 2 quartos para alugar.',
          },
        },
        [
          {
            source: 'ctwa',
            originally_from_ctwa: true,
            tags: { id: 't1', name: 'Flat', category: 'Tipo de imóvel' },
          },
          {
            source: 'ctwa',
            originally_from_ctwa: true,
            tags: { id: 't2', name: 'Intermares', category: 'Bairro' },
          },
        ],
        {
          ctwa_referral: {
            source_id: 'ad-flat-intermares',
            headline: 'Flat mobiliado à venda em Intermares',
          },
        },
      )

      // Rental operation overrides sale CTWA headline
      expect(profile.operation).toBe('locacao')
      // Rejected typology ('flat') is excluded even though CTWA tag had 'Flat'
      expect(profile.excludedPropertyTypes).toContain('flat')
      expect(profile.propertyTypes).toContain('apartamento')
      expect(profile.propertyTypes).not.toContain('Flat')
      expect(profile.bedrooms).toContain(2)
    })

    it('surfaces confirmed commercial operation in getLeadContext and states recent-message precedence', async () => {
      const fakeDb = {
        from: (table: string) => ({
          select: () => ({
            eq: () => {
              if (table === 'contact_tags') {
                return Promise.resolve({ data: [], error: null })
              }
              return {
                eq: () => ({
                  maybeSingle: () => {
                    if (table === 'contacts') {
                      return Promise.resolve({ data: { name: 'Ana', ai_score: 6, ai_score_reason: null }, error: null })
                    }
                    return Promise.resolve({
                      data: {
                        summary: {
                          operation: 'locacao',
                          purpose: ['moradia'],
                          property_type: ['apartamento'],
                          location: [],
                          bedrooms: [2],
                        },
                      },
                      error: null,
                    })
                  },
                }),
              }
            },
          }),
        }),
      } as unknown as SupabaseClient

      const ctx = await getLeadContext(fakeDb, 'acct-1', 'contact-1')
      expect(ctx?.promptExcerpts).toContain('Modalidade comercial confirmada: Locação/Aluguel')
      expect(ctx?.promptExcerpts).toContain('Quartos desejados: 2 dormitórios')
      expect(ctx?.promptExcerpts).toContain('a mensagem mais recente do cliente SEMPRE prevalece')
    })
  })
})
