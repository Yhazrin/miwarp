/**
 * runs-sidebar-store — owns the sidebar-facing runs state:
 *   - the runs list (TaskRun[]) with cache-first + incremental sync
 *   - sidebar favorites (PromptFavorite[])
 *   - deep-search query/results (debounced, requestId-guarded)
 *
 * The original +layout.svelte inlined `loadRuns`, `loadSidebarFavorites`,
 * `onDeepQueryInput`, `doDeepSearch`, and the `runsReadyPromise` gate that
 * downstream pages use to skip a duplicate `list_runs` IPC at mount time.
 * Pulling them into a single rune store:
 *   - keeps the cache-first / incremental / poll-fallback sequencing in one
 *     file instead of three mixed $effect blocks
 *   - exposes a single `runsReadyPromise` getter that the layout wires into
 *     the existing RUNS_CACHE_CONTEXT_KEY (contract unchanged)
 *   - gives the workspace sidebar a single import for runs + favorites
 *
 * Behaviour-equivalence contract (refactor — no functional change):
 *   - First load: IDB cache → IPC listRunsLite → IDB write-back (background)
 *   - Subsequent loads: incremental listRunsSince, merged in-memory, IDB
 *     merge in background; EVT_RUNS_CHANGED on the window bus still fires
 *     from the layout (we keep that wiring there)
 *   - 60s fallback poll when the tab is visible
 *   - Deep search: 300ms debounce, requestId-guarded (stale responses drop)
 */
import {
  listRunsLite,
  listRunsSince,
  listPromptFavorites,
  searchPrompts,
  softDeleteRuns,
  hardDeleteRuns,
} from "$lib/api";
import {
  readRunsListCache,
  writeRunsListCache,
  mergeRunsIntoCache,
  removeRunsFromCache,
} from "$lib/utils/runs-list-cache";
import { useIncrementalRunsSync } from "$lib/backend-capabilities.svelte";
import { dbg, dbgWarn } from "$lib/utils/debug";
import { DEEP_SEARCH_DEBOUNCE_MS, RUNS_POLL_INTERVAL_MS } from "$lib/utils/layout-timings";
import { EVT_RUNS_CHANGED } from "$lib/utils/bus-events";
import { getTransport } from "$lib/transport";
import type { BusEvent, TaskRun, PromptFavorite, PromptSearchResult } from "$lib/types";

/**
 * Singleton store for the layout's sidebar runs / favorites / search state.
 */
export class RunsSidebarStore {
  runs = $state<TaskRun[]>([]);
  sidebarFavorites = $state<PromptFavorite[]>([]);
  runSearchQuery = $state<string>("");
  searchResults = $state<PromptSearchResult[]>([]);
  searching = $state<boolean>(false);
  searchRequestId = 0;
  runsLoadSucceededOnce = $state<boolean>(false);

  /** Derived: Set of favorited run IDs for O(1) lookup in render code. */
  get favoriteRunIds(): Set<string> {
    return new Set(this.sidebarFavorites.map((f) => f.runId));
  }

  // ── Runs ready gate ────────────────────────────────────────────────
  // The original layout exposed this through RUNS_CACHE_CONTEXT_KEY so
  // /workbench can `await layoutRunsCache.whenReady()` and skip its own
  // initial listRuns IPC. The store owns the promise so the layout only
  // has to wire it through setContext.

  private _runsReadyResolve: ((value: TaskRun[]) => void) | null = null;
  private _runsReadyPromise: Promise<TaskRun[]> = new Promise<TaskRun[]>((resolve) => {
    this._runsReadyResolve = resolve;
  });

  /** Awaitable gate — resolves on the first successful loadRuns(). */
  whenRunsReady(): Promise<TaskRun[]> {
    if (this.runs.length > 0) return Promise.resolve(this.runs);
    return this._runsReadyPromise;
  }

  /** Force-resolve the gate (idempotent). Called after the first successful load. */
  private _signalRunsReadyOnce(): void {
    if (!this._runsReadyResolve) return;
    const resolve = this._runsReadyResolve;
    this._runsReadyResolve = null;
    Promise.resolve().then(() => resolve(this.runs));
  }

  // ── Lifecycle ──────────────────────────────────────────────────────

  private _loading: Promise<void> | null = null;
  private _refreshRequested = false;
  private _mutation = 0;

  /** One scan at a time. A change during a scan requests a single trailing
   * scan, and every caller waits for that result rather than stale data. */
  loadRuns(): Promise<void> {
    if (this._loading) {
      this._refreshRequested = true;
      return this._loading;
    }
    this._loading = this._drainRequests();
    return this._loading;
  }

  private async _drainRequests(): Promise<void> {
    try {
      do {
        this._refreshRequested = false;
        await this._syncRuns();
      } while (this._refreshRequested);
    } finally {
      this._loading = null;
      this._signalRunsReadyOnce();
    }
  }

