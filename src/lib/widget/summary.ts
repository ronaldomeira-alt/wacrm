// ============================================================
// Widget WACRM — indicadores agregados, sem PII.
//
// Fonte única dos números exibidos no widget Scriptable:
//   - leads_today / weekly_leads: public.contacts.created_at
//     (America/Fortaleza), com os mesmos filtros comerciais usados
//     no diagnóstico do projeto.
//   - pending_human: conversations.ai_transfer_status = 'pending_human',
//     deduplicado por contact_id e sem filtro de data.
//
// Toda a regra de contagem é pura e determinística para ser testada
// sem tocar na base comercial. A rota apenas executa duas leituras
// enxutas e delega o cálculo para summarizeWidgetRows().
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

export const WIDGET_TIMEZONE = 'America/Fortaleza';
const FORTALEZA_OFFSET_MS = -3 * 60 * 60 * 1000;

const WEEKDAY_LABELS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

const TEST_LEAD_NAME_RE = /^(teste|test|sandbox|homolog)\b/i;

export interface WidgetContactRow {
  id?: string | null;
  account_id?: string | null;
  phone?: string | null;
  phone_normalized?: string | null;
  name?: string | null;
  created_at?: string | null;
  is_personal_whatsapp?: boolean | null;
  blocked_at?: string | null;
}

export interface WidgetPendingContact {
  id?: string | null;
  account_id?: string | null;
  is_personal_whatsapp?: boolean | null;
  blocked_at?: string | null;
}

export interface WidgetPendingConversationRow {
  contact_id?: string | null;
  ai_transfer_status?: string | null;
  unread_count?: number | null;
  ai_transfer_at?: string | null;
  notifications_read_at?: string | null;
  updated_at?: string | null;
  // Alguns formatos de resposta/consulta podem trazer o relacionamento
  // como objeto (many-to-one) ou array; o helper abaixo aceita ambos.
  contact?: WidgetPendingContact | WidgetPendingContact[] | null;
  contacts?: WidgetPendingContact | WidgetPendingContact[] | null;
}

export interface WidgetSummaryPayload {
  leads_today: number;
  pending_human: number;
  weekly_leads: Array<number | null>;
  current_weekday: number;
  current_weekday_label: string;
  reference_date: string;
  week_start_date: string;
  week_end_date: string;
  timezone: string;
  fetched_at: string;
}

