import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { expect, it, vi } from "vitest";

import { settledCause } from "../../tests/support/lifecycleHarness.js";
import { createDeferred } from "../../tests/fixtures/deferred.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import {
  OwnedCommandFailure,
  OwnedCommandStdoutBytes,
  runOwnedCommand,
} from "./OwnedCommand.js";
import type { ProcessCleanupResult } from "./ProcessOwnership.js";

class CommandChild extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => false);
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor(readonly stdin: Writable | null) {
    super();
  }

  complete(signal: NodeJS.Signals | null = null, afterExit?: () => void): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = signal === null ? 0 : null;
    this.signalCode = signal;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", this.exitCode, signal);
    afterExit?.();
    this.emit("close", this.exitCode, signal);
  }
}

const ownedInput = (input: Writable | null) => {
  const child = new CommandChild(input);
  const ownership = {
    runId: "authored-command-input",
    leaderPid: 41234,
    processGroupId: 41234,
  };
  const cleanup = vi.fn(async (): Promise<ProcessCleanupResult> => {
    input?.destroy();
    child.complete();
    return { cleaned: true, signaled: false };
  });
  return { child, ownership, cleanup };
};

const spawn = {
  command: "authored-command",
  arguments: [],
  runId: "authored-command-input",
};

it.each([false, true])(
  "reports the terminating signal alongside command diagnostics (cancel before close: %s)",
  async (cancelBeforeClose) => {
    const fixture = ownedInput(null);
    const controller = new AbortController();
    const cancellation = { request: "cancel after exit" };
    const failure: unknown = await runOwnedCommand(
      spawn,
      { timeoutMs: null, diagnosticBytes: 1024, acceptNonZeroExit: true },
      {
        signal: controller.signal,
        launcher: async () => {
          setImmediate(() => {
            fixture.child.stderr.write("compiler diagnostic");
            fixture.child.complete("SIGABRT", () => {
              if (cancelBeforeClose) controller.abort(cancellation);
            });
          });
          return {
            process: fixture.child,
            ownership: fixture.ownership,
            cleanup: fixture.cleanup,
          };
        },
      },
    ).catch((cause: unknown) => cause);

    if (!(failure instanceof OwnedCommandFailure)) throw failure;
    expect(failure).toMatchObject({
      reason: "process",
      snapshot: {
        exitCode: null,
        signal: "SIGABRT",
        stderr: { text: "compiler diagnostic" },
      },
    });
    expect(failure.message).toBe("Command terminated by SIGABRT.");
    expect(failure.cancellation?.reason).toBe(
      cancelBeforeClose ? cancellation : undefined,
    );
    expect(fixture.cleanup).toHaveBeenCalledOnce();
  },
);

it("captures synchronous EOF output after supervision and interprets it before cleanup", async () => {
  const stages: string[] = [];
  const input = new Writable({
    final(callback) {
      stages.push("input-final");
      fixture.child.stdout.write("EOF output");
      fixture.child.stderr.write("EOF diagnostic");
      fixture.child.complete();
      callback();
    },
  });
  const fixture = ownedInput(input);
  const cleanup = fixture.cleanup.getMockImplementation()!;
  fixture.cleanup.mockImplementation(async () => {
    stages.push("cleanup");
    return cleanup();
  });
  const snapshot = await runOwnedCommand(
    spawn,
    {
      timeoutMs: null,
      diagnosticBytes: 1024,
      stdin: "closed-pipe",
      observeCompleted: () => stages.push("observed"),
    },
    {
      launcher: async (request) => {
        expect(request.stdin).toBe("pipe");
        expect(input.writableEnded).toBe(false);
        return {
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        };
      },
    },
  );
  expect(snapshot).toMatchObject({
    exitCode: 0,
    stdout: { text: "EOF output" },
    stderr: { text: "EOF diagnostic" },
  });
  expect(stages).toEqual(["input-final", "observed", "cleanup"]);
  expect(fixture.child.kill).not.toHaveBeenCalled();
});

