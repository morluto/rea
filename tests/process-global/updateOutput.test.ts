import { ProviderProcessSupervisor } from "../../src/process/ProviderProcess.js";
import { systemUpdateHost } from "../../src/application/UpdateRuntime.js";
import { UpdateCommandRunner } from "../../src/application/UpdateCommandRunner.js";
import type { ChildProcess, spawn } from "node:child_process";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Writable } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awaitAcknowledgement } from "../fixtures/lifecycleAcknowledgement.js";
import { phaseGate } from "../support/lifecycleHarness.js";

const UPDATE_COMMAND_OUTPUT_BYTES = 4 * 1024 * 1024;
const execution = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("cross-spawn", () => ({ spawn: execution.spawn }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: execution.spawn,
}));
const { spawn: spawnFixture } =
  await vi.importActual<typeof import("node:child_process")>(
    "node:child_process",
  );
let child: ChildProcess | undefined;
beforeEach(() => {
  execution.spawn.mockReset();
  execution.spawn.mockImplementation(
    (
      executable: string,
      args: readonly string[],
      options: Parameters<typeof spawn>[2],
    ) => {
      if (executable !== process.execPath)
        throw new Error("Only owned Node fixtures may execute");
      child = spawnFixture(executable, [...args], options);
      return child;
    },
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (
    child !== undefined &&
    child.exitCode === null &&
    child.signalCode === null
  ) {
    const closed = new Promise<void>((resolve) => {
      child!.once("close", resolve);
    });
    child.kill("SIGKILL");
    await closed;
  }
  child = undefined;
});
const command = (script: string) => [process.execPath, "-e", script];

it.each(["stdout", "stderr"])(
  "rejects incomplete %s metadata after draining the command",
  async (stream) => {
    const result = await updateCommands.runProbe(
      command(
        `process.stdout.write('"6.5.0"');process.${stream}.write(' '.repeat(${UPDATE_COMMAND_OUTPUT_BYTES}))`,
      ),
      process.env,
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        detail: expect.stringContaining("complete-output retention budget"),
      },
    });
    expect(child?.exitCode).toBe(0);
  },
);

it("accepts exactly the combined byte budget and preserves split UTF-8", async () => {
  const result = await updateCommands.runProbe(
    command(
      `process.stdout.write('x'.repeat(${UPDATE_COMMAND_OUTPUT_BYTES - 3}));const b=Buffer.from('界');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),10)`,
    ),
    process.env,
  );
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(Buffer.byteLength(result.value)).toBe(UPDATE_COMMAND_OUTPUT_BYTES);
    expect(result.value.endsWith("界")).toBe(true);
  }
});

it("refuses malformed UTF-8 instead of interpreting replacement text", async () => {
  expect(
    await updateCommands.runProbe(
      command("process.stdout.write(Buffer.from([255]))"),
      process.env,
    ),
  ).toMatchObject({
    ok: false,
    error: { detail: expect.stringContaining("invalid UTF-8") },
  });
});

it("waits for physical close after an early process error", async () => {
  let settled = false;
  const pending = updateCommands
    .runProbe(
      command("setTimeout(()=>process.stdout.write('late output'),50)"),
      process.env,
    )
    .then((result) => {
      settled = true;
      return result;
    });
  await nextTurn();
  child!.emit("error", new Error("controlled process error"));
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(await pending).toEqual({
    ok: false,
    error: {
      kind: "execution",
      detail: expect.stringContaining("controlled process error"),
    },
  });
  expect(child?.exitCode).toBe(0);
});

it("joins the final human progress write before reporting success", async () => {
  let acknowledge!: (cause?: Error | null) => void;
  let started!: () => void;
  const writing = new Promise<void>((resolve) => {
    started = resolve;
  });
  const destination = new Writable({
    write(_chunk, _encoding, callback) {
      acknowledge = callback;
      started();
    },
  });
  vi.spyOn(process, "stderr", "get").mockReturnValue(
    destination as typeof process.stderr,
  );
  let settled = false;
  const pending = updateCommands
    .runProbe(
      command("process.stdout.write('final progress')"),
      process.env,
      "human",
    )
    .then((result) => {
      settled = true;
      return result;
    });
  await nextTurn();
  const closed = new Promise<void>((resolve) => {
    child!.once("close", resolve);
  });
  await writing;
  await closed;
  expect(settled).toBe(false);
  acknowledge(new Error("final progress refused"));
  expect(await pending).toMatchObject({
    ok: false,
    error: { detail: expect.stringContaining("final progress refused") },
  });
  expect(destination.writableEnded).toBe(false);
  await nextTurn();
  expect(destination.listenerCount("error")).toBe(0);
});

