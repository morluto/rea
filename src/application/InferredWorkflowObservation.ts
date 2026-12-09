/** Observation fields shared by inferred workflows that link supporting Evidence. */
export const inferredWorkflowObservation = (result: {
  readonly limitations: readonly string[];
  readonly evidence_links: readonly string[];
}) => ({
  result,
  confidence: "inferred" as const,
  authority: "analyst-inference" as const,
  limitations: result.limitations,
  evidenceLinks: result.evidence_links,
});
