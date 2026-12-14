import type { ChatMessage } from './types'

/**
 * The text to retrieve knowledge against: the most recent customer
 * (`user`) turn in the conversation context. Falls back to the last
 * message of any role, then empty string. Shared by the draft route and
 * the auto-reply bot so both query the knowledge base the same way.
 */
export function latestUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content
  }
  return messages.length > 0 ? messages[messages.length - 1].content : ''
}

const DEFAULT_TURN_QUERY_MAX_CHARS = 800

/**
 * Consolidates all contiguous customer (`user`) messages belonging to the
 * active turn (everything after the last `assistant` reply) into a single
 * query string for RAG retrieval and property resolution.
 *
 * When a customer splits one intent across fragments (e.g. "Quero um
 * apartamento." + "2 quartos."), querying only the last fragment drops
 * the property type; joining the active turn preserves full intent while
 * capping length so embedding/FTS cost stays bounded.
 */
export function latestUserTurnText(
  messages: ChatMessage[],
  maxChars: number = DEFAULT_TURN_QUERY_MAX_CHARS,
): string {
  if (messages.length === 0) return ''

  let lastAssistantIdx = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }

  const turnUserTexts = messages
    .slice(lastAssistantIdx + 1)
    .filter((m) => m.role === 'user')
    .map((m) => m.content.trim())
    .filter((t) => t.length > 0)

  if (turnUserTexts.length === 0) {
    return latestUserMessage(messages)
  }

  const combined = turnUserTexts.join('\n')
  if (maxChars > 0 && combined.length > maxChars) {
    return combined.slice(combined.length - maxChars).trim()
  }
  return combined
}
