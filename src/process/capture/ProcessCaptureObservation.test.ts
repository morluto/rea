import { describe, expect, it, onTestFinished } from "vitest";
import { setImmediate } from "node:timers/promises";
import { sep } from "node:path";

import { failedInspectionDescriptor } from "../../../tests/fixtures/processInspectionCleanup.js";
import {
  ProcessCaptureSnapshotFailure,
  snapshotRoots,
} from "./FilesystemSnapshot.js";
import {
  buildCaptureResult,
  POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION,
} from "./ProcessCaptureLifecycle.js";
import {
  PROC_READ_CONCURRENCY,
  readLinuxChildren,
  readLinuxOpenFiles,
} from "./LinuxProcessSampling.js";
import { SamplingReadBatchFailure } from "./ProcessSamplingObservation.js";
import { TerminalRenderer } from "./TerminalRenderer.js";
import { processScenarioSchema } from "../../domain/process/processScenario.js";
import { classifyFilesystemEffects } from "./ProcessFilesystemEffects.js";
import type { ProcessFilesystemSnapshot } from "../../domain/process/processCapture.js";
import type { FilesystemCoverage } from "../../domain/process/processCaptureCoverage.js";
import { emptyProcessCapture as emptyCapture } from "../../domain/process/processCapture.fixture.js";

const base = {
  executable: "/bin/sh",
  working_directory: "/tmp",
};

const emptyFilesystemCoverage = () =>
  emptyCapture().truncation_details.filesystem_before;

const captureOptions = (): Parameters<typeof buildCaptureResult>[0] => {
  const capture = emptyCapture();
  const { state, elapsed_ms } = capture.settlement;
  const snapshot = (coverage: FilesystemCoverage) => ({
    files: [],
    truncated: false,
    completeRoots: [],
    coverage,
  });
  return {
    frames: [],
    exit: { exitCode: 0, reason: "exited" },
    samples: [],
    before: snapshot(capture.truncation_details.filesystem_before),
    after: snapshot(capture.truncation_details.filesystem_after),
    truncationDetails: capture.truncation_details,
    scenario: processScenarioSchema.parse(base),
    rootPid: 1,
    samplingPartial: false,
    renderedFrames: [],
    interactions: [],
    checkpoints: capture.filesystem_checkpoints,
    settlement: { state, elapsed_ms },
    manifest: capture.manifest,
    eventJournal: [],
  };
};

it("keeps detached rendered frames in observation order through capture", async () => {
  const observed: string[] = [];
  const renderer = new TerminalRenderer({
    columns: 40,
    rows: 12,
    scrollback: 100,
    maxBytes: 100_000,
    normalize: (value, maxBytes) => {
      const utf8Bytes = Buffer.byteLength(value);
      return utf8Bytes <= maxBytes
        ? { state: "normalized", value, utf8Bytes }
        : { state: "over_budget", reason: "retention" };
    },
    recordEvent: (collection, index) =>
      observed.push(`${collection}:${String(index)}`),
  });
  onTestFinished(() => renderer.dispose());
  renderer.write("A", 20);
  renderer.resize(40, 12, 10);
  renderer.write("B", 11);
  const frames = await renderer.frames();
  expect(frames).toHaveLength(3);
  expect(frames.map((frame) => frame.lines[0])).toEqual(["A", "A", "AB"]);
  expect(observed).toEqual([
    "rendered_frames:0",
    "rendered_frames:1",
    "rendered_frames:2",
  ]);
  const frame = frames[0];
  if (frame === undefined) throw new Error("expected observed frame");
  const originalCursor = frame.cursor_x;
  Reflect.set(frame, "cursor_x", 999);
  const reread = await renderer.frames();
  expect(reread).toHaveLength(frames.length);
  expect(reread[0]?.cursor_x).toBe(originalCursor);
  const expected = structuredClone(reread);
  const options = captureOptions();
  const result = buildCaptureResult({
    ...options,
    renderedFrames: reread,
    truncationDetails: {
      ...options.truncationDetails,
      rendered_terminal: renderer.retention(),
    },
  });
  expect(result.rendered_frames.map((frame) => frame.at_ms)).toEqual([
    20, 10, 11,
  ]);
  expect(result.rendered_frames).toEqual(expected);
});

it("marks redacted scripted input as an interaction unknown", () => {
  const result = buildCaptureResult({
    ...captureOptions(),
    scenario: processScenarioSchema.parse({
      ...base,
      events: [{ type: "input", at_ms: 0, data: "secret", sensitive: true }],
    }),
    interactions: [
      {
        sequence: 0,
        scheduled_at_ms: 0,
        dispatched_at_ms: 0,
        type: "input",
        data: "",
        sensitive: true,
        input_bytes: 6,
        outcome: "dispatched",
      },
    ],
  });

  for (const scope of ["interaction", "terminal"])
    expect(result.residual_unknowns).toContainEqual({
      scope,
      reason: expect.stringMatching(
        /sensitive scripted input.*terminal echoes.*redacted.*terminal states.*redacted stream.*private display effects.*transformed values.*unknown/iu,
      ),
    });
});

