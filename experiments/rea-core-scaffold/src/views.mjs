import { makeEvidence } from "./evidence.mjs";
import { ReaError } from "./errors.mjs";

const MAX_PAGE = 500;

/** Project retained Evidence to a bounded view: smallest sufficient answer, full Evidence stays retrievable. */
export function projectView(parent, view, authorization) {
  const result = parent.normalized_result ?? {};
  const collections = Object.fromEntries(Object.entries(result).filter(([, v]) => Array.isArray(v)).map(([k, v]) => [k, v.length]));
  const base = { operation: "inspect_analysis_view", subject: { parent_evidence_id: parent.evidence_id }, provider: "rea-core/views", authorization };
  if (!view || view.kind === "summary")
    return makeEvidence({
      ...base, authority: "derived", confidence: "high",
      result: {
        parent_evidence_id: parent.evidence_id, parent_operation: parent.operation, parent_subject: parent.subject,
        parent_coverage: parent.coverage, collections, summary: result.summary ?? null, unknown_count: parent.unknowns.length,
        limitations: parent.limitations,
      },
      coverage: { status: "complete", examined: Object.keys(collections).length, total: Object.keys(collections).length },
    });
  if (view.kind === "page") {
    const rows = result[view.collection];
    if (!Array.isArray(rows))
      throw new ReaError("invalid_request", `Unknown collection: ${JSON.stringify(view.collection)}`, `Choose one of: ${Object.keys(collections).join(", ") || "(none)"}.`);
    const offset = Number.isInteger(view.offset) && view.offset >= 0 ? view.offset : 0;
    const limit = Number.isInteger(view.limit) && view.limit > 0 ? Math.min(view.limit, MAX_PAGE) : 32;
    const page = rows.slice(offset, offset + limit);
    const next = offset + page.length;
    const exhausted = next >= rows.length;
    return makeEvidence({
      ...base, authority: "derived", confidence: "high",
      result: { parent_evidence_id: parent.evidence_id, collection: view.collection, offset, rows: page },
      coverage: { status: exhausted && offset === 0 ? "complete" : "page", examined: page.length, total: rows.length, next_offset: exhausted ? null : next, exhausted },
    });
  }
  throw new ReaError("invalid_request", `Unknown view kind: ${JSON.stringify(view.kind)}`, 'Use {"kind":"summary"} or {"kind":"page","collection":…,"offset":0,"limit":32}.');
}
