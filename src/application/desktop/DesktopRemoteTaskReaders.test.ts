import { expect, it } from "vitest";

import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { PYTHON_READER_CLEANUP } from "../../domain/desktop/appTaskReaders.js";
import { DesktopRemoteTaskReaders } from "./DesktopRemoteTaskReaders.js";

const reader = {
  id: "note",
  file: "Documents/note",
  argv: ["reader", "{file}"],
  output: "json" as const,
};
const success = {
  exit_code: 0,
  timed_out: false,
  stdout: JSON.stringify({ view: { format: "json", view: { value: 7 } } }),
  stderr: "",
};

it("retains a completed view and retries an owned folder when cleanup fails", async () => {
  const requests: string[] = [];
  const owner = new DesktopRemoteTaskReaders(
    async (argv, _timeout, _signal, id) => {
      if (argv[3] !== PYTHON_READER_CLEANUP) return success;
      if (!id) throw new Error("Missing cleanup request ID");
      requests.push(id);
      return requests.length === 1
        ? { ...success, exit_code: 1, stderr: "permission denied" }
        : success;
    },
  );
  const failure = await owner
    .read([reader], new AbortController().signal)
    .catch((error: unknown) => error);
  if (!(failure instanceof ProviderCleanupError))
    throw new Error("expected cleanup failure");
  expect(failure.diagnostics).toMatchObject({
    completed_reader_views: { note: { format: "json", view: { value: 7 } } },
  });
  expect(owner.cleanupResources).toHaveLength(2);
  expect(owner.hasRetryablePending()).toBe(true);
  expect(await owner.release()).toMatchObject({ verified: true });
  expect(new Set(requests).size).toBe(2);
  expect(owner.cleanupResources).toEqual([]);
  expect(failure.cleanupIncomplete).toBe(false);
});

it("waits for an interrupted reader before removing its folder", async () => {
  const controller = new AbortController();
  const running = phaseGate();
  const events: string[] = [];
  const owner = new DesktopRemoteTaskReaders(async (argv) => {
    if (argv[3] === PYTHON_READER_CLEANUP) events.push("cleanup");
    else {
      await running.hold();
      events.push("finished");
    }
    return success;
  });
  const read = owner
    .read([reader], controller.signal)
    .catch((error: unknown) => error);
  try {
    await running.reached(read, "remote reader started");
    controller.abort(new Error("cancelled"));
    const failure = await read;
    if (!(failure instanceof ProviderCleanupError))
      throw new Error("expected cleanup failure");
    expect(owner.cleanupResources).toHaveLength(2);
    const release = owner.release();
    running.release();
    expect(await release).toMatchObject({ verified: true });
    expect(events).toEqual(["finished", "cleanup"]);
    expect(failure.diagnostics).toMatchObject({
      completed_reader_views: { note: { view: { value: 7 } } },
    });
  } finally {
    running.release();
    await read;
  }
});

it("preserves a completed view when cancellation arrives during successful cleanup", async () => {
  const controller = new AbortController();
  const reason = { stage: "reader final cleanup" };
  const owner = new DesktopRemoteTaskReaders(async (argv) => {
    if (argv[3] === PYTHON_READER_CLEANUP) controller.abort(reason);
    return success;
  });
  const failure = await owner
    .read([reader], controller.signal)
    .catch((error: unknown) => error);
  if (!(failure instanceof AnalysisCancelledError))
    throw new Error("expected cancellation");
  expect(failure.cause).toBe(reason);
  expect(failure.diagnostics).toMatchObject({
    completed_reader_views: { note: { view: { value: 7 } } },
  });
  expect(owner.cleanupResources).toEqual([]);
});

it("keeps cancellation and a completed view when final cleanup also fails", async () => {
  const controller = new AbortController();
  const reason = { stage: "reader final cleanup" };
  let fail = true;
  const owner = new DesktopRemoteTaskReaders(async (argv) => {
    if (argv[3] !== PYTHON_READER_CLEANUP) return success;
    if (fail) {
      fail = false;
      controller.abort(reason);
      return { ...success, exit_code: 1, stderr: "denied" };
    }
    return success;
  });
  const failure = await owner
    .read([reader], controller.signal)
    .catch((error: unknown) => error);
  if (!(failure instanceof ProviderCleanupError))
    throw new Error("expected cleanup failure");
  expect(failure.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
  expect(failure.cleanupPrimary?.cause).toBe(reason);
  expect(failure.diagnostics).toMatchObject({
    completed_reader_views: { note: { view: { value: 7 } } },
  });
  expect(await owner.release()).toMatchObject({ verified: true });
});

it("retains earlier views when a later reader's cleanup fails", async () => {
  let cleanup = 0;
  const owner = new DesktopRemoteTaskReaders(async (argv) => {
    if (argv[3] !== PYTHON_READER_CLEANUP) return success;
    cleanup += 1;
    return cleanup === 2
      ? { ...success, exit_code: 1, stderr: "denied" }
      : success;
  });
  const failure = await owner
    .read([reader, { ...reader, id: "second" }], new AbortController().signal)
    .catch((error: unknown) => error);
  if (!(failure instanceof ProviderCleanupError))
    throw new Error("expected cleanup failure");
  expect(failure.diagnostics).toMatchObject({
    completed_reader_views: {
      note: { view: { value: 7 } },
      second: { view: { value: 7 } },
    },
  });
  expect(await owner.release()).toMatchObject({ verified: true });
});

it.each(["lost reply", "runner timeout", "cleanup timeout"])(
  "retains the folder without replaying uncertain commands after %s",
  async (scenario) => {
    const calls: string[] = [];
    const owner = new DesktopRemoteTaskReaders(async (argv) => {
      const cleanup = argv[3] === PYTHON_READER_CLEANUP;
      calls.push(cleanup ? "cleanup" : "reader");
      if (scenario === "lost reply") throw new Error("connection lost");
      if (scenario === "cleanup timeout" && !cleanup) return success;
      return { ...success, exit_code: null, timed_out: true };
    });
    await expect(
      owner.read([reader], new AbortController().signal),
    ).rejects.toBeInstanceOf(ProviderCleanupError);
    expect(await owner.release()).toMatchObject({ verified: false });
    expect(owner.hasRetryablePending()).toBe(false);
    expect(calls).toEqual(
      scenario === "cleanup timeout" ? ["reader", "cleanup"] : ["reader"],
    );
    expect(owner.cleanupResources).toHaveLength(2);
  },
);

it.each([
  { ...success, exit_code: 4, stderr: "reader failed" },
  { ...success, stdout: "invalid reader answer" },
])(
  "preserves earlier views and absences when a later runner fails after settling (%#)",
  async (failed) => {
    let readers = 0;
    const owner = new DesktopRemoteTaskReaders(async (argv) => {
      if (argv[3] === PYTHON_READER_CLEANUP) return success;
      readers += 1;
      if (readers === 1) return success;
      if (readers === 2)
        return { ...success, stdout: JSON.stringify({ absent: true }) };
      return failed;
    });
    const failure = await owner
      .read(
        [reader, { ...reader, id: "absent" }, { ...reader, id: "failed" }],
        new AbortController().signal,
      )
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({
      operation: "check_build_task",
      diagnostics: {
        completed_reader_views: {
          note: { format: "json", view: { value: 7 } },
        },
        completed_reader_absent: ["absent"],
      },
    });
    expect(owner.cleanupResources).toEqual([]);
  },
);
