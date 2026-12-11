import { makeEvidence, requireVerified } from "./evidence.mjs";
import { ReaError } from "./errors.mjs";

function inventory(ev) {
  if (ev.operation === "analyze_javascript_application")
    return { scope: "modules", map: new Map(ev.normalized_result.modules.map((m) => [m.path, m.sha256])) };
  if (ev.operation === "inspect_artifact") return { scope: "root", map: new Map([["<root>", ev.subject.sha256]]) };
  throw new ReaError("invalid_request", `compare_artifacts does not support ${ev.operation} evidence.`, "Use analyze_javascript_application or inspect_artifact evidence.");
}

/** Equality is concluded only when both sides were completely observed; differences are always reportable. */
export function compareArtifacts(left, right, authorization) {
  requireVerified(left, "left evidence");
  requireVerified(right, "right evidence");
  if (left.operation !== right.operation)
    throw new ReaError("invalid_request", "Both sides must come from the same operation.", "Compare like with like.");
  const a = inventory(left), b = inventory(right);
  const added = [], removed = [], changed = [];
  let unchanged = 0;
  for (const [p, h] of b.map) { if (!a.map.has(p)) added.push(p); else if (a.map.get(p) !== h) changed.push(p); else unchanged++; }
  for (const p of a.map.keys()) if (!b.map.has(p)) removed.push(p);
  [added, removed, changed].forEach((l) => l.sort());
  const different = added.length + removed.length + changed.length > 0;
  const bothComplete = left.coverage.status === "complete" && right.coverage.status === "complete";
  const equality = different ? "different" : bothComplete ? "equal" : "unknown";
  return makeEvidence({
    operation: "compare_artifacts",
    subject: { left_evidence_id: left.evidence_id, right_evidence_id: right.evidence_id },
    provider: "rea-core/compare", authority: "derived", confidence: "high", authorization,
    result: { scope: a.scope, equality, added, removed, changed, unchanged_count: unchanged },
    limitations: [
      "Static equality of observed bytes does not establish unchanged runtime behavior.",
      ...(equality === "unknown" ? ["Equality not concluded: at least one side has incomplete coverage."] : []),
    ],
    unknowns: equality === "unknown" ? [{ reason: "incomplete-coverage" }] : [],
    coverage: { status: bothComplete ? "complete" : "partial", examined: a.map.size + b.map.size, total: a.map.size + b.map.size },
  });
}
