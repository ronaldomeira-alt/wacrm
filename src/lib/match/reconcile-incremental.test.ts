import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const pushMocks = vi.hoisted(() => ({
  supabaseAdmin: vi.fn(),
}));

const recalcMock = vi.hoisted(() =>
  vi.fn(async (...args: [unknown, string, string, { suppressNotifications?: boolean }?]) => {
    void args;
    return undefined;
  })
);

vi.mock('../push/admin-client', () => ({
  supabaseAdmin: pushMocks.supabaseAdmin,
}));

vi.mock('@/lib/match/service', () => ({
  recalculateMatchesForProperty: recalcMock,
}));

import {
  inventoryRowToProjectionRow,
  reconcileInventoryWithProjections,
  resetInventoryReconcileWatermark,
} from './inventory-reconciler';
import { ensurePropertyUuid } from '../tunnel/auth';

type Row = Record<string, unknown>;

const accountId = 'f8d2ae51-e393-4a74-a432-ddab0610837e';
const otherAccountId = '52716edc-399e-4d4c-9788-0d6b04c0031f';
const alphaRawId = 'dev-alpha-001';
const alphaUuid = ensurePropertyUuid(alphaRawId);
const betaRawId = 'dev-beta-002';
const betaUuid = ensurePropertyUuid(betaRawId);
const ghostUuid = '99999999-9999-4999-8999-999999999999';

const nowMs = Date.now();
const recentIso = new Date(nowMs - 60 * 60 * 1000).toISOString();
const oldIso = new Date(nowMs - 30 * 24 * 60 * 60 * 1000).toISOString();

interface Seed {
  contacts?: Row[];
  inventory_properties?: Row[];
  property_match_projections?: Row[];
  deleted_match_properties?: Row[];
  lead_property_matches?: Row[];
}

interface DbOptions {
  failSelects?: Record<string, Error | null>;
  failWrites?: Record<string, Error | null>;
  /** Falha apenas na N-ésima consulta SELECT da tabela (contagem própria por tabela). */
  failSelectsOnCall?: Record<string, { call: number; error: Error }>;
}

/**
 * Banco em memória para o ciclo incremental (R7), com suporte a filtros gte/lte
 * (ISO strings comparam lexicograficamente), order (no-op para os seeds pequenos)
 * e range exato (página por fatia real, sem loop infinito).
 */
