import { expect, it, onTestFinished } from "vitest";
import type { TerminalFrame } from "../../domain/process/processCapture.js";
import { processScenarioSchema } from "../../domain/process/processScenario.js";
import {
  captureTerminalFrames,
  createProcessCaptureObservationBuffer,
} from "./ProcessCaptureLifecycle.js";
import { createProcessTerminalFinalizer } from "./ProcessTerminalObservation.js";
import { createBoundedProcessTextNormalizer } from "./ProcessNormalization.js";
import { createProcessSensitiveOutput } from "./ProcessSensitiveOutput.js";
import { ProcessCaptureError } from "./ProcessCaptureError.js";
import { TerminalRenderer } from "./TerminalRenderer.js";

const fixture = (
  outputBytes: number,
  chunks: readonly string[],
  throwOnProjection = false,
  throwOnDispose = false,
) => {
  const scenario = processScenarioSchema.parse({
    executable: "unused",
    limits: { output_bytes: outputBytes },
    terminal: { columns: 60, rows: 2, scrollback: 0 },
    normalization: { paths: false, pids: false, ports: false },
    events: [{ type: "input", at_ms: 0, data: "secret\r", sensitive: true }],
  });
  const privacy = createProcessSensitiveOutput(scenario);
  if (!privacy.ok) throw privacy.error;
  if (privacy.value === undefined) throw new Error("Expected private policy");
  const frames: TerminalFrame[] = [];
  const observations = createProcessCaptureObservationBuffer({
    frames,
    samples: [],
    interactions: [],
    eventJournal: [],
    before: undefined,
  });
  const normalize = createBoundedProcessTextNormalizer(scenario, "/tmp", -1);
  const renderer = new TerminalRenderer({
    ...scenario.terminal,
    maxBytes: outputBytes,
    normalize,
  });
  let onData: ((value: string) => void) | undefined;
  let project = false;
  let disposed = false;
  const terminal = {
    onData: (listener: (value: string) => void) => {
      onData = listener;
      return {
        dispose: () => {
          disposed = true;
          if (throwOnDispose) throw new Error("disposal failed");
        },
      };
    },
  };
  const retention = captureTerminalFrames({
    terminal,
    scenario,
    frames,
    started: 0,
    onOutput: () => undefined,
    renderer,
    normalizeText: (value, maxBytes) => {
      if (project && throwOnProjection)
        throw new Error("private details must not escape");
      return normalize(value, maxBytes);
    },
    identifiers: () => [],
    recordEvent: () => undefined,
    sensitiveOutput: privacy.value,
    onSensitiveOutputFailure: () => {
      observations.frames = {
        state: "unavailable",
        reason:
          "Sensitive terminal projection failed; terminal text was withheld.",
      };
    },
  });
  const owner = createProcessTerminalFinalizer(
    renderer,
    retention,
    observations,
  );
  onTestFinished(() => owner.dispose());
  for (const chunk of chunks) onData?.(chunk);
  project = true;
  return { frames, observations, owner, disposed: () => disposed };
};

it.each([
  {
    name: "removes the split echo before rendering and keeps public text",
    budget: 4096,
    chunks: ["public:sec", "ret\r\nTAIL"],
    expected: ["public:", "\r\nTAIL"],
    observed: 19,
    redacted: 6,
    lines: [
      ["public:", ""],
      ["public:", "TAIL"],
    ],
  },
  {
    name: "withholds all retained fragments across an admission gap",
    budget: 10,
    chunks: ["sec", "omitted long output", "ret!"],
    expected: ["", ""],
    observed: 26,
    redacted: 7,
    lines: [
      ["", ""],
      ["", ""],
    ],
  },
])("$name", async ({ budget, chunks, expected, observed, redacted, lines }) => {
  const run = fixture(budget, chunks);
  const result = await run.owner.complete();
  if (!result.ok) throw result.error;
  expect(run.frames.map(({ data }) => data)).toEqual(expected);
  expect(JSON.stringify(result.value.renderedFrames)).not.toContain("sec");
  expect(result.value.renderedFrames.map((frame) => frame.lines)).toEqual(
    lines,
  );
  expect(result.value.retention.raw_terminal).toMatchObject({
    observed_bytes: observed,
    retained_bytes: Buffer.byteLength(expected.join("")),
    redacted_bytes: redacted,
    observed_frames: chunks.length,
    retained_frames: expected.length,
  });
  expect(await run.owner.complete()).toEqual(result);
  expect(run.disposed()).toBe(true);
});

it.each([false, true])(
  "withholds terminal observations when final projection fails, disposal failure=%s",
  async (disposeFails) => {
    const run = fixture(4096, ["secret\r\nPUBLIC"], true, disposeFails);
    const result = await run.owner.complete();
    if (result.ok)
      throw new Error("Expected private terminal projection failure");
    expect(result.error).toBeInstanceOf(ProcessCaptureError);
    expect(result.error).toMatchObject({
      _tag: "ProcessCaptureError",
      reason: "capture_failed",
    });
    expect(result.error.secondaryFailures).not.toContain(result.error);
    expect(result.error.secondaryFailures).toHaveLength(disposeFails ? 1 : 0);
    expect(run.frames.map(({ data }) => data)).toEqual([""]);
    expect(run.observations.frames.state).toBe("unavailable");
    expect(run.observations.rendered_frames.state).toBe("unavailable");
    expect(JSON.stringify(run.observations)).not.toContain("secret");
    expect(run.disposed()).toBe(true);
  },
);
