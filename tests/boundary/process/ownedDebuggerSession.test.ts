import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { spawn as spawnPty } from "@lydell/node-pty";

import { expect, it, onTestFinished, vi } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { waitForExit } from "../../support/process/processFixture.js";
import { testWaitDeadline, waitFor } from "../../support/testWait.js";
import {
  OwnedDebuggerCleanupError,
  retainedDebuggerProcessIds,
  retainedDebuggerRemediation,
} from "../../../src/process/ownedDebuggerCleanupError.js";
import {
  closeOwnedDebuggerSessions,
  type OwnedDebuggerDetachResult,
  type OwnedDebuggerStopResult,
  stopOwnedDebuggerProcess,
  verifyOwnedInferiorsEnded,
} from "../../../src/process/ownedDebuggerSession.js";
import { ProviderProcessSupervisor } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";

const triggerDescendantOutput = (port: number): void => {
  const socket = connect(port, "127.0.0.1");
  socket.on("error", () => {});
  socket.on("connect", () => socket.end());
};

type StopSession = Parameters<typeof stopOwnedDebuggerProcess>[0];

const fakeDebugger = (
  options: Partial<
    Pick<
      StopSession,
      | "detachInferior"
      | "verifiedInferior"
      | "verifyInferiorsEndedAfterExit"
      | "exited"
    > &
      Pick<StopSession["supervisor"], "waitForExit" | "waitForOutputClose">
  > = {},
) => {
  const { waitForExit, waitForOutputClose, ...facts } = options;
  const lifecycle: string[] = [];
  const session = {
    id: "debugger",
    exited: false,
    launched: {
      process: {
        pid: 101,
        kill: (signal: NodeJS.Signals) => {
          lifecycle.push(signal);
          return true;
        },
      },
    },
    supervisor: {
      waitForExit: waitForExit ?? (async () => true),
      waitForOutputClose: waitForOutputClose ?? (async () => true),
      limitAdditionalOutputBytes: vi.fn(),
      dispose: () => {
        lifecycle.push("dispose");
      },
      unrefOutputStreams: () => {
        lifecycle.push("unref");
      },
      ref: vi.fn(),
      unref: vi.fn(),
    },
    ...facts,
  };
  const stop = (platform: NodeJS.Platform = "linux") =>
    stopOwnedDebuggerProcess(session, "GDB", { platform });
  const closeAll = async () => {
    const sessions = new Map([[session.id, session]]);
    const closing = closeOwnedDebuggerSessions(sessions, () => stop(), "GDB");
    return { closing, sessions };
  };
  return { session, lifecycle, stop, closeAll };
};
const pendingDetach = () => {
  let settle!: (result: OwnedDebuggerDetachResult) => void;
  const pending = new Promise<OwnedDebuggerDetachResult>((resolve) => {
    settle = resolve;
  });
  return { detachInferior: vi.fn(() => pending), settle };
};
const noInferior = { state: "none_observed" };
const lostTransport = {
  status: "unavailable",
  reason: "transport desynchronized",
} as const;
const unknownInferior = {
  state: "unknown",
  reason: "transport desynchronized",
};

const closableSession = (id: string, pid?: number) => ({
  id,
  launched: { process: { pid } },
  supervisor: { ref: vi.fn(), unref: vi.fn() },
});

const startStopProbe = (source: string, pipeInput = false) => {
  const runId = randomUUID();
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    detached: process.platform !== "win32",
    env: { ...process.env, REA_PROCESS_RUN_ID: runId },
    stdio: [pipeInput ? "pipe" : "ignore", "pipe", "pipe"],
  });
  const leaderPid = child.pid;
  if (leaderPid === undefined) throw new Error("Fixture probe did not spawn");
  onTestFinished(async () => {
    const cleanup = await cleanupOwnedProcessGroup({
      runId,
      leaderPid,
      processGroupId: leaderPid,
    });
    expect(cleanup.cleaned, JSON.stringify(cleanup)).toBe(true);
  });
  let output = "";
  const collect = (chunk: Buffer | string): void => {
    output += chunk.toString();
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  return {
    child,
    get output() {
      return output;
    },
  };
};

