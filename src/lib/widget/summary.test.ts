import { describe, expect, it } from 'vitest';

import {
  addDateDays,
  fetchWidgetSummary,
  getFortalezaDateParts,
  getWidgetWeekContext,
  isTestLeadName,
  summarizeWidgetRows,
  type WidgetContactRow,
  type WidgetPendingConversationRow,
} from './summary';

const ACCOUNT_ID = 'f8d2ae51-e393-4a74-a432-ddab0610837e';

// Domingo, 20/12/2026, 21:32 em America/Fortaleza (-03:00).
const NOW = new Date('2026-12-21T00:32:00.000Z');
// Virada da meia-noite local: 20/12 23:59:59 -> 21/12 00:00:00.
const BEFORE_MIDNIGHT = new Date('2026-12-21T02:59:59.000Z');
const AFTER_MIDNIGHT = new Date('2026-12-21T03:00:00.000Z');
// Virada de sábado 26/12 23:59:59 -> domingo 27/12 00:00:00.
const BEFORE_SUNDAY = new Date('2026-12-27T02:59:59.000Z');
const AFTER_SUNDAY = new Date('2026-12-27T03:00:00.000Z');
// Quarta-feira, 23/12/2026, 12:00 local.
const WEDNESDAY = new Date('2026-12-23T15:00:00.000Z');

function contact(
  id: string,
  createdAt: string,
  overrides: Partial<WidgetContactRow> = {}
): WidgetContactRow {
  return {
    id,
    account_id: ACCOUNT_ID,
    phone: `5583${id}`,
    phone_normalized: `5583${id}`,
    name: `Lead ${id}`,
    created_at: createdAt,
    is_personal_whatsapp: false,
    blocked_at: null,
    ...overrides,
  };
}

function conversation(
  contactId: string,
  status: string | null = 'pending_human',
  overrides: Partial<WidgetPendingConversationRow> = {},
  contactOverrides: Record<string, unknown> = {}
): WidgetPendingConversationRow {
  return {
    contact_id: contactId,
    ai_transfer_status: status,
    contact: {
      id: contactId,
      account_id: ACCOUNT_ID,
      is_personal_whatsapp: false,
      blocked_at: null,
      ...contactOverrides,
    },
    ...overrides,
  };
}

