import { ChildProcess } from "node:child_process";
import { constants, readdirSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { processHasStopped } from "../../tests/support/process/observePosixProcess.js";

import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  boundedCommandDetached,
  boundedStopLiveness,
  execFileBoundedOutput,
  linuxTaskHasEnded,
  queueTerminalOutput,
  type BoundedCommandOutput,
} from "./ExecFileBoundedOutput.js";

vi.mock("node:fs/promises", { spy: true });

const linuxChildListAvailable = (): boolean => {
  if (process.platform !== "linux") return false;
  try {
    const task = readdirSync("/proc/self/task").find((entry) =>
      /^\d+$/u.test(entry),
    );
    if (task === undefined) return false;
    readFileSync(`/proc/self/task/${task}/children`, "utf8");
    return true;
  } catch {
    return false;
  }
};

const expectConclusiveStop = (
  output: BoundedCommandOutput,
  elapsedMs: number,
): void => {
  expect(output.stopped).toBe("timeout");
  if (process.platform === "linux" && !linuxChildListAvailable()) {
    expect(elapsedMs).toBeGreaterThanOrEqual(4_500);
    expect(elapsedMs).toBeLessThan(12_000);
    expect(output.signalDelivered).toBe(false);
    return;
  }
  expect(elapsedMs).toBeLessThan(2_000);
  expect(output.signalDelivered).toBe(true);
};

it.skipIf(process.platform === "win32")(
  "returns the errno and empty capture when a parent of the executable is a regular file",
  async () => {
    const command = join(process.execPath, "not-a-directory");
    await expect(
      execFileBoundedOutput(command, [], { env: {}, limit: 8 }),
    ).resolves.toEqual({
      exitCode: "ENOTDIR",
      stdout: "",
      stderr: "",
      outputTruncated: false,
    });
  },
);

const blocked = (code: "EAGAIN" | "EIO"): Error =>
  Object.assign(new Error(code), { code });

