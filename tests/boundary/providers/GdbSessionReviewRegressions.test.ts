import {
  createGdbFixtureOwner,
  expectGdbSessionStarted,
  expectNoUnmodeledGdbCommands,
  fakeGdbLineScript,
  fakeGdbModeledReplies,
  fakeGdbStartupPreamble,
} from "./gdbTestHelpers.js";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { delimiter, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { GdbSessionManager } from "../../../src/gdb/GdbSessionManager.js";
import { AnalysisSettings } from "../../../src/application/AnalysisSettings.js";
import { evidenceSchema } from "../../../src/domain/evidence.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { stopOwnedDebuggerProcess } from "../../../src/process/ownedDebuggerSession.js";
import { OwnedDebuggerSessionRegistry } from "../../../src/process/OwnedDebuggerSessionRegistry.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { waitForPosixProcessStopped } from "../../support/process/observePosixProcess.js";
import { testWaitDeadline } from "../../support/testWait.js";

const createGdbManagerForInjectedPlatform = (
  options: ConstructorParameters<typeof GdbSessionManager>[0] = {},
): GdbSessionManager =>
  new GdbSessionManager({
    spawnProcess: fixtureOwner.spawnProcess,
    platform: "linux",
    ...options,
  });

let directory: string | undefined;
const fixtureOwner = createGdbFixtureOwner();
const managers: Array<{ closeAll(): Promise<void> }> = [];
const unmodeledPath = (): string => {
  if (directory === undefined) throw new Error("test directory is not set");
  return join(directory, "unmodeled");
};

const posixIt = it.skipIf(process.platform === "win32");
const ACCEPT_STARTUP =
  'if (command === "-gdb-set auto-load off") answer(token, "^done");';

const writeFakeGdb = async (
  reply: string,
  setup: (root: string) => string = () => "",
) => {
  const root = await mkdtemp(join(tmpdir(), "rea-gdb-review-"));
  directory = root;
  const provider = join(root, "gdb");
  await writeFile(provider, fakeGdbLineScript(reply, setup(root)));
  await chmod(provider, 0o700);
  return { provider, root };
};
const writeModeledGdb = (setup: (root: string) => string = () => "") =>
  writeFakeGdb(
    "answerModeled(token, command);",
    (root) => `${fakeGdbModeledReplies(unmodeledPath())}\n${setup(root)}`,
  );
const managedGdb = (
  provider: string,
  options: ConstructorParameters<typeof GdbSessionManager>[0] = {},
): GdbSessionManager => {
  const manager = createGdbManagerForInjectedPlatform({
    ...options,
    environment: { REA_GDB_COMMAND: provider, ...options.environment },
  });
  managers.push(manager);
  return manager;
};
const incompleteStop = (reason: string) => async () =>
  ({ status: "incomplete", code: "stop-failed", reason }) as const;
const unstoppableAbort = (): AbortController => {
  const controller = new AbortController();
  controller.signal.addEventListener("abort", (event) => {
    event.stopImmediatePropagation();
  });
  return controller;
};

it.each([
  ["win32", "Job Object"],
  ["darwin", "available only on Linux"],
] as const)(
  "rejects persistent GDB on %s before launching a provider",
  async (platform, reason) => {
    let spawnCalls = 0;
    const gdb = await createGdbManagerForInjectedPlatform({
      platform,
      spawnProcess: async () => {
        spawnCalls += 1;
        throw new Error("unexpected provider launch");
      },
    }).start();

    expect(gdb).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        operation: "start_gdb_session",
        message: expect.stringContaining(reason),
      },
    });
    expect(spawnCalls).toBe(0);
  },
);

posixIt("spawns GDB from the provider environment snapshot", async () => {
  const { root } = await writeModeledGdb(
    (path) =>
      `fs.writeFileSync(${JSON.stringify(join(path, "started"))}, "started");`,
  );
  const environment: NodeJS.ProcessEnv = {
    PATH: [root, process.env.PATH ?? ""].join(delimiter),
  };
  const manager = createGdbManagerForInjectedPlatform({ environment });
  managers.push(manager);
  environment.PATH = join(root, "mutated-bin");
  const started = await expectGdbSessionStarted(manager);
  await expect(readFile(join(root, "started"), "utf8")).resolves.toBe(
    "started",
  );
  expect((await manager.close(started.value.session_id)).ok).toBe(true);
});

