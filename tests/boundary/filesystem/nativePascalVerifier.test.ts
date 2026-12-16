import { spawn } from "node:child_process";
import {
  chmod,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { expect, it } from "vitest";
import { createCanonicalTemporaryDirectory } from "../../../scripts/lib/canonical-temporary-directory.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  processHasStopped,
  waitForPosixObservation,
} from "../../support/process/observePosixProcess.js";

it("uses the canonical spelling for a verifier directory allocated through a symlink", async () => {
  const root = await createTestTempDirectory("rea-pascal-verifier-path-");
  const alias = join(root, "alias");
  await symlink(root, alias, process.platform === "win32" ? "junction" : "dir");
  const allocated = await createCanonicalTemporaryDirectory(
    "rea-pascal-calls-",
    alias,
  );
  try {
    expect(allocated.path).toBe(await realpath(allocated.allocatedPath));
    expect(allocated.path).not.toBe(
      join(alias, basename(allocated.allocatedPath)),
    );
  } finally {
    await rm(allocated.allocatedPath, { recursive: true, force: true });
  }
});

it.skipIf(process.platform !== "darwin")(
  "forwards verifier SIGTERM to the owned compiler group and removes its temporary directory",
  async () => {
    const root = await createTestTempDirectory("rea-pascal-verifier-cancel-");
    const fakeCompiler = join(root, "fake-fpc");
    const pidFile = join(root, "compiler-pids.txt");
    const readCompilerPids = async (): Promise<number[]> => {
      const pids = (await readFile(pidFile, "utf8"))
        .trim()
        .split(/\s+/u)
        .map(Number);
      if (
        pids.length !== 2 ||
        pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)
      )
        throw new Error("Expected two positive compiler process IDs");
      return pids;
    };
    await writeFile(
      fakeCompiler,
      [
        "#!/usr/bin/env node",
        'import { spawn } from "node:child_process";',
        'import { once } from "node:events";',
        'import { renameSync, writeFileSync } from "node:fs";',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });',
        'await once(child, "spawn");',
        "const receipt = process.env.REA_VERIFY_TEST_PID_FILE;",
        'const staging = receipt + ".tmp";',
        'writeFileSync(staging, process.pid + " " + child.pid + "\\n");',
        "renameSync(staging, receipt);",
        "await new Promise(() => undefined);",
        "",
      ].join("\n"),
    );
    await chmod(fakeCompiler, 0o700);
    const verifier = spawn(
      process.execPath,
      ["scripts/verify-native-pascal-calls.mjs"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          TMPDIR: root,
          REA_VERIFY_FPC_COMMAND: fakeCompiler,
          REA_VERIFY_TEST_PID_FILE: pidFile,
        },
        stdio: ["ignore", "ignore", "pipe"],
      },
    );
    let stderr = "";
    verifier.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4096);
    });
    let spawnError: Error | undefined;
    verifier.once("error", (cause) => {
      spawnError = cause;
    });
    const closed = new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
      stderr: string;
    }>((resolve) => {
      verifier.once("close", (code, signal) =>
        resolve({ code, signal, stderr }),
      );
    });
    try {
      const pids = await waitForPosixObservation(
        async () => {
          if (spawnError !== undefined) throw spawnError;
          if (verifier.exitCode !== null || verifier.signalCode !== null)
            throw new Error(
              "Pascal verifier exited before the fake compiler started",
              {
                cause: await closed,
              },
            );
          try {
            return await readCompilerPids();
          } catch (cause: unknown) {
            if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
            return undefined;
          }
        },
        { interval: 20 },
      ).catch((cause: unknown) => {
        throw new Error(
          `Pascal verifier did not reach fake compiler readiness.\n${stderr}`.trimEnd(),
          { cause },
        );
      });
      verifier.kill("SIGTERM");
      expect(await closed).toMatchObject({ code: 143, signal: null });
      for (const pid of pids) expect(await processHasStopped(pid)).toBe(true);
      expect(
        (await readdir(root)).filter((name) =>
          name.startsWith("rea-pascal-calls-"),
        ),
      ).toEqual([]);
    } finally {
      if (verifier.exitCode === null && verifier.signalCode === null) {
        verifier.kill("SIGTERM");
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            verifier.kill("SIGKILL");
            resolve(undefined);
          }, 1_000);
          verifier.once("close", () => {
            clearTimeout(timer);
            resolve(undefined);
          });
        });
      }
      try {
        const recorded = await readCompilerPids();
        for (const pid of recorded) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The owned compiler group already exited.
          }
        }
      } catch (cause: unknown) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
