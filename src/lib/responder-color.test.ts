import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  applyFirstResponderToConversations,
  colorForAssignedAgent,
  colorForConversation,
  fetchAssignedAgentMapForConversations,
  resolveResponderColor,
} from "./responder-color";
import {
  applyConversationUpdate,
  mergeHydratedConversation,
} from "@/lib/inbox/conversation-list-reducer";
import type { Conversation, Profile } from "@/types";
import type { PlatformProfile } from "@/lib/platform/platform-profile";

const RONALDO_ID = "9e4fc8ba-cee9-440b-b3b4-e74b52135293";
const THATIANNA_ID = "8d09922c-dbb5-4ea9-9c23-9b72dd8ce7a8";

function profile(full_name: string | null, user_id = "user-id"): Profile {
  return { user_id, full_name } as Profile;
}

const TEAM_PROFILES: Profile[] = [
  profile("Ronaldo Meira", RONALDO_ID),
  profile("Thatianna Oliveira", THATIANNA_ID),
];

const DESKTOP_PROFILE = { maxInboxLeads: null } as PlatformProfile;

function makeConv(
  id: string,
  assigned_agent_id?: string | null,
  last_message_at = "2026-12-30T16:00:00.000Z",
): Conversation {
  return {
    id,
    assigned_agent_id: assigned_agent_id ?? undefined,
    last_message_at,
    unread_count: 0,
    status: "open",
  } as Conversation;
}

describe("resolveResponderColor & colorForAssignedAgent", () => {
  it("resolves Ronaldo to blue", () => {
    expect(resolveResponderColor(profile("Ronaldo Meira"))).toBe("blue");
    expect(colorForAssignedAgent(RONALDO_ID, TEAM_PROFILES)).toBe("blue");
  });

  it("resolves Thatianna Oliveira and Tatiana to pink", () => {
    expect(resolveResponderColor(profile("Thatianna Oliveira"))).toBe("pink");
    expect(resolveResponderColor(profile("Tatiana Souza"))).toBe("pink");
    expect(colorForAssignedAgent(THATIANNA_ID, TEAM_PROFILES)).toBe("pink");
  });

  it("falls back to gray for Clara (null/undefined) or unrecognized profiles", () => {
    expect(resolveResponderColor(profile("Someone Else"))).toBe("gray");
    expect(resolveResponderColor(null)).toBe("gray");
    expect(resolveResponderColor(undefined)).toBe("gray");
    expect(colorForAssignedAgent(null, TEAM_PROFILES)).toBe("gray");
    expect(colorForAssignedAgent(undefined, TEAM_PROFILES)).toBe("gray");
  });
});

describe("fetchAssignedAgentMapForConversations (scoped Pipeline loader)", () => {
  it("issues zero DB queries when there are no linked conversation IDs", async () => {
    const fromSpy = vi.fn();
    const db = { from: fromSpy } as unknown as SupabaseClient;

    const map = await fetchAssignedAgentMapForConversations(db, [null, undefined, ""]);
    expect(map.size).toBe(0);
    expect(fromSpy).not.toHaveBeenCalled();
  });

  it("deduplicates IDs to avoid redundant/repetitive queries", async () => {
    const inCalls: string[][] = [];
    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          in: vi.fn((_col: string, ids: string[]) => {
            inCalls.push(ids);
            return {
              not: vi.fn(async () => ({
                data: [{ id: "conv-1", assigned_agent_id: RONALDO_ID }],
                error: null,
              })),
            };
          }),
        })),
      })),
    } as unknown as SupabaseClient;

    const map = await fetchAssignedAgentMapForConversations(db, [
      "conv-1",
      "conv-1",
      "conv-1",
      null,
    ]);
    expect(inCalls).toEqual([["conv-1"]]);
    expect(colorForConversation("conv-1", map, TEAM_PROFILES)).toBe("blue");
  });

  for (const totalDbConversations of [1_000, 10_000, 100_000]) {
    it(`queries ONLY loaded conversation IDs on a simulated ${totalDbConversations.toLocaleString("en-US")}-conversation DB (no global scan)`, async () => {
      // Simulate a backing table of 1k / 10k / 100k conversations with an indexed PK lookup
      const dbIndex = new Map<string, string | null>();
      const oldestId = "conv-000000";
      const middleId = `conv-${String(Math.floor(totalDbConversations / 2)).padStart(6, "0")}`;
      const newestId = `conv-${String(totalDbConversations - 1).padStart(6, "0")}`;
      const claraId = `conv-${String(totalDbConversations - 2).padStart(6, "0")}`;

      dbIndex.set(oldestId, THATIANNA_ID);
      dbIndex.set(middleId, RONALDO_ID);
      dbIndex.set(newestId, RONALDO_ID);
      dbIndex.set(claraId, null);

      let queryCount = 0;
      const queriedBatches: string[][] = [];

      const db = {
        from: vi.fn(() => ({
          select: vi.fn(() => ({
            in: vi.fn((_col: string, ids: string[]) => {
              queryCount += 1;
              queriedBatches.push(ids);
              return {
                not: vi.fn(async () => ({
                  data: ids
                    .map((id) => ({ id, assigned_agent_id: dbIndex.get(id) ?? null }))
                    .filter((r) => r.assigned_agent_id !== null),
                  error: null,
                })),
              };
            }),
          })),
        })),
      } as unknown as SupabaseClient;

      // Board has 4 visible deals spanning oldest, middle, newest, and Clara-only
      const map = await fetchAssignedAgentMapForConversations(db, [
        oldestId,
        middleId,
        newestId,
        claraId,
      ]);

      // Strictly 1 scoped query for 4 IDs — never scans the 1k/10k/100k table
      expect(queryCount).toBe(1);
      expect(queriedBatches[0]).toHaveLength(4);
      expect(map.size).toBe(3);
      expect(colorForConversation(oldestId, map, TEAM_PROFILES)).toBe("pink");
      expect(colorForConversation(middleId, map, TEAM_PROFILES)).toBe("blue");
      expect(colorForConversation(newestId, map, TEAM_PROFILES)).toBe("blue");
      expect(colorForConversation(claraId, map, TEAM_PROFILES)).toBe("gray");
    });
  }

  it("batches cleanly beyond 200 loaded IDs without any arbitrary 300/500/800/1000 cap", async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `conv-${i}`);
    const batchSizes: number[] = [];

    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          in: vi.fn((_col: string, batch: string[]) => {
            batchSizes.push(batch.length);
            return {
              not: vi.fn(async () => ({
                data: batch.map((id, idx) => ({
                  id,
                  assigned_agent_id: idx % 2 === 0 ? RONALDO_ID : THATIANNA_ID,
                })),
                error: null,
              })),
            };
          }),
        })),
      })),
    } as unknown as SupabaseClient;

    const map = await fetchAssignedAgentMapForConversations(db, ids);
    expect(batchSizes).toEqual([200, 200, 50]);
    expect(map.size).toBe(450);
    expect(colorForConversation("conv-449", map, TEAM_PROFILES)).toBe("pink");
  });

  it("propagates database errors", async () => {
    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          in: vi.fn(() => ({
            not: vi.fn(async () => ({
              data: null,
              error: new Error("PostgREST timeout"),
            })),
          })),
        })),
      })),
    } as unknown as SupabaseClient;

    await expect(
      fetchAssignedAgentMapForConversations(db, ["conv-1"]),
    ).rejects.toThrow("PostgREST timeout");
  });
});