let updateCommands: UpdateCommandRunner;
beforeEach(() => {
  updateCommands = new UpdateCommandRunner();
});
afterEach(async () => {
  await updateCommands.close();
});

const nextChildReady = (script?: string): Promise<void> =>
  new Promise((resolve) => {
    execution.spawn.mockImplementationOnce(
      (
        executable: string,
        args: readonly string[],
        options: Parameters<typeof spawn>[2],
      ) => {
        child = spawnFixture(
          script === undefined ? executable : process.execPath,
          script === undefined ? [...args] : ["-e", script],
          script === undefined
            ? options
            : { ...options, windowsVerbatimArguments: false },
        );
        child.stdout!.once("data", () => resolve());
        return child;
      },
    );
  });
const hangingProbe =
  "process.stdout.write('probe-ready');setInterval(()=>{},1000)";

it("stops and joins metadata discovery when the update host closes", async () => {
  const ready = nextChildReady(hangingProbe);
  const host = systemUpdateHost(process.cwd(), process.cwd(), process.env);
  const probing = host.installation();
  try {
    await awaitAcknowledgement(ready, probing, "update probe readiness");
    expect(child?.exitCode).toBeNull();
    expect(host.close).toBeTypeOf("function");
    if (host.close === undefined) throw new Error("Missing update host close");
    expect(await host.close()).toBeUndefined();
    expect(child?.signalCode).not.toBeNull();
    await probing;
  } finally {
    await host.close?.();
    await probing;
  }
});

it("bounds a stalled metadata probe and keeps the runner usable", async () => {
  await updateCommands.close();
  updateCommands = new UpdateCommandRunner(2000);
  const ready = nextChildReady();
  const pending = updateCommands.runProbe(command(hangingProbe), process.env);
  await awaitAcknowledgement(ready, pending, "update probe readiness");
  const result = await pending;
  expect(result).toMatchObject({
    ok: false,
    error: { detail: expect.stringContaining("timed out") },
  });
  if (!result.ok) expect(result.error.detail).toContain("probe-ready");
  expect(child?.signalCode).not.toBeNull();
  expect(
    await updateCommands.runProbe(
      command("console.log('recovered')"),
      process.env,
    ),
  ).toEqual({ ok: true, value: "recovered" });
});

it("does not launch probes after close, including a queued launch", async () => {
  const queued = updateCommands.runProbe(command(hangingProbe), process.env);
  await updateCommands.close();
  expect(await queued).toMatchObject({ ok: false });
  expect(
    await updateCommands.runProbe(command(hangingProbe), process.env),
  ).toMatchObject({ ok: false });
  expect(execution.spawn).not.toHaveBeenCalled();
});

it("retains incomplete probe cleanup until a later close succeeds", async () => {
  const ready = nextChildReady();
  const pending = updateCommands.runProbe(command(hangingProbe), process.env);
  await awaitAcknowledgement(ready, pending, "update probe readiness");
  const stop = vi
    .spyOn(ProviderProcessSupervisor.prototype, "stop")
    .mockResolvedValue({
      status: "incomplete",
      reason: "controlled stop refusal",
    });
  try {
    await expect(updateCommands.close()).rejects.toThrow(
      /cleanup remains incomplete/u,
    );
    expect(await pending).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("Cleanup incomplete") },
    });
    expect(child?.signalCode).toBeNull();
  } finally {
    stop.mockRestore();
  }
  await expect(updateCommands.close()).resolves.toBeUndefined();
  expect(child?.signalCode).not.toBeNull();
});

