import type { SupabaseClient } from '@supabase/supabase-js';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { decrypt } from './encryption';

const META_API_VERSION = 'v21.0';
export type SendQualifiedLeadResult =
  | { sent: true; qualifiedAt: string | null; duplicate?: boolean }
  | {
      sent: false;
      reason:
        | 'no_ctwa_clid'
        | 'capi_not_configured'
        | 'graph_api_error'
        | 'not_ready'
        | 'persistence_error';
      detail?: string;
    };

export interface SendQualifiedLeadOptions {
  testEventCode?: string;
  manual?: boolean;
}

const storageError = (): SendQualifiedLeadResult => {
  console.error('[QualifiedLead] persistence_error');
  return {
    sent: false,
    reason: 'persistence_error',
    detail:
      'Falha ao registrar o estado. Verifique o histórico antes de repetir.',
  };
};

// A successful HTTP request is not a receipt, and a receipt is not attribution.
// https://developers.facebook.com/documentation/ads-commerce/conversions-api/business-messaging
export async function sendQualifiedLeadEvent(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  options?: SendQualifiedLeadOptions
): Promise<SendQualifiedLeadResult> {
  // In manual mode verify the caller can see this conversation under RLS
  // before reading credentials or reserving a job as service_role.
  const { data: conversation, error } = await db
    .from('conversations')
    .select('ctwa_referral,meta_capi_qualified_at')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .maybeSingle();
  if (error) return storageError();
  const clid = conversation?.ctwa_referral?.ctwa_clid;
  if (!conversation || typeof clid !== 'string' || !clid.trim())
    return { sent: false, reason: 'no_ctwa_clid' };
  const test = options?.testEventCode;
  if (!test && conversation.meta_capi_qualified_at) {
    console.info('[QualifiedLead] duplicate_suppressed', conversationId);
    return {
      sent: true,
      duplicate: true,
      qualifiedAt: conversation.meta_capi_qualified_at,
    };
  }
  const admin = options?.manual ? supabaseAdmin() : db;
  const { data: cfg, error: cfgError } = await admin
    .from('whatsapp_config')
    .select('access_token,waba_id,meta_capi_dataset_id')
    .eq('account_id', accountId)
    .maybeSingle();
  if (cfgError) return storageError();
  const dataset = cfg?.meta_capi_dataset_id;
  const configured = !!(cfg?.access_token && dataset && cfg.waba_id);
  const { data: job, error: claimError } = test
    ? { data: null, error: null }
    : await admin.rpc('claim_qualified_lead', {
        p_account: accountId,
        p_conversation: conversationId,
        p_manual: !!options?.manual,
        p_dataset: dataset || null,
      });
  if (claimError) return storageError();
  if (job?.already)
    return { sent: true, duplicate: true, qualifiedAt: job.already };
  if (!test && !job?.lease)
    return {
      sent: false,
      reason: 'not_ready',
      detail:
        'Envio bloqueado. Confira o estado da qualificação antes de repetir.',
    };

  async function finish(
    state: string,
    detail: string,
    trace: string | null = null
  ): Promise<SendQualifiedLeadResult> {
    let qualifiedAt = null;
    if (!test) {
      const { data, error } = await admin.rpc('finish_qualified_lead', {
        p_conversation: conversationId,
        p_lease: job.lease,
        p_state: state,
        p_detail: detail,
        p_trace: trace,
      });
      if (error || data?.state !== state) return storageError();
      qualifiedAt = data.accepted_at;
      console.info(
        '[QualifiedLead]',
        conversationId,
        job.origin,
        job.attempts,
        state,
        detail
      );
      if (state === 'accepted' && !qualifiedAt) return storageError();
    }
    if (state === 'accepted') return { sent: true, qualifiedAt };
    if (state === 'unconfigured')
      return { sent: false, reason: 'capi_not_configured' };
    return {
      sent: false,
      reason: 'graph_api_error',
      detail:
        state === 'pending'
          ? 'Falha transitória. Nova tentativa agendada.'
          : state === 'uncertain'
            ? 'Recebimento incerto. Reenvio automático suspenso para evitar duplicidade.'
            : 'A Meta não confirmou o recebimento (' + detail + ').',
    };
  }

  if (!configured) return finish('unconfigured', 'missing_config');
  let token: string;
  try {
    token = decrypt(cfg.access_token);
  } catch {
    return finish('unconfigured', 'token_unavailable');
  }
  const id = (test ? 'test-' : '') + 'qualified-lead:' + conversationId;
  const time = Math.floor(
    (test ? Date.now() : Date.parse(job.occurred_at)) / 1000
  );
  const body = JSON.stringify({
    data: [
      {
        event_name: 'QualifiedLead',
        event_id: id,
        event_time: time,
        action_source: 'business_messaging',
        messaging_channel: 'whatsapp',
        user_data: {
          whatsapp_business_account_id: cfg.waba_id,
          ctwa_clid: clid,
        },
      },
    ],
    ...(test ? { test_event_code: test } : {}),
  });
  let res: Response;
  try {
    res = await fetch(
      'https://graph.facebook.com/' +
        META_API_VERSION +
        '/' +
        dataset +
        '/events',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
        },
        body,
        signal: AbortSignal.timeout(8000),
      }
    );
  } catch (err) {
    const cause = (err as { cause?: { code?: string } })?.cause?.code;
    const beforeSend = [
      'EAI_AGAIN',
      'ENOTFOUND',
      'ECONNREFUSED',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(cause ?? '');
    if (!beforeSend) return finish('uncertain', 'network');
    return finish(
      !test && job.attempts < 4 ? 'pending' : 'rejected',
      'not_connected'
    );
  }
  const json = await res.json().catch(() => null);
  const trace =
    typeof json?.fbtrace_id === 'string' ? json.fbtrace_id.slice(0, 100) : null;
  if (res.ok && !json?.error && json?.events_received === 1)
    return finish('accepted', 'received_1', trace);
  const detail =
    'HTTP ' +
    res.status +
    (Number.isInteger(json?.error?.code) ? ' code ' + json.error.code : '');
  if (res.ok && !json?.error && json?.events_received !== 0)
    return finish('uncertain', detail, trace);
  if (res.status >= 500 && !json?.error)
    return finish('uncertain', detail, trace);
  const retry =
    res.status === 429 ||
    json?.error?.is_transient === true ||
    res.status >= 500;
  return finish(
    !test && retry && job.attempts < 4 ? 'pending' : 'rejected',
    detail,
    trace
  );
}

export async function recoverQualifiedLeads(db: SupabaseClient) {
  const { data, error } = await db
    .from('qualified_lead_delivery')
    .select('conversation_id,account_id')
    .lte('due_at', new Date().toISOString())
    .order('due_at')
    .limit(3);
  if (error) throw new Error('qualification queue read');
  await Promise.all(
    (data ?? []).map((row) =>
      sendQualifiedLeadEvent(db, row.account_id, row.conversation_id)
    )
  );
}
