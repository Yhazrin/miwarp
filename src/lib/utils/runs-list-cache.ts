/**
 * IndexedDB cache for the runs sidebar list.
 *
 * Why this exists (Local-first / 0.1):
 * - Sidebar rendering used to wait on a full `listRuns` IPC call that
 *   walks `~/.miwarp/runs/<id>/meta.json + events.jsonl` — slow on cold start.
 * - This cache gives the sidebar an instant render from local IDB; the
 *   authoritative list is then merged in via `listRunsSince()` (background).
 *
 * Cache shape:
 * - One row per run, keyed by runId.
 * - Stale-while-revalidate: read returns whatever is on disk, even if
 *   slightly old; the page issues a fresh listRuns / listRunsSince
 *   to reconcile.
 *
 * Invalidation:
 * - Bumping `RUNS_LIST_VERSION` invalidates everything (schema change).
 * - Background sync uses `updated_at` to merge, not full replace.
 * - On user-triggered delete / move, callers must invoke `removeRunFromCache()`.
 */
import type { TaskRun } from "$lib/types";
import { dbg, dbgWarn } from "$lib/utils/debug";

const DB_NAME = "miwarp-runs-list";
const DB_VERSION = 1;
const STORE_NAME = "runs";

/** Bump when the TaskRun shape changes incompatibly. */
const RUNS_LIST_VERSION = 1;

/** Retain the most recent sessions by start time, independent of insertion order. */
const MAX_ENTRIES = 500;

interface RunListEntry {
  runId: string;
  run: TaskRun;
  updatedAt: number;
  version: number;
}

interface RunListEnvelope {
  version: number;
  savedAt: number;
  entries: Array<{ runId: string; run: TaskRun; updatedAt: number }>;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function getDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable"));
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: "runId" });
        store.createIndex("updatedAt", "updatedAt", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      dbPromise = null;
      reject(req.error);
    };
  });
  return dbPromise;
}

/**
 * Read the cached runs list (sidebar-suitable).
 * Returns an empty array on miss / IDB unavailability / version mismatch.
 */
export async function readRunsListCache(): Promise<TaskRun[]> {
  try {
    const db = await getDb();
    const tx = db.transaction(STORE_NAME, "readonly");
    const store = tx.objectStore(STORE_NAME);
    const records: RunListEntry[] = await new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result as RunListEntry[]);
      req.onerror = () => reject(req.error);
    });
    const valid = records.filter((r) => r.version === RUNS_LIST_VERSION && !r.run.deleted_at);
    const runs = valid
      .map((r) => r.run)
      .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""));
    dbg("runsList", "read", { count: runs.length, dropped: records.length - valid.length });
    return runs;
  } catch (err) {
    dbgWarn("runsList", "read:error", err);
    return [];
  }
}

/** Full writes, deltas and tombstones commit in one IDB transaction. */
async function updateCache(
  runs: TaskRun[],
  replace: boolean,
  remove: readonly string[] = [],
): Promise<void> {
  try {
    const db = await getDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      if (replace) store.clear();
      for (const id of remove) store.delete(id);
      for (const run of runs) {
        if (!run.id) continue;
        if (run.deleted_at) {
          store.delete(run.id);
        } else {
          const entry: RunListEntry = {
            runId: run.id,
            run,
            updatedAt: Date.parse(run.started_at) || 0,
            version: RUNS_LIST_VERSION,
          };
          store.put(entry);
        }
      }
      if (!replace && runs.length) {
        const count = store.count();
        count.onsuccess = () => {
          let excess = count.result - MAX_ENTRIES;
          if (excess <= 0) return;
          const oldest = store.index("updatedAt").openCursor();
          oldest.onsuccess = () => {
            const cursor = oldest.result;
            if (!cursor) return;
            cursor.delete();
            if (--excess > 0) cursor.continue();
          };
        };
      }
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } catch (error) {
    dbgWarn("runsList", "write failed", error);
  }
}

export function writeRunsListCache(runs: TaskRun[]): Promise<void> {
  const live = runs.filter((r) => !r.deleted_at);
  if (live.length > MAX_ENTRIES) {
    live.sort((a, b) => b.started_at.localeCompare(a.started_at));
    live.length = MAX_ENTRIES;
  }
  return updateCache(live, true);
}

export async function mergeRunsIntoCache(runs: TaskRun[]): Promise<void> {
  if (runs.length) await updateCache(runs, false);
}

export function removeRunsFromCache(ids: readonly string[]): Promise<void> {
  return updateCache([], false, ids);
}

export async function removeRunFromCache(runId: string): Promise<void> {
  if (runId) await removeRunsFromCache([runId]);
}

/** Clear the entire cache (e.g. on logout / corruption). */
export async function clearRunsListCache(): Promise<void> {
  try {
    const db = await getDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    dbg("runsList", "clear");
  } catch (err) {
    dbgWarn("runsList", "clear:error", err);
  }
}

/** Internal envelope type — exported for tests only. */
export type { RunListEnvelope };
