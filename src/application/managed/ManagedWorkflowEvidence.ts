/** Observation fields shared by the managed inference workflows. */
export const managedInferenceObservation = (result: {
  readonly limitations: readonly string[];
  readonly evidence_links: readonly string[];
}) => ({
  result,
  confidence: "inferred" as const,
  authority: "analyst-inference" as const,
  limitations: result.limitations,
  evidenceLinks: result.evidence_links,
});
