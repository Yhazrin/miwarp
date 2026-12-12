import { describe, expect, it } from "vitest";
import { getInvokeTimeoutMs } from "./contract";

describe("CLI update deadlines", () => {
  it.each([
    "run_cli_update",
    "update_claude_cli",
    "update_codex_cli",
    "update_mimo_cli",
    "update_ccswitch",
  ])("lets %s finish before the transport times out", (command) => {
    expect(getInvokeTimeoutMs(command)).toBeGreaterThan(300_000 + 10_000);
  });
  it("keeps ordinary IPC requests bounded", () => {
    expect(getInvokeTimeoutMs("get_settings")).toBe(30_000);
  });
});
