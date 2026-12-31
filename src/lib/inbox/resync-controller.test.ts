import { describe, it, expect } from "vitest";
import {
  InboxResyncController,
  VISIBILITY_COOLDOWN_MS,
  VISIBILITY_MIN_HIDDEN_MS,
  LONG_INACTIVITY_MS,
  BURST_COALESCE_MS,
  DELTA_OVERLAP_MS,
} from "./resync-controller";

describe("InboxResyncController", () => {
  it("skips resync on quick tab switch while realtime is connected", () => {
    const ctrl = new InboxResyncController();
    const t0 = 1_700_000_000_000;
    ctrl.markSynced(t0);
    ctrl.markHidden(t0 + 1_000);

    const decision = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + 1_000 + VISIBILITY_MIN_HIDDEN_MS - 1_000,
      isRealtimeConnected: true,
    });

    expect(decision.shouldResync).toBe(false);
    expect(decision.reason).toBe("short_hide_connected");
  });

  it("triggers lightweight incremental resync after >= 15s hidden and enforces 30s cooldown on repeated switches", () => {
    const ctrl = new InboxResyncController();
    const t0 = 1_700_000_000_000;
    ctrl.markSynced(t0);

    // First return after 20s hidden -> incremental resync
    ctrl.markHidden(t0 + 2_000);
    const first = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + 22_000,
      isRealtimeConnected: true,
    });
    expect(first.shouldResync).toBe(true);
    expect(first.mode).toBe("incremental");
    expect(first.reason).toBe("visibility_stale");
    expect(first.since).toBe(new Date(t0 - DELTA_OVERLAP_MS).toISOString());

    // Repeated tab switch 16s later (still inside 30s cooldown) -> blocked
    ctrl.markHidden(t0 + 23_000);
    const second = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + 39_000,
      isRealtimeConnected: true,
    });
    expect(second.shouldResync).toBe(false);
    expect(second.reason).toBe("cooldown");

    // Once cooldown expires -> allowed again
    ctrl.markHidden(t0 + 40_000);
    const third = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + 22_000 + VISIBILITY_COOLDOWN_MS + 5_000,
      isRealtimeConnected: true,
    });
    expect(third.shouldResync).toBe(true);
    expect(third.mode).toBe("incremental");
  });

  it("forces full resync after prolonged inactivity (>= 5 min)", () => {
    const ctrl = new InboxResyncController();
    const t0 = 1_700_000_000_000;
    ctrl.markSynced(t0);
    ctrl.markHidden(t0);

    const decision = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + LONG_INACTIVITY_MS + 1_000,
      isRealtimeConnected: true,
    });

    expect(decision.shouldResync).toBe(true);
    expect(decision.mode).toBe("full");
    expect(decision.reason).toBe("long_inactivity");
  });

  it("forces full resync when returning while realtime is disconnected", () => {
    const ctrl = new InboxResyncController();
    const t0 = 1_700_000_000_000;
    ctrl.markHidden(t0);

    const decision = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + 2_000,
      isRealtimeConnected: false,
    });

    expect(decision.shouldResync).toBe(true);
    expect(decision.mode).toBe("full");
    expect(decision.reason).toBe("disconnected_visibility");
  });

  it("coalesces simultaneous online + realtime_reconnect + visibilitychange bursts into a single resync", () => {
    const ctrl = new InboxResyncController();
    const t0 = 1_700_000_000_000;

    const online = ctrl.evaluateReconnect({
      nowMs: t0,
      source: "network_online",
    });
    expect(online.shouldResync).toBe(true);
    expect(online.mode).toBe("full");

    const wsReconnect = ctrl.evaluateReconnect({
      nowMs: t0 + 500,
      source: "realtime_reconnect",
    });
    expect(wsReconnect.shouldResync).toBe(false);
    expect(wsReconnect.reason).toBe("burst_coalesced");

    ctrl.markHidden(t0 - LONG_INACTIVITY_MS);
    const vis = ctrl.evaluateVisibilityReturn({
      nowMs: t0 + BURST_COALESCE_MS - 100,
      isRealtimeConnected: false,
    });
    expect(vis.shouldResync).toBe(false);
    expect(vis.reason).toBe("burst_coalesced");
  });
});
