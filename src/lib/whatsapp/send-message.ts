import { containsInformative } from '@/lib/match/offer-guard';
// ============================================================
// Outbound message send — the core that both the dashboard's
// `/api/whatsapp/send` route and the public `/api/v1/messages`
// endpoint call.
//
// Given a conversation and message params, this:
//   1. validates the params for the message type,
//   2. loads the conversation + contact + WhatsApp config,
//   3. sends to Meta (with phone-variant retry + contact auto-fix),
//   4. persists the message + updates the conversation,
//   5. pauses any active Flow run for the contact (agent stepped in).
//
// It is transport-agnostic: it takes a `SupabaseClient` and an
// `accountId` and throws `SendMessageError` on failure. The callers
// own auth, rate-limiting, body parsing, and mapping the error to
// their respective response shapes (internal `{ error }` vs the v1
// envelope). Behaviour is identical to the original inline route —
// this is a straight extraction so the public endpoint can reuse it
// without duplicating ~250 lines of Meta plumbing.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';

import { runAutomationsForTrigger } from '@/lib/automations/engine';
import {
  sendTextMessage,
  sendTemplateMessage,
  sendMediaMessage,
  sendInteractiveButtons,
  sendInteractiveList,
  MetaApiError,
  type MediaKind,
} from '@/lib/whatsapp/meta-api';
import {
  validateInteractivePayload,
  interactivePayloadPreviewText,
  type InteractiveMessagePayload,
} from '@/lib/whatsapp/interactive';
import {
  getConversationSessionStatus,
  validateApprovedTemplateSubmission,
} from '@/lib/whatsapp/session-window';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { maybeActivateCtwaFep } from '@/lib/whatsapp/ctwa-fep';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  sanitizePhoneForMeta,
  isValidE164,
  phoneVariants,
  isRecipientNotAllowedError,
} from '@/lib/whatsapp/phone-utils';
import type { MessageTemplate, TemplateSnapshotProperty } from '@/types';
import { isMessageTemplate } from '@/lib/whatsapp/template-row-guard';
import {
  buildTemplateSnapshot,
  normalizeTemplateSendParams,
} from '@/lib/whatsapp/template-snapshot';
import { generateDocumentPreviewFromUrl, looksLikePdf } from '@/lib/documents/generate-document-preview';
import { resolveMediaUrlForSend } from '@/lib/storage/resolve-media-for-send';
import { logError } from '@/lib/observability/log';
import { transcribeAgentAudioMessage } from '@/lib/ai/transcribe-audio';

/**
 * Structured, greppable log for the `clientRef` idempotency path —
 * server-side counterpart to the client's `[voice-note]` pipeline logging
 * (src/lib/inbox/pending-audio-log.ts), same prefix so a recording can be
 * traced end-to-end across both. `clientRef` currently only ever comes
 * from the voice-note pipeline (pending-audio-sync.ts reuses a recording's
 * durable id across every retry/resume), hence the prefix — should another
 * caller start passing `clientRef` later, this stays accurate since it's
 * describing the mechanism, not literally "audio".
 *
 * Answers, by grepping server logs for "[voice-note]":
 *  - how many retries happened at all (any line here)
 *  - how many were short-circuited by idempotency (status=idempotent-hit)
 *  - which message a retry reused (message_id=…)
 *  - which recording/attempt it traces back to (client_ref=…)
 */
function logIdempotencyEvent(fields: {
  client_ref: string;
  status: 'idempotent-hit' | 'claim-conflict';
  message_id?: string;
  action: string;
}): void {
  const parts = [
    `client_ref=${fields.client_ref}`,
    `status=${fields.status}`,
    fields.message_id ? `message_id=${fields.message_id}` : null,
    `action=${fields.action}`,
  ].filter(Boolean);
  console.log(`[voice-note] ${parts.join(' ')}`);
}

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
export const VALID_MESSAGE_TYPES = [
  'text',
  'template',
  'interactive',
  ...MEDIA_KINDS,
] as const;

/**
 * Typed failure with a machine `code` and a suggested HTTP `status`.
 * Callers map it to their own response shape (`toErrorResponse` for
 * the dashboard route, the v1 envelope for the public endpoint).
 */