function createDb(seed: Seed = {}, options: DbOptions = {}) {
  const tables: Record<string, Row[]> = {
    contacts: (seed.contacts || []).map((r) => structuredClone(r)),
    inventory_properties: (seed.inventory_properties || []).map((r) => structuredClone(r)),
    property_match_projections: (seed.property_match_projections || []).map((r) => structuredClone(r)),
    deleted_match_properties: (seed.deleted_match_properties || []).map((r) => structuredClone(r)),
    lead_property_matches: (seed.lead_property_matches || []).map((r) => structuredClone(r)),
  };
  const stats = {
    selects: {} as Record<string, number>,
    rowsRead: {} as Record<string, number>,
  };
  let idSeq = 1;

  function builder(table: string) {
    interface ChainState {
      filters: Array<(row: Row) => boolean>;
      mode: 'select' | 'update' | 'upsert' | 'delete';
      payload: unknown;
      conflictColumns: string[];
      rangeFrom: number | null;
      rangeTo: number | null;
    }

    const mkChain = (state: ChainState): Record<string, unknown> => {
      const execute = async () => {
        const rows = tables[table] || [];
        const matches = (row: Row) => state.filters.every((filter) => filter(row));

        if (state.mode === 'select') {
          stats.selects[table] = (stats.selects[table] || 0) + 1;
          const callFailure = options.failSelectsOnCall?.[table];
          if (callFailure && callFailure.call === stats.selects[table]) {
            return { data: null, error: callFailure.error };
          }
          if (options.failSelects?.[table]) {
            return { data: null, error: options.failSelects[table] };
          }
          let out = rows.filter(matches).map((row) => ({ ...row }));
          if (state.rangeFrom !== null && state.rangeTo !== null) {
            out = out.slice(state.rangeFrom, state.rangeTo + 1);
          }
          stats.rowsRead[table] = (stats.rowsRead[table] || 0) + out.length;
          return { data: out, error: null };
        }

        if (state.mode === 'upsert') {
          const writeKey = `${table}.upsert`;
          const failed = options.failWrites?.[writeKey] || options.failWrites?.[table];
          if (failed) return { data: null, error: failed };
          const items = (Array.isArray(state.payload) ? state.payload : [state.payload]) as Row[];
          const saved: Row[] = [];
          for (const item of items) {
            const index = state.conflictColumns.length
              ? rows.findIndex((row) => state.conflictColumns.every((column) => row[column] === item[column]))
              : -1;
            if (index >= 0) {
              rows[index] = { ...rows[index], ...item };
              saved.push(rows[index]);
            } else {
              const row = { id: `${table}-${idSeq++}`, ...item };
              rows.push(row);
              saved.push(row);
            }
          }
          return { data: saved, error: null };
        }

        if (state.mode === 'update') {
          const updated: Row[] = [];
          for (let i = 0; i < rows.length; i++) {
            if (matches(rows[i])) {
              rows[i] = { ...rows[i], ...(state.payload as Row) };
              updated.push(rows[i]);
            }
          }
          return { data: updated, error: null };
        }

        const removed: Row[] = [];
        for (let i = rows.length - 1; i >= 0; i--) {
          if (matches(rows[i])) removed.push(...rows.splice(i, 1));
        }
        return { data: removed, error: null };
      };

      return {
        select: () => mkChain(state),
        eq: (column: string, value: unknown) =>
          mkChain({
            ...state,
            filters: [...state.filters, (row) => row[column] === value],
          }),
        gte: (column: string, value: unknown) =>
          mkChain({
            ...state,
            filters: [
              ...state.filters,
              (row) => {
                const cell = row[column];
                if (cell === undefined || cell === null) return false;
                return String(cell) >= String(value);
              },
            ],
          }),
        lte: (column: string, value: unknown) =>
          mkChain({
            ...state,
            filters: [
              ...state.filters,
              (row) => {
                const cell = row[column];
                if (cell === undefined || cell === null) return false;
                return String(cell) <= String(value);
              },
            ],
          }),
        in: (column: string, values: unknown[]) =>
          mkChain({
            ...state,
            filters: [...state.filters, (row) => new Set(values).has(row[column])],
          }),
        order: () => mkChain(state),
        limit: () => mkChain(state),
        range: (from: number, to: number) => mkChain({ ...state, rangeFrom: from, rangeTo: to }),
        upsert: (data: unknown, opts?: { onConflict?: string }) =>
          mkChain({
            ...state,
            mode: 'upsert',
            payload: data,
            conflictColumns: (opts?.onConflict || '')
              .split(',')
              .map((value) => value.trim())
              .filter(Boolean),
          }),
        update: (data: unknown) => mkChain({ ...state, mode: 'update', payload: data }),
        delete: () => mkChain({ ...state, mode: 'delete' }),
        maybeSingle: async () => {
          const result = await execute();
          const first = Array.isArray(result.data) ? result.data[0] || null : result.data;
          return { data: first, error: result.error };
        },
        single: async () => {
          const result = await execute();
          const first = Array.isArray(result.data) ? result.data[0] || null : result.data;
          return { data: first, error: result.error };
        },
        then: (resolve: (value: unknown) => void, reject?: (error: unknown) => void) =>
          execute().then(resolve, reject),
      };
    };

    return mkChain({
      filters: [],
      mode: 'select',
      payload: null,
      conflictColumns: [],
      rangeFrom: null,
      rangeTo: null,
    });
  }

  const db = {
    from: (table: string) => builder(table),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  } as unknown as SupabaseClient;

  return { db, tables, stats };
}

