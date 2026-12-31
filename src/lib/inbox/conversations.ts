import type { SupabaseClient } from "@supabase/supabase-js";
import type { Conversation, Contact, Tag } from "@/types";

/**
 * Conversation select that embeds the contact plus its tags, so the Inbox
 * can filter conversations by contact tag without a second round-trip.
 * `contact_tags(tags(*))` returns the join rows; {@link normalizeConversation}
 * flattens them onto `contact.tags`.
 */
export const CONVERSATION_SELECT =
  "*, contact:contacts(*, contact_tags(tags(*)))";

/**
 * Lightweight list projection for Inbox pagination (Onda 1 — DEM-049).
 * Deliberately omits heavy detail-only columns — notably `ctwa_referral`
 * (~1 KB JSONB/row) and `ai_handoff_summary` (~180–320 B/row) — plus internal
 * AI processing lock columns. Full details are hydrated on demand when a
 * conversation is opened via {@link CONVERSATION_SELECT}.
 */
const CONVERSATION_LIST_COLUMNS = [
  "id",
  "user_id",
  "account_id",
  "contact_id",
  "status",
  "assigned_agent_id",
  "last_message_text",
  "last_message_at",
  "unread_count",
  "pinned",
  "needs_review",
  "property_id",
  "ai_autoreply_disabled",
  "ai_transfer_status",
  "ai_transfer_reason",
  "ai_transfer_at",
  "ai_reply_count",
  "ctwa_fep_started_at",
  "ctwa_fep_expires_at",
  "ctwa_fep_active",
  "last_reviewed_at",
  "last_reviewed_by",
  "created_at",
  "updated_at",
].join(",");

const CONTACT_LIST_COLUMNS = [
  "id",
  "user_id",
  "account_id",
  "phone",
  "phone_normalized",
  "name",
  "email",
  "company",
  "avatar_url",
  "has_purchased",
  "archived_at",
  "blocked_at",
  "paused_at",
  "is_personal_whatsapp",
  "ai_score",
  "created_at",
  "updated_at",
  "contact_tags(tags(id,user_id,name,color,created_at))",
].join(",");

export const CONVERSATION_LIST_SELECT = `${CONVERSATION_LIST_COLUMNS},contact:contacts(${CONTACT_LIST_COLUMNS})`;

/**
 * Same lightweight projection as {@link CONVERSATION_LIST_SELECT}, using an
 * inner join on `contacts` so blocked contacts (`contact.blocked_at IS NULL`)
 * and company filters can be pushed down cleanly into SQL without wasting
 * page slots.
 */
export const CONVERSATION_LIST_INNER_SELECT = `${CONVERSATION_LIST_COLUMNS},contact:contacts!inner(${CONTACT_LIST_COLUMNS})`;

/**
 * Initial desktop page size: covers ~7–8 full scroll viewports (~76px/row),
 * keeps immediate headroom for pinned/recent conversations, and cuts initial
 * payload by ~98% compared to loading all 1,000+ conversations.
 */
export const DESKTOP_INBOX_PAGE_SIZE = 60;
export const MOBILE_INBOX_PAGE_SIZE = 50;
export const MAX_INBOX_PAGE_SIZE = 100;
export const INBOX_DELTA_LIMIT = 100;

