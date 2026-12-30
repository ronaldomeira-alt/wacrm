import { beforeEach, describe, expect, it, vi } from 'vitest'

const requireRoleMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/auth/account', () => ({
  requireRole: requireRoleMock,
  toErrorResponse: (err: unknown) =>
    new Response(JSON.stringify({ error: String(err) }), { status: 500 }),
}))

import { GET } from './route'

interface MockContact {
  id: string
  account_id: string
  name: string | null
  phone: string | null
  avatar_url: string | null
  blocked_at: string | null
  updated_at: string
}

interface MockConv {
  id: string
  account_id: string
  contact_id: string
  last_message_at: string | null
}

function makeFakeSupabase(contacts: MockContact[], conversations: MockConv[]) {
  return {
    from(table: string) {
      if (table === 'conversations') {
        const state: {
          accountId?: string
          contactId?: string
          contactIds?: string[]
          blockedNull?: boolean
          limitVal?: number
          single?: boolean
        } = {}
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string, val: string) => {
            if (col === 'account_id') state.accountId = val
            if (col === 'contact_id') state.contactId = val
            return chain
          },
          in: (col: string, vals: string[]) => {
            if (col === 'contact_id') state.contactIds = vals
            return chain
          },
          is: (col: string, val: unknown) => {
            if (col === 'contact.blocked_at' && val === null) state.blockedNull = true
            return chain
          },
          order: () => chain,
          limit: (n: number) => {
            state.limitVal = n
            return chain
          },
          maybeSingle: async () => {
            const rows = resolveConvs()
            return { data: rows[0] ?? null, error: null }
          },
          then: (resolve: (v: { data: unknown; error: null }) => void) => {
            resolve({ data: resolveConvs(), error: null })
          },
        }
        function resolveConvs() {
          let rows = conversations.filter((c) => !state.accountId || c.account_id === state.accountId)
          if (state.contactId) rows = rows.filter((c) => c.contact_id === state.contactId)
          if (state.contactIds) rows = rows.filter((c) => state.contactIds!.includes(c.contact_id))
          rows = [...rows].sort((a, b) => {
            const ta = a.last_message_at ? new Date(a.last_message_at).getTime() : 0
            const tb = b.last_message_at ? new Date(b.last_message_at).getTime() : 0
            return tb - ta
          })
          const enriched = rows
            .map((conv) => {
              const contact = contacts.find((ct) => ct.id === conv.contact_id) ?? null
              return { ...conv, contact }
            })
            .filter((r) => (!state.blockedNull ? true : Boolean(r.contact && !r.contact.blocked_at)))
          return state.limitVal ? enriched.slice(0, state.limitVal) : enriched
        }
        return chain
      }

      if (table === 'contacts') {
        const state: {
          accountId?: string
          id?: string
          blockedNull?: boolean
          orExpr?: string
          limitVal?: number
        } = {}
        const chain: Record<string, unknown> = {
          select: () => chain,
          eq: (col: string, val: string) => {
            if (col === 'account_id') state.accountId = val
            if (col === 'id') state.id = val
            return chain
          },
          is: (col: string, val: unknown) => {
            if (col === 'blocked_at' && val === null) state.blockedNull = true
            return chain
          },
          or: (expr: string) => {
            state.orExpr = expr
            return chain
          },
          order: () => chain,
          limit: (n: number) => {
            state.limitVal = n
            return chain
          },
          maybeSingle: async () => {
            const rows = resolveContacts()
            return { data: rows[0] ?? null, error: null }
          },
          then: (resolve: (v: { data: unknown; error: null }) => void) => {
            resolve({ data: resolveContacts(), error: null })
          },
        }
        function ilikeToRegex(pattern: string): RegExp {
          const escaped = pattern
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/%/g, '.*')
            .replace(/_/g, '.')
          return new RegExp(`^${escaped}$`, 'i')
        }
        function resolveContacts() {
          let rows = contacts.filter((c) => !state.accountId || c.account_id === state.accountId)
          if (state.id) rows = rows.filter((c) => c.id === state.id)
          if (state.blockedNull) rows = rows.filter((c) => !c.blocked_at)
          if (state.orExpr) {
            const clauses = state.orExpr.split(',')
            rows = rows.filter((c) =>
              clauses.some((clause) => {
                const m = clause.match(/^(name|phone)\.ilike\.(.+)$/)
                if (!m) return false
                const val = (c[m[1] as 'name' | 'phone'] ?? '') as string
                return ilikeToRegex(m[2]).test(val)
              }),
            )
          }
          return state.limitVal ? rows.slice(0, state.limitVal) : rows
        }
        return chain
      }
      throw new Error(`Unexpected table ${table}`)
    },
  }
}

