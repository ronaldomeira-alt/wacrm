"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Search, Loader2, AlertCircle } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import type { Message } from "@/types";
import type { ForwardContactRecipient } from "@/lib/inbox/forward-recipients";

interface ForwardMessageDialogProps {
  /** The message being forwarded. Null hides the dialog. */
  message: Message | null;
  /**
   * Album context: forward every message in this array (in order)
   * instead of just `message`. Takes precedence over `message` when
   * non-empty; falls back to `[message]` otherwise, so every existing
   * single-message caller is unaffected.
   */
  messages?: Message[] | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * ID of the contact whose conversation is currently open.
   * Promoted to Priority 1 (top of the list) when forwarding.
   */
  currentContactId?: string;
}

interface ForwardResult {
  contact_id: string;
  success: boolean;
  error?: string;
}

interface RecipientsResponse {
  mode: "recent" | "search";
  recipients: ForwardContactRecipient[];
  hasMore: boolean;
}

const SEARCH_DEBOUNCE_MS = 250;

/**
 * "Encaminhar" — pick one or more existing CRM contacts to re-send the
 * selected message(s) to.
 *
 * Initial suggestions load up to 50 distinct contacts ordered by
 * `conversations.last_message_at DESC` via `/api/whatsapp/forward/recipients`.
 * Typing a query searches the full eligible account base server-side (with
 * debounce and out-of-order response protection) without loading the entire
 * contact table into the browser.
 */