export interface WidgetWeekContext {
  referenceDate: string;
  currentWeekday: number;
  currentWeekdayLabel: string;
  weekStartDate: string;
  weekEndDate: string;
  nextWeekStartDate: string;
  weekStartUtc: string;
  nextWeekStartUtc: string;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatUtcDate(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(
    date.getUTCDate()
  )}`;
}

export function getFortalezaDateParts(now: Date = new Date()): {
  dateStr: string;
  weekday: number;
} {
  // America/Fortaleza é UTC-03:00 fixo (sem horário de verão).
  const shifted = new Date(now.getTime() + FORTALEZA_OFFSET_MS);
  return {
    dateStr: formatUtcDate(shifted),
    weekday: shifted.getUTCDay(),
  };
}

export function addDateDays(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split('-').map(Number);
  const base = Date.UTC(year, month - 1, day);
  return formatUtcDate(new Date(base + days * 86_400_000));
}

export function localDateStrToWeekday(dateStr: string): number {
  const [year, month, day] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function fortalezaMidnightUtcIso(dateStr: string): string {
  return new Date(`${dateStr}T00:00:00.000-03:00`).toISOString();
}

export function getWidgetWeekContext(
  now: Date = new Date()
): WidgetWeekContext {
  const { dateStr, weekday } = getFortalezaDateParts(now);
  const weekStartDate = addDateDays(dateStr, -weekday);
  const weekEndDate = addDateDays(weekStartDate, 6);
  const nextWeekStartDate = addDateDays(weekStartDate, 7);

  return {
    referenceDate: dateStr,
    currentWeekday: weekday,
    currentWeekdayLabel: WEEKDAY_LABELS[weekday],
    weekStartDate,
    weekEndDate,
    nextWeekStartDate,
    weekStartUtc: fortalezaMidnightUtcIso(weekStartDate),
    nextWeekStartUtc: fortalezaMidnightUtcIso(nextWeekStartDate),
  };
}

export function isTestLeadName(name: string | null | undefined): boolean {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  return trimmed.length > 0 && TEST_LEAD_NAME_RE.test(trimmed);
}

function isCommercialContact(
  row: WidgetContactRow,
  accountId: string
): boolean {
  if (
    row.account_id !== undefined &&
    row.account_id !== null &&
    row.account_id !== accountId
  ) {
    return false;
  }
  if (row.is_personal_whatsapp === true) return false;
  if (row.blocked_at !== null && row.blocked_at !== undefined) return false;
  if (isTestLeadName(row.name)) return false;
  return true;
}

function leadDedupeKey(row: WidgetContactRow): string {
  const raw = row.phone_normalized || row.phone || row.id || '';
  return String(raw).trim().toLowerCase();
}

function pendingContactFromRow(
  row: WidgetPendingConversationRow
): WidgetPendingContact | null {
  const raw = row.contact !== undefined ? row.contact : row.contacts;
  if (Array.isArray(raw)) return raw[0] ?? null;
  return raw ?? null;
}

export function summarizeWidgetRows(
  contactRows: WidgetContactRow[],
  pendingRows: WidgetPendingConversationRow[],
  accountId: string,
  now: Date = new Date()
): WidgetSummaryPayload {
  const ctx = getWidgetWeekContext(now);
  const weekStartMs = Date.parse(ctx.weekStartUtc);
  const nextWeekStartMs = Date.parse(ctx.nextWeekStartUtc);
  const counts = [0, 0, 0, 0, 0, 0, 0];

  // Ordena por entrada para que uma eventual duplicidade seja atribuída
  // ao registro mais antigo da semana, de forma determinística.
  const orderedContacts = contactRows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const aTime = Date.parse(a.row.created_at || '');
      const bTime = Date.parse(b.row.created_at || '');
      const safeA = Number.isFinite(aTime) ? aTime : Number.POSITIVE_INFINITY;
      const safeB = Number.isFinite(bTime) ? bTime : Number.POSITIVE_INFINITY;
      if (safeA !== safeB) return safeA - safeB;
      return a.index - b.index;
    })
    .map((entry) => entry.row);

  const seenLeads = new Set<string>();
  for (const row of orderedContacts) {
    if (!isCommercialContact(row, accountId)) continue;
    const createdMs = Date.parse(row.created_at || '');
    if (!Number.isFinite(createdMs)) continue;
    if (createdMs < weekStartMs || createdMs >= nextWeekStartMs) continue;

    const key = leadDedupeKey(row);
    if (!key || seenLeads.has(key)) continue;
    seenLeads.add(key);

    const localDate = getFortalezaDateParts(new Date(createdMs)).dateStr;
    const dayIndex = localDateStrToWeekday(localDate);
    if (dayIndex < 0 || dayIndex > 6) continue;
    counts[dayIndex] += 1;
  }

  const weeklyLeads: Array<number | null> = counts.map((count, dayIndex) =>
    dayIndex <= ctx.currentWeekday ? count : null
  );

  const seenPending = new Set<string>();
  for (const row of pendingRows) {
    if (row.ai_transfer_status !== 'pending_human') continue;
    const contact = pendingContactFromRow(row);
    if (!contact) continue;
    if (
      contact.account_id !== undefined &&
      contact.account_id !== null &&
      contact.account_id !== accountId
    ) {
      continue;
    }
    if (contact.is_personal_whatsapp === true) continue;
    if (contact.blocked_at !== null && contact.blocked_at !== undefined)
      continue;

    const contactId =
      (typeof row.contact_id === 'string' && row.contact_id) ||
      (typeof contact.id === 'string' && contact.id) ||
      '';
    if (!contactId) continue;
    seenPending.add(contactId);
  }

  return {
    leads_today: counts[ctx.currentWeekday],
    pending_human: seenPending.size,
    weekly_leads: weeklyLeads,
    current_weekday: ctx.currentWeekday,
    current_weekday_label: ctx.currentWeekdayLabel,
    reference_date: ctx.referenceDate,
    week_start_date: ctx.weekStartDate,
    week_end_date: ctx.weekEndDate,
    timezone: WIDGET_TIMEZONE,
    fetched_at: now.toISOString(),
  };
}

export async function fetchWidgetSummary(
  db: SupabaseClient,
  accountId: string,
  now: Date = new Date()
): Promise<WidgetSummaryPayload> {
  const ctx = getWidgetWeekContext(now);

  const { data: contactData, error: contactError } = await db
    .from('contacts')
    .select(
      'id, account_id, phone, phone_normalized, name, created_at, is_personal_whatsapp, blocked_at'
    )
    .eq('account_id', accountId)
    .eq('is_personal_whatsapp', false)
    .is('blocked_at', null)
    .gte('created_at', ctx.weekStartUtc)
    .lt('created_at', ctx.nextWeekStartUtc);

  if (contactError) {
    throw new Error('WIDGET_CONTACTS_QUERY_FAILED');
  }

  const { data: pendingData, error: pendingError } = await db
    .from('conversations')
    .select(
      'contact_id, ai_transfer_status, contacts!inner(id, account_id, is_personal_whatsapp, blocked_at)'
    )
    .eq('account_id', accountId)
    .eq('ai_transfer_status', 'pending_human');

  if (pendingError) {
    throw new Error('WIDGET_PENDING_QUERY_FAILED');
  }

  return summarizeWidgetRows(
    (contactData ?? []) as WidgetContactRow[],
    (pendingData ?? []) as unknown as WidgetPendingConversationRow[],
    accountId,
    now
  );
}
