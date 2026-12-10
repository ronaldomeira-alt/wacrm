import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// resolveMediaUrlForSend — what send-message.ts and template-header-handle.ts
// call right before Meta needs to fetch a media URL. Covers scenarios 8/9
// from the validation list:
//   8. Meta can fetch public media through the WACRM public-media URL
//      (resolved in-process to a real signed R2 URL, not the redirect route
//      itself — avoids the redirect:'manual' interaction bug).
//   9. Private media still goes out to Meta via a short-TTL signed URL.
// Plus: a legacy https:// value (Supabase URL / pasted external link)
// passes through completely unchanged.
// ---------------------------------------------------------------------------

process.env.NEXT_PUBLIC_SITE_URL = 'https://crmronaldomeira.com'
process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://supabase.ronaldomeira.com.br'
process.env.R2_ACCOUNT_ID = 'acct'
process.env.R2_ACCESS_KEY_ID = 'key'
process.env.R2_SECRET_ACCESS_KEY = 'secret'
process.env.R2_BUCKET = 'wacrm-media'
process.env.R2_ENDPOINT = 'https://acct.r2.cloudflarestorage.com'

let publicRow: { object_key: string } | null = null

type LegacySignResult = { data: { signedUrl: string } | null; error: { message: string } | null }
const legacySign = vi.hoisted(() =>
  vi.fn(async (path: string, ttl: number): Promise<LegacySignResult> => ({
    data: { signedUrl: `https://signed.example/legacy/${path}?ttl=${ttl}` },
    error: null,
  })),
)

vi.mock('@/lib/storage/admin-client', () => ({
  supabaseAdmin: () => ({
    from: () => {
      const b: Record<string, unknown> = {}
      const chain = () => b
      b.select = vi.fn(chain)
      b.eq = vi.fn(chain)
      b.maybeSingle = vi.fn(async () => ({ data: publicRow, error: null }))
      return b
    },
    storage: { from: vi.fn(() => ({ createSignedUrl: legacySign })) },
  }),
}))

vi.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: vi.fn(async (_client: unknown, command: { input: { Key: string } }) =>
    `https://fake-r2-endpoint.example/signed/${command.input.Key}`,
  ),
}))

import { resolveMediaUrlForSend } from './resolve-media-for-send'