describe('Widget WACRM — regras dos indicadores', () => {
  it('1. novo lead hoje incrementa leads_today e weekly_leads[current_weekday]', () => {
    const empty = summarizeWidgetRows([], [], ACCOUNT_ID, NOW);
    expect(empty.leads_today).toBe(0);
    expect(empty.pending_human).toBe(0);
    expect(empty.weekly_leads).toEqual([0, null, null, null, null, null, null]);
    expect(empty.reference_date).toBe('2026-12-20');
    expect(empty.current_weekday).toBe(0);
    expect(empty.current_weekday_label).toBe('sunday');
    expect(empty.week_start_date).toBe('2026-12-20');
    expect(empty.week_end_date).toBe('2026-12-26');
    expect(empty.timezone).toBe('America/Fortaleza');

    const one = summarizeWidgetRows(
      [contact('1', '2026-12-20T10:00:00-03:00')],
      [],
      ACCOUNT_ID,
      NOW
    );
    expect(one.leads_today).toBe(1);
    expect(one.weekly_leads).toEqual([1, null, null, null, null, null, null]);
    expect(one.weekly_leads[one.current_weekday]).toBe(one.leads_today);
  });

  it('2. mensagens adicionais/duplicidade do mesmo lead não aumentam a contagem', () => {
    const rows = [
      contact('1', '2026-12-20T09:00:00-03:00', {
        phone: '5583999990000',
        phone_normalized: '5583999990000',
      }),
      contact('2', '2026-12-20T10:00:00-03:00', {
        phone: '5583999990000',
        phone_normalized: '5583999990000',
      }),
    ];
    const summary = summarizeWidgetRows(rows, [], ACCOUNT_ID, NOW);
    expect(summary.leads_today).toBe(1);
    expect(summary.weekly_leads).toEqual([
      1,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('3. lead antigo retomando conversa não é contado como novo', () => {
    const rows = [contact('old', '2026-12-19T10:00:00-03:00')];
    const summary = summarizeWidgetRows(rows, [], ACCOUNT_ID, NOW);
    expect(summary.leads_today).toBe(0);
    expect(summary.weekly_leads).toEqual([
      0,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('4. encaminhamento da Clara para atendimento humano incrementa pending_human', () => {
    const summary = summarizeWidgetRows(
      [],
      [conversation('p1')],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(1);
    expect(summary.leads_today).toBe(0);
  });

  it('5. múltiplas notificações/conversas do mesmo contato contam uma única pendência', () => {
    const summary = summarizeWidgetRows(
      [],
      [
        conversation('p1', 'pending_human', { unread_count: 1 }),
        conversation('p1', 'pending_human', { unread_count: 3 }),
      ],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(1);
  });

  it('6. resolução por humano (transferred) ou reativação da Clara (none) reduz pending_human', () => {
    const summary = summarizeWidgetRows(
      [],
      [
        conversation('p1', 'transferred'),
        conversation('p2', 'none'),
        conversation('p3', 'pending_human'),
      ],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(1);

    const resolved = summarizeWidgetRows(
      [],
      [conversation('p1', 'transferred'), conversation('p2', 'none')],
      ACCOUNT_ID,
      NOW
    );
    expect(resolved.pending_human).toBe(0);
  });

  it('7. pendência de dias anteriores permanece em pending_human', () => {
    const summary = summarizeWidgetRows(
      [],
      [
        conversation('p-old', 'pending_human', {
          ai_transfer_at: '2026-12-15T10:00:00-03:00',
          updated_at: '2026-12-15T10:00:00-03:00',
        }),
        conversation('p-today', 'pending_human', {
          ai_transfer_at: '2026-12-20T15:00:00-03:00',
        }),
      ],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(2);
  });

  it('8. leitura de notificação e unread_count zerado não resolvem a pendência', () => {
    const summary = summarizeWidgetRows(
      [],
      [
        conversation('p1', 'pending_human', {
          unread_count: 0,
          notifications_read_at: '2026-12-20T18:00:00-03:00',
        }),
      ],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(1);
  });

  it('9. atendimento normal da Clara (ai_transfer_status = none) não aumenta pending_human', () => {
    const summary = summarizeWidgetRows(
      [],
      [conversation('normal', 'none'), conversation('also-normal', null)],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(0);
  });

  it('10. virada da meia-noite em America/Fortaleza reinicia leads_today e mantém a barra anterior', () => {
    const yesterday = contact('1', '2026-12-20T10:00:00-03:00');
    const before = summarizeWidgetRows(
      [yesterday],
      [],
      ACCOUNT_ID,
      BEFORE_MIDNIGHT
    );
    expect(before.leads_today).toBe(1);
    expect(before.weekly_leads).toEqual([
      1,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);

    const after = summarizeWidgetRows(
      [yesterday],
      [],
      ACCOUNT_ID,
      AFTER_MIDNIGHT
    );
    expect(after.reference_date).toBe('2026-12-21');
    expect(after.current_weekday).toBe(1);
    expect(after.leads_today).toBe(0);
    expect(after.weekly_leads).toEqual([1, 0, null, null, null, null, null]);

    const afterWithNewLead = summarizeWidgetRows(
      [yesterday, contact('2', '2026-12-21T00:01:00-03:00')],
      [],
      ACCOUNT_ID,
      AFTER_MIDNIGHT
    );
    expect(afterWithNewLead.leads_today).toBe(1);
    expect(afterWithNewLead.weekly_leads).toEqual([
      1,
      1,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('11. virada de sábado para domingo reinicia weekly_leads e a semana', () => {
    const sundayLead = contact('sun', '2026-12-20T10:00:00-03:00');
    const saturdayLead = contact('sat', '2026-12-26T12:00:00-03:00');
    const before = summarizeWidgetRows(
      [sundayLead, saturdayLead],
      [],
      ACCOUNT_ID,
      BEFORE_SUNDAY
    );
    expect(before.reference_date).toBe('2026-12-26');
    expect(before.current_weekday).toBe(6);
    expect(before.leads_today).toBe(1);
    expect(before.weekly_leads).toEqual([1, 0, 0, 0, 0, 0, 1]);

    const after = summarizeWidgetRows(
      [sundayLead, saturdayLead],
      [],
      ACCOUNT_ID,
      AFTER_SUNDAY
    );
    expect(after.reference_date).toBe('2026-12-27');
    expect(after.current_weekday).toBe(0);
    expect(after.week_start_date).toBe('2026-12-27');
    expect(after.leads_today).toBe(0);
    expect(after.weekly_leads).toEqual([0, null, null, null, null, null, null]);

    const newWeek = summarizeWidgetRows(
      [sundayLead, saturdayLead, contact('new', '2026-12-27T08:00:00-03:00')],
      [],
      ACCOUNT_ID,
      AFTER_SUNDAY
    );
    expect(newWeek.leads_today).toBe(1);
    expect(newWeek.weekly_leads).toEqual([
      1,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('12. dias sem leads permanecem com valor zero no JSON', () => {
    const summary = summarizeWidgetRows(
      [contact('mon', '2026-12-21T09:00:00-03:00')],
      [],
      ACCOUNT_ID,
      WEDNESDAY
    );
    expect(summary.reference_date).toBe('2026-12-23');
    expect(summary.current_weekday).toBe(3);
    expect(summary.leads_today).toBe(0);
    expect(summary.weekly_leads).toEqual([0, 1, 0, 0, null, null, null]);
  });

  it('13. dias futuros são null no JSON e não participam da contagem', () => {
    const summary = summarizeWidgetRows([], [], ACCOUNT_ID, WEDNESDAY);
    expect(summary.weekly_leads.slice(summary.current_weekday + 1)).toEqual([
      null,
      null,
      null,
    ]);
    expect(summary.weekly_leads.slice(0, summary.current_weekday + 1)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('aplica filtros comerciais, anti-teste e isolamento de conta sem descartar arquivados', () => {
    const rows = [
      contact('ok', '2026-12-20T09:00:00-03:00'),
      contact('personal', '2026-12-20T09:10:00-03:00', {
        is_personal_whatsapp: true,
      }),
      contact('blocked', '2026-12-20T09:20:00-03:00', {
        blocked_at: '2026-12-20T09:30:00-03:00',
      }),
      contact('test', '2026-12-20T09:30:00-03:00', { name: 'Teste widget' }),
      contact('sandbox', '2026-12-20T09:40:00-03:00', {
        name: 'Sandbox homologação',
      }),
      contact('other-account', '2026-12-20T09:50:00-03:00', {
        account_id: 'other',
      }),
    ];
    const archived = contact('archived', '2026-12-20T10:00:00-03:00');
    // archived_at não faz parte do filtro nem do select; segue contabilizado.
    (archived as unknown as { archived_at: string }).archived_at =
      '2026-12-20T11:00:00-03:00';
    rows.push(archived);

    const summary = summarizeWidgetRows(rows, [], ACCOUNT_ID, NOW);
    expect(summary.leads_today).toBe(2);
    expect(isTestLeadName('Teste de integração')).toBe(true);
    expect(isTestLeadName('Testemunha')).toBe(false);
    expect(isTestLeadName('Lead comercial')).toBe(false);
  });

  it('pending_human ignora contato pessoal, bloqueado e de outra conta', () => {
    const summary = summarizeWidgetRows(
      [],
      [
        conversation('ok'),
        conversation(
          'blocked',
          'pending_human',
          {},
          {
            blocked_at: '2026-12-15T10:00:00-03:00',
          }
        ),
        conversation(
          'personal',
          'pending_human',
          {},
          {
            is_personal_whatsapp: true,
          }
        ),
        conversation('other', 'pending_human', {}, { account_id: 'other' }),
      ],
      ACCOUNT_ID,
      NOW
    );
    expect(summary.pending_human).toBe(1);
  });

  it('17. snapshot real de 20/12/2026 confere: 9 leads hoje, 3 pendências comerciais', () => {
    const leads = Array.from({ length: 9 }, (_, index) =>
      contact(
        `today-${index}`,
        `2026-12-20T${String(10 + index).padStart(2, '0')}:00:00-03:00`
      )
    );
    const pending = [
      conversation('p1'),
      conversation('p2'),
      conversation('p3'),
      conversation(
        'blocked',
        'pending_human',
        {},
        {
          blocked_at: '2026-12-15T10:00:00-03:00',
        }
      ),
    ];
    const summary = summarizeWidgetRows(leads, pending, ACCOUNT_ID, NOW);
    expect(summary.leads_today).toBe(9);
    expect(summary.pending_human).toBe(3);
    expect(summary.weekly_leads).toEqual([
      9,
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
  });

  it('payload não contém PII, apenas agregados e metadados do período', () => {
    const summary = summarizeWidgetRows(
      [
        contact('1', '2026-12-20T10:00:00-03:00', {
          name: 'Cliente Secreto',
          phone: '5583999990000',
        }),
      ],
      [conversation('p1')],
      ACCOUNT_ID,
      NOW
    );
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain('Cliente Secreto');
    expect(serialized).not.toContain('5583999990000');
    expect(serialized).not.toContain('p1');
    expect(Object.keys(summary).sort()).toEqual([
      'current_weekday',
      'current_weekday_label',
      'fetched_at',
      'leads_today',
      'pending_human',
      'reference_date',
      'timezone',
      'week_end_date',
      'week_start_date',
      'weekly_leads',
    ]);
  });

  it('utilitários de data respeitam America/Fortaleza e semana domingo-sábado', () => {
    expect(getFortalezaDateParts(new Date('2026-12-21T02:59:59.000Z'))).toEqual(
      {
        dateStr: '2026-12-20',
        weekday: 0,
      }
    );
    expect(getFortalezaDateParts(new Date('2026-12-21T03:00:00.000Z'))).toEqual(
      {
        dateStr: '2026-12-21',
        weekday: 1,
      }
    );
    expect(addDateDays('2026-12-20', 6)).toBe('2026-12-26');
    expect(getWidgetWeekContext(AFTER_MIDNIGHT)).toMatchObject({
      referenceDate: '2026-12-21',
      currentWeekday: 1,
      weekStartDate: '2026-12-20',
      weekEndDate: '2026-12-26',
      weekStartUtc: '2026-12-20T03:00:00.000Z',
      nextWeekStartUtc: '2026-12-27T03:00:00.000Z',
    });
  });
});

describe('fetchWidgetSummary — filtros de leitura', () => {
  it('consulta somente a conta, semana local, contatos comerciais e pending_human com join', async () => {
    const calls: Array<{ table: string; op: string; args: unknown[] }> = [];
    const dataByTable: Record<string, unknown[]> = {
      contacts: [contact('1', '2026-12-20T10:00:00-03:00')],
      conversations: [conversation('p1')],
    };

    const db = {
      from(table: string) {
        const builder: Record<string, unknown> = { table };
        for (const op of ['select', 'eq', 'is', 'gte', 'lt']) {
          builder[op] = (...args: unknown[]) => {
            calls.push({ table, op, args });
            return builder;
          };
        }
        builder.then = (
          resolve: (value: unknown) => void,
          reject?: (reason: unknown) => void
        ) =>
          Promise.resolve({ data: dataByTable[table] ?? [], error: null }).then(
            resolve,
            reject
          );
        return builder;
      },
    };

    const summary = await fetchWidgetSummary(db as never, ACCOUNT_ID, NOW);
    expect(summary.leads_today).toBe(1);
    expect(summary.pending_human).toBe(1);

    expect(calls).toContainEqual({
      table: 'contacts',
      op: 'eq',
      args: ['account_id', ACCOUNT_ID],
    });
    expect(calls).toContainEqual({
      table: 'contacts',
      op: 'eq',
      args: ['is_personal_whatsapp', false],
    });
    expect(calls).toContainEqual({
      table: 'contacts',
      op: 'is',
      args: ['blocked_at', null],
    });
    expect(calls).toContainEqual({
      table: 'contacts',
      op: 'gte',
      args: ['created_at', '2026-12-20T03:00:00.000Z'],
    });
    expect(calls).toContainEqual({
      table: 'contacts',
      op: 'lt',
      args: ['created_at', '2026-12-27T03:00:00.000Z'],
    });
    expect(calls).toContainEqual({
      table: 'conversations',
      op: 'eq',
      args: ['ai_transfer_status', 'pending_human'],
    });
    const selectConversations = calls.find(
      (c) => c.table === 'conversations' && c.op === 'select'
    );
    expect(String(selectConversations?.args[0])).toContain('contacts!inner');
  });
});
