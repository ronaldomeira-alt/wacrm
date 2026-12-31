"use client";

import { Suspense, useState, useCallback, useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { createClient } from "@/lib/supabase/client";
import {
  CONVERSATION_SELECT,
  hasConversationDetail,
  mergeConversationPages,
  normalizeConversation,
  preserveHydratedDetailFields,
} from "@/lib/inbox/conversations";
import {
  InboxResyncController,
  type ResyncMode,
} from "@/lib/inbox/resync-controller";
import type { Conversation, Message, Contact, ConversationStatus, Profile } from "@/types";
import { applyFirstResponderToConversations } from "@/lib/responder-color";
import { useRealtime } from "@/hooks/use-realtime";
import { useAuth } from "@/hooks/use-auth";
import { ConversationList } from "@/components/inbox/conversation-list";
import { MessageThread, LOCAL_AUDIO_PREFIX } from "@/components/inbox/message-thread";
import { ContactSidebar } from "@/components/inbox/contact-sidebar";
import { DeleteLeadDialog } from "@/components/contacts/delete-lead-dialog";
import { BlockLeadDialog } from "@/components/contacts/block-lead-dialog";
import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { scanAndRetryAllPendingAudio } from "@/lib/inbox/pending-audio-sync";
import {
  migrateLegacyPendingAudioToOutbox,
  pruneConfirmedOutboxEntries,
} from "@/lib/inbox/audio-outbox-db";
import { scanAndRetryOutboxAudio } from "@/lib/inbox/audio-outbox-sync";
import { useAudioFeatureFlags } from "@/lib/inbox/use-audio-feature-flags";
import {
  getCachedMessages,
  setCachedMessages,
  appendCachedMessage,
  updateCachedMessage,
  removeCachedMessage,
  releaseConversationResources,
} from "@/lib/inbox/message-cache";
import { getPlatformProfile } from "@/lib/platform/platform-profile";
import {
  prependOrMoveToTop,
  applyMessageToConversationList,
  applyConversationUpdate,
  mergeHydratedConversation,
} from "@/lib/inbox/conversation-list-reducer";
import { isR2MediaKey } from "@/lib/storage/media-url-kind";
import { prefetchMediaKeys } from "@/lib/inbox/use-resolved-media-src";
import { reconcileOptimisticMessages } from "@/lib/inbox/optimistic-album";
import { resolveDeepLinkConversation } from "@/lib/inbox/deep-link";

// Remembers the agent's show/hide choice for the desktop contact panel
// across reloads and sessions (device-scoped, like the theme prefs).
const CONTACT_PANEL_STORAGE_KEY = "wacrm:inbox:contact-panel-open";

// `useSearchParams` (the `?c=<id>` deep link below) requires a Suspense
// boundary or the production build bails to CSR and errors out. Thin
// wrapper supplies it; the inner component holds all the inbox state.
export default function InboxPage() {
  return (
    <Suspense fallback={null}>
      <InboxPageInner />
    </Suspense>
  );
}

function InboxPageInner() {
  const t = useTranslations("Inbox.page");
  const searchParams = useSearchParams();
  const { user, accountId } = useAuth();
  const audioFlags = useAudioFeatureFlags();
  /**
   * `?c=<id>` deep-link support. Used when landing here from the
   * dashboard's recent-conversations list so the right thread opens
   * automatically instead of showing the empty center panel.
   */
  const deepLinkConvId = searchParams.get("c");
  /**
   * `?filter=unanswered` (Inbox's own "Não respondidas" status option) and
   * `?filter=unread` (dashboard's "Mensagens Não Lidas" card) drill-throughs.
   * Only these two are recognized here — anything else falls back to
   * ConversationList's own default ("all") rather than passing through an
   * arbitrary/invalid value.
   */
  const rawInboxFilter = searchParams.get("filter");
  const initialInboxFilter =
    rawInboxFilter === "unanswered" || rawInboxFilter === "unread"
      ? rawInboxFilter
      : undefined;

  // iOS's native "scroll the focused input into view" behavior, on
  // focusing the composer's textarea, can scroll `<main>` (dashboard-
  // shell.tsx — always `overflow-y-auto`, needed there for pages taller
  // than the viewport) even though this panel's own height already
  // exactly matches `<main>`'s (see the height comment below) and
  // never legitimately needs `<main>` to scroll. That scroll pushes
  // everything up out of view — conversation header included — which
  // is what was reported as the header/composer "flying up" when the
  // keyboard opens (2026-08-07, parte 28). Rather than reacting to that
  // scroll after the fact (tried and reverted before, partes 17-18:
  // fighting a scroll after it happens is unreliable and can itself
  // misbehave), this prevents it outright: `<main>` is genuinely not
  // scrollable while a conversation is open, so there's nothing for
  // iOS to scroll to begin with. Scoped to this page only — `<main>`
  // reverts to its normal scrollable behavior the moment this
  // unmounts, unaffected on every other route (Dashboard, Settings,
  // etc., which do need it for taller content).
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const main = rootRef.current?.closest("main");
    if (!main) return;
    const previousOverflow = main.style.overflowY;
    main.style.overflowY = "hidden";
    return () => {
      main.style.overflowY = previousOverflow;
    };
  }, []);

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversation, setActiveConversation] =
    useState<Conversation | null>(null);
  /**
   * Ref mirror of `activeConversation.id`, read (not the state itself) by
   * `handleNewMessage` below. A multi-file media batch's send chain
   * (MessageComposer → handleSendMedia) deliberately freezes its own
   * `conversation` closure at batch-start — by design, so every file in
   * the batch keeps going to the conversation it was started in even if
   * the agent switches threads mid-batch. That means the specific
   * `onNewMessage` function object such a frozen chain calls is *also*
   * the one captured at batch-start, with whatever `activeConversation`
   * was closed over back then — a plain `[activeConversation]` dependency
   * on handleNewMessage would still read that stale, frozen value. This
   * ref is written on every render instead, so its `.current` is always
   * genuinely up to date at call time regardless of which stale closure
   * is calling in.
   */
  const activeConversationIdRef = useRef<string | null>(null);
  activeConversationIdRef.current = activeConversation?.id ?? null;

  const conversationsRef = useRef<Conversation[]>([]);

  /**
   * Tracks whether a history entry was pushed by this session when opening a conversation
   * from the list, so that the UI back button ("<") knows whether to call window.history.back()
   * or perform a local state reset.
   */
  const hasHistoryEntryRef = useRef<boolean>(false);

  /**
   * Helper to construct URL preserving search params like `filter`
   */
  const buildInboxUrl = useCallback((convId: string | null) => {
    if (typeof window === "undefined") return convId ? `/inbox?c=${convId}` : "/inbox";
    const params = new URLSearchParams(window.location.search);
    if (convId) {
      params.set("c", convId);
    } else {
      params.delete("c");
    }
    const qs = params.toString();
    return qs ? `/inbox?${qs}` : "/inbox";
  }, []);

  const [activeContact, setActiveContact] = useState<Contact | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  // ── Conversation slide transition (visual-only, mobile) ──────────────
  // Controls the WhatsApp-style slide animation when opening/closing a
  // conversation on mobile.  This state is NEVER read by any business
  // logic — it only drives `data-inbox-transition` on the panels
  // container so the CSS keyframes in globals.css can fire.
  const [inboxTransition, setInboxTransition] = useState<
    "idle" | "enter" | "leave"
  >("idle");
  const leaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Whether the viewport qualifies for the slide transition. */
  const shouldAnimateTransition = useCallback(() => {
    if (typeof window === "undefined") return false;
    const isMobile = window.matchMedia("(max-width: 1023px)").matches;
    const noPref = window.matchMedia("(prefers-reduced-motion: no-preference)").matches;
    return isMobile && noPref;
  }, []);

  useEffect(() => {
    if (inboxTransition === "enter") {
      const id = setTimeout(() => {
        setInboxTransition("idle");
      }, 500);
      return () => clearTimeout(id);
    }
  }, [inboxTransition]);

  useEffect(() => {
    return () => {
      if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
    };
  }, []);
  // ── End transition state ─────────────────────────────────────────────
  // Delete-lead confirmation — same shared dialog/entry point as the
  // Pipeline's Kanban card (see AGENTS task). A "lead" is the contact
  // row; deleting it cascades to this conversation + its messages.
  const [deleteLeadTarget, setDeleteLeadTarget] = useState<{
    contactId: string;
    name: string;
  } | null>(null);
  // Block-lead confirmation — same shared-dialog pattern as delete above,
  // but reversible: sets contacts.blocked_at (migration 083) instead of
  // deleting the row. See block-lead-dialog.tsx.
  const [blockLeadTarget, setBlockLeadTarget] = useState<{
    contactId: string;
    name: string;
  } | null>(null);
  const [whatsappConnected, setWhatsappConnected] = useState<boolean | null>(
    null
  );
  /**
   * Controlled resync request (token + mode + optional incremental `since`
   * cursor). Governed by `InboxResyncController` to enforce visibility
   * cooldown, burst coalescing on reconnect, and guaranteed refresh after
   * prolonged inactivity or offline recovery.
   */
  const [resyncRequest, setResyncRequest] = useState<{
    token: number;
    mode: ResyncMode;
    since: string | null;
  }>({ token: 0, mode: "full", since: null });
  const resyncToken = resyncRequest.token;
  const [resyncController] = useState(() => new InboxResyncController());
  const dispatchResync = useCallback((mode: ResyncMode, since: string | null = null) => {
    setResyncRequest((prev) => ({
      token: prev.token + 1,
      mode,
      since,
    }));
  }, []);
  const handleListSynced = useCallback((syncedAtMs: number) => {
    resyncController.markSynced(syncedAtMs);
  }, [resyncController]);

  /**
   * Team profiles (for the Inbox "Atendente" filter and to resolve the
   * responder-indicator color from each loaded conversation's own
   * `assigned_agent_id`). Account-scoped by RLS.
   */
  const [profiles, setProfiles] = useState<Profile[]>([]);

  useEffect(() => {
    const supabase = createClient();
    let cancelled = false;
    (async () => {
      const { data } = await supabase.from("profiles").select("*");
      if (!cancelled && data) setProfiles(data as Profile[]);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Whether the desktop contact sidebar (tags / deals / notes) is shown.
   * Defaults to `false` (collapsed) and is restored from localStorage
   * after mount. We deliberately do NOT read localStorage in the
   * initializer: the server renders with `false`, so reading a stored
   * `true` synchronously would produce a hydration mismatch. The effect
   * below reconciles to the stored value right after mount instead — so
   * a returning agent who had it open still gets it back, just not on
   * the very first paint.
   */
  const [contactPanelOpen, setContactPanelOpen] = useState(false);
  useEffect(() => {
    try {
      const stored = localStorage.getItem(CONTACT_PANEL_STORAGE_KEY);
      if (stored !== null) setContactPanelOpen(stored === "true");
    } catch {
      // localStorage can throw in private-browsing / sandboxed contexts.
    }
  }, []);

  const handleToggleContactPanel = useCallback(() => {
    setContactPanelOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(CONTACT_PANEL_STORAGE_KEY, String(next));
      } catch {
        // Persistence is best-effort; ignore storage failures.
      }
      return next;
    });
  }, []);

  // Fire the deep-link auto-select exactly once per URL — subsequent
  // list refreshes (realtime, manual refetch) must not snap the user
  // back to the deep-linked conversation if they've already clicked
  // elsewhere.
  const autoSelectedForDeepLinkRef = useRef<string | null>(null);

  // Tracks conversations whose hydrate fetch is currently in flight. The
  // conv-INSERT, first-message-INSERT, and deep-link fallback all share
  // this map so concurrent callers await the same single fetch and receive
  // the resolved Conversation | null.
  const hydratingConvPromisesRef = useRef<
    Map<string, Promise<Conversation | null>>
  >(new Map());

  /**
   * Synchronous mirror of the conversation ids currently in `conversations`
   * state. Event handlers need to know "do we already have this conv?"
   * without waiting for a setState updater to run — updaters fire during
   * reconciliation, *after* the synchronous handler code returns, so a
   * `let foundInList = false; setState(p => { foundInList = ...; return ... })`
   * flag reads as `false` in the same tick (this exact bug shipped in #105
   * and caused #106: every incoming message and every status flip fired a
   * redundant DB hydrate, swamping the supabase client and starving the
   * realtime channel). The ref is kept in sync via the effect below.
   */
  const knownConvIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    conversationsRef.current = conversations;
    const next = new Set<string>();
    for (const c of conversations) next.add(c.id);
    knownConvIdsRef.current = next;
  }, [conversations]);

  // Tracks in-flight on-demand detail hydration (`ctwa_referral`,
  // `ai_handoff_summary`, full contact fields) when opening a conversation
  // loaded from the lightweight list projection.
  const hydratingDetailPromisesRef = useRef<
    Map<string, Promise<Conversation | null>>
  >(new Map());

  const hydrateConversationDetail = useCallback(
    (convId: string): Promise<Conversation | null> => {
      const existing = hydratingDetailPromisesRef.current.get(convId);
      if (existing) return existing;

      const promise = (async (): Promise<Conversation | null> => {
        try {
          const supabase = createClient();
          const { data, error } = await supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .eq("id", convId)
            .maybeSingle();
          if (error || !data) {
            if (error) {
              console.error("Failed to hydrate conversation detail:", {
                message: error.message,
                details: error.details,
                hint: error.hint,
                code: error.code,
              });
            }
            return null;
          }
          const fetched = normalizeConversation(data);
          // Update in-place in the list without jumping row order or scroll.
          setConversations((prev) =>
            prev.map((c) =>
              c.id === convId
                ? {
                    ...c,
                    ...fetched,
                    unread_count:
                      activeConversationIdRef.current === convId
                        ? 0
                        : fetched.unread_count,
                  }
                : c,
            ),
          );
          if (activeConversationIdRef.current === convId) {
            setActiveConversation((prev) =>
              prev && prev.id === convId
                ? { ...prev, ...fetched, unread_count: 0 }
                : prev,
            );
            if (fetched.contact) {
              setActiveContact(fetched.contact);
            }
          }
          return fetched;
        } finally {
          hydratingDetailPromisesRef.current.delete(convId);
        }
      })();

      hydratingDetailPromisesRef.current.set(convId, promise);
      return promise;
    },
    [],
  );

  // Pull the conversation row with its `contact` joined and merge it
  // into state. Needed because Supabase Realtime payloads only carry the
  // row's own columns — a brand-new conversation arrives without a
  // contact, which surfaced as "Unknown" names, empty avatars, and
  // (when the conv-INSERT event was delayed past the message-INSERT)
  // conversations stuck on "No messages yet" until the user reloaded.
  // Also self-heals if a realtime event was missed: callers can invoke
  // this whenever they reference a conversation id they don't recognise.
  const hydrateConversation = useCallback(
    (convId: string): Promise<Conversation | null> => {
      const existing = hydratingConvPromisesRef.current.get(convId);
      if (existing) return existing;

      const promise = (async (): Promise<Conversation | null> => {
        try {
          const supabase = createClient();
          const { data, error } = await supabase
            .from("conversations")
            .select(CONVERSATION_SELECT)
            .eq("id", convId)
            .maybeSingle();
          if (error) {
            // Supabase errors have non-enumerable properties — log fields
            // explicitly so the console message isn't just `{}`.
            console.error("Failed to hydrate conversation:", {
              message: error.message,
              details: error.details,
              hint: error.hint,
              code: error.code,
            });
            return null;
          }
          if (!data) return null;
          const fetched = normalizeConversation(data);
          setConversations((prev) =>
            mergeHydratedConversation(prev, fetched, getPlatformProfile())
          );
          return fetched;
        } finally {
          hydratingConvPromisesRef.current.delete(convId);
        }
      })();

      hydratingConvPromisesRef.current.set(convId, promise);
      return promise;
    },
    []
  );

  // Check WhatsApp connection status on mount
  useEffect(() => {
    const checkConnection = async () => {
      const supabase = createClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;

      if (!user) return;

      // whatsapp_config is one-row-per-account post-multi-user, so
      // the previous `.eq('user_id', user.id)` would miss the row
      // for any teammate who didn't personally save the config —
      // the "WhatsApp not connected" banner would show in the
      // shared inbox even though the admin had it configured.
      // Resolve account_id via the profile and query by that.
      const { data: profile } = await supabase
        .from("profiles")
        .select("account_id")
        .eq("user_id", user.id)
        .maybeSingle();
      const accountId = profile?.account_id as string | undefined;
      if (!accountId) {
        setWhatsappConnected(false);
        return;
      }

      const { data } = await supabase
        .from("whatsapp_config")
        .select("status")
        .eq("account_id", accountId)
        .maybeSingle();

      setWhatsappConnected(data?.status === "connected");
    };

    checkConnection();
  }, []);

  // Handle realtime message events
  const handleMessageEvent = useCallback(
    (event: { eventType: string; new: Message; old: Partial<Message> }) => {
      const newMsg = event.new;

      if (event.eventType === "INSERT") {
        // Add to messages if it belongs to active conversation
        appendCachedMessage(newMsg.conversation_id, newMsg);
        if (
          activeConversation &&
          newMsg.conversation_id === activeConversation.id
        ) {
          setMessages((prev) => {
            // Avoid duplicates
            if (prev.some((m) => m.id === newMsg.id)) return prev;
            // A voice note claims its client_ref row (status: 'sending',
            // no media yet) BEFORE Meta is even called — see
            // sendMessageToConversation's idempotency claim — so its
            // realtime INSERT can land while message-thread.tsx's own
            // `local-audio-<id>` optimistic bubble (handleQueuedAudio) is
            // still showing. Skip adding this placeholder rather than
            // showing a second, empty audio bubble; the UPDATE event once
            // the send actually completes reconciles the two (see below).
            if (newMsg.client_ref) {
              const localId = `${LOCAL_AUDIO_PREFIX}${newMsg.client_ref}`;
              if (prev.some((m) => m.id === localId)) {
                if (newMsg.status === "sending") {
                  return prev;
                }
                return prev.map((m) => (m.id === localId ? newMsg : m));
              }
            }

            // In-place reconciliation: matches specific temp item by client_ref,
            // album_id + album_index, or content_type without wiping other items.
            return reconcileOptimisticMessages(prev, newMsg).updatedMessages;
          });
        }

        // Update conversation list preview, order, and first-responder ownership
        // (mirrors server-side `UPDATE ... WHERE assigned_agent_id IS NULL`).
        setConversations((prev) => {
          const res = applyMessageToConversationList(
            prev,
            newMsg,
            activeConversation?.id ?? null,
            getPlatformProfile()
          );
          if (res.needsHydrate) {
            hydrateConversation(newMsg.conversation_id);
          }
          if (newMsg.sender_type === "agent" && newMsg.sender_id) {
            return applyFirstResponderToConversations(
              res.conversations,
              newMsg.conversation_id,
              newMsg.sender_id
            );
          }
          return res.conversations;
        });
        if (
          newMsg.sender_type === "agent" &&
          newMsg.sender_id &&
          activeConversation?.id === newMsg.conversation_id
        ) {
          const senderId = newMsg.sender_id;
          setActiveConversation((prev) =>
            prev && !prev.assigned_agent_id
              ? { ...prev, assigned_agent_id: senderId }
              : prev
          );
        }
      }

      if (event.eventType === "UPDATE") {
        updateCachedMessage(newMsg.conversation_id, newMsg);
        setMessages((prev) => {
          // The send this row belongs to has now completed (Meta call +
          // final content, see sendMessageToConversation) — if the
          // `local-audio-<id>` optimistic bubble is still showing for it,
          // this is the moment to swap it for the real row: a plain
          // id-match (below) can never find it, since the optimistic
          // bubble uses its own local id, not the DB row's.
          if (newMsg.client_ref) {
            const localId = `${LOCAL_AUDIO_PREFIX}${newMsg.client_ref}`;
            if (prev.some((m) => m.id === localId)) {
              return [...prev.filter((m) => m.id !== localId), newMsg];
            }
          }
          // Update message status
          return prev.map((m) => (m.id === newMsg.id ? { ...m, ...newMsg } : m));
        });
      }

      if (event.eventType === "DELETE") {
        // Postgres DELETE payloads only populate `old` — `new` is empty.
        // Covers a message deleted from another tab/agent; the deleting
        // client itself already removed it optimistically.
        const deletedId = event.old?.id;
        if (deletedId) {
          if (activeConversation?.id) {
            removeCachedMessage(activeConversation.id, deletedId);
          }
          setMessages((prev) =>
            prev.filter((m) => {
              if (m.id !== deletedId) return true;
              // Never silently discard a failed message on DELETE (e.g. backend released failed claim row)
              return m.status === "failed";
            })
          );
        }
      }
    },
    [activeConversation, hydrateConversation]
  );

  // Handle realtime conversation events
  const handleConversationEvent = useCallback(
    (event: {
      eventType: string;
      new: Conversation;
      old: Partial<Conversation>;
    }) => {
      const conv = event.new;

      if (event.eventType === "INSERT") {
        if (!knownConvIdsRef.current.has(conv.id)) {
          knownConvIdsRef.current.add(conv.id);
          setConversations((prev) =>
            prependOrMoveToTop(prev, conv, getPlatformProfile())
          );
          hydrateConversation(conv.id);
        }
      }

      if (event.eventType === "UPDATE") {
        setConversations((prev) => {
          const res = applyConversationUpdate(
            prev,
            conv,
            activeConversation?.id ?? null,
            getPlatformProfile()
          );
          if (res.needsHydrate) {
            hydrateConversation(conv.id);
          }
          return res.conversations;
        });

        // Update active conversation if it changed, preserving hydrated
        // detail fields when the realtime payload omits or doesn't include them.
        if (activeConversation && conv.id === activeConversation.id) {
          setActiveConversation((prev) =>
            prev ? preserveHydratedDetailFields(prev, conv) : prev
          );
        }
      }
    },
    [activeConversation, hydrateConversation]
  );

  // Subscribe to realtime. The `isConnected` flag below feeds the
  // reconnect resync: realtime is best-effort and events sent while the
  // WS was disconnected (laptop sleep, network blip, background-tab
  // throttle) are simply lost. We need a way to catch up.
  const { isConnected } = useRealtime({
    channelName: "inbox-realtime",
    onMessageEvent: handleMessageEvent,
    onConversationEvent: handleConversationEvent,
    enabled: true,
  });

  /**
   * Bump `resyncToken` whenever the realtime channel transitions from
   * disconnected → connected *after* the initial connect. The initial
   * connect is covered by the children's on-mount fetches; only later
   * reconnects need a manual refetch to fill the gap.
   *
   * Tracked via a `was-connected` ref rather than a count so that React
   * strict-mode's dev-only effect double-fire doesn't read as a
   * reconnect.
   */
  const wasConnectedRef = useRef(false);
  const initialConnectDoneRef = useRef(false);
  const isConnectedRef = useRef(isConnected);
  useEffect(() => {
    isConnectedRef.current = isConnected;
  }, [isConnected]);

  useEffect(() => {
    if (isConnected && !wasConnectedRef.current) {
      // false → true transition
      if (initialConnectDoneRef.current) {
        const decision = resyncController.evaluateReconnect({
          source: "realtime_reconnect",
        });
        if (decision.shouldResync && decision.mode) {
          dispatchResync(decision.mode, decision.since ?? null);
        }
      } else {
        initialConnectDoneRef.current = true;
      }
    }
    wasConnectedRef.current = isConnected;
  }, [isConnected, dispatchResync, resyncController]);

  /**
   * Controlled visibility and network-online resync (Onda 1 — DEM-049):
   * - Tracks time spent hidden so quick tab switches while realtime stays
   *   connected trigger ZERO redundant queries.
   * - Applies cooldown + incremental `updatedSince` resync on moderate returns.
   * - Guarantees a full resync after prolonged inactivity (>= 5 min) or
   *   network recovery (`online`), coalescing simultaneous burst events.
   */
  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        resyncController.markHidden();
        return;
      }
      if (document.visibilityState === "visible") {
        const decision = resyncController.evaluateVisibilityReturn({
          isRealtimeConnected: isConnectedRef.current,
        });
        if (decision.shouldResync && decision.mode) {
          dispatchResync(decision.mode, decision.since ?? null);
        }
      }
    };

    const onOnline = () => {
      const decision = resyncController.evaluateReconnect({
        source: "network_online",
      });
      if (decision.shouldResync && decision.mode) {
        dispatchResync(decision.mode, decision.since ?? null);
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [dispatchResync, resyncController]);

  // Deselect the active conversation and optionally update the browser URL
  const handleCloseConversation = useCallback(
    (options?: { updateHistory?: boolean }) => {
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
      setActiveConversation(null);
      setActiveContact(null);
      setMessages([]);
      releaseConversationResources();
      autoSelectedForDeepLinkRef.current = null;
      if (options?.updateHistory !== false && typeof window !== "undefined") {
        window.history.replaceState(null, "", buildInboxUrl(null));
      }
    },
    [buildInboxUrl]
  );

  const openDeepLinkedConversation = useCallback(
    (match: Conversation) => {
      autoSelectedForDeepLinkRef.current = match.id;
      setActiveConversation(match);
      setActiveContact(match.contact ?? null);
      const cached = getCachedMessages(match.id);
      setMessages(cached ?? []);
      if (match.unread_count > 0) {
        setConversations((prev) =>
          prev.map((c) =>
            c.id === match.id ? { ...c, unread_count: 0 } : c,
          ),
        );
      }
      if (!hasConversationDetail(match)) {
        void hydrateConversationDetail(match.id);
      }
    },
    [hydrateConversationDetail],
  );

  // Resolve `/inbox?c=<id>` even on mobile/iPhone PWA when the target
  // conversation falls outside the top-50 list or before the list finishes
  // loading. Falls back to hydrating the single conversation via RLS.
  useEffect(() => {
    if (!deepLinkConvId) return;
    if (typeof window !== "undefined") {
      const liveC = new URLSearchParams(window.location.search).get("c");
      if (liveC !== deepLinkConvId) return;
    }

    let cancelled = false;
    void resolveDeepLinkConversation({
      conversationId: deepLinkConvId,
      loadedConversations: conversationsRef.current,
      activeConversationId: activeConversationIdRef.current,
      alreadyResolvedId: autoSelectedForDeepLinkRef.current,
      fetchById: hydrateConversation,
      isStillCurrent: () => {
        if (cancelled) return false;
        if (typeof window !== "undefined") {
          const liveC = new URLSearchParams(window.location.search).get("c");
          if (liveC !== deepLinkConvId) return false;
        }
        const currentActive = activeConversationIdRef.current;
        return !currentActive || currentActive === deepLinkConvId;
      },
    }).then((result) => {
      if (cancelled) return;
      if (
        result.status === "resolved_from_list" ||
        result.status === "resolved_from_fetch"
      ) {
        openDeepLinkedConversation(result.conversation);
      } else if (result.status === "not_found") {
        autoSelectedForDeepLinkRef.current = deepLinkConvId;
      }
    });

    return () => {
      cancelled = true;
    };
  }, [deepLinkConvId, hydrateConversation, openDeepLinkedConversation]);

  // ── Master-Detail History & Popstate synchronization ──────────────────
  // Listens to browser back/forward and native iPhone edge-swipe gestures.
  // When the user navigates back to /inbox, we trigger the slide-out leave
  // animation and clear the active conversation in local state — with ZERO
  // RSC network roundtrips, Suspense fallbacks, or tree remounts.
  useEffect(() => {
    const handlePopState = () => {
      const params = new URLSearchParams(window.location.search);
      const convIdFromUrl = params.get("c");

      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }

      if (!convIdFromUrl) {
        // User navigated back to /inbox list (Safari edge swipe, browser Back, or history.back())
        hasHistoryEntryRef.current = false;
        if (activeConversationIdRef.current) {
          const isIOS = typeof navigator !== "undefined" && /iPad|iPhone|iPod/.test(navigator.userAgent);
          // On iOS WebKit, Safari's native edge-swipe gesture ALREADY visually swiped the screen.
          // Triggering a second 500ms slide animation causes stutter and holds activeConversation
          // alive in memory, creating race conditions if a chat is tapped immediately.
          if (shouldAnimateTransition() && !isIOS) {
            setInboxTransition("leave");
            leaveTimerRef.current = setTimeout(() => {
              handleCloseConversation({ updateHistory: false });
              setInboxTransition("idle");
              leaveTimerRef.current = null;
            }, 300);
          } else {
            handleCloseConversation({ updateHistory: false });
            setInboxTransition("idle");
          }
        }
      } else {
        // User navigated forward or jumped to a specific conversation via history
        if (convIdFromUrl !== activeConversationIdRef.current) {
          const match = conversations.find((c) => c.id === convIdFromUrl);
          if (match) {
            autoSelectedForDeepLinkRef.current = convIdFromUrl;
            setActiveConversation(match);
            setActiveContact(match.contact ?? null);
            const cached = getCachedMessages(match.id);
            setMessages(cached ?? []);
            if (!hasConversationDetail(match)) {
              void hydrateConversationDetail(match.id);
            }
            if (shouldAnimateTransition()) {
              if (leaveTimerRef.current) {
                clearTimeout(leaveTimerRef.current);
                leaveTimerRef.current = null;
              }
              setInboxTransition("enter");
            }
          } else {
            void hydrateConversation(convIdFromUrl).then((hydrated) => {
              if (!hydrated) return;
              const liveC = new URLSearchParams(window.location.search).get("c");
              if (liveC !== convIdFromUrl) return;
              const currentActive = activeConversationIdRef.current;
              if (currentActive && currentActive !== convIdFromUrl) return;
              openDeepLinkedConversation(hydrated);
              if (shouldAnimateTransition()) {
                if (leaveTimerRef.current) {
                  clearTimeout(leaveTimerRef.current);
                  leaveTimerRef.current = null;
                }
                setInboxTransition("enter");
              }
            });
          }
        }
      }
    };

    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [conversations, handleCloseConversation, hydrateConversation, hydrateConversationDetail, openDeepLinkedConversation, shouldAnimateTransition]);

  const handleConversationsLoaded = useCallback(
    (
      loaded: Conversation[],
      options?: { mode?: "replace" | "append" | "delta"; syncedAt?: string | null },
    ) => {
      const mode = options?.mode ?? "replace";
      const profile = getPlatformProfile();
      setConversations((prev) =>
        mergeConversationPages(prev, loaded, {
          mode,
          maxItems: profile.maxInboxLeads,
        }),
      );

      // Keep the currently-open conversation synced with any fresh list fields
      // without dropping already-hydrated detail columns (`ctwa_referral`,
      // `ai_handoff_summary`) or losing the selection.
      const currentActiveId = activeConversationIdRef.current;
      if (currentActiveId) {
        const updatedActive = loaded.find((c) => c.id === currentActiveId);
        if (updatedActive) {
          setActiveConversation((prev) =>
            prev && prev.id === currentActiveId
              ? {
                  ...preserveHydratedDetailFields(prev, updatedActive),
                  unread_count: 0,
                }
              : prev,
          );
          if (updatedActive.contact) {
            setActiveContact((prev) =>
              prev ? { ...prev, ...updatedActive.contact } : updatedActive.contact ?? null,
            );
          }
        }
      }

      // Fast-path: if the initial list already contains `?c=<id>`, select it immediately
      if (
        deepLinkConvId &&
        autoSelectedForDeepLinkRef.current !== deepLinkConvId &&
        loaded.length > 0
      ) {
        if (activeConversation?.id === deepLinkConvId) {
          autoSelectedForDeepLinkRef.current = deepLinkConvId;
          return;
        }
        const match = loaded.find((c) => c.id === deepLinkConvId);
        if (match) {
          openDeepLinkedConversation(match);
        }
      }
    },
    [deepLinkConvId, activeConversation?.id, openDeepLinkedConversation]
  );

  const handleSelectConversation = useCallback(
    (conv: Conversation) => {
      // Re-clicking the already-active conversation is a no-op
      if (activeConversation?.id === conv.id) return;

      // Clear any pending leave timer from a previous back-navigation so it doesn't fire
      // and close this newly selected conversation
      if (leaveTimerRef.current) {
        clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }

      const isFirstOpen = !activeConversation;
      const nextUrl = buildInboxUrl(conv.id);

      if (typeof window !== "undefined") {
        if (isFirstOpen) {
          window.history.pushState({ wacrm_inbox: true, conversationId: conv.id }, "", nextUrl);
          hasHistoryEntryRef.current = true;
        } else {
          window.history.replaceState({ wacrm_inbox: true, conversationId: conv.id }, "", nextUrl);
        }
      }

      setActiveConversation(conv);
      setActiveContact(conv.contact ?? null);
      if (!hasConversationDetail(conv)) {
        void hydrateConversationDetail(conv.id);
      }
      const cached = getCachedMessages(conv.id);
      setMessages(cached ?? []);
      if (cached && cached.length > 0) {
        const r2Keys = cached
          .map((m) => m.media_url)
          .filter((url): url is string => Boolean(url && isR2MediaKey(url)));
        if (r2Keys.length > 0) {
          prefetchMediaKeys(r2Keys);
        }
      }

      // Optimistically clear unread badge for snappy UX
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conv.id && c.unread_count > 0
            ? { ...c, unread_count: 0 }
            : c,
        ),
      );

      autoSelectedForDeepLinkRef.current = conv.id;

      // ── Slide-in transition (mobile only) ──
      if (shouldAnimateTransition()) {
        if (leaveTimerRef.current) {
          clearTimeout(leaveTimerRef.current);
          leaveTimerRef.current = null;
        }
        setInboxTransition("enter");
      }
    },
    [activeConversation, buildInboxUrl, hydrateConversationDetail, shouldAnimateTransition]
  );

  const handleRequestDeleteConversation = useCallback((conv: Conversation) => {
    setDeleteLeadTarget({
      contactId: conv.contact_id,
      name: conv.contact?.name || conv.contact?.phone || t("unknownLead"),
    });
  }, [t]);

  const handleLeadDeleted = useCallback(
    (contactId: string) => {
      setDeleteLeadTarget(null);
      setConversations((prev) => prev.filter((c) => c.contact_id !== contactId));
      if (activeConversation?.contact_id === contactId) {
        hasHistoryEntryRef.current = false;
        setActiveConversation(null);
        setActiveContact(null);
        setMessages([]);
        autoSelectedForDeepLinkRef.current = null;
        if (typeof window !== "undefined") {
          window.history.replaceState(null, "", buildInboxUrl(null));
        }
      }
    },
    [activeConversation, buildInboxUrl]
  );

  const handleRequestBlockConversation = useCallback((conv: Conversation) => {
    setBlockLeadTarget({
      contactId: conv.contact_id,
      name: conv.contact?.name || conv.contact?.phone || t("unknownLead"),
    });
  }, [t]);

  const handleLeadBlocked = useCallback(
    (contactId: string) => {
      setBlockLeadTarget(null);
      setConversations((prev) => prev.filter((c) => c.contact_id !== contactId));
      if (activeConversation?.contact_id === contactId) {
        hasHistoryEntryRef.current = false;
        setActiveConversation(null);
        setActiveContact(null);
        setMessages([]);
        autoSelectedForDeepLinkRef.current = null;
        if (typeof window !== "undefined") {
          window.history.replaceState(null, "", buildInboxUrl(null));
        }
      }
    },
    [activeConversation, buildInboxUrl]
  );

  // ── Animated back:
  // If a history entry was pushed in this session, calls window.history.back(),
  // which lets popstate smoothly drive the slide-out transition and state cleanup.
  // If opened directly from an external deep link, performs a direct animated fallback.
  const handleBack = useCallback(() => {
    if (hasHistoryEntryRef.current && typeof window !== "undefined") {
      hasHistoryEntryRef.current = false;
      window.history.back();
      return;
    }

    if (shouldAnimateTransition()) {
      setInboxTransition("leave");
      leaveTimerRef.current = setTimeout(() => {
        handleCloseConversation({ updateHistory: true });
        setInboxTransition("idle");
        leaveTimerRef.current = null;
      }, 500);
    } else {
      handleCloseConversation({ updateHistory: true });
    }
  }, [handleCloseConversation, shouldAnimateTransition]);


  const handleMessagesLoaded = useCallback((loaded: Message[]) => {
    setMessages((prev) => {
      const activeConvId = activeConversationIdRef.current;
      const loadedIds = new Set(loaded.map((m) => m.id));
      const loadedClientRefs = new Set(
        loaded.map((m) => m.client_ref).filter((ref): ref is string => Boolean(ref))
      );

      // Preserve any pending or failed optimistic messages in the active conversation
      const preservedTransient = prev.filter((m) => {
        if (m.conversation_id !== activeConvId) return false;
        const isTransient = m.status === "failed" || m.status === "sending";
        if (!isTransient) return false;
        if (loadedIds.has(m.id)) return false;
        if (m.client_ref && loadedClientRefs.has(m.client_ref)) return false;
        return true;
      });

      if (preservedTransient.length === 0) {
        if (activeConvId) setCachedMessages(activeConvId, loaded);
        return loaded;
      }

      const merged = [...loaded, ...preservedTransient];
      merged.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
      if (activeConvId) setCachedMessages(activeConvId, merged);
      return merged;
    });
  }, []);

  const handleNewMessage = useCallback((msg: Message) => {
    appendCachedMessage(msg.conversation_id, msg);
    // Only add the optimistic bubble to the list actually on screen —
    // a still-resolving send from a conversation the agent has since
    // navigated away from (e.g. a multi-file media batch) must not leak
    // into whatever thread is currently open. Mirrors the same
    // `conversation_id === activeConversation.id` guard
    // handleMessageEvent's realtime INSERT branch already applies.
    if (msg.conversation_id === activeConversationIdRef.current) {
      setMessages((prev) => {
        if (prev.some((m) => m.id === msg.id)) return prev;
        return [...prev, msg];
      });
    }
    // Optimistic color update: patch `assigned_agent_id` directly on the
    // loaded conversation immediately (only when still unassigned, matching
    // the server-side first-responder rule).
    if (msg.sender_type === "agent" && msg.sender_id) {
      const senderId = msg.sender_id;
      setConversations((prev) =>
        applyFirstResponderToConversations(prev, msg.conversation_id, senderId)
      );
      if (msg.conversation_id === activeConversationIdRef.current) {
        setActiveConversation((prev) =>
          prev && !prev.assigned_agent_id
            ? { ...prev, assigned_agent_id: senderId }
            : prev
        );
      }
    }
  }, []);

  const handleNewMessages = useCallback((msgs: Message[]) => {
    if (msgs.length === 0) return;
    for (const msg of msgs) {
      appendCachedMessage(msg.conversation_id, msg);
    }
    const matching = msgs.filter(
      (m) => m.conversation_id === activeConversationIdRef.current
    );
    if (matching.length > 0) {
      setMessages((prev) => {
        const existingIds = new Set(prev.map((m) => m.id));
        const toAdd = matching.filter((m) => !existingIds.has(m.id));
        if (toAdd.length === 0) return prev;
        return [...prev, ...toAdd];
      });
    }
    const first = msgs[0];
    if (first.sender_type === "agent" && first.sender_id) {
      const senderId = first.sender_id;
      setConversations((prev) =>
        applyFirstResponderToConversations(prev, first.conversation_id, senderId)
      );
      if (first.conversation_id === activeConversationIdRef.current) {
        setActiveConversation((prev) =>
          prev && !prev.assigned_agent_id
            ? { ...prev, assigned_agent_id: senderId }
            : prev
        );
      }
    }
  }, []);

  const handleUpdateMessage = useCallback(
    (id: string, updates: Partial<Message>) => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === id || (m.client_ref && m.client_ref === id)
            ? { ...m, ...updates }
            : m
        )
      );
      if (activeConversationIdRef.current) {
        updateCachedMessage(activeConversationIdRef.current, { id, ...updates });
      }
    },
    []
  );

  /**
   * App-wide voice-note recovery sweep — resumes any recording stuck in a
   * definite "failed-upload"/"failed-send" state (see
   * pending-audio-sync.ts) across EVERY conversation, not just whichever
   * one happens to be open. Runs once on mount, whenever the browser
   * regains connectivity, and whenever the tab regains visibility — the
   * three moments the agent is most likely to have just reopened the PWA
   * after the exact iOS backgrounding/kill that got a take stuck in the
   * first place.
   *
   * `handleUpdateMessage` is keyed by message id and is a no-op if that
   * id isn't in the currently-loaded `messages` array, so patching the
   * matching `local-audio-<id>` bubble here is safe regardless of which
   * conversation the sweep is currently resolving — it only has a visible
   * effect when that conversation happens to be the open one.
   */
  useEffect(() => {
    const syncJobToThread = (
      jobId: string,
      status: string,
      mediaUrl?: string,
    ) => {
      const tempId = `${LOCAL_AUDIO_PREFIX}${jobId}`;
      if (mediaUrl) handleUpdateMessage(tempId, { media_url: mediaUrl });
      if (status === "sent" || status === "delivered" || status === "read") {
        handleUpdateMessage(tempId, { status: "sent" });
      } else if (status === "retryable_failure" || status === "permanent_failure") {
        handleUpdateMessage(tempId, { status: "failed" });
      } else if (
        status === "queued" ||
        status === "uploading" ||
        status === "uploaded" ||
        status === "sending" ||
        status === "awaiting_confirmation"
      ) {
        handleUpdateMessage(tempId, { status: "sending" });
      }
    };

    const sweep = () => {
      if (audioFlags.audio_outbox_v2_enabled && accountId && user?.id) {
        void migrateLegacyPendingAudioToOutbox({ accountId, userId: user.id })
          .catch(() => {})
          .then(() => pruneConfirmedOutboxEntries().catch(() => {}))
          .then(() =>
            scanAndRetryOutboxAudio(
              { accountId, userId: user.id },
              {
                onJobUpdate: (job) => syncJobToThread(job.id, job.status, job.mediaUrl),
                onMediaUrl: (job, url) => syncJobToThread(job.id, job.status, url),
              },
            ),
          );
        return;
      }

      void scanAndRetryAllPendingAudio((record, status, mediaUrl) => {
        const tempId = `local-audio-${record.id}`;
        if (mediaUrl) handleUpdateMessage(tempId, { media_url: mediaUrl });
        if (status === "sent" || status === "failed") {
          handleUpdateMessage(tempId, { status });
        }
      });
    };
    sweep();
    window.addEventListener("online", sweep);
    window.addEventListener("pageshow", sweep);
    const onVisible = () => {
      if (document.visibilityState === "visible") sweep();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("online", sweep);
      window.removeEventListener("pageshow", sweep);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [handleUpdateMessage, audioFlags.audio_outbox_v2_enabled, accountId, user?.id]);

  // Local removal for a deleted message — covers both the optimistic
  // removal right after the agent confirms "Apagar mensagem" and the
  // realtime DELETE echoed back from Postgres (filter is a no-op the
  // second time, so calling it twice for the same id is harmless).
  const handleDeleteMessage = useCallback((id: string) => {
    setMessages((prev) => prev.filter((m) => m.id !== id));
    if (activeConversationIdRef.current) {
      removeCachedMessage(activeConversationIdRef.current, id);
    }
  }, []);

  const handleStatusChange = useCallback(
    (conversationId: string, status: ConversationStatus) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, status } : c))
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) => (prev ? { ...prev, status } : prev));
      }
    },
    [activeConversation]
  );

  const handleMarkUnread = useCallback(
    (conversationId: string) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, unread_count: 1 } : c))
      );
      // This is always fired from the currently-open thread's header
      // menu. Leaving that conversation active would immediately undo
      // it: MessageThread's unread-reset effect fires whenever the
      // *active* conversation's unread_count goes above 0 and clears it
      // straight back to 0. Closing the thread (back to the list) is
      // what makes "mark as unread" actually stick, same as Gmail/most
      // inboxes do.
      if (activeConversation?.id === conversationId) {
        handleCloseConversation();
      }
    },
    [activeConversation, handleCloseConversation]
  );

  // Three-dot menu's "Marcar como lido" — local-state mirror of the DB
  // write ConversationList itself performs (via markConversationRead),
  // same split as handleTogglePinned below. No active-conversation
  // special case needed (unlike handleMarkUnread above): setting
  // unread_count to 0 while a conversation is already active is a no-op
  // either way.
  const handleMarkRead = useCallback((conversationId: string) => {
    setConversations((prev) =>
      prev.map((c) => (c.id === conversationId ? { ...c, unread_count: 0 } : c))
    );
  }, []);

  // Local-state mirror for the conversation list's pin toggle — the DB
  // write happens in ConversationList itself (via toggleConversationPinned),
  // same split as handleMarkUnread/handleStatusChange above.
  const handleTogglePinned = useCallback(
    (conversationId: string, pinned: boolean) => {
      setConversations((prev) =>
        prev.map((c) => (c.id === conversationId ? { ...c, pinned } : c))
      );
    },
    []
  );

  // Local-state mirror after the three-dot menu's "Marcar como
  // revisada" clears needs_review — same split as handleMarkRead
  // above; the DB write happens in ConversationList itself (via
  // markConversationReviewed). Automatic clearing (a human message
  // send, or "Take over") reconciles via realtime instead, same as
  // any other field the DB triggers touch.
  const handleMarkReviewed = useCallback((conversationId: string) => {
    setConversations((prev) =>
      prev.map((c) =>
        c.id === conversationId ? { ...c, needs_review: false } : c
      )
    );
  }, []);

  const handleAssignChange = useCallback(
    (conversationId: string, assignedAgentId: string | null) => {
      setConversations((prev) =>
        prev.map((c) =>
          c.id === conversationId
            ? { ...c, assigned_agent_id: assignedAgentId ?? undefined }
            : c
        )
      );
      if (activeConversation?.id === conversationId) {
        setActiveConversation((prev) =>
          prev
            ? { ...prev, assigned_agent_id: assignedAgentId ?? undefined }
            : prev
        );
      }
    },
    [activeConversation]
  );

  // On mobile (<lg) we show a SINGLE pane — either the list or the
  // thread — rather than cramming both side-by-side. Selecting a
  // conversation slides the thread in; the thread's back button pops
  // it back to the list. On lg+ both panes render side-by-side as
  // before, unchanged.
  const hasActiveConv = !!activeConversation;

  return (
    // Height: `calc(100% + 2rem)` (`+3rem` at `sm:`) — 100% of `<main>`'s
    // own content box, plus back the padding (`p-4`/`sm:p-6` in
    // dashboard-shell.tsx) that the `-m-4`/`sm:-m-6` below pulls this
    // panel out into, so it still reaches every edge `<main>` actually
    // has despite rendering edge-to-edge over the padding. `1rem`/
    // `1.5rem` match Tailwind's `p-4`/`p-6` exactly (has to: this is
    // literally undoing that padding, not an independent number).
    //
    // 2026-08-07, parte 19 (conversation-screen rebuild): this used to
    // be computed from raw viewport units instead — `100dvh` (or, for a
    // while, a JS `visualViewport` reading) minus a `--header-height`
    // custom property duplicating what Header.tsx's own rendered height
    // adds up to. That's a *second* height calculation, independent
    // from the one flexbox already performs for `<main>` in
    // dashboard-shell.tsx (`flex-1` there, sized once from the shell's
    // single `dvh`-based height) — two numbers that are *supposed* to
    // always agree, computed two different ways, one JS/viewport-based
    // and one CSS/flex-based. Every drift bug in this file's history
    // (partes 9, 10, 13, 16) came from exactly that shape: something
    // reading the viewport directly instead of just asking its own
    // parent how tall it already is. `100%` has no such gap — it *is*
    // `<main>`'s real rendered height, in the same layout pass, always;
    // wherever the shell's height itself comes from (`dvh`, `env()`,
    // whatever it needs to be) only has to be gotten right in the one
    // place that owns it (dashboard-shell.tsx), and it flows down
    // through ordinary CSS box inheritance from there — nothing in this
    // file re-derives it.
    <div
      ref={rootRef}
      className="-m-4 flex h-[calc(100%+2rem)] flex-col overflow-hidden sm:-m-6 sm:h-[calc(100%+3rem)]"
    >
      {/* WhatsApp connection banner — in the flex column, not absolute,
          so it pushes the panels down instead of overlapping them. */}
      {whatsappConnected === false && (
        <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/20 bg-amber-500/10 px-4 py-2">
          <WifiOff className="h-4 w-4 text-amber-400" />
          <p className="text-xs text-amber-400">
            {t("whatsappNotConnected")}
          </p>
        </div>
      )}

      <div
        className="relative flex flex-1 overflow-hidden"
        {...(inboxTransition !== "idle"
          ? { "data-inbox-transition": inboxTransition }
          : undefined)}
      >
        {/* Left panel: Conversation list.
            Hidden on mobile when a conversation is selected so the
            thread can occupy the full width. Always visible on lg+.

            `min-w-0` is load-bearing — same bug class as the thread
            panel below (issue #165), confirmed live via Safari Web
            Inspector (2026-08-12) by walking the ancestor chain from an
            overflowing message preview: this exact div was the one
            that jumped from the real 430px screen width to ~2330px.
            Below `lg:`, this is a `flex-1`/`flex-basis:0%` item — without
            `min-w-0` its automatic minimum size falls back to its
            content's intrinsic width, and a long unbroken preview deep
            inside `ConversationList` (last_message_text, no wrap) was
            that content. Every truncation fix inside conversation-list.tsx
            was layered on top of a still-oversized ancestor, so none of
            them could actually take effect. At `lg:` this div switches to
            `flex-none` and stops needing to shrink at all — which is
            exactly why the bug only ever showed up on mobile widths,
            never on desktop. The same overflow also pushed the unread
            badge (the list row's rightmost column) off-screen past the
            visible viewport — it was never failing to render, just
            invisible past the right edge. */}
        <div
          data-inbox-panel="list"
          className={cn(
            "flex h-full min-w-0 flex-1 lg:flex-none",
            hasActiveConv ? "hidden lg:flex" : "flex",
          )}
        >
          <ConversationList
            activeConversationId={activeConversation?.id ?? null}
            onSelect={handleSelectConversation}
            conversations={conversations}
            onConversationsLoaded={handleConversationsLoaded}
            resyncToken={resyncToken}
            resyncMode={resyncRequest.mode}
            resyncSince={resyncRequest.since}
            onSynced={handleListSynced}
            initialFilter={initialInboxFilter}
            profiles={profiles}
            onRequestDelete={handleRequestDeleteConversation}
            onRequestBlock={handleRequestBlockConversation}
            onMarkUnread={handleMarkUnread}
            onMarkRead={handleMarkRead}
            onMarkReviewed={handleMarkReviewed}
            onTogglePinned={handleTogglePinned}
          />
        </div>

        {/* Center panel: Message thread.
            Hidden on mobile when no conversation is selected so the
            list can occupy the full width. Always visible on lg+
            (shows its own empty-state if no thread is picked yet).

            On mobile (<lg), positioned absolutely (inset-0 z-10) over
            the container so it never participates as a sibling in the
            flex-row layout pass during transition lifecycle. On lg+,
            reverts to standard static flex-1 split-view child. */}
        <div
          data-inbox-panel="thread"
          className={cn(
            "absolute inset-0 z-10 flex h-full w-full min-w-0 lg:static lg:z-auto lg:flex-1",
            hasActiveConv ? "flex" : "hidden lg:flex",
          )}
        >
          <MessageThread
            conversation={activeConversation}
            contact={activeContact}
            messages={messages}
            onMessagesLoaded={handleMessagesLoaded}
            onNewMessage={handleNewMessage}
            onNewMessages={handleNewMessages}
            onUpdateMessage={handleUpdateMessage}
            onDeleteMessage={handleDeleteMessage}
            onStatusChange={handleStatusChange}
            onMarkUnread={handleMarkUnread}
            onAssignChange={handleAssignChange}
            onBack={handleBack}
            resyncToken={resyncToken}
            contactPanelOpen={contactPanelOpen}
            onToggleContactPanel={handleToggleContactPanel}
          />
        </div>

        {/* Right panel: Contact sidebar — desktop only, collapsed by
            default until the agent opens it via the thread-header toggle
            (#258). On mobile it's always hidden (the `lg:block` below),
            so the toggle — which is itself desktop-only — never affects
            it.

            Always mounted (not conditionally rendered) so the width
            change animates as a slide instead of an instant pop: the
            outer wrapper's width transitions between `0` and the
            sidebar's own fixed width (`w-70`, matched here so the
            transition has a concrete end value — width can't animate
            to `auto`), clipped with `overflow-hidden` while collapsed.
            The inner wrapper stays pinned at the full width the whole
            time so `ContactSidebar`'s own content never reflows/
            squishes mid-transition — only how much of it is visible
            changes. */}
        <div
          className={cn(
            "hidden overflow-hidden transition-[width] duration-300 ease-in-out lg:block",
            contactPanelOpen ? "w-70" : "w-0",
          )}
        >
          <div className="h-full w-70">
            <ContactSidebar contact={activeContact} conversation={activeConversation} />
          </div>
        </div>
      </div>

      <DeleteLeadDialog
        open={!!deleteLeadTarget}
        onOpenChange={(open) => {
          if (!open) setDeleteLeadTarget(null);
        }}
        contactId={deleteLeadTarget?.contactId ?? null}
        contactName={deleteLeadTarget?.name ?? ""}
        onDeleted={handleLeadDeleted}
      />

      <BlockLeadDialog
        open={!!blockLeadTarget}
        onOpenChange={(open) => {
          if (!open) setBlockLeadTarget(null);
        }}
        contactId={blockLeadTarget?.contactId ?? null}
        contactName={blockLeadTarget?.name ?? ""}
        onBlocked={handleLeadBlocked}
      />
    </div>
  );
}