const startDebuggerWithInferior = (inferiorSource: string) => {
  const debuggerSource = [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, ["-e", ${JSON.stringify(inferiorSource)}], { stdio: "inherit" });`,
    "process.exit(0);",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", debuggerSource], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const supervisor = new ProviderProcessSupervisor({
    process: child,
    ownsProcessLifetime: true,
  });
  let readyOutput = "";
  const inferiorPort = new Promise<number>((resolvePort) => {
    child.stdout?.on("data", (chunk: Buffer | string) => {
      readyOutput += chunk.toString();
      const match = /^ready:(\d+)$/mu.exec(readyOutput);
      if (match !== null) resolvePort(Number(match[1]));
    });
  });
  return { child, supervisor, inferiorPort };
};

it("preserves the session receiver when invoking the provider detach callback", async () => {
  const { session } = fakeDebugger();
  await expect(
    stopOwnedDebuggerProcess(
      {
        ...session,
        id: "receiver",
        async detachInferior(this: { id: string }) {
          expect(this.id).toBe("receiver");
          return { status: "no-inferior" };
        },
      },
      "GDB",
      { platform: "linux" },
    ),
  ).resolves.toEqual({ status: "stopped", inferior: noInferior });
  expect(session.supervisor.limitAdditionalOutputBytes).toHaveBeenCalledWith(
    64 * 1024,
  );
});

it.each([
  [{ status: "no-inferior" }, noInferior],
  [{ status: "detached", outputSink: "durable" }, { state: "detached" }],
  [{ status: "inferior-ended" }, { state: "exited" }],
  [lostTransport, unknownInferior],
] as const)(
  "stops a debugger whose detach reported %j and escalates only when it ignores SIGTERM",
  async (detached, inferior) => {
    for (const signals of [["SIGTERM"], ["SIGTERM", "SIGKILL"]]) {
      let waits = 0;
      const { lifecycle, stop } = fakeDebugger({
        detachInferior: async () => detached,
        waitForExit: async () => ++waits === signals.length,
      });
      vi.useFakeTimers();
      try {
        expect(await stop()).toEqual({ status: "stopped", inferior });
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      expect(lifecycle).toEqual([...signals, "unref", "dispose"]);
    }
  },
);

it("retries provider detachment after a rejected attempt", async () => {
  const detachInferior = vi
    .fn<() => Promise<{ readonly status: "no-inferior" }>>()
    .mockRejectedValueOnce(new Error("detach transport failed"))
    .mockResolvedValueOnce({ status: "no-inferior" });
  const { stop } = fakeDebugger({ detachInferior });
  expect(await stop()).toMatchObject({ status: "incomplete" });
  expect(await stop()).toEqual({ status: "stopped", inferior: noInferior });
  expect(detachInferior).toHaveBeenCalledTimes(2);
});

it.each([
  ["already_exited", true, { status: "no-inferior" }, noInferior],
  ["stopped", false, lostTransport, unknownInferior],
] as const)(
  "retains ownership until inherited output writers close, then reports %s",
  async (status, exitObserved, detached, inferior) => {
    let outputClosed = false;
    const { session, lifecycle, stop } = fakeDebugger({
      detachInferior: async () => detached,
      waitForOutputClose: async () => outputClosed,
    });
    expect(await stop()).toMatchObject({
      status: "incomplete",
      reason: expect.stringMatching(/output streams/i),
    });
    expect(lifecycle).toEqual(["SIGTERM"]);
    session.exited = exitObserved;
    outputClosed = true;
    expect(await stop()).toEqual({ status, inferior });
    expect(lifecycle.slice(-2)).toEqual(["unref", "dispose"]);
  },
);

it("retains process supervision after an incomplete stop and disposes after a retry observes exit", async () => {
  let waits = 0;
  const detachInferior = vi
    .fn<
      () => Promise<{
        readonly status: "detached";
        readonly outputSink: "durable";
      }>
    >()
    .mockResolvedValueOnce({ status: "detached", outputSink: "durable" })
    .mockRejectedValue(
      new Error("debugger transport closed during termination"),
    );
  const { lifecycle, stop } = fakeDebugger({
    detachInferior,
    waitForExit: async () => ++waits === 3,
  });
  expect(await stop()).toEqual({
    status: "incomplete",
    code: "process-did-not-exit",
    reason: "Owned GDB process did not exit after direct termination.",
  });
  expect(lifecycle).toEqual(["SIGTERM", "SIGKILL"]);
  expect(await stop()).toEqual({
    status: "stopped",
    inferior: { state: "detached" },
  });
  expect(lifecycle).toEqual([
    "SIGTERM",
    "SIGKILL",
    "SIGTERM",
    "unref",
    "dispose",
  ]);
  expect(detachInferior).toHaveBeenCalledOnce();
});

it("refuses Windows job-backed debugger termination before signaling", async () => {
  const { lifecycle, stop } = fakeDebugger();
  expect(await stop("win32")).toEqual({
    status: "incomplete",
    code: "windows-stop-unsafe",
    reason: expect.stringMatching(
      /Windows.*job termination.*inferior processes/i,
    ),
  });
  expect(lifecycle).toEqual([]);
});

it.each([
  [
    "win32",
    "active descendants",
    async (): Promise<boolean> => false,
    "Owned GDB process leader exited, but its Windows Job Object still has active descendants or has not reported settlement.",
  ],
  [
    "linux",
    "open output streams",
    async (): Promise<boolean> => false,
    "Owned GDB process leader exited, but inherited output streams are still open or have not reported settlement.",
  ],
  [
    "linux",
    "an Error",
    (): Promise<never> => Promise.reject(new Error("pipe state unknown")),
    "Owned GDB inherited output stream settlement could not be verified: pipe state unknown",
  ],
  [
    "linux",
    "a non-Error rejection",
    (): Promise<never> => Promise.reject("pipe state unknown"),
    "Owned GDB inherited output stream settlement could not be verified: pipe state unknown",
  ],
  [
    "win32",
    "an Error",
    (): Promise<never> => Promise.reject(new Error("job state unknown")),
    "Owned GDB Windows Job Object settlement could not be verified: job state unknown",
  ],
] as const)(
  "retains an exited %s session when output settlement reports %s",
  async (platform, _label, waitForOutputClose, reason) => {
    const { lifecycle, stop } = fakeDebugger({
      exited: true,
      verifiedInferior: () => "none_observed",
      waitForOutputClose,
    });
    expect(await stop(platform)).toEqual({
      status: "incomplete",
      code: "output-unsettled",
      reason,
    });
    expect(lifecycle).toEqual([]);
  },
);

it.each([
  [
    "has no detach capability",
    undefined,
    "detach-unsupported",
    "Owned GDB inferior detach cannot be verified because the provider has no detach capability.",
  ],
  [
    "rejects with an Error",
    (): Promise<never> => Promise.reject(new Error("MI detach failed")),
    "detach-failed",
    "Owned GDB inferior detach could not be verified: MI detach failed",
  ],
  [
    "rejects with a non-Error",
    (): Promise<never> => Promise.reject("detach state unknown"),
    "detach-failed",
    "Owned GDB inferior detach could not be verified: detach state unknown",
  ],
  [
    "does not confirm a durable output sink",
    async () => ({ status: "detached" }) as never,
    "detach-unconfirmed",
    "Owned GDB provider did not confirm no inferior or detachment with a durable output sink.",
  ],
] as const)(
  "does not signal an active debugger when its provider %s",
  async (_label, detachInferior, code, reason) => {
    const { lifecycle, stop } = fakeDebugger(
      detachInferior === undefined ? {} : { detachInferior },
    );
    expect(await stop()).toEqual({ status: "incomplete", code, reason });
    expect(lifecycle).toEqual([]);
  },
);

it("skips inferior-ended proof for a recorded unavailable detach after exit", async () => {
  const verifyInferiorsEndedAfterExit = vi.fn(async () => false);
  const { session, stop } = fakeDebugger({
    detachInferior: async () => lostTransport,
    verifyInferiorsEndedAfterExit,
    waitForExit: async () => false,
  });
  expect(await stop()).toMatchObject({ status: "incomplete" });
  session.exited = true;
  expect(await stop()).toEqual({
    status: "already_exited",
    inferior: unknownInferior,
  });
  expect(verifyInferiorsEndedAfterExit).not.toHaveBeenCalled();
});

it("retains an exited debugger after provider detach failed without an inferior proof", async () => {
  const { session, lifecycle, stop, closeAll } = fakeDebugger({
    detachInferior: async () => Promise.reject(new Error("MI detach failed")),
  });
  expect(await stop()).toMatchObject({ code: "detach-failed" });
  session.exited = true;
  const { closing, sessions } = await closeAll();
  await expect(closing).rejects.toThrow(
    "One or more owned GDB processes did not stop cleanly",
  );
  expect(sessions.get(session.id)).toBe(session);
  expect(lifecycle).toEqual([]);
});

it("recovers failed detach only after the identified inferior ends and output settles", async () => {
  let inferiorEnded = false;
  const waitForOutputClose = vi.fn(async () => true);
  const { session, lifecycle, stop, closeAll } = fakeDebugger({
    detachInferior: async () => Promise.reject(new Error("detach failed")),
    verifyInferiorsEndedAfterExit: async () => inferiorEnded,
    waitForOutputClose,
  });
  expect(await stop()).toMatchObject({ status: "incomplete" });
  session.exited = true;
  expect(await stop()).toMatchObject({ status: "incomplete" });
  expect(waitForOutputClose).not.toHaveBeenCalled();
  inferiorEnded = true;
  const { closing, sessions } = await closeAll();
  await closing;
  expect(waitForOutputClose).toHaveBeenCalledOnce();
  expect(lifecycle).toEqual(["unref", "dispose"]);
  expect(sessions.size).toBe(0);
});

it.each([
  { observed: "100", ended: false },
  { observed: "200", ended: true },
  { observed: null, ended: true },
])(
  "compares captured inferior identity with $observed",
  async ({ observed, ended }) => {
    expect(
      await verifyOwnedInferiorsEnded(
        [{ pid: "123", startTime: "100" }],
        async () => observed,
      ),
    ).toBe(ended);
  },
);

it("preserves unknown identity reads and rejects empty proof", async () => {
  const read = vi.fn(async () => {
    throw new Error("identity unreadable");
  });
  await expect(
    verifyOwnedInferiorsEnded([{ pid: "123", startTime: "100" }], read),
  ).rejects.toThrow("identity unreadable");
  read.mockClear();
  expect(await verifyOwnedInferiorsEnded([], read)).toBe(false);
  expect(read).not.toHaveBeenCalled();
});

it("keeps a provider-verified detach when the debugger exits before owned cleanup", async () => {
  const verifyInferiorsEndedAfterExit = vi.fn(async () => false);
  const { lifecycle, stop } = fakeDebugger({
    exited: true,
    verifiedInferior: () => "detached",
    verifyInferiorsEndedAfterExit,
  });
  expect(await stop()).toEqual({
    status: "already_exited",
    inferior: { state: "detached" },
  });
  expect(verifyInferiorsEndedAfterExit).not.toHaveBeenCalled();
  expect(lifecycle).toEqual(["unref", "dispose"]);
});

it("retains an owned debugger until its single inferior detach settles", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { detachInferior, settle } = pendingDetach();
  const { lifecycle, stop } = fakeDebugger({ detachInferior });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const stopping = stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await stopping).toEqual({
      status: "incomplete",
      code: "detach-timeout",
      reason: expect.stringMatching(
        /inferior detach.*not verified.*1000 ms.*no runtime override/i,
      ),
    });
  }
  expect(lifecycle).toEqual([]);
  settle({ status: "detached", outputSink: "durable" });
  await vi.advanceTimersByTimeAsync(0);
  expect(await stop()).toEqual({
    status: "stopped",
    inferior: { state: "detached" },
  });
  expect(detachInferior).toHaveBeenCalledOnce();
  expect(lifecycle).toEqual(["SIGTERM", "unref", "dispose"]);
});

it("retains an exited session while a timed-out detach attempt is still pending", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const { detachInferior, settle } = pendingDetach();
  const { session, lifecycle, stop, closeAll } = fakeDebugger({
    detachInferior,
  });
  const attempt = stop();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await attempt).toMatchObject({ status: "incomplete" });

  session.exited = true;
  const retained = await closeAll();
  await expect(retained.closing).rejects.toThrow(
    "One or more owned GDB processes did not stop cleanly",
  );
  expect(retained.sessions.get(session.id)).toBe(session);
  expect(lifecycle).toEqual([]);

  settle({ status: "no-inferior" });
  await vi.advanceTimersByTimeAsync(0);
  const released = await closeAll();
  await released.closing;
  expect(released.sessions.size).toBe(0);
  expect(lifecycle).toEqual(["unref", "dispose"]);
  expect(detachInferior).toHaveBeenCalledOnce();
});

it("requires the Windows Job Object to close before releasing an exited session", async () => {
  let closeWaits = 0;
  const { lifecycle, stop } = fakeDebugger({
    exited: true,
    verifiedInferior: () => "none_observed",
    waitForOutputClose: async () => ++closeWaits > 1,
  });
  expect(await stop("win32")).toMatchObject({ status: "incomplete" });
  expect(lifecycle).toEqual([]);
  expect(await stop("win32")).toEqual({
    status: "already_exited",
    inferior: noInferior,
  });
  expect(closeWaits).toBe(2);
  expect(lifecycle).toEqual(["dispose"]);
});

it("uses the host platform when an exited debugger is stopped without options", async () => {
  const waitForOutputClose = vi.fn(async () => true);
  const { session, lifecycle } = fakeDebugger({
    exited: true,
    verifiedInferior: () => "none_observed",
    waitForOutputClose,
  });
  expect(await stopOwnedDebuggerProcess(session, "GDB")).toEqual({
    status: "already_exited",
    inferior: noInferior,
  });
  expect(waitForOutputClose.mock.calls).toEqual([[1_000]]);
  expect(lifecycle).toEqual(
    process.platform === "win32" ? ["dispose"] : ["unref", "dispose"],
  );
});

it.skipIf(process.platform === "win32")(
  "keeps supervision until a late-writing descendant closes inherited output after leader exit",
  async () => {
    const inferiorSource = [
      'const { createServer } = require("node:net");',
      "const server = createServer((socket) => {",
      '  process.stdout.write("late-stdout-sentinel\\n");',
      '  process.stderr.write("late-stderr-sentinel\\n");',
      "  socket.end();",
      "  setImmediate(() => process.exit(0));",
      "});",
      'server.listen(0, "127.0.0.1", () => process.stdout.write(`ready:${server.address().port}\\n`));',
    ].join("\n");
    const { child, supervisor, inferiorPort } =
      startDebuggerWithInferior(inferiorSource);
    let port: number | undefined;

    try {
      await once(child, "exit");
      const readyPort = await inferiorPort;
      port = readyPort;
      const limitAdditionalOutputBytes =
        supervisor.limitAdditionalOutputBytes.bind(supervisor);
      vi.spyOn(supervisor, "limitAdditionalOutputBytes").mockImplementation(
        (maxBytes) => {
          limitAdditionalOutputBytes(maxBytes);
          triggerDescendantOutput(readyPort);
        },
      );
      const result = await stopOwnedDebuggerProcess(
        {
          id: "leader-exited-with-inferior",
          exited: true,
          verifiedInferior: () => "none_observed" as const,
          launched: { process: child },
          supervisor,
        },
        "GDB",
        { platform: "linux" },
      );

      expect(result).toEqual({
        status: "already_exited",
        inferior: { state: "none_observed" },
      });
      expect(supervisor.snapshot().stdout.text).toContain(
        "late-stdout-sentinel",
      );
      expect(supervisor.snapshot().stderr.text).toContain(
        "late-stderr-sentinel",
      );
    } finally {
      if (port !== undefined) triggerDescendantOutput(port);
      supervisor.dispose();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "keeps late debugger output bounded and drained across cleanup retries",
  async () => {
    const inferiorSource = [
      'const { createServer } = require("node:net");',
      "const writePair = (stdout, stderr) => Promise.all([",
      "  new Promise((resolve) => process.stdout.write(stdout, resolve)),",
      "  new Promise((resolve) => process.stderr.write(stderr, resolve)),",
      "]);",
      "let outputCount = 0;",
      "const server = createServer((socket) => {",
      "  outputCount += 1;",
      '  const output = outputCount === 1 ? writePair("a".repeat(40 * 1024), "b".repeat(40 * 1024)) : writePair("c".repeat(40 * 1024), "d".repeat(40 * 1024));',
      "  socket.end();",
      "  if (outputCount === 2) void output.then(() => process.exit(0));",
      "});",
      'server.listen(0, "127.0.0.1", () => process.stdout.write(`ready:${server.address().port}\\n`));',
    ].join("\n");
    const { child, supervisor, inferiorPort } =
      startDebuggerWithInferior(inferiorSource);
    let port: number | undefined;
    const session = {
      id: "leader-exited-retrying-inferior",
      exited: true,
      verifiedInferior: () => "none_observed" as const,
      launched: { process: child },
      supervisor,
    };

    try {
      await once(child, "exit");
      const readyPort = await inferiorPort;
      port = readyPort;
      const initialStdoutBytes = supervisor.snapshot().stdout.observedBytes;
      const limitAdditionalOutputBytes =
        supervisor.limitAdditionalOutputBytes.bind(supervisor);
      vi.spyOn(supervisor, "limitAdditionalOutputBytes").mockImplementation(
        (maxBytes) => {
          limitAdditionalOutputBytes(maxBytes);
          triggerDescendantOutput(readyPort);
        },
      );
      const first = await stopOwnedDebuggerProcess(session, "GDB", {
        platform: "linux",
      });
      expect(first.status).toBe("incomplete");
      expect(supervisor.snapshot().stdout.observedBytes).toBe(
        initialStdoutBytes + 40 * 1024,
      );
      expect(supervisor.snapshot().stderr.observedBytes).toBe(40 * 1024);

      const second = await stopOwnedDebuggerProcess(session, "GDB", {
        platform: "linux",
      });
      expect(second).toEqual({
        status: "already_exited",
        inferior: { state: "none_observed" },
      });
      const snapshot = supervisor.snapshot();
      expect(snapshot.stdout.observedBytes).toBe(
        initialStdoutBytes + 80 * 1024,
      );
      expect(snapshot.stderr.observedBytes).toBe(80 * 1024);
      expect(snapshot.stdout.bytes + snapshot.stderr.bytes).toBe(
        initialStdoutBytes + 64 * 1024,
      );
      expect(snapshot.diagnosticTruncated).toBe(true);
    } finally {
      if (port !== undefined) {
        triggerDescendantOutput(port);
        triggerDescendantOutput(port);
      }
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      supervisor.dispose();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "retains the debugger owner while an unknown descendant holds output pipes open",
  async () => {
    const releaseDirectory = await createTestTempDirectory(
      "rea-debugger-output-writer-",
    );
    const releaseFile = join(releaseDirectory, "release-writer");
    const writerSource = `const{existsSync,watch}=require("node:fs");const watcher=watch(${JSON.stringify(releaseDirectory)},()=>{if(existsSync(${JSON.stringify(releaseFile)})){watcher.close();process.exit(0)}});process.stdout.write("writer-ready\\n");`;
    const providerProcessUrl = new URL(
      "../../../dist/process/ProviderProcess.js",
      import.meta.url,
    ).href;
    const debuggerSessionUrl = new URL(
      "../../../dist/process/ownedDebuggerSession.js",
      import.meta.url,
    ).href;
    const debuggerSource = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(writerSource)}], { stdio: "inherit" });`,
      "process.stdout.write(`debugger=${process.pid}\\n`);",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const probeSource = [
      'import { spawn } from "node:child_process";',
      'import { once } from "node:events";',
      `import { ProviderProcessSupervisor } from ${JSON.stringify(providerProcessUrl)};`,
      `import { stopOwnedDebuggerProcess } from ${JSON.stringify(debuggerSessionUrl)};`,
      `const child = spawn(process.execPath, ["-e", ${JSON.stringify(debuggerSource)}], { stdio: ["ignore", "pipe", "pipe"] });`,
      "const supervisor = new ProviderProcessSupervisor({ process: child, ownsProcessLifetime: true });",
      "const closed = Promise.all([once(child.stdout, 'close'), once(child.stderr, 'close')]);",
      "let output = '';",
      "await new Promise((resolve, reject) => {",
      "  child.stdout.on('data', (chunk) => {",
      "    output += chunk.toString();",
      "    const debuggerMatch = /^debugger=(\\d+)/mu.exec(output);",
      "    if (debuggerMatch) process.stderr.write(`debugger-pid=${debuggerMatch[1]}\\n`);",
      "    if (output.includes('writer-ready\\n')) { resolve(); }",
      "  });",
      "  child.once('error', reject);",
      "  child.once('close', () => reject(new Error('output writer did not report readiness: ' + output)));",
      "});",
      "const session = { id: 'debugger', get exited() { return child.exitCode !== null || child.signalCode !== null; }, launched: { process: child }, supervisor };",
      "session.detachInferior = async () => ({ status: 'no-inferior' });",
      "const result = await stopOwnedDebuggerProcess(session, 'GDB', { platform: 'linux' });",
      "process.stdout.write(JSON.stringify({ result }) + '\\n');",
      "await new Promise((resolve) => process.stdin.once('data', () => { process.stdin.destroy(); resolve(); }));",
      "await closed;",
      "const retried = await stopOwnedDebuggerProcess(session, 'GDB', { platform: 'linux' });",
      "process.stdout.write(JSON.stringify({ retried }) + '\\n');",
    ].join("\n");
    const stopProbe = startStopProbe(probeSource, true);
    const probe = stopProbe.child;
    await waitFor(() =>
      expect(stopProbe.output).toMatch(/^\{"result":.*\}\r?\n/mu),
    );
    expect(stopProbe.output).toContain(
      '"status":"incomplete","code":"output-unsettled"',
    );
    expect(probe.exitCode).toBeNull();
    expect(probe.signalCode).toBeNull();

    await writeFile(releaseFile, "release");
    probe.stdin?.end("retry\n");
    expect(await waitForExit(probe, testWaitDeadline()), stopProbe.output).toBe(
      true,
    );
    expect(probe.exitCode, stopProbe.output).toBe(0);
    await waitFor(() =>
      expect(stopProbe.output).toContain(
        '{"retried":{"status":"already_exited","inferior":{"state":"none_observed"}}}\n',
      ),
    );
  },
);

