import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  buildAccentTolerantIlikePattern,
  dedupeForwardRecipients,
  escapePostgrestIlikeTerm,
  FORWARD_RECENT_SUGGESTIONS_LIMIT,
  FORWARD_SEARCH_RESULTS_LIMIT,
  matchesForwardRecipientQuery,
  normalizeForwardPhoneDigits,
  sortForwardRecipients,
  type ForwardContactRecipient,
} from '@/lib/inbox/forward-recipients'

interface ContactRow {
  id: string
  name: string | null
  phone: string | null
  avatar_url: string | null
  blocked_at?: string | null
}

interface RecentConversationRow {
  id: string
  last_message_at: string | null
  contact: ContactRow | ContactRow[] | null
}

/**
 * GET /api/whatsapp/forward/recipients
 *
 * Two modes backed by the authenticated account's real DB data (never loading
 * the full contacts table into the browser and never subject to PostgREST's
 * 1,000-row silent truncation):
 *
 * - Default (no `q`): up to 50 distinct non-blocked contacts ordered by
 *   `conversations.last_message_at DESC` BEFORE the limit — same source of
 *   truth and recency order as the Inbox.
 * - Search (`q` non-empty): searches across the entire eligible contact base
 *   of the account (name full/partial, case/accent-insensitive, and phone
 *   digits with formatting normalization), hydrates recency only for matched
 *   contacts, and returns up to 50 sorted results.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const { searchParams } = new URL(request.url)
    const rawQuery = (searchParams.get('q') ?? '').trim()
    const currentContactId = (searchParams.get('currentContactId') ?? '').trim() || null

    if (!rawQuery) {
      // Initial suggestions: order by conversations.last_message_at DESC BEFORE
      // applying the limit. Fetch slightly more than 50 (80) so deduplicating
      // multi-conversation contacts still yields up to 50 distinct recipients.
      const { data: recentRows, error: recentError } = await supabase
        .from('conversations')
        .select('id, last_message_at, contact:contacts!inner(id, name, phone, avatar_url, blocked_at)')
        .eq('account_id', accountId)
        .is('contact.blocked_at', null)
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(80)

      if (recentError) {
        return NextResponse.json(
          { error: 'Failed to load recent recipients' },
          { status: 500 },
        )
      }

      const mapped: ForwardContactRecipient[] = []
      for (const row of (recentRows ?? []) as RecentConversationRow[]) {
        const contact = Array.isArray(row.contact) ? row.contact[0] : row.contact
        if (!contact || contact.blocked_at) continue
        mapped.push({
          id: contact.id,
          name: contact.name,
          phone: contact.phone,
          avatar_url: contact.avatar_url,
          conversation: {
            id: row.id,
            last_message_at: row.last_message_at,
          },
        })
      }

      let deduped = dedupeForwardRecipients(mapped).slice(0, FORWARD_RECENT_SUGGESTIONS_LIMIT)

      // Preserve Priority 1 for the active conversation's contact even if it is
      // an older thread outside the top 50 recent conversations.
      if (currentContactId && !deduped.some((c) => c.id === currentContactId)) {
        const { data: currentContact } = await supabase
          .from('contacts')
          .select('id, name, phone, avatar_url, blocked_at')
          .eq('account_id', accountId)
          .eq('id', currentContactId)
          .is('blocked_at', null)
          .maybeSingle()

        if (currentContact) {
          const { data: currentConv } = await supabase
            .from('conversations')
            .select('id, last_message_at')
            .eq('account_id', accountId)
            .eq('contact_id', currentContact.id)
            .order('last_message_at', { ascending: false, nullsFirst: false })
            .limit(1)
            .maybeSingle()

          deduped = [
            {
              id: currentContact.id,
              name: currentContact.name,
              phone: currentContact.phone,
              avatar_url: currentContact.avatar_url,
              conversation: currentConv
                ? { id: currentConv.id, last_message_at: currentConv.last_message_at }
                : null,
            },
            ...deduped.slice(0, FORWARD_RECENT_SUGGESTIONS_LIMIT - 1),
          ]
        }
      }

      const sorted = sortForwardRecipients(deduped, currentContactId)
      return NextResponse.json({
        mode: 'recent',
        recipients: sorted,
        hasMore: false,
      })
    }

    // Global search across ALL eligible contacts in the account
    const orClauses: string[] = []
    const escapedRaw = escapePostgrestIlikeTerm(rawQuery)
    if (escapedRaw) {
      orClauses.push(`name.ilike.%${escapedRaw}%`)
    }

    const accentPattern = buildAccentTolerantIlikePattern(rawQuery)
    if (accentPattern && accentPattern !== escapedRaw.toLowerCase()) {
      orClauses.push(`name.ilike.%${accentPattern}%`)
    }

    const digits = normalizeForwardPhoneDigits(rawQuery)
    if (digits.length >= 2) {
      orClauses.push(`phone.ilike.%${digits}%`)
    }

    if (orClauses.length === 0) {
      return NextResponse.json({
        mode: 'search',
        recipients: [],
        hasMore: false,
      })
    }

    const { data: candidateContacts, error: searchError } = await supabase
      .from('contacts')
      .select('id, name, phone, avatar_url')
      .eq('account_id', accountId)
      .is('blocked_at', null)
      .or(orClauses.join(','))
      .order('updated_at', { ascending: false })
      .limit(200)

    if (searchError) {
      return NextResponse.json(
        { error: 'Failed to search recipients' },
        { status: 500 },
      )
    }

    const exactMatches = ((candidateContacts ?? []) as ContactRow[]).filter((c) =>
      matchesForwardRecipientQuery(c, rawQuery),
    )

    if (exactMatches.length === 0) {
      return NextResponse.json({
        mode: 'search',
        recipients: [],
        hasMore: false,
      })
    }

    // Hydrate latest conversation timestamp ONLY for matched contacts (no full scan)
    const matchedIds = exactMatches.map((c) => c.id)
    const latestConvByContact = new Map<string, { id: string; last_message_at: string | null }>()

    const { data: convRows } = await supabase
      .from('conversations')
      .select('id, contact_id, last_message_at')
      .eq('account_id', accountId)
      .in('contact_id', matchedIds)
      .order('last_message_at', { ascending: false, nullsFirst: false })

    for (const row of (convRows ?? []) as Array<{
      id: string
      contact_id: string
      last_message_at: string | null
    }>) {
      if (!latestConvByContact.has(row.contact_id)) {
        latestConvByContact.set(row.contact_id, {
          id: row.id,
          last_message_at: row.last_message_at,
        })
      }
    }

    const hydrated: ForwardContactRecipient[] = exactMatches.map((c) => ({
      id: c.id,
      name: c.name,
      phone: c.phone,
      avatar_url: c.avatar_url,
      conversation: latestConvByContact.get(c.id) ?? null,
    }))

    const sorted = sortForwardRecipients(dedupeForwardRecipients(hydrated), currentContactId)
    const hasMore = sorted.length > FORWARD_SEARCH_RESULTS_LIMIT

    return NextResponse.json({
      mode: 'search',
      recipients: sorted.slice(0, FORWARD_SEARCH_RESULTS_LIMIT),
      hasMore,
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}
