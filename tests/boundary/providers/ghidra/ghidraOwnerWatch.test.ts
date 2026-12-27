import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { expect, it, onTestFinished } from "vitest";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { waitFor } from "../../../support/testWait.js";
import { discoverJdk21Toolchain } from "./ghidraBridgeHelpers.fixture.js";

const execute = promisify(execFile);
const jdk = await discoverJdk21Toolchain();

const GHIDRA_SCRIPT_STUB = `package ghidra.app.script;
public abstract class GhidraScript {
    protected abstract void run() throws Exception;
}
`;

const BUSY_ANALYSIS = `import java.io.IOException;
public final class BusyAnalysis {
    public static void main(String[] arguments) throws IOException {
        new ReaGhidraOwnerWatch().run();
        Process decompiler = new ProcessBuilder("sleep", "600").start();
        System.out.println(decompiler.pid());
        while (true) Thread.onSpinWait();
    }
}
`;

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it.skipIf(process.platform === "win32" || jdk === undefined)(
  "stops a busy Ghidra process and its children once the owner's pipe closes",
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

    const ghidra = spawn(jdk!.java, ["-cp", root, "BusyAnalysis"], {
      stdio: ["pipe", "pipe", "inherit"],
    });
    onTestFinished(() => void ghidra.kill("SIGKILL"));
    const [output] = (await once(ghidra.stdout, "data")) as [Buffer];
    const decompilerPid = Number(output.toString());
    onTestFinished(() => {
      if (isRunning(decompilerPid)) process.kill(decompilerPid, "SIGKILL");
    });
    expect(ghidra.exitCode).toBeNull();
    expect(isRunning(decompilerPid)).toBe(true);

    ghidra.stdin.destroy();

    await waitFor(() => expect(ghidra.exitCode).toBe(1));
    await waitFor(() => expect(isRunning(decompilerPid)).toBe(false));
  },
);