it.skipIf(process.platform === "win32")(
  "preserves inferior output written to its selected PTY after the REA probe exits",
  async () => {
    const inferiorSource = [
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (input) => { if (input.includes("write-after-probe")) { process.stdout.write("stdout-after-probe-sentinel\\n"); process.stderr.write("stderr-after-probe-sentinel\\n"); } });',
      'process.stdout.write("inferior-ready\\n");',
    ].join("\n");
    const terminal = spawnPty(process.execPath, ["-e", inferiorSource], {
      name: "xterm",
      cols: 100,
      rows: 20,
    });
    let terminalExited = false;
    terminal.onExit(() => {
      terminalExited = true;
    });
    onTestFinished(async () => {
      if (!terminalExited) terminal.kill("SIGKILL");
      await waitFor(() =>
        expect(terminalExited, "PTY inferior exit").toBe(true),
      );
    });
    let terminalOutput = "";
    terminal.onData((data) => {
      terminalOutput += data;
    });
    await waitFor(() => expect(terminalOutput).toContain("inferior-ready"));
    const providerProcessUrl = new URL(
      "../../../dist/process/ProviderProcess.js",
      import.meta.url,
    ).href;
    const debuggerSessionUrl = new URL(
      "../../../dist/process/ownedDebuggerSession.js",
      import.meta.url,
    ).href;
    const probeSource = [
      'import { spawn } from "node:child_process";',
      `import { ProviderProcessSupervisor } from ${JSON.stringify(providerProcessUrl)};`,
      `import { stopOwnedDebuggerProcess } from ${JSON.stringify(debuggerSessionUrl)};`,
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "pipe"] });',
      "process.stdout.write(`debugger-pid=${child.pid}\\n`);",
      "const supervisor = new ProviderProcessSupervisor({ process: child, ownsProcessLifetime: true });",
      "const session = { id: 'debugger-with-selected-pty-inferior', get exited() { return child.exitCode !== null || child.signalCode !== null; }, launched: { process: child }, supervisor, detachInferior: async () => ({ status: 'detached', outputSink: 'durable' }) };",
      "const result = await stopOwnedDebuggerProcess(session, 'GDB', { platform: 'linux' });",
      "process.stdout.write(`probe-result=${JSON.stringify(result)}\\n`);",
    ].join("\n");
    const stopProbe = startStopProbe(probeSource);
    const probe = stopProbe.child;
    expect(await waitForExit(probe, testWaitDeadline()), stopProbe.output).toBe(
      true,
    );
    expect(probe.exitCode, stopProbe.output).toBe(0);
    await waitFor(() =>
      expect(stopProbe.output).toContain(
        'probe-result={"status":"stopped","inferior":{"state":"detached"}}',
      ),
    );
    expect(terminalExited).toBe(false);

    terminal.write("write-after-probe\n");
    await waitFor(() => {
      expect(terminalOutput).toContain("stdout-after-probe-sentinel");
      expect(terminalOutput).toContain("stderr-after-probe-sentinel");
    });
    expect(terminalExited).toBe(false);
  },
);

