/** Extract a version from `codex-cli 1.2.3`, `v1.2.3`, or Claude's suffixed output. */
export function normalizeCliVersion(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  return (
    raw.match(
      /(?:^|\s|v)(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z.-]+)?(?=$|\s|,)/,
    )?.[1] ?? null
  );
}

/** Semver precedence; null means unknown and must not be presented as up to date. */
export function compareCliVersions(a: string | null, b: string | null): number | null {
  if (!a || !b) return null;
  const [coreA, ...preA] = a.split("-");
  const [coreB, ...preB] = b.split("-");
  const partsA = coreA.split(".").map(Number);
  const partsB = coreB.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] !== partsB[i]) return partsA[i] < partsB[i] ? -1 : 1;
  }
  if (!preA.length || !preB.length) return preA.length === preB.length ? 0 : preA.length ? -1 : 1;
  const left = preA.join("-").split(".");
  const right = preB.join("-").split(".");
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    if (left[i] === right[i]) continue;
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    const ln = /^\d+$/.test(left[i]),
      rn = /^\d+$/.test(right[i]);
    if (ln && rn) return Number(left[i]) < Number(right[i]) ? -1 : 1;
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}
