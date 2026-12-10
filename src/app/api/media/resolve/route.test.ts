import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __resetRateLimitForTests } from '@/lib/rate-limit'

// ---------------------------------------------------------------------------
// POST /api/media/resolve — the session-authed read path for PRIVATE media.
// Covers scenario 5 from the validation list: Account A must never be able
// to turn Account B's private key into a usable signed URL, whether by
// guessing a foreign account_id prefix or by referencing a real key that
// happens to belong to someone else.
// ---------------------------------------------------------------------------

process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://supabase.ronaldomeira.com.br'

const CALLER_ACCOUNT = '11111111-2222-3333-4444-555555555555'
const FOREIGN_ACCOUNT = '99999999-8888-7777-6666-555555555555'

type LegacySignResult = { data: { signedUrl: string } | null; error: { message: string } | null }
const legacySign = vi.hoisted(() =>
  vi.fn(async (path: string, ttl: number): Promise<LegacySignResult> => ({
    data: { signedUrl: `https://signed.example/${path}?ttl=${ttl}` },
    error: null,
  })),
)

vi.mock('@/lib/storage/admin-client', () => ({
  supabaseAdmin: () => ({
    storage: { from: vi.fn(() => ({ createSignedUrl: legacySign })) },
  }),
}))

let completedPrivateRows: Array<{ object_key: string }> = []

const fromMock = vi.fn((table: string) => {
  if (table !== 'media_objects') throw new Error(`Unexpected table: ${table}`)
  let inClause: string[] = []
  const builder: Record<string, unknown> = {}
  const chain = () => builder
  builder.select = vi.fn(chain)
  builder.eq = vi.fn(chain)
  builder.in = vi.fn((_col: string, keys: string[]) => {
    inClause = keys
    return builder
  })
  builder.then = (resolve: (v: unknown) => unknown) =>
    resolve({
      data: completedPrivateRows.filter((r) => inClause.includes(r.object_key)),
      error: null,
    })
  return builder
})

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: { id: 'user-1' } }, error: null })) },
    from: vi.fn((table: string) => {
      if (table === 'profiles') {
        const b: Record<string, unknown> = {}
        const chain = () => b
        b.select = vi.fn(chain)
        b.eq = vi.fn(chain)
        b.maybeSingle = vi.fn(async () => ({
          data: { account_id: CALLER_ACCOUNT, account_role: 'agent' },
          error: null,
        }))
        return b
      }
      if (table === 'accounts') {
        const b: Record<string, unknown> = {}
        const chain = () => b
        b.select = vi.fn(chain)
        b.eq = vi.fn(chain)
        b.maybeSingle = vi.fn(async () => ({ data: { id: CALLER_ACCOUNT, name: 'Acme' }, error: null }))
        return b
      }
      return fromMock(table)
    }),
  })),
}))

vi.mock('@/lib/storage/r2-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage/r2-client')>()
  return {
    ...actual,
    getR2Client: vi.fn(() => ({}) as unknown),
    getR2Bucket: vi.fn(() => 'wacrm-media'),
  }
})

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async () => 'https://fake-r2-endpoint.example/signed?sig=abc'),
}))

import { POST } from './route'

