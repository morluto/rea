import { expect, it } from "vitest";
import { DEFAULT_AGENT_RESULT_BUDGET_BYTES } from "../analysisResourceLimits.js";
import { createEvidence } from "../evidence.js";
import {
  classifyDelphiBinary,
  delphiBinarySchema,
  type DelphiBinaryReport,
} from "../native/delphiBinary.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { delphiBinarySummaryViewResultSchema } from "./summarySchemas/delphiBinarySummarySchema.js";

const parent = (report: DelphiBinaryReport): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "pe",
    },
    { id: "delphi-binary", name: "Delphi reader", version: "1" },
    {
      operation: "inspect_delphi_binary",
      parameters: { path: report.artifact.path },
      result: report,
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    subject: evidence.subject,
    normalizedResult: report,
    limitations: [],
  };
};

it("bounds the scanned section names in the summary and counts the rest", () => {
  // A PE's 16-bit section count of small file-backed sections.
  const sections = Array.from(
    { length: 65_535 },
    (_, index) => `.s${index.toString().padStart(5, "0")}`,
  );
  const facts = {
    package_info: null,
    dvclal: null,
    vmt: {
      layouts: [],
      classes: [],
      coverage: {
        status: "complete" as const,
        stop_reason: null,
        sections,
        candidates: 0,
        rejected: 0,
      },
    },
    forms: {
      items: [],
      coverage: {
        status: "complete" as const,
        located: 0,
        decoded: 0,
        objects: 0,
        properties: 0,
      },
    },
    packer_sections: [],
  };
  const report = delphiBinarySchema.parse({
    artifact: { path: "/artifacts/app.exe", sha256: "a".repeat(64), bytes: 1 },
    format: "pe32",
    architecture: "x86",
    image_base: "0x400000",
    verdict: classifyDelphiBinary(facts),
    ...facts,
    limitations: ["Static reader"],
  });

  const view = projectAnalysisView(parent(report), { kind: "summary" });
  if (!view.ok) throw view.error;
  expect(JSON.stringify(view.value).length).toBeLessThan(
    DEFAULT_AGENT_RESULT_BUDGET_BYTES / 2,
  );
  const scanned = delphiBinarySummaryViewResultSchema.parse(view.value).summary
    .vmt.coverage.sections;
  expect(scanned.items).toEqual(sections.slice(0, scanned.items.length));
  expect(scanned.items.length).toBeGreaterThan(0);
  expect(scanned.items.length + scanned.omitted).toBe(sections.length);
});