it("removes stopped sessions and retains incomplete sessions when closing all", async () => {
  const sessions = new Map([
    ["stopped", closableSession("stopped")],
    ["incomplete", closableSession("incomplete")],
  ]);

  await expect(
    closeOwnedDebuggerSessions(
      sessions,
      async (session) =>
        session.id === "incomplete"
          ? {
              status: "incomplete",
              code: "stop-failed",
              reason: "process remains alive",
            }
          : { status: "stopped", inferior: { state: "none_observed" } },
      "GDB",
    ),
  ).rejects.toMatchObject({
    errors: [
      expect.objectContaining({
        code: "stop-failed",
        message: "process remains alive",
      }),
    ],
  });
  expect([...sessions.keys()]).toEqual(["incomplete"]);
});

it("does not remove a replacement session installed under the same key while stopping", async () => {
  const original = closableSession("shared-key");
  const replacement = closableSession("shared-key");
  const sessions = new Map([["shared-key", original]]);
  let finishStop!: (result: OwnedDebuggerStopResult) => void;
  const stopping = new Promise<OwnedDebuggerStopResult>((resolve) => {
    finishStop = resolve;
  });

  const closing = closeOwnedDebuggerSessions(
    sessions,
    async () => stopping,
    "GDB",
  );
  await Promise.resolve();
  sessions.set("shared-key", replacement);
  finishStop({ status: "stopped", inferior: { state: "none_observed" } });
  await closing;

  expect(sessions.get("shared-key")).toBe(replacement);
});

