import { expect, it, vi } from "vitest";
import { z } from "zod";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import { absoluteLocalPathStringSchema } from "../domain/localPath.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { expectInvalidInspectionInputs } from "../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../tests/support/lateCancellationEvidence.js";
import {
  executeArtifactInspection,
  reportAtPath,
} from "./ArtifactInspectionExecution.js";
import { observedFileEvidence } from "./observedFileEvidence.js";

const OPERATION = "inspect_fixture";
const path = "/artifacts/app";
const reportSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    sha256: z.string(),
    bytes: z.number(),
  }),
  rows: z.number(),
  limitations: z.array(z.string()),
});
type Report = z.infer<typeof reportSchema>;
const report: Report = {
  artifact: { path, sha256: "a".repeat(64), bytes: 64 },
  rows: 1,
  limitations: [],
};
const foreignReport: Report = {
  ...report,
  artifact: { ...report.artifact, path: "/artifacts/other" },
};

const serviceOver = (
  inspect: () => Promise<Result<Report, AnalysisError>>,
  retainCompletedReport?: true,
) => ({
  inspect: (input: unknown, options?: ExecutionOptions) =>
    executeArtifactInspection(
      {
        operation: OPERATION,
        inputSchema: z.strictObject({ path: absoluteLocalPathStringSchema }),
        outputSchema: reportSchema,
        provider: {
          identity: { id: "fixture", name: "Fixture", version: "1" },
          inspect,
        },
        ...(retainCompletedReport === undefined
          ? {}
          : { retainCompletedReport }),
        invalidOutputMessage: "Fixture output is invalid.",
        validateReport: reportAtPath((value: Report) => value.rows === 1),
        buildEvidence: (value, identity, parameters) =>
          observedFileEvidence(value, identity, OPERATION, parameters),
      },
      input,
      options,
    ),
});

it("rejects relative paths, NUL paths and extra arguments before the provider runs", () =>
  expectInvalidInspectionInputs(
    report,
    "app",
    serviceOver,
    "/artifacts/\0app",
  ));

it.each([
  null,
  new AnalysisOutputError("caller_operation", "caller-owned cleanup", {
    cleanup: {
      reason: "unresolved caller resource",
      resources: ["caller resource"],
    },
  }),
])(
  "preserves early cancellation cause %j before validating input",
  async (reason) => {
    const inspect = vi.fn(async () => ok(report));
    const result = await serviceOver(inspect).inspect(null, {
      signal: AbortSignal.abort(reason),
    });
    if (result.ok) throw new Error("Expected early cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(result.error.partialObservation).toBeUndefined();
    expect(inspect).not.toHaveBeenCalled();
  },
);

it.each([
  { caller: "selected task" },
  new AnalysisInputError("opaque caller metadata"),
])(
  "retains completed Evidence when the caller cancels as the provider completes: %s",
  async (reason) => {
    expect(
      await lateCancellationEvidence(report, reason, serviceOver),
    ).toMatchObject({
      operation: OPERATION,
      parameters: { path },
      subject: { local_path: path },
      normalized_result: report,
    });
  },
);

it.each([
  ["a changed artifact path", foreignReport],
  ["a contradictory report", { ...report, rows: 2 }],
  ["a malformed report", { ...report, unexpected: true }],
])("reports %s ahead of a late cancellation", async (_name, invalid) => {
  const controller = new AbortController();
  const result = await serviceOver(async () => {
    controller.abort(new Error("later caller stop"));
    return ok(invalid);
  }).inspect({ path }, { signal: controller.signal });
  if (result.ok) throw new Error("Expected output failure");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
  expect(result.error.partialObservation).toBeUndefined();
});

it("projects a failed provider's report only when it answers the request", async () => {
  const failWith = async (partialObservation: Report, retain?: true) => {
    const failure = new AnalysisCancelledError(OPERATION, {
      partialObservation,
    });
    const result = await serviceOver(async () => err(failure), retain).inspect({
      path,
    });
    if (result.ok) throw new Error("Expected the original provider failure");
    expect(result.error).toBe(failure);
    return result.error.partialObservation;
  };
  expect(await failWith(report, true)).toMatchObject({
    operation: OPERATION,
    normalized_result: report,
  });
  expect(await failWith(foreignReport, true)).toBe(foreignReport);
  expect(await failWith(report)).toBe(report);
});
