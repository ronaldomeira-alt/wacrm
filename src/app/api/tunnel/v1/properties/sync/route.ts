import {bounds} from '@/lib/match/commercial-range';
import { NextResponse } from 'next/server';
import { authenticateTunnelRequest, ensurePropertyUuid } from '@/lib/tunnel/auth';
import { recalculateMatchesForProperty } from '@/lib/match/service';
import { isMatchRelevantProjectionChange } from '@/lib/match/change-detection';
import { reconcileInventoryWithProjections, validateReconcilePropertyId } from '@/lib/match/inventory-reconciler';

function parseNum(val: unknown, fallback: number | null = null): number | null {
  if (typeof val === 'number' && !Number.isNaN(val)) return val;
  if (typeof val === 'string' && val.trim() !== '') {
    const cleaned = val.replace(/[R$\s.]/g, '').replace(',', '.');
    const n = Number(cleaned);
    if (!Number.isNaN(n)) return n;
  }
  return fallback;
}

function normalizeDateString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{4}-\d{2}$/.test(trimmed)) return `${trimmed}-01`;
  if (/^\d{2}\/\d{4}$/.test(trimmed)) {
    const [mm, yyyy] = trimmed.split('/');
    return `${yyyy}-${mm}-01`;
  }
  return null;
}