it("waits for delayed input finalization after output closes", async () => {
  const controller = new AbortController();
  const finalizing = createDeferred<void>();
  let finishInput: () => void = () => {};
  const input = new Writable({
    final(callback) {
      finishInput = callback;
      fixture.child.complete();
      finalizing.resolve();
    },
  });
  const fixture = ownedInput(input);
  const observeCompleted = vi.fn();
  const pending = runOwnedCommand(
    spawn,
    {
      timeoutMs: null,
      diagnosticBytes: 1024,
      stdin: "closed-pipe",
      observeCompleted,
    },
    {
      signal: controller.signal,
      launcher: async () => ({
        process: fixture.child,
        ownership: fixture.ownership,
        cleanup: fixture.cleanup,
      }),
    },
  );
  try {
    await awaitAcknowledgement(
      finalizing.promise,
      pending,
      "input finalization",
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observeCompleted).not.toHaveBeenCalled();
    expect(fixture.cleanup).not.toHaveBeenCalled();
    const finish = finishInput;
    finishInput = () => {};
    finish();
    await expect(pending).resolves.toMatchObject({ exitCode: 0 });
    expect(observeCompleted).toHaveBeenCalledOnce();
    expect(fixture.cleanup).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    finishInput();
    await pending.catch(() => undefined);
  }
});

it.each([2_000, null])(
  "cancels delayed input finalization with the opaque caller reason (timeout %s)",
  async (timeoutMs) => {
    const controller = new AbortController();
    const reason = new OwnedCommandFailure("timeout", "opaque caller reason");
    const finalizing = createDeferred<void>();
    const input = new Writable({
      final(_callback) {
        fixture.child.complete();
        finalizing.resolve();
      },
    });
    const fixture = ownedInput(input);
    const observeCompleted = vi.fn();
    const pending = runOwnedCommand(
      spawn,
      {
        timeoutMs,
        diagnosticBytes: 1024,
        stdin: "closed-pipe",
        observeCompleted,
      },
      {
        signal: controller.signal,
        launcher: async () => ({
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        }),
      },
    );
    const rejected = settledCause(pending);
    try {
      await awaitAcknowledgement(
        finalizing.promise,
        pending,
        "input finalization",
      );
      controller.abort(reason);
      expect(await rejected).toMatchObject({
        reason: "cancelled",
        cancellation: { reason },
        cleanupFailure: null,
      });
      expect(observeCompleted).not.toHaveBeenCalled();
      expect(fixture.cleanup).toHaveBeenCalledOnce();
      expect(input.destroyed).toBe(true);
      expect(fixture.child.kill).not.toHaveBeenCalled();
    } finally {
      controller.abort(reason);
      await pending.catch(() => undefined);
    }
  },
);

it.each([undefined, null, new Error("synchronous end failure")])(
  "preserves a synchronous input end rejection as a physical collection failure: %j",
  async (reason) => {
    const input = new Writable();
    vi.spyOn(input, "end").mockImplementation(() => {
      throw reason;
    });
    const fixture = ownedInput(input);
    const failure: unknown = await runOwnedCommand(
      spawn,
      { timeoutMs: null, diagnosticBytes: 1024, stdin: "closed-pipe" },
      {
        launcher: async () => ({
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        }),
      },
    ).catch((cause: unknown) => cause);
    if (!(failure instanceof OwnedCommandFailure)) throw failure;
    expect(failure.reason).toBe("process");
    expect(failure.collectionFailure).toBe(true);
    expect(failure.cause).toBeInstanceOf(OwnedCommandFailure);
    expect(failure.cause).toHaveProperty("cause", reason);
    expect(fixture.cleanup).toHaveBeenCalledOnce();
  },
);

it("keeps an asynchronous input error primary before same-turn cancellation", async () => {
  const controller = new AbortController();
  const inputError = new Error("authored input failure");
  const reason = { request: "abort after physical input error" };
  const input = new Writable({
    final(_callback) {
      setImmediate(() => {
        input.emit("error", inputError);
        controller.abort(reason);
      });
    },
  });
  const fixture = ownedInput(input);
  const failure: unknown = await runOwnedCommand(
    spawn,
    { timeoutMs: null, diagnosticBytes: 1024, stdin: "closed-pipe" },
    {
      signal: controller.signal,
      launcher: async () => ({
        process: fixture.child,
        ownership: fixture.ownership,
        cleanup: fixture.cleanup,
      }),
    },
  ).catch((cause: unknown) => cause);
  if (!(failure instanceof OwnedCommandFailure)) throw failure;
  expect(failure).toMatchObject({
    reason: "process",
    collectionFailure: true,
    processError: inputError,
  });
  expect(failure.cancellation?.reason).toBe(reason);
  expect(failure.cause).toHaveProperty("cause", inputError);
  expect(fixture.cleanup).toHaveBeenCalledOnce();
});