function invRow(propertyId: string, data: Row, updatedAt: string): Row {
  return {
    account_id: otherAccountId,
    property_id: propertyId,
    updated_at: updatedAt,
    property_data: {
      id: propertyId,
      title: `Imóvel ${propertyId}`,
      type: 'Apartamento',
      purpose: 'Venda',
      neighborhood: 'Bessa',
      city: 'João Pessoa',
      price: 500000,
      bedrooms: 2,
      area_m2: 70,
      status: 'Ativo',
      ativo: true,
      ...data,
    },
  };
}

const alphaInv = () => invRow(alphaRawId, { title: 'Alpha' }, recentIso);
const betaInv = () => invRow(betaRawId, { title: 'Beta', neighborhood: 'Manaíra' }, oldIso);
const gammaInv = () => invRow('dev-gamma-003', { title: 'Gama' }, oldIso);

function projectionFor(inv: Row): Row {
  return {
    ...inventoryRowToProjectionRow(inv as never, accountId),
    id: `proj-${String(inv.property_id)}`,
  };
}

function baseSeed(overrides: Partial<Seed> = {}): Seed {
  return {
    contacts: [],
    inventory_properties: [alphaInv(), betaInv(), gammaInv()],
    property_match_projections: [projectionFor(betaInv()), projectionFor(gammaInv())],
    deleted_match_properties: [],
    lead_property_matches: [],
    ...overrides,
  };
}

function ghostProjection(): Row {
  return {
    account_id: accountId,
    property_id: ghostUuid,
    code: null,
    title: 'Fantasma',
    operation: 'venda',
    property_type: 'apartamento',
    neighborhood: 'Bessa',
    city: 'João Pessoa',
    price_min: 300000,
    price_max: 300000,
    area_min: null,
    area_max: null,
    bedrooms_min: 2,
    bedrooms_max: 2,
    delivery_status: 'pronto',
    delivery_deadline: null,
    features: [],
    cover_url: null,
    public_url: null,
    status: 'ativo',
    updated_at: oldIso,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInventoryReconcileWatermark();
});

