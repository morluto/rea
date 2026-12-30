import { once } from "node:events";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { parseEvidence } from "../../src/domain/evidence.js";
import { windowsProcessSamplingResultSchema } from "../../src/domain/native/windowsProcessSampling.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../support/cli/cliFixture.js";

const sampleAfterBudgetRefusal = async (
  cli: TestCli,
  executable: string,
  pid: string,
) => {
  const args = [
    "sample-windows-process",
    executable,
    "--pid",
    pid,
    "--duration-ms",
    "0",
    "--json",
  ];
  const refused = await cli.run({
    freshProcess: true,
    arguments: [
      ...args,
      "--producer-limits",
      JSON.stringify({ output_bytes: 1 }),
    ],
  });
  expect(refused.exitCode, refused.stderr).toBe(1);
  expect(refused.json).toMatchObject({
    code: "resource_constraint",
    details: {
      refusal: {
        kind: "adjustable_budget",
        operation: "sample_windows_process",
        control: "producer_limits.output_bytes",
        effective_value: 1,
      },
      reported_limits: {
        boundary: "sample_windows_process_output_bytes",
        maximum: 1,
        lower_bound: expect.any(Number),
      },
    },
  });
  const retried = await cli.run({ freshProcess: true, arguments: args });
  expect(retried.exitCode, retried.stderr).toBe(0);
  const evidence = parseEvidence(retried.json);
  expect(evidence.parameters).not.toHaveProperty("producer_limits");
  return windowsProcessSamplingResultSchema.parse(evidence.normalized_result);
};

const driveAliasScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ModulePathAlias {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint QueryDosDevice(string name, StringBuilder target, int size);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool DefineDosDevice(uint flags, string name, string target);
}
'@
$buffer = New-Object System.Text.StringBuilder 32768
if ($env:REA_TEST_ALIAS_ACTION -eq 'remove') {
  if ([ModulePathAlias]::QueryDosDevice($env:REA_TEST_ALIAS_DRIVE, $buffer, $buffer.Capacity) -eq 0 -or $buffer.ToString() -ne $env:REA_TEST_ALIAS_TARGET) {
    throw 'The test drive alias changed before cleanup'
  }
  if (-not [ModulePathAlias]::DefineDosDevice(15, $env:REA_TEST_ALIAS_DRIVE, $env:REA_TEST_ALIAS_TARGET)) {
    throw 'Could not remove the exact test drive alias'
  }
  [void]$buffer.Clear()
  if ([ModulePathAlias]::QueryDosDevice($env:REA_TEST_ALIAS_DRIVE, $buffer, $buffer.Capacity) -ne 0 -or [Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne 2) {
    throw 'The test drive alias remains after cleanup'
  }
  exit 0
}
$source = $env:SystemRoot.Substring(0, 2).ToUpperInvariant()
if ([ModulePathAlias]::QueryDosDevice($source, $buffer, $buffer.Capacity) -eq 0) {
  throw 'Could not query the Windows volume'
}
$target = $buffer.ToString()
for ($letter = 65; $letter -lt [int][char]$source[0]; $letter++) {
  $drive = ([char]$letter).ToString() + ':'
  [void]$buffer.Clear()
  if ([ModulePathAlias]::QueryDosDevice($drive, $buffer, $buffer.Capacity) -ne 0) { continue }
  if ([Runtime.InteropServices.Marshal]::GetLastWin32Error() -ne 2) { continue }
  if (-not [ModulePathAlias]::DefineDosDevice(9, $drive, $target)) {
    throw 'Could not create the test drive alias'
  }
  [pscustomobject]@{ drive = $drive; target = $target } | ConvertTo-Json -Compress
  exit 0
}
throw 'No free earlier drive letter is available for the alias regression'
`;

cliTest.skipIf(process.platform !== "win32" || process.arch !== "x64").for([
  ["SysWOW64", false],
  ["System32", false],
  ["SysWOW64", true],
  ["System32", true],
] as const)(
  "reports mapped module paths for %s (drive alias: %s)",
  async ([directory, withAlias], { cli, processes }) => {
    const windows = process.env.SystemRoot;
    if (windows === undefined)
      throw new Error("SystemRoot is required on Windows");
    const root = await createTestTempDirectory("rea-module-paths-");
    const executable = join(root, "ping.exe");
    await copyFile(join(windows, directory, "PING.EXE"), executable);
    let alias: { drive: string; target: string } | undefined;
    try {
      if (withAlias) {
        const created = await processes.run(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", driveAliasScript],
          {
            windowsHide: true,
            env: { ...process.env, REA_TEST_ALIAS_ACTION: "create" },
          },
        );
        expect(created.exitCode, created.stderr).toBe(0);
        alias = JSON.parse(created.stdout.trim()) as {
          drive: string;
          target: string;
        };
      }
      const child = processes.spawn(executable, ["-n", "60", "127.0.0.1"], {
        windowsHide: true,
      });
      await once(child, "spawn");
      const report = await sampleAfterBudgetRefusal(
        cli,
        executable,
        String(child.pid),
      );
      const paths = report.modules.items.map((item) =>
        item.path?.toLowerCase(),
      );
      expect(paths).toContain(
        join(windows, directory, "kernel32.dll").toLowerCase(),
      );
      expect(
        report.modules.items.find(
          (item) =>
            item.path?.toLowerCase() ===
            join(windows, directory, "kernel32.dll").toLowerCase(),
        )?.classification,
      ).toBe("system");
      expect(
        report.modules.items.find(
          (item) => item.path?.toLowerCase() === executable.toLowerCase(),
        )?.classification,
      ).toBe("target-directory");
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
      try {
        await processes.shutdown();
      } finally {
        if (alias !== undefined) {
          const removed = await processes.run(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-Command", driveAliasScript],
            {
              windowsHide: true,
              env: {
                ...process.env,
                REA_TEST_ALIAS_ACTION: "remove",
                REA_TEST_ALIAS_DRIVE: alias.drive,
                REA_TEST_ALIAS_TARGET: alias.target,
              },
            },
          );
          expect(removed.exitCode, removed.stderr).toBe(0);
        }
      }
    }
  },
);