export interface InboxPageCursor {
  pinned: boolean;
  last_message_at: string | null;
  id: string;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function encodeInboxCursor(cursor: InboxPageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeInboxCursor(raw: string | null): InboxPageCursor | null {
  if (!raw || raw.length > 256) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    if (typeof parsed.pinned !== "boolean") return null;
    if (typeof parsed.id !== "string" || !isValidUuid(parsed.id)) return null;
    let lastMessageAt: string | null = null;
    if (parsed.last_message_at !== null) {
      if (typeof parsed.last_message_at !== "string") return null;
      const ms = Date.parse(parsed.last_message_at);
      if (!Number.isFinite(ms)) return null;
      // Canonical ISO string removes any special characters before PostgREST filter assembly.
      lastMessageAt = new Date(ms).toISOString();
    }
    return {
      pinned: parsed.pinned,
      last_message_at: lastMessageAt,
      id: parsed.id,
    };
  } catch {
    return null;
  }
}

/**
 * Builds a PostgREST `.or(...)` filter for strict keyset pagination matching:
 * `ORDER BY pinned DESC NULLS LAST, last_message_at DESC NULLS LAST, id DESC`.
 *
 * Every interpolated value has already been validated (boolean, canonical ISO
 * timestamp, or strict UUID) so filter injection is impossible.
 */
export function buildKeysetCursorOrFilter(cursor: InboxPageCursor): string {
  const { pinned, last_message_at: ts, id } = cursor;

  if (pinned) {
    if (ts !== null) {
      return [
        "pinned.eq.false",
        "pinned.is.null",
        `and(pinned.eq.true,last_message_at.lt.${ts})`,
        `and(pinned.eq.true,last_message_at.eq.${ts},id.lt.${id})`,
        "and(pinned.eq.true,last_message_at.is.null)",
      ].join(",");
    }
    return [
      "pinned.eq.false",
      "pinned.is.null",
      `and(pinned.eq.true,last_message_at.is.null,id.lt.${id})`,
    ].join(",");
  }

  // Cursor is already in the unpinned section (`pinned = false` or `pinned IS NULL`).
  if (ts !== null) {
    return [
      `and(pinned.eq.false,last_message_at.lt.${ts})`,
      `and(pinned.eq.false,last_message_at.eq.${ts},id.lt.${id})`,
      "and(pinned.eq.false,last_message_at.is.null)",
      `and(pinned.is.null,last_message_at.lt.${ts})`,
      `and(pinned.is.null,last_message_at.eq.${ts},id.lt.${id})`,
      "and(pinned.is.null,last_message_at.is.null)",
    ].join(",");
  }

  return [
    `and(pinned.eq.false,last_message_at.is.null,id.lt.${id})`,
    `and(pinned.is.null,last_message_at.is.null,id.lt.${id})`,
  ].join(",");
}

/**
 * Deterministic Inbox sort matching the SQL order:
 * `pinned DESC, last_message_at DESC NULLS LAST, id DESC`.
 */
export function sortInboxConversations(rows: Conversation[]): Conversation[] {
  return [...rows].sort((a, b) => {
    const pinnedDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinnedDiff !== 0) return pinnedDiff;

    const timeA = a.last_message_at ? Date.parse(a.last_message_at) : Number.NEGATIVE_INFINITY;
    const timeB = b.last_message_at ? Date.parse(b.last_message_at) : Number.NEGATIVE_INFINITY;
    if (timeA !== timeB) return timeB - timeA;

    return b.id.localeCompare(a.id);
  });
}

/**
 * True when a conversation already carries hydrated detail fields loaded via
 * {@link CONVERSATION_SELECT} (`ctwa_referral` and `ai_handoff_summary` are
 * present as values or explicit `null`, rather than `undefined`).
 */
export function hasConversationDetail(
  conversation: Conversation | null | undefined,
): boolean {
  if (!conversation) return false;
  return (
    Object.prototype.hasOwnProperty.call(conversation, "ctwa_referral") &&
    Object.prototype.hasOwnProperty.call(conversation, "ai_handoff_summary")
  );
}

/**
 * Preserves already-hydrated detail fields (`ctwa_referral`, `ai_handoff_summary`)
 * when an incoming lightweight list row updates an existing conversation in memory.
 */
export function preserveHydratedDetailFields(
  existing: Conversation | undefined,
  incoming: Conversation,
): Conversation {
  if (!existing) return incoming;
  const merged: Conversation = { ...existing, ...incoming };
  if (
    !Object.prototype.hasOwnProperty.call(incoming, "ctwa_referral") &&
    Object.prototype.hasOwnProperty.call(existing, "ctwa_referral")
  ) {
    merged.ctwa_referral = existing.ctwa_referral;
  }
  if (
    !Object.prototype.hasOwnProperty.call(incoming, "ai_handoff_summary") &&
    Object.prototype.hasOwnProperty.call(existing, "ai_handoff_summary")
  ) {
    merged.ai_handoff_summary = existing.ai_handoff_summary;
  }
  return merged;
}

