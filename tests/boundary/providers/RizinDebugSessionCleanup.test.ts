import { afterEach, expect, it } from "vitest";

import {
  createInjectedProcess,
  createRizinCoverageHarness,
} from "./RizinDebugSessionCoverage.fixtures.js";
import { passthroughExecutableResolver } from "./debugTestSupport.js";

const { cleanup, createManager, makeProvider, startInjected } =
  createRizinCoverageHarness();
afterEach(cleanup);

it.skipIf(process.platform === "win32")(
  "retains a session whose owned cleanup is unverified and releases it on retry",
  async () => {
    let cleanups = 0;
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (text === "q!\n") setImmediate(() => control.exit());
        else if (text.startsWith("echo "))
          control.output(`${text.slice(5).trim()}\n\0`);
      },
      cleanup: async () => {
        cleanups += 1;
        return cleanups === 1
          ? { cleaned: false, reason: "injected cleanup uncertainty" }
          : { cleaned: true, signaled: false };
      },
    });
    const manager = createManager(
      { REA_RIZIN_COMMAND: "injected-rizin" },
      {
        spawnProcess: injected.spawnProcess,
        resolveExecutableBounded: passthroughExecutableResolver,
      },
    );
    const started = await manager.start({ path: "/tmp/injected" });
    if (!started.ok) throw started.error;
    const closed = await manager.close(started.value.session_id);
    expect(closed.ok).toBe(false);
    if (!closed.ok) {
      expect(closed.error.cleanupIncomplete).toBe(true);
      expect(closed.error.cleanupResources).toContain(started.value.session_id);
    }
    expect(manager.status(started.value.session_id)).toMatchObject({
      state: "closed",
    });

    const retried = await manager.retryCleanupFailures();
    expect(retried.ok).toBe(true);
    expect(cleanups).toBe(2);
    expect(manager.status(started.value.session_id)).toBeUndefined();
    if (!closed.ok) expect(closed.error.cleanupIncomplete).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps an unverified cleanup tracked through closeAll",
  async () => {
    let cleanups = 0;
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (text === "q!\n") setImmediate(() => control.exit());
        else if (text.startsWith("echo "))
          control.output(`${text.slice(5).trim()}\n\0`);
      },
      cleanup: async () => {
        cleanups += 1;
        return cleanups === 1
          ? { cleaned: false, reason: "injected cleanup uncertainty" }
          : { cleaned: true, signaled: false };
      },
    });
    const manager = createManager(
      { REA_RIZIN_COMMAND: "injected-rizin" },
      {
        spawnProcess: injected.spawnProcess,
        resolveExecutableBounded: passthroughExecutableResolver,
      },
    );
    const started = await manager.start({ path: "/tmp/injected" });
    if (!started.ok) throw started.error;

    let aggregate: unknown;
    try {
      await manager.closeAll();
    } catch (cause) {
      aggregate = cause;
    }
    expect(aggregate).toBeDefined();

    expect((await manager.retryCleanupFailures()).ok).toBe(true);
    expect(cleanups).toBe(2);
  },
);

it.skipIf(process.platform === "win32")(
  "keeps cleanup ownership when a cancelled command cannot confirm process stop",
  async () => {
    let cleanups = 0;
    const controller = new AbortController();
    const reason = { stage: "running command cancelled" };
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (!text.startsWith("slow\n")) return;
        control.output("slow-started\0");
        controller.abort(reason);
      },
      cleanup: async () => {
        cleanups += 1;
        return cleanups === 1
          ? { cleaned: false, reason: "injected stop uncertainty" }
          : { cleaned: true, signaled: false };
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess);
    if (!started.ok) throw started.error;
    const sessionId = started.value.session_id;
    const executed = await manager.execute(
      sessionId,
      "slow",
      controller.signal,
    );
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error.cleanupIncomplete).toBe(true);
      expect(executed.error.cleanupResources).toContain(sessionId);
      expect(executed.error.cleanup?.reason).toContain(
        "injected stop uncertainty",
      );
      expect(executed.error.capturedOutput).toMatchObject({
        stdout: "slow-started",
        stderr: "",
      });
      expect(executed.error.partialObservation).toMatchObject({
        normalized_result: {
          output: "slow-started",
          completion_status: "unknown",
        },
      });
      expect(executed.error.cause).toBeInstanceOf(AggregateError);
      const primary = (executed.error.cause as AggregateError).errors[0];
      expect(primary).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "rizin_debug_command",
      });
      expect(primary.cause).toBe(reason);
    }
    expect(manager.status(sessionId)).toMatchObject({ state: "closed" });
    expect((await manager.retryCleanupFailures()).ok).toBe(true);
    expect(cleanups).toBe(2);
  },
);

it("reports close_rizin_debug_session during server shutdown as an owner-closed cancellation", async () => {
  const manager = createManager(
    { REA_RIZIN_COMMAND: "/bin/true" },
    {
      spawnProcess: () => {
        throw new Error("Closing must not spawn Rizin");
      },
    },
  );
  await manager.closeAll();
  const closed = await manager.close("rizin-session-1");
  if (closed.ok) throw new Error("Close was admitted during shutdown");
  expect(closed.error).toMatchObject({
    _tag: "AnalysisCancelledError",
    operation: "close_rizin_debug_session",
  });
});

it.skipIf(process.platform === "win32")(
  "refuses to start more sessions than the session cap",
  async () => {
    const provider = await makeProvider(
      `process.stdout.write("\\0");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  input += chunk;
  for (let end = input.indexOf("\\n"); end >= 0; end = input.indexOf("\\n")) {
    const line = input.slice(0, end);
    input = input.slice(end + 1);
    if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");
  }
});`,
    );
    const manager = createManager(
      { REA_RIZIN_COMMAND: provider, REA_DEBUGGER_MAX_SESSIONS: "1" },
      {},
    );
    const first = await manager.start({ path: "/tmp/a" });
    if (!first.ok) throw first.error;
    const second = await manager.start({ path: "/tmp/b" });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.error.message).toContain("session capacity");
    await manager.close(first.value.session_id);
  },
);

it.skipIf(process.platform === "win32")(
  "counts a registered session once while it awaits its initial frame",
  async () => {
    const pending = createInjectedProcess({ startup: () => undefined });
    const second = createInjectedProcess();
    let spawns = 0;
    const manager = createManager(
      { REA_RIZIN_COMMAND: "injected-rizin", REA_DEBUGGER_MAX_SESSIONS: "2" },
      {
        resolveExecutableBounded: passthroughExecutableResolver,
        spawnProcess: async (options) =>
          spawns++ === 0
            ? pending.spawnProcess(options)
            : second.spawnProcess(options),
      },
    );
    const firstStart = manager.start({ path: "/tmp/first" });
    await new Promise((resolve) => setTimeout(resolve, 50));

    const secondStart = await manager.start({ path: "/tmp/second" });
    expect(secondStart.ok).toBe(true);

    pending.control.output(Buffer.from([0]));
    expect((await firstStart).ok).toBe(true);
    await manager.closeAll();
  },
);