posixIt(
  "classifies an early GDB startup exit as a process failure with diagnostics",
  async () => {
    const diagnostic = String.raw`~"GDB startup diagnostic\n"`;
    const { provider } = await writeFakeGdb(
      `if (command === "-gdb-set auto-load off") answer("", ${JSON.stringify(diagnostic)}, () => process.exit(7));`,
      () => 'process.stderr.write("GDB startup stderr diagnostic\\n");',
    );
    const started = await managedGdb(provider).start();
    if (started.ok) throw new Error("GDB unexpectedly started");
    expect(started.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      operation: "start_gdb_session",
      message: expect.stringContaining("exit code 7, signal null"),
      partialObservation: {
        parameters: { command: "-gdb-set auto-load off" },
        normalized_result: {
          process_exit_code: 7,
          process_exit_observed: true,
          records: expect.arrayContaining([diagnostic]),
          completion_status: "unknown",
        },
        raw_result: null,
      },
      capturedOutput: {
        stderr: "GDB startup stderr diagnostic\n",
        exit_code: 7,
      },
    });
  },
);

posixIt(
  "verifies inferior state after an automatic-loading rejection before cleanup",
  async () => {
    const { provider } = await writeFakeGdb(`
      if (command === "-gdb-set auto-load off") {
        process.stdout.write('~"automatic loading rejected\\n"\\n');
        answer(token, '^error,msg="unsupported"');
      } else if (command.startsWith("-list-thread-groups")) answer(token, "^done,groups=[]");
    `);
    let detachChecked = false;
    const manager = managedGdb(provider, {
      stopProcess: async (session) => {
        detachChecked = true;
        await session.detachInferior?.();
        return { status: "stopped", inferior: { state: "none_observed" } };
      },
    });
    expect(await manager.start()).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        operation: "start_gdb_session",
        partialObservation: {
          predicate_type: "rea.debugger.startup-observation",
          normalized_result: {
            records: expect.arrayContaining([
              '~"automatic loading rejected',
              '"',
              '2^error,msg="unsupported"',
            ]),
            completion_status: "unknown",
          },
          raw_result: null,
        },
      },
    });
    expect(detachChecked).toBe(true);
  },
);

posixIt(
  "preserves invalid UTF-8 in startup Evidence when cleanup remains incomplete",
  async () => {
    const { provider } = await writeFakeGdb(
      `if (command === "-gdb-set auto-load off")
        process.stdout.write(
          Buffer.concat([Buffer.from("~startup invalid byte "), Buffer.from([0xff, 10])]),
          () => process.exit(7),
        );`,
    );
    let retainedSessionId = "";
    const manager = managedGdb(provider, {
      stopProcess: async (session) => {
        retainedSessionId = session.id;
        return incompleteStop("startup cleanup is retained")();
      },
    });
    expect(await manager.start()).toMatchObject({
      ok: false,
      error: {
        cleanupIncomplete: true,
        partialObservation: {
          normalized_result: {
            output_invalid_utf8: true,
            process_exit_observed: true,
          },
          raw_result: null,
          limitations: expect.arrayContaining([
            expect.stringContaining("invalid UTF-8 bytes"),
          ]),
        },
      },
    });
    expect(manager.status(retainedSessionId)?.mi_invalid_utf8).toBe(true);
  },
);

posixIt(
  "bounds persistent GDB sessions before spawning another process",
  async () => {
    const { provider, root } = await writeModeledGdb(
      (path) =>
        `fs.appendFileSync(${JSON.stringify(join(path, "spawns"))}, "spawn ");`,
    );
    const manager = managedGdb(provider, {
      environment: { REA_DEBUGGER_MAX_SESSIONS: "1" },
    });
    await expectGdbSessionStarted(manager);
    expect(await manager.start()).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        resource: "memory",
        reportedLimits: { max_sessions: 1, active_or_reserved_sessions: 1 },
      },
    });
    expect(await manager.start(AbortSignal.abort())).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(await readFile(join(root, "spawns"), "utf8")).toBe("spawn ");
  },
);