it("retains a failed stdin write even when the worker exits successfully", async () => {
  const failure = new Error("worker input refused");
  const input = new Writable({
    write(_chunk, _encoding, callback) {
      fixture.child.complete();
      callback(failure);
    },
  });
  const fixture = ownedInput(input);
  await expect(
    runOwnedCommand(
      spawn,
      { timeoutMs: 2_000, diagnosticBytes: 1024, stdin: Buffer.from("{}\n") },
      {
        launcher: async () => ({
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        }),
      },
    ),
  ).rejects.toMatchObject({
    reason: "process",
    collectionFailure: true,
    processError: failure,
  });
  expect(fixture.cleanup).toHaveBeenCalledOnce();
});

it("collects an asynchronous Writable final callback error before process cleanup", async () => {
  const inputError = new Error("asynchronous final callback failure");
  const input = new Writable({
    final(callback) {
      setImmediate(() => callback(inputError));
    },
  });
  const fixture = ownedInput(input);
  const failure: unknown = await runOwnedCommand(
    spawn,
    { timeoutMs: null, diagnosticBytes: 1024, stdin: "closed-pipe" },
    {
      launcher: async () => ({
        process: fixture.child,
        ownership: fixture.ownership,
        cleanup: fixture.cleanup,
      }),
    },
  ).catch((cause: unknown) => cause);
  if (!(failure instanceof OwnedCommandFailure)) throw failure;
  expect(failure.reason).toBe("process");
  expect(failure.collectionFailure).toBe(true);
  expect(failure.processError).toBe(inputError);
  expect(failure.cause).toHaveProperty("cause", inputError);
  expect(fixture.cleanup).toHaveBeenCalledOnce();
});

it("reports a premature input close as a collection failure", async () => {
  const input = new Writable({
    final(_callback) {
      input.destroy();
    },
  });
  const fixture = ownedInput(input);
  await expect(
    runOwnedCommand(
      spawn,
      { timeoutMs: null, diagnosticBytes: 1024, stdin: "closed-pipe" },
      {
        launcher: async () => ({
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        }),
      },
    ),
  ).rejects.toMatchObject({
    reason: "process",
    collectionFailure: true,
    message: expect.stringMatching(
      /stdin stream failed.*closed before writable finalization completed/i,
    ),
    processError: {
      message: "closed before writable finalization completed",
    },
  });
  expect(fixture.cleanup).toHaveBeenCalledOnce();
});

it("keeps late input errors observed through refused cleanup and the exact retry owner", async () => {
  const controller = new AbortController();
  const reason = { request: "abort during final cleanup" };
  const inputError = new Error("late input failure");
  const input = new Writable({
    autoDestroy: false,
    final(callback) {
      callback();
      fixture.child.complete();
    },
  });
  const fixture = ownedInput(input);
  let denied = true;
  fixture.cleanup.mockImplementation(async () => {
    if (denied) {
      input.emit("error", inputError);
      controller.abort(reason);
      return { cleaned: false, reason: "authored input owner still held" };
    }
    input.emit("error", new Error("input error during retry"));
    input.destroy();
    return { cleaned: true, signaled: false };
  });
  let failure: OwnedCommandFailure | undefined;
  try {
    const cause: unknown = await runOwnedCommand(
      spawn,
      { timeoutMs: null, diagnosticBytes: 1024, stdin: "closed-pipe" },
      {
        signal: controller.signal,
        launcher: async () => ({
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        }),
      },
    ).catch((cause: unknown) => cause);
    if (!(cause instanceof OwnedCommandFailure)) throw cause;
    failure = cause;
    expect(failure).toMatchObject({
      reason: "process",
      collectionFailure: true,
      processError: inputError,
      cleanupFailure: "authored input owner still held",
    });
    expect(failure.cancellation?.reason).toBe(reason);
    expect(failure.cleanupOwner?.launch.ownership).toBe(fixture.ownership);
    expect(failure.cleanupOwner?.launch.process.stdin).toBe(input);
    expect(failure.cause).toHaveProperty("cause", inputError);
    denied = false;
    await expect(failure.cleanupOwner?.stop()).resolves.toEqual({
      status: "verified-cleanup",
    });
    expect(fixture.cleanup).toHaveBeenCalledTimes(2);
    expect(input.destroyed).toBe(true);
    expect(fixture.child.kill).not.toHaveBeenCalled();
  } finally {
    denied = false;
    await failure?.cleanupOwner?.stop();
    input.destroy();
  }
});

