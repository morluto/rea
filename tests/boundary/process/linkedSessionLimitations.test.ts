import { expect, it } from "vitest";

import { deliverSessionLimitations } from "../../../src/application/binary/SessionLimitationContext.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { selectEvidenceRecords } from "../../../src/domain/evidenceRecordSummary.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";

type Reply = (
  name: string,
  args: { readonly filters: { readonly evidence_id: string } },
) => Promise<unknown>;

interface LinkedSessionLimitations {
  readonly linkedSessionLimitationReader: (
    reply: Reply,
  ) => (evidence: {
    readonly evidence_links: readonly string[];
    readonly limitations: readonly string[];
  }) => Promise<string[]>;
}

const readerModule = (): Promise<LinkedSessionLimitations> =>
  import(
    new URL(
      "../../../scripts/lib/linked-session-limitations.mjs",
      import.meta.url,
    ).href
  ) as Promise<LinkedSessionLimitations>;

/** A reference-mode result and the session record it links. */
const referencedResult = () => {
  const delivered = deliverSessionLimitations(
    createAnalysisExecution(
      null,
      { id: "fixture", name: "Fixture", version: "1" },
      { limitations: ["call", "a", "b"], sessionLimitations: ["a", "b"] },
    ),
    unknownTarget("not-observed"),
    "reference",
  );
  if (!delivered.ok) throw delivered.error;
  const [context] = delivered.value.sourceEvidence ?? [];
  if (context === undefined) throw new Error("No session record");
  return {
    context,
    result: {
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
  const inline = { limitations: ["call", "a", "b"], evidence_links: [] };
  expect(await read(inline)).toEqual([]);
  expect(
    await read({ ...inline, evidence_links: result.evidence_links }),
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
