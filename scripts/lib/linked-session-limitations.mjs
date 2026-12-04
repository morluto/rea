import { inlineLinkedSessionLimitations } from "#dist/application/binary/SessionLimitationContext.js";
import { parseEvidence } from "#dist/domain/evidence.js";
import { requireMcpLifecycleResult } from "./mcp-verifier-results.mjs";

/**
 * Read the limitations that apply to the results of one MCP session. A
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
    const sourceEvidence = [];
    for (const id of evidence.evidence_links)
      sourceEvidence.push(await record(id));
    // A result's links name the sources its execution carried.
    return inlineLinkedSessionLimitations({
      limitations: evidence.limitations,
      sourceEvidence,
    }).limitations;
  };
};
