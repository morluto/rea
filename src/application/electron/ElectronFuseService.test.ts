import { expect, it } from "vitest";
import {
  expectResultError,
  expectResultValue,
} from "../../../tests/support/expectResultValue.js";
import type { ElectronFusePort } from "../../ports/electron/ElectronFusePort.js";
import { createElectronFuseEvidence } from "../../domain/electron/electronFuseEvidence.js";
import type { ElectronFuseReport } from "../../domain/electron/electronFuses.js";
import {
  AnalysisCancelledError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { parseEvidence } from "../../domain/evidence.js";
import { err, ok } from "../../domain/result.js";
import { ElectronFuseService } from "./ElectronFuseService.js";

const identity = { id: "fuse-fixture", name: "Fixture", version: "1" };
const report: ElectronFuseReport = {
  artifact: {
    selected_path: "/artifacts/app",
    resolved_path: "/physical/app",
    sha256: "a".repeat(64),
    bytes: 0,
    format: "elf",
  },
  slices: [
    {
      index: 0,
      file_offset: 0,
      size: 0,
      architecture: null,
      sentinel_count: 0,
      sentinels: [],
    },
  ],
  runtime_implications: [],
  limitations: ["source-owned fixture"],
};

const service = (inspect: ElectronFusePort["inspect"]) =>
  new ElectronFuseService({ identity, close: async () => {}, inspect });

const selected = { path: report.artifact.selected_path };

const lateResult = async (output: ElectronFuseReport, reason?: unknown) => {
  const controller = new AbortController();
  return expectResultError(
    await service(async () => {
      controller.abort(reason);
      return ok(output);
    }).inspect(selected, { signal: controller.signal }),
  );
};

it("retains completed fuse Evidence when the provider completes after abort", async () => {
  const reason = { requested: "stop after fuse inspection" };
  const failure = await lateResult(report, reason);
  expect(failure._tag).toBe("AnalysisCancelledError");
  expect(failure.cause).toBe(reason);
  expect(parseEvidence(failure.partialObservation)).toMatchObject({
    operation: "inspect_electron_fuses",
    provider: identity,
    subject: {
      local_path: report.artifact.resolved_path,
      identity: {
        sha256: report.artifact.sha256,
        format: report.artifact.format,
      },
    },
    parameters: { path: report.artifact.selected_path },
    confidence: "observed",
    limitations: expect.arrayContaining(report.limitations),
    locations: [
      { kind: "artifact-path", path: report.artifact.selected_path },
      { kind: "artifact-path", path: report.artifact.resolved_path },
    ],
    normalized_result: report,
  });
});

it("rejects a report for another selected path", async () => {
  const malformed = {
    ...report,
    artifact: { ...report.artifact, selected_path: "/artifacts/other" },
  };
  expect(
    expectResultError(
      await service(async () => ok(malformed)).inspect(selected),
    ),
  ).toBeInstanceOf(AnalysisOutputError);
});

it("omits defaulted budget parameters from Evidence and preserves explicit ones", async () => {
  const reader = service(async () =>
    ok({
      ...report,
      artifact: { ...report.artifact, resolved_path: selected.path },
    }),
  );
  const explicit = {
    ...selected,
    max_file_bytes: 2048,
    max_sentinels_per_slice: 4,
    max_fuses: 128,
  };
  for (const input of [selected, explicit]) {
    const evidence = expectResultValue(await reader.inspect(input));
    expect(evidence.parameters).toEqual(input);
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path: selected.path },
    ]);
  }
});

it("omits defaulted budget parameters from provider-retained partial observations", async () => {
  let received: unknown;
  const reader = service(async (input) => {
    received = input;
    const failure = new AnalysisCancelledError("inspect_electron_fuses");
    failure.retainPartialObservation(
      createElectronFuseEvidence(input, report, identity),
    );
    return err(failure);
  });
  const failure = expectResultError(await reader.inspect(selected));
  expect(received).toEqual(selected);
  expect(parseEvidence(failure.partialObservation).parameters).toEqual(
    selected,
  );
});
