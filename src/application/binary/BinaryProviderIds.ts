export const BINARY_ANALYSIS_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "hopper",
  "ghidra",
  "ida",
  "kuna",
]);

export const assertBinaryLaneProviderIds = (
  wiredIds: readonly string[],
): void => {
  const wired = new Set(wiredIds);
  const missing = [...BINARY_ANALYSIS_PROVIDER_IDS].filter(
    (id) => !wired.has(id),
  );
  const extra = wiredIds.filter((id) => !BINARY_ANALYSIS_PROVIDER_IDS.has(id));
  if (missing.length > 0 || extra.length > 0)
    throw new TypeError(
      `Binary lane mismatch: missing ${missing.join(", ") || "none"}, unexpected ${extra.join(", ") || "none"}`,
    );
};