it("keeps an explicitly selected input pipe open until process cleanup", async () => {
  const stages: string[] = [];
  const input = new Writable();
  const ended = vi.spyOn(input, "end");
  const fixture = ownedInput(input);
  const cleanup = fixture.cleanup.getMockImplementation()!;
  fixture.cleanup.mockImplementation(async () => {
    stages.push("cleanup");
    expect(input.writableEnded).toBe(false);
    expect(input.writableFinished).toBe(false);
    expect(input.destroyed).toBe(false);
    return cleanup();
  });
  const snapshot = await runOwnedCommand(
    spawn,
    {
      timeoutMs: 2_000,
      diagnosticBytes: 1024,
      stdin: "pipe",
      observeCompleted: () => stages.push("observed"),
    },
    {
      launcher: async (request) => {
        expect(request.stdin).toBe("pipe");
        setImmediate(() => {
          stages.push("output");
          fixture.child.stdout.write("open input output");
          fixture.child.stderr.write("open input diagnostic");
          fixture.child.complete();
        });
        return {
          process: fixture.child,
          ownership: fixture.ownership,
          cleanup: fixture.cleanup,
        };
      },
    },
  );
  expect(snapshot).toMatchObject({
    exitCode: 0,
    stdout: { text: "open input output" },
    stderr: { text: "open input diagnostic" },
  });
  expect(stages).toEqual(["output", "observed", "cleanup"]);
  expect(ended).not.toHaveBeenCalled();
  expect(fixture.cleanup).toHaveBeenCalledOnce();
  expect(input.destroyed).toBe(true);
  expect(fixture.child.kill).not.toHaveBeenCalled();
});

it.each([undefined, "pipe"] as const)(
  "leaves stdin untouched without the closed-pipe contract (spawn stdin %s)",
  async (stdin) => {
    const input = new Writable();
    const ended = vi.spyOn(input, "end");
    const fixture = ownedInput(input);
    await runOwnedCommand(
      { ...spawn, ...(stdin === undefined ? {} : { stdin }) },
      { timeoutMs: null, diagnosticBytes: 1024 },
      {
        launcher: async (request) => {
          expect(request.stdin).toBe(stdin);
          setImmediate(() => fixture.child.complete());
          return {
            process: fixture.child,
            ownership: fixture.ownership,
            cleanup: fixture.cleanup,
          };
        },
      },
    );
    expect(ended).not.toHaveBeenCalled();
  },
);

