import { expect, it, vi } from "vitest";

import { createEvidence } from "./evidence.js";
import { createEvidenceBundle } from "./evidenceBundle.js";
import {
  inspectEvidenceLinks,
  selectEvidenceRecords,
  summarizeEvidenceBundle,
} from "./evidenceRecordSummary.js";
import { nativeValueFlowMetadataSchema } from "./native/nativeValueFlow.js";

it("only parses flow for the returned page of address-matched edits", () => {
  const edit = (address: string, name: string) => {
    const procedure = { address, name };
    return createEvidence(
      { path: "/fixtures/native.exe", format: "pe", sha256: "a".repeat(64) },
      { id: "provider", name: "Provider", version: "1" },
      {
        operation: "annotate_native_function",
        parameters: {},
        result: {
          annotations: procedure,
          dossier: {
            procedure,
            native_value_flow: { available: false, reason: name },
          },
        },
      },
    );
  };
  const first = edit("space:0x10", "first");
  const second = edit("space:0x10", "second");
  const bundle = createEvidenceBundle([
    first,
    second,
    edit("other:0x10", "other"),
  ]);
  const [expected, name] =
    first.evidence_id > second.evidence_id
      ? ([first, "first"] as const)
      : ([second, "second"] as const);
  const filters = { procedure_address: "space:0x10" };
  const parse = vi.spyOn(nativeValueFlowMetadataSchema, "safeParse");
  try {
    expect(selectEvidenceRecords(bundle, filters).matching_records).toBe(2);
    const padded = { procedure_address: "space:0x010" };
    expect(selectEvidenceRecords(bundle, padded).matching_records).toBe(0);
    expect(inspectEvidenceLinks(bundle, filters).matching_records).toBe(2);
    expect(parse).not.toHaveBeenCalled();
    const page = summarizeEvidenceBundle(bundle, filters, {
      offset: 1,
      limit: 1,
    });
    expect(page.matching_records).toBe(2);
    expect(page.records).toMatchObject([
      {
        evidence_id: expected.evidence_id,
        native_dossier: {
          available: true,
          procedure_address: "space:0x10",
          procedure_name: name,
          value_flow: { status: "unavailable", reason: name },
        },
      },
    ]);
    expect(parse).toHaveBeenCalledTimes(1);
  } finally {
    parse.mockRestore();
  }
});
