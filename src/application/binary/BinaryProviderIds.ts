import { NATIVE_ANALYSIS_PROVIDER_IDS } from "../../domain/providerSelection.js";

export const assertBinaryLaneProviderIds = (
  wiredIds: readonly string[],
): void => {
  const wired = new Set(wiredIds);
  const missing = [...NATIVE_ANALYSIS_PROVIDER_IDS].filter(
    (id) => !wired.has(id),
  );
  const extra = wiredIds.filter((id) => !NATIVE_ANALYSIS_PROVIDER_IDS.has(id));
  if (missing.length > 0 || extra.length > 0)
    throw new TypeError(
      `Binary lane mismatch: missing ${missing.join(", ") || "none"}, unexpected ${extra.join(", ") || "none"}`,
    );
};
