import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it, onTestFinished } from "vitest";

import { spawnOwnedProviderProcess } from "../../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import {
  expectProcessRunning,
  waitForPosixProcessStopped,
} from "../../../support/process/observePosixProcess.js";
import { waitForTestPidFile } from "../../../support/process/pidFile.js";
import { stopTestChild } from "../../../support/process/stopTestChild.js";
import { testWaitDeadline, waitFor } from "../../../support/testWait.js";
import { discoverJdk21Toolchain } from "./ghidraBridgeHelpers.fixture.js";

const execute = promisify(execFile);
const jdk = await discoverJdk21Toolchain();

const GHIDRA_SCRIPT_STUB = `package ghidra.app.script;
public abstract class GhidraScript {
    protected abstract void run() throws Exception;
}
`;

const BUSY_ANALYSIS = `import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
public final class BusyAnalysis {
    public static void main(String[] arguments) throws Exception {
        new ReaGhidraOwnerWatch().run();
        Process decompiler = new ProcessBuilder("cat")
                .redirectInput(Path.of(arguments[1]).toFile())
                .start();
        Files.writeString(Path.of(arguments[0]), Long.toString(decompiler.pid()));
        new CountDownLatch(1).await(10, TimeUnit.MINUTES);
    }
}
`;

it.skipIf(process.platform === "win32" || jdk === undefined)(
  "stops Ghidra and its children during an unfinished analysis once the owner's pipe closes",
  async () => {
    const root = await createTestTempDirectory("rea-ghidra-owner-watch-");
    const stub = join(root, "ghidra/app/script/GhidraScript.java");
    const analysis = join(root, "BusyAnalysis.java");
    await mkdir(join(root, "ghidra/app/script"), { recursive: true });
    await writeFile(stub, GHIDRA_SCRIPT_STUB);
    await writeFile(analysis, BUSY_ANALYSIS);
    await execute(jdk!.javac, [
      "-d",
      root,
      stub,
      resolve("bridge/ghidra/ReaGhidraOwnerWatch.java"),
      analysis,
    ]);

    const childFile = join(root, "child.pid");
    const gate = join(root, "child.fifo");
    await execute("mkfifo", [gate]);
    const release = await open(gate, "r+");
    onTestFinished(() => release.close());
    const launched = await spawnOwnedProviderProcess({
      command: jdk!.java,
      arguments: ["-cp", root, "BusyAnalysis", childFile, gate],
      runId: randomUUID(),
      stdin: "pipe",
    });
    const ghidra = launched.process;
    onTestFinished(() => stopTestChild(ghidra));
    if (!ghidra.stdin) throw new Error("Missing Ghidra owner pipe");
    const decompilerPid = await waitForTestPidFile(
      childFile,
      testWaitDeadline(),
    );
    await expectProcessRunning(decompilerPid);
    expect(ghidra.exitCode).toBeNull();
    expect(ghidra.signalCode).toBeNull();

    ghidra.stdin.destroy();

    await waitFor(() => expect(ghidra.exitCode).toBe(1));
    await waitForPosixProcessStopped(decompilerPid);
  },
);