function resolveKeys(keys: string[]) {
  return POST(
    new Request('http://localhost/api/media/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    }),
  )
}

describe('POST /api/media/resolve', () => {
  beforeEach(() => {
    completedPrivateRows = []
    __resetRateLimitForTests()
    vi.clearAllMocks()
    legacySign.mockResolvedValue({
      data: { signedUrl: 'https://signed.example/legacy.jpg?ttl=600' },
      error: null,
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('resolves the caller account\'s own completed private key', async () => {
    const key = `${CALLER_ACCOUNT}/image/2026/09/mine.png`
    completedPrivateRows = [{ object_key: key }]

    const res = await resolveKeys([key])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(json.resolved).toHaveLength(1)
    expect(json.resolved[0].key).toBe(key)
    expect(json.invalid).toEqual([])

    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')
    expect(getSignedUrl).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        input: expect.objectContaining({
          ResponseCacheControl: 'private, max-age=86400, immutable',
        }),
      }),
      { expiresIn: 86400 },
    )
  })

  it("rejects another account's key by prefix alone, before any DB round trip", async () => {
    const foreignKey = 'acct-B/image/2026/09/theirs.png'
    // Even if a matching row existed (it doesn't need to for this check to
    // matter), the prefix check alone must reject it — never signs a URL
    // for a key whose leading segment isn't the caller's own account.
    completedPrivateRows = [{ object_key: foreignKey }]

    const res = await resolveKeys([foreignKey])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.resolved).toEqual([])
    expect(json.invalid).toEqual([foreignKey])
    // The prefix mismatch is caught before the DB is ever asked about it.
    expect(fromMock).not.toHaveBeenCalled()
  })

  it('rejects a key that matches the account prefix but has no completed row (unknown / private-mislabeled / pending)', async () => {
    const key = `${CALLER_ACCOUNT}/image/2026/09/never-uploaded.png`
    completedPrivateRows = []

    const res = await resolveKeys([key])
    const json = await res.json()

    expect(json.resolved).toEqual([])
    expect(json.invalid).toEqual([key])
  })

  // --- DEM-018: legacy chat-media URLs ---

  const legacyUrl = (origin: string, account: string, file = 'photo.jpg') =>
    `${origin}/storage/v1/object/public/chat-media/account-${account}/2026/01/${file}`

  it('DEM-018: signs the caller account\'s own legacy URL (self-hosted + legacy hosted origins) with 600s TTL', async () => {
    const selfHosted = legacyUrl('https://supabase.ronaldomeira.com.br', CALLER_ACCOUNT)
    const legacyHosted = legacyUrl('https://advgpexabtbvkvpqxqjl.supabase.co', CALLER_ACCOUNT)
    legacySign.mockImplementation(async (path: string) => ({
      data: { signedUrl: `https://signed.example/${path}` },
      error: null,
    }))

    const before = Date.now()
    const res = await resolveKeys([selfHosted, legacyHosted])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(json.invalid).toEqual([])
    expect(json.resolved.map((r: { key: string }) => r.key)).toEqual([selfHosted, legacyHosted])
    for (const r of json.resolved) {
      // 10-minute TTL, not the R2 24h TTL
      expect(r.expiresAt).toBeGreaterThan(before)
      expect(r.expiresAt).toBeLessThanOrEqual(Date.now() + 600_000)
      expect(r.url).toContain(`account-${CALLER_ACCOUNT}/2026/01/photo.jpg`)
    }
    expect(legacySign).toHaveBeenCalledWith(
      `account-${CALLER_ACCOUNT}/2026/01/photo.jpg`,
      600,
    )
  })

  it('DEM-018: never signs another account\'s legacy URL (tenant mismatch -> invalid)', async () => {
    const foreign = legacyUrl('https://advgpexabtbvkvpqxqjl.supabase.co', FOREIGN_ACCOUNT)

    const res = await resolveKeys([foreign])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.resolved).toEqual([])
    expect(json.invalid).toEqual([foreign])
    expect(legacySign).not.toHaveBeenCalled()
  })

  it('DEM-018: a malformed legacy URL (traversal) is invalid and never signed', async () => {
    const evil = `https://advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-${CALLER_ACCOUNT}/%2e%2e/secret.jpg`

    const res = await resolveKeys([evil])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.resolved).toEqual([])
    expect(json.invalid).toEqual([evil])
    expect(legacySign).not.toHaveBeenCalled()
  })

  it('DEM-018: one failing createSignedUrl moves only that key to invalid (no 500 for the batch)', async () => {
    const missing = legacyUrl('https://advgpexabtbvkvpqxqjl.supabase.co', CALLER_ACCOUNT, 'missing.jpg')
    const present = legacyUrl('https://advgpexabtbvkvpqxqjl.supabase.co', CALLER_ACCOUNT, 'present.jpg')
    legacySign.mockImplementation(async (path: string) =>
      path.endsWith('missing.jpg')
        ? { data: null, error: { message: 'Object not found' } }
        : { data: { signedUrl: `https://signed.example/${path}` }, error: null },
    )

    const res = await resolveKeys([missing, present])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.invalid).toEqual([missing])
    expect(json.resolved).toHaveLength(1)
    expect(json.resolved[0].key).toBe(present)
  })

  it('DEM-018: mixed batch resolves R2 own key + legacy own URL together', async () => {
    const r2Key = `${CALLER_ACCOUNT}/image/2026/09/mine.png`
    completedPrivateRows = [{ object_key: r2Key }]
    const legacy = legacyUrl('https://supabase.ronaldomeira.com.br', CALLER_ACCOUNT)

    const res = await resolveKeys([r2Key, legacy])
    const json = await res.json()

    expect(res.status).toBe(200)
    expect(json.invalid).toEqual([])
    expect(json.resolved.map((r: { key: string }) => r.key).sort()).toEqual([legacy, r2Key].sort())
  })

  it('DEM-018: 400 responses also carry the no-store headers', async () => {
    const res = await resolveKeys([])
    expect(res.status).toBe(400)
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
  })
})