it("collects and deduplicates children from every Linux thread", async () => {
  const signal = new AbortController().signal;
  expect(
    await readLinuxChildren(100, signal, {
      taskIds: () => Promise.resolve([100, 101, 102]),
      children: (_pid, taskId) =>
        Promise.resolve(
          taskId === 100 ? "201 202" : taskId === 101 ? "202 203" : "",
        ),
    }),
  ).toEqual({
    value: [201, 202, 203],
    diagnostics: { count: 0, first: null, interrupted: false },
  });
});

it("cancels filesystem snapshots before traversing declared roots", async () => {
  const controller = new AbortController();
  controller.abort();
  const failure: unknown = await snapshotRoots(
    processScenarioSchema.parse({
      ...base,
      filesystem_observation_paths: ["/tmp"],
    }),
    controller.signal,
  ).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(ProcessCaptureSnapshotFailure);
  expect(failure).toMatchObject({
    _tag: "ProcessCaptureError",
    reason: "cancelled",
    userCategory: "cancelled",
    cause: expect.objectContaining({ name: "AbortError" }),
    snapshot: {
      files: [],
      truncated: true,
      completeRoots: [],
      coverage: {
        hashed_bytes: 0,
        enumeration_omissions: [],
        hash_omissions: [],
      },
    },
    cleanupLeases: [],
    readFailures: [],
  });
  expect(failure instanceof Error ? failure.cause : undefined).toBe(
    controller.signal.reason,
  );
});

it.each(["symlink_not_followed", "observer_owned"] as const)(
  "projects %s subtree coverage into Evidence limitations and residual unknowns",
  (reason) => {
    const options = captureOptions();
    const build = (coverage: FilesystemCoverage) => {
      const snapshot = {
        files: [],
        truncated: false,
        completeRoots: ["root_0"],
        coverage,
      };
      return buildCaptureResult({
        ...options,
        before: snapshot,
        after: snapshot,
        truncationDetails: {
          ...options.truncationDetails,
          filesystem_before: coverage,
          filesystem_after: coverage,
        },
        scenario: processScenarioSchema.parse({
          ...base,
          filesystem_observation_paths: ["/selected"],
        }),
      });
    };
    const complete = { ...emptyFilesystemCoverage(), unobserved_subtrees: [] };
    expect(
      build(complete).residual_unknowns.filter(
        ({ scope }) => scope === "filesystem",
      ),
    ).toEqual([]);
    const result = build({
      ...complete,
      unobserved_subtrees: [{ path: "root_0:.", reason }],
    });
    const unknowns = result.residual_unknowns.filter(
      ({ scope }) => scope === "filesystem",
    );
    expect(unknowns).toHaveLength(2);
    for (const unknown of unknowns) {
      expect(unknown.reason).toContain("root_0:.");
      expect(unknown.reason).toContain(
        reason === "symlink_not_followed"
          ? "symbolic links are not followed"
          : "exact observer-owned directory",
      );
      expect(result.limitations).toContain(unknown.reason);
    }
    expect(result.truncated).toBe(false);
  },
);

it.each(["before", "after"] as const)(
  "classifies absence against exact subtree coverage on the %s side",
  (phase) => {
    const paths = [
      `root_0:link${sep}child${sep}file`,
      "root_0:observer",
      `root_0:link-sibling${sep}file`,
    ] as const;
    const partial: ProcessFilesystemSnapshot = {
      files: [],
      completeRoots: ["root_0"],
      truncated: true,
      coverage: {
        ...emptyFilesystemCoverage(),
        unobserved_subtrees: [
          { path: "root_0:link", reason: "symlink_not_followed" },
          { path: "root_0:observer", reason: "observer_owned" },
        ],
      },
    };
    const observed: ProcessFilesystemSnapshot = {
      ...partial,
      truncated: false,
      coverage: { ...emptyFilesystemCoverage(), unobserved_subtrees: [] },
      files: paths.map((path) => ({
        path,
        type: "file",
        mode: 0o100644,
        size: 1,
        sha256: "a".repeat(64),
        symlink_target: null,
      })),
    };
    const effects =
      phase === "before"
        ? classifyFilesystemEffects(partial, observed)
        : classifyFilesystemEffects(observed, partial);
    expect(effects).toHaveLength(paths.length);
    const byPath = new Map(effects.map((effect) => [effect.path, effect]));
    expect(byPath.get(paths[0])).toMatchObject({
      status: "unknown",
      reason: expect.stringContaining(
        `The ${phase} snapshot did not observe the subtree at root_0:link (symlink_not_followed)`,
      ),
    });
    expect(byPath.get(paths[1])).toMatchObject({
      status: "unknown",
      reason: expect.stringContaining(
        `The ${phase} snapshot did not observe the subtree at root_0:observer (observer_owned)`,
      ),
    });
    expect(byPath.get(paths[2])?.status).toBe(
      phase === "before" ? "created" : "deleted",
    );
  },
);

