import { rokuInspectionReport } from "../../../tests/fixtures/rokuInspectionReport.js";
import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { rokuPackageSummaryViewResultSchema } from "./analysisViewResult.js";
import { analysisViewRequestSchema } from "./analysisViewRequest.js";

const parent = (report = rokuInspectionReport()): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format: "file",
    },
    {
      id: "rea-roku-package",
      name: "REA Roku developer package reader",
      version: "1",
    },
    {
      operation: "inspect_roku_package",
      parameters: {},
      result: report,
      limitations: ["Parent condition"],
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: report,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

const summarize = (report = rokuInspectionReport()) => {
  const result = projectAnalysisView(
    parent(report),
    analysisViewRequestSchema.parse({ kind: "summary" }),
  );
  if (!result.ok) throw result.error;
  return rokuPackageSummaryViewResultSchema.parse(result.value);
};

it("summarizes Roku package Evidence with identity and counts", () => {
  const view = summarize(
    rokuInspectionReport({
      source_files: [
        {
          path: "source/main.brs",
          bytes: 40,
          functions: [
            {
              name: "Main",
              kind: "sub",
              line: 1,
              end_line: 3,
              calls: ["CreateObject"],
              calls_omitted: 0,
            },
          ],
          observe_field: [],
          network_uses: [{ line: 2, object: "roUrlTransfer" }],
        },
      ],
    }),
  );
  expect(view.summary).toMatchObject({
    identity: { title: "Demo Channel", version: "2.1.42" },
    source_file_count: 1,
    function_count: 1,
    network_use_count: 1,
    content_count: 1,
    text_truncated: false,
    lists_truncated: false,
  });
});

it("caps long titles and lists and says where the rest is", () => {
  const report = rokuInspectionReport();
  const view = summarize({
    ...report,
    identity: {
      ...report.identity!,
      title: "T".repeat(1000),
      version: `${"9".repeat(40_000)}.0.1`,
      ui_resolutions: Array.from({ length: 40 }, (_, at) => `r${at}`),
    },
  });
  expect(view.summary.identity?.title?.length).toBe(200);
  expect(view.summary.identity?.version?.length).toBe(200);
  expect(view.summary.identity?.ui_resolutions).toHaveLength(16);
  expect(view.summary).toMatchObject({
    text_truncated: true,
    lists_truncated: true,
  });
  expect(view.limitations).toEqual(
    expect.arrayContaining([
      expect.stringContaining("truncated"),
      expect.stringContaining("first 16 items"),
    ]),
  );
});
