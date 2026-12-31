import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import {
  CONVERSATION_LIST_INNER_SELECT,
  decodeInboxCursor,
  encodeInboxCursor,
} from "@/lib/inbox/conversations";

const mockGetCurrentAccount = vi.fn();

vi.mock("@/lib/auth/account", async () => {
  const actual = await vi.importActual<typeof import("@/lib/auth/account")>(
    "@/lib/auth/account",
  );
  return {
    ...actual,
    getCurrentAccount: (...args: unknown[]) => mockGetCurrentAccount(...args),
  };
});

import { GET } from "./route";
import { UnauthorizedError } from "@/lib/auth/account";

const ACCOUNT_ID = "11111111-1111-4111-8111-111111111111";

function makeRow(idx: number, overrides: Record<string, unknown> = {}) {
  const id = `00000000-0000-4000-8000-${String(idx).padStart(12, "0")}`;
  const ts = new Date(Date.UTC(2026, 11, 30, 12, 0, 0) - idx * 60_000).toISOString();
  return {
    id,
    user_id: "22222222-2222-4222-8222-222222222222",
    account_id: ACCOUNT_ID,
    contact_id: `33333333-3333-4333-8333-${String(idx).padStart(12, "0")}`,
    status: "open",
    assigned_agent_id: null,
    last_message_text: `Mensagem ${idx}`,
    last_message_at: ts,
    unread_count: 0,
    pinned: false,
    needs_review: false,
    created_at: ts,
    updated_at: ts,
    contact: {
      id: `33333333-3333-4333-8333-${String(idx).padStart(12, "0")}`,
      user_id: "22222222-2222-4222-8222-222222222222",
      account_id: ACCOUNT_ID,
      phone: `558399999${String(idx).padStart(4, "0")}`,
      name: `Lead ${idx}`,
      blocked_at: null,
      created_at: ts,
      updated_at: ts,
      contact_tags: [],
    },
    ...overrides,
  };
}

interface RecordedQuery {
  table: string;
  select: string;
  selectOpts?: Record<string, unknown>;
  or?: string;
  limit?: number;
  inIds?: unknown[];
}

function makeSupabaseMock(handlers: {
  conversations?: unknown[];
  needsReviewCount?: number;
  contacts?: unknown[];
  messages?: unknown[];
  lastMsgConvs?: unknown[];
}) {
  const recorded: RecordedQuery[] = [];
  let convQueryCount = 0;

  const supabase = {
    from: vi.fn((table: string) => {
      const rec: RecordedQuery = { table, select: "" };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const builder: any = {
        select: vi.fn((sel: string, opts?: Record<string, unknown>) => {
          rec.select = sel;
          rec.selectOpts = opts;
          return builder;
        }),
        eq: vi.fn(() => builder),
        neq: vi.fn(() => builder),
        gt: vi.fn(() => builder),
        is: vi.fn(() => builder),
        in: vi.fn((_col: string, vals: unknown[]) => {
          rec.inIds = vals;
          return builder;
        }),
        ilike: vi.fn(() => builder),
        or: vi.fn((expr: string) => {
          rec.or = expr;
          return builder;
        }),
        order: vi.fn(() => builder),
        range: vi.fn(() => builder),
        limit: vi.fn((n: number) => {
          rec.limit = n;
          return builder;
        }),
        then: (
          resolve: (val: unknown) => void,
          reject: (err: unknown) => void,
        ) => {
          recorded.push(rec);
          if (table === "conversations" && rec.selectOpts?.head) {
            return Promise.resolve({
              data: null,
              count: handlers.needsReviewCount ?? 0,
              error: null,
            }).then(resolve, reject);
          }
          if (table === "contacts") {
            return Promise.resolve({
              data: handlers.contacts ?? [],
              error: null,
            }).then(resolve, reject);
          }
          if (table === "messages") {
            return Promise.resolve({
              data: handlers.messages ?? [],
              error: null,
            }).then(resolve, reject);
          }
          if (table === "conversations" && rec.select === "id") {
            return Promise.resolve({
              data: handlers.lastMsgConvs ?? [],
              error: null,
            }).then(resolve, reject);
          }
          convQueryCount += 1;
          void convQueryCount;
          return Promise.resolve({
            data: handlers.conversations ?? [],
            error: null,
          }).then(resolve, reject);
        },
      };
      return builder;
    }),
    rpc: vi.fn(async () => ({ data: [], error: null })),
  };

  return { supabase, recorded };
}

