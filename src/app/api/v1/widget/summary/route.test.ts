import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireApiKey: vi.fn(),
  fetchWidgetSummary: vi.fn(),
  checkRateLimit: vi.fn(),
}));

vi.mock('@/lib/auth/api-context', () => ({
  requireApiKey: mocks.requireApiKey,
}));

vi.mock('@/lib/widget/summary', () => ({
  fetchWidgetSummary: mocks.fetchWidgetSummary,
}));

vi.mock('@/lib/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rate-limit')>();
  return {
    ...actual,
    checkRateLimit: mocks.checkRateLimit,
  };
});

import { ApiError, forbidden, unauthorized } from '@/lib/api/v1/respond';
import { RATE_LIMITS } from '@/lib/rate-limit';
import { GET } from './route';

const ACCOUNT_ID = 'f8d2ae51-e393-4a74-a432-ddab0610837e';

const VALID_SUMMARY = {
  leads_today: 9,
  pending_human: 3,
  weekly_leads: [9, null, null, null, null, null, null],
  current_weekday: 0,
  current_weekday_label: 'sunday',
  reference_date: '2026-12-20',
  week_start_date: '2026-12-20',
  week_end_date: '2026-12-26',
  timezone: 'America/Fortaleza',
  fetched_at: '2026-12-21T00:32:00.000Z',
};

function request(auth = 'Bearer wacrm_live_example'): Request {
  return new Request('https://crmronaldomeira.com/api/v1/widget/summary', {
    headers: auth ? { authorization: auth } : {},
  });
}

function ctx() {
  return {
    authType: 'api_key',
    supabase: { __db: true },
    accountId: ACCOUNT_ID,
    keyId: 'key-widget-1',
    scopes: ['widget:read'],
    createdBy: null,
  };
}

beforeEach(() => {
  mocks.requireApiKey.mockReset();
  mocks.fetchWidgetSummary.mockReset();
  mocks.checkRateLimit.mockReset();
  mocks.checkRateLimit.mockReturnValue({
    success: true,
    remaining: 29,
    reset: Date.now() + 60_000,
    limit: 30,
  });
});

describe('GET /api/v1/widget/summary', () => {
  it('15. credencial ausente, inválida ou revogada retorna 401 sem revelar detalhes', async () => {
    mocks.requireApiKey.mockRejectedValue(unauthorized());
    const res = await GET(request(''));
    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
    expect(await res.json()).toEqual({
      error: { code: 'unauthorized', message: 'Missing or invalid API key' },
    });
    expect(mocks.fetchWidgetSummary).not.toHaveBeenCalled();
  });

  it('credencial válida sem o escopo widget:read recebe 403', async () => {
    mocks.requireApiKey.mockRejectedValue(
      forbidden("This API key is missing the 'widget:read' scope")
    );
    const res = await GET(request());
    expect(res.status).toBe(403);
    expect(mocks.fetchWidgetSummary).not.toHaveBeenCalled();
  });

  it('retorna 200 com payload agregado exato, headers no-store e escopo widget:read', async () => {
    mocks.requireApiKey.mockResolvedValue(ctx());
    mocks.fetchWidgetSummary.mockResolvedValue(VALID_SUMMARY);

    const res = await GET(request());
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store, max-age=0');
    expect(res.headers.get('Pragma')).toBe('no-cache');
    expect(res.headers.get('Vary')).toBe('Authorization');
    expect(await res.json()).toEqual(VALID_SUMMARY);
    expect(mocks.requireApiKey).toHaveBeenCalledWith(
      expect.any(Request),
      'widget:read'
    );
    expect(mocks.fetchWidgetSummary).toHaveBeenCalledWith(
      expect.objectContaining({ __db: true }),
      ACCOUNT_ID
    );
  });

  it('aplica rate limit adicional de 30 req/min por credencial e retorna 429', async () => {
    expect(RATE_LIMITS.widgetSummary).toEqual({ limit: 30, windowMs: 60_000 });
    mocks.requireApiKey.mockResolvedValue(ctx());
    mocks.checkRateLimit.mockReturnValue({
      success: false,
      remaining: 0,
      reset: Date.now() + 30_000,
      limit: 30,
    });

    const res = await GET(request());
    expect(res.status).toBe(429);
    expect(res.headers.get('Cache-Control')).toBe('no-store, max-age=0');
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    expect(await res.json()).toMatchObject({
      error: 'Rate limit exceeded',
      retry_after_seconds: expect.any(Number),
    });
    expect(mocks.fetchWidgetSummary).not.toHaveBeenCalled();
  });

  it('falha de leitura retorna 500 genérico, sem PII nem credencial', async () => {
    mocks.requireApiKey.mockResolvedValue(ctx());
    mocks.fetchWidgetSummary.mockRejectedValue(new Error('database detail'));

    const res = await GET(request());
    expect(res.status).toBe(500);
    expect(res.headers.get('Cache-Control')).toBe('no-store, max-age=0');
    const body = await res.json();
    expect(body).toEqual({
      error: { code: 'internal', message: 'Failed to load widget summary' },
    });
    expect(JSON.stringify(body)).not.toContain('wacrm_live');
    expect(JSON.stringify(body)).not.toContain('database detail');
  });

  it('erros de ApiError preservam status e envelope padrão', async () => {
    mocks.requireApiKey.mockRejectedValue(
      new ApiError('rate_limited', 'Rate limit exceeded for this API key', 429)
    );
    const res = await GET(request());
    expect(res.status).toBe(429);
    expect(res.headers.get('Cache-Control')).toContain('no-store');
  });
});
