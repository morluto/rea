import { once } from "node:events";
import { createInterface } from "node:readline";

import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import { createTestProcessRegistry } from "./processFixture.js";

export const withWindowsFilesHeld = async (
  paths: readonly [string, ...string[]],
  inspect: () => Promise<void>,
): Promise<void> => {
  const literals = paths
    .map((path) => `'${path.replaceAll("'", "''")}'`)
    .join(",");
  const processes = createTestProcessRegistry();
  try {
    const holder = processes.spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "$ErrorActionPreference = 'Stop'",
          `$files = foreach ($path in @(${literals})) { [System.IO.File]::Open($path, 'Open', 'ReadWrite', 'None') }`,
          "Write-Output ready",
          "Start-Sleep -Seconds 60",
          "foreach ($file in $files) { $file.Dispose() }",
        ].join("\n"),
      ],
      { windowsHide: true },
    );
    holder.stderr.resume();
    const lines = createInterface({ input: holder.stdout });
    try {
      await awaitAcknowledgement(
        once(lines, "line").then(([line]) => {
          if (line !== "ready")
            throw new Error("Unexpected file holder acknowledgement");
        }),
        once(holder, "close"),
        "Windows exclusive file access",
        10_000,
      );
    } finally {
      lines.close();
    }
    await inspect();
  } finally {
    await processes.shutdown();
  }
};
