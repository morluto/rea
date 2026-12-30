import { expect, it } from "vitest";

import {
  processScenarioSchema,
  type ProcessScenario,
} from "../../domain/process/processScenario.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import {
  createProcessIdentifierLookup,
  createBoundedProcessTextNormalizer,
} from "./ProcessNormalization.js";
import type {
  TerminalFrame,
  ProcessSample,
} from "../../domain/process/processCapture.js";
import { captureTerminalFrames } from "./ProcessCaptureLifecycle.js";

const capture = (
  budget: number,
  normalization: Partial<ProcessScenario["normalization"]> = {},
) => {
  const scenario = processScenarioSchema.parse({
    executable: "unused",
    limits: { output_bytes: budget },
    normalization: {
      paths: false,
      ports: false,
      pids: false,
      ...normalization,
    },
  });
  const samples: ProcessSample[] = [];
  const identifiers = createProcessIdentifierLookup(samples, () => 100);
  let onData: ((data: string) => void) | undefined;
  const terminal = {
    onData: (listener: (data: string) => void) => {
      onData = listener;
      return { dispose: () => undefined };
    },
  };
  const frames: TerminalFrame[] = [];
  const renderedChunks: Array<string | (() => string)> = [];
  const journal: Array<[string, number]> = [];
  const captureRetention = captureTerminalFrames({
    terminal,
    scenario,
    frames,
    started: 0,
    onOutput: () => undefined,
    renderer: { write: (data) => renderedChunks.push(data) },
    normalizeText: createBoundedProcessTextNormalizer(
      scenario,
      "/tmp",
      identifiers,
    ),
    recordEvent: (collection, index) => journal.push([collection, index]),
    identifiers,
  });

  return {
    frames,
    samples,
    renderedChunks,
    journal,
    captureRetention,
    emit: (value: string) => onData?.(value),
  };
};

it("omits an expanding chunk whole and retains a later smaller normalized chunk", () => {
  const { emit, frames, renderedChunks, journal, captureRetention } = capture(
    1000,
    {
      patterns: [{ pattern: "a", replacement: "x".repeat(500) }],
    },
  );
  emit("aaa");
  emit("z");

  expect(frames).toEqual([
    { sequence: 0, at_ms: expect.any(Number), data: "z" },
  ]);
  expect(renderedChunks).toEqual(["z"]);
  expect(journal).toEqual([["frames", 0]]);
  expect(captureRetention()).toEqual({
    raw_terminal: {
      budget_bytes: 1_000,
      observed_bytes: 4,
      retained_bytes: 1,
      observed_frames: 2,
      retained_frames: 1,
    },
    normalized_terminal: {
      budget_bytes: 1_000,
      retained_bytes: 1,
      omitted_frames: 1,
    },
  });
});

const child = (pid: number): ProcessSample => ({
  at_ms: 1,
  pid,
  parent_pid: 100,
  process_group_id: 100,
  session_id: 100,
  command: "child",
});

it("reprojects raw chunks in normalization order after child discovery", () => {
  const { emit, frames, samples, captureRetention } = capture(1000, {
    pids: true,
    patterns: [
      { pattern: "<pid>", replacement: "selected" },
      { pattern: "200", replacement: "wrong-order" },
    ],
  });
  const original = "root=100 child=200 other=201";
  emit(original);
  const at = frames[0]?.at_ms;
  samples.push(child(200));
  const retention = captureRetention();
  const expected = "root=selected child=selected other=201";
  expect(frames).toEqual([
    { sequence: 0, at_ms: at, data: expected, raw_data: original },
  ]);
  expect(retention.normalized_terminal.retained_bytes).toBe(
    Buffer.byteLength(expected),
  );
  expect(captureRetention()).toEqual(retention);
});

it.each([
  { budget: 4, index: 0 },
  { budget: 6, index: 1 },
])(
  "leaves all frames intact when child normalization exceeds the budget at frame $index",
  ({ budget, index }) => {
    const { emit, frames, samples, captureRetention } = capture(budget, {
      pids: true,
    });
    emit("20");
    emit("21");
    expect(frames.map((frame) => frame.data)).toEqual(["20", "21"]);
    const first = structuredClone(frames);
    samples.push(child(20));
    try {
      captureRetention();
      throw new Error("Expected a projection refusal");
    } catch (cause) {
      if (!(cause instanceof AnalysisResourceConstraintError)) throw cause;
      expect(cause.reportedLimits).toMatchObject({ frame_index: index });
    }
    expect(frames).toEqual(first);
  },
);

it("retains PTY chunk boundaries when two output messages arrive fragmented", () => {
  const { emit, frames, captureRetention } = capture(1000);
  const chunks = ["SPARSE_CHILD_", "STARTED\r\n", "SPARSE_CHILD_", "DONE\r\n"];
  for (const chunk of chunks) emit(chunk);

  expect(frames.map(({ data }) => data)).toEqual(chunks);
  expect(frames.map(({ sequence }) => sequence)).toEqual([0, 1, 2, 3]);
  expect(captureRetention().raw_terminal).toMatchObject({
    observed_frames: 4,
    retained_frames: 4,
  });
});