posixIt(
  "counts established GDB sessions and in-flight reservations together",
  async () => {
    const { provider } = await writeModeledGdb();
    let spawnCalls = 0;
    let enterSecondSpawn: (() => void) | undefined;
    let releaseSecondSpawn: (() => void) | undefined;
    const secondSpawnEntered = new Promise<void>((resolve) => {
      enterSecondSpawn = resolve;
    });
    const secondSpawnGate = new Promise<void>((resolve) => {
      releaseSecondSpawn = resolve;
    });
    const manager = managedGdb(provider, {
      environment: { REA_DEBUGGER_MAX_SESSIONS: "2" },
      spawnProcess: async (options) => {
        spawnCalls += 1;
        if (spawnCalls === 2) {
          enterSecondSpawn?.();
          await secondSpawnGate;
        }
        return fixtureOwner.spawnProcess(options);
      },
    });

    const first = await manager.start();
    expect(first.ok).toBe(true);
    const secondStart = manager.start();
    await secondSpawnEntered;
    let third: Awaited<ReturnType<GdbSessionManager["start"]>>;
    try {
      third = await manager.start();
    } finally {
      releaseSecondSpawn?.();
    }
    expect(third).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: {
          max_sessions: 2,
          active_or_reserved_sessions: 2,
        },
      },
    });
    expect(spawnCalls).toBe(2);
    const second = await secondStart;
    expect(second.ok).toBe(true);
  },
);

posixIt("cancels and drains GDB starts before closeAll resolves", async () => {
  directory = await mkdtemp(join(tmpdir(), "rea-gdb-start-shutdown-"));
  const provider = join(directory, "fake-gdb-blocked.mjs");
  const pidPath = join(directory, "pid");
  const signalPath = join(directory, "signal");
  const releasePath = join(directory, "release");
  await writeFile(
    provider,
    `#!${process.execPath}
${fakeGdbStartupPreamble}
import { readFile, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", async () => {
  // Publish the signal before yielding: bounded stop may end this fake
  // while an asynchronous write has created but not populated its file.
  writeFileSync(${JSON.stringify(signalPath)}, "SIGTERM");
  while (true) {
    try {
      await readFile(${JSON.stringify(releasePath)}, "utf8");
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  process.exit(0);
});
await writeFile(${JSON.stringify(pidPath)}, String(process.pid));
process.stdin.resume();
`,
  );
  await chmod(provider, 0o700);
  let enterStop!: () => void;
  const stopEntered = new Promise<void>((resolve) => {
    enterStop = resolve;
  });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  const manager = createGdbManagerForInjectedPlatform({
    environment: { REA_GDB_COMMAND: provider },
    startupTimeoutMs: 30_000,
    stopProcess: async (session, name, options) => {
      enterStop();
      await stopGate;
      return stopOwnedDebuggerProcess(session, name, options);
    },
  });
  managers.push(manager);

  const starting = manager.start();
  const pid = await waitForTestPidFile(pidPath, testWaitDeadline());

  let closeSettled = false;
  const closing = manager.closeAll().then(() => {
    closeSettled = true;
  });
  try {
    await stopEntered;
    expect(closeSettled).toBe(false);
    await writeFile(releasePath, "release");
    releaseStop();
  } finally {
    await writeFile(releasePath, "release");
    releaseStop();
  }
  const started = await starting;
  await closing;
  if (started.ok) throw new Error("GDB unexpectedly started");
  expect(started.error._tag).toBe("AnalysisCancelledError");
  expect(await readFile(signalPath, "utf8")).toBe("SIGTERM");
  await waitForPosixProcessStopped(pid);
  expect(manager.status("unknown-session")).toBeUndefined();
  await expect(manager.start()).resolves.toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError" },
  });
});

afterEach(async () => {
  await fixtureOwner.cleanup(managers, async () => {
    if (directory === undefined) return;
    try {
      await expectNoUnmodeledGdbCommands(unmodeledPath());
    } finally {
      await rm(directory, { recursive: true, force: true });
      directory = undefined;
    }
  });
});

posixIt.each([
  [
    "recent_mi_records_truncated",
    `process.stdout.write(Array.from({ length: 300 }, (_, index) => '=thread-group-added,id="i' + index + '"\\n').join(""));`,
  ],
  ["diagnostics_truncated", 'process.stderr.write("x".repeat(100000));'],
] as const)("reports bounded GDB retention as %s", async (flag, setup) => {
  const { provider } = await writeModeledGdb(() => setup);
  const manager = managedGdb(provider);
  const started = await expectGdbSessionStarted(manager);
  expect(manager.status(started.value.session_id)?.[flag]).toBe(true);
});

