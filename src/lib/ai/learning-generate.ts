import type { SupabaseClient } from '@supabase/supabase-js'

import { loadAiConfig } from './config'
import { executeAiInference } from './provider-manager'
import { logAiUsage } from './usage'
import { buildLearningScanSystemPrompt, buildLearningScanUserPrompt, type LearningScanMessage } from './learning-prompt'
import { parseLearningScanResult, type LearningCandidate } from './learning-types'
import {
  LEARNING_INITIAL_WINDOW_DAYS,
  LEARNING_SCAN_MESSAGE_LIMIT,
  LEARNING_SCAN_MAX_OUTPUT_TOKENS,
  meetsLearningConfidenceThreshold,
} from './learning-config'
import { effectiveMessageText } from './message-text'
import {
  applyPropertySubjectiveLearning,
} from './property-learning-apply'
import {
  findConversationEvidence,
  normalizeForMatch,
  recordPropertyLearningEvidence,
  resolvePropertyIdentity,
} from './property-identity'
import {
  MAX_LEGACY_REVALIDATION_PER_RUN,
  evaluatePropertyGate,
  evidenceSummary,
  factHashFor,
  loadLegacyPropertyPendingBatch,
  loadPropertyEvidenceCorpus,
  markLegacyRevalidated,
  persistLearningEvidence,
  propertyGroupKey,
  propertyNameGroupKey,
  readPropertyLearningGateMode,
  recordLearningAudit,
  resolveGatePropertyIdentity,
  type EvidenceCorpus,
  type GateResult,
  type LegacyPropertySuggestion,
  type PropertyGateMode,
} from './learning-evidence'
import { inferScopeFromKnowledgeType, type MemoryKnowledgeType, type MemoryScope } from './memory'
import { consolidateMemory } from './memory-consolidation'
import type { AiConfig } from './types'

/** Prompt stays bounded regardless of how big the KB/pending queue gets. */
const MAX_KNOWN_TITLES = 100
const TITLE_MAX_LENGTH = 200
/** Página da fila dedicada de pendências de imóvel (sem o teto de 100). */
const PROPERTY_PENDING_PAGE_SIZE = 500

function normalizeTitle(s: string): string {
  return s.trim().toLowerCase()
}

interface MessageRow {
  id: string
  conversation_id: string
  sender_type: 'customer' | 'agent' | 'bot'
  sender_id: string | null
  content_type: string
  content_text: string | null
  transcript_text: string | null
  created_at: string
  conversations: {
    account_id: string
    property_id: string | null
    contact_id: string | null
    ctwa_referral: { source_id?: string } | null
    properties: { name: string } | null
  }
}

interface PendingPropertyRow {
  id: string
  title: string
  payload: Record<string, unknown>
  created_at: string
  last_learning_revalidated_at: string | null
}

export interface LearningGenerationResult {
  created: number
  touched: number
  autoApproved: number
  keptPending: number
  revalidated: number
}

/** First name only ("Ronaldo Meira" → "Ronaldo") — matches how the scan
 *  prompt's own examples refer to corretores, and keeps transcript lines
 *  short. */
function firstName(fullName: string): string {
  return fullName.trim().split(/\s+/)[0] || fullName
}

/** Resolves a model-reported `agent_name` ("Ronaldo", "Thatianna Oliveira"...)
 *  back to the account's real profile — case-insensitive match against
 *  either the first name or the full name. Returns null (never a guess)
 *  when it doesn't clearly match exactly one profile: an unattributed
 *  style memory (agent_id: null, "the team in general") is always safer
 *  than misattributing Thatianna's phrasing to Ronaldo. */
function resolveAgentIdByName(
  agentName: string | null | undefined,
  profiles: { user_id: string; full_name: string }[],
): string | null {
  if (!agentName) return null
  const needle = agentName.trim().toLowerCase()
  if (!needle) return null
  const matches = profiles.filter(
    (p) => p.full_name.toLowerCase() === needle || firstName(p.full_name).toLowerCase() === needle,
  )
  return matches.length === 1 ? matches[0].user_id : null
}