describe('resolveMediaUrlForSend', () => {
  beforeEach(() => {
    publicRow = null
    vi.clearAllMocks()
    legacySign.mockResolvedValue({
      data: { signedUrl: 'https://signed.example/legacy/default?ttl=600' },
      error: null,
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('passes a legacy Supabase / pasted external https:// URL through unchanged', async () => {
    const url = 'https://example.supabase.co/storage/v1/object/public/chat-media/x.png'
    await expect(resolveMediaUrlForSend(url)).resolves.toBe(url)
  })

  it('scenario 8: resolves our own public-media URL in-process to a real signed R2 URL (no HTTP round trip to ourselves)', async () => {
    const key = 'acct-A/image/2026/09/header.png'
    publicRow = { object_key: key }
    const publicUrl = `https://crmronaldomeira.com/api/media/public/${key}`

    const resolved = await resolveMediaUrlForSend(publicUrl)

    expect(resolved).toBe(`https://fake-r2-endpoint.example/signed/${key}`)
    // Never the redirect route itself — Meta (and ensureImageHeaderHandle's
    // redirect:'manual' fetch) gets something directly GET-able.
    expect(resolved).not.toContain('/api/media/public/')
  })

  it('scenario 8 (failure mode): throws if the public key was tampered with or no longer exists', async () => {
    publicRow = null
    const publicUrl = 'https://crmronaldomeira.com/api/media/public/acct-A/image/2026/09/gone.png'
    await expect(resolveMediaUrlForSend(publicUrl)).rejects.toThrow()
  })

  it('scenario 9: resolves a bare private R2 key to a short-TTL signed URL', async () => {
    const key = 'acct-A/document/2026/09/contrato.pdf'
    const resolved = await resolveMediaUrlForSend(key, { accountId: 'acct-A' })
    expect(resolved).toBe(`https://fake-r2-endpoint.example/signed/${key}`)
  })

  // --- DEM-018 Ciclo 1 (HIGH): private R2 branch is fail-closed ---
  // The signing branch must never mint a URL for a key whose first
  // segment is not the caller's account — the inputs reaching it
  // (broadcast header overrides, envios imagem_url) are
  // client-controlled.

  it('DEM-018 Ciclo 1: refuses to sign a private R2 key when accountId is missing', async () => {
    const key = 'acct-A/document/2026/09/contrato.pdf'
    await expect(resolveMediaUrlForSend(key)).rejects.toThrow(/accountId is required/)
    await expect(resolveMediaUrlForSend(key, {})).rejects.toThrow(/accountId is required/)
  })

  it('DEM-018 Ciclo 1: refuses to sign a private R2 key belonging to another tenant (IDOR)', async () => {
    const key = 'acct-B/document/2026/09/contrato.pdf'
    await expect(resolveMediaUrlForSend(key, { accountId: 'acct-A' })).rejects.toThrow(
      /different account/,
    )
  })

  it('DEM-018 Ciclo 1: still signs a legacy account-<uuid> shaped private key for its owner', async () => {
    const key = 'account-acct-A/document/2026/09/contrato.pdf'
    await expect(resolveMediaUrlForSend(key, { accountId: 'acct-A' })).resolves.toBe(
      `https://fake-r2-endpoint.example/signed/${key}`,
    )
  })

  it('DEM-018 Ciclo 1: rejects traversal/backslash/control characters in a private R2 key', async () => {
    await expect(
      resolveMediaUrlForSend('acct-A/../acct-B/secret.pdf', { accountId: 'acct-A' }),
    ).rejects.toThrow(/Malformed private R2 media key/)
    await expect(
      resolveMediaUrlForSend('acct-A\\document\\secret.pdf', { accountId: 'acct-A' }),
    ).rejects.toThrow(/Malformed private R2 media key/)
    await expect(
      resolveMediaUrlForSend('acct-A/document/secret\u0007.pdf', { accountId: 'acct-A' }),
    ).rejects.toThrow(/Malformed private R2 media key/)
  })

  // --- DEM-018: legacy chat-media signing (fail-closed) ---

  const ACCT = '11111111-2222-3333-4444-555555555555'
  const legacySelfHosted = `https://supabase.ronaldomeira.com.br/storage/v1/object/public/chat-media/account-${ACCT}/2026/01/voice.ogg`
  const legacyHosted = `https://advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-${ACCT}/2026/01/photo.jpg`

  it('DEM-018: signs a legacy chat-media URL for the owning account (self-hosted origin)', async () => {
    legacySign.mockResolvedValue({
      data: { signedUrl: 'https://signed.example/legacy/voice.ogg?ttl=600' },
      error: null,
    })

    await expect(resolveMediaUrlForSend(legacySelfHosted, { accountId: ACCT })).resolves.toBe(
      'https://signed.example/legacy/voice.ogg?ttl=600',
    )
    expect(legacySign).toHaveBeenCalledWith(`account-${ACCT}/2026/01/voice.ogg`, 600)
  })

  it('DEM-018: signs a legacy chat-media URL from the legacy hosted origin for the owning account', async () => {
    await expect(resolveMediaUrlForSend(legacyHosted, { accountId: ACCT })).resolves.toContain(
      'https://signed.example/legacy/',
    )
    expect(legacySign).toHaveBeenCalledWith(`account-${ACCT}/2026/01/photo.jpg`, 600)
  })

  it('DEM-018: fails closed when accountId is missing for a legacy URL', async () => {
    await expect(resolveMediaUrlForSend(legacySelfHosted)).rejects.toThrow(/accountId is required/)
    await expect(resolveMediaUrlForSend(legacyHosted, {})).rejects.toThrow(/accountId is required/)
    expect(legacySign).not.toHaveBeenCalled()
  })

  it('DEM-018: refuses to sign a legacy URL belonging to another account', async () => {
    await expect(
      resolveMediaUrlForSend(legacySelfHosted, { accountId: '99999999-8888-7777-6666-555555555555' }),
    ).rejects.toThrow(/different account/)
    expect(legacySign).not.toHaveBeenCalled()
  })

  it('DEM-018: a malformed legacy URL on an allowlisted origin throws instead of passing through', async () => {
    const malformed = `https://advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-${ACCT}/%2e%2e/secret.jpg`
    await expect(resolveMediaUrlForSend(malformed, { accountId: ACCT })).rejects.toThrow(
      /Malformed legacy chat-media/,
    )
    expect(legacySign).not.toHaveBeenCalled()
  })

  it('passes the Meta inbound proxy path through unchanged (defensive — never actually reached in practice)', async () => {
    const proxyPath = '/api/whatsapp/media/12345'
    await expect(resolveMediaUrlForSend(proxyPath)).resolves.toBe(proxyPath)
  })
})
