import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import {
  analysisViewCaptureEvidence,
  analysisViewCaptureFixture,
} from "../../../tests/fixtures/analysisView.js";
import { inspectAnalysisView } from "./AnalysisViewService.js";

const literal = "Needle [a].";

const capture = () => {
  const report = analysisViewCaptureFixture();
  const plain = report.records[3]!;
  const encoded = report.records[1]!;
  const differentCase = report.records[0]!;
  const unavailable = report.records[5]!;
  const bytes = Buffer.from(`prefix ${literal} suffix`);
  plain.reported = { response: { content: { text: `prefix ${literal}` } } };
  encoded.reported = {
    response: {
      content: { encoding: "base64", text: bytes.toString("base64") },
    },
  };
  encoded.binary_fields = [
    {
      pointer: "/response/content/text",
      representation: "har-base64-content",
      state: "retained",
      content_base64: bytes.toString("base64"),
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
  ];
  differentCase.reported = {
    request: { content: { text: literal } },
    response: { content: { text: literal.toLowerCase() } },
  };
  unavailable.reported = { response: { content: { text: null } } };
  unavailable.redactions = [
    {
      pointer: "/response/content/text",
      reason: "explicit-sensitive-value",
    },
  ];
  report.records = [plain, differentCase, encoded, unavailable];
  return report;
};

it("finds literal HAR response text in retained order without exposing the input or body", async () => {
  const parent = analysisViewCaptureEvidence(capture());
  const source = { kind: "inline", evidence: parent };
  const view = { kind: "capture-response-search", literal, limit: 1 };
  const first = await inspectAnalysisView({ source, view });
  const second = await inspectAnalysisView({
    source,
    view: { ...view, offset: 1 },
  });
  expect(first.ok && first.value.normalized_result).toMatchObject({
    parent_evidence_id: parent.evidence_id,
    view: {
      kind: "capture-response-search",
      literal_sha256_utf16le: createHash("sha256")
        .update(literal, "utf16le")
        .digest("hex"),
    },
    source_records: {
      total: 15,
      retained: 4,
      searched: 3,
      unavailable: 1,
      over_body_limit: 0,
    },
    coverage: { examined: 1, total: 2, next_offset: 1, exhausted: false },
    items: [
      {
        record_ordinal: 3,
        body_pointer:
          "/normalized_result/records/0/reported/response/content/text",
      },
    ],
  });
  expect(second.ok && second.value.normalized_result).toMatchObject({
    coverage: { examined: 1, total: 2, next_offset: null, exhausted: true },
    items: [
      {
        record_ordinal: 1,
        body_pointer:
          "/normalized_result/records/2/reported/response/content/text",
      },
    ],
  });
  expect(JSON.stringify([first, second])).not.toContain(literal);
  expect(JSON.stringify([first, second])).not.toContain("prefix");
});

it("reports an empty matching page separately from source omissions", async () => {
  const report = capture();
  const result = await inspectAnalysisView({
    source: { kind: "inline", evidence: analysisViewCaptureEvidence(report) },
    view: { kind: "capture-response-search", literal: "absent" },
  });
  expect(result.ok && result.value.normalized_result).toMatchObject({
    coverage: { status: "empty", total: 0, exhausted: true },
    items: [],
    source_records: { total: 15, retained: 4, searched: 3, unavailable: 1 },
  });
});

it("counts oversized complete bodies separately, and searches them when requested", async () => {
  const source = {
    kind: "inline",
    evidence: analysisViewCaptureEvidence(capture()),
  };
  const result = await inspectAnalysisView({
    source,
    view: { kind: "capture-response-search", literal, max_body_bytes: 5 },
  });
  expect(result.ok && result.value.normalized_result).toMatchObject({
    items: [],
    view: { max_body_bytes: 5 },
    source_records: { searched: 0, over_body_limit: 3, unavailable: 1 },
  });
  const larger = await inspectAnalysisView({
    source,
    view: { kind: "capture-response-search", literal, max_body_bytes: 64 },
  });
  expect(larger.ok && larger.value.normalized_result).toMatchObject({
    coverage: { total: 2 },
    source_records: { searched: 3, over_body_limit: 0 },
  });
});

it.each([
  { literal: "", limit: 1 },
  { literal, limit: 0 },
  { literal, max_body_bytes: 0 },
])("rejects an empty selection or nonpositive budget", async (selection) => {
  const result = await inspectAnalysisView({
    source: {
      kind: "inline",
      evidence: analysisViewCaptureEvidence(capture()),
    },
    view: { kind: "capture-response-search", ...selection },
  });
  expect(result.ok).toBe(false);
});
