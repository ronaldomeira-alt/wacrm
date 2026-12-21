import {inventoryBounds} from './commercial-range';
import type { SupabaseClient } from '@supabase/supabase-js';
import { ensurePropertyUuid } from '../tunnel/auth';
import { isMatchRelevantProjectionChange } from './change-detection';
import { recalculateMatchesForProperty } from './service';
import type { DeliveryStatus, PropertyOperation } from './types';

// Watermark em memória por accountId para evitar reconciliações redundantes em rajadas de requests
const lastReconcileByAccount = new Map<string, number>();
const RECONCILE_COOLDOWN_MS = 20_000; // 20 segundos

/** Catálogo compartilhado do Meus Imóveis (espelho de public.current_inventory_account_id()). */
export const SHARED_INVENTORY_ACCOUNT_ID = '52716edc-399e-4d4c-9788-0d6b04c0031f';

const DEFAULT_SHARED_CATALOG_ACCOUNTS: readonly string[] = [
  'f8d2ae51-e393-4a74-a432-ddab0610837e',
  SHARED_INVENTORY_ACCOUNT_ID,
  '7f434d39-87d8-4d16-8262-e3006908d1c5',
];

const ACCOUNT_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// R3: guarda o último valor bruto da env já avisado, para não repetir o warning em loop.
let lastInvalidSharedEnvValue: string | null = null;

/**
 * R3: lista de contas do catálogo compartilhado — união aditiva.
 *
 * As 3 contas padrão permanecem SEMPRE presentes, mesmo que a env esteja ausente, vazia
 * ou malformada. A env `INVENTORY_SHARED_ACCOUNT_IDS` só ADICIONA UUIDs válidos; entradas
 * inválidas são ignoradas com warning que expõe apenas a contagem (nunca o texto bruto).
 */
function sharedCatalogAccounts(): readonly string[] {
  const resolved = new Set<string>(
    DEFAULT_SHARED_CATALOG_ACCOUNTS.map((value) => value.toLowerCase())
  );
  const configured = String(process.env.INVENTORY_SHARED_ACCOUNT_IDS || '').trim();
  if (!configured) return [...resolved];

  let invalidEntriesCount = 0;
  for (const rawEntry of configured.split(',')) {
    const entry = rawEntry.trim().toLowerCase();
    if (!entry || !ACCOUNT_UUID_RE.test(entry)) {
      invalidEntriesCount += 1;
      continue;
    }
    resolved.add(entry);
  }

  if (invalidEntriesCount > 0 && lastInvalidSharedEnvValue !== configured) {
    lastInvalidSharedEnvValue = configured;
    console.warn(
      '[reconcileInventory] INVENTORY_SHARED_ACCOUNT_IDS contém entradas inválidas ignoradas',
      { invalidEntriesCount }
    );
  }

  return [...resolved];
}

/**
 * R1: resolve o account_id dono real do catálogo de inventário.
 * Contas vinculadas leem o catálogo compartilhado; qualquer outra lê estritamente o próprio espaço.
 */
export function resolveInventoryAccountId(accountId: string): string {
  const normalized = String(accountId || '').trim();
  if (!normalized) return normalized;
  const lowered = normalized.toLowerCase();
  return sharedCatalogAccounts().includes(lowered) ? SHARED_INVENTORY_ACCOUNT_ID : normalized;
}

// R6/R7: agrupamento curto por imóvel em memória, com teto de entradas (anti-DoS).
// Substitui a supressão cega por janela: solicitações que chegam enquanto uma
// reconciliação da mesma chave está em andamento marcam o grupo como "sujo" e aguardam
// a líder, que reprocessa (com teto) até alcançar a última versão gravada. Solicitações
// que chegam logo após a conclusão também executam de novo (custo de 1 leitura de 1 linha)
// em vez de serem suprimidas, garantindo que a última atualização nunca seja perdida.
const SURGICAL_DEDUP_WINDOW_MS = 1500;
const SURGICAL_DEDUP_MAX_ENTRIES = 2000;
const SURGICAL_MAX_GROUPED_RERUNS = 4;

interface SurgicalGroupState {
  /** Promise da líder; nula quando não há execução em andamento. */
  inFlight: Promise<ReconcileInventoryResult> | null;
  /** Nova solicitação chegou durante a execução da líder (marcador de nova alteração). */
  dirty: boolean;
  lastRunAt: number;
}

const surgicalGroups = new Map<string, SurgicalGroupState>();

function emptyDedupResult(): ReconcileInventoryResult {
  return {
    executed: false,
    deduplicated: true,
    upsertedProjections: 0,
    deactivatedOrphans: 0,
    recalculatedProperties: 0,
    archivedContactMatchesCleaned: 0,
    inventoryRowsRead: 0,
    projectionRowsRead: 0,
  };
}

function logSafeReconcileWarning(message: string, meta: Record<string, unknown>): void {
  console.warn(`[reconcileInventory] ${message}`, meta);
}

function pruneSurgicalDedup(now: number): void {
  for (const [key, group] of [...surgicalGroups.entries()]) {
    if (group.inFlight) continue;
    if (now - group.lastRunAt >= SURGICAL_DEDUP_WINDOW_MS) surgicalGroups.delete(key);
  }
  while (surgicalGroups.size > SURGICAL_DEDUP_MAX_ENTRIES) {
    const oldest = surgicalGroups.keys().next().value;
    if (oldest === undefined) break;
    const oldestGroup = surgicalGroups.get(oldest);
    if (oldestGroup?.inFlight) break;
    surgicalGroups.delete(oldest);
  }
}