describe("terminal output queue", () => {
  it("retries the unwritten tail after the terminal is temporarily full", async () => {
    const written: Buffer[] = [];
    let calls = 0;
    const queue = queueTerminalOutput((chunk) => {
      calls += 1;
      if (calls === 1) throw blocked("EAGAIN");
      const size = Math.min(4, chunk.length);
      written.push(Buffer.from(chunk.subarray(0, size)));
      return size;
    });
    queue.push(Buffer.from("password: "));
    expect(written).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(Buffer.concat(written).toString()).toBe("password: ");
    queue.close();
  });

  it("keeps the newest bytes when the terminal stays full", () => {
    let accept = false;
    const written: Buffer[] = [];
    const queue = queueTerminalOutput((chunk) => {
      if (!accept) throw blocked("EAGAIN");
      written.push(Buffer.from(chunk));
      return chunk.length;
    });
    queue.push(Buffer.alloc(60 * 1024, 0x61));
    queue.push(Buffer.alloc(8 * 1024, 0x62));
    accept = true;
    queue.push(Buffer.from("prompt"));
    const output = Buffer.concat(written);
    expect(output.length).toBe(64 * 1024);
    expect(output.subarray(-6).toString()).toBe("prompt");
    expect(
      output
        .subarray(0, output.length - 6 - 8 * 1024)
        .every((byte) => byte === 0x61),
    ).toBe(true);
    expect(
      output.subarray(-6 - 8 * 1024, -6).every((byte) => byte === 0x62),
    ).toBe(true);
    queue.close();
  });

  it("stops retrying when the terminal is gone", async () => {
    let calls = 0;
    const queue = queueTerminalOutput(() => {
      calls += 1;
      throw blocked("EIO");
    });
    queue.push(Buffer.from("secret"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls).toBe(1);
    queue.close();
  });

  it("does not write after the terminal owner closes the queue", async () => {
    let calls = 0;
    const queue = queueTerminalOutput(() => {
      calls += 1;
      throw blocked("EAGAIN");
    });
    queue.push(Buffer.from("secret"));
    queue.close();
    const callsAtClose = calls;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(calls).toBe(callsAtClose);
  });
});

describe("bounded stop liveness", () => {
  it("reports a missing process as exited", () => {
    expect(boundedStopLiveness({ pid: 2_147_483_647 })).toBe("exited");
  });

  it("treats a zombie or dead task as exited and leaves an exiting task", () => {
    expect(linuxTaskHasEnded("zombie")).toBe(true);
    expect(linuxTaskHasEnded("dead")).toBe(true);
    expect(linuxTaskHasEnded("exiting")).toBe(false);
    expect(linuxTaskHasEnded("non-zombie")).toBe(false);
    expect(linuxTaskHasEnded(undefined)).toBe(false);
  });
});

describe("execFileBoundedOutput", () => {
  const limit = 64 * 1024;
  const half = limit / 2;

  it.each([
    {
      stream: "stdout",
      script:
        "process.stdout.write('x'.repeat(70000)); process.stderr.write('package conflict'); process.exitCode = 1;",
      expected: {
        exitCode: 1,
        stdout: `${"x".repeat(half)} … [output omitted] … ${"x".repeat(half)}`,
        stderr: "package conflict",
      },
    },
    {
      stream: "stderr",
      script:
        "process.stderr.write('w'.repeat(70000)); process.stderr.write('final warning'); process.stdout.write('ready');",
      expected: {
        exitCode: 0,
        stdout: "ready",
        stderr: `${"w".repeat(half)} … [output omitted] … ${"w".repeat(half - "final warning".length)}final warning`,
      },
    },
  ])(
    "drains overflowing $stream and preserves the other stream and exit status",
    async ({ script, expected }) => {
      await expect(
        execFileBoundedOutput(process.execPath, ["-e", script], {
          env: {},
          limit,
        }),
      ).resolves.toEqual({ ...expected, outputTruncated: true });
    },
  );

  it("returns a missing executable's errno and empty capture", async () => {
    const directory = await createTestTempDirectory("rea-command-launch-");
    await expect(
      execFileBoundedOutput(join(directory, "missing"), [], { env: {}, limit }),
    ).resolves.toEqual({
      exitCode: "ENOENT",
      stdout: "",
      stderr: "",
      outputTruncated: false,
    });
  });

  it("rejects invalid spawn input", async () => {
    await expect(
      execFileBoundedOutput("bad\0path", [], { env: {}, limit }),
    ).rejects.toMatchObject({ code: "ERR_INVALID_ARG_VALUE" });
  });

  it("closes the caller terminal before a thrown spawn settles", async () => {
    let releaseClose: () => void = () => undefined;
    const closeFinished = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    let markCloseStarted: () => void = () => undefined;
    const closeStarted = new Promise<void>((resolve) => {
      markCloseStarted = resolve;
    });
    const terminal = {
      fd: 4,
      close: () => {
        markCloseStarted();
        return closeFinished;
      },
    };
    const open = vi
      .spyOn(fs, "open")
      .mockImplementation(async (path, flags) => {
        expect(path).toBe("/dev/tty");
        expect(flags).toBe(constants.O_RDWR | constants.O_NONBLOCK);
        return terminal as never;
      });
    const launch = execFileBoundedOutput("bad\0path", [], {
      env: {},
      limit,
      relayTerminal: true,
    });
    try {
      await awaitAcknowledgement(closeStarted, launch, "caller terminal close");
      const stillWaiting = await Promise.race([
        launch.then(
          () => "settled" as const,
          () => "settled" as const,
        ),
        Promise.resolve("waiting" as const),
      ]);
      expect(stillWaiting).toBe("waiting");
      releaseClose();
      await expect(launch).rejects.toMatchObject({
        code: "ERR_INVALID_ARG_VALUE",
      });
    } finally {
      releaseClose();
      await launch.catch(() => undefined);
      open.mockRestore();
    }
  });

  it.each([-1, 1.5])("rejects timeoutMs %s before spawn", (timeoutMs) => {
    expect(() =>
      execFileBoundedOutput(process.execPath, ["-e", "process.exit(0)"], {
        env: {},
        limit,
        timeoutMs,
      }),
    ).toThrow(RangeError);
  });

  it("stops a process that is still running when the completion window elapses", async () => {
    const started = performance.now();
    const output = await execFileBoundedOutput(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60_000)"],
      { env: {}, limit, timeoutMs: 150 },
    );
    const elapsed = performance.now() - started;
    expectConclusiveStop(output, elapsed);
    expect(output.outputTruncated).toBe(false);
  });

  it("rejects a timeout longer than Node can schedule", () => {
    expect(() =>
      execFileBoundedOutput(process.execPath, ["-e", "process.exit(0)"], {
        env: {},
        limit,
        timeoutMs: MAX_NODE_TIMER_DELAY_MS + 1,
      }),
    ).toThrow(RangeError);
  });

  it("accepts the longest timeout Node can schedule", async () => {
    await expect(
      execFileBoundedOutput(process.execPath, ["-e", "process.exit(0)"], {
        env: {},
        limit,
        timeoutMs: MAX_NODE_TIMER_DELAY_MS,
      }),
    ).resolves.toEqual({
      exitCode: 0,
      stdout: "",
      stderr: "",
      outputTruncated: false,
    });
  });
});

