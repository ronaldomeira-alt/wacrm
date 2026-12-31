import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getCurrentAccount, toErrorResponse } from "@/lib/auth/account";
import {
  buildKeysetCursorOrFilter,
  CONVERSATION_LIST_INNER_SELECT,
  decodeInboxCursor,
  DESKTOP_INBOX_PAGE_SIZE,
  encodeInboxCursor,
  INBOX_DELTA_LIMIT,
  isValidUuid,
  loadUnansweredConversationIds,
  MAX_INBOX_PAGE_SIZE,
  normalizeConversations,
  searchConversationIdsByMessageText,
  sortInboxConversations,
} from "@/lib/inbox/conversations";
import {
  buildAccentTolerantIlikePattern,
  escapePostgrestIlikeTerm,
  matchesForwardRecipientQuery,
  normalizeForwardPhoneDigits,
} from "@/lib/inbox/forward-recipients";
import type { Conversation } from "@/types";

const ALLOWED_FILTERS = new Set([
  "all",
  "unread",
  "unanswered",
  "open",
  "pending",
  "closed",
]);
const ALLOWED_READ_FILTERS = new Set(["all", "unread", "needs_review"]);
const MAX_SEARCH_LENGTH = 120;
const MAX_TAG_IDS = 20;
const MAX_COMPANY_LENGTH = 120;
const IN_BATCH_SIZE = 200;
const SEARCH_CANDIDATE_LIMIT = 500;
const NO_STORE_HEADERS = { "Cache-Control": "private, no-store" };

function parseLimit(raw: string | null): number {
  if (!raw) return DESKTOP_INBOX_PAGE_SIZE;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DESKTOP_INBOX_PAGE_SIZE;
  return Math.min(parsed, MAX_INBOX_PAGE_SIZE);
}

function parseIsoTimestamp(raw: string | null): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function intersectSets(sets: Set<string>[]): Set<string> {
  if (sets.length === 0) return new Set();
  const sorted = [...sets].sort((a, b) => a.size - b.size);
  const [smallest, ...rest] = sorted;
  const out = new Set<string>();
  for (const id of smallest) {
    if (rest.every((s) => s.has(id))) {
      out.add(id);
    }
  }
  return out;
}

async function resolveConversationIdsByContactIds(
  supabase: SupabaseClient,
  accountId: string,
  contactIds: string[],
): Promise<Set<string>> {
  const result = new Set<string>();
  if (contactIds.length === 0) return result;
  for (let i = 0; i < contactIds.length; i += IN_BATCH_SIZE) {
    const batch = contactIds.slice(i, i + IN_BATCH_SIZE);
    const { data, error } = await supabase
      .from("conversations")
      .select("id")
      .eq("account_id", accountId)
      .in("contact_id", batch);
    if (error) throw error;
    for (const row of data ?? []) {
      result.add(row.id as string);
    }
  }
  return result;
}

function sanitizeForPostgrestOrIlike(input: string): string {
  // Strip PostgREST `.or()` structural delimiters (`(`, `)`, `,`, `*`) in
  // addition to LIKE escaping so user search input can never inject clauses.
  return escapePostgrestIlikeTerm(input).replace(/[(),*]/g, " ").trim();
}

/**
 * Resolves all authorized conversation ids matching a search query `q` across
 * the ENTIRE account (never capped by the currently loaded page or PostgREST's
 * 1,000-row limit):
 * 1. Contact name (case/accent-insensitive) or phone / phone_normalized digits
 * 2. Conversation `last_message_text`
 * 3. Full message history (`messages.content_text`)
 */