export async function POST(request: Request) {
  const ctx = await authenticateTunnelRequest(request);
  if (!ctx) {
    return NextResponse.json({ error: 'Não autorizado no túnel' }, { status: 401 });
  }

  const body = (await request.json().catch(() => null)) as {
    trigger_reconcile?: boolean;
    property_id?: unknown;
    code?: string;
    title?: string;
    operation?: 'venda' | 'locacao';
    property_type?: string;
    neighborhood?: string;
    city?: string;
    price_min?: number | string;
    price_max?: number | string | null;
    area_min?: number | string;
    area_max?: number | string;
    bedrooms_min?: number | string;
    bedrooms_max?: number | string;
    delivery_status?: 'pronto' | 'planta' | 'em_construcao';
    delivery_deadline?: string;
    features?: string[];
    cover_url?: string;
    public_url?: string;
    status?: 'ativo' | 'inativo' | 'arquivado';
  } | null;

  // Modo rápido disparado por rotinas server-side (MCP, importadores, crons) do Meus Imóveis:
  // reconcilia automaticamente qualquer delta gravado em `inventory_properties` sem precisar abrir a UI.
  if (body?.trigger_reconcile === true) {
    // R1: quando o chamador informa o imóvel, a reconciliação é cirúrgica e estrita.
    // `property_id` inválido responde 400, nunca cai em full-scan silencioso.
    if (body.property_id !== undefined && body.property_id !== null) {
      const rawPropertyId = validateReconcilePropertyId(body.property_id);
      if (!rawPropertyId) {
        return NextResponse.json(
          { error: 'property_id inválido para reconciliação cirúrgica' },
          { status: 400 }
        );
      }

      const reconcileStats = await reconcileInventoryWithProjections(ctx.db, ctx.accountId, {
        rawPropertyId,
      });

      // R3: falha parcial no modo cirúrgico precisa ser 503 para o chamador tentar de novo;
      // o payload expõe apenas estatísticas seguras (nada de property_data ou erro bruto).
      if (reconcileStats.partial) {
        return NextResponse.json(
          {
            success: false,
            action: 'reconcile_partial',
            mode: 'property',
            reconcileStats,
          },
          { status: 503 }
        );
      }

      return NextResponse.json({
        success: true,
        action: 'reconciled',
        mode: 'property',
        reconcileStats,
      });
    }

    // R3: sem property_id, mantém o full-sweep de compatibilidade respeitando o cooldown.
    // R7: com cursor confiável usa delta incremental; sem cursor executa revisão integral.
    const reconcileStats = await reconcileInventoryWithProjections(ctx.db, ctx.accountId, {
      force: false,
      maxPropertiesToRecalculate: 25,
      incremental: true,
    });
    return NextResponse.json({
      success: true,
      action: 'reconciled',
      mode: 'full',
      reconcileStats,
    });
  }

  if (
    typeof body?.property_id !== 'string' ||
    !body.property_id ||
    !body?.title ||
    !body?.neighborhood
  ) {
    return NextResponse.json(
      { error: 'property_id, title e neighborhood são obrigatórios' },
      { status: 400 }
    );
  }

  const { db, accountId } = ctx;
  const canonicalPropertyId = ensurePropertyUuid(body.property_id);
  const check = await db.rpc('livvy_offer_blocked', {
    p_account: accountId, p_id: canonicalPropertyId, p_name: null,
  });
  if (check.error || typeof check.data !== 'boolean') {
    return NextResponse.json({ error: 'Estoque não confirmado' }, { status: 503 });
  }
  if (check.data) return NextResponse.json({ ignored: true, status: 'inativo' });
  const {priceMin, priceMax} = bounds(body.price_min, body.price_max);

  const upsertData = {
    account_id: accountId,
    property_id: canonicalPropertyId,
    code: body.code || null,
    title: body.title.trim(),
    operation: (body.operation || 'venda').toLowerCase(),
    property_type: (body.property_type || 'apartamento').toLowerCase().trim(),
    neighborhood: body.neighborhood.trim(),
    city: (body.city || 'João Pessoa').trim(),
    price_min: priceMin,
    price_max: priceMax,
    area_min: parseNum(body.area_min, null),
    area_max: parseNum(body.area_max, null),
    bedrooms_min: parseNum(body.bedrooms_min, null),
    bedrooms_max: parseNum(body.bedrooms_max, null),
    delivery_status: body.delivery_status || 'pronto',
    delivery_deadline: normalizeDateString(body.delivery_deadline),
    features: Array.isArray(body.features) ? body.features : [],
    cover_url: body.cover_url || null,
    public_url: body.public_url || null,
    status: body.status === 'arquivado' ? 'arquivado' : priceMin > 0 ? body.status || 'ativo' : 'inativo',
    updated_at: new Date().toISOString(),
  };

  // 1. Inspeciona a projeção existente para saber se houve alteração em critérios de Match
  const { data: existingProjection } = await db
    .from('property_match_projections')
    .select(
      'status, operation, property_type, neighborhood, city, price_min, price_max, area_min, area_max, bedrooms_min, bedrooms_max, delivery_status, delivery_deadline, features'
    )
    .eq('account_id', accountId)
    .eq('property_id', canonicalPropertyId)
    .maybeSingle();

  const isNewProperty = !existingProjection;
  const isRelevantChange =
    isNewProperty ||
    isMatchRelevantProjectionChange(
      existingProjection as Record<string, unknown>,
      upsertData as Record<string, unknown>
    );

  const { error } = await db
    .from('property_match_projections')
    .upsert(upsertData, { onConflict: 'account_id,property_id' });

  if (error) {
    console.error('[POST /api/tunnel/v1/properties/sync] Erro ao sincronizar imóvel:', error);
    return NextResponse.json({ error: 'Erro ao persistir projeção' }, { status: 500 });
  }

  // Recalcula os Matches para os leads ativos e elegíveis apenas se:
  // 1. O imóvel for novo na projeção; OU
  // 2. Houver alteração real em campos utilizados pelo algoritmo de Match (preço, bairro, quartos, status, etc.).
  // Alterações em fotos (cover_url), links (public_url), título ou código NÃO disparam recálculo.
  let matchesRecalculated = 0;
  let strongMatchesCount = 0;
  let reopenedCount = 0;

  if (isRelevantChange) {
    try {
      const recalc = await recalculateMatchesForProperty(db, accountId, canonicalPropertyId);
      matchesRecalculated = recalc.totalLeadsEvaluated;
      strongMatchesCount = recalc.strongMatchesCount;
      reopenedCount = recalc.reopenedCount || 0;
    } catch (err) {
      console.error('[POST /api/tunnel/v1/properties/sync] Erro ao recalcular matches:', err);
    }
  }

  return NextResponse.json({
    success: true,
    action: 'upserted',
    property_id: canonicalPropertyId,
    recalculated: isRelevantChange,
    matches_recalculated: matchesRecalculated,
    strong_matches_count: strongMatchesCount,
    reopened_count: reopenedCount,
  });
}