it("closes an empty owned-session collection", async () => {
  const sessions = new Map<string, ReturnType<typeof closableSession>>();
  await expect(
    closeOwnedDebuggerSessions(
      sessions,
      async () => ({ status: "stopped", inferior: { state: "none_observed" } }),
      "GDB",
    ),
  ).resolves.toBeUndefined();
});

it("settles every stop and retains rejected sessions while removing successful ones", async () => {
  const sessions = new Map([
    ["stopped", closableSession("stopped")],
    ["rejected", closableSession("rejected")],
    ["string-rejected", closableSession("string-rejected")],
    ["incomplete", closableSession("incomplete")],
  ]);
  const calls: string[] = [];

  await expect(
    closeOwnedDebuggerSessions(
      sessions,
      async (session) => {
        calls.push(session.id);
        if (session.id === "rejected") throw new Error("signal failed");
        if (session.id === "string-rejected") throw "string rejection";
        if (session.id === "incomplete")
          return {
            status: "incomplete",
            code: "stop-failed",
            reason: "still alive",
          };
        return { status: "stopped", inferior: { state: "none_observed" } };
      },
      "GDB",
    ),
  ).rejects.toMatchObject({
    message: "One or more owned GDB processes did not stop cleanly",
    errors: [
      expect.objectContaining({ message: "signal failed" }),
      expect.objectContaining({ message: "string rejection" }),
      expect.objectContaining({ message: "still alive" }),
    ],
  });

  expect(calls).toHaveLength(4);
  expect([...sessions.keys()]).toEqual([
    "rejected",
    "string-rejected",
    "incomplete",
  ]);
});