async function resolveSearchConversationIds(
  supabase: SupabaseClient,
  accountId: string,
  rawQuery: string,
): Promise<Set<string>> {
  const escaped = sanitizeForPostgrestOrIlike(rawQuery);
  const rawAccentPattern = buildAccentTolerantIlikePattern(rawQuery);
  const accentPattern = rawAccentPattern
    ? rawAccentPattern.replace(/[(),*]/g, " ").trim()
    : null;
  const digits = normalizeForwardPhoneDigits(rawQuery);

  const contactOrClauses: string[] = [];
  if (escaped) {
    contactOrClauses.push(`name.ilike.%${escaped}%`);
    contactOrClauses.push(`phone.ilike.%${escaped}%`);
  }
  if (accentPattern && accentPattern !== escaped) {
    contactOrClauses.push(`name.ilike.%${accentPattern}%`);
  }
  if (digits.length >= 2) {
    contactOrClauses.push(`phone.ilike.%${digits}%`);
    contactOrClauses.push(`phone_normalized.ilike.%${digits}%`);
  }

  const [contactMatchesRes, lastMsgMatchesRes, messageHistoryIds] =
    await Promise.all([
      contactOrClauses.length > 0
        ? supabase
            .from("contacts")
            .select("id, name, phone")
            .eq("account_id", accountId)
            .is("blocked_at", null)
            .or(contactOrClauses.join(","))
            .limit(SEARCH_CANDIDATE_LIMIT)
        : Promise.resolve({ data: [] as { id: string; name: string | null; phone: string | null }[], error: null }),
      escaped
        ? supabase
            .from("conversations")
            .select("id")
            .eq("account_id", accountId)
            .ilike("last_message_text", `%${escaped}%`)
            .limit(SEARCH_CANDIDATE_LIMIT)
        : Promise.resolve({ data: [] as { id: string }[], error: null }),
      searchConversationIdsByMessageText(supabase, rawQuery),
    ]);

  if (contactMatchesRes.error) throw contactMatchesRes.error;
  if (lastMsgMatchesRes.error) throw lastMsgMatchesRes.error;

  const matchedContactIds = (
    (contactMatchesRes.data ?? []) as {
      id: string;
      name: string | null;
      phone: string | null;
    }[]
  )
    .filter((c) => matchesForwardRecipientQuery(c, rawQuery))
    .map((c) => c.id);

  const contactConvIds = await resolveConversationIdsByContactIds(
    supabase,
    accountId,
    matchedContactIds,
  );

  const union = new Set<string>(messageHistoryIds);
  for (const id of contactConvIds) union.add(id);
  for (const row of (lastMsgMatchesRes.data ?? []) as { id: string }[]) {
    union.add(row.id);
  }
  return union;
}

