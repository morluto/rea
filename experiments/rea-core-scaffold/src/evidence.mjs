import { createHash } from "node:crypto";
import { ReaError } from "./errors.mjs";

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Deterministic JSON: sorted keys, undefined dropped. Basis of every digest. */
export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

/** Observation = read directly; derivation = computed from observations;
 *  inference = heuristic judgement; unknown = could not be established. */
export const AUTHORITY = Object.freeze(["observed", "derived", "inferred", "unknown"]);
export const COVERAGE = Object.freeze(["complete", "partial", "page", "unknown"]);
export const SCHEMA = "rea-core/evidence/v1";

export function makeEvidence({
  operation, subject, provider, authority, confidence, authorization,
  result, limitations = [], unknowns = [], coverage,
}) {
  if (!AUTHORITY.includes(authority)) throw new TypeError(`bad authority: ${authority}`);
  if (!coverage || !COVERAGE.includes(coverage.status)) throw new TypeError("coverage.status required");
  const body = {
    schema: SCHEMA, operation, subject, provider, authority, confidence,
    authorization, normalized_result: result, limitations, unknowns, coverage,
  };
  const digest = sha256(canonical(body));
  return { ...body, evidence_id: `ev_${digest.slice(0, 16)}`, digest };
}

export function verifyEvidence(ev) {
  if (!ev || typeof ev !== "object" || ev.schema !== SCHEMA) return false;
  const { evidence_id: id, digest, ...body } = ev;
  const d = sha256(canonical(body));
  return d === digest && id === `ev_${d.slice(0, 16)}`;
}

export function requireVerified(ev, label = "evidence") {
  if (!verifyEvidence(ev))
    throw new ReaError(
      "evidence_integrity_mismatch",
      `${label} failed digest verification.`,
      "Re-create the evidence with the producing tool; do not hand-edit evidence files.",
    );
  return ev;
}
