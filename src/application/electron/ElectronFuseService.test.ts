import { expect, it } from "vitest";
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
    resolved_path: "/artifacts/app",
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

it("retains completed fuse Evidence when the provider completes after abort", async () => {
  const controller = new AbortController();
  const reason = { requested: "stop after fuse inspection" };
  const result = await new ElectronFuseService({
    identity,
    close: async () => {},
    inspect: async () => {
      controller.abort(reason);
      return ok(report);
    },
  }).inspect(
    { path: report.artifact.selected_path },
    { signal: controller.signal },
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(parseEvidence(result.error.partialObservation)).toMatchObject({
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
      ],
      normalized_result: report,
    });
  }
});

it("preserves malformed fuse output ahead of late cancellation", async () => {
  const malformed = {
    ...report,
    artifact: { ...report.artifact, selected_path: "/artifacts/other" },
  };
  const controller = new AbortController();
  const invalid = await new ElectronFuseService({
    identity,
    close: async () => {},
    inspect: async () => {
      controller.abort();
      return ok(malformed);
    },
  }).inspect(
    { path: report.artifact.selected_path },
    { signal: controller.signal },
  );
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.error).toBeInstanceOf(AnalysisOutputError);
});

it("omits defaulted budget parameters from Evidence and preserves explicit ones", async () => {
  const service = new ElectronFuseService({
    identity,
    close: async () => {},
    inspect: async () => ok(report),
  });
  const defaulted = await service.inspect({
    path: report.artifact.selected_path,
  });
  expect(defaulted.ok).toBe(true);
  if (defaulted.ok) {
    expect(defaulted.value.parameters).toEqual({
      path: report.artifact.selected_path,
    });
  }
  const explicit = await service.inspect({
    path: report.artifact.selected_path,
    max_file_bytes: 2048,
    max_sentinels_per_slice: 4,
    max_fuses: 128,
  });
  expect(explicit.ok).toBe(true);
  if (explicit.ok) {
    expect(explicit.value.parameters).toEqual({
      path: report.artifact.selected_path,
      max_file_bytes: 2048,
      max_sentinels_per_slice: 4,
      max_fuses: 128,
    });
  }
});

it("omits defaulted budget parameters from provider-retained partial observations", async () => {
  let received: unknown;
  const result = await new ElectronFuseService({
    identity,
    close: async () => {},
    inspect: async (input) => {
      received = input;
      const failure = new AnalysisCancelledError("inspect_electron_fuses");
      failure.retainPartialObservation(
        createElectronFuseEvidence(input, report, identity),
      );
      return err(failure);
    },
  }).inspect({ path: report.artifact.selected_path });
  expect(received).toEqual({ path: report.artifact.selected_path });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(parseEvidence(result.error.partialObservation).parameters).toEqual({
      path: report.artifact.selected_path,
    });
  }
});
