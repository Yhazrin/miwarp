// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyVisualPerformance, supportsNativeWindowGlass } from "./window-display";

const platform = vi.hoisted(() => ({ IS_MAC: true, IS_WINDOWS: false }));
const transport = vi.hoisted(() => ({ isDesktop: vi.fn(() => true) }));
vi.mock("$lib/utils/platform", () => platform);
vi.mock("$lib/transport", () => ({ getTransport: () => transport }));

beforeEach(() => {
  platform.IS_MAC = true;
  platform.IS_WINDOWS = false;
  transport.isDesktop.mockReturnValue(true);
  document.documentElement.className = "dark native-glass-enabled";
});

describe("window display", () => {
  it("only enables native glass on supported desktop hosts", () => {
    expect(supportsNativeWindowGlass()).toBe(true);
    transport.isDesktop.mockReturnValue(false);
    expect(supportsNativeWindowGlass()).toBe(false);
    transport.isDesktop.mockReturnValue(true);
    platform.IS_MAC = false;
    expect(supportsNativeWindowGlass()).toBe(false);
    platform.IS_WINDOWS = true;
    expect(supportsNativeWindowGlass()).toBe(true);
  });

  it("recovers invalid saved modes to the platform default", () => {
    applyVisualPerformance("broken");
    expect(document.documentElement.classList.contains("perf-quality")).toBe(true);
    platform.IS_MAC = false;
    platform.IS_WINDOWS = true;
    applyVisualPerformance("broken");
    expect(document.documentElement.classList.contains("perf-performance")).toBe(true);
    expect(document.documentElement.classList.contains("perf-quality")).toBe(false);
  });

  it("switches tiers without discarding theme or material classes", () => {
    applyVisualPerformance("quality");
    applyVisualPerformance("balanced");
    expect(document.documentElement.className.split(" ").sort()).toEqual(
      ["dark", "native-glass-enabled", "platform-macos", "perf-balanced"].sort(),
    );
  });
});
