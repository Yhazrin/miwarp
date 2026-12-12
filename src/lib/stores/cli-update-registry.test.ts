import { beforeEach, describe, expect, it, vi } from "vitest";
import { createCliUpdateRegistry } from "./cli-update-registry.svelte";
import * as api from "$lib/api";
import { loadCliInfo } from "./cli-info.svelte";
vi.mock("./cli-info.svelte", () => ({ loadCliInfo: vi.fn() }));
vi.mock("$lib/api", () => ({ detectCliTool: vi.fn(), runCliUpdate: vi.fn() }));
vi.mock("$lib/utils/debug", () => ({ dbg: vi.fn(), dbgWarn: vi.fn() }));
const detect = vi.mocked(api.detectCliTool);
const update = vi.mocked(api.runCliUpdate);
const info = (extra: Partial<api.DetectCliToolResult> = {}): api.DetectCliToolResult => ({
  tool_id: "codex",
  found: true,
  version: "codex-cli 0.100.0",
  latest_version: "0.101.0",
  install_method: "npm",
  install_path: "/usr/local/bin/codex",
  ...extra,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
let cache: Map<string, string>;
beforeEach(() => {
  vi.resetAllMocks();
  cache = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => cache.get(key),
    setItem: (key: string, value: string) => cache.set(key, value),
  });
  detect.mockResolvedValue(info());
  update.mockResolvedValue({ success: true, stdout: "done", stderr: "" });
});
describe("CLI inventory and update lifecycle", () => {
  it.each(["claude-code", "codex", "mimo", "ccswitch"])(
    "checks installed and remote versions for %s",
    async (id) => {
      const registry = createCliUpdateRegistry();
      await registry.checkTool(id);
      expect(detect).toHaveBeenCalledWith(id);
      expect(registry.getEntry(id)).toMatchObject({
        installedVersion: "0.100.0",
        latestVersion: "0.101.0",
        status: "update_available",
      });
    },
  );
  it("does not offer downgrades", async () => {
    detect.mockResolvedValue(info({ version: "0.102.0" }));
    const registry = createCliUpdateRegistry();
    await registry.checkTool("codex");
    expect(registry.getEntry("codex")?.status).toBe("up_to_date");
  });
  it("retains local detection when the remote registry fails", async () => {
    detect.mockResolvedValue(info({ latest_version: null, check_error: "offline" }));
    const registry = createCliUpdateRegistry();
    await registry.checkTool("codex");
    expect(registry.getEntry("codex")).toMatchObject({
      status: "installed",
      error: "offline",
      installedVersion: "0.100.0",
    });
  });
  it("distinguishes missing installations from failed probes", async () => {
    const registry = createCliUpdateRegistry();
    detect.mockResolvedValueOnce(info({ found: false, version: null }));
    await registry.checkTool("codex");
    expect(registry.getEntry("codex")?.status).toBe("not_installed");
    detect.mockRejectedValueOnce(new Error("IPC failed"));
    await registry.checkTool("codex");
    expect(registry.getEntry("codex")?.status).toBe("error");
  });
  it("does not install over an unrecognized existing binary", async () => {
    detect.mockResolvedValue(info({ install_method: "unknown" }));
    const registry = createCliUpdateRegistry();
    await registry.checkTool("codex");
    expect(registry.canAutoUpdate("codex")).toBe(false);
    await expect(registry.installOrUpdate("codex")).rejects.toThrow();
    expect(update).not.toHaveBeenCalled();
  });
  it("deduplicates checks and honors the automatic freshness interval", async () => {
    const registry = createCliUpdateRegistry();
    const pending = deferred<api.DetectCliToolResult>();
    detect.mockReturnValue(pending.promise);
    const first = registry.checkAll();
    const second = registry.checkAll();
    expect(detect).toHaveBeenCalledTimes(4);
    pending.resolve(info());
    await Promise.all([first, second]);
    await registry.checkAll(true);
    expect(detect).toHaveBeenCalledTimes(4);
    await registry.checkAll();
    expect(detect).toHaveBeenCalledTimes(8);
  });
  it("waits for existing checks, deduplicates updates, and awaits fresh verification", async () => {
    const registry = createCliUpdateRegistry();
    const pending = deferred<api.UpdateCliResult>();
    update.mockReturnValue(pending.promise);
    const first = registry.installOrUpdate("codex");
    const second = registry.installOrUpdate("codex");
    await Promise.resolve();
    expect(update).toHaveBeenCalledTimes(1);
    expect(registry.isInstalling).toBe(true);
    detect.mockResolvedValue(info({ version: "0.101.0" }));
    pending.resolve({ success: true, stdout: "done", stderr: "" });
    await Promise.all([first, second]);
    expect(registry.getEntry("codex")).toMatchObject({
      installedVersion: "0.101.0",
      status: "up_to_date",
    });
    expect(loadCliInfo).toHaveBeenCalledWith(true, "codex");
    expect(registry.isInstalling).toBe(false);
  });
  it("keeps an installer failure visible without overwriting it with a check", async () => {
    update.mockResolvedValue({ success: false, stdout: "", stderr: "EACCES" });
    const registry = createCliUpdateRegistry();
    await registry.installOrUpdate("codex");
    expect(registry.getEntry("codex")).toMatchObject({ status: "install_failed", error: "EACCES" });
    expect(detect).not.toHaveBeenCalled();
  });
  it("reports failed verification if the active installation did not change", async () => {
    const registry = createCliUpdateRegistry();
    await registry.checkTool("codex");
    const result = await registry.installOrUpdate("codex");
    expect(result.success).toBe(false);
    expect(registry.getEntry("codex")?.status).toBe("install_failed");
  });
  it("blocks simultaneous updates of different tools", async () => {
    const pending = deferred<api.UpdateCliResult>();
    update.mockReturnValue(pending.promise);
    const registry = createCliUpdateRegistry();
    const first = registry.installOrUpdate("codex");
    await expect(registry.installOrUpdate("mimo")).rejects.toThrow();
    pending.resolve({ success: false, stdout: "", stderr: "cancelled" });
    await first;
  });
  it("does not restore persisted busy flags or override trusted URLs", () => {
    cache.set(
      "ocv:cli-update-registry",
      JSON.stringify([
        {
          id: "codex",
          status: "installing",
          installedVersion: "0.100.0",
          docsUrl: "https://invalid.example",
        },
      ]),
    );
    const registry = createCliUpdateRegistry();
    registry.loadCache();
    expect(registry.getEntry("codex")).toMatchObject({
      status: "installed",
      docsUrl: "https://github.com/openai/codex",
    });
  });
  it("discards late results after a registry reset", async () => {
    const pending = deferred<api.DetectCliToolResult>();
    detect.mockReturnValue(pending.promise);
    const registry = createCliUpdateRegistry();
    const check = registry.checkTool("codex");
    registry.reset();
    pending.resolve(info());
    await check;
    expect(registry.getEntry("codex")?.status).toBe("unknown");
  });
});
