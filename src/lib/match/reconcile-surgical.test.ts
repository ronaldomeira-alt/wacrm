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
  SHARED_INVENTORY_ACCOUNT_ID,
  inventoryRowToProjectionRow,
  reconcileInventoryWithProjections,
  resetInventoryReconcileWatermark,
  resolveInventoryAccountId,
  validateReconcilePropertyId,
} from './inventory-reconciler';
import { ensurePropertyUuid } from '../tunnel/auth';
import { POST as postTunnelSyncRoute } from '@/app/api/tunnel/v1/properties/sync/route';

type Row = Record<string, unknown>;

interface Seed {
  contacts?: Row[];
  inventory_properties?: Row[];
  property_match_projections?: Row[];
  deleted_match_properties?: Row[];
  lead_property_matches?: Row[];
}

interface DbOptions {
  /** Simula erro retornado pelo banco em SELECTs da tabela (invErr/projErr). */
  failSelects?: Record<string, Error | null>;
  /** Simula exceção lançada pelo transporte em SELECTs da tabela. */
  throwSelects?: Record<string, Error | null>;
  /**
   * Simula erro retornado em escritas. A chave aceita é `${tabela}.${modo}`
   * (ex.: `property_match_projections.upsert`) ou apenas `${tabela}` para qualquer modo.
   */
  failWrites?: Record<string, Error | null>;
  /** Simula exceção lançada pelo transporte em escritas (mesmas chaves de `failWrites`). */
  throwWrites?: Record<string, Error | null>;
  /** Falha de escrita que ocorre só na primeira chamada e depois é removida (retry saudável). */
  failWritesOnce?: Record<string, Error | null>;
}