posixIt(
  "returns partial GDB observations with unknown completion on command timeout",
  async () => {
    const { provider, root } = await writeFakeGdb(
      `${ACCEPT_STARTUP} else process.stdout.write('~"partial output\\n"\\n');`,
      (path) =>
        `fs.writeFileSync(${JSON.stringify(join(path, "pid"))}, String(process.pid));`,
    );
    const manager = managedGdb(provider, {
      environment: { REA_DEBUGGER_COMMAND_DEADLINE_MS: "40" },
    });
    const startup = new AnalysisSettings({});
    expect(
      startup.update({
        changes: [
          {
            setting: "debugger.command_deadline_ms",
            action: "set",
            value: 5000,
          },
        ],
      }).ok,
    ).toBe(true);
    const started = await startup.run(() => expectGdbSessionStarted(manager));
    expect(
      await manager.execute(started.value.session_id, "shell sleep 5"),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        partialObservation: {
          operation: "gdb_console",
          normalized_result: {
            completion_status: "unknown",
            records: ['~"partial output', '"'],
          },
        },
        cleanupIncomplete: true,
      },
    });
    await fixtureOwner.cleanup(managers, async () => {});
    await waitForPosixProcessStopped(
      await waitForTestPidFile(join(root, "pid"), testWaitDeadline()),
    );
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

posixIt(
  "retains timed-out GDB records and cleanup uncertainty when stopping is incomplete",
  async () => {
    const { provider } = await writeFakeGdb(
      `${ACCEPT_STARTUP} else process.stdout.write('~"partial console record\\n"\\n@target partial\\n&log partial\\n');`,
      () => "setTimeout(() => process.exit(0), 250);",
    );
    const manager = managedGdb(provider, {
      environment: { REA_DEBUGGER_COMMAND_DEADLINE_MS: "40" },
      stopProcess: incompleteStop("simulated incomplete stop"),
    });
    const started = await expectGdbSessionStarted(manager);
    expect(
      await manager.execute(started.value.session_id, "shell sleep 5"),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCapabilityUnavailableError",
        cleanup: {
          reason: "simulated incomplete stop",
          resources: [started.value.session_id],
        },
        partialObservation: {
          predicate_type: "rea.debugger.console-observation",
          normalized_result: {
            records: [
              '~"partial console record',
              '"',
              "@target partial",
              "&log partial",
            ],
            completion_status: "unknown",
          },
          raw_result: null,
        },
      },
    });
  },
);

posixIt(
  "preserves active GDB exit Evidence beyond the recent MI history cap",
  async () => {
    const records = Array.from(
      { length: 300 },
      (_, index) => `=thread-created,id="${index}"`,
    );
    const { provider } = await writeFakeGdb(
      `${ACCEPT_STARTUP} else answer("", ${JSON.stringify(records.join("\n"))}, () => process.exit(0));`,
    );
    const manager = managedGdb(provider);
    const started = await expectGdbSessionStarted(manager);
    const result = await manager.execute(
      started.value.session_id,
      "info threads",
    );
    if (result.ok) throw new Error("expected GDB to exit with partial output");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(evidenceSchema.parse(result.error.partialObservation)).toMatchObject(
      {
        normalized_result: {
          process_exit_observed: true,
          output_truncated: false,
          completion_status: "unknown",
          records,
        },
        raw_result: null,
      },
    );
    expect(manager.status(started.value.session_id)).toMatchObject({
      recent_mi_records: records.slice(-256),
      recent_mi_records_truncated: true,
    });
  },
);

posixIt(
  "cancels a running GDB command and retains its closed status",
  async () => {
    const { provider } = await writeFakeGdb(
      `${ACCEPT_STARTUP} else process.stdout.write('~"partial before cancellation\\n"\\n@target before cancellation\\n');`,
    );
    const manager = managedGdb(provider);
    const started = await expectGdbSessionStarted(manager);
    const controller = unstoppableAbort();
    const pending = manager.execute(
      started.value.session_id,
      "shell sleep 600",
      controller.signal,
    );
    await expect
      .poll(() => manager.status(started.value.session_id)?.recent_mi_records)
      .toContain("@target before cancellation");
    controller.abort();
    expect(await pending).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        partialObservation: {
          predicate_type: "rea.debugger.console-observation",
          parameters: { command: "shell sleep 600" },
          normalized_result: {
            command: "shell sleep 600",
            records: [
              '~"partial before cancellation',
              '"',
              "@target before cancellation",
            ],
            completion_status: "unknown",
          },
          raw_result: null,
        },
      },
    });
    expect(manager.status(started.value.session_id)?.state).toBe("closed");
  },
);

