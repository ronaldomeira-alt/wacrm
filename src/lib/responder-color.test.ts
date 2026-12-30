import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  colorForConversation,
  fetchAssignedAgentMap,
  mergeLoadedAssignedAgents,
  resolveResponderColor,
  syncAssignedAgentInMap,
} from "./responder-color";
import type { Profile } from "@/types";

const RONALDO_ID = "9e4fc8ba-cee9-440b-b3b4-e74b52135293";
const THATIANNA_ID = "8d09922c-dbb5-4ea9-9c23-9b72dd8ce7a8";

function profile(full_name: string | null, user_id = "user-id"): Profile {
  return { user_id, full_name } as Profile;
}

const TEAM_PROFILES: Profile[] = [
  profile("Ronaldo Meira", RONALDO_ID),
  profile("Thatianna Oliveira", THATIANNA_ID),
];

describe("resolveResponderColor", () => {
  it("resolves Ronaldo to blue", () => {
    expect(resolveResponderColor(profile("Ronaldo Meira"))).toBe("blue");
  });

  it("resolves her real stored name, Thatianna Oliveira, to pink", () => {
    // Regression: a bare `includes("tati")` misses "Thatianna" — the
    // inserted "h" (t-h-a-t-i-...) breaks the substring run.
    expect(resolveResponderColor(profile("Thatianna Oliveira"))).toBe("pink");
  });

  it("resolves the shorter spelling, Tatiana, to pink too", () => {
    expect(resolveResponderColor(profile("Tatiana Souza"))).toBe("pink");
  });

  it("falls back to gray for an unrecognized profile", () => {
    expect(resolveResponderColor(profile("Someone Else"))).toBe("gray");
  });

  it("falls back to gray for a null/missing profile", () => {
    expect(resolveResponderColor(null)).toBe("gray");
    expect(resolveResponderColor(undefined)).toBe("gray");
  });
});

describe("fetchAssignedAgentMap", () => {
  it("paginates past PostgREST's 1000-row cap and returns every assigned conversation", async () => {
    // Simulate 1,075 assigned conversations (matching the real regression
    // threshold where rows 1001..1075 — including Larissa and Rafael Barbosa —
    // were silently dropped by the unpaginated query).
    const allRows = Array.from({ length: 1075 }, (_, i) => ({
      id: `conv-${String(i).padStart(4, "0")}`,
      assigned_agent_id: i % 2 === 0 ? RONALDO_ID : THATIANNA_ID,
    }));

    const rangeCalls: Array<[number, number]> = [];
    const orderCalls: Array<[string, { ascending: boolean }]> = [];

    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          not: vi.fn(() => ({
            order: vi.fn((col: string, opts: { ascending: boolean }) => {
              orderCalls.push([col, opts]);
              return {
                range: vi.fn(async (from: number, to: number) => {
                  rangeCalls.push([from, to]);
                  return {
                    data: allRows.slice(from, to + 1),
                    error: null,
                  };
                }),
              };
            }),
          })),
        })),
      })),
    } as unknown as SupabaseClient;

    const map = await fetchAssignedAgentMap(db);

    expect(map.size).toBe(1075);
    expect(orderCalls).toEqual([
      ["id", { ascending: true }],
      ["id", { ascending: true }],
    ]);
    expect(rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
    // Verify conversations beyond the 1000th row resolve to the right color
    expect(colorForConversation("conv-1074", map, TEAM_PROFILES)).toBe("blue");
    expect(colorForConversation("conv-1073", map, TEAM_PROFILES)).toBe("pink");
  });

  it("stops after one page when fewer than 1000 assigned conversations exist", async () => {
    const rangeSpy = vi.fn(async () => ({
      data: [{ id: "conv-1", assigned_agent_id: RONALDO_ID }],
      error: null,
    }));

    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          not: vi.fn(() => ({
            order: vi.fn(() => ({ range: rangeSpy })),
          })),
        })),
      })),
    } as unknown as SupabaseClient;

    const map = await fetchAssignedAgentMap(db);
    expect(rangeSpy).toHaveBeenCalledTimes(1);
    expect(map.get("conv-1")).toBe(RONALDO_ID);
  });

  it("propagates database errors", async () => {
    const db = {
      from: vi.fn(() => ({
        select: vi.fn(() => ({
          not: vi.fn(() => ({
            order: vi.fn(() => ({
              range: vi.fn(async () => ({
                data: null,
                error: new Error("PostgREST timeout"),
              })),
            })),
          })),
        })),
      })),
    } as unknown as SupabaseClient;

    await expect(fetchAssignedAgentMap(db)).rejects.toThrow("PostgREST timeout");
  });
});

describe("syncAssignedAgentInMap & mergeLoadedAssignedAgents", () => {
  it("keeps Clara-only conversations gray and immediately reflects human takeover", () => {
    const initial = new Map<string, string>();
    expect(colorForConversation("conv-clara", initial, TEAM_PROFILES)).toBe("gray");

    // Ronaldo takes over (via realtime UPDATE or hydration)
    const afterRonaldo = syncAssignedAgentInMap(initial, "conv-clara", RONALDO_ID);
    expect(colorForConversation("conv-clara", afterRonaldo, TEAM_PROFILES)).toBe("blue");

    // Incoming customer message triggers UPDATE with same assigned_agent_id -> no-op, preserves reference & blue
    const afterCustomerReply = syncAssignedAgentInMap(afterRonaldo, "conv-clara", RONALDO_ID);
    expect(afterCustomerReply).toBe(afterRonaldo);
    expect(colorForConversation("conv-clara", afterCustomerReply, TEAM_PROFILES)).toBe("blue");
  });

  it("reflects simultaneous operator manual transfer and handback to Clara in real time", () => {
    let map = new Map<string, string>([["conv-1", RONALDO_ID]]);
    expect(colorForConversation("conv-1", map, TEAM_PROFILES)).toBe("blue");

    // Manual transfer to Thatianna observed via realtime UPDATE on another operator's tab
    map = syncAssignedAgentInMap(map, "conv-1", THATIANNA_ID);
    expect(colorForConversation("conv-1", map, TEAM_PROFILES)).toBe("pink");

    // Handback to Clara ("Retomar IA") clears assigned_agent_id -> gray
    map = syncAssignedAgentInMap(map, "conv-1", null);
    expect(colorForConversation("conv-1", map, TEAM_PROFILES)).toBe("gray");
    expect(map.has("conv-1")).toBe(false);
  });

  it("merges freshly loaded conversations without dropping entries outside the loaded window", () => {
    const prev = new Map<string, string>([
      ["conv-older-outside-top50", THATIANNA_ID],
      ["conv-reassigned", RONALDO_ID],
    ]);

    const merged = mergeLoadedAssignedAgents(prev, [
      { id: "conv-new-ronaldo", assigned_agent_id: RONALDO_ID },
      { id: "conv-clara-only", assigned_agent_id: null },
      { id: "conv-reassigned", assigned_agent_id: THATIANNA_ID },
    ]);

    expect(colorForConversation("conv-older-outside-top50", merged, TEAM_PROFILES)).toBe("pink");
    expect(colorForConversation("conv-new-ronaldo", merged, TEAM_PROFILES)).toBe("blue");
    expect(colorForConversation("conv-clara-only", merged, TEAM_PROFILES)).toBe("gray");
    expect(colorForConversation("conv-reassigned", merged, TEAM_PROFILES)).toBe("pink");
  });
});
