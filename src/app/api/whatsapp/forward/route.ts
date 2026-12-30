import { createHash } from 'node:crypto'
import { NextResponse } from 'next/server'
import { PutObjectCommand } from '@aws-sdk/client-s3'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'
import {
  sendMessageToConversation,
  SendMessageError,
} from '@/lib/whatsapp/send-message'
import { findOrCreateConversation } from '@/lib/whatsapp/find-or-create-conversation'
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api'
import { decrypt } from '@/lib/whatsapp/encryption'
import { buildR2MediaKey, getR2Bucket, getR2Client, type MediaKind } from '@/lib/storage/r2-client'

// Content types a message can be re-sent as. Excludes 'template' (no
// stable content to copy — Meta requires re-approval per send anyway)
// and 'interactive'/'location' (WhatsApp doesn't support forwarding
// those as a plain resend either; out of scope here).
const FORWARDABLE_TYPES = ['text', 'image', 'video', 'document', 'audio'] as const

/**
 * Forward an existing message to one or more contacts — "Encaminhar" in
 * the message context menu. For each target contact this finds-or-
 * creates their conversation and re-sends the same content through the
 * shared send core, exactly as if the agent had typed/attached it fresh.
 *
 * Inbound media is the one wrinkle: `messages.media_url` for a
 * customer-sent attachment is our own `/api/whatsapp/media/:id` proxy,
 * which requires a signed-in session — Meta's servers can't fetch it to
 * deliver the forward. So inbound media is re-downloaded from Meta and
 * re-uploaded to the chat-media bucket first, giving it a real public
 * URL (the same shape agent-sent media already has). Agent-sent media
 * already lives in that bucket and is reused as-is.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')

    const limit = checkRateLimit(`send:${userId}`, RATE_LIMITS.send)
    if (!limit.success) {
      return rateLimitResponse(limit)
    }

    const body = await request.json()
    const { message_id, contact_ids } = body as {
      message_id?: string
      contact_ids?: string[]
    }

    if (!message_id || !Array.isArray(contact_ids) || contact_ids.length === 0) {
      return NextResponse.json(
        { error: 'message_id and a non-empty contact_ids array are required' },
        { status: 400 },
      )
    }

    // Defensive deduplication so a recipient can never receive duplicate forwards.
    const uniqueContactIds = Array.from(
      new Set(contact_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)),
    )
    if (uniqueContactIds.length === 0) {
      return NextResponse.json(
        { error: 'message_id and a non-empty contact_ids array are required' },
        { status: 400 },
      )
    }

    // Load the source message, scoped to the caller's account via its
    // conversation (mirrors the account check on every other route here
    // rather than relying on RLS alone).
    const { data: message, error: msgError } = await supabase
      .from('messages')
      .select('*, conversation:conversations(account_id)')
      .eq('id', message_id)
      .maybeSingle()

    if (msgError || !message || message.conversation?.account_id !== accountId) {
      return NextResponse.json({ error: 'Message not found' }, { status: 404 })
    }

    if (!(FORWARDABLE_TYPES as readonly string[]).includes(message.content_type)) {
      return NextResponse.json(
        { error: `Messages of type "${message.content_type}" can't be forwarded` },
        { status: 400 },
      )
    }

    // Verify every target contact belongs to this account up front —
    // one bad id shouldn't partially forward to the valid ones.
    const { data: contactRows, error: contactsError } = await supabase
      .from('contacts')
      .select('id')
      .eq('account_id', accountId)
      .in('id', uniqueContactIds)

    if (contactsError) {
      return NextResponse.json({ error: 'Failed to verify contacts' }, { status: 500 })
    }
    const validContactIds = new Set((contactRows ?? []).map((c) => c.id))
    const unknownIds = uniqueContactIds.filter((id) => !validContactIds.has(id))
    if (unknownIds.length > 0) {
      return NextResponse.json(
        { error: `Contact(s) not found: ${unknownIds.join(', ')}` },
        { status: 404 },
      )
    }

    // Resolve a Meta-fetchable media URL once, shared across every
    // target contact below — no need to re-host per recipient.
    let mediaUrl: string | null = message.media_url ?? null
    if (mediaUrl && mediaUrl.startsWith('/api/whatsapp/media/')) {
      const { data: config, error: configError } = await supabase
        .from('whatsapp_config')
        .select('access_token')
        .eq('account_id', accountId)
        .single()
      if (configError || !config) {
        return NextResponse.json(
          { error: 'WhatsApp not configured' },
          { status: 400 },
        )
      }
      const accessToken = decrypt(config.access_token)
      const mediaId = mediaUrl.replace('/api/whatsapp/media/', '')

      try {
        const mediaInfo = await getMediaUrl({ mediaId, accessToken })
        const { buffer, contentType } = await downloadMedia({
          downloadUrl: mediaInfo.url,
          accessToken,
        })
        const ext = contentType.split('/')[1]?.split(';')[0] || 'bin'
        const fileName =
          message.content_type === 'document' && message.content_text
            ? message.content_text
            : `forwarded-${Date.now()}.${ext}`
        // FORWARDABLE_TYPES minus 'text' is exactly the MediaKind union
        // — this branch only ever runs for a media-kind message.
        const kind = message.content_type as MediaKind

        // Same dedup + reference-count bookkeeping as every other R2
        // write (see media_objects' doc comment): re-hosting the exact
        // same bytes twice (e.g. forwarding the same inbound photo to
        // two different contacts) reuses one physical object.
        const sha256 = createHash('sha256').update(buffer).digest('hex')
        const { data: existing } = await supabase
          .from('media_objects')
          .select('id, object_key, status')
          .eq('account_id', accountId)
          .eq('sha256', sha256)
          .eq('visibility', 'private')
          .maybeSingle()

        let objectKey: string
        if (existing?.status === 'completed') {
          await supabase.rpc('increment_media_object_reference', {
            p_object_id: existing.id,
          })
          objectKey = existing.object_key
        } else if (existing?.status === 'pending') {
          return NextResponse.json(
            { error: 'This attachment is mid-upload elsewhere — try again in a moment' },
            { status: 409 },
          )
        } else {
          objectKey = buildR2MediaKey(accountId, kind, fileName)
          const bucket = getR2Bucket()
          const { error: insertErr } = await supabase.from('media_objects').insert({
            account_id: accountId,
            sha256,
            object_key: objectKey,
            bucket,
            visibility: 'private',
            kind,
            content_type: contentType,
            size_bytes: buffer.byteLength,
            status: 'pending',
          })
          if (insertErr) throw new Error(insertErr.message)

          await getR2Client().send(
            new PutObjectCommand({ Bucket: bucket, Key: objectKey, Body: buffer, ContentType: contentType }),
          )

          await supabase
            .from('media_objects')
            .update({ status: 'completed', confirmed_at: new Date().toISOString() })
            .eq('account_id', accountId)
            .eq('object_key', objectKey)
        }
        mediaUrl = objectKey
      } catch (err) {
        console.error('Error re-hosting media for forward:', err)
        return NextResponse.json(
          { error: 'Could not prepare the attachment for forwarding' },
          { status: 500 },
        )
      }
    }

    // Dispatch to each target — independent outcomes, so one contact's
    // failure (e.g. an invalid/unreachable number) doesn't block the rest.
    const results = await Promise.all(
      uniqueContactIds.map(async (contactId) => {
        try {
          const conversationId = await findOrCreateConversation(
            supabase,
            accountId,
            userId,
            contactId,
          )
          if (!conversationId) {
            return { contact_id: contactId, success: false, error: 'Could not open a conversation' }
          }

          await sendMessageToConversation(supabase, accountId, {
            conversationId,
            messageType: message.content_type,
            contentText: message.content_text,
            mediaUrl,
            filename: message.content_type === 'document' ? message.content_text : undefined,
            senderId: userId,
          })
          return { contact_id: contactId, success: true }
        } catch (err) {
          const reason =
            err instanceof SendMessageError
              ? err.message
              : err instanceof Error
                ? err.message
                : 'Unknown error'
          return { contact_id: contactId, success: false, error: reason }
        }
      }),
    )

    return NextResponse.json({ results })
  } catch (error) {
    console.error('Error in WhatsApp forward POST:', error)
    return toErrorResponse(error)
  }
}
