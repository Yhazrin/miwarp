/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushSync, mount, unmount } from "svelte";
import PromptInput from "../PromptInput.svelte";
import { PromptInputStore } from "$lib/stores/prompt-input-store.svelte";

vi.mock("$lib/api", () => ({ getGitBranch: vi.fn().mockResolvedValue("") }));
vi.mock("$lib/services/sound-feedback-service", () => ({ unlockSoundEngine: vi.fn() }));
vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn(), dbgWarn: vi.fn() }));

describe("composer draft acceptance", () => {
  let host: HTMLDivElement;
  let component: ReturnType<typeof PromptInput>;
  let store: PromptInputStore;
  let resolve: () => void;
  let reject: (error: Error) => void;
  let onSend: ReturnType<typeof vi.fn<(text: string) => Promise<void>>>;
  beforeEach(() => {
    vi.stubGlobal("requestAnimationFrame", () => 0);
    vi.stubGlobal("cancelAnimationFrame", () => {});
    host = document.createElement("div");
    document.body.append(host);
    store = new PromptInputStore();
    store.inputText = "raw draft";
    store.pastedBlocks = [
      {
        id: "paste",
        text: "pasted context",
        lineCount: 1,
        charCount: 14,
        preview: "pasted context",
      },
    ];
    onSend = vi.fn(
      () =>
        new Promise<void>((ok, fail) => {
          resolve = ok;
          reject = fail;
        }),
    );
    component = mount(PromptInput, {
      target: host,
      props: { inputStore: store, onSend, hasRun: true, cwd: "" },
    });
    flushSync();
  });
  afterEach(async () => {
    await unmount(component);
    host.remove();
    vi.unstubAllGlobals();
  });
  async function settle() {
    for (let i = 0; i < 8; i++) await Promise.resolve();
    flushSync();
  }
  it("retains the exact raw draft on failure and does not duplicate pasted text on retry", async () => {
    component.triggerSend();
    component.triggerSend();
    await settle();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(store.inputText).toBe("raw draft");
    reject(new Error("offline"));
    await settle();
    expect(store.inputText).toBe("raw draft");
    component.triggerSend();
    await settle();
    expect(onSend.mock.calls.map(([text]) => text)).toEqual([
      "pasted context\n\nraw draft",
      "pasted context\n\nraw draft",
    ]);
    resolve();
    await settle();
    expect(store.inputText).toBe("");
    expect(store.pastedBlocks).toEqual([]);
  });
  it("keeps edits made while the backend is accepting a message", async () => {
    component.triggerSend();
    await settle();
    store.inputText = "next draft";
    resolve();
    await settle();
    expect(store.inputText).toBe("next draft");
  });
  it("does not clear a restored session's identical draft", async () => {
    component.triggerSend();
    await settle();
    component.restoreSnapshot(store.getSnapshot());
    resolve();
    await settle();
    expect(store.inputText).toBe("raw draft");
  });
});