describe("bounded command stop settlement", () => {
  const limit = 64 * 1024;

  it("settles when the process cannot be signalled", async () => {
    const originalKill = ChildProcess.prototype.kill;
    const childKill = vi
      .spyOn(ChildProcess.prototype, "kill")
      .mockImplementation(function (
        this: ChildProcess,
        signal?: NodeJS.Signals | number,
      ) {
        const args = this.spawnargs ?? [];
        if (args.some((arg) => String(arg).includes("rea-ignore-stop")))
          throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return originalKill.call(this, signal);
      });
    const originalProcessKill = process.kill.bind(process);
    const groupKill = vi.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === undefined || signal === "SIGTERM" || signal === "SIGKILL")
        throw Object.assign(new Error("EPERM"), {
          code: "EPERM",
          syscall: "kill",
        });
      return originalProcessKill(pid, signal);
    }) as typeof process.kill);
    const started = performance.now();
    try {
      const output = await execFileBoundedOutput(
        process.execPath,
        [
          "-e",
          "setTimeout(() => process.exit(0), 8_000); /* rea-ignore-stop */",
        ],
        { env: {}, limit, timeoutMs: 100 },
      );
      expect(performance.now() - started).toBeGreaterThanOrEqual(4_500);
      expect(performance.now() - started).toBeLessThan(12_000);
      expect(output.stopped).toBe("timeout");
      expect(output.signalDelivered).toBe(false);
    } finally {
      childKill.mockRestore();
      groupKill.mockRestore();
    }
  }, 15_000);
});

it("keeps the caller's session when package authorization needs a terminal", () => {
  expect(boundedCommandDetached("linux", "inherit")).toBe(false);
  expect(boundedCommandDetached("linux", undefined)).toBe(true);
  expect(boundedCommandDetached("win32", "inherit")).toBe(false);
  expect(boundedCommandDetached("darwin", undefined)).toBe(true);
});