describe("Inbox direct conversation ownership & realtime sync", () => {
  it("applies first-responder ownership on send and preserves it on alternation", () => {
    const initial = [makeConv("conv-larissa", null), makeConv("conv-rafael", null)];

    expect(colorForAssignedAgent(initial[0].assigned_agent_id, TEAM_PROFILES)).toBe("gray");

    // Ronaldo intervenes on Larissa -> immediately blue
    const afterRonaldo = applyFirstResponderToConversations(initial, "conv-larissa", RONALDO_ID);
    expect(colorForAssignedAgent(afterRonaldo[0].assigned_agent_id, TEAM_PROFILES)).toBe("blue");
    expect(colorForAssignedAgent(afterRonaldo[1].assigned_agent_id, TEAM_PROFILES)).toBe("gray");

    // Thatianna replies later in the same thread -> original first-responder rule preserves Ronaldo (blue) & same ref
    const afterAlternation = applyFirstResponderToConversations(
      afterRonaldo,
      "conv-larissa",
      THATIANNA_ID,
    );
    expect(afterAlternation).toBe(afterRonaldo);
    expect(colorForAssignedAgent(afterAlternation[0].assigned_agent_id, TEAM_PROFILES)).toBe(
      "blue",
    );
  });

  it("syncs simultaneous operator manual transfer and handback to Clara via realtime UPDATE", () => {
    let list = [makeConv("conv-1", RONALDO_ID)];
    expect(colorForAssignedAgent(list[0].assigned_agent_id, TEAM_PROFILES)).toBe("blue");

    // Customer reply arrives -> assigned_agent_id stays Ronaldo
    list = applyConversationUpdate(
      list,
      makeConv("conv-1", RONALDO_ID, "2026-12-30T16:05:00.000Z"),
      null,
      DESKTOP_PROFILE,
    ).conversations;
    expect(colorForAssignedAgent(list[0].assigned_agent_id, TEAM_PROFILES)).toBe("blue");

    // Operator A manually transfers to Thatianna -> Operator B receives realtime UPDATE
    list = applyConversationUpdate(
      list,
      makeConv("conv-1", THATIANNA_ID, "2026-12-30T16:05:00.000Z"),
      null,
      DESKTOP_PROFILE,
    ).conversations;
    expect(colorForAssignedAgent(list[0].assigned_agent_id, TEAM_PROFILES)).toBe("pink");

    // Operator A returns conversation to Clara ("Retomar IA") -> realtime UPDATE sends null
    const handbackPayload = {
      ...makeConv("conv-1", null, "2026-12-30T16:05:00.000Z"),
      assigned_agent_id: null,
    } as unknown as Conversation;
    list = applyConversationUpdate(
      list,
      handbackPayload,
      null,
      DESKTOP_PROFILE,
    ).conversations;
    expect(colorForAssignedAgent(list[0].assigned_agent_id, TEAM_PROFILES)).toBe("gray");
  });

  it("preserves color when hydrating an older conversation opened via search or deep link", () => {
    const recentList = [makeConv("conv-recent", RONALDO_ID)];
    const oldHydrated = makeConv("conv-old-2025", THATIANNA_ID, "2025-05-01T10:00:00.000Z");

    const merged = mergeHydratedConversation(recentList, oldHydrated, DESKTOP_PROFILE);
    const found = merged.find((c) => c.id === "conv-old-2025");
    expect(colorForAssignedAgent(found?.assigned_agent_id, TEAM_PROFILES)).toBe("pink");
  });
});
