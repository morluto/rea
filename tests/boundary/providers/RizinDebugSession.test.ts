import { readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, expect, it } from "vitest";

import {
  createInjectedProcess,
  createRizinCoverageHarness,
  rizinCommandLoop,
} from "./RizinDebugSessionCoverage.fixtures.js";
import { passthroughExecutableResolver } from "./debugTestSupport.js";

const { cleanup, createManager, makeProvider, start } =
  createRizinCoverageHarness();
afterEach(cleanup);

const receiveLines = String.raw`
function receiveLines(onCommand) {
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    input += chunk;
    for (let end = input.indexOf("\n"); end >= 0; end = input.indexOf("\n")) {
      const line = input.slice(0, end);
      input = input.slice(end + 1);
      onCommand(line);
    }
  });
}
`;

it.skipIf(process.platform === "win32")(
  "uses an absolute target path and waits for Rizin's completion marker",
  async () => {
    const provider = await makeProvider(`
import { writeFileSync } from "node:fs";
${receiveLines}
writeFileSync(new URL("./args.json", import.meta.url), JSON.stringify(process.argv.slice(2)));
process.stdout.write("\\0");
receiveLines((line) => {
  if (line === "dr") process.stdout.write("backend-event\\0rax=0x1234\\0");
  else if (line.startsWith("echo ")) process.stdout.write(line.slice(5) + "\\n\\0");
});
`);
    const manager = createManager({ REA_RIZIN_COMMAND: provider });
    const started = await manager.start({
      path: "-target.bin",
      backend: "test-backend",
    });
    if (!started.ok) throw started.error;
    const args = await readFile(join(dirname(provider), "args.json"), "utf8");
    expect(JSON.parse(args)).toEqual([
      "-N",
      "-q",
      "-e",
      "scr.color=0",
      "-e",
      "scr.utf8=0",
      "-e",
      "dbg.exitkills=true",
      "-D",
      "test-backend",
      "-d",
      "-0",
      resolve("-target.bin"),
    ]);

    const executed = await manager.execute(started.value.session_id, "dr");
    if (!executed.ok) throw executed.error;
    expect(executed.value.result).toMatchObject({
      command: "dr",
      output: "backend-event\nrax=0x1234",
      output_scope: "command_and_interleaved_session_output",
      output_truncated: false,
      completion_status: "complete",
      backend: "test-backend",
    });
    expect(manager.status(started.value.session_id)).toMatchObject({
      state: "ready",
    });
    expect(await manager.close(started.value.session_id)).toEqual({
      ok: true,
      value: { closed: true },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "starts a debug session on every verified platform",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`process.stdout.write("ready\\0");`),
    );
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const manager = createManager(
        { REA_RIZIN_COMMAND: provider },
        { platform, resolveExecutableBounded: passthroughExecutableResolver },
      );
      const started = await manager.start({ path: "/tmp/coverage-target" });
      if (!started.ok) throw started.error;
      expect(started.value).toMatchObject({ backend: null });
      expect(manager.status(started.value.session_id)).toMatchObject({
        state: "ready",
      });
      expect(await manager.close(started.value.session_id)).toEqual({
        ok: true,
        value: { closed: true },
      });
    }
  },
);

it("refuses debug sessions on unverified platforms", async () => {
  const manager = createManager(
    { REA_RIZIN_COMMAND: "/bin/true" },
    { platform: "freebsd" },
  );
  const started = await manager.start({ path: "/tmp/coverage-target" });
  expect(started.ok).toBe(false);
  if (started.ok) return;
  expect(started.error.message).toContain(
    "verified on Linux, macOS and Windows",
  );
  expect(started.error).toMatchObject({
    _tag: "AnalysisCapabilityUnavailableError",
    operation: "start_rizin_debug_session",
  });
});

