/** @vitest-environment jsdom */
import { describe, expect, it, vi } from "vitest";
import { createForkLifecycle } from "./use-fork-lifecycle";
import type { SessionStore } from "$lib/stores/session-store.svelte";

vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn() }));

function setup() {
  const store = {
    run: { id: "current" },
    error: "CLI failed to start",
    resumeInFlight: false,
    resumeSession: vi.fn().mockResolvedValue(null),
  };
  let resuming = false;
  const goto = vi.fn();
  const lifecycle = createForkLifecycle({
    store: store as unknown as SessionStore,
    middleware: { subscribeCurrent: vi.fn() },
    goto,
    loadRunProgressive: vi.fn(),
    getResuming: () => resuming,
    setResuming: (value) => {
      resuming = value;
    },
    getForkOverlay: () => null,
    setForkOverlay: vi.fn(),
    setLastContinuableRun: vi.fn(),
    t: (key) => key,
  });
  return { store, goto, lifecycle, isResuming: () => resuming };
}

describe("resume before sending", () => {
  it("rejects a failed resume so the composer retains its draft", async () => {
    const { lifecycle, goto, isResuming } = setup();
    await expect(lifecycle.handleResume("resume", "current", "draft")).rejects.toThrow(
      "CLI failed to start",
    );
    expect(goto).not.toHaveBeenCalled();
    expect(isResuming()).toBe(false);
  });

  it("does not navigate back when a newer run has been selected", async () => {
    const { store, lifecycle, goto } = setup();
    store.resumeSession.mockImplementationOnce(async () => {
      store.run = { id: "newer" };
      return null;
    });
    await lifecycle.handleResume("resume", "current");
    expect(goto).not.toHaveBeenCalled();
  });

  it("rejects sends during an already pending resume", async () => {
    const { store, lifecycle } = setup();
    store.resumeInFlight = true;
    await expect(lifecycle.handleResume("resume", "current", "draft")).rejects.toThrow();
    expect(store.resumeSession).not.toHaveBeenCalled();
  });
});