export class SendMessageError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'SendMessageError';
    this.code = code;
    this.status = status;
  }
}

export interface SendMessageParams {
  conversationId: string;
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  filename?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
  /** Legacy positional body params (only used if messageParams.body unset). */
  templateParams?: string[];
  /** Structured template params (header/body/buttons). */
  templateMessageParams?: unknown;
  /** Structured payload for `messageType === 'interactive'`. */
  interactivePayload?: InteractiveMessagePayload | null;
  replyToMessageId?: string | null;
  /**
   * The dashboard user sending this message, persisted on `messages.sender_id`
   * so features like the Inbox/Pipeline "last internal responder" indicator
   * can tell Ronaldo's replies from Tatiana's. Omitted by the public v1 API
   * (no dashboard user, an external integration sent it) — sender_id stays
   * null there, same as historic messages sent before this field existed.
   */
  senderId?: string | null;
  /**
   * Stable id from a caller that may retry the same logical send after an
   * ambiguous outcome (timeout/abort doesn't mean Meta wasn't already
   * called) — currently only pending-audio-sync.ts, which reuses a voice
   * note's pending-audio-db.ts record id across every retry/resume of the
   * same recording. When set, a message already persisted with this
   * `client_ref` is returned as-is instead of sending to Meta again. See
   * migration 20260903230000 for the schema + full incident writeup.
   */
  clientRef?: string | null;
  /**
   * Batch/album identifier grouping multiple media items sent in one action.
   */
  albumId?: string | null;
  /** Fixed 0-based position within an album batch */
  albumIndex?: number | null;
  /**
   * R2 key of a small JPEG thumbnail (video messages only, so far) —
   * persisted into `messages.metadata.thumbnail_url` so the preview
   * survives a conversation reload instead of only living in browser
   * memory. See message-thread.tsx's `persistVideoThumbnail` and
   * message-bubble.tsx's poster resolution.
   */
  thumbnailUrl?: string | null;
  /**
   * Optional property associated with a template send (e.g. Follow-up / Match),
   * stored inside `metadata.template_snapshot.property` so history stays intact.
   */
  templateProperty?: TemplateSnapshotProperty | null;
}

export interface SendMessageResult {
  /** Our `messages.id` (the persisted row). */
  messageId: string;
  /** Meta's `wamid` for the delivered message. */
  whatsappMessageId: string;
  /** True when returned via client_ref idempotency deduplication without re-calling Meta. */
  deduplicated?: boolean;
}

/**
 * Send a message in an existing conversation and persist it.
 *
 * `db` may be an RLS-scoped user client (dashboard) or the service-
 * role client (public API) — every query is filtered by `accountId`
 * either way, so tenancy holds regardless of which client is passed.
 */
/**
 * Validate the message-shape params (type, required content, caption
 * cap) independently of any DB state, throwing `SendMessageError` on a
 * bad payload. Exported so a caller can reject a malformed request
 * *before* it finds-or-creates a contact/conversation — otherwise an
 * invalid payload leaves an orphan empty conversation behind. The send
 * core calls this too, so validation can't be skipped.
 */
