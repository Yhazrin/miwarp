import { beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "$lib/api";
import { createPlatformHandlers, type PlatformHandlerContext } from "./use-platform-handlers";

vi.mock("$lib/api", () => ({
  updateAgentSettings: vi.fn(),
  updateUserSettings: vi.fn(),
  updateRunModel: vi.fn(),
  updateCliConfig: vi.fn(),
  detectLocalProxy: vi.fn(),
}));
vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn(), dbgWarn: vi.fn() }));

function scenario() {
  const store = {
    agent: "codex",
    run: { id: "one", model: "model-a" } as { id: string; model: string } | null,
    model: "model-a",
    platformId: "anthropic",
    sessionAlive: true,
    sendSilentCommand: vi.fn().mockResolvedValue(true),
  };
  const handlers = createPlatformHandlers({
    store,
    getCurrentEffort: () => "",
    getSettings: () => ({ auth_mode: "cli" }),
    setLocalProxyStatuses: vi.fn(),
    setLastKnownGoodModel: vi.fn(),
  } as unknown as PlatformHandlerContext);
  return { store, ...handlers };
}

describe("runtime model isolation", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.updateRunModel).mockResolvedValue(undefined);
    vi.mocked(api.detectLocalProxy).mockResolvedValue({
      proxyId: "ccswitch",
      baseUrl: "http://localhost",
      running: true,
      needsAuth: false,
    });
  });

  it("saves model and effort per agent and resets effort on model change", async () => {
    const flow = scenario();
    await flow.handleEffortChange("high");
    await flow.handleModelChange("model-b");
    expect(api.updateAgentSettings).toHaveBeenNthCalledWith(1, "codex", {
      model: "model-a",
      effort: "high",
    });
    expect(api.updateAgentSettings).toHaveBeenNthCalledWith(2, "codex", {
      model: "model-b",
      effort: "",
    });
    expect(flow.store.run?.model).toBe("model-b");
    expect(api.updateCliConfig).not.toHaveBeenCalled();
    expect(api.updateUserSettings).not.toHaveBeenCalled();
  });

  it("does not redirect a pending Claude model write into a different run", async () => {
    const flow = scenario();
    flow.store.agent = "claude";
    const pending = flow.handleModelChange("claude-model");
    flow.store.agent = "codex";
    flow.store.run = { id: "two", model: "model-c" };
    flow.store.model = "model-c";
    await pending;
    expect(api.updateRunModel).toHaveBeenCalledWith("one", "claude-model");
    expect(api.updateRunModel).not.toHaveBeenCalledWith("two", expect.anything());
    expect(flow.store.model).toBe("model-c");
  });

  it("ignores a local proxy probe returning after switching to Codex", async () => {
    const flow = scenario();
    flow.store.agent = "claude";
    flow.store.run = null;
    const pending = flow.checkAllLocalProxies();
    flow.store.agent = "codex";
    await pending;
    expect(api.detectLocalProxy).toHaveBeenCalled();
    expect(api.updateUserSettings).not.toHaveBeenCalled();
    expect(flow.store.model).toBe("model-a");
  });
});
