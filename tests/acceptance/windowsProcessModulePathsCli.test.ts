import { once } from "node:events";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../src/domain/evidence.js";
import { windowsProcessSamplingResultSchema } from "../../src/domain/native/windowsProcessSampling.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest
  .skipIf(process.platform !== "win32" || process.arch !== "x64")
  .for(["SysWOW64", "System32"] as const)(
  "reports mapped module paths for a %s process",
  async (directory, { cli, processes }) => {
    const windows = process.env.SystemRoot;
    if (windows === undefined)
      throw new Error("SystemRoot is required on Windows");
    const root = await createTestTempDirectory("rea-module-paths-");
    const executable = join(root, "ping.exe");
    await copyFile(join(windows, directory, "PING.EXE"), executable);
    const child = processes.spawn(executable, ["-n", "60", "127.0.0.1"], {
      windowsHide: true,
    });
    try {
      await once(child, "spawn");
      const result = await cli.run({
        freshProcess: true,
        arguments: [
          "sample-windows-process",
          executable,
          "--pid",
          String(child.pid),
          "--duration-ms",
          "0",
          "--json",
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const report = windowsProcessSamplingResultSchema.parse(
        parseEvidence(result.json).normalized_result,
      );
      const paths = report.modules.items.map((item) =>
        item.path?.toLowerCase(),
      );
      expect(paths).toContain(
        join(windows, directory, "kernel32.dll").toLowerCase(),
      );
      const ntdll = report.modules.items.filter((item) =>
        item.path?.toLowerCase().endsWith("\\ntdll.dll"),
      );
      expect(ntdll.map((item) => item.path?.toLowerCase()).sort()).toEqual(
        (directory === "SysWOW64" ? ["SysWOW64", "System32"] : ["System32"])
          .map((folder) => join(windows, folder, "ntdll.dll").toLowerCase())
          .sort(),
      );
      expect(new Set(ntdll.map((item) => item.base_address)).size).toBe(
        ntdll.length,
      );
    } finally {
      await processes.shutdown();
    }
  },
);