/**
 * Merges incoming paginated or incremental-resync conversations into the current
 * list without duplicates and without dropping hydrated detail fields.
 */
export function mergeConversationPages(
  existing: Conversation[],
  incoming: Conversation[],
  options: {
    mode: "replace" | "append" | "delta";
    maxItems?: number | null;
  },
): Conversation[] {
  const existingById = new Map<string, Conversation>();
  for (const conv of existing) {
    existingById.set(conv.id, conv);
  }

  let combined: Conversation[];
  if (options.mode === "replace") {
    const dedup = new Map<string, Conversation>();
    for (const conv of incoming) {
      dedup.set(conv.id, preserveHydratedDetailFields(existingById.get(conv.id), conv));
    }
    combined = Array.from(dedup.values());
  } else {
    // Both `append` (next page) and `delta` (incremental resync) merge by id
    // and keep the canonical deterministic order so realtime updates never
    // leave duplicates or jump rows out of place.
    const mergedById = new Map<string, Conversation>(existingById);
    for (const conv of incoming) {
      mergedById.set(
        conv.id,
        preserveHydratedDetailFields(mergedById.get(conv.id), conv),
      );
    }
    combined = sortInboxConversations(Array.from(mergedById.values()));
  }

  if (options.maxItems && options.maxItems > 0) {
    return combined.slice(0, options.maxItems);
  }
  return combined;
}

/** Raw shape returned by {@link CONVERSATION_SELECT} before flattening. */
type RawContact = Contact & { contact_tags?: { tags: Tag | null }[] };
type RawConversation = Omit<Conversation, "contact"> & {
  contact?: RawContact | null;
};

/**
 * Flatten the embedded `contact_tags(tags(*))` join into `contact.tags`.
 * Safe to call on rows fetched with {@link CONVERSATION_SELECT}; a row with
 * no contact (e.g. a freshly-inserted conversation) passes through untouched.
 */
export function normalizeConversation(raw: RawConversation): Conversation {
  const rawContact = raw.contact;
  if (!rawContact) return raw as Conversation;

  const { contact_tags, ...contact } = rawContact;
  return {
    ...raw,
    contact: {
      ...contact,
      tags: (contact_tags ?? [])
        .map((ct) => ct.tags)
        .filter((t): t is Tag => t != null),
    },
  };
}

export function normalizeConversations(
  rows: RawConversation[],
): Conversation[] {
  return rows.map(normalizeConversation);
}

export interface ContactFilters {
  /** Tag ids; a conversation matches if its contact has ANY of them (OR). */
  tagIds: string[];
  /** Exact company match, or null for no company filter. */
  company: string | null;
}

/**
 * Whether a conversation passes the contact-based Inbox filters (issue #272).
 * Empty `tagIds` and null `company` are no-ops, so the default (no filters)
 * always matches. Tags use OR logic, consistent with Broadcast audiences.
 */
export function matchesContactFilters(
  conversation: Conversation,
  { tagIds, company }: ContactFilters,
): boolean {
  if (tagIds.length > 0) {
    const contactTagIds = conversation.contact?.tags ?? [];
    if (!contactTagIds.some((t) => tagIds.includes(t.id))) return false;
  }

  if (company !== null && conversation.contact?.company?.trim() !== company) {
    return false;
  }

  return true;
}

/**
 * Conversation ids whose message history contains `query` — powers the
 * Inbox search box's "search inside the conversation" mode, alongside
 * the client-side name/phone/last-message match already done in
 * conversation-list.tsx (this only adds full-history coverage; the
 * fields it doesn't cover already work today). RLS on `messages`
 * (migration 017) already scopes every row to the caller's account via
 * its conversation's account_id, so no explicit account filter is
 * needed here. `content_text` is the single column used for both plain
 * text and media captions (see message-composer.tsx), so this covers
 * both without extra branching — a NULL content_text (media with no
 * caption) simply never matches. Capped at 500 rows as a sanity limit
 * on a very common search term; the caller also debounces so this
 * isn't fired on every keystroke.
 */
