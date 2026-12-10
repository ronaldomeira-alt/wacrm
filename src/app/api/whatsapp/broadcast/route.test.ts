import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  sendTemplateMessage: vi.fn(),
  resolveMediaUrlForSend: vi.fn(),
  templateRow: null as Record<string, unknown> | null,
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: mocks.requireRole,
  toErrorResponse: (err: unknown) =>
    Response.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 },
    ),
}));

vi.mock('@/lib/whatsapp/meta-api', () => ({
  sendTemplateMessage: mocks.sendTemplateMessage,
}));

vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'test-access-token',
}));

vi.mock('@/lib/storage/resolve-media-for-send', () => ({
  resolveMediaUrlForSend: mocks.resolveMediaUrlForSend,
}));

vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => ({ success: true }),
  rateLimitResponse: () => Response.json({ error: 'rate limited' }, { status: 429 }),
  RATE_LIMITS: { broadcast: { limit: 10, windowMs: 60_000 } },
}));

import { POST } from './route';

const ACCOUNT_ID = 'acct-1';
const LEGACY_URL =
  'https://advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-acct-1/2026/01/header.jpg';
const SIGNED_URL = 'https://supabase.example/storage/v1/object/sign/chat-media/account-acct-1/2026/01/header.jpg?token=x';

function mediaTemplateRow(headerMediaUrl: string) {
  return {
    id: 'tpl-1',
    user_id: 'user-1',
    name: 'promo',
    language: 'pt_BR',
    body_text: 'Olá {{1}}',
    header_type: 'image',
    header_media_url: headerMediaUrl,
  };
}

function mockSupabase() {
  return {
    from: (table: string) => {
      if (table === 'whatsapp_config') {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: { access_token: 'encrypted', phone_number_id: 'phone-1' },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'message_templates') {
        const builder: Record<string, unknown> = {
          select: () => builder,
          eq: () => builder,
          maybeSingle: async () => ({ data: mocks.templateRow, error: null }),
        };
        return builder;
      }
      throw new Error(`unexpected table ${table}`);
    },
  };
}

function broadcastRequest(recipients: unknown[]) {
  return new Request('http://localhost/api/whatsapp/broadcast', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipients,
      template_name: 'promo',
      template_language: 'pt_BR',
    }),
  });
}

describe('POST /api/whatsapp/broadcast — DEM-018 v2.1 header resolution', () => {
  beforeEach(() => {
    mocks.templateRow = mediaTemplateRow('https://example.com/template.jpg');
    mocks.requireRole.mockResolvedValue({
      supabase: mockSupabase(),
      accountId: ACCOUNT_ID,
      userId: 'user-1',
    });
    mocks.sendTemplateMessage.mockResolvedValue({ messageId: 'wamid.1' });
    // Default stand-in for the real resolver (its tenant/legacy rules
    // are unit-tested in resolve-media-for-send.test.ts): legacy URLs
    // sign, everything else passes through.
    mocks.resolveMediaUrlForSend.mockImplementation(async (url: string) =>
      url.includes('/storage/v1/object/public/chat-media/') ? SIGNED_URL : url,
    );
  });

  it('resolves a legacy broadcasts.header_media_url override for the owning account before Meta fetches it', async () => {
    const res = await POST(
      broadcastRequest([
        {
          phone: '+5511999998888',
          params: ['Ana'],
          messageParams: { headerMediaUrl: LEGACY_URL },
        },
      ]),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.sent).toBe(1);
    expect(mocks.resolveMediaUrlForSend).toHaveBeenCalledWith(LEGACY_URL, {
      accountId: ACCOUNT_ID,
    });
    expect(mocks.sendTemplateMessage).toHaveBeenCalledTimes(1);
    const sentArgs = mocks.sendTemplateMessage.mock.calls[0][0];
    expect(sentArgs.messageParams.headerMediaUrl).toBe(SIGNED_URL);
  });

  it('fails closed per recipient (never sends the raw legacy URL) when resolution rejects the tenant', async () => {
    mocks.resolveMediaUrlForSend.mockRejectedValue(
      new Error('Legacy chat-media URL belongs to a different account; refusing to sign it for send (DEM-018).'),
    );

    const res = await POST(
      broadcastRequest([
        {
          phone: '+5511999998888',
          params: ['Ana'],
          messageParams: { headerMediaUrl: LEGACY_URL },
        },
      ]),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.sent).toBe(0);
    expect(data.failed).toBe(1);
    expect(data.results[0].error).toContain('different account');
    expect(mocks.sendTemplateMessage).not.toHaveBeenCalled();
  });

  it('resolves the template header fallback when the recipient carries no override', async () => {
    mocks.templateRow = mediaTemplateRow(LEGACY_URL);

    const res = await POST(
      broadcastRequest([{ phone: '+5511999998888', params: ['Ana'] }]),
    );
    const data = await res.json();

    expect(data.sent).toBe(1);
    const sentArgs = mocks.sendTemplateMessage.mock.calls[0][0];
    expect(sentArgs.template.header_media_url).toBe(SIGNED_URL);
  });

  it('passes an ordinary external header URL through unchanged', async () => {
    const res = await POST(
      broadcastRequest([
        {
          phone: '+5511999998888',
          params: ['Ana'],
          messageParams: { headerMediaUrl: 'https://example.com/custom.jpg' },
        },
      ]),
    );
    const data = await res.json();

    expect(data.sent).toBe(1);
    const sentArgs = mocks.sendTemplateMessage.mock.calls[0][0];
    expect(sentArgs.messageParams.headerMediaUrl).toBe('https://example.com/custom.jpg');
  });

  it('caches resolution per distinct raw link across recipients', async () => {
    mocks.templateRow = mediaTemplateRow(LEGACY_URL);

    const res = await POST(
      broadcastRequest([
        {
          phone: '+5511999998888',
          params: ['Ana'],
          messageParams: { headerMediaUrl: LEGACY_URL },
        },
        {
          phone: '+5511888887777',
          params: ['Bia'],
          messageParams: { headerMediaUrl: LEGACY_URL },
        },
      ]),
    );
    const data = await res.json();

    expect(data.sent).toBe(2);
    expect(mocks.resolveMediaUrlForSend).toHaveBeenCalledTimes(1);
  });
});