async function resolveTagConversationIds(
  supabase: SupabaseClient,
  accountId: string,
  tagIds: string[],
): Promise<Set<string>> {
  const contactIdSet = new Set<string>();
  const pageSize = 1000;
  let offset = 0;
  while (true) {
    const { data, error } = await supabase
      .from("contact_tags")
      .select("contact_id")
      .in("tag_id", tagIds)
      .order("contact_id", { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    const rows = (data ?? []) as { contact_id: string }[];
    for (const r of rows) {
      contactIdSet.add(r.contact_id);
    }
    if (rows.length < pageSize) break;
    offset += pageSize;
  }
  return resolveConversationIdsByContactIds(
    supabase,
    accountId,
    Array.from(contactIdSet),
  );
}

async function fetchExactNeedsReviewCount(
  supabase: SupabaseClient,
  accountId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from("conversations")
    .select("id, contact:contacts!inner(blocked_at)", {
      count: "exact",
      head: true,
    })
    .eq("account_id", accountId)
    .eq("needs_review", true)
    .neq("status", "closed")
    .is("contact.blocked_at", null);
  if (error) throw error;
  return count ?? 0;
}

interface FilterSpec {
  accountId: string;
  filter: string;
  readFilter: string;
  attendant: string | null;
  company: string | null;
  cursorOr: string | null;
}

function applyDirectFilters<T>(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query: any,
  spec: FilterSpec,
): T {
  let q = query
    .eq("account_id", spec.accountId)
    .is("contact.blocked_at", null);

  if (spec.filter === "unread") {
    q = q.gt("unread_count", 0);
  } else if (
    spec.filter === "open" ||
    spec.filter === "pending" ||
    spec.filter === "closed"
  ) {
    q = q.eq("status", spec.filter);
  }

  if (spec.readFilter === "unread") {
    q = q.gt("unread_count", 0);
  } else if (spec.readFilter === "needs_review") {
    q = q.eq("needs_review", true).neq("status", "closed");
  }

  if (spec.attendant) {
    q = q.eq("assigned_agent_id", spec.attendant);
  }

  if (spec.company) {
    q = q.eq("contact.company", spec.company);
  }

  if (spec.cursorOr) {
    q = q.or(spec.cursorOr);
  }

  return q
    .order("pinned", { ascending: false, nullsFirst: false })
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .order("id", { ascending: false });
}

/**
 * GET /api/inbox/conversations
 *
 * Paginated, lightweight Inbox conversation listing (Onda 1 — DEM-049):
 * - Auth via `getCurrentAccount()` (matches RLS `is_account_member(account_id)`
 *   so viewer, agent, admin, and owner all retain their exact read access).
 * - Uses `CONVERSATION_LIST_INNER_SELECT` (omits `ctwa_referral` and
 *   `ai_handoff_summary`; full details are loaded on demand on selection).
 * - Keyset pagination over `(pinned DESC, last_message_at DESC, id DESC)` with
 *   no 1,000-row silent truncation.
 * - Server-side global search and filters across the entire authorized account.
 * - Optional `updatedSince` incremental delta mode for lightweight resyncs.
 * - Strict `Cache-Control: private, no-store` to prevent cross-account caching.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await getCurrentAccount();
    const { searchParams } = new URL(request.url);

    const limit = parseLimit(searchParams.get("limit"));
    const rawCursor = searchParams.get("cursor");
    const cursor = rawCursor ? decodeInboxCursor(rawCursor) : null;
    if (rawCursor && !cursor) {
      return NextResponse.json(
        { error: "Invalid cursor" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const filter = searchParams.get("filter") ?? "all";
    if (!ALLOWED_FILTERS.has(filter)) {
      return NextResponse.json(
        { error: "Invalid filter" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const readFilter = searchParams.get("readFilter") ?? "all";
    if (!ALLOWED_READ_FILTERS.has(readFilter)) {
      return NextResponse.json(
        { error: "Invalid readFilter" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const rawAttendant = searchParams.get("attendant") ?? "all";
    let attendant: string | null = null;
    if (rawAttendant && rawAttendant !== "all") {
      if (!isValidUuid(rawAttendant)) {
        return NextResponse.json(
          { error: "Invalid attendant" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      attendant = rawAttendant;
    }

    const rawTagIds = (searchParams.get("tagIds") ?? "").trim();
    const tagIds: string[] = [];
    if (rawTagIds) {
      const parts = rawTagIds
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parts.length > MAX_TAG_IDS || parts.some((id) => !isValidUuid(id))) {
        return NextResponse.json(
          { error: "Invalid tagIds" },
          { status: 400, headers: NO_STORE_HEADERS },
        );
      }
      tagIds.push(...parts);
    }

    const rawCompany = (searchParams.get("company") ?? "").trim();
    const company = rawCompany
      ? rawCompany.slice(0, MAX_COMPANY_LENGTH)
      : null;

    const rawQuery = (searchParams.get("q") ?? "").trim().slice(0, MAX_SEARCH_LENGTH);
    const searchActive = rawQuery.length >= 2;

    const rawUpdatedSince = searchParams.get("updatedSince");
    const updatedSince = rawUpdatedSince
      ? parseIsoTimestamp(rawUpdatedSince)
      : null;
    if (rawUpdatedSince && !updatedSince) {
      return NextResponse.json(
        { error: "Invalid updatedSince" },
        { status: 400, headers: NO_STORE_HEADERS },
      );
    }

    const includeMeta = searchParams.get("includeMeta") === "1";
    const needsReviewPromise = includeMeta
      ? fetchExactNeedsReviewCount(supabase, accountId)
      : Promise.resolve<number | undefined>(undefined);

    // ── Incremental delta resync mode ────────────────────────────────────────
    if (updatedSince && !cursor && !searchActive && filter === "all" && readFilter === "all" && !attendant && tagIds.length === 0 && !company) {
      const { data: deltaRows, error: deltaErr } = await supabase
        .from("conversations")
        .select(CONVERSATION_LIST_INNER_SELECT)
        .eq("account_id", accountId)
        .is("contact.blocked_at", null)
        .or(`updated_at.gte.${updatedSince},last_message_at.gte.${updatedSince}`)
        .order("pinned", { ascending: false, nullsFirst: false })
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .order("id", { ascending: false })
        .limit(INBOX_DELTA_LIMIT + 1);

      if (deltaErr) throw deltaErr;

      const rawList = deltaRows ?? [];
      const requiresFullRefresh = rawList.length > INBOX_DELTA_LIMIT;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const conversations = normalizeConversations((requiresFullRefresh ? [] : rawList) as any);
      const needsReviewCount = await needsReviewPromise;

      return NextResponse.json(
        {
          conversations,
          hasMore: false,
          nextCursor: null,
          requiresFullRefresh,
          ...(needsReviewCount !== undefined ? { needsReviewCount } : {}),
          syncedAt: new Date().toISOString(),
        },
        { headers: NO_STORE_HEADERS },
      );
    }

    // ── Pre-resolved candidate id sets (search / unanswered / tags) ──────────
    const candidatePromises: Promise<Set<string>>[] = [];
    if (searchActive) {
      candidatePromises.push(resolveSearchConversationIds(supabase, accountId, rawQuery));
    }
    if (filter === "unanswered") {
      candidatePromises.push(loadUnansweredConversationIds(supabase));
    }
    if (tagIds.length > 0) {
      candidatePromises.push(resolveTagConversationIds(supabase, accountId, tagIds));
    }

    const cursorOr = cursor ? buildKeysetCursorOrFilter(cursor) : null;
    const filterSpec: FilterSpec = {
      accountId,
      filter,
      readFilter,
      attendant,
      company,
      cursorOr,
    };

    let normalizedRows: Conversation[];

    if (candidatePromises.length > 0) {
      const sets = await Promise.all(candidatePromises);
      const candidateIds = Array.from(intersectSets(sets));
      if (candidateIds.length === 0) {
        const needsReviewCount = await needsReviewPromise;
        return NextResponse.json(
          {
            conversations: [],
            hasMore: false,
            nextCursor: null,
            ...(needsReviewCount !== undefined ? { needsReviewCount } : {}),
            syncedAt: new Date().toISOString(),
          },
          { headers: NO_STORE_HEADERS },
        );
      }

      // Fetch in bounded `.in()` batches so URL/query length never overflows
      // even when a search or filter matches hundreds of conversations.
      const collected: Conversation[] = [];
      for (let i = 0; i < candidateIds.length; i += IN_BATCH_SIZE) {
        const batch = candidateIds.slice(i, i + IN_BATCH_SIZE);
        const baseQuery = supabase
          .from("conversations")
          .select(CONVERSATION_LIST_INNER_SELECT)
          .in("id", batch);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const query = applyDirectFilters<any>(baseQuery, filterSpec).limit(limit + 1);
        const { data, error } = await query;
        if (error) throw error;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        collected.push(...normalizeConversations((data ?? []) as any));
      }

      normalizedRows = sortInboxConversations(collected);
    } else {
      const baseQuery = supabase
        .from("conversations")
        .select(CONVERSATION_LIST_INNER_SELECT);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const query = applyDirectFilters<any>(baseQuery, filterSpec).limit(limit + 1);
      const { data, error } = await query;
      if (error) throw error;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      normalizedRows = normalizeConversations((data ?? []) as any);
    }

    const hasMore = normalizedRows.length > limit;
    const pageRows = hasMore ? normalizedRows.slice(0, limit) : normalizedRows;
    const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
    const nextCursor =
      hasMore && lastRow
        ? encodeInboxCursor({
            pinned: Boolean(lastRow.pinned),
            last_message_at: lastRow.last_message_at ?? null,
            id: lastRow.id,
          })
        : null;

    const needsReviewCount = await needsReviewPromise;

    return NextResponse.json(
      {
        conversations: pageRows,
        hasMore,
        nextCursor,
        ...(needsReviewCount !== undefined ? { needsReviewCount } : {}),
        syncedAt: new Date().toISOString(),
      },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    const res = toErrorResponse(err);
    res.headers.set("Cache-Control", "private, no-store");
    return res;
  }
}