it("records the PTY session-leader SIGHUP limitation on POSIX captures only", () => {
  const options = captureOptions();
  const buildForPlatform = (platform: string) =>
    buildCaptureResult({
      ...options,
      manifest: { ...options.manifest, platform },
    });

  expect(POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION).toMatch(
    /PTY session leader/iu,
  );
  expect(POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION).toMatch(/SIGHUP/u);
  expect(POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION).toMatch(/group/iu);
  for (const posixPlatform of ["linux", "darwin"]) {
    expect(buildForPlatform(posixPlatform).limitations).toContain(
      POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION,
    );
  }
  const winLimitations = buildForPlatform("win32").limitations;
  expect(winLimitations).not.toContain(
    POSIX_PTY_SESSION_LEADER_SIGHUP_LIMITATION,
  );
  expect(winLimitations.some((line) => line.includes("SIGHUP"))).toBe(false);
});

describe("readLinuxOpenFiles", () => {
  it("bounds descriptor readlink concurrency to PROC_READ_CONCURRENCY while preserving descriptor order", async () => {
    const total = PROC_READ_CONCURRENCY * 2 + 7;
    const descriptors = Array.from({ length: total }, (_, index) =>
      String(index),
    );
    let active = 0;
    let maxActive = 0;
    const observation = await readLinuxOpenFiles(
      100,
      new AbortController().signal,
      {
        descriptors: () => Promise.resolve(descriptors),
        readlink: async (_pid, descriptor) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          try {
            const index = Number(descriptor);
            if (index % 2 === 0) await setImmediate();
            else await Promise.resolve();
            if (index === 1) return "socket:[1234]";
            if (index === 2) return "/tmp/removed.log (deleted)";
            return `/var/log/fd-${descriptor}`;
          } finally {
            active -= 1;
          }
        },
      },
    );
    expect(maxActive).toBe(PROC_READ_CONCURRENCY);
    expect(observation.diagnostics).toEqual({
      count: 0,
      first: null,
      interrupted: false,
    });
    expect(observation.value).toHaveLength(total - 1);
    expect(observation.value.slice(0, 4)).toEqual([
      "/var/log/fd-0",
      "/tmp/removed.log",
      "/var/log/fd-3",
      "/var/log/fd-4",
    ]);
    expect(observation.value.at(-1)).toBe(`/var/log/fd-${String(total - 1)}`);
  });

  it("ignores expected fd-close races and retains permission/I/O failures in descriptor order", async () => {
    const descriptors = ["1", "2", "3", "4", "5"];
    const observation = await readLinuxOpenFiles(
      100,
      new AbortController().signal,
      {
        descriptors: () => Promise.resolve(descriptors),
        readlink: async (_pid, descriptor) => {
          if (descriptor === "1")
            throw Object.assign(new Error("closed"), { code: "ENOENT" });
          if (descriptor === "2") {
            await setImmediate();
            throw Object.assign(new Error("denied"), { code: "EACCES" });
          }
          if (descriptor === "3")
            throw Object.assign(new Error("io error"), { code: "EIO" });
          if (descriptor === "4")
            throw Object.assign(new Error("exited"), { code: "ESRCH" });
          return "/app/data.db";
        },
      },
    );
    expect(observation.value).toEqual(["/app/data.db"]);
    expect(observation.diagnostics).toMatchObject({
      count: 2,
      interrupted: false,
    });
    expect(observation.diagnostics.first).toContain("/proc/100/fd/2: EACCES");
  });

  it("stops remaining batches on abort while settling all issued batch reads", async () => {
    const total = PROC_READ_CONCURRENCY + 5;
    const descriptors = Array.from({ length: total }, (_, index) =>
      String(index),
    );
    const controller = new AbortController();
    const seen: string[] = [];
    let settledInFirstBatch = 0;
    const observation = await readLinuxOpenFiles(100, controller.signal, {
      descriptors: () => Promise.resolve(descriptors),
      readlink: async (_pid, descriptor) => {
        seen.push(descriptor);
        await setImmediate();
        if (descriptor === "0") controller.abort({ reason: "stop" });
        settledInFirstBatch += 1;
        return `/tmp/file-${descriptor}`;
      },
    });
    expect(seen).toHaveLength(PROC_READ_CONCURRENCY);
    expect(settledInFirstBatch).toBe(PROC_READ_CONCURRENCY);
    expect(observation.value).toHaveLength(PROC_READ_CONCURRENCY);
    expect(observation.diagnostics.interrupted).toBe(true);
  });

  it("settles the active batch before propagating an inspection cleanup failure", async () => {
    const file = await failedInspectionDescriptor();
    let peerSettled = false;
    try {
      const failure = await readLinuxOpenFiles(
        100,
        new AbortController().signal,
        {
          descriptors: () => Promise.resolve(["0", "1"]),
          readlink: async (_pid, descriptor) => {
            if (descriptor === "0") throw file.failure;
            await setImmediate();
            peerSettled = true;
            return "/tmp/ok";
          },
        },
      ).catch((cause: unknown) => cause);
      expect(peerSettled).toBe(true);
      expect(failure).toBeInstanceOf(SamplingReadBatchFailure);
      expect((failure as SamplingReadBatchFailure).inspectionFailures).toEqual([
        file.failure,
      ]);
    } finally {
      file.allow();
      await file.failure.owner.close();
    }
  });
});
