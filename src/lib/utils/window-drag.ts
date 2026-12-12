// Dynamic import — desktop-only feature, breaks in browser (WS) mode
import { getTransport } from "$lib/transport";

const INTERACTIVE_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "[role='button']",
  "[role='tab']",
  "[role='slider']",
  "[role='switch']",
  "[role='menuitem']",
  "[role='combobox']",
  "[role='separator']",
  "[tabindex]:not([tabindex='-1'])",
  "[data-no-drag]",
  "[contenteditable]:not([contenteditable='false'])",
  ".no-drag",
].join(",");

export async function startWindowDragFromEvent(event: PointerEvent | MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || !getTransport().isDesktop()) return;
  if ("isPrimary" in event && !event.isPrimary) return;

  const target = event.target;
  if (!(target instanceof Element)) return;

  // Don't drag if clicking on interactive elements
  if (target.closest(INTERACTIVE_SELECTOR)) {
    return;
  }

  // The global titlebar capture handler and local drag spacers can see the same
  // event; defaultPrevented above ensures only one native drag is requested.

  event.preventDefault();

  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().startDragging();
  } catch (error) {
    console.warn("[window-drag] startDragging failed", error);
  }
}
