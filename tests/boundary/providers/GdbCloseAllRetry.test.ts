import {
  createGdbFixtureOwner,
  expectGdbSessionStarted,
  expectNoUnmodeledGdbCommands,
  fakeGdbModeledReplies,
  fakeGdbStartupPreamble,
} from "./gdbTestHelpers.js";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { GdbSessionManager } from "../../../src/gdb/GdbSessionManager.js";
import { stopOwnedDebuggerProcess } from "../../../src/process/ownedDebuggerSession.js";

let directory: string | undefined;
const managers: GdbSessionManager[] = [];
const fixtureOwner = createGdbFixtureOwner();

afterEach(async () => {
  await fixtureOwner.cleanup(managers, async () => {
    if (directory !== undefined)
      await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });
});

it.skipIf(process.platform === "win32")(
  "retries GDB cleanup on a later closeAll after the first one fails",
  async () => {
    directory = await mkdtemp(join(tmpdir(), "rea-gdb-close-all-retry-"));
    const provider = join(directory, "fake-gdb.mjs");
    const unmodeled = join(directory, "unmodeled");
    await writeFile(
      provider,
      `#!${process.execPath}
${fakeGdbStartupPreamble}
${fakeGdbModeledReplies(unmodeled)}
process.stdout.write("(gdb)\\n");
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  for (const line of chunk.split("\\n")) {
    const match = /^(\\d+)(.*)$/.exec(line);
    if (match) answerModeled(match[1], match[2]);
  }
});
`,
    );
    await chmod(provider, 0o700);
    let stopCalls = 0;
    const manager = new GdbSessionManager({
      spawnProcess: fixtureOwner.spawnProcess,
      platform: "linux",
      environment: { REA_GDB_COMMAND: provider },
      stopProcess: async (session, name, options) => {
        stopCalls += 1;
        return stopCalls === 1
          ? {
              status: "incomplete",
              code: "stop-failed",
              reason: "simulated cleanup failure",
            }
          : stopOwnedDebuggerProcess(session, name, options);
      },
    });
    managers.push(manager);
    const {
      value: { session_id: sessionId },
    } = await expectGdbSessionStarted(manager);

    await expect(manager.closeAll()).rejects.toMatchObject({
      errors: [expect.objectContaining({ code: "stop-failed" })],
    });
    expect(stopCalls).toBe(1);
    expect(manager.status(sessionId)?.state).toBe("closed");

    // The failed close must not be cached: a later closeAll retries cleanup.
    await expect(manager.closeAll()).resolves.toBeUndefined();
    expect(stopCalls).toBe(2);
    expect(manager.status(sessionId)).toBeUndefined();
    await expectNoUnmodeledGdbCommands(unmodeled);
  },
);