posixIt(
  "re-reads the configured inferior TTY before detaching after a console alias change",
  async () => {
    const { provider, root } = await writeFakeGdb(
      `${ACCEPT_STARTUP}
      else if (command.includes("inferior-tty-set")) answer(token, "^done");
      else if (command.includes("inferior-tty-show")) answer(token, '^done,inferior_tty_terminal="' + tty + '"');
      else if (command.includes("list-thread-groups")) answer(token, '^done,groups=[{id="i1",type="process",pid="' + process.pid + '"}]');
      else if (command.includes("interpreter-exec")) { tty = "/tmp/changed-by-abbreviated-alias"; answer(token, "^done"); }
      else if (command.includes("target-detach")) { fs.writeFileSync(detachPath, "detached"); answer(token, "^done"); }`,
      (path) => `let tty = "/tmp/selected-tty";
const detachPath = ${JSON.stringify(join(path, "detached"))};
setTimeout(() => process.exit(0), 500);`,
    );
    let detachment: Promise<unknown> | undefined;
    const manager = managedGdb(provider, {
      stopProcess: async (session) => {
        detachment ??= session.detachInferior?.().catch((cause) => cause);
        await detachment;
        return incompleteStop("test cleanup")();
      },
    });
    const started = await expectGdbSessionStarted(manager, undefined, {
      inferiorTty: "/tmp/selected-tty",
    });
    const changed = await manager.execute(
      started.value.session_id,
      "inferior-t /tmp/changed-by-abbreviated-alias",
    );
    expect(changed.ok).toBe(true);
    expect((await manager.close(started.value.session_id)).ok).toBe(false);
    expect(await detachment).toMatchObject({ code: "inferior-tty-changed" });
    await expect(
      readFile(join(root, "detached"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

posixIt(
  "converts a GDB stdin pipe failure into a provider session error",
  async () => {
    const { provider, root } = await writeFakeGdb(
      `${ACCEPT_STARTUP}
      if (command === "-gdb-set auto-load off") { fs.closeSync(0); fs.writeFileSync(stdinClosed, "closed"); }`,
      (
        path,
      ) => `const stdinClosed = ${JSON.stringify(join(path, "stdin-closed"))};
setInterval(() => {}, 1000);`,
    );
    const stdinClosed = join(root, "stdin-closed");
    let ownedLaunch:
      | Awaited<ReturnType<typeof spawnOwnedProviderProcess>>
      | undefined;
    let ownedProcessExit: Promise<void> | undefined;
    const manager = managedGdb(provider, {
      spawnProcess: async (options) => {
        ownedLaunch = await fixtureOwner.spawnProcess(options);
        ownedProcessExit = new Promise<void>((resolve) => {
          const child = ownedLaunch!.process;
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once("exit", () => resolve());
        });
        return ownedLaunch;
      },
      stopProcess: async (session, name, options) =>
        session.exited
          ? stopOwnedDebuggerProcess(session, name, options)
          : {
              status: "incomplete",
              code: "stop-failed",
              reason: "fixture-owned process awaits test teardown",
            },
    });
    let sessionId: string | undefined;
    let originalError: { cleanupIncomplete: boolean } | undefined;
    try {
      const started = await manager.start();
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      sessionId = started.value.session_id;

      await expect
        .poll(() => readFile(stdinClosed, "utf8").catch(() => undefined))
        .toBe("closed");
      const result = await manager.execute(sessionId, "info files");

      expect(result.ok).toBe(false);
      expect(manager.status(sessionId)?.state).toBe("closed");
      const closed = await manager.close(sessionId);
      expect(closed.ok).toBe(false);
      if (!closed.ok) {
        originalError = closed.error;
        expect(closed.error.cleanupIncomplete).toBe(true);
      }
      expect(manager.status(sessionId)?.state).toBe("closed");
      await expect(manager.closeAll()).rejects.toMatchObject({
        errors: [expect.objectContaining({ code: "stop-failed" })],
      });
      expect(manager.status(sessionId)?.state).toBe("closed");
    } finally {
      if (ownedLaunch !== undefined) {
        const cleanup = await cleanupOwnedProcessGroup(ownedLaunch.ownership);
        if (!cleanup.cleaned) {
          const child = ownedLaunch.process;
          if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
        }
        await ownedProcessExit;
        const pid = ownedLaunch.ownership.leaderPid;
        await waitForPosixProcessStopped(pid);
      }
      const retried = await manager.retryCleanupFailures();
      expect(retried.ok).toBe(false);
      if (originalError !== undefined)
        expect(originalError.cleanupIncomplete).toBe(true);
      if (sessionId !== undefined)
        expect(manager.status(sessionId)?.state).toBe("closed");
    }
  },
);

posixIt(
  "keeps GDB exit-fallback Evidence scoped to the active command",
  async () => {
    const { provider } = await writeFakeGdb(
      `${ACCEPT_STARTUP}
      else if (command.includes("first command")) answer("~first-command-only\\n" + token, "^done");
      else answer("", "~second-command-partial\\n@target-partial\\n@target-tail\\n&log-partial\\n&log-tail\\n~second-command-tail", () => process.exit(7));`,
    );
    const manager = managedGdb(provider);
    const started = await expectGdbSessionStarted(manager);
    expect(
      (await manager.execute(started.value.session_id, "first command")).ok,
    ).toBe(true);
    const exited = await manager.execute(
      started.value.session_id,
      "second command",
    );

    expect(exited.ok).toBe(false);
    if (!exited.ok) {
      expect(exited.error.cleanupIncomplete).toBe(true);
      expect(exited.error.partialObservation).toMatchObject({
        normalized_result: {
          command: "second command",
          mi: "",
          process_exit_observed: true,
          records: [
            "~second-command-partial",
            "@target-partial",
            "@target-tail",
            "&log-partial",
            "&log-tail",
            "~second-command-tail",
          ],
          console: ["~second-command-partial", "~second-command-tail"].join(
            "\n",
          ),
          target: ["@target-partial", "@target-tail"].join("\n"),
          log: ["&log-partial", "&log-tail"].join("\n"),
          output_truncated: false,
          completion_status: "unknown",
        },
        subject: {
          identity: {
            kind: "session",
            session_kind: "gdb",
            id: started.value.session_id,
            target: { kind: "unknown", reason: "not-observed" },
          },
        },
        parameters: {
          command: "second command",
          session_id: started.value.session_id,
        },
        raw_result: null,
        limitations: expect.arrayContaining([
          expect.stringContaining(
            "only records retained for the active command",
          ),
          expect.stringContaining(
            "The active GDB inferior identity is not established by the debugger session identifier.",
          ),
        ]),
      });
    }
  },
);

posixIt.each(["running", "late-queued"] as const)(
  "records the GDB cleanup failure once when a %s command is cancelled",
  async (stage) => {
    const { provider } = await writeFakeGdb(
      ACCEPT_STARTUP,
      () => "setTimeout(() => process.exit(0), 250);",
    );
    const manager = managedGdb(provider, {
      stopProcess: incompleteStop("simulated debugger cleanup failure"),
    });
    const started = await expectGdbSessionStarted(manager);
    const controller = unstoppableAbort();
    const reason = { stage };
    const retained = vi.spyOn(
      OwnedDebuggerSessionRegistry.prototype,
      "retainCleanupFailure",
    );
    try {
      const execution = manager.execute(
        started.value.session_id,
        "shell sleep 600",
        controller.signal,
      );
      if (stage === "running") {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 30));
        controller.abort(reason);
      } else {
        queueMicrotask(() => controller.abort(reason));
      }

      const cancelled = await execution;
      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok) {
        expect(cancelled.error._tag).toBe("AnalysisCancelledError");
        expect(cancelled.error.cause).toBe(reason);
        expect(cancelled.error.cleanup?.reason).toContain(
          "simulated debugger cleanup failure",
        );
      }
      expect(retained).toHaveBeenCalledTimes(1);
    } finally {
      retained.mockRestore();
    }
  },
);
