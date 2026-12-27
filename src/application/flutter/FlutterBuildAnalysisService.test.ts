import type { RequestAnalysisPort } from "../../ports/AnalysisProvider.js";
import type { FlutterRequest } from "../../domain/flutter/flutterBuildAnalysis.js";
import { expect, it } from "vitest";

import { createFlutterBuildAnalysisService } from "../ProviderOperationServices.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { parseEvidence } from "../../domain/evidence.js";
import { ok } from "../../domain/result.js";

const identity = {
  id: "flutter",
  name: "Flutter build identification",
  version: null,
};

const execution = createAnalysisExecution(
  {
    target: { path: "/targets/app.apk", bytes: 10, sha256: "a".repeat(64) },
    flutter_detected: true,
    abis: [],
    coverage: "complete",
  },
  identity,
);

const refusing: RequestAnalysisPort<FlutterRequest> = {
  async inspectAvailability() {
    throw new Error("must not probe");
  },
  async close() {},
  async execute() {
    throw new Error("must not execute");
  },
};

const operation = "identify_flutter_build";
const input = { path: "/targets/app.apk" };
const service = createFlutterBuildAnalysisService(refusing);

it.each([
  { ...input, extra: true },
  { path: 7 },
  {},
  { ...input, abi: "arm64-v8a" },
])("refuses %j at admission", async (invalid) => {
  expect(await service.execute(operation, invalid)).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
});

it("forwards the selected APK and seals observed evidence", async () => {
  const seen: FlutterRequest[] = [];
  const recording = createFlutterBuildAnalysisService({
    ...refusing,
    async execute(request) {
      seen.push(request);
      return ok(execution);
    },
  });
  const result = await recording.execute(operation, { ...input });
  expect(seen).toEqual([{ operation, input }]);
  if (!result.ok) throw result.error;
  const evidence = parseEvidence(result.value);
  expect(evidence.provider).toEqual(identity);
  expect(evidence).toMatchObject({
    confidence: "observed",
    operation,
    parameters: input,
    normalized_result: execution.result,
  });
});

it("cancels before execution", async () => {
  const result = await service.execute(operation, input, {
    signal: AbortSignal.abort(),
  });
  expect(result).toMatchObject({
    ok: false,
    error: expect.any(AnalysisCancelledError),
  });
});
