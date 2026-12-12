import type { PromptInputSnapshot } from "$lib/types";

/** Snapshot elements retain identity; edits replace the relevant element or list. */
export function isSamePromptDraft(a: PromptInputSnapshot, b: PromptInputSnapshot): boolean {
  return (
    a.text === b.text &&
    sameItems(a.attachments, b.attachments) &&
    sameItems(a.pastedBlocks, b.pastedBlocks) &&
    sameItems(a.pathRefs ?? [], b.pathRefs ?? [])
  );
}

function sameItems<T>(a: T[], b: T[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}
