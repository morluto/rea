import { rokuInspectionReport } from "../../../tests/fixtures/rokuInspectionReport.js";
import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { RokuPackageService } from "./RokuPackageService.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const identity = {
  id: "fixture-roku-package",
  name: "Source-owned Roku package reader seam",
  version: "1",
};

const report = rokuInspectionReport();

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "channel.zip",
    (inspect) =>
      new RokuPackageService({ close: async () => {}, identity, inspect }),
    "/artifacts/channel\0.zip",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new RokuPackageService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_roku_package",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("rejects a report whose source file exceeds the selected budget", async () => {
  const service = new RokuPackageService({
    close: async () => {},
    identity,
    inspect: async () =>
      ok({
        ...report,
        source_files: [
          {
            path: "source/main.brs",
            bytes: 2048,
            functions: [],
            observe_field: [],
            network_uses: [],
          },
        ],
      }),
  });
  const rejected = await service.inspect({
    path: report.artifact.path,
    max_source_bytes: 1024,
  });
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) expect(rejected.error).toBeInstanceOf(AnalysisOutputError);
  const allowed = await service.inspect({ path: report.artifact.path });
  expect(allowed.ok).toBe(true);
});
