import { EventEmitter } from "node:events";
import { access, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { createPackageVerifierCommands } from "../../../scripts/lib/verify-package-commands.mjs";
import { OwnedMcpStdioTransport } from "../../../src/process/OwnedMcpStdioTransport.js";
import { resolveSwiftcCompileTimeoutMs } from "../../../src/process/DarwinProcessRunTokenReader.js";
import {
  expectProcessRunning,
  processHasStopped,
} from "../../support/process/observePosixProcess.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { runningTestDeadline } from "../../support/runningTestDeadline.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("retains the workspace until an owned protocol cleanup can be retried", async () => {
  const path = await createTestTempDirectory("rea-verifier-transport-");
  const process = Object.assign(new EventEmitter(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  let refuse = true;
  const transport = new OwnedMcpStdioTransport(
    { command: "fixture", arguments: [] },
    {
      provider: "fixture",
      label: "Fixture",
      maxFrameBytes: 1024,
      maxOperationBytes: 4096,
    },
    async ({ runId }) => ({
      process,
      ownership: { runId, leaderPid: 1, processGroupId: 1 },
      cleanup: async () => {
        if (refuse)
          return { cleaned: false, reason: "injected cleanup failure" };
        process.emit("close", 0, null);
        process.stdout.end();
        process.stderr.end();
        process.stdin.end();
        return { cleaned: true, signaled: false };
      },
    }),
  );
  const commands = await createPackageVerifierCommands({
    workspace: {
      path,
      close: () => rm(path, { recursive: true, force: true }),
    },
  });
  commands.adopt(transport, "protocol child");
  await transport.start();
  process.emit("exit", 0, null);
  await expect(commands.close()).rejects.toMatchObject({
    path,
    cleanupOwner: commands,
  });
  await expect(access(path)).resolves.toBeUndefined();
  refuse = false;
  await commands.close();
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
});

it(
  "joins an owned protocol process and its descendant before closing",
  async () => {
    const { createOwnedMcpStdioTransport } =
      await import("../../../scripts/lib/owned-mcp-stdio.mjs");
    const path = await createTestTempDirectory("rea-verifier-real-transport-");
    const fixture = join(path, "child.cjs");
    const markers = [join(path, "parent.pid"), join(path, "descendant.pid")];
    await writeFile(
      fixture,
      `const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [, , marker, descendant] = process.argv;
process.on("SIGTERM", () => {});
if (descendant) spawn(process.execPath, [__filename, descendant], { stdio: "ignore" });
writeFileSync(marker, String(process.pid));
setInterval(() => {}, 1000);`,
    );
    const transport = await createOwnedMcpStdioTransport({
      command: process.execPath,
      arguments: [fixture, ...markers],
      hostEnvironment: process.env,
      cwd: process.cwd(),
      expectedCommand: null,
      sweepTokenOwnedProcesses: true,
    });
    try {
      await transport.start();
      const deadline = runningTestDeadline();
      if (deadline === undefined) throw new Error("Expected a test deadline");
      const pids = await Promise.all(
        markers.map((marker) => waitForTestPidFile(marker, deadline)),
      );
      expect(pids[0]).not.toBe(pids[1]);
      for (const pid of pids) await expectProcessRunning(pid);
      await transport.close();
      for (const pid of pids) expect(await processHasStopped(pid)).toBe(true);
    } finally {
      await transport.close();
    }
  },
  Math.min(
    2_147_483_647,
    30_000 +
      (process.platform === "darwin" ? resolveSwiftcCompileTimeoutMs() : 0),
  ),
);
