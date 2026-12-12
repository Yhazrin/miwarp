/** Active panes delegate to the live store. Inactive panes keep only
 * the derived timeline. The lifecycle passes a live generation source,
 * never a copy of the number sampled before an asynchronous load. */
import type { SessionStore } from "$lib/stores/session-store.svelte";
import * as api from "$lib/api";
import { type PaneState, type PaneSnapshot } from "./split-workspace-store.svelte";

export interface XtermLike {
  clear(): void;
  writeText(s: string): void;
}

export interface AdapterCtx {
  readonly switchGeneration: number;
}

class SplitPaneSessionAdapter {
  // ── Active pane path ─────────────────────────────────────────────────────

  /**
   * Load `pane.runId` into the shared sessionStore so it becomes the live
   * active session. Captures the pane's `loadGeneration` AND the store-wide
   * `switchGeneration` at call time; discards post-await writes that no
   * longer match either guard.
   */
  async activate(
    store: SessionStore,
    pane: PaneState,
    ctx: AdapterCtx,
    xtermRef?: XtermLike,
  ): Promise<void> {
    const gen = pane.loadGeneration;
    const txGen = ctx.switchGeneration;
    try {
      await store.loadRun(pane.runId, xtermRef);
      // Two-tier guard: pane may have been reloaded (gen) OR the user may
      // have switched panes (txGen). Either mismatch means "stale, abort".
      if (pane.loadGeneration !== gen || ctx.switchGeneration !== txGen) return;
      pane.loadState = "ready";
      pane.errorState = null;
    } catch (e) {
      if (pane.loadGeneration !== gen || ctx.switchGeneration !== txGen) return;
      pane.loadState = "error";
      pane.errorState = { code: "load_failed", message: String(e) };
    }
  }

  // ── Inactive pane path ──────────────────────────────────────────────────

  /**
   * Populate `pane.cachedSnapshot` with a read-only view of the run. Idempotent
   * — skips if the snapshot is already populated. Re-fetches if `force`.
   */
  async fetchSnapshot(
    sessionStore: SessionStore,
    pane: PaneState,
    ctx: AdapterCtx,
    force = false,
  ): Promise<PaneSnapshot | null> {
    if (!force && pane.cachedSnapshot) return pane.cachedSnapshot;
    const gen = ++pane.loadGeneration;
    const txGen = ctx.switchGeneration;
    // Changes between other panes do not invalidate an inactive snapshot.
    // Becoming active, removal and superseding refreshes bump loadGeneration.
    const stale = () =>
      pane.loadGeneration !== gen ||
      (pane.runtimeState === "active" && ctx.switchGeneration !== txGen);
    try {
      const run = await api.getRun(pane.runId);
      if (stale()) return null;
      const events = await api.getBusEvents(pane.runId);
      if (stale()) return null;

      const { timeline, tools, turnUsages } = sessionStore.buildSnapshotFromEvents(run, events);

      // Track the latest event timestamp so P2-3 can show a "new content"
      // indicator when fetchedAt < latestEventTime (i.e. the bus saw
      // something newer than what the snapshot covers).
      let latestEventTime = 0;
      for (const ev of events) {
        // Bus events use `timestamp_ms` (epoch millis). Some events omit
        // it; skip those — `fetchedAt` will always be > 0 for a real fetch
        // so we never false-positive on "newer than snapshot".
        const ts = (ev as { timestamp_ms?: number }).timestamp_ms ?? 0;
        if (ts > latestEventTime) latestEventTime = ts;
      }

      const snapshot: PaneSnapshot = {
        run,
        timeline,
        tools,
        turnUsages,
        fetchedAt: Date.now(),
        latestEventTime,
      };
      pane.cachedSnapshot = snapshot;
      pane.loadState = "ready";
      pane.errorState = null;
      return pane.cachedSnapshot;
    } catch (e) {
      if (stale()) return null;
      pane.loadState = "error";
      pane.errorState = { code: "load_failed", message: String(e) };
      return null;
    }
  }

  // ── Lifecycle helpers ───────────────────────────────────────────────────

  /**
   * Cancel any in-flight work for `pane`. Safe to call multiple times.
   * Bumps `pane.loadGeneration` so adapter post-await writes are dropped.
   * Does NOT bump switchGeneration — that's only for store-wide events
   * (setActive / removePane / exit), not per-pane cancellation.
   */
  cancel(pane: PaneState): void {
    pane.loadGeneration++;
    pane.cachedSnapshot = null;
  }

  /** Start loading the selected run immediately. A slow snapshot of the
   * previous pane must never reactivate an obsolete destination. */
  async switchActive(
    store: SessionStore,
    leaving: PaneState | null,
    entering: PaneState,
    ctx: AdapterCtx,
    xtermRef?: XtermLike,
  ): Promise<void> {
    await Promise.all([
      this.activate(store, entering, ctx, xtermRef),
      leaving && this.fetchSnapshot(store, leaving, ctx, true),
    ]);
  }

  /**
   * Cancel all in-flight work for every pane in the list. Used on `exit()`
   * and on hot reload.
   */
  cancelAll(panes: readonly PaneState[]): void {
    for (const p of panes) {
      p.loadGeneration++;
      p.cachedSnapshot = null;
    }
  }
}

export const splitPaneSessionAdapter = new SplitPaneSessionAdapter();