// R7 (ciclo incremental): cursores por conta em memória (isolados por instância; o gate
// persistente do background-sync garante um único executor por conta). Na ausência de
// cursor confiável (cold start/reinício) ou de lacuna (falha parcial não avança o cursor),
// o ciclo executa a revisão integral. O cursor avança somente após sucesso completo.
const incrementalCursorByAccount = new Map<string, number>();
const INCREMENTAL_OVERLAP_MS = 60_000;
const INVENTORY_PAGE_SIZE = 500;

function inventoryUpdatedAtMs(row: InventoryPropertyRawRow): number {
  if (!row.updated_at) return 0;
  const at = new Date(String(row.updated_at)).getTime();
  return Number.isFinite(at) ? at : 0;
}

export interface InventoryPropertyRawRow {
  account_id?: string;
  property_id: string;
  property_data: Record<string, unknown>;
  updated_at?: string;
}

export interface ProjectionDbRow {
  account_id: string;
  property_id: string;
  code: string | null;
  title: string;
  operation: PropertyOperation;
  property_type: string;
  neighborhood: string;
  city: string;
  price_min: number;
  price_max: number;
  area_min: number | null;
  area_max: number | null;
  bedrooms_min: number | null;
  bedrooms_max: number | null;
  delivery_status: DeliveryStatus;
  delivery_deadline: string | null;
  features: string[];
  cover_url: string | null;
  public_url: string | null;
  status: 'ativo' | 'inativo' | 'arquivado';
  updated_at: string;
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

/**
 * Converte uma linha da tabela `inventory_properties` (Meus Imóveis) para o formato
 * canônico de `property_match_projections` (WACRM).
 */
export function inventoryRowToProjectionRow(
  invRow: InventoryPropertyRawRow,
  targetAccountId: string
): ProjectionDbRow {
  const raw = (invRow.property_data || {}) as Record<string, unknown>;
  if (raw.commercial_mode === 'informativo') throw new Error('Sem oferta comercial');
  const rawId = String(invRow.property_id || raw.id || '');
  const propertyId = ensurePropertyUuid(rawId);

  const propType = String(raw.type || 'apartamento').toLowerCase().trim();
  const neighborhood = String(raw.neighborhood || 'João Pessoa').trim() || 'João Pessoa';
  const city = String(raw.city || 'João Pessoa').trim() || 'João Pessoa';
  const title =
    String(raw.title || raw.condominium_name || `${raw.type || 'Imóvel'} no ${neighborhood}`).trim() ||
    'Imóvel';

  const operation: PropertyOperation =
    String(raw.purpose || '').trim().toLowerCase() === 'locação' ||
    String(raw.purpose || '').trim().toLowerCase() === 'locacao'
      ? 'locacao'
      : 'venda';

  const {priceMin, priceMax} = inventoryBounds(raw);

  const areaRange = (raw.area_range as { min?: number; max?: number } | null) || null;
  const areaMin =
    areaRange?.min != null
      ? Number(areaRange.min)
      : raw.area_m2 != null
      ? Number(raw.area_m2)
      : null;
  const areaMax =
    areaRange?.max != null
      ? Number(areaRange.max)
      : raw.area_m2 != null
      ? Number(raw.area_m2)
      : areaMin;

  let bedroomsMin: number | null = null;
  let bedroomsMax: number | null = null;
  const bedOptions = Array.isArray(raw.bedrooms_options)
    ? (raw.bedrooms_options as unknown[]).map(Number).filter((n) => !Number.isNaN(n))
    : [];
  if (bedOptions.length > 0) {
    bedroomsMin = Math.min(...bedOptions);
    bedroomsMax = Math.max(...bedOptions);
  } else if (raw.bedrooms != null && !Number.isNaN(Number(raw.bedrooms))) {
    bedroomsMin = Number(raw.bedrooms);
    bedroomsMax = Number(raw.bedrooms);
  }

  let deliveryStatus: DeliveryStatus = 'pronto';
  const bFeats = Array.isArray(raw.building_features) ? (raw.building_features as string[]) : [];
  const aFeats = Array.isArray(raw.apartment_features) ? (raw.apartment_features as string[]) : [];
  const notesText = [
    ...bFeats,
    ...aFeats,
    String(raw.notes || ''),
  ]
    .join(' ')
    .toLowerCase();

  const stage = String(raw.stage || '');
  if (raw.is_development || stage) {
    if (stage === 'Pré-lançamento' || stage === 'Lançamento') {
      deliveryStatus = 'planta';
    } else if (stage === 'Em construção') {
      deliveryStatus = 'em_construcao';
    } else if (stage === 'Pronto para morar') {
      deliveryStatus = 'pronto';
    } else {
      deliveryStatus = 'planta';
    }
  } else if (notesText.includes('na planta') || notesText.includes('lançamento')) {
    deliveryStatus = 'planta';
  } else if (notesText.includes('em construção') || notesText.includes('obra')) {
    deliveryStatus = 'em_construcao';
  }

  const activeUnitStatuses = new Set(['disponivel', 'disponível', 'available', 'ativo', 'active']);
  const units = Array.isArray(raw.units) ? (raw.units as Array<{ status?: string }>) : [];
  const hasUnitInventory = units.length > 0;
  const hasAvailableUnit =
    hasUnitInventory &&
    units.some((u) => activeUnitStatuses.has(String(u?.status || '').trim().toLowerCase()));

  const rawStatus = String(raw.status || '').trim().toLowerCase();
  const rawStatusEnum = String(raw.status_enum || '').trim().toLowerCase();
  const isVendido = rawStatus === 'vendido' || rawStatusEnum === 'vendido';
  const isArquivado = rawStatus === 'arquivado' || rawStatusEnum === 'arquivado';
  const unavailable = new Set(['inativo', 'inativa', 'vendida', 'reservado', 'reservada',
    'bloqueado', 'bloqueada', 'indisponivel', 'indisponível', 'alugado', 'alugada']);
  const isInativo = unavailable.has(rawStatus) || unavailable.has(rawStatusEnum) || raw.oferta_esgotada === true;
  const isExplicitlyDeactivated =
    raw.ativo === false || Boolean(raw.desativado_em) || Boolean(raw.motivo_desativacao);
  const developmentWithoutUnits = Boolean(raw.is_development && (!hasUnitInventory || !hasAvailableUnit));
  const unitInventoryExhausted = Boolean(!raw.is_development && hasUnitInventory && !hasAvailableUnit);

  // Regra de negócio: o catálogo do Match é exclusivo de VENDA.
  const isAtivo =
    priceMin > 0 &&
    operation === 'venda' &&
    !isVendido &&
    !isArquivado &&
    !isInativo &&
    !isExplicitlyDeactivated &&
    !developmentWithoutUnits &&
    !unitInventoryExhausted;

  const status: 'ativo' | 'inativo' | 'arquivado' = isAtivo
    ? 'ativo'
    : isArquivado
    ? 'arquivado'
    : 'inativo';

  const features = Array.from(new Set([...bFeats, ...aFeats].map(String)));

  const photos = Array.isArray(raw.photos)
    ? (raw.photos as Array<{ is_cover?: boolean; storage_path?: string; url?: string }>)
    : [];
  const coverPhoto = photos.find((p) => p?.is_cover) || photos[0];
  let coverUrl: string | null = null;
  if (coverPhoto?.url) {
    coverUrl = String(coverPhoto.url);
  } else if (coverPhoto?.storage_path) {
    const sp = String(coverPhoto.storage_path);
    coverUrl = sp.startsWith('http')
      ? sp
      : `${process.env.NEXT_PUBLIC_SUPABASE_URL || ''}/storage/v1/object/public/property-photos/${sp}`;
  }

  const publicUrl = raw.public_page_id ? `/imovel/${String(raw.public_page_id)}` : null;

  return {
    account_id: targetAccountId,
    property_id: propertyId,
    code: raw.unit ? `Unidade ${String(raw.unit)}` : (raw.code as string) || null,
    title,
    operation,
    property_type: propType,
    neighborhood,
    city,
    price_min: priceMin,
    price_max: priceMax,
    area_min: areaMin,
    area_max: areaMax,
    bedrooms_min: bedroomsMin,
    bedrooms_max: bedroomsMax,
    delivery_status: deliveryStatus,
    delivery_deadline: normalizeDateString(raw.delivery_deadline ?? raw.delivery_date),
    features,
    cover_url: coverUrl,
    public_url: publicUrl,
    status,
    updated_at: invRow.updated_at || (raw.updated_at as string) || new Date().toISOString(),
  };
}

export interface ReconcileInventoryResult {
  executed: boolean;
  /** true quando o ciclo não completou (erro de leitura ou exceção) e o gate deve repetir. */
  partial?: boolean;
  /** true quando outra chamada idêntica executou dentro da janela curta de dedup (R6). */
  deduplicated?: boolean;
  /** Motivo explícito quando uma desativação foi propositalmente ignorada (R4). */
  skippedReason?: string;
  upsertedProjections: number;
  deactivatedOrphans: number;
  recalculatedProperties: number;
  archivedContactMatchesCleaned: number;
  /** Linhas lidas de `inventory_properties` (prova de escopo cirúrgico). */
  inventoryRowsRead?: number;
  /** Linhas lidas de `property_match_projections` (prova de escopo cirúrgico). */
  projectionRowsRead?: number;
  /** true quando o ciclo do full-sweep usou delta incremental (R7) em vez da leitura integral. */
  incremental?: boolean;
}

export interface ProjectionAction {
  shouldUpsert: boolean;
  shouldRecalculate: boolean;
  /** Projeção pronta para upsert (com cover_url/public_url preservados), ou null. */
  projection: ProjectionDbRow | null;
}

/**
 * R5: decisão única de projeção usada pelo full-sweep e pelo modo cirúrgico.
 * Preserva exatamente isMatchRelevantProjectionChange, a regra cosmética e a
 * conservação de cover_url/public_url já existentes.
 */
export function evaluateProjectionAction(
  existing: Record<string, unknown> | null,
  candidate: ProjectionDbRow
): ProjectionAction {
  const isNew = !existing;
  const isRelevantChange =
    isNew ||
    isMatchRelevantProjectionChange(
      existing as Record<string, unknown>,
      candidate as unknown as Record<string, unknown>
    );
  const isCosmeticChange =
    !isNew &&
    !isRelevantChange &&
    (existing?.title !== candidate.title ||
      ((existing?.cover_url as string | null) || null) !== (candidate.cover_url || null) ||
      ((existing?.public_url as string | null) || null) !== (candidate.public_url || null));

  const shouldUpsert = isNew || isRelevantChange || isCosmeticChange;
  return {
    shouldUpsert,
    shouldRecalculate: isNew || isRelevantChange,
    projection: shouldUpsert
      ? {
          ...candidate,
          cover_url: candidate.cover_url || (existing?.cover_url as string) || null,
          public_url: candidate.public_url || (existing?.public_url as string) || null,
        }
      : null,
  };
}

/** Identificador aceito no modo cirúrgico: UUID, `dev-<hex>` e chaves externas legítimas. */
const RECONCILE_PROPERTY_ID_RE = /^[A-Za-z0-9._:-]+$/;

/** UUID canônico (mesmo formato de ensurePropertyUuid), usado pela guarda R4. */
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Valida estritamente `property_id` recebido do túnel (R1).
 * Devolve o identificador normalizado ou `null` quando inválido (o chamador responde 400).
 */
export function validateReconcilePropertyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 128) return null;
  if (!RECONCILE_PROPERTY_ID_RE.test(trimmed)) return null;
  return trimmed;
}

