/**
 * Pure controller governing Inbox resync triggers on tab visibility changes,
 * prolonged inactivity, and realtime/network reconnections (Onda 1 — DEM-049).
 *
 * Goals:
 * - Rapid tab switching while realtime stays connected triggers ZERO queries.
 * - Cooldown prevents bursts of redundant full reloads on repeated tab switches.
 * - Short stale returns use lightweight incremental resync (`updatedSince`).
 * - Prolonged inactivity (>= 5 min) or network/realtime reconnects guarantee a
 *   full resync, coalescing simultaneous `online` + `visibilitychange` + WS
 *   events within a short burst window so they only fire once.
 */

export const VISIBILITY_MIN_HIDDEN_MS = 15_000;
export const VISIBILITY_COOLDOWN_MS = 30_000;
export const LONG_INACTIVITY_MS = 5 * 60_000;
export const BURST_COALESCE_MS = 2_000;
export const DELTA_OVERLAP_MS = 5_000;

export type ResyncMode = "incremental" | "full";

export type ResyncDecisionReason =
  | "short_hide_connected"
  | "cooldown"
  | "burst_coalesced"
  | "visibility_stale"
  | "disconnected_visibility"
  | "long_inactivity"
  | "realtime_reconnect"
  | "network_online";

export interface ResyncDecision {
  shouldResync: boolean;
  mode?: ResyncMode;
  reason: ResyncDecisionReason;
  /** ISO timestamp (with small safety overlap) for incremental delta resyncs. */
  since?: string | null;
}

export interface ResyncControllerConfig {
  minHiddenMs?: number;
  cooldownMs?: number;
  longInactivityMs?: number;
  burstCoalesceMs?: number;
  deltaOverlapMs?: number;
}

export class InboxResyncController {
  private readonly minHiddenMs: number;
  private readonly cooldownMs: number;
  private readonly longInactivityMs: number;
  private readonly burstCoalesceMs: number;
  private readonly deltaOverlapMs: number;

  private hiddenAtMs: number | null = null;
  private lastSyncedAtMs: number | null = null;
  private lastDispatchedAtMs: number | null = null;

  constructor(config: ResyncControllerConfig = {}) {
    this.minHiddenMs = config.minHiddenMs ?? VISIBILITY_MIN_HIDDEN_MS;
    this.cooldownMs = config.cooldownMs ?? VISIBILITY_COOLDOWN_MS;
    this.longInactivityMs = config.longInactivityMs ?? LONG_INACTIVITY_MS;
    this.burstCoalesceMs = config.burstCoalesceMs ?? BURST_COALESCE_MS;
    this.deltaOverlapMs = config.deltaOverlapMs ?? DELTA_OVERLAP_MS;
  }

  markHidden(nowMs: number = Date.now()): void {
    if (this.hiddenAtMs === null) {
      this.hiddenAtMs = nowMs;
    }
  }

  markSynced(nowMs: number = Date.now()): void {
    this.lastSyncedAtMs = nowMs;
  }

  getLastSyncedAtMs(): number | null {
    return this.lastSyncedAtMs;
  }

  evaluateVisibilityReturn(params: {
    nowMs?: number;
    isRealtimeConnected: boolean;
  }): ResyncDecision {
    const nowMs = params.nowMs ?? Date.now();
    const hiddenAt = this.hiddenAtMs;
    this.hiddenAtMs = null;

    const hiddenDurationMs = hiddenAt !== null ? Math.max(0, nowMs - hiddenAt) : 0;
    const sinceLastDispatchMs =
      this.lastDispatchedAtMs !== null
        ? Math.max(0, nowMs - this.lastDispatchedAtMs)
        : Number.POSITIVE_INFINITY;

    // 1. Prolonged inactivity (>= 5 min): always guarantee a full resync
    //    unless another trigger literally just dispatched inside the burst window.
    if (hiddenDurationMs >= this.longInactivityMs) {
      if (sinceLastDispatchMs < this.burstCoalesceMs) {
        return { shouldResync: false, reason: "burst_coalesced" };
      }
      this.lastDispatchedAtMs = nowMs;
      return { shouldResync: true, mode: "full", reason: "long_inactivity", since: null };
    }

    // 2. Realtime WS is not connected when returning to the tab: resync to
    //    catch anything missed while offline/throttled (coalescing bursts).
    if (!params.isRealtimeConnected) {
      if (sinceLastDispatchMs < this.burstCoalesceMs) {
        return { shouldResync: false, reason: "burst_coalesced" };
      }
      this.lastDispatchedAtMs = nowMs;
      return {
        shouldResync: true,
        mode: "full",
        reason: "disconnected_visibility",
        since: null,
      };
    }

    // 3. Short tab switch while realtime remained connected: no DB call needed.
    if (hiddenDurationMs < this.minHiddenMs) {
      return { shouldResync: false, reason: "short_hide_connected" };
    }

    // 4. Cooldown guard against repeated tab switches.
    if (sinceLastDispatchMs < this.cooldownMs) {
      return { shouldResync: false, reason: "cooldown" };
    }

    this.lastDispatchedAtMs = nowMs;
    const sinceIso =
      this.lastSyncedAtMs !== null
        ? new Date(Math.max(0, this.lastSyncedAtMs - this.deltaOverlapMs)).toISOString()
        : null;

    return {
      shouldResync: true,
      mode: sinceIso ? "incremental" : "full",
      reason: "visibility_stale",
      since: sinceIso,
    };
  }

  evaluateReconnect(params: {
    nowMs?: number;
    source: "realtime_reconnect" | "network_online";
  }): ResyncDecision {
    const nowMs = params.nowMs ?? Date.now();
    const sinceLastDispatchMs =
      this.lastDispatchedAtMs !== null
        ? Math.max(0, nowMs - this.lastDispatchedAtMs)
        : Number.POSITIVE_INFINITY;

    if (sinceLastDispatchMs < this.burstCoalesceMs) {
      return { shouldResync: false, reason: "burst_coalesced" };
    }

    this.lastDispatchedAtMs = nowMs;
    return {
      shouldResync: true,
      mode: "full",
      reason: params.source,
      since: null,
    };
  }
}
