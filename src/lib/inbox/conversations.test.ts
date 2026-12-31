import { describe, it, expect } from "vitest";
import {
  buildKeysetCursorOrFilter,
  CONVERSATION_LIST_INNER_SELECT,
  CONVERSATION_LIST_SELECT,
  CONVERSATION_SELECT,
  decodeInboxCursor,
  encodeInboxCursor,
  hasConversationDetail,
  matchesContactFilters,
  mergeConversationPages,
  normalizeConversation,
  preserveHydratedDetailFields,
} from "./conversations";
import type { Conversation } from "@/types";

function makeConversation(
  contact: Partial<Conversation["contact"]> | null,
): Conversation {
  return {
    id: "c1",
    user_id: "u1",
    contact_id: "ct1",
    status: "open",
    unread_count: 0,
    pinned: false,
    created_at: "",
    updated_at: "",
    contact: contact
      ? {
          id: "ct1",
          user_id: "u1",
          account_id: "a1",
          phone: "123",
          created_at: "",
          updated_at: "",
          ...contact,
        }
      : undefined,
  };
}

const tag = (id: string, name = id) => ({
  id,
  user_id: "u1",
  name,
  color: "#fff",
  created_at: "",
});

describe("matchesContactFilters", () => {
  it("matches everything when no filters are set", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(matchesContactFilters(conv, { tagIds: [], company: null })).toBe(
      true,
    );
    expect(makeConversation(null)).toBeDefined();
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: [],
        company: null,
      }),
    ).toBe(true);
  });

  it("uses OR logic across tags", () => {
    const conv = makeConversation({ tags: [tag("t1"), tag("t2")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t2", "t9"], company: null }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t9"], company: null }),
    ).toBe(false);
  });

  it("excludes conversations whose contact has no tags when a tag filter is active", () => {
    const conv = makeConversation({ tags: [] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: null }),
    ).toBe(false);
    expect(
      matchesContactFilters(makeConversation(null), {
        tagIds: ["t1"],
        company: null,
      }),
    ).toBe(false);
  });

  it("matches company exactly, trimming whitespace", () => {
    const conv = makeConversation({ company: "  Acme  " });
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: [], company: "Other" }),
    ).toBe(false);
  });

  it("requires both tag and company to match when both are set (AND across facets)", () => {
    const conv = makeConversation({ company: "Acme", tags: [tag("t1")] });
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Acme" }),
    ).toBe(true);
    expect(
      matchesContactFilters(conv, { tagIds: ["t1"], company: "Other" }),
    ).toBe(false);
    expect(
      matchesContactFilters(conv, { tagIds: ["tX"], company: "Acme" }),
    ).toBe(false);
  });
});

describe("normalizeConversation", () => {
  it("flattens embedded contact_tags into contact.tags", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      pinned: false,
      created_at: "",
      updated_at: "",
      contact: {
        id: "ct1",
        user_id: "u1",
        account_id: "a1",
        phone: "123",
        created_at: "",
        updated_at: "",
        contact_tags: [{ tags: tag("t1", "VIP") }, { tags: null }],
      },
    };
    const normalized = normalizeConversation(raw);
    expect(normalized.contact?.tags).toEqual([tag("t1", "VIP")]);
    // The raw join key is dropped from the flattened contact.
    expect(
      (normalized.contact as unknown as Record<string, unknown>).contact_tags,
    ).toBeUndefined();
  });

  it("passes through a conversation with no contact", () => {
    const raw = {
      id: "c1",
      user_id: "u1",
      contact_id: "ct1",
      status: "open" as const,
      unread_count: 0,
      pinned: false,
      created_at: "",
      updated_at: "",
      contact: null,
    };
    // A contactless row passes through untouched (consumers use `?.`).
    expect(normalizeConversation(raw).contact).toBeNull();
  });
});

describe("Onda 1 Inbox pagination & lightweight select helpers (DEM-049)", () => {
  it("excludes ctwa_referral and ai_handoff_summary from list projections while preserving CONVERSATION_SELECT", () => {
    expect(CONVERSATION_LIST_SELECT).not.toContain("ctwa_referral");
    expect(CONVERSATION_LIST_SELECT).not.toContain("ai_handoff_summary");
    expect(CONVERSATION_LIST_INNER_SELECT).not.toContain("ctwa_referral");
    expect(CONVERSATION_LIST_INNER_SELECT).not.toContain("ai_handoff_summary");
    expect(CONVERSATION_LIST_INNER_SELECT).toContain("contact:contacts!inner(");
    expect(CONVERSATION_SELECT).toContain("*");
  });

  it("encodes and validates keyset cursors strictly", () => {
    const cursor = {
      pinned: false,
      last_message_at: "2026-12-30T15:00:00.000Z",
      id: "11111111-1111-4111-8111-111111111111",
    };
    const encoded = encodeInboxCursor(cursor);
    expect(decodeInboxCursor(encoded)).toEqual(cursor);
    expect(decodeInboxCursor("invalid!!!")).toBeNull();
    expect(
      decodeInboxCursor(
        Buffer.from(
          JSON.stringify({ pinned: false, last_message_at: "2026-12-30T15:00:00Z", id: "not-a-uuid" }),
        ).toString("base64url"),
      ),
    ).toBeNull();

    const orExpr = buildKeysetCursorOrFilter(cursor);
    expect(orExpr).toContain("and(pinned.eq.false,last_message_at.lt.2026-12-30T15:00:00.000Z)");
    expect(orExpr).toContain("id.lt.11111111-1111-4111-8111-111111111111");
  });

  it("preserves hydrated detail fields across list merges and caps only when maxItems is set", () => {
    const hydrated: Conversation = {
      ...makeConversation({ name: "Maria" }),
      id: "00000000-0000-4000-8000-000000000001",
      last_message_at: "2026-12-30T15:00:00.000Z",
      ctwa_referral: { headline: "Residencial Tambau" },
      ai_handoff_summary: "Lead pediu simulacao",
    };
    const slimUpdate: Conversation = {
      ...makeConversation({ name: "Maria" }),
      id: "00000000-0000-4000-8000-000000000001",
      last_message_at: "2026-12-30T15:05:00.000Z",
      last_message_text: "Oi!",
    };

    expect(hasConversationDetail(hydrated)).toBe(true);
    expect(hasConversationDetail(slimUpdate)).toBe(false);

    const preserved = preserveHydratedDetailFields(hydrated, slimUpdate);
    expect(preserved.last_message_text).toBe("Oi!");
    expect(preserved.ctwa_referral).toEqual({ headline: "Residencial Tambau" });
    expect(preserved.ai_handoff_summary).toBe("Lead pediu simulacao");

    const older: Conversation = {
      ...makeConversation({ name: "Joao" }),
      id: "00000000-0000-4000-8000-000000000002",
      last_message_at: "2026-12-30T14:00:00.000Z",
    };

    const appended = mergeConversationPages([hydrated], [slimUpdate, older], {
      mode: "append",
      maxItems: null,
    });
    expect(appended).toHaveLength(2);
    expect(appended[0].id).toBe(hydrated.id);
    expect(appended[0].ctwa_referral).toEqual({ headline: "Residencial Tambau" });

    const mobileCapped = mergeConversationPages([hydrated], [older], {
      mode: "delta",
      maxItems: 1,
    });
    expect(mobileCapped).toHaveLength(1);
    expect(mobileCapped[0].id).toBe(hydrated.id);
  });
});
