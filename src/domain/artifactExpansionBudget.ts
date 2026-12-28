const ARTIFACT_EXPANSION_RATIO = 500;
const MINIMUM_ARTIFACT_EXPANDED_BYTES = 256 * 1024 * 1024;

export const artifactExpansionBudgetBytes = (
  archiveBytes: number,
  expandedBytes?: number,
): number =>
  expandedBytes ??
  Math.max(
    MINIMUM_ARTIFACT_EXPANDED_BYTES,
    Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.floor(archiveBytes) * ARTIFACT_EXPANSION_RATIO,
    ),
  );
