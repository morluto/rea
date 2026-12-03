import { expect, test } from "vitest";

import { createEvidence } from "../domain/evidence.js";
import { createEvidenceBundle } from "../domain/evidenceBundle.js";
import {
  createResidualUnknown,
  updateResidualUnknown,
} from "../domain/residualUnknown.js";
import { unknownTarget } from "../domain/targetIdentity.js";
import {
  REPORT_RESULT_FIELD_LIMIT,
  REPORT_SCALAR_CHARACTER_LIMIT,
  renderEvidenceReportMarkdown,
} from "./EvidenceReportMarkdown.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };
const presentation = {
  bundlePath: "/work/bundle.json",
  generatedBy: "report-command",
  recordCommand: "read-record /work/bundle.json <evidence ID>",
};
const unknownDetails = {
  severity: "high" as const,
  supporting_evidence_ids: [],
  contradicting_evidence_ids: [],
  required_authority: null,
  required_confidence: "observed" as const,
  required_environment: null,
  recommended_probes: [],
  relationships: [],
};

test("groups records by confidence and links retained sources by Evidence ID", () => {
  const observed = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "list_strings",
    parameters: {},
    result: { count: 2 },
    locations: [{ kind: "address", address: "0x1000" }],
  });
  const inferred = createEvidence(
    unknownTarget("derived-from-linked-evidence"),
    provider,
    {
      operation: "explain_feature",
      parameters: {},
      result: "search uses an inverted index",
      confidence: "inferred",
      authority: "analyst-inference",
      evidenceLinks: [observed.evidence_id],
      limitations: ["Only the main module was examined."],
    },
  );
  const report = renderEvidenceReportMarkdown(
    createEvidenceBundle([inferred, observed], []),
    presentation,
  );

  expect(report).toContain("| Observed | 1 |");
  expect(report).toContain("| Derived | 0 |");
  expect(report).toContain("| Inferred | 1 |");
  // Observed records come first regardless of bundle order.
  expect(report.indexOf("#### `list_strings`")).toBeLessThan(
    report.indexOf("#### `explain_feature`"),
  );
  expect(report).toContain(`<a id="${observed.evidence_id}"></a>`);
  expect(report).toContain(
    `- Based on: [\`${observed.evidence_id}\`](#${observed.evidence_id})`,
  );
  expect(report).toContain("- Locations: address `0x1000`");
  expect(report).toContain("  - Only the main module was examined.");
  expect(report).toContain("- Result: `search uses an inverted index`");
  expect(report).toContain("an unidentified target (not-observed)");
});

test("reports only the latest revision of each question, open questions first", () => {
  const record = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "open",
    parameters: {},
    result: null,
  });
  const initial = createResidualUnknown(
    {
      question: "Where is the index stored?",
      domain: "storage",
      ...unknownDetails,
    },
    record.evidence_id,
    null,
  );
  const resolved = updateResidualUnknown(
    initial,
    {
      unknown_id: initial.unknown_id,
      expected_revision: initial.revision,
      status: "resolved",
      ...unknownDetails,
      resolution: {
        disposition: "verified",
        rationale: "The index file is opened at startup.",
        evidence_ids: [record.evidence_id],
      },
    },
    record.evidence_id,
  );
  const open = createResidualUnknown(
    {
      question: "Which tokenizer splits words?",
      domain: "search",
      ...unknownDetails,
      severity: "low",
      recommended_probes: [
        { operation: "analyze_function", rationale: "Read the tokenizer." },
      ],
    },
    record.evidence_id,
    null,
  );
  const report = renderEvidenceReportMarkdown(
    createEvidenceBundle([record], [initial, resolved, open]),
    presentation,
  );

  expect(report).toContain("- Questions still open: 1 of 2");
  expect(report.indexOf("## Open questions")).toBeLessThan(
    report.indexOf("## Resolved questions"),
  );
  expect(report.match(/### Where is the index stored\?/gu)).toHaveLength(1);
  expect(report).toContain("(revision 2)");
  expect(report).toContain(
    "- Resolution: verified. The index file is opened at startup.",
  );
  expect(report).toContain("  - `analyze_function`: Read the tokenizer.");
});

test("escapes bundle text so it cannot add headings, links or HTML", () => {
  const record = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "op`with`ticks",
    parameters: {},
    result: { note: "x" },
    limitations: ["<script>alert(1)</script> [link](https://example.test)"],
  });
  const unknown = createResidualUnknown(
    {
      question: "# heading [x](javascript:alert(1)) <img src=x>",
      domain: "web",
      ...unknownDetails,
    },
    record.evidence_id,
    null,
  );
  const report = renderEvidenceReportMarkdown(
    createEvidenceBundle([record], [unknown]),
    presentation,
  );

  // An escaped character is preceded by a backslash and renders as text.
  expect(report).not.toMatch(/(?<!\\)<(?:script|img)/u);
  expect(report).not.toMatch(/(?<!\\)\]\((?:https|javascript)/u);
  expect(report).toContain(
    "### \\# heading \\[x\\]\\(javascript:alert\\(1\\)\\) \\<img src=x\\>",
  );
  expect(report).toContain("#### ``op`with`ticks``");
  // Outside the fenced placeholder, the only raw HTML is the Evidence anchors.
  const markup = report
    .replaceAll(presentation.recordCommand, "")
    .replaceAll("`<evidence ID>`", "");
  const anchors = markup.match(/<a id="ev_[a-f0-9]{64}"><\/a>/gu) ?? [];
  expect(anchors).toHaveLength(1);
  // Each anchor opens and closes one element.
  expect(markup.match(/(?<!\\)</gu)).toHaveLength(anchors.length * 2);
});

test("bounds result summaries and points to the bundle for the rest", () => {
  const fields = Object.fromEntries(
    Array.from({ length: REPORT_RESULT_FIELD_LIMIT + 3 }, (_, index) => [
      `field_${index.toString().padStart(2, "0")}`,
      index,
    ]),
  );
  const long = "a".repeat(REPORT_SCALAR_CHARACTER_LIMIT + 10);
  const record = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "inventory",
    parameters: {},
    result: { ...fields, field_00: long, field_01: [1, 2, 3], field_02: {} },
  });
  const report = renderEvidenceReportMarkdown(
    createEvidenceBundle([record], []),
    presentation,
  );

  expect(report).toContain(
    `\`${"a".repeat(REPORT_SCALAR_CHARACTER_LIMIT)}…\` (excerpt of ${long.length.toString()} characters)`,
  );
  expect(report).toContain("  - `field_01`: list of 3 items");
  expect(report).toContain("  - `field_02`: object with 0 fields");
  expect(report).toContain("  - 3 more fields in the bundle");
  expect(report).not.toContain(`field_${REPORT_RESULT_FIELD_LIMIT.toString()}`);
  expect(report).toContain(`\n${presentation.recordCommand}\n`);
});