const PROJECTION_SELECT_COLUMNS =
  'property_id, account_id, code, title, operation, property_type, neighborhood, city, price_min, price_max, area_min, area_max, bedrooms_min, bedrooms_max, delivery_status, delivery_deadline, features, cover_url, public_url, status, updated_at';

/**
 * Reconciliação cirúrgica de um único imóvel (DEM-023 Etapa 3).
 *
 * Lê apenas a linha alvo (`property_id` cru) e a projeção/tombstone do `accountId`,
 * reproduzindo exatamente a decisão do full-sweep para aquele imóvel, sem varredura
 * global de órfãos e sem higienização global de contatos.
 */
async function reconcileSingleInventoryProperty(
  db: SupabaseClient,
  accountId: string,
  rawPropertyId: string,
  options?: { suppressNotifications?: boolean }
): Promise<ReconcileInventoryResult> {
  let upsertedProjections = 0;
  let deactivatedOrphans = 0;
  let recalculatedProperties = 0;

  try {
    const invTable = db.from('inventory_properties');
    if (typeof invTable?.select !== 'function') {
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        inventoryRowsRead: 0,
        projectionRowsRead: 0,
      };
    }

    // 1. R1/R2: apenas o imóvel alvo, já filtrado pelo dono real do catálogo
    //    (conta compartilhada para as contas vinculadas; o próprio accountId para as demais).
    const inventoryAccountId = resolveInventoryAccountId(accountId);
    const { data: invRows, error: invErr } = await invTable
      .select('property_id, account_id, property_data, updated_at')
      .eq('account_id', inventoryAccountId)
      .eq('property_id', rawPropertyId);

    if (invErr) {
      logSafeReconcileWarning('Falha ao ler o imóvel no inventário', {
        accountId,
        rawPropertyId,
        stage: 'read_inventory',
      });
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        inventoryRowsRead: 0,
        projectionRowsRead: 0,
      };
    }

    const inventoryRows = (invRows || []) as InventoryPropertyRawRow[];
    // R1: sem fallback cego para outra conta. A PK (account_id, property_id) garante no máximo 1 linha.
    const invRow =
      inventoryRows.find(
        (row) => String(row.account_id || '').toLowerCase() === inventoryAccountId.toLowerCase()
      ) || null;
    const candidate = invRow && invRow.property_data?.commercial_mode !== 'informativo' ? inventoryRowToProjectionRow(invRow, accountId) : null;
    const canonicalPropertyId = candidate?.property_id || ensurePropertyUuid(rawPropertyId);

    // 2. Projeção e tombstone estritamente deste accountId + property_id canônico.
    //    R2: a leitura de tombstones é fail-closed — qualquer falha impede escrita e força retry.
    const [projResult, tombstoneRead] = await Promise.all([
      db
        .from('property_match_projections')
        .select(PROJECTION_SELECT_COLUMNS)
        .eq('account_id', accountId)
        .eq('property_id', canonicalPropertyId)
        .maybeSingle(),
      (async (): Promise<{ ok: boolean; ids: string[] }> => {
        try {
          const delTable = db.from('deleted_match_properties');
          if (typeof delTable?.select !== 'function') return { ok: false, ids: [] };
          const { data: delRows, error: delErr } = await delTable
            .select('property_id')
            .eq('account_id', accountId)
            .eq('property_id', canonicalPropertyId);
          if (delErr) return { ok: false, ids: [] };
          return {
            ok: true,
            ids: (delRows || []).map((r: { property_id: string }) => String(r.property_id)),
          };
        } catch {
          return { ok: false, ids: [] };
        }
      })(),
    ]);
    const projRow = projResult.data;
    const projErr = projResult.error;

    if (projErr) {
      logSafeReconcileWarning('Falha ao ler a projeção do imóvel', {
        accountId,
        canonicalPropertyId,
        stage: 'read_projection',
      });
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        inventoryRowsRead: inventoryRows.length,
        projectionRowsRead: 0,
      };
    }

    if (!tombstoneRead.ok) {
      logSafeReconcileWarning('Falha ao ler deleted_match_properties; reconciliação abortada', {
        accountId,
        canonicalPropertyId,
        stage: 'read_tombstones',
      });
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        inventoryRowsRead: inventoryRows.length,
        projectionRowsRead: projRow ? 1 : 0,
      };
    }

    const tombstoneIds = tombstoneRead.ids;

    const existing = (projRow || null) as Record<string, unknown> | null;
    const hasTombstone = tombstoneIds.includes(canonicalPropertyId);
    const removed = !candidate || hasTombstone;

    // R4: UUID canônico sem linha no inventário e sem tombstone não desativa projeção ativa
    // (protege contra erro de contrato do integrador, que deve enviar a chave crua `dev-...`).
    if (
      !candidate &&
      !hasTombstone &&
      CANONICAL_UUID_RE.test(rawPropertyId) &&
      inventoryRows.length === 0 &&
      existing?.status === 'ativo'
    ) {
      console.warn(
        '[reconcileInventory] UUID canônico sem linha no inventário; projeção ativa preservada',
        { accountId, canonicalPropertyId }
      );
      return {
        executed: true,
        upsertedProjections,
        deactivatedOrphans: 0,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        skippedReason: 'canonical_uuid_without_inventory_row',
        inventoryRowsRead: 0,
        projectionRowsRead: 1,
      };
    }

    // 3. Removido/tombstone: desativa exclusivamente este imóvel, como o full-sweep faria.
    if (removed) {
      // R1: limpar os matches 'novo' ANTES da desativação garante retry idempotente
      // (se o update passou e o delete falhou, a próxima tentativa ainda limpa o órfão).
      if (existing) {
        const nowIso = new Date().toISOString();
        const matches = db.from('lead_property_matches');
        const cleanup = invRow?.property_data?.commercial_mode === 'informativo'
          ? matches.update({match_status:'pausado', paused_at:nowIso, updated_at:nowIso})
          : matches.delete();
        const { error: cleanErr } = await cleanup
          .eq('account_id', accountId)
          .eq('match_status', 'novo')
          .eq('property_id', canonicalPropertyId);

        if (cleanErr) {
          logSafeReconcileWarning('Falha ao limpar matches novo do imóvel removido', {
            accountId,
            canonicalPropertyId,
            stage: 'clean_orphan_matches',
          });
          return {
            executed: true,
            partial: true,
            upsertedProjections,
            deactivatedOrphans: 0,
            recalculatedProperties,
            archivedContactMatchesCleaned: 0,
            inventoryRowsRead: inventoryRows.length,
            projectionRowsRead: 1,
          };
        }

        if (existing?.status === 'ativo') {
          const { error: deactErr } = await db
            .from('property_match_projections')
            .update({ status: 'inativo', updated_at: nowIso })
            .eq('account_id', accountId)
            .eq('property_id', canonicalPropertyId);

          if (deactErr) {
            logSafeReconcileWarning('Falha ao desativar a projeção do imóvel removido', {
              accountId,
              canonicalPropertyId,
              stage: 'deactivate_projection',
            });
            return {
              executed: true,
              partial: true,
              upsertedProjections,
              deactivatedOrphans: 0,
              recalculatedProperties,
              archivedContactMatchesCleaned: 0,
              inventoryRowsRead: inventoryRows.length,
              projectionRowsRead: 1,
            };
          }

          deactivatedOrphans = 1;
        }
      }

      return {
        executed: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned: 0,
        inventoryRowsRead: inventoryRows.length,
        projectionRowsRead: existing ? 1 : 0,
      };
    }

    // 4. R5: mesma decisão do full-sweep, via helper compartilhado.
    const projectionCandidate = candidate as ProjectionDbRow;
    const action = evaluateProjectionAction(existing, projectionCandidate);

    if (action.projection) {
      const { error: upsertErr } = await db
        .from('property_match_projections')
        .upsert([action.projection], { onConflict: 'account_id,property_id' });

      if (upsertErr) {
        logSafeReconcileWarning('Falha ao gravar a projeção do imóvel', {
          accountId,
          canonicalPropertyId: action.projection.property_id,
          stage: 'upsert_projection',
        });
        return {
          executed: true,
          partial: true,
          upsertedProjections: 0,
          deactivatedOrphans,
          recalculatedProperties: 0,
          archivedContactMatchesCleaned: 0,
          inventoryRowsRead: inventoryRows.length,
          projectionRowsRead: existing ? 1 : 0,
        };
      }

      upsertedProjections = 1;
    }

    if (action.shouldRecalculate) {
      const invUpdatedMs = invRow?.updated_at ? new Date(invRow.updated_at).getTime() : 0;
      const isRecentUpdate =
        invUpdatedMs > 0 && Date.now() - invUpdatedMs <= 24 * 60 * 60 * 1000;
      const isBulkCatchup = Boolean(options?.suppressNotifications);
      await recalculateMatchesForProperty(db, accountId, projectionCandidate.property_id, {
        suppressNotifications: isBulkCatchup || !isRecentUpdate,
      });
      recalculatedProperties = 1;
    }

    return {
      executed: true,
      upsertedProjections,
      deactivatedOrphans,
      recalculatedProperties,
      archivedContactMatchesCleaned: 0,
      inventoryRowsRead: inventoryRows.length,
      projectionRowsRead: existing ? 1 : 0,
    };
  } catch (err) {
    logSafeReconcileWarning('Erro na reconciliação cirúrgica', {
      accountId,
      rawPropertyId,
      stage: 'reconcile_surgical',
      errorName: err instanceof Error ? err.name : 'unknown',
    });
    return {
      executed: true,
      partial: true,
      upsertedProjections,
      deactivatedOrphans,
      recalculatedProperties,
      archivedContactMatchesCleaned: 0,
    };
  }
}

