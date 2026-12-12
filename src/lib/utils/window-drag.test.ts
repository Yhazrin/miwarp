// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { startWindowDragFromEvent } from "./window-drag";

const mocks = vi.hoisted(() => ({
  isDesktop: vi.fn(() => true),
  startDragging: vi.fn(async () => {}),
}));
vi.mock("$lib/transport", () => ({ getTransport: () => mocks }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => mocks }));

function press(html: string, button = 0): MouseEvent {
  document.body.innerHTML = html;
  const event = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button });
  document.body.querySelector("span")!.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isDesktop.mockReturnValue(true);
});

describe("window dragging", () => {
  it("starts only once when global and local handlers receive the same event", async () => {
    const event = press("<div><span>Titlebar</span></div>");
    await Promise.all([startWindowDragFromEvent(event), startWindowDragFromEvent(event)]);
    expect(mocks.startDragging).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it.each([
    "<button><span>Action</span></button>",
    '<div role="tab"><span>Context</span></div>',
    '<div role="slider"><span>Zoom</span></div>',
    '<div role="switch"><span>Glass</span></div>',
    '<div role="separator"><span>Resize</span></div>',
    '<div tabindex="0"><span>Control</span></div>',
    '<div contenteditable=""><span>Edit</span></div>',
    '<div contenteditable="plaintext-only"><span>Edit</span></div>',
    "<div data-no-drag><span>Control</span></div>",
  ])("preserves interaction with %s", async (html) => {
    const event = press(html);
    await startWindowDragFromEvent(event);
    expect(mocks.startDragging).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("does not suppress browser pointer behavior", async () => {
    mocks.isDesktop.mockReturnValue(false);
    const event = press("<div><span>Titlebar</span></div>");
    await startWindowDragFromEvent(event);
    expect(mocks.startDragging).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  it("ignores secondary clicks and already-handled events", async () => {
    await startWindowDragFromEvent(press("<div><span>Titlebar</span></div>", 2));
    const event = press("<div><span>Titlebar</span></div>");
    event.preventDefault();
    await startWindowDragFromEvent(event);
    expect(mocks.startDragging).not.toHaveBeenCalled();
  });
});