export function ForwardMessageDialog({
  message,
  messages,
  open,
  onOpenChange,
  currentContactId,
}: ForwardMessageDialogProps) {
  const t = useTranslations("Inbox.forward");
  const targets = useMemo(
    () => (messages && messages.length > 0 ? messages : message ? [message] : []),
    [messages, message],
  );
  const [recentContacts, setRecentContacts] = useState<ForwardContactRecipient[]>([]);
  const [displayedContacts, setDisplayedContacts] = useState<ForwardContactRecipient[]>([]);
  const [loadingContacts, setLoadingContacts] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [retryCounter, setRetryCounter] = useState(0);

  // Monotonic sequence guard against out-of-order async responses
  const requestSeqRef = useRef(0);
  const recentLoadedRef = useRef(false);

  const fetchRecipients = useCallback(
    async (query: string, signal: AbortSignal): Promise<RecipientsResponse> => {
      const params = new URLSearchParams();
      if (query.trim()) params.set("q", query.trim());
      if (currentContactId) params.set("currentContactId", currentContactId);
      const url = `/api/whatsapp/forward/recipients${params.toString() ? `?${params.toString()}` : ""}`;
      const res = await fetch(url, { signal, cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      return (await res.json()) as RecipientsResponse;
    },
    [currentContactId],
  );

  // Reset state and fetch the 50 most recent suggestions whenever the dialog opens.
  useEffect(() => {
    if (!open) {
      recentLoadedRef.current = false;
      return;
    }
    setSelectedIds([]);
    setSearch("");
    setLoadError(null);
    setLoadingContacts(true);

    const reqId = ++requestSeqRef.current;
    const controller = new AbortController();

    fetchRecipients("", controller.signal)
      .then((data) => {
        if (controller.signal.aborted || reqId !== requestSeqRef.current) return;
        recentLoadedRef.current = true;
        setRecentContacts(data.recipients);
        setDisplayedContacts(data.recipients);
        setLoadError(null);
        setLoadingContacts(false);
      })
      .catch((err) => {
        if (controller.signal.aborted || reqId !== requestSeqRef.current) return;
        console.error("Failed to load recent contacts for forward:", err);
        setLoadError("load_failed");
        setLoadingContacts(false);
      });

    return () => {
      controller.abort();
    };
  }, [open, fetchRecipients]);

  // Global server-side search with debounce + out-of-order protection.
  // Clearing the search input restores the 50 recent suggestions immediately.
  useEffect(() => {
    if (!open) return;
    const trimmed = search.trim();

    if (!trimmed) {
      if (recentLoadedRef.current && retryCounter === 0) {
        setDisplayedContacts(recentContacts);
        setLoadError(null);
        setLoadingContacts(false);
        return;
      }
      if (!recentLoadedRef.current && retryCounter === 0) {
        // Initial load effect is already running
        return;
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      const reqId = ++requestSeqRef.current;
      setLoadingContacts(true);
      setLoadError(null);

      fetchRecipients(trimmed, controller.signal)
        .then((data) => {
          if (controller.signal.aborted || reqId !== requestSeqRef.current) return;
          if (!trimmed) {
            recentLoadedRef.current = true;
            setRecentContacts(data.recipients);
          }
          setDisplayedContacts(data.recipients);
          setLoadError(null);
          setLoadingContacts(false);
        })
        .catch((err) => {
          if (controller.signal.aborted || reqId !== requestSeqRef.current) return;
          console.error("Failed to search contacts for forward:", err);
          setLoadError("load_failed");
          setLoadingContacts(false);
        });
    }, trimmed ? SEARCH_DEBOUNCE_MS : 0);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, search, retryCounter, recentContacts, fetchRecipients]);

  const toggle = useCallback((id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const handleForward = useCallback(async () => {
    if (targets.length === 0 || selectedIds.length === 0) return;
    setSending(true);
    try {
      let successCount = 0;
      let failCount = 0;
      const uniqueSelectedIds = Array.from(new Set(selectedIds));
      // Sequential, not Promise.all — same call, same endpoint, same
      // request shape as a single-message forward, just repeated once
      // per message so an album forwards as its individual messages
      // (never a single combined API call) and lands in the order the
      // album itself is in.
      for (const target of targets) {
        const res = await fetch("/api/whatsapp/forward", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message_id: target.id,
            contact_ids: uniqueSelectedIds,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          failCount += uniqueSelectedIds.length;
          continue;
        }
        const results = (data.results ?? []) as ForwardResult[];
        successCount += results.filter((r) => r.success).length;
        failCount += results.length - results.filter((r) => r.success).length;
      }

      if (failCount === 0) {
        toast.success(t("toastForwarded", { count: successCount }));
      } else if (successCount === 0) {
        toast.error(t("toastAllFailed"));
      } else {
        toast.warning(
          t("toastPartial", { success: successCount, failed: failCount }),
        );
      }
      onOpenChange(false);
    } catch {
      toast.error(t("toastFailed"));
    } finally {
      setSending(false);
    }
  }, [targets, selectedIds, t, onOpenChange]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          <DialogDescription>{t("description")}</DialogDescription>
        </DialogHeader>

        <div className="relative">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("searchPlaceholder")}
            className="pl-9"
          />
        </div>

        {loadingContacts ? (
          <div className="flex justify-center py-8" role="status" aria-live="polite">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
          </div>
        ) : loadError ? (
          <div className="flex flex-col items-center justify-center gap-2 py-8 text-center">
            <AlertCircle className="h-5 w-5 text-destructive" />
            <p className="text-sm text-muted-foreground">{t("toastFailed")}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setRetryCounter((n) => n + 1)}
            >
              Tentar novamente
            </Button>
          </div>
        ) : displayedContacts.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("noContacts")}
          </p>
        ) : (
          <div className="max-h-72 space-y-1 overflow-y-auto rounded-lg border border-border p-2">
            {displayedContacts.map((c) => {
              const label = c.name || c.phone || t("unknownContact");
              return (
                <label
                  key={c.id}
                  className="flex cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-muted/50"
                >
                  <Checkbox
                    checked={selectedIds.includes(c.id)}
                    onCheckedChange={() => toggle(c.id)}
                    aria-label={label}
                  />
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-muted text-xs font-medium text-foreground">
                    {c.avatar_url ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={c.avatar_url}
                        alt=""
                        className="h-7 w-7 rounded-full object-cover"
                      />
                    ) : (
                      label.charAt(0).toUpperCase()
                    )}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-foreground">
                      {label}
                    </span>
                    {c.name && c.phone && (
                      <span className="block truncate text-xs text-muted-foreground">
                        {c.phone}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={sending}>
            {t("cancel")}
          </Button>
          <Button onClick={handleForward} disabled={sending || selectedIds.length === 0}>
            {sending && <Loader2 className="h-4 w-4 animate-spin" />}
            {t("forwardButton", { count: selectedIds.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
