import { beforeEach, describe, expect, it, vi } from 'vitest';

process.env.ENVIOS_CRON_SECRET = 'test-cron-secret';

const mocks = vi.hoisted(() => ({
  sendImageWithCaption: vi.fn(),
  sendText: vi.fn(),
  resolveMediaUrlForSend: vi.fn(),
  updates: [] as Array<{ table: string; data: Record<string, unknown> }>,
  // Programmed terminal results, consumed in order per
  // `${table}:${op}:${terminal}` key — the cron route chains
  // supabase-js builders differently per step, so a queue per shape
  // is sturdier than one fake chain trying to guess every call.
  results: new Map<string, unknown[]>(),
}));

vi.mock('@/lib/baileys/admin-client', () => ({
  supabaseAdmin: () => ({
    from: (table: string) => makeBuilder(table),
  }),
}));

vi.mock('@/lib/baileys/connection', () => ({
  getOrCreateConnection: vi.fn(async () => ({})),
  isConnected: vi.fn(() => true),
  getConnectionStatus: vi.fn(() => 'open'),
  waitForOpen: vi.fn(async () => {}),
}));

vi.mock('@/lib/baileys/send', () => ({
  BaileysSendError: class BaileysSendError extends Error {},
  sendText: mocks.sendText,
  sendImageWithCaption: mocks.sendImageWithCaption,
}));

vi.mock('@/lib/push/send', () => ({
  sendPushToAccount: vi.fn(async () => {}),
}));

vi.mock('@/lib/storage/resolve-media-for-send', () => ({
  resolveMediaUrlForSend: mocks.resolveMediaUrlForSend,
}));

import { GET } from './route';

const ACCOUNT_ID = 'acct-1';
const LEGACY_URL =
  'https://advgpexabtbvkvpqxqjl.supabase.co/storage/v1/object/public/chat-media/account-acct-1/2026/01/campaign.jpg';
const SIGNED_URL = 'https://supabase.example/storage/v1/object/sign/chat-media/account-acct-1/2026/01/campaign.jpg?token=x';

function queue(key: string, value: unknown) {
  const arr = mocks.results.get(key) ?? [];
  arr.push(value);
  mocks.results.set(key, arr);
}

function take(key: string): unknown {
  const arr = mocks.results.get(key) ?? [];
  if (arr.length === 0) throw new Error(`no programmed result for ${key}`);
  return arr.shift();
}

function makeBuilder(table: string) {
  const builder: Record<string, unknown> = { op: null as string | null };
  const chain = () => builder;
  for (const m of ['eq', 'not', 'lte', 'is', 'order', 'limit', 'in']) {
    builder[m] = chain;
  }
  builder.select = () => {
    if (!builder.op) builder.op = 'select';
    return builder;
  };
  builder.update = (data: Record<string, unknown>) => {
    builder.op = 'update';
    mocks.updates.push({ table, data });
    return builder;
  };
  builder.single = async () => take(`${table}:${builder.op}:single`);
  builder.maybeSingle = async () => take(`${table}:${builder.op}:maybeSingle`);
  builder.then = (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
    Promise.resolve(take(`${table}:${builder.op}:then`)).then(resolve, reject);
  return builder;
}

function programHappyPath(mensagemImagemUrl: string) {
  queue('envio_lotes:select:then', {
    data: [{ id: 'lote-1', envio_id: 'envio-1' }],
    error: null,
  });
  queue('envios:select:then', {
    data: [{ id: 'envio-1', account_id: ACCOUNT_ID, mensagem_imagem_url: mensagemImagemUrl }],
    error: null,
  });
  queue('envio_leads:select:then', {
    data: [{ id: 'lead-1', telefone: '5511999998888', mensagem: 'Promoção!' }],
    error: null,
  });
  // Optimistic claim: update(...).eq().eq().select('id').maybeSingle()
  queue('envio_leads:update:maybeSingle', { data: { id: 'lead-1' }, error: null });
  // Mark sent (or failed, on the error path — same thenable update).
  queue('envio_leads:update:then', { error: null });
  // No next lead in the lote.
  queue('envio_leads:select:maybeSingle', { data: null, error: null });
  // Close the lote out.
  queue('envio_lotes:update:then', { error: null });
  queue('envio_lotes:select:then', { data: [{ status: 'concluido' }], error: null });
  queue('envios:update:then', { error: null });
}

function cronRequest() {
  return new Request('http://localhost/api/envios/cron', {
    headers: { 'x-cron-secret': 'test-cron-secret' },
  });
}

describe('GET /api/envios/cron — DEM-018 v2.1 image resolution', () => {
  beforeEach(() => {
    mocks.updates.length = 0;
    mocks.results.clear();
    mocks.sendImageWithCaption.mockResolvedValue(undefined);
    mocks.sendText.mockResolvedValue(undefined);
    mocks.resolveMediaUrlForSend.mockImplementation(async (url: string) =>
      url.includes('/storage/v1/object/public/chat-media/') ? SIGNED_URL : url,
    );
  });

  it('signs a legacy chat-media imagem for the owning account before Baileys fetches it', async () => {
    programHappyPath(LEGACY_URL);

    const res = await GET(cronRequest());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.processed).toBe(1);
    expect(mocks.resolveMediaUrlForSend).toHaveBeenCalledWith(LEGACY_URL, {
      accountId: ACCOUNT_ID,
    });
    expect(mocks.sendImageWithCaption).toHaveBeenCalledWith(
      ACCOUNT_ID,
      '5511999998888',
      SIGNED_URL,
      'Promoção!',
    );
    expect(
      mocks.updates.some((u) => u.table === 'envio_leads' && u.data.status === 'enviado'),
    ).toBe(true);
  });

  it('fails the lead closed (falhou, never sends raw) when resolution rejects the tenant', async () => {
    programHappyPath(LEGACY_URL);
    mocks.resolveMediaUrlForSend.mockRejectedValue(
      new Error('Legacy chat-media URL belongs to a different account; refusing to sign it for send (DEM-018).'),
    );

    const res = await GET(cronRequest());
    await res.json();

    expect(mocks.sendImageWithCaption).not.toHaveBeenCalled();
    const failed = mocks.updates.find(
      (u) => u.table === 'envio_leads' && u.data.status === 'falhou',
    );
    expect(failed).toBeDefined();
    expect(String(failed?.data.erro)).toContain('different account');
  });

  it('passes an ordinary external image URL through unchanged', async () => {
    programHappyPath('https://example.com/campaign.jpg');

    const res = await GET(cronRequest());
    await res.json();

    expect(mocks.sendImageWithCaption).toHaveBeenCalledWith(
      ACCOUNT_ID,
      '5511999998888',
      'https://example.com/campaign.jpg',
      'Promoção!',
    );
  });
});
