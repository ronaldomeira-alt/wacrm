import { z } from 'zod'
import { AiError, type AiProvider, type AiUsage } from './types'

// Only the commercial extraction uses this budget. Reasoning and JSON share it.
export const DEEPSEEK_LEAD_GENERATION = {
  max_tokens: 32_768,
  thinking: { type: 'enabled' },
  reasoning_effort: 'high',
  response_format: { type: 'json_object' },
} as const

export const DEEPSEEK_LEAD_TIMEOUT_MS = 600_000

export function isDeepSeekLeadModel(provider: AiProvider, model: string): boolean {
  return (provider === 'deepseek' && model === 'deepseek-flash') ||
    (provider === 'opencode_go' && /^deepseek-v4\.1-flash(?:-|$)/.test(model))
}

// Keep reported consumption even if no usable JSON was delivered. Never use
// reasoning_content as the result or retry a cut-off answer as free text.
export class IncompleteLeadOutput extends AiError {
  constructor(readonly usage: AiUsage | null, code: string) {
    super('DeepSeek did not return a complete commercial analysis.', { code })
  }
}

export function requireCompleteLeadOutput(
  choice: { finish_reason?: string | null; message?: { content?: string | null; refusal?: unknown } } | undefined,
  usage: AiUsage | null,
): string {
  if (choice?.finish_reason !== 'stop' || choice.message?.refusal) {
    throw new IncompleteLeadOutput(usage, choice?.finish_reason === 'length' ? 'lead_truncated' : 'lead_incomplete')
  }
  const content = choice.message?.content
  if (typeof content !== 'string' || !content.trim()) throw new IncompleteLeadOutput(usage, 'empty_response')
  return content
}

// Validate the prompt's wire contract before the legacy parser can supply
// defaults, round a fractional score or clamp an out-of-range value.
const strings = z.array(z.string())
const optionalText = z.string().nullable()
const amount = z.number().nonnegative().nullable()
const leadPayload = z.object({
  summary: z.object({
    operation: z.enum(['venda', 'locacao', 'indefinido']),
    purpose: strings,
    property_type: strings,
    location: strings,
    price_min: amount,
    price_max: amount,
    price_flex_max: amount,
    bedrooms: z.array(z.number().int().nonnegative()),
    features: strings,
    profile: strings,
    intent: optionalText,
    stage_signal: optionalText,
    notes: optionalText,
    requirements: z.record(z.string(), z.unknown()).nullish(),
    preferences: z.record(z.string(), z.unknown()).nullish(),
  }),
  tag_changes: z.array(z.object({
    category: z.string().trim().min(1),
    name: z.string().trim().min(1),
    action: z.enum(['add', 'remove']),
    confidence: z.enum(['low', 'medium', 'high']),
  })),
  stage_suggestion: z.object({
    should_suggest: z.boolean(),
    target_stage_name: optionalText,
    justification: optionalText,
    score: z.number().min(0).max(100).nullable(),
  }).refine(s => !s.should_suggest || (!!s.target_stage_name?.trim() && s.score !== null)),
  lead_score: z.object({ value: z.number().int().min(0).max(10), reason: optionalText }),
})

export function validDeepSeekLeadJson(raw: string): boolean {
  try {
    return leadPayload.safeParse(JSON.parse(raw)).success
  } catch {
    return false
  }
}
