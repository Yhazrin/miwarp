import { describe, expect, it, vi } from "vitest";
import type { TaskRun, PromptSearchResult } from "$lib/types";
import * as api from "$lib/api";
import { RunsSidebarStore } from "./runs-sidebar-store.svelte";

vi.mock("$lib/api", () => ({
  listRunsLite: vi.fn(),
  listRunsSince: vi.fn(),
  searchPrompts: vi.fn(),
}));
vi.mock("$lib/utils/runs-list-cache", () => ({
  readRunsListCache: async () => [],
  writeRunsListCache: vi.fn(),
  mergeRunsIntoCache: vi.fn(),
}));
vi.mock("$lib/backend-capabilities.svelte", () => ({ useIncrementalRunsSync: () => true }));
vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn(), dbgWarn: vi.fn() }));
vi.mock("$lib/transport", () => ({ getTransport: vi.fn() }));

describe("sidebar synchronization", () => {
  it("coalesces overlapping refreshes and removes tombstones before resolving", async () => {
    const store = new RunsSidebarStore();
    vi.mocked(api.listRunsLite).mockResolvedValueOnce([{ id: "old" } as TaskRun]);
    vi.mocked(api.listRunsSince).mockResolvedValueOnce([
      { id: "old", deleted_at: "2026-12-12" } as TaskRun,
      { id: "new" } as TaskRun,
    ]);
    const initial = store.loadRuns();
    expect(store.loadRuns()).toBe(initial);
    expect(store.loadRuns()).toBe(initial);
    await initial;
    expect(api.listRunsLite).toHaveBeenCalledTimes(1);
    expect(api.listRunsSince).toHaveBeenCalledTimes(1);
    expect(store.runs.map((r) => r.id)).toEqual(["new"]);
  });

  it("does not repopulate results when the query is cleared during an IPC call", async () => {
    const store = new RunsSidebarStore();
    store.runSearchQuery = "old";
    vi.mocked(api.searchPrompts).mockResolvedValueOnce([{} as PromptSearchResult]);
    const pending = store.doDeepSearch();
    store.runSearchQuery = "";
    store.onDeepQueryInput();
    await pending;
    expect(store.searchResults).toEqual([]);
    expect(store.searching).toBe(false);
  });
});