export function validateSendMessageParams(params: {
  messageType: string;
  contentText?: string | null;
  mediaUrl?: string | null;
  templateName?: string | null;
  interactivePayload?: InteractiveMessagePayload | null;
}): void {
  const { messageType, contentText, mediaUrl, templateName, interactivePayload } =
    params;

  if (!messageType) {
    throw new SendMessageError('bad_request', 'message_type is required', 400);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  if (!(VALID_MESSAGE_TYPES as readonly string[]).includes(messageType)) {
    throw new SendMessageError(
      'bad_request',
      `Unsupported message_type "${messageType}"`,
      400
    );
  }

  if (messageType === 'text' && !contentText) {
    throw new SendMessageError(
      'bad_request',
      'content_text is required for text messages',
      400
    );
  }

  if (messageType === 'template' && !templateName) {
    throw new SendMessageError(
      'bad_request',
      'template_name is required for template messages',
      400
    );
  }

  // Interactive: validate the full structured payload against Meta's
  // limits up front so a bad payload 400s before we touch Meta.
  if (messageType === 'interactive') {
    const result = validateInteractivePayload(interactivePayload);
    if (!result.ok) {
      throw new SendMessageError('bad_request', result.error, 400);
    }
  }

  if (isMediaKind && !mediaUrl) {
    throw new SendMessageError(
      'bad_request',
      `media_url is required for ${messageType} messages`,
      400
    );
  }

  // Meta caps media captions at 1024 chars (audio carries none).
  if (
    isMediaKind &&
    messageType !== 'audio' &&
    typeof contentText === 'string' &&
    contentText.length > 1024
  ) {
    throw new SendMessageError(
      'bad_request',
      'Caption exceeds the 1024-character limit',
      400
    );
  }
}

export async function sendMessageToConversation(
  db: SupabaseClient,
  accountId: string,
  params: SendMessageParams
): Promise<SendMessageResult> {
  const {
    conversationId,
    messageType,
    contentText,
    mediaUrl,
    filename,
    templateName,
    templateLanguage,
    templateParams,
    templateMessageParams,
    interactivePayload,
    replyToMessageId,
    senderId,
    clientRef,
    albumId,
    albumIndex,
    thumbnailUrl,
    templateProperty,
  } = params;

  let metadata: Record<string, unknown> | null = thumbnailUrl
    ? { thumbnail_url: thumbnailUrl }
    : null;
  // `messages.metadata` may not exist yet on every environment this
  // code runs against until its migration has been applied there —
  // rather than let that turn into a hard failure for every message
  // send (audio/video/interactive all pass through this same claim
  // upsert), PostgREST's "unknown column" error is detected here so
  // every metadata-bearing write below can drop the field and retry
  // once instead of throwing. Once the column exists everywhere, this
  // fallback is simply never triggered.
  let metadataColumnMissing = false;
  function isMissingMetadataColumn(error: { code?: string; message?: string } | null): boolean {
    if (!error) return false;
    return (
      error.code === 'PGRST204' ||
      /metadata.*column|column.*metadata/i.test(error.message || '')
    );
  }

  if (!conversationId) {
    throw new SendMessageError(
      'bad_request',
      'conversation_id is required',
      400
    );
  }

  validateSendMessageParams({
    messageType,
    contentText,
    mediaUrl,
    templateName,
    interactivePayload,
  });

  if ((templateProperty || messageType === 'template' || /livvy[.]com[.]br|\/imovel\//i.test(contentText || '')) &&
    await containsInformative(accountId,[templateProperty,templateName,templateParams,templateMessageParams,contentText,mediaUrl])) {
    throw new SendMessageError('bad_request','Oferta comercial não confirmada.',422);
  }

  const isMediaKind = (MEDIA_KINDS as readonly string[]).includes(messageType);

  // Conversation + contact, account-scoped.
  const { data: conversation, error: convError } = await db
    .from('conversations')
    .select('*, contact:contacts(*)')
    .eq('id', conversationId)
    .eq('account_id', accountId)
    .single();

  if (convError || !conversation) {
    throw new SendMessageError('not_found', 'Conversation not found', 404);
  }

  // Enforce WhatsApp 24-hour customer service window server-side for all non-template messages.
  // If the 24-hour window is closed (or expired between preparation and send), block free-text/media/interactive sending.
  if (messageType !== 'template') {
    const sessionStatus = await getConversationSessionStatus(db, conversationId);
    if (!sessionStatus.windowOpen) {
      throw new SendMessageError(
        'session_expired',
        'A janela de atendimento de 24 horas está encerrada. Envie uma mensagem utilizando um template aprovado do WhatsApp.',
        409
      );
    }
  }

  // Idempotency: claim `clientRef` atomically via the DB's UNIQUE
  // constraint (messages_client_ref_unique, migration 20260903230000 +
  // 20260903231500) rather than a plain app-level check-then-insert. A
  // SELECT-then-decide check still leaves a window where two genuinely
  // concurrent requests for the same client_ref — e.g. a client-side
  // timeout firing a retry while the original request's Meta call is
  // still in flight server-side, the exact voice-note double-send
  // incident this exists for — could both pass the check and both call
  // Meta. This upsert either wins the claim (this call proceeds to Meta,
  // owning `claimedMessageId`) or loses it: a loser whose winner already
  // finished gets that result back instead of ever touching Meta; a loser
  // whose winner is still mid-flight is rejected outright (409) rather
  // than risk a duplicate send — pending-audio-sync.ts treats that as an
  // ordinary failed attempt and retries later, by which point the winner
  // has settled.
  const interactiveBody =
    messageType === 'interactive' ? interactivePayload?.body ?? null : null;

  let claimedMessageId: string | null = null;
  if (clientRef) {
    const claimRow = {
      conversation_id: conversationId,
      sender_type: 'agent',
      sender_id: senderId || null,
      content_type: messageType,
      content_text: interactiveBody ?? contentText ?? null,
      media_url: mediaUrl || null,
      status: 'sending',
      client_ref: clientRef,
      album_id: albumId || null,
      album_index: typeof albumIndex === 'number' ? albumIndex : null,
    };

    // Only attempt the metadata-bearing write when there's actually a
    // thumbnail to persist (i.e. never for audio/plain sends) — keeps
    // the common case a single round trip even while the column is
    // still missing on an environment that hasn't run the migration yet.
    let { data: claimed, error: claimError } = metadata
      ? await db
          .from('messages')
          .upsert(
            { ...claimRow, metadata },
            { onConflict: 'client_ref', ignoreDuplicates: true }
          )
          .select('id')
          .maybeSingle()
      : await db
          .from('messages')
          .upsert(claimRow, { onConflict: 'client_ref', ignoreDuplicates: true })
          .select('id')
          .maybeSingle();

    if (metadata && claimError && isMissingMetadataColumn(claimError)) {
      metadataColumnMissing = true;
      ({ data: claimed, error: claimError } = await db
        .from('messages')
        .upsert(claimRow, { onConflict: 'client_ref', ignoreDuplicates: true })
        .select('id')
        .maybeSingle());
    }

    if (claimError) {
      logError('send-message.claim_failed', claimError, { clientRef });
      throw new SendMessageError(
        'db_error',
        `Failed to claim idempotent send: ${claimError.message}`,
        500
      );
    }

    if (claimed) {
      claimedMessageId = claimed.id;
    } else {
      // Lost the race — another request (an earlier attempt, or one that
      // beat us by microseconds) already owns this client_ref.
      const { data: existing } = await db
        .from('messages')
        .select('id, message_id, status')
        .eq('client_ref', clientRef)
        .maybeSingle();

      if (
        (existing?.status === 'sent' ||
          existing?.status === 'delivered' ||
          existing?.status === 'read') &&
        existing.message_id
      ) {
        logIdempotencyEvent({
          client_ref: clientRef,
          status: 'idempotent-hit',
          message_id: existing.id,
          action: 'returned_existing_message',
        });
        return {
          messageId: existing.id,
          whatsappMessageId: existing.message_id,
          deduplicated: true,
        };
      }

      if (existing?.status === 'failed') {
        // Explicit retry of a previously failed message: reclaim this row and proceed to send
        const { error: retryError } = await db
          .from('messages')
          .update({
            status: 'sending',
            media_url: mediaUrl || undefined,
            content_text: interactiveBody ?? contentText ?? null,
          })
          .eq('id', existing.id);

        if (retryError) {
          throw new SendMessageError(
            'db_error',
            `Failed to reclaim failed send: ${retryError.message}`,
            500
          );
        }
        claimedMessageId = existing.id;
      } else {
        logIdempotencyEvent({
          client_ref: clientRef,
          status: 'claim-conflict',
          action: 'rejected_in_progress',
        });
        throw new SendMessageError(
          'conflict',
          'A send for this client_ref is already in progress',
          409
        );
      }
    }
  }

  const contact = conversation.contact;
  if (!contact?.phone) {
    throw new SendMessageError(
      'bad_request',
      'Contact phone number not found',
      400
    );
  }

  const sanitizedPhone = sanitizePhoneForMeta(contact.phone);
  if (!isValidE164(sanitizedPhone)) {
    throw new SendMessageError(
      'bad_request',
      'Invalid phone number format',
      400
    );
  }

  // WhatsApp config, account-scoped.
  const { data: config, error: configError } = await db
    .from('whatsapp_config')
    .select('*')
    .eq('account_id', accountId)
    .single();

  if (configError || !config) {
    throw new SendMessageError(
      'whatsapp_not_configured',
      'WhatsApp not configured. Please set up your WhatsApp integration first.',
      400
    );
  }

  const accessToken = decrypt(config.access_token);

  // Self-heal legacy CBC ciphertexts. Fire-and-forget; idempotent.
  if (isLegacyFormat(config.access_token)) {
    void db
      .from('whatsapp_config')
      .update({ access_token: encrypt(accessToken) })
      .eq('id', config.id)
      .then(({ error }: { error: { message: string } | null }) => {
        if (error) {
          console.warn(
            '[send-message] access_token GCM upgrade failed:',
            error.message
          );
        }
      });
  }

  // Resolve the reply target to its Meta message_id. The parent must
  // belong to this same conversation — otherwise a caller could quote
  // messages they can't see by guessing UUIDs.
  let contextMessageId: string | undefined;
  if (replyToMessageId) {
    const { data: parent, error: parentError } = await db
      .from('messages')
      .select('message_id, conversation_id')
      .eq('id', replyToMessageId)
      .eq('conversation_id', conversationId)
      .maybeSingle();

    if (parentError || !parent) {
      throw new SendMessageError(
        'bad_request',
        'reply_to_message_id not found in this conversation',
        400
      );
    }
    if (!parent.message_id) {
      console.warn(
        '[send-message] reply target has no Meta message_id; sending without context'
      );
    } else {
      contextMessageId = parent.message_id;
    }
  }

  // Template row (for header + button components). isMessageTemplate
  // guards against a malformed local row crashing the send-builder.
  let templateRow: MessageTemplate | null = null;
  if (messageType === 'template' && templateName) {
    const { data } = await db
      .from('message_templates')
      .select('*')
      .eq('account_id', accountId)
      .eq('name', templateName)
      .eq('language', templateLanguage || 'en_US')
      .maybeSingle();
    if (data && !isMessageTemplate(data)) {
      throw new SendMessageError(
        'template_malformed',
        'Template row is malformed locally — run "Sync from Meta" in Settings to repair it.',
        500
      );
    }
    templateRow = data ?? null;
    if (templateRow) {
      const structuredParams = templateMessageParams as
        | { body?: string[]; headerText?: string }
        | undefined;
      const bodyVars = structuredParams?.body ?? templateParams ?? [];
      const headerVar = structuredParams?.headerText ?? null;
      const validation = validateApprovedTemplateSubmission(templateRow, bodyVars, headerVar);
      if (!validation.valid) {
        throw new SendMessageError(
          'template_not_approved',
          validation.reason || 'Template não aprovado ou variáveis obrigatórias ausentes.',
          422
        );
      }
    }
  }

  let effectiveContentText: string | null = interactiveBody ?? contentText ?? null;
  if (messageType === 'template' && templateName) {
    const normalizedParams = normalizeTemplateSendParams(
      templateMessageParams,
      templateParams
    );
    if (templateRow) {
      const snapshot = buildTemplateSnapshot({
        template: templateRow,
        params: normalizedParams,
        renderedBodyOverride: contentText,
        property: templateProperty ?? null,
      });
      if (!effectiveContentText || !effectiveContentText.trim()) {
        effectiveContentText = snapshot.body_text;
      }
      metadata = {
        ...(metadata ?? {}),
        template_snapshot: snapshot,
      };
    } else if (templateProperty) {
      metadata = {
        ...(metadata ?? {}),
        template_snapshot: {
          template_name: templateName,
          language: templateLanguage || 'pt_BR',
          body_text: effectiveContentText || '',
          property: templateProperty,
          rendered_at: new Date().toISOString(),
        },
      };
    }
  }

  // `mediaUrl` as persisted/passed in may be an R2 key (private media)
  // or our own permanent public-media URL — neither is directly
  // fetchable by Meta. Resolve once, before the phone-variant retry
  // loop below, so a retry across variants doesn't mint a fresh signed
  // URL per attempt; a legacy Supabase URL or pasted external link
  // passes through unchanged. `messages.media_url` keeps storing the
  // original (unresolved) value — only what's sent to Meta changes.
  const resolvedMediaUrl =
    isMediaKind && mediaUrl ? await resolveMediaUrlForSend(mediaUrl, { accountId }) : mediaUrl;

  const attempt = async (phone: string): Promise<string> => {
    if (messageType === 'template') {
      const result = await sendTemplateMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        templateName: templateName!,
        language: templateLanguage || 'en_US',
        template: templateRow ?? undefined,
        messageParams: templateMessageParams ?? undefined,
        params: templateParams || [],
        contextMessageId,
      });
      return result.messageId;
    }
    if (isMediaKind) {
      const voice =
        messageType === 'audio' &&
        !/\.(mp4|m4a|aac|mp3|webm)(\?|$)/i.test(mediaUrl || resolvedMediaUrl || '');
      const result = await sendMediaMessage({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        kind: messageType as MediaKind,
        link: resolvedMediaUrl!,
        caption: contentText || undefined,
        filename: filename || undefined,
        voice,
        contextMessageId,
      });
      return result.messageId;
    }
    if (messageType === 'interactive') {
      const p = interactivePayload!;
      if (p.kind === 'buttons') {
        const result = await sendInteractiveButtons({
          phoneNumberId: config.phone_number_id,
          accessToken,
          to: phone,
          bodyText: p.body,
          headerText: p.header || undefined,
          footerText: p.footer || undefined,
          buttons: p.buttons,
          contextMessageId,
        });
        return result.messageId;
      }
      const result = await sendInteractiveList({
        phoneNumberId: config.phone_number_id,
        accessToken,
        to: phone,
        bodyText: p.body,
        buttonLabel: p.button_label,
        headerText: p.header || undefined,
        footerText: p.footer || undefined,
        sections: p.sections,
        contextMessageId,
      });
      return result.messageId;
    }
    const result = await sendTextMessage({
      phoneNumberId: config.phone_number_id,
      accessToken,
      to: phone,
      text: contentText!,
      contextMessageId,
    });
    return result.messageId;
  };

  // Send via Meta — retry across phone-number variants if Meta rejects
  // with "recipient not in allowed list"; persist a working variant
  // back to the contact so the next send goes straight through.
  let waMessageId = '';
  let workingPhone = sanitizedPhone;
  try {
    if (claimedMessageId) {
      // Mark pre-Meta dispatch best-effort so /api/whatsapp/send/reconcile can
      // tell pre-dispatch crashes apart from lost-ACK Meta calls.
      try {
        await db
          .from('messages')
          .update({ meta_dispatch_started_at: new Date().toISOString() })
          .eq('id', claimedMessageId);
      } catch {
        // Non-fatal on environments or test mocks lacking meta_dispatch_started_at
      }
    }

    const variants = phoneVariants(sanitizedPhone);
    let lastError: unknown = null;

    for (const variant of variants) {
      try {
        waMessageId = await attempt(variant);
        workingPhone = variant;
        lastError = null;
        break;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (!isRecipientNotAllowedError(message)) {
          throw err;
        }
        lastError = err;
        console.warn(
          `[send-message] variant "${variant}" rejected by Meta, trying next…`
        );
      }
    }

    if (lastError) throw lastError;
  } catch (err) {
    // A real Meta failure (not an ambiguous client timeout) — release the
    // claim row so it doesn't sit at status:'sending' forever, which
    // would permanently reject every future retry of this client_ref as
    // "already in progress" (see the claim-conflict branch above) even
    // though nothing is actually in progress anymore.
    if (claimedMessageId) {
      const { error: releaseError } = await db
        .from('messages')
        .delete()
        .eq('id', claimedMessageId);
      if (releaseError) {
        logError('send-message.claim_release_failed', releaseError, { clientRef });
      }
    }
    const message =
      err instanceof Error ? err.message : 'Unknown Meta API error';
    if (err instanceof MetaApiError) {
      logError('send-message.meta_send_failed', err, {
        httpStatus: err.httpStatus,
        code: err.code,
        errorSubcode: err.errorSubcode,
        type: err.type,
        fbtraceId: err.fbtraceId,
      });
    } else {
      logError('send-message.meta_send_failed', err);
    }
    throw new SendMessageError('meta_error', `Meta API error: ${message}`, 502);
  }

  if (workingPhone !== sanitizedPhone) {
    console.log(
      `[send-message] Auto-corrected contact phone: ${sanitizedPhone} → ${workingPhone}`
    );
    await db
      .from('contacts')
      .update({ phone: workingPhone })
      .eq('id', contact.id);
  }

  // "first_agent_message" trigger: computed BEFORE the insert below so
  // the count doesn't include this very message — same idempotency
  // pattern as `isFirstInboundMessage` in the webhook route. Only
  // counts sender_type='agent' rows, which this function is the sole
  // writer of (automation/flow/AI sends persist as sender_type='bot'),
  // so this can only be true for a genuine agent send, and only once
  // per conversation.
  // A clientRef claim already inserted its own row (status: 'sending')
  // above, before this count runs — exclude it here so it doesn't count
  // itself and make a genuine first agent message look like a second one.
  let priorAgentMessageCountQuery = db
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'agent');
  if (claimedMessageId) {
    priorAgentMessageCountQuery = priorAgentMessageCountQuery.neq('id', claimedMessageId);
  }
  const { count: priorAgentMessageCount } = await priorAgentMessageCountQuery;
  const isFirstAgentMessage = (priorAgentMessageCount ?? 0) === 0;

  // Persist the sent message. Field names MUST match the messages
  // A claimed client_ref already has its row (status: 'sending') from the
  // idempotency claim above — fill it in with an UPDATE rather than
  // inserting a second row, which messages_client_ref_unique would reject
  // anyway. Every other send path (no clientRef) inserts fresh, exactly
  // as before this idempotency work existed.
  const { data: messageRecord, error: msgError } = claimedMessageId
    ? await db
        .from('messages')
        .update({
          content_text: effectiveContentText,
          media_url: mediaUrl || null,
          template_name: templateName || null,
          interactive_payload:
            messageType === 'interactive' ? interactivePayload : null,
          message_id: waMessageId,
          status: 'sent',
          reply_to_message_id: replyToMessageId || null,
          album_id: albumId || null,
          album_index: typeof albumIndex === 'number' ? albumIndex : null,
          // Already know from the claim upsert above whether this column
          // exists on this environment — never re-attempt it here if not,
          // which would otherwise fail the whole update (and thus the
          // whole send) rather than just skip the thumbnail.
          ...(metadata && !metadataColumnMissing ? { metadata } : {}),
        })
        .eq('id', claimedMessageId)
        .select()
        .single()
    : await db
        .from('messages')
        .insert({
          conversation_id: conversationId,
          sender_type: 'agent',
          sender_id: senderId || null,
          content_type: messageType,
          content_text: effectiveContentText,
          media_url: mediaUrl || null,
          template_name: templateName || null,
          interactive_payload:
            messageType === 'interactive' ? interactivePayload : null,
          message_id: waMessageId,
          status: 'sent',
          reply_to_message_id: replyToMessageId || null,
          client_ref: clientRef || null,
          album_id: albumId || null,
          album_index: typeof albumIndex === 'number' ? albumIndex : null,
          // This path never went through the claim upsert (no clientRef),
          // so `metadataColumnMissing` may still be unset — only ever
          // include the key when there's an actual thumbnail to persist,
          // which keeps every ordinary (non-video) send payload free of
          // it entirely rather than risking the whole insert on a column
          // that might not exist yet on this environment.
          ...(metadata ? { metadata } : {}),
        })
        .select()
        .single();

  if (msgError) {
    logError('send-message.insert_failed', msgError);
    throw new SendMessageError(
      'db_error',
      `Message sent to Meta but failed to save to DB: ${msgError.message}`,
      500
    );
  }

  // WhatsApp-style PDF preview (thumbnail + page count + size) for an
  // outbound document. Executed in background via Next.js after()
  // so the message send completes and returns immediately (<1-2s).
  // after() keeps the serverless/node environment alive until preview
  // generation finishes. If invoked outside request context (e.g. tests),
  // falls back to a non-blocking detached promise.
  // generateDocumentPreviewFromUrl owns its own try/catch and never throws.
  if (messageType === 'document' && resolvedMediaUrl && looksLikePdf(null, filename ?? null)) {
    const previewPayload = {
      messageId: messageRecord.id,
      accountId,
      url: resolvedMediaUrl,
    };
    try {
      after(async () => {
        await generateDocumentPreviewFromUrl(previewPayload);
      });
    } catch {
      void generateDocumentPreviewFromUrl(previewPayload).catch((err) => {
        logError('send-message.document_preview_background_failed', err);
      });
    }
  }

  // Fire "first_agent_message" — awaited (not fire-and-forget): this
  // route has no after()-style keep-alive, so a detached dispatch risks
  // being frozen mid-flight once the response is sent (same reasoning
  // as the webhook route's automation dispatch). runAutomationsForTrigger
  // never throws; the .catch is belt-and-braces only.
  if (isFirstAgentMessage) {
    await runAutomationsForTrigger({
      accountId,
      triggerType: 'first_agent_message',
      contactId: contact.id,
      context: {
        message_text: contentText ?? undefined,
        conversation_id: conversationId,
      },
    }).catch((err) => logError('send-message.first_agent_message_dispatch_failed', err));
  }

  // Best-effort — an agent reply is a genuine "empresa responde"
  // event for CTWA leads; see maybeActivateCtwaFep for the activation
  // rule. Never awaited into the response path beyond this call, and
  // its own try/catch means it can't throw.
  void maybeActivateCtwaFep(db, conversationId);

  // First-responder ownership: the conversation's `assigned_agent_id`
  // is what the "last internal responder" color indicator reads (see
  // src/lib/responder-color.ts) — it must stick to whichever agent
  // replies first and never flip when a different teammate replies
  // later. Only set it here when nobody owns the thread yet; a manual
  // transfer (the existing "Atribuir" UI) is the only thing allowed to
  // change it afterward. Guarded by `.is(...)` for the same
  // first-writer-wins race protection as maybeActivateCtwaFep. Wrapped
  // in try/catch — this bookkeeping must never turn an otherwise-
  // successful send (already delivered to Meta) into a 500.
  if (senderId && !conversation.assigned_agent_id) {
    try {
      await db
        .from('conversations')
        .update({ assigned_agent_id: senderId })
        .eq('id', conversationId)
        .is('assigned_agent_id', null);
    } catch (err) {
      logError('send-message.first_responder_assignment_failed', err);
    }
  }

  const lastMessageText =
    messageType === 'interactive'
      ? interactivePayloadPreviewText(interactivePayload!)
      : effectiveContentText || `[${messageType}]`;

  const convPatch: Record<string, unknown> = {
    last_message_text: lastMessageText,
    last_message_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  // Human takeover rule: whenever a human agent sends a message, immediately
  // and permanently disable AI auto-reply on this conversation.
  if (senderId) {
    convPatch.ai_autoreply_disabled = true;
    if (conversation.ai_transfer_status === 'pending_human') {
      convPatch.ai_transfer_status = 'transferred';
    }
  }

  await db
    .from('conversations')
    .update(convPatch)
    .eq('id', conversationId);

  // Pause any active Flow run for this contact — the agent stepping in
  // is the strongest "yield, human is here" signal. Best-effort.
  try {
    const { error: pauseErr } = await supabaseAdmin()
      .from('flow_runs')
      .update({
        status: 'paused_by_agent',
        ended_at: new Date().toISOString(),
        end_reason: 'agent_replied',
      })
      .eq('account_id', accountId)
      .eq('contact_id', contact.id)
      .eq('status', 'active');
    if (pauseErr) {
      logError('send-message.pause_on_agent_send_failed', pauseErr);
    }
  } catch (err) {
    logError('send-message.pause_on_agent_send_threw', err);
  }

  // Fire-and-forget transcription of the corretor's own voice note — same
  // "Clara should learn from Ronaldo/Thatianna's audio too" motivation as
  // the customer-inbound trigger in the webhook, just on the outbound
  // side. Never awaited: this Node process stays alive after the response
  // (Hostinger, not a one-shot serverless function), so the promise runs
  // to completion in the background without delaying the agent's send.
  if (messageType === 'audio' && senderId && mediaUrl) {
    transcribeAgentAudioMessage(supabaseAdmin(), accountId, messageRecord.id, mediaUrl).catch((err) => {
      logError('send-message.agent_audio_transcription_failed', err);
    });
  }

  return { messageId: messageRecord.id, whatsappMessageId: waMessageId };
}