  private async _syncRuns(): Promise<void> {
    const generation = this._mutation;
    if (!this.runsLoadSucceededOnce) {
      try {
        const cached = await readRunsListCache();
        if (generation !== this._mutation) return;
        if (cached.length > 0) {
          this.runs = cached;
          dbg("layout", "loadRuns: cache-first hit", { count: cached.length });
        }
      } catch (e) {
        dbgWarn("layout", "loadRuns: cache read failed", e);
      }
    }
    try {
      // Changes concurrent with this scan must be eligible for the next one.
      const startedAt = new Date().toISOString();
      const delta =
        this._lastRunsSync && useIncrementalRunsSync()
          ? await listRunsSince(this._lastRunsSync)
          : null;
      if (generation !== this._mutation) return;
      if (delta === null) {
        const fresh = await listRunsLite();
        if (generation !== this._mutation) return;
        this.runs = fresh;
        void writeRunsListCache(fresh);
      } else if (delta.length > 0) {
        const byId = new Map(this.runs.map((run) => [run.id, run]));
        for (const run of delta) {
          if (run.deleted_at) byId.delete(run.id);
          else byId.set(run.id, run);
        }
        this.runs = [...byId.values()].sort((a, b) => b.started_at.localeCompare(a.started_at));
        void mergeRunsIntoCache(delta);
      }
      this._lastRunsSync = startedAt;
      this.runsLoadSucceededOnce = true;
    } catch (e) {
      dbgWarn("layout", "loadRuns failed", e);
    }
  }

  private _lastRunsSync: string | null = null;

  /** 60s visibility-aware poll. Returns a stop() function. */
  startPoll(): () => void {
    if (typeof window === "undefined") return () => {};
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") void this.loadRuns();
    }, RUNS_POLL_INTERVAL_MS);
    return () => clearInterval(interval);
  }

  /**
   * Listen for run_state bus events and trigger an immediate (debounced)
   * run list refresh. This makes the sidebar update within ~500ms of a
   * run completing/failing instead of waiting for the 60s poll.
   * Returns a stop() function.
   */
  startBusEventRefresh(): () => void {
    if (typeof window === "undefined") return () => {};
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    const listener = getTransport()
      .listen<BusEvent>("bus-event", (event) => {
        if (event.type !== "run_state") return;
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => void this.loadRuns(), 500);
      })
      .catch((error) => dbgWarn("layout", "run state listener failed", error));
    return () => {
      clearTimeout(debounceTimer);
      void listener.then((unlisten) => {
        unlisten?.();
        clearTimeout(debounceTimer);
      });
    };
  }

  // ── Favorites ──────────────────────────────────────────────────────

  async loadSidebarFavorites(): Promise<void> {
    try {
      this.sidebarFavorites = await listPromptFavorites();
    } catch {
      /* silently fail */
    }
  }

  // ── Deep search ────────────────────────────────────────────────────

  private _debounceTimer: ReturnType<typeof setTimeout> | undefined;

  /**
   * Trigger a debounced deep search. Safe to call on every keystroke;
   * consecutive calls within DEEP_SEARCH_DEBOUNCE_MS collapse into one
   * `doDeepSearch()` invocation.
   */
  onDeepQueryInput(): void {
    clearTimeout(this._debounceTimer);
    ++this.searchRequestId;
    if (!this.runSearchQuery.trim()) {
      this.searchResults = [];
      this.searching = false;
      return;
    }
    this._debounceTimer = setTimeout(() => void this.doDeepSearch(), DEEP_SEARCH_DEBOUNCE_MS);
  }

  /**
   * Run the deep search immediately. Stale responses (from a previous
   * `searchRequestId`) are discarded — only the latest result wins.
   */
  async doDeepSearch(): Promise<void> {
    clearTimeout(this._debounceTimer);
    const reqId = ++this.searchRequestId;
    const q = this.runSearchQuery.trim();
    if (!q) {
      this.searchResults = [];
      this.searching = false;
      return;
    }
    this.searching = true;
    try {
      const results = await searchPrompts(q);
      if (reqId !== this.searchRequestId) return;
      this.searchResults = results;
      dbg("layout", "search results", { count: results.length });
    } catch (e) {
      if (reqId !== this.searchRequestId) return;
      dbg("layout", "search error", e);
      this.searchResults = [];
    } finally {
      if (reqId === this.searchRequestId) this.searching = false;
    }
  }

  // ── Mutations used by confirm flows ─────────────────────────────────

  async softDelete(ids: string[]): Promise<void> {
    return this._deleteRuns(ids, false);
  }

  async hardDelete(ids: string[]): Promise<void> {
    return this._deleteRuns(ids, true);
  }

  private async _deleteRuns(ids: string[], permanent: boolean): Promise<void> {
    if (!ids.length) return;
    try {
      if (permanent) await hardDeleteRuns(ids);
      else await softDeleteRuns(ids);
      const removed = new Set(ids);
      this._mutation++;
      if (permanent) this._lastRunsSync = null;
      this.runs = this.runs.filter((run) => !removed.has(run.id));
      void removeRunsFromCache(ids);
      this._notifyRunsChanged();
    } catch (error) {
      dbgWarn("layout", "delete runs failed", error);
      if (permanent) {
        this._lastRunsSync = null;
        this._mutation++;
        await this.loadRuns();
      }
    }
  }

  /**
   * Optimistic local replacement after a folder move. The actual IPC
   * call is owned by the session-folder store; this just keeps the
   * sidebar list coherent without a re-fetch.
   */
  applyFolderMoveLocally(ids: string[], folderId: string | null): void {
    this._mutation++;
    const moved = new Set(ids);
    this.runs = this.runs.map((r) =>
      moved.has(r.id) ? { ...r, folder_id: folderId ?? undefined } : r,
    );
    this._notifyRunsChanged();
  }

  private _notifyRunsChanged(): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new Event(EVT_RUNS_CHANGED));
  }
}

/** Singleton instance for the layout. */
export const runsSidebarStore = new RunsSidebarStore();