export async function searchConversationIdsByMessageText(
  db: SupabaseClient,
  query: string,
): Promise<Set<string>> {
  const trimmed = query.trim();
  if (!trimmed) return new Set();
  const { data, error } = await db
    .from("messages")
    .select("conversation_id")
    .ilike("content_text", `%${trimmed}%`)
    .limit(500);
  if (error) throw error;
  return new Set((data ?? []).map((row) => row.conversation_id as string));
}

/**
 * Ids of conversations that are "unanswered" — the same rule the
 * dashboard's "Leads Não Respondidos" card counts via
 * `count_unanswered_conversations` (migration 042/047): not closed,
 * and the most recent message came from the customer. Backed by
 * `list_unanswered_conversation_ids`, the SETOF sibling that RPC now
 * delegates to, so the Inbox drill-through and the dashboard count
 * can never disagree.
 */
export async function loadUnansweredConversationIds(
  db: SupabaseClient,
): Promise<Set<string>> {
  const { data, error } = await db.rpc("list_unanswered_conversation_ids");
  if (error) throw error;
  return new Set((data ?? []) as string[]);
}

/**
 * Manual unread marker — shared by the thread header's "Marcar como não
 * lida" action and the conversation list's swipe/right-click actions, so
 * both write through the exact same DB call (migration N/A, column
 * pre-existing). Sets `unread_count` back to 1; MessageThread's own reset
 * effect clears it again once the conversation is actually reopened.
 */
export async function markConversationUnread(
  db: SupabaseClient,
  conversationId: string,
): Promise<void> {
  const { error } = await db
    .from("conversations")
    .update({ unread_count: 1 })
    .eq("id", conversationId);
  if (error) throw error;
}

/**
 * Manual "mark as read" — the conversation list's three-dot menu action.
 * Same DB write MessageThread's own reset effect already performs when a
 * conversation is opened (`unread_count: 0`), just exposed so it can be
 * triggered without opening the thread. Also the "already viewed" signal
 * `list_unanswered_conversation_ids` now checks (migration 061), so this
 * doubles as "remove from Leads Não Respondidos" with no separate call.
 */
export async function markConversationRead(
  db: SupabaseClient,
  conversationId: string,
): Promise<void> {
  const { error } = await db
    .from("conversations")
    .update({ unread_count: 0 })
    .eq("id", conversationId);
  if (error) throw error;
}

/**
 * Explicit "Marcar como revisada" — the Inbox's human counterpart to
 * `update_conversation_review_state()` / `mark_ai_transfer_pending_as_
 * activity()` (migration 20260914141753_conversation_supervision_
 * queue), which stamp this same pair of columns automatically
 * whenever the reviewer sends a message or Clara flags a handoff.
 * Lets a human clear a conversation out of "Sem supervisão" after
 * just reading it, without needing to reply or take the conversation
 * over. Clara stays enabled either way — this only touches the review
 * timestamp, never `ai_autoreply_disabled`/`ai_transfer_status`.
 */
export async function markConversationReviewed(
  db: SupabaseClient,
  conversationId: string,
  reviewerUserId: string,
): Promise<void> {
  const { error } = await db
    .from("conversations")
    .update({
      last_reviewed_at: new Date().toISOString(),
      last_reviewed_by: reviewerUserId,
    })
    .eq("id", conversationId);
  if (error) throw error;
}

/**
 * Toggles the manual "pin to top" flag (migration 060) — shared by the
 * conversation list's swipe and right-click context menu actions.
 */
export async function toggleConversationPinned(
  db: SupabaseClient,
  conversationId: string,
  pinned: boolean,
): Promise<void> {
  const { error } = await db
    .from("conversations")
    .update({ pinned })
    .eq("id", conversationId);
  if (error) throw error;
}