/**
 * Scans one account's recent messages (since the last scan) for
 * recurring, consistent patterns worth remembering, and writes each
 * as a `pending` `ai_suggestions` row (category `learning`).
 *
 * DEM-008: conhecimento de EMPREENDIMENTO (`scope='property'`) só é
 * aprovado automaticamente quando o código — nunca a IA — prova a mesma
 * informação em >= 3 conversas distintas vinculadas ao mesmo imóvel por
 * `conversations.property_id`, com autoria humana confirmada, suporte
 * determinístico, sem pergunta/relato/negação e sem dado comercial.
 * `occurrence_count`/`confidence`/`is_isolated` são sinal de entrada,
 * nunca prova. Todo o resto permanece pendente para revisão humana.
 * Escopos global/ad/conversa mantêm o comportamento anterior.
 *
 * Idempotent, backlog-safe cursor: `learning_last_scanned_at` only ever
 * advances to the `created_at` of the LAST message actually read in this
 * run — never to "now" — so a batch capped by LEARNING_SCAN_MESSAGE_LIMIT
 * never silently skips the overflow (it's read on the next run instead),
 * and a batch whose model output fails to parse still moves forward
 * instead of retrying the exact same (deterministically failing) window
 * forever.
 */
export async function generateLearningSuggestions(
  db: SupabaseClient,
  accountId: string,
): Promise<LearningGenerationResult> {
  const empty: LearningGenerationResult = {
    created: 0,
    touched: 0,
    autoApproved: 0,
    keptPending: 0,
    revalidated: 0,
  }

  const config = await loadAiConfig(db, accountId)
  if (!config) return empty

  const gateMode: PropertyGateMode = readPropertyLearningGateMode()

  const { data: configRow } = await db
    .from('ai_configs')
    .select('learning_last_scanned_at')
    .eq('account_id', accountId)
    .maybeSingle()
  const since =
    (configRow?.learning_last_scanned_at as string | null) ??
    new Date(Date.now() - LEARNING_INITIAL_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString()

  // Scoped to the account via an inner join on conversations rather than
  // prefetching conversation ids into an `.in()` list: with hundreds of
  // conversations, that list alone pushed the request URL past PostgREST's
  // ~16KB header limit (HeadersOverflowError), silently breaking this scan.
  const { data: msgRows, error: msgError } = await db
    .from('messages')
    .select(
      'id, conversation_id, sender_type, sender_id, content_type, content_text, transcript_text, created_at, conversations!inner(account_id, property_id, contact_id, ctwa_referral, properties(name))',
    )
    .eq('conversations.account_id', accountId)
    .in('content_type', ['text', 'audio'])
    .gt('created_at', since)
    .order('created_at', { ascending: true })
    .limit(LEARNING_SCAN_MESSAGE_LIMIT)
  if (msgError) {
    console.error('[learning generate] failed to load messages:', msgError)
    return empty
  }

  const rows = (msgRows ?? []) as unknown as MessageRow[]
  const textRows = rows
    .map((m) => ({ m, text: effectiveMessageText(m) }))
    .filter((r): r is { m: MessageRow; text: string } => r.text !== null)

  let corpus: EvidenceCorpus | null = null
  async function getCorpus(): Promise<EvidenceCorpus> {
    if (!corpus) corpus = await loadPropertyEvidenceCorpus(db, accountId)
    return corpus
  }

  let revalidated = 0

  if (textRows.length === 0) {
    // Nothing to learn from, but the legacy queue still needs to rotate
    // (and the window itself was fully checked) — only then advance the
    // cursor to "now".
    const result = await revalidateLegacyPropertyQueue()
    revalidated += result.revalidated
    await db.from('ai_configs').update({ learning_last_scanned_at: new Date().toISOString() }).eq('account_id', accountId)
    return { ...empty, revalidated }
  }

  // The cursor for THIS run, regardless of what happens below (parse
  // failure included) — the exact created_at of the last message actually
  // read. Messages past LEARNING_SCAN_MESSAGE_LIMIT stay > this cursor and
  // get picked up next run; nothing already read here is ever re-read.
  const nextCursor = textRows[textRows.length - 1].m.created_at

  const { data: profileRows } = await db.from('profiles').select('user_id, full_name').eq('account_id', accountId)
  const profiles = (profileRows ?? []) as { user_id: string; full_name: string }[]
  const profileByUserId = new Map(profiles.map((p) => [p.user_id, p.full_name]))

  function speakerFor(m: MessageRow): { role: LearningScanMessage['speakerRole']; label: string } {
    if (m.sender_type === 'customer') return { role: 'cliente', label: 'Cliente' }
    if (m.sender_type === 'bot') return { role: 'clara', label: 'Clara' }
    const name = m.sender_id ? profileByUserId.get(m.sender_id) : null
    return name ? { role: 'ronaldo_ou_tatianna', label: firstName(name) } : { role: 'outro_atendente', label: 'Atendente' }
  }

  const scanMessages: LearningScanMessage[] = textRows.map(({ m, text }) => {
    const speaker = speakerFor(m)
    return {
      conversationId: m.conversation_id,
      propertyName: m.conversations.properties?.name ?? null,
      adId: m.conversations.ctwa_referral?.source_id ?? null,
      speakerRole: speaker.role,
      speakerLabel: speaker.label,
      text,
    }
  })

  // Anti-hallucination guards: an ad_id/conversation_id the model reports
  // must be one it actually saw in this batch — never trusted blindly,
  // since a fabricated id would otherwise let a candidate through
  // resolveScope below with a syntactically valid but meaningless target.
  const knownAdIds = new Set(scanMessages.map((m) => m.adId).filter((v): v is string => Boolean(v)))
  const knownConversationIds = new Set(scanMessages.map((m) => m.conversationId))
  const contactIdByConversation = new Map(
    textRows.map((r) => [r.m.conversation_id, r.m.conversations.contact_id] as const),
  )

  // Whether ANY message informing this batch came from a transcribed
  // voice note (customer or agent) — tags every memory this run produces
  // as (partly) audio-derived.
  const hasAudioEvidence = textRows.some((r) => r.m.content_type === 'audio')

  const [{ data: docRows }, { data: pendingRows }] = await Promise.all([
    db.from('ai_knowledge_documents').select('title').eq('account_id', accountId).limit(MAX_KNOWN_TITLES),
    db
      .from('ai_suggestions')
      .select('id, title, payload')
      .eq('account_id', accountId)
      .eq('category', 'learning')
      .eq('status', 'pending')
      .limit(MAX_KNOWN_TITLES),
  ])
  const knownDocTitles = new Set((docRows ?? []).map((d) => normalizeTitle(d.title as string)))
  const pendingByTitle = new Map(
    ((pendingRows ?? []) as { id: string; title: string; payload: Record<string, unknown> }[]).map(
      (r) => [normalizeTitle(r.title), r],
    ),
  )
  const knownTitles = [
    ...(docRows ?? []).map((d) => d.title as string),
    ...(pendingRows ?? []).map((r) => r.title as string),
  ].slice(0, MAX_KNOWN_TITLES)

  // ============================================================
  // Página dedicada de pendências de imóvel (>100, paginada) — a mapa
  // por título continua servindo só para dedupe de KB (B3).
  // ============================================================
  const propertyPending = new Map<string, PendingPropertyRow>()
  const propertyPendingByName = new Map<string, PendingPropertyRow>()
  {
    let from = 0
    for (;;) {
      const { data, error } = await db
        .from('ai_suggestions')
        .select('id, title, payload, created_at, last_learning_revalidated_at')
        .eq('account_id', accountId)
        .eq('category', 'learning')
        .eq('status', 'pending')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PROPERTY_PENDING_PAGE_SIZE - 1)
      if (error || !data) {
        if (error) console.error('[learning generate] failed to load property pending page:', error)
        break
      }
      const page = data as unknown as PendingPropertyRow[]
      for (const row of page) {
        const payload = (row.payload ?? {}) as Record<string, unknown>
        if (String(payload.scope ?? '') !== 'property') continue
        const type = typeof payload.type === 'string' ? payload.type : ''
        const propertyId = typeof payload.property_id === 'string' ? payload.property_id : null
        const propertyName = typeof payload.property_name === 'string' ? payload.property_name : null
        propertyPending.set(
          propertyGroupKey({
            accountId,
            scope: 'property',
            knowledgeType: type,
            propertyId,
            propertyName,
            title: row.title,
          }),
          row,
        )
        const nameKey = propertyNameGroupKey({
          accountId,
          scope: 'property',
          knowledgeType: type,
          propertyName,
          title: row.title,
        })
        if (nameKey) propertyPendingByName.set(nameKey, row)
      }
      if (page.length < PROPERTY_PENDING_PAGE_SIZE) break
      from += PROPERTY_PENDING_PAGE_SIZE
    }
  }

  const systemPrompt = buildLearningScanSystemPrompt()
  const userPrompt = buildLearningScanUserPrompt({ messages: scanMessages, knownTitles })

  let candidates: LearningCandidate[] | null = null
  try {
    const res = await executeAiInference({
      config,
      db,
      accountId,
      conversationId: null,
      mode: 'learning',
      systemPrompt,
      messages: [{ role: 'user' as const, content: userPrompt }],
      maxOutputTokens: LEARNING_SCAN_MAX_OUTPUT_TOKENS,
      structuredOutputRequired: true,
      logUsage: false,
    })
    await logAiUsage(db, {
      accountId,
      conversationId: null,
      mode: 'learning',
      provider: res.provider,
      model: res.model,
      usage: res.usage,
      latencyMs: res.latencyMs,
      fallbackUsed: res.fallbackUsed,
      attemptNumber: res.attemptCount,
    })
    candidates = parseLearningScanResult(res.text)
    if (candidates === null) {
      console.warn(
        '[learning generate] model output was not valid JSON — advancing cursor anyway (idempotent backlog recovery), snippet:',
        res.text.slice(0, 300),
      )
    }
  } catch (err) {
    console.error('[learning generate] provider call failed — will retry this exact window next run:', err)
    return empty
  }

  // Lazily resolved account owner — only needed by the property_subjective
  // automatic path.
  let ownerUserId: string | null | undefined
  async function getOwnerUserId(): Promise<string | null> {
    if (ownerUserId === undefined) {
      const { data } = await db.from('accounts').select('owner_user_id').eq('id', accountId).maybeSingle()
      ownerUserId = (data?.owner_user_id as string | null) ?? null
    }
    return ownerUserId
  }

  let autoApproved = 0
  let keptPending = 0

  // ============================================================
  // Gate de imóvel — decisão + aplicação + auditoria
  // ============================================================

  async function evaluateCandidate(info: string, propertyName: string | null): Promise<GateResult> {
    const evidenceCorpus = await getCorpus()
    const identity = await resolveGatePropertyIdentity(db, accountId, info, propertyName)
    return evaluatePropertyGate({ info, corpus: evidenceCorpus, identity, mode: gateMode })
  }

  async function applyApprovedProperty(
    suggestionId: string,
    knowledgeType: string,
    info: string,
    gate: GateResult,
  ): Promise<Record<string, unknown>> {
    if (!gate.propertyId) return {}
    if (knowledgeType === 'property_subjective') {
      const owner = await getOwnerUserId()
      if (!owner) return {}
      const applied = await applyPropertySubjectiveLearning(db, accountId, config as AiConfig, owner, {
        // NUNCA propertyName aqui: re-resolver poderia criar imóvel.
        propertyId: gate.propertyId,
        info,
        verifiedSentences: gate.verifiedSentences.length > 0 ? gate.verifiedSentences : [info],
      })
      if (!applied) return {}
      return {
        applied_target: 'property_subjective',
        applied_property_id: applied.propertyId,
        previous_subjective_knowledge: applied.previousKnowledge,
        auto_applied: true,
        auto_applied_reason: 'verified_in_3_linked_conversations',
      }
    }

    const supports = gate.evidence.filter((e) => e.support === 'supports')
    const byConversation = new Map<string, (typeof supports)[number]>()
    for (const e of supports) if (!byConversation.has(e.conversationId)) byConversation.set(e.conversationId, e)
    const evidence = Array.from(byConversation.values()).map((e) => ({
      kind: 'conversation' as const,
      conversationId: e.conversationId,
      messageId: e.messageId,
      agentId: e.agentId,
      verified: true,
    }))
    const result = await consolidateMemory(db, {
      accountId,
      scope: 'property',
      knowledgeType: knowledgeType as MemoryKnowledgeType,
      title: info.slice(0, TITLE_MAX_LENGTH),
      content: info,
      propertyId: gate.propertyId,
      sourceType: hasAudioEvidence ? 'audio_transcript' : 'learning_scan',
      evidence,
      verifiedEvidenceOnly: true,
      metadata: { learning_origin: 'auto_gate', suggestion_id: suggestionId },
    })
    if (!result.memory) return {}
    return {
      applied_target: 'memory:property',
      applied_memory_id: result.memory.id,
      applied_memory_status: result.memory.status,
      consolidation_action: result.action,
      auto_applied: true,
      auto_applied_reason: 'verified_in_3_linked_conversations',
    }
  }

  /**
   * Persiste prova + auditoria e promove a pendência a aprovada quando o
   * gate autoriza. A transição pending→approved é condicional, para nunca
   * correr com uma aprovação humana nem aprovar duas vezes.
   */
  async function decideAndApply(
    suggestionId: string,
    knowledgeType: string,
    info: string,
    gate: GateResult,
    basePayload: Record<string, unknown>,
  ): Promise<{ approvedNow: boolean }> {
    const checkedAt = new Date().toISOString()
    const summary = evidenceSummary(gate, checkedAt)
    const payload: Record<string, unknown> = {
      ...basePayload,
      property_id: gate.propertyId ?? basePayload.property_id ?? null,
      learning_evidence: summary,
    }

    if (gate.propertyId) {
      await persistLearningEvidence(db, {
        accountId,
        suggestionId,
        propertyId: gate.propertyId,
        factHash: factHashFor(info),
        evidence: gate.evidence,
      })
    }

    if (gate.decision !== 'auto_approved' || !gate.propertyId) {
      await db
        .from('ai_suggestions')
        .update({ payload })
        .eq('id', suggestionId)
        .eq('account_id', accountId)
        .eq('status', 'pending')
      await recordLearningAudit(db, {
        accountId,
        suggestionId,
        propertyId: gate.propertyId,
        knowledgeType,
        mode: gateMode,
        decision: 'kept_pending',
        reason: gate.reason,
        distinctConversations: gate.distinctConversations,
        evidenceCount: gate.evidenceCount,
      })
      return { approvedNow: false }
    }

    // Aplica primeiro (idempotente) e só then reivindica o status — assim
    // um crash entre as duas etapas não perde a aplicação.
    let extra: Record<string, unknown> = {}
    try {
      extra = await applyApprovedProperty(suggestionId, knowledgeType, info, gate)
    } catch (err) {
      console.error('[learning generate] property auto-apply failed:', err)
      // Sem aplicação não há aprovação: mantém pendente (fail-closed).
      await recordLearningAudit(db, {
        accountId,
        suggestionId,
        propertyId: gate.propertyId,
        knowledgeType,
        mode: gateMode,
        decision: 'kept_pending',
        reason: 'apply_failed',
        distinctConversations: gate.distinctConversations,
        evidenceCount: gate.evidenceCount,
      })
      await db
        .from('ai_suggestions')
        .update({ payload })
        .eq('id', suggestionId)
        .eq('account_id', accountId)
        .eq('status', 'pending')
      return { approvedNow: false }
    }
    if (!extra.applied_target) {
      await recordLearningAudit(db, {
        accountId,
        suggestionId,
        propertyId: gate.propertyId,
        knowledgeType,
        mode: gateMode,
        decision: 'kept_pending',
        reason: 'apply_failed',
        distinctConversations: gate.distinctConversations,
        evidenceCount: gate.evidenceCount,
      })
      await db
        .from('ai_suggestions')
        .update({ payload })
        .eq('id', suggestionId)
        .eq('account_id', accountId)
        .eq('status', 'pending')
      return { approvedNow: false }
    }

    const { data: claimed } = await db
      .from('ai_suggestions')
      .update({
        status: 'approved',
        resolved_at: new Date().toISOString(),
        resolved_by: null,
        payload: { ...payload, ...extra },
      })
      .eq('id', suggestionId)
      .eq('account_id', accountId)
      .eq('status', 'pending')
      .select('id')
      .maybeSingle()

    if (!claimed) {
      // Uma aprovação humana venceu a corrida; a aplicação acima é
      // idempotente e a auditoria de aprovação humana é a que vale.
      return { approvedNow: false }
    }

    await recordLearningAudit(db, {
      accountId,
      suggestionId,
      propertyId: gate.propertyId,
      knowledgeType,
      mode: gateMode,
      decision: 'auto_approved',
      reason: gate.reason,
      distinctConversations: gate.distinctConversations,
      evidenceCount: gate.evidenceCount,
    })
    return { approvedNow: true }
  }

  async function upsertPropertyCandidate(c: LearningCandidate, title: string): Promise<{
    created: number
    touched: number
    approvedNow: boolean
  }> {
    const info = c.info.trim()
    if (!info) return { created: 0, touched: 0, approvedNow: false }
    const gate = await evaluateCandidate(info, c.property_name ?? null)
    const knowledgeType = c.type
    const idKey = propertyGroupKey({
      accountId,
      scope: 'property',
      knowledgeType,
      propertyId: gate.propertyId,
      propertyName: c.property_name ?? null,
      title,
    })
    const nameKey = propertyNameGroupKey({
      accountId,
      scope: 'property',
      knowledgeType,
      propertyName: c.property_name ?? null,
      title,
    })
    const existing = propertyPending.get(idKey) ?? (nameKey ? propertyPendingByName.get(nameKey) : undefined)

    if (existing) {
      const prevCount =
        typeof existing.payload?.occurrence_count === 'number'
          ? (existing.payload.occurrence_count as number)
          : 1
      const mergedPayload: Record<string, unknown> = {
        ...existing.payload,
        occurrence_count: prevCount + c.occurrence_count,
        // D2: migra a linha legada para a chave por id quando resolvido.
        property_id: gate.propertyId ?? existing.payload?.property_id ?? null,
        property_name: existing.payload?.property_name ?? c.property_name ?? null,
      }
      const { approvedNow } = await decideAndApply(existing.id, knowledgeType, info, gate, mergedPayload)
      // Mantém o mapa coerente para o resto da rodada.
      propertyPending.set(idKey, { ...existing, payload: mergedPayload })
      return { created: 0, touched: 1, approvedNow }
    }

    const basePayload: Record<string, unknown> = {
      type: c.type,
      scope: 'property',
      info,
      context_summary: c.context_summary,
      application: c.application,
      occurrence_count: c.occurrence_count,
      confidence: c.confidence,
      property_name: c.property_name ?? null,
      property_id: gate.propertyId,
      ad_id: null,
      conversation_id: null,
      contact_id: null,
      agent_name: c.agent_name ?? null,
      agent_id: null,
      origin_includes_audio: hasAudioEvidence,
      origin: 'Detectado automaticamente em conversas recentes',
    }

    const { data: inserted, error: insertError } = await db
      .from('ai_suggestions')
      .insert({
        account_id: accountId,
        category: 'learning',
        title,
        description: c.context_summary,
        payload: basePayload,
        status: 'pending',
      })
      .select('id')
      .single()
    if (insertError || !inserted) {
      console.error('[learning generate] insert failed:', insertError)
      return { created: 0, touched: 0, approvedNow: false }
    }
    const suggestionId = (inserted as { id: string }).id
    propertyPending.set(idKey, {
      id: suggestionId,
      title,
      payload: basePayload,
      created_at: new Date().toISOString(),
      last_learning_revalidated_at: null,
    })
    if (nameKey) {
      propertyPendingByName.set(nameKey, {
        id: suggestionId,
        title,
        payload: basePayload,
        created_at: new Date().toISOString(),
        last_learning_revalidated_at: null,
      })
    }
    const { approvedNow } = await decideAndApply(suggestionId, knowledgeType, info, gate, basePayload)
    return { created: 1, touched: 0, approvedNow }
  }

  /**
   * Fila legada: até 25 por conta/rodada, ordenada por cursor nulo/mais
   * antigo e `created_at`. Reaplica a MESMA regra contra as mensagens
   * originais; sem prova, permanece pendente e anotada.
   */
  async function revalidateLegacyPropertyQueue(): Promise<{ revalidated: number }> {
    const batch: LegacyPropertySuggestion[] = await loadLegacyPropertyPendingBatch(
      db,
      accountId,
      MAX_LEGACY_REVALIDATION_PER_RUN,
    )
    let count = 0
    for (const row of batch) {
      const info = typeof row.payload.info === 'string' ? row.payload.info.trim() : ''
      const knowledgeType = typeof row.payload.type === 'string' ? row.payload.type : 'property_fact'
      if (!info) {
        await markLegacyRevalidated(db, accountId, row.id)
        count++
        continue
      }
      try {
        const gate = await evaluateCandidate(info, row.property_name)
        await decideAndApply(row.id, knowledgeType, info, gate, row.payload)
      } catch (err) {
        console.error('[learning generate] legacy revalidation failed:', err)
      } finally {
        await markLegacyRevalidated(db, accountId, row.id)
      }
      count++
    }
    return { revalidated: count }
  }

  // Non-property scopes keep the previous behavior (global/ad/conversation).
  async function resolveScopeTarget(
    scope: MemoryScope,
    c: LearningCandidate,
  ): Promise<{ propertyId: string | null; adId: string | null; conversationId: string | null; contactId: string | null }> {
    if (scope === 'ad') {
      const adId = c.ad_id && knownAdIds.has(c.ad_id) ? c.ad_id : null
      return { propertyId: null, adId, conversationId: null, contactId: null }
    }
    if (scope === 'conversation') {
      const conversationId = c.conversation_id && knownConversationIds.has(c.conversation_id) ? c.conversation_id : null
      return {
        propertyId: null,
        adId: null,
        conversationId,
        contactId: conversationId ? contactIdByConversation.get(conversationId) ?? null : null,
      }
    }
    return { propertyId: null, adId: null, conversationId: null, contactId: null }
  }

  async function tryAutoConsolidate(
    payload: Record<string, unknown>,
    scope: MemoryScope,
  ): Promise<{ approved: boolean; extra: Record<string, unknown> }> {
    const adId = (payload.ad_id as string | null) ?? null
    const conversationId = (payload.conversation_id as string | null) ?? null
    const contactId = (payload.contact_id as string | null) ?? null
    const agentId = (payload.agent_id as string | null) ?? null
    const learningType = payload.type as MemoryKnowledgeType
    const info = typeof payload.info === 'string' ? payload.info.trim() : ''
    if (!info) return { approved: false, extra: {} }

    if (scope === 'property') return { approved: false, extra: {} } // só pelo gate
    // language_style tem destino próprio (ai_configs.team_presentation).
    if (learningType === 'language_style') return { approved: false, extra: {} }
    if (scope === 'ad' && !adId) return { approved: false, extra: {} }
    if (scope === 'conversation' && !conversationId) return { approved: false, extra: {} }

    const title = info.slice(0, TITLE_MAX_LENGTH)
    const evidence = conversationId
      ? ({ kind: 'conversation', conversationId } as const)
      : ({ kind: 'message', messageId: `learning-scan:${nextCursor}:${normalizeTitle(title)}` } as const)

    try {
      const result = await consolidateMemory(db, {
        accountId,
        scope,
        knowledgeType: learningType,
        title,
        content: info,
        adId,
        conversationId,
        contactId,
        agentId,
        sourceType: hasAudioEvidence ? 'audio_transcript' : 'learning_scan',
        evidence,
        metadata: { learning_origin: 'auto_consolidated' },
      })
      if (!result.memory) return { approved: false, extra: {} }

      return {
        approved: true,
        extra: {
          applied_target: `memory:${scope}`,
          applied_memory_id: result.memory.id,
          applied_memory_status: result.memory.status,
          consolidation_action: result.action,
          auto_applied: true,
          auto_applied_reason: 'common_knowledge_auto_consolidated',
        },
      }
    } catch (err) {
      console.error('[learning generate] auto-consolidate failed:', err)
      return { approved: false, extra: {} }
    }
  }

  // Raw scanned messages, grouped by conversation — feeds the property
  // creation-evidence ledger below. DEM-008: só mensagem de agente com
  // autoria confirmada conta (cliente/Clara/não confirmado não contam).
  const confirmedAuthorIds = new Set(profiles.map((p) => p.user_id))
  const evidenceRows = textRows
    .filter(
      (r) =>
        r.m.sender_type === 'agent' &&
        Boolean(r.m.sender_id) &&
        confirmedAuthorIds.has(r.m.sender_id as string),
    )
    .map((r) => ({ conversationId: r.m.conversation_id, text: r.text }))

  async function maybeRecordPropertyEvidence(c: LearningCandidate): Promise<void> {
    if (inferScopeFromKnowledgeType(c.type) !== 'property' || !c.property_name) return
    // DEM-008: id de anúncio (só dígitos/espaços) nunca alimenta o ledger de
    // criação de imóvel — senão 7 conversas poderiam criar um "imóvel" com
    // nome numérico.
    const normalizedName = normalizeForMatch(c.property_name)
    if (!normalizedName || /^[0-9 ]+$/.test(normalizedName)) return
    try {
      const resolution = await resolvePropertyIdentity(db, accountId, c.property_name, { strict: true })
      if (resolution.kind !== 'no_match') return
      const { mentioned, withContext } = findConversationEvidence(evidenceRows, c.property_name)
      if (mentioned.size === 0) return
      await recordPropertyLearningEvidence(db, accountId, c.property_name, mentioned, withContext)
    } catch (err) {
      console.error('[learning generate] failed to record property evidence:', err)
    }
  }

  let created = 0
  let touched = 0
  for (const c of candidates ?? []) {
    await maybeRecordPropertyEvidence(c)

    if (c.is_isolated) continue
    if (!meetsLearningConfidenceThreshold(c.confidence)) continue

    const title = c.info.slice(0, TITLE_MAX_LENGTH)
    const normalized = normalizeTitle(title)

    const scope = inferScopeFromKnowledgeType(c.type)

    // DEM-008 §3.6: conhecimento global existente NÃO suprime fato de
    // empreendimento — o skip da KB vale só para escopos não-imóvel.
    if (scope !== 'property' && knownDocTitles.has(normalized)) continue // already in the KB — nothing to suggest

    // DEM-008: todo conhecimento de empreendimento passa pelo gate.
    if (scope === 'property') {
      const outcome = await upsertPropertyCandidate(c, title)
      created += outcome.created
      touched += outcome.touched
      if (outcome.approvedNow) autoApproved++
      else keptPending++
      continue
    }

    const isNewScopedType = scope !== null
    const target = isNewScopedType
      ? await resolveScopeTarget(scope as MemoryScope, c)
      : { propertyId: null, adId: null, conversationId: null, contactId: null }
    const agentId = isNewScopedType ? resolveAgentIdByName(c.agent_name, profiles) : null

    const existingPending = pendingByTitle.get(normalized)
    if (existingPending) {
      const prevCount =
        typeof existingPending.payload?.occurrence_count === 'number'
          ? (existingPending.payload.occurrence_count as number)
          : 1
      const mergedPayload = {
        ...existingPending.payload,
        occurrence_count: prevCount + c.occurrence_count,
        property_name: existingPending.payload?.property_name ?? c.property_name ?? null,
      }
      const { approved, extra } = scope
        ? await tryAutoConsolidate(mergedPayload, scope)
        : { approved: false, extra: {} }
      const update: Record<string, unknown> = { payload: { ...mergedPayload, ...extra } }
      if (approved) {
        update.status = 'approved'
        update.resolved_at = new Date().toISOString()
        update.resolved_by = null
      }
      await db.from('ai_suggestions').update(update).eq('id', existingPending.id)
      touched++
      continue
    }

    const basePayload = {
      type: c.type,
      scope,
      info: c.info,
      context_summary: c.context_summary,
      application: c.application,
      occurrence_count: c.occurrence_count,
      confidence: c.confidence,
      property_name: c.property_name ?? null,
      property_id: target.propertyId,
      ad_id: target.adId,
      conversation_id: target.conversationId,
      contact_id: target.contactId,
      agent_name: c.agent_name ?? null,
      agent_id: agentId,
      origin_includes_audio: hasAudioEvidence,
      origin: 'Detectado automaticamente em conversas recentes',
    }
    const { approved, extra } = scope
      ? await tryAutoConsolidate(basePayload, scope)
      : { approved: false, extra: {} }

    const { error: insertError } = await db.from('ai_suggestions').insert({
      account_id: accountId,
      category: 'learning',
      title,
      description: c.context_summary,
      payload: { ...basePayload, ...extra },
      status: approved ? 'approved' : 'pending',
      ...(approved ? { resolved_at: new Date().toISOString(), resolved_by: null } : {}),
    })
    if (insertError) {
      console.error('[learning generate] insert failed:', insertError)
      continue
    }
    created++
  }

  const legacy = await revalidateLegacyPropertyQueue()
  revalidated += legacy.revalidated

  await db.from('ai_configs').update({ learning_last_scanned_at: nextCursor }).eq('account_id', accountId)

  return { created, touched, autoApproved, keptPending, revalidated }
}