it.each(["probe", "install"] as const)(
  "interrupts a queued update %s before an earlier stop retry finishes",
  async (operation) => {
    await updateCommands.close();
    const timeoutMs = 2000;
    updateCommands = new UpdateCommandRunner(timeoutMs);
    const retry = phaseGate();
    const stopProcess = ProviderProcessSupervisor.prototype.stop;
    const stop = vi
      .spyOn(ProviderProcessSupervisor.prototype, "stop")
      .mockResolvedValueOnce({
        status: "incomplete",
        reason: "controlled stop refusal",
      })
      .mockImplementationOnce(async function (this: ProviderProcessSupervisor) {
        await retry.hold();
        return stopProcess.call(this);
      });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const ready = nextChildReady();
    const first = updateCommands.runProbe(command(hangingProbe), process.env);
    try {
      await awaitAcknowledgement(ready, first, "first update probe readiness");
      const originalChild = child;
      await vi.advanceTimersByTimeAsync(timeoutMs);
      expect(await first).toMatchObject({
        ok: false,
        error: { detail: expect.stringContaining("Cleanup incomplete") },
      });

      const next = command("console.log('next command')");
      const waiting =
        operation === "probe"
          ? updateCommands.runProbe(next, process.env)
          : updateCommands.runInstall(next, process.env, "structured");
      let closing: Promise<void> | undefined;
      try {
        await retry.reached(waiting, "update probe stop retry");
        if (operation === "probe") {
          await vi.advanceTimersByTimeAsync(timeoutMs);
        } else {
          closing = updateCommands.close();
        }
        const outcome = await Promise.race([
          waiting,
          nextTurn("waiting for previous update probe cleanup" as const),
        ]);
        if (typeof outcome === "string") throw new Error(outcome);
        expect(outcome).toEqual({
          ok: false,
          error:
            operation === "probe"
              ? {
                  kind: "execution",
                  detail: `Update metadata probe timed out after ${String(timeoutMs)} ms.`,
                }
              : "Artifact resource scope is closed",
        });
        expect(execution.spawn).toHaveBeenCalledTimes(1);
        expect(originalChild?.signalCode).toBeNull();
      } finally {
        vi.useRealTimers();
        retry.release();
        await waiting;
        await closing;
      }
      if (operation === "probe")
        expect(await updateCommands.runProbe(next, process.env)).toEqual({
          ok: true,
          value: "next command",
        });
      expect(originalChild?.signalCode).not.toBeNull();
      expect(stop).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      retry.release();
      await updateCommands.close();
      await first;
    }
  },
);

it("joins an install past the metadata deadline without cancelling it", async () => {
  await updateCommands.close();
  updateCommands = new UpdateCommandRunner(30);
  const ready = nextChildReady();
  const pending = updateCommands.runInstall(
    command(
      "process.stdout.write('install-ready');setTimeout(()=>console.log('done'),100)",
    ),
    process.env,
    "structured",
  );
  await awaitAcknowledgement(ready, pending, "update install readiness");
  await updateCommands.close();
  expect(await pending).toEqual({ ok: true, value: "" });
  expect(child?.exitCode).toBe(0);
});

it("preserves cancellation during final progress acknowledgement", async () => {
  let acknowledge: (() => void) | undefined;
  let releasing = false;
  let writing!: () => void;
  const started = new Promise<void>((resolve) => {
    writing = resolve;
  });
  const destination = new Writable({
    write(_chunk, _encoding, callback) {
      if (releasing) {
        callback();
        return;
      }
      acknowledge = callback;
      writing();
    },
  });
  vi.spyOn(process, "stderr", "get").mockReturnValue(
    destination as typeof process.stderr,
  );
  const pending = updateCommands.runProbe(
    command("process.stdout.write('completed metadata')"),
    process.env,
    "human",
  );
  try {
    await awaitAcknowledgement(started, pending, "update progress write");
    const closing = updateCommands.close();
    acknowledge?.();
    acknowledge = undefined;
    expect(await pending).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("cancelled") },
    });
    await closing;
  } finally {
    releasing = true;
    acknowledge?.();
    try {
      await updateCommands.close();
    } finally {
      await pending;
    }
  }
});

it("drains a real child after a progress writer closes before acknowledging its write", async () => {
  let acknowledge: (() => void) | undefined;
  let enter!: () => void;
  const writing = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const destination = new Writable({
    highWaterMark: 1024,
    write(_chunk, _encoding, callback) {
      acknowledge = callback;
      enter();
    },
  });
  vi.spyOn(process, "stderr", "get").mockReturnValue(
    destination as typeof process.stderr,
  );
  let settled = false;
  const pending = updateCommands
    .runProbe(
      command(
        "process.stdout.write('x'.repeat(1024*1024));process.stderr.write('finished')",
      ),
      process.env,
      "human",
    )
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    await awaitAcknowledgement(writing, pending, "update progress write");
    const closed = new Promise<void>((resolve) =>
      destination.once("close", resolve),
    );
    destination.destroy();
    await closed;
    await expect.poll(() => settled).toBe(true);
    expect(await pending).toMatchObject({
      ok: false,
      error: { detail: expect.stringContaining("progress destination closed") },
    });
    expect(child?.exitCode).toBe(0);
    expect(destination.listenerCount("error")).toBe(1);
  } finally {
    destination.destroy();
    acknowledge?.();
    try {
      await updateCommands.close();
    } finally {
      await pending;
    }
  }
  await nextTurn();
  expect(destination.listenerCount("error")).toBe(0);
  expect(destination.listenerCount("close")).toBe(0);
});
