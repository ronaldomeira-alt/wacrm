import type { SupabaseClient } from "@supabase/supabase-js";
import type { Profile } from "@/types";

/**
 * Color of the small "last internal responder" indicator bar shown on
 * Inbox and Pipeline cards. Only Ronaldo and Tatiana carry a defined
 * identity color today; any other/unrecognized profile — or a
 * conversation with no attributed internal reply yet — falls back to
 * gray. See {@link resolveResponderColor}.
 */
export type ResponderColor = "blue" | "pink" | "gray";

export const RESPONDER_COLOR_CLASS: Record<ResponderColor, string> = {
  blue: "bg-blue-500",
  pink: "bg-pink-500",
  gray: "bg-muted-foreground/40",
};

/**
 * Maps a profile to its responder-indicator color by name — there is no
 * per-user color field in `profiles`, and the two atendentes this
 * indicator distinguishes are identified by name ("Ronaldo Meira",
 * "Thatianna Oliveira") rather than a stable enum. Any other/future
 * teammate resolves to gray until a real per-user color exists.
 */
export function resolveResponderColor(
  profile: Profile | null | undefined,
): ResponderColor {
  const name = profile?.full_name?.toLowerCase() ?? "";
  if (name.includes("ronaldo")) return "blue";
  // "tati" is NOT a substring of "thatianna" (the "h" breaks the run —
  // t-h-a-t-i-...), so a bare `includes("tati")` silently misses her real
  // profile name and falls through to gray. Match both spellings.
  if (name.includes("tatiana") || name.includes("thatianna")) return "pink";
  return "gray";
}

/**
 * Single source of truth for resolving a responder indicator color from a
 * conversation's `assigned_agent_id` and the account's team `profiles`.
 * Used directly by Inbox rows (which already carry `conv.assigned_agent_id`)
 * and indirectly by Pipeline cards via {@link colorForConversation}.
 */
export function colorForAssignedAgent(
  assignedAgentId: string | null | undefined,
  profiles: Profile[],
): ResponderColor {
  if (!assignedAgentId) return "gray";
  const profile = profiles.find((p) => p.user_id === assignedAgentId);
  return resolveResponderColor(profile);
}

/**
 * Batch size for `.in("id", chunk)` lookups so PostgREST query strings stay
 * well within URL length limits even when a Pipeline board has many deals.
 */
const CONVERSATION_ID_BATCH_SIZE = 200;

/**
 * Loads `conversations.assigned_agent_id` ONLY for the given `conversationIds`
 * (deduplicated, in indexed primary-key batches). Never scans the full
 * `conversations` table, so query cost and memory stay strictly proportional
 * to the items currently rendered (e.g. active deals on a Pipeline board),
 * regardless of whether the database has 1,000 or 100,000+ conversations.
 */
export async function fetchAssignedAgentMapForConversations(
  db: SupabaseClient,
  conversationIds: ReadonlyArray<string | null | undefined>,
): Promise<Map<string, string>> {
  const uniqueIds = Array.from(
    new Set(
      conversationIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  );
  const map = new Map<string, string>();
  if (uniqueIds.length === 0) return map;

  for (let i = 0; i < uniqueIds.length; i += CONVERSATION_ID_BATCH_SIZE) {
    const batch = uniqueIds.slice(i, i + CONVERSATION_ID_BATCH_SIZE);
    const { data, error } = await db
      .from("conversations")
      .select("id, assigned_agent_id")
      .in("id", batch)
      .not("assigned_agent_id", "is", null);
    if (error) throw error;

    for (const row of (data ?? []) as {
      id: string;
      assigned_agent_id: string;
    }[]) {
      map.set(row.id, row.assigned_agent_id);
    }
  }

  return map;
}

/**
 * Optimistically applies first-responder ownership to a loaded conversation
 * list when a human agent sends a message. Mirrors the server-side
 * `UPDATE ... WHERE assigned_agent_id IS NULL` rule: never overwrites an
 * existing `assigned_agent_id`, and returns the original array reference when
 * nothing changed to avoid unnecessary re-renders.
 */
export function applyFirstResponderToConversations<
  T extends { id: string; assigned_agent_id?: string | null },
>(conversations: T[], conversationId: string, senderId: string): T[] {
  const idx = conversations.findIndex((c) => c.id === conversationId);
  if (idx === -1) return conversations;
  if (conversations[idx].assigned_agent_id) return conversations;
  const next = conversations.slice();
  next[idx] = { ...conversations[idx], assigned_agent_id: senderId };
  return next;
}

/**
 * The color for a given conversation, derived from an `assignedAgentMap` +
 * `profiles` pair (used by Pipeline cards whose rows don't embed the full
 * conversation). Delegates to {@link colorForAssignedAgent} so Inbox and
 * Pipeline always agree on the same lead's color.
 */
export function colorForConversation(
  conversationId: string | null | undefined,
  assignedAgentMap: Map<string, string>,
  profiles: Profile[],
): ResponderColor {
  if (!conversationId) return "gray";
  return colorForAssignedAgent(assignedAgentMap.get(conversationId), profiles);
}