describe("bounded command stop facts", () => {
  const limit = 64 * 1024;

  it("keeps the process exit status when a stop signal is refused", async () => {
    const originalKill = ChildProcess.prototype.kill;
    const childKill = vi
      .spyOn(ChildProcess.prototype, "kill")
      .mockImplementation(function (
        this: ChildProcess,
        signal?: NodeJS.Signals | number,
      ) {
        const args = this.spawnargs ?? [];
        if (args.some((arg) => String(arg).includes("rea-kill-refused"))) {
          this.emit(
            "error",
            Object.assign(new Error("kill EPERM"), {
              code: "EPERM",
              syscall: "kill",
            }),
          );
          return false;
        }
        return originalKill.call(this, signal);
      });
    const originalProcessKill = process.kill.bind(process);
    const groupKill = vi.spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: NodeJS.Signals | number,
    ) => {
      if (signal === undefined || signal === "SIGTERM" || signal === "SIGKILL")
        throw Object.assign(new Error("EPERM"), {
          code: "EPERM",
          syscall: "kill",
        });
      return originalProcessKill(pid, signal);
    }) as typeof process.kill);
    try {
      const output = await execFileBoundedOutput(
        process.execPath,
        [
          "-e",
          "setTimeout(() => process.exit(7), 400); /* rea-kill-refused */",
        ],
        { env: {}, limit, timeoutMs: 100 },
      );
      expect(output.exitCode).toBe(7);
      expect(output.stopped).toBe("timeout");
      expect(output.signalDelivered).toBe(false);
    } finally {
      childKill.mockRestore();
      groupKill.mockRestore();
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps an exit status that arrived before the completion window",
    async () => {
      const started = performance.now();
      let grandchild: number | undefined;
      try {
        const output = await execFileBoundedOutput(
          process.execPath,
          [
            "-e",
            "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{detached:true,stdio:'inherit'}); child.unref(); process.stderr.write(String(child.pid)+'\\n'); process.exit(1);",
          ],
          { env: process.env, limit, timeoutMs: 500 },
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(output.exitCode).toBe(1);
        expect(output).not.toHaveProperty("stopped");
        expect(output).not.toHaveProperty("signalDelivered");
        if (process.platform === "linux")
          expect(output.censusIncomplete).toBe(true);
        else {
          expect(output).not.toHaveProperty("censusIncomplete");
          expect(output).not.toHaveProperty("unfinishedDescendants");
        }
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
  );
});

describe("bounded command abandoned output", () => {
  const limit = 64 * 1024;

  it("reports truncated output when a descendant keeps the pipe after the leader exits", async () => {
    const started = performance.now();
    let grandchild: number | undefined;
    try {
      const output = await execFileBoundedOutput(
        process.execPath,
        [
          "-e",
          "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setTimeout(()=>process.stdout.write(\"late\\\\n\"),15000);setInterval(()=>{},1e9)'],{detached:true,stdio:'inherit',windowsHide:true}); process.stderr.write(String(child.pid)+'\\n'); child.unref(); process.exit(3);",
        ],
        { env: process.env, limit, timeoutMs: 200 },
      );
      grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
      expect(performance.now() - started).toBeLessThan(3_000);
      expect(output.exitCode).toBe(3);
      expect(output.stdout).not.toContain("late");
      expect(output.outputTruncated).toBe(true);
      expect(output).not.toHaveProperty("stopped");
      if (process.platform === "linux")
        expect(output.censusIncomplete).toBe(true);
      else {
        expect(output).not.toHaveProperty("censusIncomplete");
        expect(output).not.toHaveProperty("unfinishedDescendants");
      }
    } finally {
      if (grandchild !== undefined && Number.isInteger(grandchild))
        try {
          process.kill(grandchild, "SIGKILL");
        } catch {}
    }
  });

  it.skipIf(process.platform !== "linux")(
    "keeps the census incomplete when a group member holds the pipe",
    async () => {
      const started = performance.now();
      let grandchild: number | undefined;
      try {
        const output = await execFileBoundedOutput(
          process.execPath,
          [
            "-e",
            "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{stdio:'inherit'}); process.stderr.write(String(child.pid)+'\\n'); child.unref(); process.exit(0);",
          ],
          { env: process.env, limit, timeoutMs: 200 },
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(performance.now() - started).toBeLessThan(3_000);
        expect(output.exitCode).toBe(0);
        expect(output).not.toHaveProperty("stopped");
        expect(output.censusIncomplete).toBe(true);
        if (linuxChildListAvailable())
          expect(output.unfinishedDescendants).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ pid: grandchild }),
            ]),
          );
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
  );
});

