import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createInjectedProcess,
  createRizinCoverageHarness,
  rizinCommandLoop,
} from "./RizinDebugSessionCoverage.fixtures.js";
import { passthroughExecutableResolver } from "./debugTestSupport.js";

const { cleanup, createManager, makeProvider, start, startInjected } =
  createRizinCoverageHarness();
afterEach(cleanup);

it.skipIf(process.platform === "win32")(
  "returns bounded output and stops the session when the command deadline expires",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "slow") { globalThis.stalled = true; }
else if (line.startsWith("echo ") && globalThis.stalled !== true) process.stdout.write(line.slice(5) + "\\0");
else if (line === "dr") process.stdout.write("ok\\0");`),
    );
    const { manager, sessionId } = await start(
      provider,
      {},
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "50" },
    );
    const executed = await manager.execute(sessionId, "slow");
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error).toMatchObject({
        _tag: "AnalysisTimeoutError",
        operation: "rizin_debug_command",
      });
      expect(executed.error.partialObservation).toBeDefined();
    }
    expect(manager.status(sessionId)).toMatchObject({
      state: "closed",
      closed_reason_code: "command-deadline",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "refuses a command when unsolicited frames arrived before it",
  async () => {
    const injected = createInjectedProcess({
      startup: (control) => {
        control.output(Buffer.from([0]));
        setImmediate(() => control.output(Buffer.from("noise\0")));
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
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const executed = await manager.execute(started.value.session_id, "dr");
    expect(executed.ok).toBe(false);
    expect(manager.status(started.value.session_id)).toMatchObject({
      state: "closed",
      closed_reason_code: "output-correlation-failure",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "stops the session when one command exceeds the byte budget",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "noisy") process.stdout.write("x".repeat(64) + "\\0");
else if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");`),
    );
    const { manager, sessionId } = await start(
      provider,
      {},
      { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: "8" },
    );
    const executed = await manager.execute(sessionId, "noisy");
    expect(executed.ok).toBe(true);
    if (executed.ok) {
      expect(executed.value.result).toMatchObject({
        output_truncated: true,
        completion_status: "unknown",
      });
      expect(executed.value.evidence.limitations.join("\n")).toContain(
        "8 byte output limit",
      );
    }
    expect(manager.status(sessionId)).toMatchObject({ state: "closed" });
  },
);

it.skipIf(process.platform === "win32")(
  "rejects a frame larger than the 16 MiB protocol limit",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "huge") process.stdout.write("x".repeat(16 * 1024 * 1024 + 1) + "\\0");
else if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");`),
    );
    const { manager, sessionId } = await start(
      provider,
      {},
      { REA_DEBUGGER_MAX_COMMAND_OUTPUT_BYTES: String(32 * 1024 * 1024) },
    );
    const executed = await manager.execute(sessionId, "huge");
    expect(executed.ok).toBe(true);
    if (executed.ok) {
      expect(executed.value.result).toMatchObject({
        output_truncated: true,
        completion_status: "unknown",
      });
      expect(executed.value.evidence.limitations.join("\n")).toContain(
        "16777216 byte frame limit",
      );
    }
    expect(manager.status(sessionId)).toMatchObject({
      state: "closed",
      closed_reason_code: "output-correlation-failure",
    });
  },
);

it.skipIf(process.platform === "win32")(
  "marks invalid UTF-8 without discarding the command result",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "bytes") { process.stdout.write(Buffer.from([0xff, 0xfe])); process.stdout.write("\\0"); }
else if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");`),
    );
    const { manager, sessionId } = await start(provider);
    const executed = await manager.execute(sessionId, "bytes");
    if (!executed.ok) throw executed.error;
    expect(executed.value.result.output_invalid_utf8).toBe(true);
    expect(manager.status(sessionId)).toMatchObject({
      output_invalid_utf8: true,
    });
  },
);

