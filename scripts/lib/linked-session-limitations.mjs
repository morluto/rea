import { inlineLinkedSessionLimitations } from "#dist/application/binary/SessionLimitationContext.js";
import {
  evidenceTargetIdentity,
  parseEvidence,
} from "#dist/domain/evidence.js";
import { sameTargetIdentity } from "#dist/domain/targetIdentity.js";
import { requireMcpLifecycleResult } from "./mcp-verifier-results.mjs";

/**
 * Read the limitations a persistent MCP result delivers by reference. A
 * persistent MCP session states its session limitations once, in a record
 * that each result links, and the result carries one reference to it. The
 * reader reads each linked record once with get_evidence_bundle, as an agent
 * does, and restores the referenced text with the session owner's reader. A
 * linked record that the session cannot return fails the read.
 *
 * `reply` calls one tool in the session and returns its raw MCP result.
 */
export const linkedSessionLimitationReader = (reply) => {
  const records = new Map();
  const record = async (id) => {
    if (!records.has(id)) {
      const [found] = requireMcpLifecycleResult(
        await reply("get_evidence_bundle", {
          detail: "records",
          filters: { evidence_id: id },
        }),
        "get_evidence_bundle",
      ).records;
      if (found?.evidence_id !== id)
        throw new Error(`Linked Evidence ${id} is missing from the session`);
      records.set(id, parseEvidence(found));
    }
    return records.get(id);
  };
  return async (evidence) => {
    const target = evidenceTargetIdentity(evidence);
    const sourceEvidence = [];
    for (const id of evidence.evidence_links) {
      const source = await record(id);
      const sourceTarget = evidenceTargetIdentity(source);
      if (
        target !== null &&
        sourceTarget !== null &&
        sameTargetIdentity(target, sourceTarget) &&
        evidence.provider.id === source.provider.id &&
        evidence.analysis_profile?.digest === source.analysis_profile?.digest
      )
        sourceEvidence.push(source);
    }
    const delivered = inlineLinkedSessionLimitations({
      limitations: evidence.limitations,
      sourceEvidence,
    }).limitations;
    // Reference delivery removes shared text from the call. Only text the
    // linked record restored proves that an agent could follow its reference.
    const inline = new Set(evidence.limitations);
    return delivered.filter((text) => !inline.has(text));
  };
};