it.each([
  ["timeout", "verified"],
  ["timeout", "refused"],
  ["cancelled", "verified"],
  ["cancelled", "refused"],
  ["process", "refused"],
] as const)(
  "reports %s during %s final cleanup and retains only unresolved owners",
  async (expectedReason, cleanupOutcome) => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const timeoutMs = 10_000;
    const controller = new AbortController();
    const reason = { request: "abort during final cleanup" };
    const fixture = ownedInput(null);
    const observeCompleted = vi.fn();
    const cleanupStarted = createDeferred<void>();
    const releaseCleanup = createDeferred<void>();
    const refused = cleanupOutcome === "refused";
    const refusal = "process group still present";
    let denied = refused;
    fixture.cleanup.mockImplementation(async () => {
      cleanupStarted.resolve();
      await releaseCleanup.promise;
      return denied
        ? { cleaned: false, reason: refusal }
        : { cleaned: true, signaled: false };
    });
    const pending = runOwnedCommand(
      spawn,
      { timeoutMs, diagnosticBytes: 1024, observeCompleted },
      {
        signal: controller.signal,
        launcher: async () => {
          setImmediate(() => {
            fixture.child.stdout.write("completed output");
            fixture.child.complete();
          });
          return {
            process: fixture.child,
            ownership: fixture.ownership,
            cleanup: fixture.cleanup,
          };
        },
      },
    ).catch((cause: unknown) => cause);
    try {
      await awaitAcknowledgement(
        cleanupStarted.promise,
        pending,
        "final cleanup",
      );
      expect(observeCompleted).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          exitCode: 0,
          stdout: expect.objectContaining({ text: "completed output" }),
        }),
      );
      if (expectedReason === "cancelled") controller.abort(reason);
      else if (expectedReason === "timeout") vi.advanceTimersByTime(timeoutMs);
      releaseCleanup.resolve();
      const failure = await pending;
      if (!(failure instanceof OwnedCommandFailure))
        throw new Error("Expected a command or cleanup failure", {
          cause: failure,
        });
      expect(failure).toMatchObject({
        reason: expectedReason,
        cleanupFailure: refused ? refusal : null,
        snapshot: { exitCode: 0, stdout: { text: "completed output" } },
      });
      if (expectedReason === "process")
        expect(failure.message).toContain(refusal);
      else expect(failure.message).not.toContain(refusal);
      expect(failure.cancellation?.reason).toBe(
        expectedReason === "cancelled" ? reason : undefined,
      );
      if (refused) {
        expect(failure.cleanupResult?.reason).toBe(refusal);
        expect(failure.cleanupOwner?.launch.ownership).toBe(fixture.ownership);
        denied = false;
        await expect(failure.cleanupOwner?.stop()).resolves.toEqual({
          status: "verified-cleanup",
        });
      } else {
        expect(failure.cleanupOwner).toBeUndefined();
      }
      expect(fixture.cleanup).toHaveBeenCalledTimes(refused ? 2 : 1);
    } finally {
      denied = false;
      releaseCleanup.resolve();
      controller.abort(reason);
      try {
        const outcome = await pending;
        if (outcome instanceof OwnedCommandFailure)
          await outcome.cleanupOwner?.stop();
      } finally {
        vi.useRealTimers();
      }
    }
  },
);

it("retains binary stdout after the producer reuses its write buffer", async () => {
  const output = new OwnedCommandStdoutBytes();
  const chunk = Buffer.from([0, 255]);
  await new Promise<void>((resolve, reject) => {
    output.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
  chunk.fill(42);
  output.end(chunk);
  expect(output.bytes.equals(Buffer.from([0, 255, 42, 42]))).toBe(true);
});

it("packs fragmented stdout without exposing spare capacity", () => {
  const output = new OwnedCommandStdoutBytes();
  const byte = Buffer.alloc(1);
  for (let value = 0; value < 7; value++) {
    byte[0] = value;
    output.write(byte);
    output.write(Buffer.alloc(0));
  }
  const concat = vi.spyOn(Buffer, "concat");
  let snapshot: Buffer;
  try {
    snapshot = output.bytes;
    expect(concat.mock.calls[0]![0].length).toBeLessThan(7);
  } finally {
    concat.mockRestore();
  }
  const expected = Buffer.from([0, 1, 2, 3, 4, 5, 6]);
  expect(snapshot.equals(expected)).toBe(true);
  const tail = Buffer.from([255, 0, 42]);
  output.end(tail);
  expect(snapshot.equals(expected)).toBe(true);
  snapshot.fill(0);
  expect(output.bytes.equals(Buffer.concat([expected, tail]))).toBe(true);
});

it("retains no buffers for empty writes before binary output", () => {
  const output = new OwnedCommandStdoutBytes();
  const empty = Buffer.alloc(0);
  for (let index = 0; index < 32; index++) output.write(empty);
  const concat = vi.spyOn(Buffer, "concat");
  try {
    expect(output.bytes.length).toBe(0);
    expect(concat.mock.calls[0]![0]).toHaveLength(0);
  } finally {
    concat.mockRestore();
  }
  const payload = Buffer.from([0, 255, 42]);
  output.end(payload);
  expect(output.bytes.equals(payload)).toBe(true);
});
