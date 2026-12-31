"use client";

import { useEffect, useState } from "react";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";
import { useAuth } from "@/hooks/use-auth";
import type { Conversation } from "@/types";

/**
 * PostgREST page size ceiling (`PGRST_DB_MAX_ROWS=1000`). Keeping this explicit
 * guarantees that even an account with >1,000 simultaneously unread
 * conversations is counted accurately with zero silent truncation.
 */
export const UNREAD_COUNT_PAGE_SIZE = 1000;
const RECONCILE_COOLDOWN_MS = 30_000;

/**
 * Pure, testable loader that fetches ONLY conversations with `unread_count > 0`
 * (filtering in Postgres rather than downloading 1,000+ read conversations to
 * discard them in JS) and paginates automatically if a page hits the 1,000-row
 * PostgREST ceiling so counts can never be silently truncated.
 */
export async function fetchUnreadConversationCounts(
  supabase: SupabaseClient,
  pageSize: number = UNREAD_COUNT_PAGE_SIZE,
): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from("conversations")
      .select("id, unread_count")
      .gt("unread_count", 0)
      .order("id", { ascending: true })
      .range(offset, offset + pageSize - 1);

    if (error) throw error;
    const rows = (data ?? []) as { id: string; unread_count: number | null }[];
    for (const row of rows) {
      const n = row.unread_count ?? 0;
      if (n > 0) {
        map.set(row.id, n);
      }
    }

    if (rows.length < pageSize) break;
    offset += pageSize;
  }

  return map;
}

/**
 * Applies a Realtime `conversations` event to the unread map in O(1) while
 * keeping only positive-unread keys in memory.
 */
export function applyUnreadRealtimeEvent(
  counts: Map<string, number>,
  payload: {
    eventType: string;
    new?: Partial<Conversation> | null;
    old?: Partial<Conversation> | null;
  },
): number {
  if (payload.eventType === "DELETE") {
    const oldId = payload.old?.id;
    if (oldId) counts.delete(oldId);
  } else {
    const row = payload.new;
    if (row?.id) {
      const n = row.unread_count ?? 0;
      if (n > 0) {
        counts.set(row.id, n);
      } else {
        counts.delete(row.id);
      }
    }
  }
  return counts.size;
}

// ── User-scoped client store ─────────────────────────────────────────────────
// Sidebar and Dashboard both mount `useTotalUnread()` simultaneously. Sharing
// a single in-memory subscription scoped strictly to `userId` eliminates the
// duplicate initial query and duplicate realtime channel while guaranteeing
// zero cross-user leakage on logout or user switch.
type UnreadListener = (total: number) => void;

interface UserScopedUnreadStore {
  userId: string;
  counts: Map<string, number>;
  total: number;
  listeners: Set<UnreadListener>;
  inFlight: Promise<void> | null;
  lastLoadedAtMs: number;
  cleanupChannel: (() => void) | null;
  wasSubscribed: boolean;
}

let activeStore: UserScopedUnreadStore | null = null;

function teardownStore(): void {
  if (!activeStore) return;
  const prev = activeStore;
  activeStore = null;
  prev.cleanupChannel?.();
  prev.counts.clear();
  prev.listeners.clear();
}

function notifyStore(store: UserScopedUnreadStore): void {
  store.total = store.counts.size;
  for (const listener of store.listeners) {
    listener(store.total);
  }
}

async function refreshStore(
  store: UserScopedUnreadStore,
  force = false,
): Promise<void> {
  if (activeStore !== store) return;
  const now = Date.now();
  if (!force && store.lastLoadedAtMs > 0 && now - store.lastLoadedAtMs < RECONCILE_COOLDOWN_MS) {
    return;
  }
  if (store.inFlight) return store.inFlight;

  const task = (async () => {
    try {
      const supabase = createClient();
      const fresh = await fetchUnreadConversationCounts(supabase);
      if (activeStore !== store) return;
      store.counts = fresh;
      store.lastLoadedAtMs = Date.now();
      notifyStore(store);
    } catch (err) {
      console.error("[useTotalUnread] Failed to load unread conversations:", err);
    } finally {
      store.inFlight = null;
    }
  })();

  store.inFlight = task;
  return task;
}

function getOrCreateStoreForUser(userId: string): UserScopedUnreadStore {
  if (activeStore && activeStore.userId === userId) {
    return activeStore;
  }

  // User changed or logged out previously — wipe previous user's state completely.
  teardownStore();

  const store: UserScopedUnreadStore = {
    userId,
    counts: new Map(),
    total: 0,
    listeners: new Set(),
    inFlight: null,
    lastLoadedAtMs: 0,
    cleanupChannel: null,
    wasSubscribed: false,
  };
  activeStore = store;

  const supabase = createClient();
  const channel = supabase
    .channel(`total-unread-realtime-${userId}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "conversations" },
      (payload) => {
        if (activeStore !== store) return;
        applyUnreadRealtimeEvent(store.counts, {
          eventType: payload.eventType,
          new: payload.new as Partial<Conversation> | undefined,
          old: payload.old as Partial<Conversation> | undefined,
        });
        notifyStore(store);
      },
    )
    .subscribe((status) => {
      if (activeStore !== store) return;
      if (status === "SUBSCRIBED") {
        if (store.wasSubscribed) {
          // Reconnect after transient drop: reconcile with cooldown guard.
          void refreshStore(store, false);
        } else {
          store.wasSubscribed = true;
        }
      }
    });

  store.cleanupChannel = () => {
    void supabase.removeChannel(channel);
  };

  void refreshStore(store, true);
  return store;
}

/** Test-only helper to reset module-level store between unit tests. */
export function __resetTotalUnreadStoreForTests(): void {
  teardownStore();
}

/**
 * Count of conversations with at least one unread inbound message for
 * the current user. Used by the sidebar badge and the Dashboard's
 * "Mensagens Não Lidas" card.
 *
 * Onda 1 (DEM-049):
 * - Queries only `unread_count > 0` in Postgres (cutting payload ~99%+).
 * - Paginates in chunks of 1,000 if ever needed (immune to PGRST_DB_MAX_ROWS).
 * - Deduplicates concurrent mounts (Sidebar + Dashboard) within the same
 *   authenticated `userId`, tearing down completely on logout / user change.
 */
export function useTotalUnread(): number {
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const [total, setTotal] = useState<number>(() =>
    userId && activeStore?.userId === userId ? activeStore.total : 0,
  );

  useEffect(() => {
    if (!userId) {
      teardownStore();
      return;
    }

    const store = getOrCreateStoreForUser(userId);
    const listener: UnreadListener = (nextTotal) => {
      setTotal(nextTotal);
    };
    store.listeners.add(listener);
    const syncTimer = setTimeout(() => {
      if (activeStore === store) {
        setTotal(store.total);
      }
    }, 0);

    return () => {
      clearTimeout(syncTimer);
      store.listeners.delete(listener);
      if (activeStore === store && store.listeners.size === 0) {
        teardownStore();
      }
    };
  }, [userId]);

  return userId ? total : 0;
}