it.skipIf(process.platform === "win32")(
  "terminates the inferior on close with dbg.exitkills and q!",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`process.stdout.write("ok\\0");`),
    );
    const { manager, sessionId } = await start(provider);
    expect(await manager.close(sessionId)).toEqual({
      ok: true,
      value: { closed: true },
    });
    expect(manager.status(sessionId)).toBeUndefined();
    expect((await manager.execute(sessionId, "dr")).ok).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "writes q! and waits for the owned process to exit before reporting closed",
  async () => {
    const injected = createInjectedProcess({
      onWrite: (text, control) => {
        if (text === "q!\n") setImmediate(() => control.exit());
        else if (text.startsWith("echo "))
          control.output(`${text.slice(5).trim()}\n\0`);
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
    expect(await manager.close(started.value.session_id)).toEqual({
      ok: true,
      value: { closed: true },
    });
    expect(injected.control.written()).toContain("q!\n");
  },
);

it.skipIf(process.platform === "win32")(
  "resolves a bare rizin command from PATH before spawning",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`process.stdout.write("ready\\0");`),
    );
    const manager = createManager(
      {
        REA_RIZIN_COMMAND: basename(provider),
        PATH: `${dirname(provider)}:${process.env.PATH ?? ""}`,
      },
      { platform: process.platform },
    );
    const started = await manager.start({ path: "/tmp/path-resolved" });
    if (!started.ok) throw started.error;
    expect(await manager.close(started.value.session_id)).toEqual({
      ok: true,
      value: { closed: true },
    });
  },
);

it.skipIf(process.platform === "win32")(
  "reports a bare rizin command that is absent from PATH",
  async () => {
    const manager = createManager({
      REA_RIZIN_COMMAND: "rea-rizin-missing-command",
    });
    const started = await manager.start({ path: "/tmp/missing-on-path" });
    expect(started.ok).toBe(false);
    if (started.ok) return;
    expect(started.error).toMatchObject({
      _tag: "AnalysisInputError",
      operation: "start_rizin_debug_session",
    });
    expect(started.error.userMessage).toContain(
      "Could not find the selected rizin command",
    );
  },
);

it.skipIf(process.platform === "win32")(
  "reports a missing or failed Rizin executable as unavailable",
  async () => {
    const failing = await makeProvider("process.exit(9);");
    const crashed = createManager({ REA_RIZIN_COMMAND: failing });
    const result = await crashed.start({ path: "/tmp/earlier-exit" });
    expect(result.ok).toBe(false);
    if (!result.ok)
      expect(result.error).toMatchObject({
        _tag: "AnalysisCapabilityUnavailableError",
        operation: "start_rizin_debug_session",
      });

    const missing = createManager({
      REA_RIZIN_COMMAND: "/nonexistent/rizin",
    });
    expect((await missing.start({ path: "/tmp/missing" })).ok).toBe(false);
  },
);

it.skipIf(process.platform === "win32")(
  "reports the initial frame that Rizin emits before it accepts commands",
  async () => {
    const provider = await makeProvider(
      'process.stderr.write("early startup diagnostic\\n", () => process.exit(0));',
    );
    const manager = createManager({ REA_RIZIN_COMMAND: provider });
    const result = await manager.start({ path: "/tmp/early-exit" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      providerId: "rizin",
      operation: "start_rizin_debug_session",
      capturedOutput: { stderr: "early startup diagnostic\n" },
    });
    expect((result.error.cause as Error).message).toContain("Rizin exited");
  },
);

it.skipIf(process.platform === "win32")(
  "rejects unknown sessions and reports a stopped session with its reason",
  async () => {
    const provider = await makeProvider(
      rizinCommandLoop(`if (line === "quit") process.exit(1);`),
    );
    const { manager, sessionId } = await start(provider);
    expect((await manager.execute("missing-session", "dr")).ok).toBe(false);
    expect(await manager.close("missing-session")).toMatchObject({
      ok: false,
    });
    const executed = await manager.execute(sessionId, "quit");
    expect(executed.ok).toBe(true);
    if (executed.ok)
      expect(executed.value.result.completion_status).toBe("unknown");
    expect(manager.status(sessionId)).toMatchObject({
      state: "closed",
      closed_reason_code: "process-exited",
    });
  },
);