it("stops retained sessions holding the host and names them, leaving stopped peers alone", async () => {
  const stopped = closableSession("stopped", 101);
  const rejected = closableSession("rejected", 102);
  const incomplete = closableSession("incomplete", 103);
  const unidentified = closableSession("unidentified");
  const sessions = new Map(
    [stopped, rejected, incomplete, unidentified].map((session) => [
      session.id,
      session,
    ]),
  );

  const failure: unknown = await closeOwnedDebuggerSessions(
    sessions,
    async (session) => {
      if (session === stopped)
        return { status: "stopped", inferior: { state: "none_observed" } };
      if (session === rejected) throw new Error("signal failed");
      return {
        status: "incomplete",
        code: "stop-failed",
        reason: "still alive",
      };
    },
    "Rizin",
  ).catch((cause: unknown) => cause);

  expect(failure).toBeInstanceOf(OwnedDebuggerCleanupError);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as OwnedDebuggerCleanupError).retainedProcessIds).toEqual([
    102, 103,
  ]);
  expect(stopped.supervisor.unref).not.toHaveBeenCalled();
  for (const retained of [rejected, incomplete, unidentified])
    expect(retained.supervisor.unref).toHaveBeenCalledOnce();
  expect([...sessions.keys()]).toEqual([
    "rejected",
    "incomplete",
    "unidentified",
  ]);
});