describe('R7 — ciclo incremental do full-sweep', () => {
  it('cold start sem cursor executa revisão integral e alimenta o cursor', async () => {
    const db = createDb(baseSeed());

    const first = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    expect(first.executed).toBe(true);
    expect(first.partial).toBeUndefined();
    expect(first.incremental).toBe(false);
    expect(first.inventoryRowsRead).toBe(3);
    expect(first.upsertedProjections).toBe(1); // Alpha era a única sem projeção
  });

  it('segundo ciclo lê só o delta, aplica a última versão e detecta órfão pelo catálogo de IDs', async () => {
    const db = createDb(baseSeed());

    await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    // Nova escrita no Alpha (versão mais recente) + órfão que não está no inventário.
    const alphaRow = db.tables.inventory_properties.find((r) => r.property_id === alphaRawId)!;
    alphaRow.updated_at = new Date().toISOString();
    (alphaRow.property_data as Row).price = 777000;
    db.tables.property_match_projections.push(ghostProjection());

    const second = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    expect(second.executed).toBe(true);
    expect(second.incremental).toBe(true);
    expect(second.partial).toBeUndefined();
    // Só o Alpha mudou desde o cursor: beta e gama (30 dias) ficam fora do delta.
    expect(second.inventoryRowsRead).toBe(1);
    expect(second.upsertedProjections).toBe(1);
    const alphaProj = db.tables.property_match_projections.find(
      (r) => r.property_id === alphaUuid
    );
    expect(alphaProj?.price_min).toBe(777000);
    // Órfão desativado via catálogo completo de IDs (nunca inferido do delta).
    expect(second.deactivatedOrphans).toBe(1);
    expect(
      db.tables.property_match_projections.find((r) => r.property_id === ghostUuid)?.status
    ).toBe('inativo');
    const betaProj = db.tables.property_match_projections.find(
      (r) => r.property_id === betaUuid
    );
    expect(betaProj?.status).toBe('ativo');
  });

  it('exclusão com delta vazio é detectada pelo catálogo de IDs (nunca inferida do delta)', async () => {
    const db = createDb(baseSeed());

    // Bootstrap integral: cria a projeção do Alpha e o cursor.
    await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    // Exclusão direta no inventário (sem tombstone): o delta fica vazio.
    db.tables.inventory_properties = db.tables.inventory_properties.filter(
      (r) => r.property_id !== alphaRawId
    );

    const second = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    expect(second.executed).toBe(true);
    expect(second.partial).toBeUndefined();
    expect(second.incremental).toBe(true);
    expect(second.inventoryRowsRead).toBe(0);
    // Órfão (Alpha) desativado; Beta segue ativo.
    expect(second.deactivatedOrphans).toBe(1);
    expect(
      db.tables.property_match_projections.find((r) => r.property_id === alphaUuid)?.status
    ).toBe('inativo');
    expect(
      db.tables.property_match_projections.find((r) => r.property_id === betaUuid)?.status
    ).toBe('ativo');
  });

  it('falha na leitura do delta marca partial e não grava projeção', async () => {
    const db = createDb(baseSeed(), {
      failSelectsOnCall: {
        inventory_properties: { call: 2, error: new Error('delta-boom-secret') },
      },
    });

    // Bootstrap integral (1ª leitura) passa e cria o cursor.
    const bootstrap = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });
    expect(bootstrap.partial).toBeUndefined();

    // 2ª leitura (delta) falha.
    const second = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });
    expect(second.partial).toBe(true);
    expect(second.inventoryRowsRead).toBe(0);
    expect(db.tables.property_match_projections.filter((r) => r.property_id === alphaUuid)).toHaveLength(1);
    expect(db.stats.selects.inventory_properties).toBe(2);
  });

  it('falha na conferência do catálogo de IDs aborta como partial (fail-closed)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createDb(baseSeed(), {
      failSelectsOnCall: {
        inventory_properties: { call: 3, error: new Error('ids-boom-secret') },
      },
    });

    // Bootstrap integral (1ª leitura) passa e cria o cursor.
    await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    // 2ª leitura (delta) passa; 3ª leitura (conferência de IDs) falha.
    db.tables.property_match_projections.push(ghostProjection());
    const result = await reconcileInventoryWithProjections(db.db, accountId, {
      force: true,
      incremental: true,
    });

    expect(result.partial).toBe(true);
    expect(result.deactivatedOrphans).toBe(0);
    expect(
      db.tables.property_match_projections.find((r) => r.property_id === ghostUuid)?.status
    ).toBe('ativo');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('ids-boom-secret');
    warn.mockRestore();
  });

  it('estado final do ciclo incremental equivale à revisão integral', async () => {
    const incremental = createDb(baseSeed());
    const integral = createDb(baseSeed());

    // Mesma mutação nos dois cenários.
    for (const db of [incremental, integral]) {
      const alphaRow = db.tables.inventory_properties.find((r) => r.property_id === alphaRawId)!;
      alphaRow.updated_at = new Date().toISOString();
      (alphaRow.property_data as Row).price = 888000;
      db.tables.property_match_projections.push(ghostProjection());
    }

    await reconcileInventoryWithProjections(incremental.db, accountId, {
      force: true,
      incremental: true,
    });
    await reconcileInventoryWithProjections(incremental.db, accountId, {
      force: true,
      incremental: true,
    });
    await reconcileInventoryWithProjections(integral.db, accountId, { force: true });

    const normalize = (rows: Row[]) =>
      rows
        .map(({ id: _id, updated_at: _updatedAt, ...rest }) => rest)
        .sort((a, b) => String(a.property_id).localeCompare(String(b.property_id)));
    expect(normalize(incremental.tables.property_match_projections)).toEqual(
      normalize(integral.tables.property_match_projections)
    );
    const alphaProj = incremental.tables.property_match_projections.find(
      (r) => r.property_id === alphaUuid
    );
    expect(alphaProj?.price_min).toBe(888000);
  });
});
