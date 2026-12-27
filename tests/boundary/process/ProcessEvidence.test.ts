import { expect, it } from "vitest";

import {
  createProcessCaptureEvidence,
  createProcessScenarioPlanEvidence,
} from "../../../src/application/process/ProcessEvidence.js";
import {
  buildCaptureResult,
  createRunManifest,
  observeLaunchedExecutable,
  observeSelectedExecutable,
  POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION,
} from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import {
  accountFullyObservedProcessCapture,
  emptyUnverifiedProcessCapture,
} from "../../../src/domain/process/processCapture.fixture.js";
import { compareProcessCaptures } from "../../../src/domain/process/processComparison.js";
import { parseProcessCapture } from "../../../src/domain/process/processCaptureParsing.js";
import {
  type ProcessScenario,
  processScenarioPlanSchema,
  processScenarioSchema,
} from "../../../src/domain/process/processScenario.js";

const manifestFor = async (scenario: ProcessScenario) => {
  const selected = await observeSelectedExecutable(scenario.executable);
  return createRunManifest(
    scenario,
    new Date(0),
    new Date(1),
    observeLaunchedExecutable(scenario.executable, selected),
    { state: "withheld-by-caller" },
    { platform: "darwin", architecture: "arm64" },
  );
};

const captureInput = async (
  data: string,
  {
    sensitive = false,
    environment = {},
  }: { sensitive?: boolean; environment?: Record<string, string> },
) => {
  const scenario = processScenarioSchema.parse({
    executable: "/bin/echo",
    working_directory: "/tmp",
    environment,
    events: [{ type: "input", at_ms: 0, data, sensitive }],
  });
  const capture = parseProcessCapture(
    accountFullyObservedProcessCapture({
      ...emptyUnverifiedProcessCapture(),
      normalization: scenario.normalization,
      frames: [{ sequence: 0, at_ms: 0, data: "observed-output" }],
      residual_unknowns: [
        ...(sensitive
          ? [
              {
                scope: "interaction" as const,
                reason:
                  "Sensitive scripted input values are redacted from process capture Evidence.",
              },
            ]
          : []),
        {
          scope: "environment",
          reason: "Inherited host environment variables are not recorded.",
        },
      ],
      manifest: await manifestFor(scenario),
    }),
  );
  return createProcessCaptureEvidence(scenario, capture);
};

it("keeps sensitive input private and its comparison uncertain", async () => {
  const secret = "secret-left";
  const left = await captureInput(secret, { sensitive: true });
  const right = await captureInput("secret-else", { sensitive: true });
  expect(JSON.stringify(left)).not.toContain(secret);
  expect(
    compareProcessCaptures(
      parseProcessCapture(left.normalized_result),
      parseProcessCapture(right.normalized_result),
    ),
  ).toMatchObject({ status: "unknown", interaction: "unknown" });
});

it("does not persist sensitive scripted input in planned Evidence", () => {
  const secret = "top-secret-planned-input";
  const scenario = processScenarioSchema.parse({
    executable: "/bin/echo",
    working_directory: "/tmp",
    events: [{ type: "input", at_ms: 0, data: secret, sensitive: true }],
  });
  const evidence = createProcessScenarioPlanEvidence(scenario, "darwin");

  expect(JSON.stringify(evidence)).not.toContain(secret);
  const plan = processScenarioPlanSchema.parse(evidence.normalized_result);
  expect(plan.scenario.events[0]).toMatchObject({
    type: "input",
    data: "",
    sensitive: true,
    input_bytes: Buffer.byteLength(secret),
  });
});

it("commits selected environment and public input independently", async () => {
  const left = await captureInput("input-a", {
    environment: { API_TOKEN: "token-a" },
  });
  const leftCapture = parseProcessCapture(left.normalized_result);
  const { scenario, comparison_contract_sha256 } = leftCapture.manifest;
  expect(scenario.environment).toEqual({ API_TOKEN: "token-a" });
  expect(scenario.events).toMatchObject([{ type: "input", data: "input-a" }]);
  for (const other of [
    await captureInput("input-a", { environment: { API_TOKEN: "token-b" } }),
    await captureInput("input-b", { environment: { API_TOKEN: "token-a" } }),
  ]) {
    const right = parseProcessCapture(other.normalized_result);
    expect(right.manifest.comparison_contract_sha256).not.toBe(
      comparison_contract_sha256,
    );
  }

  const changedOutput = parseProcessCapture(
    accountFullyObservedProcessCapture({
      ...leftCapture,
      frames: [{ sequence: 0, at_ms: 0, data: "different-output" }],
    }),
  );
  expect(compareProcessCaptures(leftCapture, changedOutput)).toMatchObject({
    status: "changed",
    terminal: "changed",
  });
});

it("projects the PTY session-leader SIGHUP limitation onto process capture Evidence", async () => {
  const scenario = processScenarioSchema.parse({
    executable: "/bin/echo",
    working_directory: "/tmp",
  });
  const base = emptyUnverifiedProcessCapture();
  const manifest = await manifestFor(scenario);
  const emptySnapshot = {
    files: [],
    truncated: false,
    completeRoots: [],
    coverage: base.truncation_details.filesystem_before,
  };
  const pending = buildCaptureResult({
    frames: [],
    exit: { exitCode: 0, reason: "exited" },
    samples: [],
    before: emptySnapshot,
    after: emptySnapshot,
    truncationDetails: base.truncation_details,
    scenario,
    rootPid: 1,
    samplingPartial: false,
    renderedFrames: [],
    interactions: [],
    checkpoints: base.filesystem_checkpoints,
    settlement: {
      state: base.settlement.state,
      elapsed_ms: base.settlement.elapsed_ms,
    },
    manifest,
    eventJournal: [],
  });
  const capture = parseProcessCapture({
    ...pending,
    settlement: base.settlement,
    cleanup: base.cleanup,
  });
  const evidence = createProcessCaptureEvidence(scenario, capture);
  expect(evidence.limitations).toContain(
    POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION,
  );
});