/**
 * Reconcilia incrementalmente `inventory_properties` (Meus Imóveis) com `property_match_projections` (WACRM)
 * e higieniza matches `'novo'` de contatos que já foram arquivados ou pausados.
 *
 * Recupera automaticamente eventos perdidos durante indisponibilidade de rede, falhas no túnel
 * ou edições realizadas via MCP / Cron OLX / Importação no Meus Imóveis.
 */
export async function reconcileInventoryWithProjections(
  db: SupabaseClient,
  accountId: string,
  options?: {
    force?: boolean;
    maxPropertiesToRecalculate?: number;
    suppressNotifications?: boolean;
    /** Modo cirúrgico (DEM-023 Etapa 3): reconcilia só este imóvel, sem cooldown global. */
    rawPropertyId?: string;
    /**
     * Ciclo incremental (R7): lê apenas as alterações desde o cursor com sobreposição,
     * preservando a detecção de órfãos via catálogo completo de IDs e a revisão integral
     * periódica. Sem cursor confiável, executa a revisão integral.
     */
    incremental?: boolean;
  }
): Promise<ReconcileInventoryResult> {
  // R3: o modo cirúrgico executa imediatamente e NÃO grava o watermark global.
  if (options?.rawPropertyId) {
    const rawPropertyId = options.rawPropertyId;
    const dedupKey = `${accountId}:${rawPropertyId}`;
    const now = Date.now();
    pruneSurgicalDedup(now);

    // R6/R7: primeiras chamadas executam; concorrentes aguardam a líder (agrupamento com
    // marcador de nova alteração) em vez de supressão cega por janela.
    let group = surgicalGroups.get(dedupKey);
    if (!group) {
      group = { inFlight: null, dirty: false, lastRunAt: 0 };
      // Anti-DoS: não registra nova chave acima do teto (a execução continua normal).
      if (surgicalGroups.size < SURGICAL_DEDUP_MAX_ENTRIES) {
        surgicalGroups.set(dedupKey, group);
      }
    }
    group.lastRunAt = now;

    // R4 (QA O-03): dedup in-flight — chamadas concorrentes da mesma chave aguardam a líder;
    // nunca fazem leitura/escrita dupla. A chegada marca o grupo como sujo para a líder
    // reprocessar e alcançar a última versão gravada.
    if (group.inFlight) {
      group.dirty = true;
      const leaderResult = await group.inFlight;
      if (leaderResult.partial) {
        // Falha parcial sempre propaga 503 para quem esperou — nunca um falso 200 OK.
        return { ...leaderResult };
      }
      return emptyDedupResult();
    }

    const runLoop = (async (): Promise<ReconcileInventoryResult> => {
      let result: ReconcileInventoryResult | null = null;
      let reruns = 0;
      for (;;) {
        group.dirty = false;
        result = await reconcileSingleInventoryProperty(db, accountId, rawPropertyId, {
          suppressNotifications: options.suppressNotifications,
        });
        // Falha parcial não entra no dedup: o retry do chamador (após 503) precisa executar de novo.
        if (result.partial) break;

        if (!group.dirty) break;
        if (reruns < SURGICAL_MAX_GROUPED_RERUNS) {
          reruns += 1;
          // Reprocessa imediatamente para alcançar a última versão gravada durante a execução.
          continue;
        }
        logSafeReconcileWarning('Grupo de reconciliação cirúrgica saturado; última drenagem.', {
          accountId,
          rawPropertyId,
          reruns,
        });
        result = await reconcileSingleInventoryProperty(db, accountId, rawPropertyId, {
          suppressNotifications: options.suppressNotifications,
        });
        group.dirty = false;
        break;
      }
      return result;
    })();

    group.inFlight = runLoop;
    try {
      return await runLoop;
    } finally {
      // Remoção garantida mesmo em exceção; nunca remove uma promise de outra execução.
      if (group.inFlight === runLoop) {
        group.inFlight = null;
        group.lastRunAt = Date.now();
      }
    }
  }

  const now = Date.now();
  const lastRun = lastReconcileByAccount.get(accountId) || 0;
  if (!options?.force && now - lastRun < RECONCILE_COOLDOWN_MS) {
    return {
      executed: false,
      upsertedProjections: 0,
      deactivatedOrphans: 0,
      recalculatedProperties: 0,
      archivedContactMatchesCleaned: 0,
    };
  }
  lastReconcileByAccount.set(accountId, now);

  let upsertedProjections = 0;
  let deactivatedOrphans = 0;
  let recalculatedProperties = 0;
  let archivedContactMatchesCleaned = 0;
  let inventoryRowsRead = 0;
  let projectionRowsRead = 0;
  let maxUpdatedAtMs = 0;
  let incremental = false;

  try {
    // 1. Higieniza matches 'novo' pertencentes a leads que já estão arquivados ou pausados
    const contactsTable = db.from('contacts');
    if (typeof contactsTable?.select === 'function') {
      const { data: inactiveContacts } = await contactsTable
        .select('id, paused_at, archived_at')
        .eq('account_id', accountId);

      const archivedLeadIds = (inactiveContacts || [])
        .filter((c: { archived_at?: string | null }) => Boolean(c.archived_at))
        .map((c: { id: string }) => c.id);

      const pausedLeadIds = (inactiveContacts || [])
        .filter((c: { paused_at?: string | null; archived_at?: string | null }) => Boolean(c.paused_at) && !c.archived_at)
        .map((c: { id: string }) => c.id);

      const nowIso = new Date().toISOString();
      if (archivedLeadIds.length > 0) {
        for (let i = 0; i < archivedLeadIds.length; i += 100) {
          const slice = archivedLeadIds.slice(i, i + 100);
          const { data: cleaned } = await db
            .from('lead_property_matches')
            .update({ match_status: 'arquivado', archived_at: nowIso, updated_at: nowIso })
            .eq('account_id', accountId)
            .eq('match_status', 'novo')
            .eq('suppressed', false)
            .in('lead_id', slice)
            .select('id');
          archivedContactMatchesCleaned += cleaned?.length || 0;
        }
      }

      if (pausedLeadIds.length > 0) {
        for (let i = 0; i < pausedLeadIds.length; i += 100) {
          const slice = pausedLeadIds.slice(i, i + 100);
          await db
            .from('lead_property_matches')
            .update({ match_status: 'pausado', paused_at: nowIso, updated_at: nowIso })
            .eq('account_id', accountId)
            .eq('match_status', 'novo')
            .eq('suppressed', false)
            .in('lead_id', slice);
        }
      }
    }
  } catch (err) {
    logSafeReconcileWarning('Aviso na higienização de contatos inativos', {
      accountId,
      stage: 'clean_inactive_contacts',
      errorName: err instanceof Error ? err.name : 'unknown',
    });
  }

  try {
    // 2. Carrega inventário do Meus Imóveis e projeções atuais do WACRM
    const invTable = db.from('inventory_properties');
    if (typeof invTable?.select !== 'function') {
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned,
      };
    }

    const inventoryAccountId = resolveInventoryAccountId(accountId);

    // R7: com cursor confiável por conta, o ciclo incremental lê apenas as alterações
    // desde o cursor (com sobreposição contra relógios e empates), paginadas por
    // updated_at/property_id com limite superior estável. Sem cursor (cold start/
    // reinício), executa a revisão integral paginada. O cursor só avança após sucesso.
    incremental = options?.incremental === true && incrementalCursorByAccount.has(accountId);
    const cursorMs = incremental ? (incrementalCursorByAccount.get(accountId) || 0) : 0;
    const lowerMs = incremental ? cursorMs - INCREMENTAL_OVERLAP_MS : undefined;
    const upperMs = incremental ? Date.now() : undefined;

    const invRows: InventoryPropertyRawRow[] = [];
    let invErr: { message: string } | null = null;

    for (let offset = 0; ; offset += INVENTORY_PAGE_SIZE) {
      let query = invTable
        .select('property_id, account_id, property_data, updated_at')
        .eq('account_id', inventoryAccountId);
      if (lowerMs !== undefined) {
        query = query.gte('updated_at', new Date(lowerMs).toISOString());
      }
      if (upperMs !== undefined) {
        query = query.lte('updated_at', new Date(upperMs).toISOString());
      }
      const { data: page, error: pageErr } = await query
        .order('updated_at', { ascending: true })
        .order('property_id', { ascending: true })
        .range(offset, offset + INVENTORY_PAGE_SIZE - 1);
      if (pageErr) {
        invErr = pageErr;
        break;
      }
      const chunk = (page || []) as InventoryPropertyRawRow[];
      for (const row of chunk) {
        const at = inventoryUpdatedAtMs(row);
        if (at > maxUpdatedAtMs) maxUpdatedAtMs = at;
      }
      invRows.push(...chunk);
      if (chunk.length < INVENTORY_PAGE_SIZE) break;
    }
    inventoryRowsRead = invRows.length;

    // R1: projeções estritamente deste accountId (destinatário), nunca do catálogo.
    const { data: projRows, error: projErr } = await db
      .from('property_match_projections')
      .select(PROJECTION_SELECT_COLUMNS)
      .eq('account_id', accountId);
    projectionRowsRead = projRows?.length ?? 0;

    // Delta vazio é normal no ciclo incremental (o drift pode ter sido consumido por
    // outra instância); na revisão integral, catálogo vazio continua sendo anomalia.
    if (invErr || projErr || (!incremental && invRows.length === 0)) {
      return {
        executed: true,
        partial: true,
        upsertedProjections,
        deactivatedOrphans,
        recalculatedProperties,
        archivedContactMatchesCleaned,
        inventoryRowsRead,
        projectionRowsRead,
      };
    }

    // Carrega imóveis explicitamente deletados para não ressuscitar tombstones.
    // R2: no full-sweep, erro/exceção na leitura de tombstones também aborta como parcial.
    const deletedSet = new Set<string>();
    const delTable = db.from('deleted_match_properties');
    if (typeof delTable?.select === 'function') {
      try {
        const { data: delRows, error: delErr } = await delTable
          .select('property_id')
          .eq('account_id', accountId);
        if (delErr) throw delErr;
        for (const r of (delRows || []) as Array<{ property_id: string }>) {
          deletedSet.add(r.property_id);
        }
      } catch {
        logSafeReconcileWarning(
          'Falha ao ler deleted_match_properties no full-sweep; ciclo abortado',
          { accountId, stage: 'read_tombstones' }
        );
        return {
          executed: true,
          partial: true,
          upsertedProjections,
          deactivatedOrphans,
          recalculatedProperties,
          archivedContactMatchesCleaned,
          inventoryRowsRead,
          projectionRowsRead,
        };
      }
    }

    const existingMap = new Map<string, Record<string, unknown>>();
    for (const p of (projRows || []) as Array<Record<string, unknown>>) {
      existingMap.set(String(p.property_id), p);
    }

    const projectionsToUpsert: ProjectionDbRow[] = [];
    const propertiesToRecalculate: Array<{ propertyId: string; isRecentUpdate: boolean }> = [];
    const seenPropertyIds = new Set<string>();
    const infoIds = new Set<string>();

    // R7: no ciclo incremental, confere o catálogo INTEIRO paginado (apenas IDs, sem
    // property_data) antes de desativar órfãos — nunca inferir órfãos a partir do delta,
    // de erro, de delta vazio ou de página incompleta.
    if (incremental) {
      let idScanOk = true;
      for (let offset = 0; ; offset += INVENTORY_PAGE_SIZE) {
        const { data: idPage, error: idErr } = await invTable
          .select('property_id')
          .eq('account_id', inventoryAccountId)
          .order('property_id', { ascending: true })
          .range(offset, offset + INVENTORY_PAGE_SIZE - 1);
        if (idErr) {
          idScanOk = false;
          break;
        }
        const idChunk = (idPage || []) as Array<{ property_id: string }>;
        // As projeções usam o UUID canônico; normalizar antes de comparar com existingMap.
        for (const row of idChunk) seenPropertyIds.add(ensurePropertyUuid(String(row.property_id)));
        if (idChunk.length < INVENTORY_PAGE_SIZE) break;
      }
      if (!idScanOk) {
        logSafeReconcileWarning('Falha na conferência do catálogo (IDs); ciclo abortado', {
          accountId,
          stage: 'read_inventory_ids',
        });
        return {
          executed: true,
          partial: true,
          upsertedProjections,
          deactivatedOrphans,
          recalculatedProperties,
          archivedContactMatchesCleaned,
          inventoryRowsRead,
          projectionRowsRead,
        };
      }
    }

    for (const inv of invRows as InventoryPropertyRawRow[]) {
      // Ausente do conjunto ativo: desativa eventual projeção anterior, sem inserir outra.
      if (inv.property_data?.commercial_mode === 'informativo') {
        infoIds.add(ensurePropertyUuid(inv.property_id));
        continue;
      }
      const candidate = inventoryRowToProjectionRow(inv, accountId);
      if (deletedSet.has(candidate.property_id)) continue;

      seenPropertyIds.add(candidate.property_id);
      const existing = existingMap.get(candidate.property_id) || null;

      const action = evaluateProjectionAction(existing, candidate);
      if (action.projection) projectionsToUpsert.push(action.projection);

      if (action.shouldRecalculate) {
        const invUpdatedMs = inv.updated_at ? new Date(inv.updated_at).getTime() : 0;
        const isRecentUpdate =
          invUpdatedMs > 0 && Date.now() - invUpdatedMs <= 24 * 60 * 60 * 1000;
        propertiesToRecalculate.push({
          propertyId: candidate.property_id,
          isRecentUpdate,
        });
      }
    }

    // Identifica projeções órfãs (que não existem mais em inventory_properties e ainda constavam como 'ativo')
    const orphanActiveIds: string[] = [];
    for (const [propId, existing] of existingMap.entries()) {
      if (!seenPropertyIds.has(propId) && existing.status === 'ativo') {
        orphanActiveIds.push(propId);
      }
    }

    if (orphanActiveIds.length > 0) {
      const nowIso = new Date().toISOString();
      for (let i = 0; i < orphanActiveIds.length; i += 50) {
        const chunk = orphanActiveIds.slice(i, i + 50);
        for (const pause of [true,false]) {
          const ids = chunk.filter(pid=>infoIds.has(pid) === pause);
          if (!ids.length) continue;
          const matches = db.from('lead_property_matches');
          const action = pause ? matches.update({match_status:'pausado',paused_at:nowIso,updated_at:nowIso}) : matches.delete();
          const {error} = await action.eq('account_id',accountId).eq('match_status','novo').in('property_id',ids);
          if (error) throw error;
        }
        const {error} = await db.from('property_match_projections')
          .update({ status: 'inativo', updated_at: nowIso })
          .eq('account_id', accountId)
          .in('property_id', chunk);
        if (error) throw error;
      }
      deactivatedOrphans = orphanActiveIds.length;
    }

    // Upsert das projeções alteradas/novas em lotes de 100
    if (projectionsToUpsert.length > 0) {
      for (let i = 0; i < projectionsToUpsert.length; i += 100) {
        const chunk = projectionsToUpsert.slice(i, i + 100);
        const { error: uErr } = await db
          .from('property_match_projections')
          .upsert(chunk, { onConflict: 'account_id,property_id' });
        if (!uErr) {
          upsertedProjections += chunk.length;
        }
      }
    }

    // Recalcula matches para os imóveis afetados
    if (propertiesToRecalculate.length > 0) {
      // Se for uma sincronização em massa de histórico (> 3 imóveis defasados),
      // suprime notificações retroativas para evitar avalanche
      const isBulkCatchup =
        Boolean(options?.suppressNotifications) || propertiesToRecalculate.length > 3;
      const maxToProcess = options?.maxPropertiesToRecalculate ?? 25;
      const slice = propertiesToRecalculate.slice(0, maxToProcess);

      for (const item of slice) {
        await recalculateMatchesForProperty(db, accountId, item.propertyId, {
          suppressNotifications: isBulkCatchup || !item.isRecentUpdate,
        });
        recalculatedProperties++;
      }

      // Se sobraram mais imóveis de um lote grande, permite próxima rodada sem cooldown longo
      if (propertiesToRecalculate.length > maxToProcess) {
        lastReconcileByAccount.set(accountId, 0);
      }
    }
  } catch (err) {
    logSafeReconcileWarning('Erro durante reconciliação', {
      accountId,
      stage: 'reconcile_sweep',
      errorName: err instanceof Error ? err.name : 'unknown',
    });
    return {
      executed: true,
      partial: true,
      upsertedProjections,
      deactivatedOrphans,
      recalculatedProperties,
      archivedContactMatchesCleaned,
    };
  }

  // R7: o cursor isolado por conta só avança após sucesso completo do ciclo.
  // A revisão integral (cold start/periódica) também alimenta o cursor para que os
  // ciclos seguintes possam usar o delta incremental.
  if (maxUpdatedAtMs > 0) {
    incrementalCursorByAccount.set(accountId, maxUpdatedAtMs);
  }

  return {
    executed: true,
    upsertedProjections,
    deactivatedOrphans,
    recalculatedProperties,
    archivedContactMatchesCleaned,
    inventoryRowsRead,
    projectionRowsRead,
    ...(options?.incremental === true ? { incremental } : {}),
  };
}

export function resetInventoryReconcileWatermark(accountId?: string): void {
  if (accountId) {
    lastReconcileByAccount.delete(accountId);
    incrementalCursorByAccount.delete(accountId);
  } else {
    lastReconcileByAccount.clear();
    incrementalCursorByAccount.clear();
  }
  surgicalGroups.clear();
  lastInvalidSharedEnvValue = null;
}