it.skipIf(process.platform === "win32")(
  "refuses more queued commands than the pending-command cap",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(
        `if (line === "hold") {} else process.stdout.write("ok\\0");`,
      ),
    );
    const { manager, sessionId } = await start(
      provider,
      {},
      {
        REA_DEBUGGER_MAX_PENDING_COMMANDS: "1",
        REA_DEBUGGER_COMMAND_DEADLINE_MS: "100",
      },
    );
    const first = manager.execute(sessionId, "hold");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    const second = await manager.execute(sessionId, "dr");
    expect(second.ok).toBe(false);
    if (!second.ok)
      expect(second.error.message).toContain("command queue capacity");
    await first;
  },
);

it.skipIf(process.platform === "win32")(
  "reports cancellation and stops the session when the active command is aborted",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(
        `if (line === "hold") {} else process.stdout.write("ok\\0");`,
      ),
    );
    const { manager, sessionId } = await start(
      provider,
      {},
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "5000" },
    );
    const controller = new AbortController();
    const executed = manager.execute(sessionId, "hold", controller.signal);
    setTimeout(() => controller.abort(), 20);
    const result = await executed;
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "rizin_debug_command",
      });
    expect(manager.status(sessionId)).toMatchObject({ state: "closed" });
  },
);

it.skipIf(process.platform === "win32")(
  "does not send a cancelled queued command or stop its healthy predecessor",
  async () => {
    const directory = await createTestTempDirectory("rea-rizin-queued-");
    const release = join(directory, "release");
    const unexpected = join(directory, "unexpected");
    const provider =
      await makeProvider(`import { existsSync, writeFileSync } from "node:fs";
${rizinCommandLoop(`if (line === "first") process.stdout.write("first-started\\0");
else if (line === "second") writeFileSync(${JSON.stringify(unexpected)}, "sent");
else if (line.startsWith("echo ")) {
  const marker = line.slice(5);
  const wait = setInterval(() => {
    if (existsSync(${JSON.stringify(release)})) {
      clearInterval(wait);
      process.stdout.write(marker + "\\0");
    }
  }, 5);
}`)}`);
    const { manager, sessionId } = await start(
      provider,
      {},
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "5000" },
    );
    const first = manager.execute(sessionId, "first");
    await expect
      .poll(() => manager.status(sessionId)?.recent_output.join("\n"))
      .toContain("first-started");
    const controller = new AbortController();
    const reason = { stage: "queued command" };
    const queued = manager.execute(sessionId, "second", controller.signal);
    controller.abort(reason);
    const cancelled = await queued;
    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok) {
      expect(cancelled.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "rizin_debug_command",
      });
      expect(cancelled.error.cause).toBe(reason);
    }
    await writeFile(release, "release");
    expect((await first).ok).toBe(true);
    await expect(access(unexpected)).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.status(sessionId)).toMatchObject({ state: "ready" });
  },
);

it.skipIf(process.platform === "win32")(
  "preserves captured output when cancellation arrives after the completion frame",
  async () => {
    const controller = new AbortController();
    const reason = { stage: "completion frame captured" };
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        const marker = /echo (\S+)\n/u.exec(text)?.[1];
        if (marker === undefined) return;
        control.output(`registers${marker}\0`);
        controller.abort(reason);
      },
    });
    const { manager, started } = await startInjected(injected.spawnProcess);
    if (!started.ok) throw started.error;
    const sessionId = started.value.session_id;
    const executed = await manager.execute(sessionId, "dr", controller.signal);
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        operation: "rizin_debug_command",
      });
      expect(executed.error.cause).toBe(reason);
      expect(executed.error.capturedOutput).toEqual({
        stdout: "registers",
        stderr: "",
        truncated: false,
      });
      expect(executed.error.partialObservation).toMatchObject({
        parameters: { session_id: sessionId, command: "dr" },
        normalized_result: {
          output: "registers",
          completion_status: "unknown",
        },
        raw_result: null,
      });
    }
    expect(manager.status(sessionId)).toMatchObject({ state: "closed" });
  },
);

it.skipIf(process.platform === "win32")(
  "keeps bounded recent output for status",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "print") process.stdout.write("first\\0second\\0");
else if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\0");`),
    );
    const { manager, sessionId } = await start(provider);
    const executed = await manager.execute(sessionId, "print");
    if (!executed.ok) throw executed.error;
    expect(manager.status(sessionId)?.recent_output.join("\n")).toContain(
      "first",
    );
  },
);
