import { expect, it } from "vitest";

import { deliverSessionLimitations } from "../../../src/application/binary/SessionLimitationContext.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { selectEvidenceRecords } from "../../../src/domain/evidenceRecordSummary.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";

type Reply = (
  name: string,
  args: { readonly filters: { readonly evidence_id: string } },
) => Promise<unknown>;

interface LinkedSessionLimitations {
  readonly linkedSessionLimitationReader: (reply: Reply) => (
    evidence: Pick<Evidence, "subject" | "provider" | "analysis_profile"> & {
      readonly evidence_links: readonly string[];
      readonly limitations: readonly string[];
    },
  ) => Promise<string[]>;
}

const readerModule = (): Promise<LinkedSessionLimitations> =>
  import(
    new URL(
      "../../../scripts/lib/linked-session-limitations.mjs",
      import.meta.url,
    ).href
  ) as Promise<LinkedSessionLimitations>;

/** A reference-mode result and the session record it links. */
const referencedResult = (sha256 = "a".repeat(64)) => {
  const delivered = deliverSessionLimitations(
    createAnalysisExecution(
      null,
      { id: "fixture", name: "Fixture", version: "1" },
      { limitations: ["call", "a", "b"], sessionLimitations: ["a", "b"] },
    ),
    { path: "/fixtures/target.elf", sha256, format: "elf" },
    "reference",
  );
  if (!delivered.ok) throw delivered.error;
  const [context] = delivered.value.sourceEvidence ?? [];
  if (context === undefined) throw new Error("No session record");
  return {
    context,
    result: {
      subject: context.subject,
      provider: context.provider,
      analysis_profile: context.analysis_profile,
      evidence_links: [context.evidence_id],
      limitations: delivered.value.limitations,
    },
  };
};

/** A session that answers get_evidence_bundle record reads from `records`. */
const session = (records: readonly Evidence[]) => {
  const calls: unknown[] = [];
  const reply: Reply = async (name, args) => {
    calls.push([name, args]);
    const selection = selectEvidenceRecords({ records }, args.filters);
    return {
      content: [{ type: "text", text: JSON.stringify({ result: selection }) }],
      structuredContent: { result: selection },
    };
  };
  return { calls, reply };
};

it("restores the session limitations from the linked record, reading it once", async () => {
  const { linkedSessionLimitationReader } = await readerModule();
  const { context, result } = referencedResult();
  const { calls, reply } = session([context]);
  const read = linkedSessionLimitationReader(reply);
  expect(result.limitations).not.toContain("a");
  expect(await read(result)).toEqual(["a", "b"]);
  expect(await read(result)).toEqual(["a", "b"]);
  expect(calls).toEqual([
    [
      "get_evidence_bundle",
      { detail: "records", filters: { evidence_id: context.evidence_id } },
    ],
  ]);
});

it("does not count inline text as a limitation delivered by reference", async () => {
  const { linkedSessionLimitationReader } = await readerModule();
  const { context, result } = referencedResult();
  const read = linkedSessionLimitationReader(session([context]).reply);
  const inline = {
    ...result,
    limitations: ["call", "a", "b"],
    evidence_links: [],
  };
  expect(await read(inline)).toEqual([]);
  expect(
    await read({ ...inline, evidence_links: result.evidence_links }),
  ).toEqual([]);
});

it("does not restore another target's context even when its reference and link agree", async () => {
  const { linkedSessionLimitationReader } = await readerModule();
  const { result } = referencedResult();
  const other = referencedResult("b".repeat(64));
  expect(
    await linkedSessionLimitationReader(session([other.context]).reply)({
      ...result,
      evidence_links: other.result.evidence_links,
      limitations: other.result.limitations,
    }),
  ).toEqual([]);
});

it("fails when the session does not return a linked record", async () => {
  const { linkedSessionLimitationReader } = await readerModule();
  const { context, result } = referencedResult();
  await expect(
    linkedSessionLimitationReader(session([]).reply)(result),
  ).rejects.toThrow(
    `Linked Evidence ${context.evidence_id} is missing from the session`,
  );
});
