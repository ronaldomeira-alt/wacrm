export interface ForwardContactRecipient {
  id: string;
  name?: string | null;
  phone?: string | null;
  avatar_url?: string | null;
  conversation?: {
    id: string;
    last_message_at?: string | null;
  } | null;
}

export const FORWARD_RECENT_SUGGESTIONS_LIMIT = 50;
export const FORWARD_SEARCH_RESULTS_LIMIT = 50;

/**
 * Strips diacritics, lowercases, and collapses whitespace so searches like
 * "joao" match "João", "jose" match "José", and "paulo souto" match "Paulo Souto".
 */
export function normalizeForwardSearchText(input: string): string {
  return input
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips every non-digit character so formatted phone numbers such as
 * "(11) 91074-5225" or "+55 11 91074-5225" match stored digits like "5511910745225".
 */
export function normalizeForwardPhoneDigits(input: string): string {
  return input.replace(/\D/g, "");
}

/**
 * Escapes PostgREST/SQL LIKE wildcards and commas (which separate `.or()` clauses).
 */
export function escapePostgrestIlikeTerm(input: string): string {
  return input
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_")
    .replace(/,/g, " ")
    .trim();
}

/**
 * Builds an accent-tolerant SQL ILIKE pre-filter by replacing vowels / cedilla / ñ
 * with single-char wildcard `_`. Used purely as a broad DB pre-filter before exact
 * accent-insensitive matching in TypeScript (`matchesForwardRecipientQuery`).
 */
export function buildAccentTolerantIlikePattern(rawQuery: string): string | null {
  const normalized = normalizeForwardSearchText(rawQuery);
  if (normalized.length < 2) return null;
  const wildcarded = normalized.replace(/[aeioucny]/g, "_");
  const nonWildcardChars = wildcarded.replace(/[_\s]/g, "");
  // Avoid overly broad patterns like "____" that would match nearly every row
  if (nonWildcardChars.length < 2) return null;
  return wildcarded.replace(/,/g, " ");
}

/**
 * Returns true if a recipient matches the user's search query by accent-insensitive
 * name (full or partial) OR by normalized phone digits (full or partial).
 */
export function matchesForwardRecipientQuery(
  recipient: Pick<ForwardContactRecipient, "name" | "phone">,
  rawQuery: string,
): boolean {
  const trimmed = rawQuery.trim();
  if (!trimmed) return true;

  const normQuery = normalizeForwardSearchText(trimmed);
  if (normQuery) {
    const normName = normalizeForwardSearchText(recipient.name ?? "");
    if (normName && normName.includes(normQuery)) {
      return true;
    }
  }

  const queryDigits = normalizeForwardPhoneDigits(trimmed);
  if (queryDigits.length >= 2) {
    const phoneDigits = normalizeForwardPhoneDigits(recipient.phone ?? "");
    if (phoneDigits && phoneDigits.includes(queryDigits)) {
      return true;
    }
  }

  return false;
}

/**
 * Deduplicates recipients by contact `id`, keeping the conversation entry with
 * the most recent `last_message_at` timestamp when multiple rows exist for the
 * same contact.
 */
export function dedupeForwardRecipients(
  recipients: ForwardContactRecipient[],
): ForwardContactRecipient[] {
  const byId = new Map<string, ForwardContactRecipient>();
  for (const item of recipients) {
    const existing = byId.get(item.id);
    if (!existing) {
      byId.set(item.id, item);
      continue;
    }
    const existingTime = existing.conversation?.last_message_at
      ? new Date(existing.conversation.last_message_at).getTime()
      : 0;
    const nextTime = item.conversation?.last_message_at
      ? new Date(item.conversation.last_message_at).getTime()
      : 0;
    if (nextTime > existingTime) {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

/**
 * Sorts forward recipients according to WhatsApp-like priority:
 * 1. Current active conversation contact (Priority 1 - top absolute)
 * 2. Contacts with conversations sorted by `last_message_at` descending (Priority 2)
 * 3. Contacts without conversations sorted alphabetically by name / phone (Priority 3)
 * 4. Alphabetical tie-breaker when `last_message_at` timestamps are identical
 */
export function sortForwardRecipients(
  contacts: ForwardContactRecipient[],
  currentContactId?: string | null,
): ForwardContactRecipient[] {
  return [...contacts].sort((a, b) => {
    // 1. PRIORIDADE 1: Conversa aberta atualmente (topo absoluto)
    if (currentContactId) {
      if (a.id === currentContactId && b.id !== currentContactId) return -1;
      if (b.id === currentContactId && a.id !== currentContactId) return 1;
    }

    const timeA = a.conversation?.last_message_at
      ? new Date(a.conversation.last_message_at).getTime()
      : 0;
    const timeB = b.conversation?.last_message_at
      ? new Date(b.conversation.last_message_at).getTime()
      : 0;

    // 2. PRIORIDADE 2: Contatos com conversa ativa (ordenados por last_message_at DESC)
    if (timeA > 0 && timeB > 0) {
      if (timeA !== timeB) return timeB - timeA;
    } else if (timeA > 0) {
      return -1; // a tem conversa ativa com timestamp, b não
    } else if (timeB > 0) {
      return 1; // b tem conversa ativa com timestamp, a não
    }

    // 3. PRIORIDADE 3 / Desempate: Ordem alfabética pelo nome ou telefone
    const nameA = a.name?.trim() || a.phone?.trim() || "";
    const nameB = b.name?.trim() || b.phone?.trim() || "";
    return nameA.localeCompare(nameB, undefined, { sensitivity: "base" });
  });
}
