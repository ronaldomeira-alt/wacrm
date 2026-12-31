import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applyUnreadRealtimeEvent,
  fetchUnreadConversationCounts,
} from "./use-total-unread";

function makeUnreadSupabaseMock(pages: Array<Array<{ id: string; unread_count: number }>>) {
  const calls: Array<{ gt: [string, number] | null; range: [number, number] | null }> = [];
  let pageIndex = 0;

  const supabase = {
    from: vi.fn(() => {
      const state: { gt: [string, number] | null; range: [number, number] | null } = {
        gt: null,
        range: null,
      };
      const builder = {
        select: vi.fn(() => builder),
        gt: vi.fn((col: string, val: number) => {
          state.gt = [col, val];
          return builder;
        }),
        order: vi.fn(() => builder),
        range: vi.fn(async (from: number, to: number) => {
          state.range = [from, to];
          calls.push(state);
          const data = pages[pageIndex] ?? [];
          pageIndex += 1;
          return { data, error: null };
        }),
      };
      return builder;
    }),
  } as unknown as SupabaseClient;

  return { supabase, calls };
}

describe("useTotalUnread helpers (Onda 1 — DEM-049)", () => {
  it("applies unread_count > 0 directly in the DB query and fetches a single page when under limit", async () => {
    const { supabase, calls } = makeUnreadSupabaseMock([
      [
        { id: "c-1", unread_count: 2 },
        { id: "c-2", unread_count: 1 },
      ],
    ]);

    const counts = await fetchUnreadConversationCounts(supabase);

    expect(counts.size).toBe(2);
    expect(counts.get("c-1")).toBe(2);
    expect(counts.get("c-2")).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].gt).toEqual(["unread_count", 0]);
    expect(calls[0].range).toEqual([0, 999]);
  });

  it("paginates past PostgREST 1,000-row ceiling without silent truncation", async () => {
    const page1 = Array.from({ length: 1000 }, (_, i) => ({
      id: `conv-${String(i).padStart(4, "0")}`,
      unread_count: 1,
    }));
    const page2 = Array.from({ length: 250 }, (_, i) => ({
      id: `conv-${String(1000 + i).padStart(4, "0")}`,
      unread_count: 3,
    }));
    const { supabase, calls } = makeUnreadSupabaseMock([page1, page2]);

    const counts = await fetchUnreadConversationCounts(supabase);

    expect(counts.size).toBe(1250);
    expect(calls).toHaveLength(2);
    expect(calls[0].range).toEqual([0, 999]);
    expect(calls[1].range).toEqual([1000, 1999]);
  });

  it("updates unread total in O(1) on realtime INSERT, UPDATE (read/unread), and DELETE", () => {
    const counts = new Map<string, number>([["c-1", 2]]);

    expect(
      applyUnreadRealtimeEvent(counts, {
        eventType: "INSERT",
        new: { id: "c-2", unread_count: 1 },
      }),
    ).toBe(2);

    // Marking c-1 as read removes it from the map and decrements total
    expect(
      applyUnreadRealtimeEvent(counts, {
        eventType: "UPDATE",
        new: { id: "c-1", unread_count: 0 },
      }),
    ).toBe(1);
    expect(counts.has("c-1")).toBe(false);

    // Deleting c-2 drops total to 0
    expect(
      applyUnreadRealtimeEvent(counts, {
        eventType: "DELETE",
        old: { id: "c-2" },
      }),
    ).toBe(0);
  });
});
