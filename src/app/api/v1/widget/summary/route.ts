// ============================================================
// GET /api/v1/widget/summary
//
// Alimenta o widget Scriptable do WACRM com indicadores agregados e
// sem PII. Autenticação pela credencial individual de API do WACRM,
// com escopo exclusivo `widget:read` e revogação imediata; o token
// apresentado nunca é registrado em log. Rate limit adicional de
// 30 requisições/minuto por credencial complementa o limite padrão.
// ============================================================

import { NextResponse } from 'next/server';

import { requireApiKey } from '@/lib/auth/api-context';
import { fail, toApiErrorResponse } from '@/lib/api/v1/respond';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { fetchWidgetSummary } from '@/lib/widget/summary';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
  Vary: 'Authorization',
};

export async function GET(request: Request) {
  try {
    const ctx = await requireApiKey(request, 'widget:read');

    const limit = checkRateLimit(
      `widget-summary:${ctx.keyId}`,
      RATE_LIMITS.widgetSummary
    );
    if (!limit.success) {
      const response = rateLimitResponse(limit);
      response.headers.set('Cache-Control', 'no-store, max-age=0');
      return response;
    }

    let summary;
    try {
      summary = await fetchWidgetSummary(ctx.supabase, ctx.accountId);
    } catch {
      console.error('[api/v1/widget/summary] aggregate query failed');
      return fail(
        'internal',
        'Failed to load widget summary',
        500,
        NO_STORE_HEADERS
      );
    }

    return NextResponse.json(summary, {
      status: 200,
      headers: NO_STORE_HEADERS,
    });
  } catch (err) {
    const response = toApiErrorResponse(err);
    response.headers.set('Cache-Control', 'no-store, max-age=0');
    response.headers.set('Vary', 'Authorization');
    return response;
  }
}
