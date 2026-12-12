import { describe, expect, it } from "vitest";
import { compareCliVersions as compare, normalizeCliVersion as normalize } from "./cli-version";
describe("CLI versions", () => {
  it.each([
    ["codex-cli 0.100.0", "0.100.0"],
    ["2.1.0 (Claude Code)", "2.1.0"],
    ["v1.2.3", "1.2.3"],
    ["1.2.3-beta.2+build.4", "1.2.3-beta.2"],
    ["unknown", null],
  ])("normalizes %s", (raw, expected) => expect(normalize(raw)).toBe(expected));
  it.each([
    ["1.9.0", "1.10.0", -1],
    ["2.0.0", "1.0.0", 1],
    ["1.0.0", "1.0.0", 0],
    ["1.0.0-beta.2", "1.0.0-beta.10", -1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-1", "1.0.0-alpha", -1],
  ] as const)("compares %s to %s", (a, b, expected) => expect(compare(a, b)).toBe(expected));
  it("does not call an unknown remote version current", () =>
    expect(compare("1.0.0", null)).toBeNull());
});
