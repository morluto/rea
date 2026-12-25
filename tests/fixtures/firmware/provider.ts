import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { onTestFinished } from "vitest";
import { createFirmwareAnalysisProvider } from "../../../src/composition/firmware.js";
import { FirmwareAnalysisService } from "../../../src/application/firmware/FirmwareAnalysisService.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { createTestTempDirectory } from "../temporaryDirectory.js";

export const firmwareFixture = async (
  mode = "normal",
  banner?: string,
  environment: Readonly<Record<string, string>> = {},
) => {
  const root = await createTestTempDirectory("rea-firmware-test-");
  const path = join(root, "input.bin");
  await writeFile(path, Buffer.from("fixture-input-data"));
  const commands = {
    binwalk: join(root, "binwalk"),
    unblob: join(root, "unblob"),
  };
  for (const engine of ["binwalk", "unblob"] as const) {
    const invocation = [
      process.execPath,
      "--jitless",
      ...(process.versions.node.startsWith("22.") ? ["--no-expose-wasm"] : []),
      fileURLToPath(new URL("./producer.mjs", import.meta.url)),
      engine,
    ]
      .map((argument) => `'${argument.replaceAll("'", "'\\''")}'`)
      .join(" ");
    await writeFile(commands[engine], `#!/bin/sh\nexec ${invocation} "$@"\n`, {
      mode: 0o700,
    });
  }
  const launches: {
    cwd: string | undefined;
    pid: number | undefined;
    args: readonly string[];
  }[] = [];
  let cleanupUnverified = mode === "cleanup-failure";
  const provider = createFirmwareAnalysisProvider(
    {
      ...process.env,
      ...environment,
      REA_BINWALK_COMMAND: commands.binwalk,
      REA_UNBLOB_COMMAND: commands.unblob,
      REA_FIRMWARE_FIXTURE_MODE: mode,
      ...(banner === undefined ? {} : { REA_FIRMWARE_FIXTURE_VERSION: banner }),
    },
    async (options) => {
      const spawned = await spawnOwnedProviderProcess(options);
      const limiterProbe =
        options.arguments.length === 1 &&
        ["--version", "--help"].includes(options.arguments[0] ?? "");
      launches.push({
        cwd: options.cwd,
        pid: spawned.process.pid,
        args: options.arguments,
      });
      if (mode === "cleanup-failure" && !limiterProbe) {
        return {
          ...spawned,
          cleanup: () =>
            cleanupUnverified
              ? Promise.resolve({
                  cleaned: false,
                  reason: "injected ownership failure",
                })
              : cleanupOwnedProcessGroup(spawned.ownership),
        };
      }
      return spawned;
    },
  );
  const close = async () => {
    if (provider.close === undefined)
      throw new Error("Expected firmware provider cleanup capability");
    await provider.close();
  };
  onTestFinished(async () => {
    cleanupUnverified = false;
    await close();
  });
  return {
    provider,
    service: new FirmwareAnalysisService(provider),
    path,
    output: join(root, "output"),
    root,
    launches,
    commands,
    close,
    restoreCleanup: () => {
      cleanupUnverified = false;
    },
  };
};