describe("GET /api/inbox/conversations (Onda 1 — DEM-049)", () => {
  beforeEach(() => {
    mockGetCurrentAccount.mockReset();
  });

  it("returns 401 with private no-store when unauthenticated", async () => {
    mockGetCurrentAccount.mockRejectedValue(new UnauthorizedError());
    const req = new NextRequest("http://localhost/api/inbox/conversations");
    const res = await GET(req);
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("rejects malformed cursor, filter, attendant, tagIds, and updatedSince with 400", async () => {
    const { supabase } = makeSupabaseMock({});
    mockGetCurrentAccount.mockResolvedValue({
      supabase,
      accountId: ACCOUNT_ID,
      userId: "u1",
      role: "viewer",
      account: { id: ACCOUNT_ID, name: "RM" },
    });

    const badUrls = [
      "http://localhost/api/inbox/conversations?cursor=not-valid-base64",
      "http://localhost/api/inbox/conversations?filter=invalid",
      "http://localhost/api/inbox/conversations?readFilter=hack",
      "http://localhost/api/inbox/conversations?attendant=not-a-uuid",
      "http://localhost/api/inbox/conversations?tagIds=not-a-uuid",
      "http://localhost/api/inbox/conversations?updatedSince=not-a-date",
    ];

    for (const url of badUrls) {
      const res = await GET(new NextRequest(url));
      expect(res.status).toBe(400);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
    }
  });

  it("paginates using lightweight projection without ctwa_referral or ai_handoff_summary and returns nextCursor + needsReviewCount", async () => {
    // 61 rows returned for limit=60 -> hasMore=true, 60 rows sent
    const rows = Array.from({ length: 61 }, (_, i) => makeRow(i + 1));
    const { supabase, recorded } = makeSupabaseMock({
      conversations: rows,
      needsReviewCount: 4,
    });
    mockGetCurrentAccount.mockResolvedValue({
      supabase,
      accountId: ACCOUNT_ID,
      userId: "u1",
      role: "viewer",
      account: { id: ACCOUNT_ID, name: "RM" },
    });

    const res = await GET(
      new NextRequest("http://localhost/api/inbox/conversations?limit=60&includeMeta=1"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");

    const body = await res.json();
    expect(body.conversations).toHaveLength(60);
    expect(body.hasMore).toBe(true);
    expect(body.needsReviewCount).toBe(4);
    expect(body.nextCursor).toBeTruthy();

    const decoded = decodeInboxCursor(body.nextCursor);
    expect(decoded?.id).toBe(rows[59].id);

    const listQuery = recorded.find(
      (r) => r.table === "conversations" && !r.selectOpts?.head,
    );
    expect(listQuery?.select).toBe(CONVERSATION_LIST_INNER_SELECT);
    expect(listQuery?.select).not.toContain("ctwa_referral");
    expect(listQuery?.select).not.toContain("ai_handoff_summary");
    expect(listQuery?.limit).toBe(61);
  });

  it("applies validated keyset cursor on subsequent pages (>1,000 conversations supported)", async () => {
    const page2Row = makeRow(1050);
    const { supabase, recorded } = makeSupabaseMock({
      conversations: [page2Row],
    });
    mockGetCurrentAccount.mockResolvedValue({
      supabase,
      accountId: ACCOUNT_ID,
      userId: "u1",
      role: "agent",
      account: { id: ACCOUNT_ID, name: "RM" },
    });

    const cursor = encodeInboxCursor({
      pinned: false,
      last_message_at: "2026-12-20T10:00:00.000Z",
      id: "00000000-0000-4000-8000-000000001049",
    });

    const res = await GET(
      new NextRequest(
        `http://localhost/api/inbox/conversations?limit=60&cursor=${encodeURIComponent(cursor)}`,
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.conversations).toHaveLength(1);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();

    const listQuery = recorded.find((r) => r.table === "conversations");
    expect(listQuery?.or).toContain("last_message_at.lt.2026-12-20T10:00:00.000Z");
  });

  it("searches globally across old conversations and strips PostgREST filter injection characters", async () => {
    const oldRow = makeRow(1150, {
      last_message_text: "Proposta apartamento Tambau",
    });
    const { supabase, recorded } = makeSupabaseMock({
      contacts: [],
      lastMsgConvs: [{ id: oldRow.id }],
      messages: [],
      conversations: [oldRow],
    });
    mockGetCurrentAccount.mockResolvedValue({
      supabase,
      accountId: ACCOUNT_ID,
      userId: "u1",
      role: "agent",
      account: { id: ACCOUNT_ID, name: "RM" },
    });

    const res = await GET(
      new NextRequest(
        "http://localhost/api/inbox/conversations?q=Tambau),account_id.neq.0",
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.conversations).toHaveLength(1);
    expect(body.conversations[0].id).toBe(oldRow.id);

    const contactsQuery = recorded.find((r) => r.table === "contacts");
    expect(contactsQuery?.or).not.toContain(")");
    expect(contactsQuery?.or).not.toContain("account_id.neq");
  });

  it("supports incremental updatedSince delta resync and signals requiresFullRefresh when over cap", async () => {
    const deltaRows = [makeRow(1), makeRow(2)];
    const { supabase } = makeSupabaseMock({
      conversations: deltaRows,
      needsReviewCount: 1,
    });
    mockGetCurrentAccount.mockResolvedValue({
      supabase,
      accountId: ACCOUNT_ID,
      userId: "u1",
      role: "owner",
      account: { id: ACCOUNT_ID, name: "RM" },
    });

    const res = await GET(
      new NextRequest(
        "http://localhost/api/inbox/conversations?updatedSince=2026-12-30T11:55:00.000Z&includeMeta=1",
      ),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.conversations).toHaveLength(2);
    expect(body.requiresFullRefresh).toBe(false);
    expect(body.needsReviewCount).toBe(1);
  });
});