/**
 * Banco em memória mínimo para o reconciliador e a rota do túnel, com contadores
 * de quantas consultas e linhas cada tabela devolveu (prova de escopo cirúrgico).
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
    eqCalls: [] as Array<{ table: string; column: string; value: unknown }>,
  };
  let idSeq = 1;

  function builder(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    let mode: 'select' | 'update' | 'upsert' | 'delete' = 'select';
    let payload: unknown = null;
    let conflictColumns: string[] = [];

    const execute = async () => {
      const rows = tables[table] || [];
      const matches = (row: Row) => filters.every((filter) => filter(row));

      if (mode === 'select' && options.throwSelects?.[table]) {
        throw options.throwSelects[table];
      }
      if (mode === 'select' && options.failSelects?.[table]) {
        stats.selects[table] = (stats.selects[table] || 0) + 1;
        return { data: null, error: options.failSelects[table] };
      }

      if (mode !== 'select') {
        const writeKey = `${table}.${mode}`;
        const onceErr = options.failWritesOnce?.[writeKey] || options.failWritesOnce?.[table];
        if (onceErr) {
          delete options.failWritesOnce?.[writeKey];
          delete options.failWritesOnce?.[table];
          return { data: null, error: onceErr };
        }
        const thrown = options.throwWrites?.[writeKey] || options.throwWrites?.[table];
        if (thrown) throw thrown;
        const failed = options.failWrites?.[writeKey] || options.failWrites?.[table];
        if (failed) return { data: null, error: failed };
      }

      if (mode === 'select') {
        const out = rows.filter(matches).map((row) => ({ ...row }));
        stats.selects[table] = (stats.selects[table] || 0) + 1;
        stats.rowsRead[table] = (stats.rowsRead[table] || 0) + out.length;
        return { data: out, error: null };
      }

      if (mode === 'upsert') {
        const items = (Array.isArray(payload) ? payload : [payload]) as Row[];
        const saved: Row[] = [];
        for (const item of items) {
          const index = conflictColumns.length
            ? rows.findIndex((row) => conflictColumns.every((column) => row[column] === item[column]))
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

      if (mode === 'update') {
        const updated: Row[] = [];
        for (let i = 0; i < rows.length; i++) {
          if (matches(rows[i])) {
            rows[i] = { ...rows[i], ...(payload as Row) };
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

    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (column: string, value: unknown) => {
        stats.eqCalls.push({ table, column, value });
        filters.push((row) => row[column] === value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        const set = new Set(values);
        filters.push((row) => set.has(row[column]));
        return chain;
      },
      is: (column: string, value: unknown) => {
        filters.push((row) =>
          value === null ? row[column] === null || row[column] === undefined : row[column] === value
        );
        return chain;
      },
      order: () => chain,
      limit: () => chain,
      range: () => chain,
      upsert: (data: unknown, opts?: { onConflict?: string }) => {
        mode = 'upsert';
        payload = data;
        conflictColumns = (opts?.onConflict || '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
        return chain;
      },
      update: (data: unknown) => {
        mode = 'update';
        payload = data;
        return chain;
      },
      delete: () => {
        mode = 'delete';
        return chain;
      },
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

    return chain;
  }

  const db = {
    from: (table: string) => builder(table),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
  } as unknown as SupabaseClient;

  return { db, tables, stats };
}

const accountId = 'f8d2ae51-e393-4a74-a432-ddab0610837e';
// Dono real do catálogo compartilhado no Meus Imóveis (espelho de current_inventory_account_id()).
const otherAccountId = '52716edc-399e-4d4c-9788-0d6b04c0031f';
const thirdLinkedAccountId = '7f434d39-87d8-4d16-8262-e3006908d1c5';
const foreignAccountId = '11111111-1111-4111-8111-1111111111aa';
const rawId = 'dev-alpha-001';
const uuid = ensurePropertyUuid(rawId);
const betaRawId = 'dev-beta-002';
const betaUuid = ensurePropertyUuid(betaRawId);
const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();

function invRow(propertyId: string, data: Row, extra: Row = {}): Row {
  return {
    // As linhas de inventário pertencem ao catálogo compartilhado (produção: 52716edc...).
    account_id: otherAccountId,
    property_id: propertyId,
    updated_at: recent,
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
    ...extra,
  };
}

const alphaInv = invRow(rawId, { title: 'Alpha', price: 500000 }, { updated_at: recent });
const betaInv = invRow(
  betaRawId,
  { title: 'Beta', neighborhood: 'Manaíra', price: 800000, bedrooms: 3, area_m2: 90 },
  { updated_at: recent }
);

function projectionFor(inv: Row): Row {
  return {
    ...inventoryRowToProjectionRow(inv as never, accountId),
    id: `proj-${String(inv.property_id)}`,
  };
}

function baseSeed(overrides: Partial<Seed> = {}): Seed {
  return {
    contacts: [],
    inventory_properties: [structuredClone(alphaInv), structuredClone(betaInv)],
    property_match_projections: [projectionFor(betaInv)],
    deleted_match_properties: [],
    lead_property_matches: [],
    ...overrides,
  };
}

function recalcCalls() {
  return recalcMock.mock.calls.map((call) => ({
    accountId: call[1],
    propertyId: call[2],
    options: call[3],
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
  resetInventoryReconcileWatermark();
});

describe('Equivalência 1:1 — full-sweep vs. reconciliação cirúrgica', () => {
  it('imóvel novo: mesma projeção gravada, mesmo recálculo e apenas 1 linha de inventário lida', async () => {
    const full = createDb(baseSeed());
    const surgical = createDb(baseSeed());

    const fullStats = await reconcileInventoryWithProjections(full.db, accountId, { force: true });
    const surgicalStats = await reconcileInventoryWithProjections(surgical.db, accountId, {
      rawPropertyId: rawId,
    });

    const target = (tables: Record<string, Row[]>) =>
      tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(target(surgical.tables)).toEqual(target(full.tables));
    expect(target(full.tables)?.price_min).toBe(500000);
    const calls = recalcCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toEqual({ accountId, propertyId: uuid, options: { suppressNotifications: false } });
    expect(surgicalStats.upsertedProjections).toBe(1);
    expect(surgicalStats.recalculatedProperties).toBe(1);
    expect(surgicalStats.inventoryRowsRead).toBe(1);
    expect(surgicalStats.projectionRowsRead).toBe(0);
    expect(surgical.stats.selects.inventory_properties).toBe(1);
    expect(surgical.stats.rowsRead.inventory_properties).toBe(1);
    // O full-sweep leu o catálogo inteiro; o cirúrgico leu só o alvo.
    expect(fullStats.inventoryRowsRead).toBe(2);
  });

  it('mudança relevante (preço): mesma decisão de isMatchRelevantProjectionChange e mesmo recálculo', async () => {
    const targetProjection = { ...projectionFor(alphaInv), price_min: 400000, price_max: 400000 };
    const seed = () =>
      baseSeed({
        property_match_projections: [projectionFor(betaInv), targetProjection],
      });
    const full = createDb(seed());
    const surgical = createDb(seed());

    const fullStats = await reconcileInventoryWithProjections(full.db, accountId, { force: true });
    const surgicalStats = await reconcileInventoryWithProjections(surgical.db, accountId, {
      rawPropertyId: rawId,
    });

    const target = (tables: Record<string, Row[]>) =>
      tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(target(surgical.tables)).toEqual(target(full.tables));
    expect(target(surgical.tables)?.price_min).toBe(500000);
    expect(fullStats.recalculatedProperties).toBe(1);
    expect(surgicalStats.recalculatedProperties).toBe(1);
    const calls = recalcCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toEqual({ accountId, propertyId: uuid, options: { suppressNotifications: false } });
  });

  it('mudança cosmética (título): atualiza a projeção e NÃO recalcula nos dois caminhos', async () => {
    const targetProjection = { ...projectionFor(alphaInv), title: 'Alpha (título antigo)' };
    const seed = () =>
      baseSeed({ property_match_projections: [projectionFor(betaInv), targetProjection] });
    const full = createDb(seed());
    const surgical = createDb(seed());

    const fullStats = await reconcileInventoryWithProjections(full.db, accountId, { force: true });
    const surgicalStats = await reconcileInventoryWithProjections(surgical.db, accountId, {
      rawPropertyId: rawId,
    });

    const target = (tables: Record<string, Row[]>) =>
      tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(target(surgical.tables)).toEqual(target(full.tables));
    expect(target(surgical.tables)?.title).toBe('Alpha');
    expect(fullStats.recalculatedProperties).toBe(0);
    expect(surgicalStats.recalculatedProperties).toBe(0);
    expect(recalcMock).not.toHaveBeenCalled();
  });

  it('tombstone: desativa só o imóvel alvo e limpa apenas os matches novo dele', async () => {
    const seed = () =>
      baseSeed({
        property_match_projections: [projectionFor(betaInv), projectionFor(alphaInv)],
        deleted_match_properties: [{ account_id: accountId, property_id: uuid }],
        lead_property_matches: [
          { id: 'm-alpha', account_id: accountId, property_id: uuid, lead_id: 'lead-1', match_status: 'novo' },
          { id: 'm-beta', account_id: accountId, property_id: betaUuid, lead_id: 'lead-1', match_status: 'novo' },
        ],
      });
    const full = createDb(seed());
    const surgical = createDb(seed());

    const fullStats = await reconcileInventoryWithProjections(full.db, accountId, { force: true });
    const surgicalStats = await reconcileInventoryWithProjections(surgical.db, accountId, {
      rawPropertyId: rawId,
    });

    const statusOf = (tables: Record<string, Row[]>, propertyId: string) =>
      tables.property_match_projections.find((row) => row.property_id === propertyId)?.status;
    expect(statusOf(surgical.tables, uuid)).toBe('inativo');
    expect(statusOf(full.tables, uuid)).toBe('inativo');
    expect(statusOf(surgical.tables, betaUuid)).toBe('ativo');
    expect(surgical.tables.lead_property_matches.map((row) => row.id)).toEqual(['m-beta']);
    expect(fullStats.deactivatedOrphans).toBe(1);
    expect(surgicalStats.deactivatedOrphans).toBe(1);
    expect(surgicalStats.inventoryRowsRead).toBe(1);
  });

  it('imóvel removido do inventário: full e cirúrgico desativam só ele e preservam o restante', async () => {
    const seed = () =>
      baseSeed({
        inventory_properties: [structuredClone(betaInv)],
        property_match_projections: [projectionFor(betaInv), projectionFor(alphaInv)],
        lead_property_matches: [
          { id: 'm-alpha', account_id: accountId, property_id: uuid, lead_id: 'lead-1', match_status: 'novo' },
          { id: 'm-beta', account_id: accountId, property_id: betaUuid, lead_id: 'lead-1', match_status: 'novo' },
        ],
      });
    const full = createDb(seed());
    const surgical = createDb(seed());

    const fullStats = await reconcileInventoryWithProjections(full.db, accountId, { force: true });
    const surgicalStats = await reconcileInventoryWithProjections(surgical.db, accountId, {
      rawPropertyId: rawId,
    });

    const statusOf = (tables: Record<string, Row[]>, propertyId: string) =>
      tables.property_match_projections.find((row) => row.property_id === propertyId)?.status;
    expect(statusOf(surgical.tables, uuid)).toBe('inativo');
    expect(statusOf(full.tables, uuid)).toBe('inativo');
    expect(statusOf(surgical.tables, betaUuid)).toBe('ativo');
    expect(surgical.tables.lead_property_matches.map((row) => row.id)).toEqual(['m-beta']);
    expect(fullStats.deactivatedOrphans).toBe(1);
    expect(surgicalStats.deactivatedOrphans).toBe(1);
  });

  it('R1: mesma chave em outra conta não vaza; só a linha do catálogo compartilhado é lida', async () => {
    const foreignInv = invRow(rawId, { title: 'Alpha de outra conta', price: 111111 }, {
      account_id: foreignAccountId,
    });
    const db = createDb(
      baseSeed({ inventory_properties: [foreignInv, structuredClone(alphaInv)] })
    );

    const stats = await reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: rawId,
    });

    const created = db.tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(stats.upsertedProjections).toBe(1);
    expect(stats.inventoryRowsRead).toBe(1);
    expect(created?.title).toBe('Alpha');
    expect(created?.price_min).toBe(500000);
    expect(db.stats.eqCalls).toContainEqual({
      table: 'inventory_properties',
      column: 'account_id',
      value: otherAccountId,
    });
    expect(db.tables.property_match_projections.some((row) => row.account_id === foreignAccountId)).toBe(false);
  });

  it('R1: conta não vinculada resolve para o próprio accountId e não acessa o catálogo compartilhado', async () => {
    expect(resolveInventoryAccountId(accountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
    expect(resolveInventoryAccountId(thirdLinkedAccountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
    expect(resolveInventoryAccountId(foreignAccountId)).toBe(foreignAccountId);

    const db = createDb(baseSeed());
    const stats = await reconcileInventoryWithProjections(db.db, foreignAccountId, {
      rawPropertyId: rawId,
    });

    expect(stats.inventoryRowsRead).toBe(0);
    expect(stats.upsertedProjections).toBe(0);
    expect(db.stats.eqCalls).toContainEqual({
      table: 'inventory_properties',
      column: 'account_id',
      value: foreignAccountId,
    });
    expect(db.tables.property_match_projections.some((row) => row.account_id === foreignAccountId)).toBe(false);
    // Nenhum dado do catálogo compartilhado chega a virar projeção da conta estranha.
    expect(db.tables.property_match_projections.some((row) => row.title === 'Alpha')).toBe(false);
  });

  it('R1: conta vinculada (7f434d39...) lê o catálogo compartilhado normalmente', async () => {
    const db = createDb(baseSeed());
    const stats = await reconcileInventoryWithProjections(db.db, thirdLinkedAccountId, {
      rawPropertyId: rawId,
    });

    const created = db.tables.property_match_projections.find(
      (row) => row.account_id === thirdLinkedAccountId && row.property_id === uuid
    );
    expect(stats.inventoryRowsRead).toBe(1);
    expect(stats.upsertedProjections).toBe(1);
    expect(created?.title).toBe('Alpha');
    expect(db.stats.eqCalls).toContainEqual({
      table: 'inventory_properties',
      column: 'account_id',
      value: otherAccountId,
    });
  });

  it('modo cirúrgico não consome nem grava o cooldown global (R3)', async () => {
    const { db } = createDb(baseSeed());
    resetInventoryReconcileWatermark(accountId);

    const surgical = await reconcileInventoryWithProjections(db, accountId, { rawPropertyId: rawId });
    expect(surgical.executed).toBe(true);

    // Se o cirúrgico tivesse gravado o watermark, este full-sweep sem force seria pulado.
    const full = await reconcileInventoryWithProjections(db, accountId, {});
    expect(full.executed).toBe(true);

    // E o cooldown global continua valendo para o full-sweep logo em seguida.
    const blocked = await reconcileInventoryWithProjections(db, accountId, {});
    expect(blocked.executed).toBe(false);
  });
});

describe('R4 — guarda de UUID canônico contra desativação acidental', () => {
  const canonicalId = '22222222-2222-4222-8222-2222222222bb';
  const activeCanonicalProjection = () => ({
    ...projectionFor(alphaInv),
    property_id: canonicalId,
    status: 'ativo',
  });

  it('UUID canônico sem linha de inventário e sem tombstone preserva a projeção ativa', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = createDb(
      baseSeed({
        inventory_properties: [],
        property_match_projections: [activeCanonicalProjection()],
      })
    );

    const stats = await reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: canonicalId,
    });

    const projection = db.tables.property_match_projections.find((row) => row.property_id === canonicalId);
    expect(projection?.status).toBe('ativo');
    expect(stats.deactivatedOrphans).toBe(0);
    expect(stats.skippedReason).toBe('canonical_uuid_without_inventory_row');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('UUID canônico com tombstone explícito desativa normalmente', async () => {
    const db = createDb(
      baseSeed({
        inventory_properties: [],
        property_match_projections: [activeCanonicalProjection()],
        deleted_match_properties: [{ account_id: accountId, property_id: canonicalId }],
      })
    );

    const stats = await reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: canonicalId,
    });

    const projection = db.tables.property_match_projections.find((row) => row.property_id === canonicalId);
    expect(projection?.status).toBe('inativo');
    expect(stats.deactivatedOrphans).toBe(1);
    expect(stats.skippedReason).toBeUndefined();
  });

  it('chave crua ausente do inventário continua desativando a projeção', async () => {
    const db = createDb(
      baseSeed({
        inventory_properties: [],
        property_match_projections: [projectionFor(alphaInv)],
      })
    );

    const stats = await reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: rawId,
    });

    const projection = db.tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(projection?.status).toBe('inativo');
    expect(stats.deactivatedOrphans).toBe(1);
    expect(stats.skippedReason).toBeUndefined();
  });
});

describe('R6/R7 — agrupamento curto por imóvel (sem supressão cega)', () => {
  it('primeira executa; duplicata sequencial na janela reexecuta (captura a última versão); outro id e após a janela executam', async () => {
    const db = createDb(baseSeed({ property_match_projections: [] }));
    const spy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);

    const first = await reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId });
    expect(first.executed).toBe(true);
    const selectsAfterFirst = db.stats.selects.inventory_properties;

    // Nova solicitação dentro da janela curta NÃO é suprimida: reexecuta para alcançar
    // a última versão gravada (a supressão cega permitia perder a atualização final).
    const duplicate = await reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId });
    expect(duplicate.executed).toBe(true);
    expect(duplicate.deduplicated).toBeUndefined();
    expect(db.stats.selects.inventory_properties).toBe((selectsAfterFirst || 0) + 1);

    const otherProperty = await reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: betaRawId,
    });
    expect(otherProperty.executed).toBe(true);

    spy.mockReturnValue(1_000_000 + 1500);
    const afterWindow = await reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId });
    expect(afterWindow.executed).toBe(true);
    expect(afterWindow.deduplicated).toBeUndefined();
    spy.mockRestore();
  });

  it('rajada durante a execução agrupa e a líder alcança a última versão gravada', async () => {
    const db = createDb(baseSeed({ property_match_projections: [] }));
    let releaseRecalc!: () => void;
    const recalcGate = new Promise<undefined>((resolve) => {
      releaseRecalc = () => resolve(undefined);
    });
    recalcMock.mockImplementationOnce(() => recalcGate);

    const leaderPromise = reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: rawId,
    });
    // Deixa a líder ler a versão v1 e suspender no recálculo (gate), sem resolver.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    // Enquanto a líder está em andamento (recalc bloqueado), uma nova escrita muda o imóvel
    // e um novo disparo chega — o marcador de nova alteração deve forçar reprocessamento.
    const alphaRow = db.tables.inventory_properties[0];
    const alphaPd = alphaRow.property_data as Row;
    alphaRow.property_data = {
      ...alphaPd,
      price: 999000,
      title: 'Alpha v2',
    };
    const followerPromise = reconcileInventoryWithProjections(db.db, accountId, {
      rawPropertyId: rawId,
    });
    releaseRecalc();
    const [leader, follower] = await Promise.all([leaderPromise, followerPromise]);

    expect(leader.executed).toBe(true);
    expect(follower.executed).toBe(false);
    expect(follower.deduplicated).toBe(true);
    const projection = db.tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(projection?.price_min).toBe(999000);
    expect(projection?.title).toBe('Alpha v2');
    expect(db.stats.selects.inventory_properties).toBe(2);
    expect(recalcMock).toHaveBeenCalledTimes(2);
  });
});

describe('R2 — deleted_match_properties estritamente fail-closed', () => {
  it('erro retornado no cirúrgico marca partial, não escreve e impede reativação', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seed = () =>
      baseSeed({
        property_match_projections: [projectionFor(alphaInv)],
        deleted_match_properties: [{ account_id: accountId, property_id: uuid }],
      });
    const failing = createDb(seed(), {
      failSelects: { deleted_match_properties: new Error('tomb-secret-msg') },
    });

    const stats = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });

    expect(stats.partial).toBe(true);
    expect(stats.upsertedProjections).toBe(0);
    expect(stats.deactivatedOrphans).toBe(0);
    expect(failing.tables.property_match_projections[0].status).toBe('ativo');
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('read_tombstones');
    expect(logged).not.toContain('tomb-secret-msg');
    warn.mockRestore();
  });

  it('exceção na leitura de tombstones no cirúrgico também marca partial e permite retry saudável', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seed = () =>
      baseSeed({
        property_match_projections: [projectionFor(alphaInv)],
        deleted_match_properties: [{ account_id: accountId, property_id: uuid }],
      });
    const failing = createDb(seed(), {
      throwSelects: { deleted_match_properties: new Error('tomb-boom') },
    });

    const stats = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(stats.partial).toBe(true);
    expect(stats.upsertedProjections).toBe(0);
    expect(failing.tables.property_match_projections[0].status).toBe('ativo');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    // Retry imediato: a falha não entrou no dedup e o tombstone é respeitado.
    const healthy = createDb(seed());
    const retry = await reconcileInventoryWithProjections(healthy.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(retry.partial).toBeUndefined();
    expect(retry.deactivatedOrphans).toBe(1);
    expect(healthy.tables.property_match_projections[0].status).toBe('inativo');
  });

  it('full-sweep também retorna partial quando tombstones falham (error e exceção)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const opts of [
      { failSelects: { deleted_match_properties: new Error('tomb-e') } },
      { throwSelects: { deleted_match_properties: new Error('tomb-x') } },
    ]) {
      resetInventoryReconcileWatermark();
      const db = createDb(baseSeed(), opts);
      const stats = await reconcileInventoryWithProjections(db.db, accountId, { force: true });
      expect(stats.partial).toBe(true);
      expect(stats.upsertedProjections).toBe(0);
    }
    expect(JSON.stringify(warn.mock.calls)).not.toContain('tomb-e');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('tomb-x');
    warn.mockRestore();
  });
});

describe('R3 — INVENTORY_SHARED_ACCOUNT_IDS aditiva, validada e sem vazamento', () => {
  const extraAccountId = '33333333-3333-4333-8333-333333333333';

  it('preserva as 3 contas padrão e adiciona UUID válido da env; conta estranha segue isolada', () => {
    process.env.INVENTORY_SHARED_ACCOUNT_IDS = extraAccountId;
    expect(resolveInventoryAccountId(accountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
    expect(resolveInventoryAccountId(thirdLinkedAccountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
    expect(resolveInventoryAccountId(extraAccountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
    expect(resolveInventoryAccountId(foreignAccountId)).toBe(foreignAccountId);
    delete process.env.INVENTORY_SHARED_ACCOUNT_IDS;
  });

  it('ignora entradas inválidas com warning apenas da contagem, sem vazar o texto bruto', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.INVENTORY_SHARED_ACCOUNT_IDS = `not-a-uuid, ,${extraAccountId}`;

    try {
      expect(resolveInventoryAccountId(accountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
      expect(resolveInventoryAccountId(extraAccountId)).toBe(SHARED_INVENTORY_ACCOUNT_ID);
      expect(resolveInventoryAccountId(foreignAccountId)).toBe(foreignAccountId);

      // Warning único para o mesmo valor de env, apenas com a contagem.
      resolveInventoryAccountId(accountId);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('"invalidEntriesCount":2');
      expect(logged).not.toContain('not-a-uuid');

      // Reset de estado (como nos testes) permite avisar de novo.
      resetInventoryReconcileWatermark();
      resolveInventoryAccountId(accountId);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.INVENTORY_SHARED_ACCOUNT_IDS;
      warn.mockRestore();
    }
  });
});

describe('R1 — falhas de escrita no modo cirúrgico marcam partial e permitem retry', () => {
  it('falha no upsert marca partial sem recalcular e o retry grava a projeção', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = createDb(baseSeed({ property_match_projections: [] }), {
      failWrites: { 'property_match_projections.upsert': new Error('upsert-secret-msg') },
    });

    const stats = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });

    expect(stats.partial).toBe(true);
    expect(stats.upsertedProjections).toBe(0);
    expect(stats.recalculatedProperties).toBe(0);
    expect(recalcMock).not.toHaveBeenCalled();
    expect(failing.tables.property_match_projections).toHaveLength(0);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain('upsert_projection');
    expect(logged).not.toContain('upsert-secret-msg');
    warn.mockRestore();

    // Fora do dedup: retry imediato executa e grava.
    const healthy = createDb(baseSeed({ property_match_projections: [] }));
    const retry = await reconcileInventoryWithProjections(healthy.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(retry.partial).toBeUndefined();
    expect(retry.upsertedProjections).toBe(1);
    expect(recalcMock).toHaveBeenCalledTimes(1);
  });

  it('falha no update de desativação marca partial; retry desativa e limpa o match novo', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const seed = () =>
      baseSeed({
        inventory_properties: [structuredClone(betaInv)],
        property_match_projections: [projectionFor(betaInv), projectionFor(alphaInv)],
        lead_property_matches: [
          { id: 'm-alpha', account_id: accountId, property_id: uuid, lead_id: 'lead-1', match_status: 'novo' },
          { id: 'm-beta', account_id: accountId, property_id: betaUuid, lead_id: 'lead-1', match_status: 'novo' },
        ],
      });
    const failing = createDb(seed(), {
      failWrites: { 'property_match_projections.update': new Error('deact-secret-msg') },
    });

    const stats = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });

    expect(stats.partial).toBe(true);
    expect(stats.deactivatedOrphans).toBe(0);
    const alphaProj = failing.tables.property_match_projections.find((row) => row.property_id === uuid);
    expect(alphaProj?.status).toBe('ativo');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('deact-secret-msg');
    warn.mockRestore();

    const healthy = createDb(seed());
    const retry = await reconcileInventoryWithProjections(healthy.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(retry.partial).toBeUndefined();
    expect(retry.deactivatedOrphans).toBe(1);
    expect(
      healthy.tables.property_match_projections.find((row) => row.property_id === uuid)?.status
    ).toBe('inativo');
    expect(healthy.tables.lead_property_matches.map((row) => row.id)).toEqual(['m-beta']);
  });

  it('delete falhando após projeção já inativa: partial e retry limpa o match novo órfão', async () => {
    const seed = () =>
      baseSeed({
        inventory_properties: [structuredClone(betaInv)],
        property_match_projections: [
          projectionFor(betaInv),
          { ...projectionFor(alphaInv), status: 'inativo' },
        ],
        lead_property_matches: [
          { id: 'm-alpha', account_id: accountId, property_id: uuid, lead_id: 'lead-1', match_status: 'novo' },
          { id: 'm-beta', account_id: accountId, property_id: betaUuid, lead_id: 'lead-1', match_status: 'novo' },
        ],
      });
    const failing = createDb(seed(), {
      failWritesOnce: { 'lead_property_matches.delete': new Error('delete-secret-msg') },
    });

    const stats = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(stats.partial).toBe(true);
    expect(stats.deactivatedOrphans).toBe(0);
    expect(failing.tables.lead_property_matches.map((row) => row.id)).toEqual(['m-alpha', 'm-beta']);

    // Retry imediato no mesmo banco: a falha única já foi consumida e a limpeza idempotente ocorre.
    const retry = await reconcileInventoryWithProjections(failing.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(retry.partial).toBeUndefined();
    expect(failing.tables.lead_property_matches.map((row) => row.id)).toEqual(['m-beta']);
  });
});

describe('R4 — dedup in-flight por accountId:rawPropertyId', () => {
  it('duas chamadas simultâneas da mesma chave aguardam a líder; a líder reprocessa 1x e faz 1 escrita', async () => {
    const db = createDb(baseSeed({ property_match_projections: [] }));

    const [leader, follower] = await Promise.all([
      reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId }),
      reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId }),
    ]);

    expect(leader.executed).toBe(true);
    expect(follower.executed).toBe(false);
    expect(follower.deduplicated).toBe(true);
    expect(follower.inventoryRowsRead).toBe(0);
    // 1 leitura da execução inicial + 1 reprocessamento do marcador de nova alteração
    // (a segunda chegada ocorreu durante a execução da líder).
    expect(db.stats.selects.inventory_properties).toBe(2);
    expect(
      db.tables.property_match_projections.filter((row) => row.property_id === uuid)
    ).toHaveLength(1);
    expect(recalcMock).toHaveBeenCalledTimes(1);
  });

  it('imóveis distintos em paralelo executam ambos', async () => {
    const db = createDb(baseSeed({ property_match_projections: [] }));

    const [alpha, beta] = await Promise.all([
      reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: rawId }),
      reconcileInventoryWithProjections(db.db, accountId, { rawPropertyId: betaRawId }),
    ]);

    expect(alpha.executed).toBe(true);
    expect(beta.executed).toBe(true);
    expect(db.stats.selects.inventory_properties).toBe(2);
    expect(
      db.tables.property_match_projections.filter(
        (row) => row.property_id === uuid || row.property_id === betaUuid
      )
    ).toHaveLength(2);
  });

  it('falha parcial in-flight propaga partial para as duas e o retry imediato executa', async () => {
    const failing = createDb(baseSeed({ property_match_projections: [] }), {
      failWrites: { 'property_match_projections.upsert': new Error('inflight-secret') },
    });

    const [leader, follower] = await Promise.all([
      reconcileInventoryWithProjections(failing.db, accountId, { rawPropertyId: rawId }),
      reconcileInventoryWithProjections(failing.db, accountId, { rawPropertyId: rawId }),
    ]);

    expect(leader.partial).toBe(true);
    expect(follower.partial).toBe(true);
    expect(follower.deduplicated).toBeUndefined();

    const healthy = createDb(baseSeed({ property_match_projections: [] }));
    const retry = await reconcileInventoryWithProjections(healthy.db, accountId, {
      rawPropertyId: rawId,
    });
    expect(retry.partial).toBeUndefined();
    expect(retry.executed).toBe(true);
    expect(retry.upsertedProjections).toBe(1);
  });

  it('poda o Map de agrupamento no teto de 2000 entradas', async () => {
    const spy = vi.spyOn(Date, 'now').mockReturnValue(9_000_000);
    const db = createDb(baseSeed({ property_match_projections: [] }));

    try {
      for (let i = 0; i < 2001; i += 1) {
        await reconcileInventoryWithProjections(db.db, accountId, {
          rawPropertyId: `dev-bulk-${i}`,
        });
      }

      // Sem supressão cega: dentro da janela as chaves conhecidas reexecutam normalmente.
      const oldest = await reconcileInventoryWithProjections(db.db, accountId, {
        rawPropertyId: 'dev-bulk-0',
      });
      expect(oldest.executed).toBe(true);
      expect(oldest.deduplicated).toBeUndefined();

      const newest = await reconcileInventoryWithProjections(db.db, accountId, {
        rawPropertyId: 'dev-bulk-2000',
      });
      expect(newest.executed).toBe(true);
      expect(newest.deduplicated).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('Rota do túnel — validação estrita e autenticação (R1/R4)', () => {
  const secret = 'test-tunnel-secret-etapa3';

  function request(body: unknown, options: { token?: string | null; account?: string } = {}) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.token !== null) headers.Authorization = `Bearer ${options.token ?? secret}`;
    headers['x-account-id'] = options.account || accountId;
    return new Request('http://localhost/api/tunnel/v1/properties/sync', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    process.env.TUNNEL_API_KEY = secret;
  });

  it('rejeita sem token e com token errado (401, sem leitura de inventário)', async () => {
    const { db, stats } = createDb(baseSeed());
    pushMocks.supabaseAdmin.mockReturnValue(db);

    const semToken = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId }, { token: null })
    );
    const tokenErrado = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId }, { token: 'chave-errada' })
    );

    expect(semToken.status).toBe(401);
    expect(tokenErrado.status).toBe(401);
    expect(stats.selects.inventory_properties || 0).toBe(0);
  });

  it('rejeita property_id inválido com 400 e zero leitura (sem fallback para full-scan)', async () => {
    const invalids: unknown[] = [
      '   ',
      '',
      123,
      true,
      'dev-1,or(1=1)',
      'dev-1)(x',
      'dev-1*',
      'dev 1',
      'a'.repeat(129),
      { id: rawId },
    ];

    for (const invalid of invalids) {
      const { db, stats } = createDb(baseSeed());
      pushMocks.supabaseAdmin.mockReturnValue(db);
      recalcMock.mockClear();

      const response = await postTunnelSyncRoute(
        request({ trigger_reconcile: true, property_id: invalid })
      );

      expect(response.status, JSON.stringify(invalid)).toBe(400);
      expect(stats.selects.inventory_properties || 0, JSON.stringify(invalid)).toBe(0);
      expect(stats.selects.contacts || 0).toBe(0);
      expect(recalcMock).not.toHaveBeenCalled();
    }
  });

  it('reconciliação cirúrgica válida responde 200, lê 1 linha e não higieniza contatos', async () => {
    const { db, stats, tables } = createDb(baseSeed());
    pushMocks.supabaseAdmin.mockReturnValue(db);

    const response = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: `  ${rawId}  ` })
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.action).toBe('reconciled');
    expect(body.mode).toBe('property');
    expect(body.reconcileStats.inventoryRowsRead).toBe(1);
    expect(body.reconcileStats.upsertedProjections).toBe(1);
    expect(stats.selects.inventory_properties).toBe(1);
    expect(stats.selects.contacts || 0).toBe(0);
    expect(stats.eqCalls).toContainEqual({
      table: 'inventory_properties',
      column: 'property_id',
      value: rawId,
    });
    expect(stats.eqCalls).toContainEqual({
      table: 'inventory_properties',
      column: 'account_id',
      value: otherAccountId,
    });
    expect(stats.eqCalls).toContainEqual({
      table: 'property_match_projections',
      column: 'account_id',
      value: accountId,
    });
    expect(stats.eqCalls).toContainEqual({
      table: 'property_match_projections',
      column: 'property_id',
      value: uuid,
    });
    expect(tables.property_match_projections.some((row) => row.property_id === uuid)).toBe(true);
  });

  it('R3: erro no inventário responde 503 sem vazar erro e retry imediato executa', async () => {
    const failing = createDb(baseSeed(), {
      failSelects: { inventory_properties: new Error('detalhe-interno-secreto') },
    });
    pushMocks.supabaseAdmin.mockReturnValue(failing.db);

    const first = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const firstBody = await first.json();
    const firstText = JSON.stringify(firstBody);

    expect(first.status).toBe(503);
    expect(firstBody.success).toBe(false);
    expect(firstBody.action).toBe('reconcile_partial');
    expect(firstBody.mode).toBe('property');
    expect(firstBody.reconcileStats.partial).toBe(true);
    expect(firstText).not.toContain('detalhe-interno-secreto');
    expect(firstText).not.toContain('property_data');

    // Retry imediato: a falha parcial não pode ter entrado no dedup (R6).
    const healthy = createDb(baseSeed());
    pushMocks.supabaseAdmin.mockReturnValue(healthy.db);
    const retry = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const retryBody = await retry.json();
    expect(retry.status).toBe(200);
    expect(retryBody.reconcileStats.executed).toBe(true);
    expect(healthy.stats.selects.inventory_properties).toBe(1);
  });

  it('R3: erro nas projeções responde 503 com payload seguro', async () => {
    const failing = createDb(baseSeed(), {
      failSelects: { property_match_projections: new Error('proj-boom-secreto') },
    });
    pushMocks.supabaseAdmin.mockReturnValue(failing.db);

    const response = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.action).toBe('reconcile_partial');
    expect(body.reconcileStats.partial).toBe(true);
    expect(JSON.stringify(body)).not.toContain('proj-boom-secreto');
  });

  it('R1: falha de escrita (upsert) responde 503 seguro e retry imediato retorna 200', async () => {
    const failing = createDb(baseSeed({ property_match_projections: [] }), {
      failWrites: { 'property_match_projections.upsert': new Error('write-secret-msg') },
    });
    pushMocks.supabaseAdmin.mockReturnValue(failing.db);

    const first = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const firstBody = await first.json();
    const firstText = JSON.stringify(firstBody);

    expect(first.status).toBe(503);
    expect(firstBody.action).toBe('reconcile_partial');
    expect(firstBody.reconcileStats.partial).toBe(true);
    expect(firstBody.reconcileStats.upsertedProjections).toBe(0);
    expect(firstText).not.toContain('write-secret-msg');

    const healthy = createDb(baseSeed({ property_match_projections: [] }));
    pushMocks.supabaseAdmin.mockReturnValue(healthy.db);
    const retry = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const retryBody = await retry.json();
    expect(retry.status).toBe(200);
    expect(retryBody.reconcileStats.upsertedProjections).toBe(1);
  });

  it('R2: falha de tombstones responde 503 e não desativa projeção ativa', async () => {
    const failing = createDb(
      baseSeed({
        property_match_projections: [projectionFor(alphaInv)],
        deleted_match_properties: [{ account_id: accountId, property_id: uuid }],
      }),
      { throwSelects: { deleted_match_properties: new Error('tomb-route-secret') } }
    );
    pushMocks.supabaseAdmin.mockReturnValue(failing.db);

    const response = await postTunnelSyncRoute(
      request({ trigger_reconcile: true, property_id: rawId })
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.action).toBe('reconcile_partial');
    expect(JSON.stringify(body)).not.toContain('tomb-route-secret');
    expect(
      failing.tables.property_match_projections.find((row) => row.property_id === uuid)?.status
    ).toBe('ativo');
  });

  it('trigger_reconcile sem property_id mantém o full-sweep e respeita o cooldown', async () => {
    const { db } = createDb(baseSeed());
    pushMocks.supabaseAdmin.mockReturnValue(db);
    resetInventoryReconcileWatermark(accountId);

    const first = await postTunnelSyncRoute(request({ trigger_reconcile: true }));
    const firstBody = await first.json();
    expect(first.status).toBe(200);
    expect(firstBody.mode).toBe('full');
    expect(firstBody.reconcileStats.executed).toBe(true);

    const second = await postTunnelSyncRoute(request({ trigger_reconcile: true }));
    const secondBody = await second.json();
    expect(second.status).toBe(200);
    expect(secondBody.reconcileStats.executed).toBe(false);
  });
});

describe('validateReconcilePropertyId', () => {
  it('aceita UUID, dev-<hex> e chaves externas com pontuação segura', () => {
    expect(validateReconcilePropertyId(uuid)).toBe(uuid);
    expect(validateReconcilePropertyId('  dev-c7a289bfd98a050a  ')).toBe('dev-c7a289bfd98a050a');
    expect(validateReconcilePropertyId('imovel:123.abc_-X')).toBe('imovel:123.abc_-X');
  });

  it('rejeita vazio, tipos não-string, tamanho acima de 128 e metacaracteres PostgREST', () => {
    for (const invalid of ['', '   ', 123, null, undefined, {}, 'a'.repeat(129), 'x,y', 'x)y', 'x(y', 'x*y', 'x y', 'x/y', 'x\\y', "x'y"]) {
      expect(validateReconcilePropertyId(invalid), String(invalid)).toBeNull();
    }
  });
});

describe('Samá Hills em acompanhamento', () => {
  for (const mode of ['individual','completo']) {
    it('desativa a projeção antiga sem recalcular no modo '+mode, async () => {
      const id = 'dev-386a5440ead832f5';
      const pid = ensurePropertyUuid(id);
      expect(pid).toBe('0418c9bf-0000-426c-a1b2-c3d4e5f60000');
      const row = invRow(id,{commercial_mode:'informativo',price:301372});
      const stale = projectionFor(invRow(id,{}));
      const {db,tables} = createDb(baseSeed({
        inventory_properties:[row,betaInv], property_match_projections:[stale,projectionFor(betaInv)],
        lead_property_matches:[{id:'pendente',account_id:accountId,property_id:pid,match_status:'novo'},{id:'hist',account_id:accountId,property_id:pid,match_status:'enviado'}],
      }));
      await reconcileInventoryWithProjections(db,accountId,mode==='individual'?{rawPropertyId:id}:{force:true});
      expect(tables.property_match_projections.find(p=>p.property_id===pid)?.status).toBe('inativo');
      expect(tables.lead_property_matches.some(m=>m.id==='hist')).toBe(true);
      expect(tables.lead_property_matches.find(m=>m.id==='pendente')?.match_status).toBe('pausado');
      expect(recalcCalls().some(call=>call.propertyId===pid)).toBe(false);
    });
  }
});

// Integração opcional entre os dois checkouts. A rede é substituída pela rota local.
describe.skipIf(!process.env.LIVVY_TEST_CHECKOUT)('Lotes da Livvy pela rota do WACRM', () => {
  it.each([3, 200])('reconcilia %i fichas e absorve notificações repetidas', async size => {
    const { pathToFileURL } = await import('node:url');
    const { resolve } = await import('node:path');
    const path = resolve(process.env.LIVVY_TEST_CHECKOUT!, 'api/_shared/match-tunnel-notify.js');
    const { triggerWacrmMatchReconcile } = await import(/* @vite-ignore */ pathToFileURL(path).href);
    const statuses = ['Ativo','Reservada','vendido','informativo','esgotado'];
    const inventory = Array.from({length:size}, (_, i) => {
      const status = statuses[i % statuses.length];
      return invRow('dev-lote-' + i, {
        status,
        ...(status === 'informativo' ? {commercial_mode:status} : {}),
        oferta_esgotada: status === 'esgotado',
      });
    });
    const { db, tables, stats } = createDb({inventory_properties:inventory});
    pushMocks.supabaseAdmin.mockReturnValue(db);
    vi.stubEnv('WACRM_URL', 'http://wacrm.test');
    vi.stubEnv('WACRM_OPERATIONAL_ACCOUNT_ID', accountId);
    vi.stubEnv('TUNNEL_API_KEY', 'lote-teste-local');
    const transport = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('http://wacrm.test/api/tunnel/v1/properties/sync');
      return postTunnelSyncRoute(new Request(url, init));
    });
    vi.stubGlobal('fetch', transport);
    try {
      for (let offset=0; offset<size; offset+=8) {
        const batch = inventory.slice(offset,offset+8);
        const results = await Promise.all(batch.flatMap(row =>
          [triggerWacrmMatchReconcile(row.property_id),triggerWacrmMatchReconcile(row.property_id)]));
        expect(results.every(result => result.sent)).toBe(true);
      }
      expect(stats.selects.inventory_properties).toBe(size);
      for (const [i,row] of inventory.entries()) {
        const projection = tables.property_match_projections.find(
          p => p.property_id === ensurePropertyUuid(String(row.property_id)));
        if (statuses[i%5] === 'informativo') expect(projection).toBeUndefined();
        else expect(projection?.status).toBe(i%5===0?'ativo':'inativo');
      }
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