it("holds the host again while retrying a retained session and leaves it held on success", async () => {
  const session = closableSession("retained", 101);
  const sessions = new Map([[session.id, session]]);
  const order: string[] = [];
  session.supervisor.ref.mockImplementation(() => order.push("ref"));
  session.supervisor.unref.mockImplementation(() => order.push("unref"));
  let stopResult: OwnedDebuggerStopResult = {
    status: "incomplete",
    code: "stop-failed",
    reason: "still alive",
  };
  const stop = async () => {
    order.push("stop");
    return stopResult;
  };

  await expect(
    closeOwnedDebuggerSessions(sessions, stop, "GDB"),
  ).rejects.toBeInstanceOf(OwnedDebuggerCleanupError);
  expect(order).toEqual(["ref", "stop", "unref"]);

  order.length = 0;
  stopResult = { status: "stopped", inferior: { state: "none_observed" } };
  await closeOwnedDebuggerSessions(sessions, stop, "GDB");
  expect(order).toEqual(["ref", "stop"]);
  expect(sessions.size).toBe(0);
});

it("finds retained debugger IDs through composed failures without looping on cycles", () => {
  const first = new OwnedDebuggerCleanupError([], "first", [101, 102]);
  const second = new OwnedDebuggerCleanupError([], "second", [102, 103]);
  const cyclic = new Error("cyclic", { cause: second });
  Object.assign(second, { cause: cyclic });
  const composed = new AggregateError(
    [first, new Error("wrapped", { cause: cyclic }), new Error("peer"), null],
    "outer",
  );

  expect(retainedDebuggerProcessIds(composed)).toEqual([101, 102, 103]);
  expect(retainedDebuggerProcessIds(new Error("peer"))).toEqual([]);
  expect(retainedDebuggerProcessIds(undefined)).toEqual([]);
});

it("names every retained debugger in its remediation", () => {
  const remediation = retainedDebuggerRemediation([4242, 4243]);
  expect(remediation).toMatch(/no later REA command can retry this cleanup/iu);
  expect(remediation).toMatch(/\b4242\b/u);
  expect(remediation).toMatch(/\b4243\b/u);
});