describe("bounded command descendant stop", () => {
  const limit = 64 * 1024;
  const deadlineMs = 200;
  const realSetTimeout = globalThis.setTimeout;
  const readySentinel = "setInterval(()=>{},1e9);";

  const waitForReadyFile = async (path: string): Promise<boolean> => {
    const deadline = performance.now() + 10_000;
    while (performance.now() < deadline) {
      try {
        readFileSync(path);
        return true;
      } catch {
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
    }
    try {
      readFileSync(path);
      return true;
    } catch {
      return false;
    }
  };

  const execAfterReady = async (
    script: string,
  ): Promise<{
    readonly output: BoundedCommandOutput;
    readonly stopMs: number;
  }> => {
    const directory = await createTestTempDirectory("rea-descendant-ready-");
    const ready = join(directory, "ready");
    const at = script.lastIndexOf(readySentinel);
    if (at < 0) throw new Error("descendant script has no ready point");
    const marked =
      script.slice(0, at) +
      "require('node:fs').writeFileSync(process.env.REA_DESCENDANT_READY,'');" +
      script.slice(at);
    let signaledAt = 0;
    let sawReady = false;
    let stopPoll = false;
    let resolveReady: (() => void) | undefined;
    let resolveRelease: (() => void) | undefined;
    const readyAck = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const releaseDeadline = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    let poll: Promise<void> = Promise.resolve();
    let deadlineTimer: ReturnType<typeof realSetTimeout> | undefined;
    const schedule = realSetTimeout as unknown as (
      handler: () => void,
      timeout?: number,
    ) => ReturnType<typeof realSetTimeout>;
    const timers = vi.spyOn(globalThis, "setTimeout");
    timers.mockImplementation(((handler: () => void, timeout?: number) => {
      if (timeout !== deadlineMs || typeof handler !== "function")
        return schedule(handler, timeout);
      deadlineTimer = schedule(() => {
        poll = (async () => {
          if (stopPoll) return;
          const seen = await waitForReadyFile(ready);
          if (stopPoll) return;
          sawReady = seen;
          resolveReady?.();
          await releaseDeadline;
          if (stopPoll) return;
          signaledAt = performance.now();
          handler();
        })();
      }, 0);
      return deadlineTimer;
    }) as unknown as typeof setTimeout);
    const execution = execFileBoundedOutput(process.execPath, ["-e", marked], {
      env: { ...process.env, REA_DESCENDANT_READY: ready },
      limit,
      timeoutMs: deadlineMs,
    });
    try {
      await awaitAcknowledgement(readyAck, execution, "descendant ready");
      resolveRelease?.();
      const output = await execution;
      expect(sawReady).toBe(true);
      return { output, stopMs: performance.now() - signaledAt };
    } finally {
      stopPoll = true;
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      resolveRelease?.();
      await poll;
      timers.mockRestore();
    }
  };

  it.skipIf(process.platform !== "linux")(
    "settles when a descendant keeps the pipe after the leader exits",
    async () => {
      let grandchild: number | undefined;
      try {
        const { output, stopMs } = await execAfterReady(
          "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{detached:true,stdio:'inherit'}); process.stderr.write(String(child.pid)+'\\n'); process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1e9);",
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(stopMs).toBeGreaterThanOrEqual(4_500);
        expect(stopMs).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(Number.isInteger(grandchild)).toBe(true);
        if (linuxChildListAvailable()) {
          expect(output.signalDelivered).toBe(true);
          expect(await processHasStopped(grandchild as number)).toBe(true);
        } else expect(output.signalDelivered).toBe(false);
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux")(
    "stops a group member that starts while the leader is stopping",
    async () => {
      let grandchild: number | undefined;
      try {
        const { output, stopMs } = await execAfterReady(
          "const {spawn}=require('node:child_process'); process.on('SIGTERM',()=>{ const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{stdio:'inherit'}); process.stderr.write(String(child.pid)+'\\n'); process.exit(0); }); setInterval(()=>{},1e9);",
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(stopMs).toBeGreaterThanOrEqual(4_500);
        expect(stopMs).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(Number.isInteger(grandchild)).toBe(true);
        if (linuxChildListAvailable()) {
          expect(output.signalDelivered).toBe(true);
          expect(await processHasStopped(grandchild as number)).toBe(true);
        } else expect(output.signalDelivered).toBe(false);
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux")(
    "stops a detached worker forked by the leader signal handler",
    async () => {
      let grandchild: number | undefined;
      try {
        const { output, stopMs } = await execAfterReady(
          "const {spawn}=require('node:child_process'); process.on('SIGTERM',()=>{ const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{detached:true,stdio:'ignore'}); child.unref(); const until=Date.now()+250; while(Date.now()<until){} process.stderr.write(String(child.pid)+'\\n'); process.exit(0); }); setInterval(()=>{},1e9);",
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(stopMs).toBeGreaterThanOrEqual(4_500);
        expect(stopMs).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(Number.isInteger(grandchild)).toBe(true);
        if (linuxChildListAvailable()) {
          expect(output.signalDelivered).toBe(true);
          expect(await processHasStopped(grandchild as number)).toBe(true);
        } else expect(output.signalDelivered).toBe(false);
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );

  it
    .skipIf(process.platform !== "linux")
    .each(linuxChildListAvailable() ? [false, true] : [false])(
    "records a descendant still running after stop delivery reports %s",
    async (delivered) => {
      const originalProcessKill = process.kill.bind(process);
      const groupKill = vi.spyOn(process, "kill").mockImplementation(((
        pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        if (typeof pid === "number" && pid > 0 && signal === "SIGKILL") {
          if (delivered) return true;
          throw Object.assign(new Error("EPERM"), {
            code: "EPERM",
            syscall: "kill",
          });
        }
        return originalProcessKill(pid, signal);
      }) as typeof process.kill);
      const started = performance.now();
      let grandchild: number | undefined;
      try {
        const output = await execFileBoundedOutput(
          process.execPath,
          [
            "-e",
            "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{detached:true,stdio:'inherit'}); child.unref(); process.stderr.write(String(child.pid)+'\\n'); setInterval(()=>{},1e9);",
          ],
          { env: process.env, limit, timeoutMs: 200 },
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(performance.now() - started).toBeGreaterThanOrEqual(4_500);
        expect(performance.now() - started).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(output.signalDelivered).toBe(delivered);
        expect(Number.isInteger(grandchild)).toBe(true);
        if (linuxChildListAvailable())
          expect(output.unfinishedDescendants).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ pid: grandchild }),
            ]),
          );
        else expect(output.censusIncomplete).toBe(true);
      } finally {
        groupKill.mockRestore();
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux")(
    "keeps a live task after SIGKILL is accepted",
    async () => {
      const originalProcessKill = process.kill.bind(process);
      const groupKill = vi.spyOn(process, "kill").mockImplementation(((
        pid: number,
        signal?: NodeJS.Signals | number,
      ) => {
        if (signal === "SIGKILL") return true;
        return originalProcessKill(pid, signal);
      }) as typeof process.kill);
      let leader: number | undefined;
      try {
        const { output, stopMs } = await execAfterReady(
          "process.on('SIGTERM',()=>{}); process.stderr.write(String(process.pid)+'\\n'); setInterval(()=>{},1e9);",
        );
        leader = Number(output.stderr.trim());
        expect(stopMs).toBeGreaterThanOrEqual(4_500);
        expect(stopMs).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(Number.isInteger(leader)).toBe(true);
        if (linuxChildListAvailable()) {
          expect(output.signalDelivered).toBe(true);
          expect(output.unfinishedTransaction).toEqual(
            expect.objectContaining({ pid: leader }),
          );
        } else {
          expect(output.signalDelivered).toBe(false);
          expect(
            output.unfinishedTransaction ?? output.censusIncomplete,
          ).toBeTruthy();
        }
      } finally {
        groupKill.mockRestore();
        if (leader !== undefined && Number.isInteger(leader))
          try {
            process.kill(leader, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== "linux")(
    "stops a detached descendant that does not hold the leader pipes",
    async () => {
      let grandchild: number | undefined;
      try {
        const { output, stopMs } = await execAfterReady(
          "const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e','setInterval(()=>{},1e9)'],{detached:true,stdio:'ignore'}); child.unref(); process.stderr.write(String(child.pid)+'\\n'); process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1e9);",
        );
        grandchild = Number(output.stderr.trim().split(/\s+/u).at(-1));
        expect(stopMs).toBeGreaterThanOrEqual(4_500);
        expect(stopMs).toBeLessThan(12_000);
        expect(output.stopped).toBe("timeout");
        expect(Number.isInteger(grandchild)).toBe(true);
        if (linuxChildListAvailable()) {
          expect(await processHasStopped(grandchild as number)).toBe(true);
          if (!output.signalDelivered)
            expect(output.censusIncomplete).toBe(true);
        } else expect(output.signalDelivered).toBe(false);
      } finally {
        if (grandchild !== undefined && Number.isInteger(grandchild))
          try {
            process.kill(grandchild, "SIGKILL");
          } catch {}
      }
    },
    30_000,
  );
});

it("distinguishes stray bytes from split UTF-8 in child diagnostics", async () => {
  const script = `
    process.stdout.write(Buffer.from([65, 66, 67, 68, 128, 128, 128]));
    process.stderr.write("ABC🙂");
  `;
  await expect(
    execFileBoundedOutput(process.execPath, ["-e", script], {
      env: {},
      limit: 6,
    }),
  ).resolves.toEqual({
    exitCode: 0,
    stdout: "ABC … [output omitted] … ���",
    stderr: "ABC … [output omitted] … ",
    outputTruncated: true,
  });
});