describe('GET /api/whatsapp/forward/recipients', () => {
  const ACCOUNT_A = 'acct-a'
  const ACCOUNT_B = 'acct-b'

  // Simulate 1,180 contacts (> 1,000 PostgREST cap) with Paulo Souto as #2 most recent
  const contacts: MockContact[] = []
  const conversations: MockConv[] = []

  for (let i = 0; i < 1175; i++) {
    const id = `c-${String(i).padStart(4, '0')}`
    const ts = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString()
    contacts.push({
      id,
      account_id: ACCOUNT_A,
      name: i === 5 ? 'João Antigo Fora Do Top 50' : `Contato ${i}`,
      phone: `558399000${String(i).padStart(4, '0')}`,
      avatar_url: null,
      blocked_at: null,
      updated_at: ts,
    })
    conversations.push({
      id: `conv-${i}`,
      account_id: ACCOUNT_A,
      contact_id: id,
      last_message_at: ts,
    })
  }

  // Paulo Souto: created after the 1,000th contact, 2nd most recent conversation
  contacts.push({
    id: 'c-paulo-souto',
    account_id: ACCOUNT_A,
    name: 'Paulo Souto',
    phone: '5511910745225',
    avatar_url: null,
    blocked_at: null,
    updated_at: '2026-12-30T16:50:00.000Z',
  })
  conversations.push({
    id: 'conv-paulo-souto',
    account_id: ACCOUNT_A,
    contact_id: 'c-paulo-souto',
    last_message_at: '2026-12-30T16:47:56.000Z',
  })

  // Most recent conversation: Cezinha
  contacts.push({
    id: 'c-cezinha',
    account_id: ACCOUNT_A,
    name: 'Cezinha',
    phone: '5583999999999',
    avatar_url: null,
    blocked_at: null,
    updated_at: '2026-12-30T16:55:00.000Z',
  })
  conversations.push({
    id: 'conv-cezinha',
    account_id: ACCOUNT_A,
    contact_id: 'c-cezinha',
    last_message_at: '2026-12-30T16:55:00.000Z',
  })

  // Blocked contact (must never appear)
  contacts.push({
    id: 'c-blocked',
    account_id: ACCOUNT_A,
    name: 'Paulo Bloqueado',
    phone: '5511900000000',
    avatar_url: null,
    blocked_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-30T17:00:00.000Z',
  })
  conversations.push({
    id: 'conv-blocked',
    account_id: ACCOUNT_A,
    contact_id: 'c-blocked',
    last_message_at: '2026-12-30T17:00:00.000Z',
  })

  // Another tenant's contact (must never be exposed)
  contacts.push({
    id: 'c-other-tenant',
    account_id: ACCOUNT_B,
    name: 'Paulo Outro Tenant',
    phone: '5511910745225',
    avatar_url: null,
    blocked_at: null,
    updated_at: '2026-12-30T17:05:00.000Z',
  })
  conversations.push({
    id: 'conv-other-tenant',
    account_id: ACCOUNT_B,
    contact_id: 'c-other-tenant',
    last_message_at: '2026-12-30T17:05:00.000Z',
  })

  beforeEach(() => {
    vi.clearAllMocks()
    requireRoleMock.mockResolvedValue({
      supabase: makeFakeSupabase(contacts, conversations),
      accountId: ACCOUNT_A,
      userId: 'user-ronaldo',
    })
  })

  it('returns up to 50 recent distinct suggestions ordered by last_message_at DESC with Paulo Souto at #2 (no 1000-row truncation)', async () => {
    const res = await GET(new Request('http://localhost/api/whatsapp/forward/recipients'))
    expect(res.status).toBe(200)
    const body = await res.json()

    expect(body.mode).toBe('recent')
    expect(body.recipients).toHaveLength(50)
    expect(body.recipients[0].id).toBe('c-cezinha')
    expect(body.recipients[1].id).toBe('c-paulo-souto')
    // No blocked or cross-tenant contacts
    expect(body.recipients.some((r: { id: string }) => r.id === 'c-blocked')).toBe(false)
    expect(body.recipients.some((r: { id: string }) => r.id === 'c-other-tenant')).toBe(false)
  })

  it('finds Paulo Souto by full name, partial name, and formatted phone number', async () => {
    for (const q of ['Paulo Souto', 'paulo', '(11) 91074-5225', '910745225']) {
      const res = await GET(
        new Request(`http://localhost/api/whatsapp/forward/recipients?q=${encodeURIComponent(q)}`),
      )
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.mode).toBe('search')
      expect(body.recipients.map((r: { id: string }) => r.id)).toContain('c-paulo-souto')
      expect(body.recipients.some((r: { id: string }) => r.id === 'c-blocked')).toBe(false)
      expect(body.recipients.some((r: { id: string }) => r.id === 'c-other-tenant')).toBe(false)
    }
  })

  it('finds old contacts outside the top 50 using accent-insensitive search ("joao" -> "João")', async () => {
    const res = await GET(
      new Request('http://localhost/api/whatsapp/forward/recipients?q=joao+antigo'),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.recipients.map((r: { id: string }) => r.id)).toContain('c-0005')
  })
})
