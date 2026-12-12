/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import Harness from "./SessionStatusBarHarness.svelte";
import { SendCoordinator } from "$lib/chat/send-coordinator";
import type { TaskRun } from "$lib/types";

vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn(), dbgWarn: vi.fn() }));
vi.mock("$app/environment", () => ({ browser: true }));
vi.mock("$lib/stores/cli-info.svelte", () => ({
  getCliModels: () => [],
  loadCliInfo: vi.fn().mockResolvedValue(undefined),
}));

vi.hoisted(() => {
  window.matchMedia = vi.fn(() => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  })) as unknown as typeof window.matchMedia;
});

const run = { id: "r1", agent: "claude", status: "idle" } as TaskRun;

describe("capsule overlay lifetime", () => {
  let host: HTMLDivElement;
  let component: ReturnType<typeof Harness>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    host = document.createElement("div");
    document.body.append(host);
    component = mount(Harness, { target: host });
    flushSync();
  });
  afterEach(async () => {
    await unmount(component);
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function overlay() {
    return host.querySelector("[data-overlay-mode]")?.getAttribute("data-overlay-mode") ?? "none";
  }

  it("clears completion without requiring another session event", () => {
    flushSync(() => component.update({ run, taskRunning: true, sessionPhase: "running" }));
    flushSync(() => component.update({ run, taskRunning: false, sessionPhase: "idle" }));
    expect(overlay()).toBe("morph");
    vi.advanceTimersByTime(2100);
    flushSync();
    expect(overlay()).toBe("none");
  });

  it("does not recreate a dismissed permission notification from an unchanged prop", () => {
    flushSync(() =>
      component.update({
        run,
        permissionStatus: { text: "Permission updated", tone: "info" },
        autoDismissMs: 100,
      }),
    );
    expect(overlay()).toBe("permission");
    vi.advanceTimersByTime(110);
    flushSync();
    expect(overlay()).toBe("none");
    vi.advanceTimersByTime(1000);
    flushSync();
    expect(overlay()).toBe("none");
  });

  it("dismisses failures once and ignores another run's send events", async () => {
    const coordinator = new SendCoordinator();
    flushSync(() => component.update({ run, sendCoordinator: coordinator }));
    const submit = (runId: string) =>
      coordinator.submit({
        runId,
        sessionId: null,
        draft: { text: "hello", attachments: [] },
        transport: async () => {
          throw new Error("rejected");
        },
      });
    await expect(submit("r2")).rejects.toThrow();
    flushSync();
    expect(overlay()).toBe("none");
    await expect(submit("r1")).rejects.toThrow();
    flushSync();
    expect(overlay()).toBe("send");
    vi.advanceTimersByTime(8100);
    flushSync();
    expect(overlay()).toBe("none");
    coordinator.dispose();
  });
});
