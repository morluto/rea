import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";
import { JavaScriptRecoveryService } from "../../../src/application/javascript/JavaScriptRecoveryService.js";
import { createJavaScriptRecoveryProvider } from "../../../src/composition/javascriptRecovery.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../temporaryDirectory.js";

export const recoveryFixture = async (
  mode = "normal",
  source = "module.exports = 42;",
  environment: Readonly<Record<string, string>> = {},
) => {
  const root = await createTestTempDirectory("rea-recovery-fixture-");
  const path = join(root, "selected.js");
  await writeFile(path, source);
  const command = join(root, "fixture-wakaru");
  await writeFile(command, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const launches: {
    cwd: string | undefined;
    pid: number | undefined;
    args: readonly string[];
  }[] = [];
  const provider = createJavaScriptRecoveryProvider(
    { ...process.env, ...environment, REA_WAKARU_COMMAND: command },
    async (options) => {
      if (!options.arguments.includes("--")) {
        const probe = await spawnOwnedProviderProcess(options);
        launches.push({
          cwd: options.cwd,
          pid: probe.process.pid,
          args: options.arguments,
        });
        return probe;
      }
      const start = options.arguments.indexOf("--") + 2;
      const child = await spawnOwnedProviderProcess({
        ...options,
        command: process.execPath,
        expectedCommand: process.execPath,
        arguments: [
          fileURLToPath(new URL("./producer.mjs", import.meta.url)),
          ...options.arguments.slice(start),
        ],
        env: {
          ...options.env,
          REA_RECOVERY_FIXTURE_MODE: mode,
          REA_RECOVERY_ORIGINAL_PATH: path,
          REA_RECOVERY_ADDITIONAL_PATH: join(root, "chunk.js"),
          REA_RECOVERY_ENGINE_PATH: command,
        },
      });
      launches.push({
        cwd: options.cwd,
        pid: child.process.pid,
        args: options.arguments,
      });
      if (mode === "cleanup-failure") {
        onTestFinished(async () => {
          if (options.cwd !== undefined)
            await rm(options.cwd, { recursive: true, force: true });
        });
        return {
          ...child,
          cleanup: async () => ({
            cleaned: false,
            reason: "injected cleanup refusal",
          }),
        };
      }
      return child;
    },
  );
  const service = new JavaScriptRecoveryService(provider);
  const output = join(root, "output");
  return {
    provider,
    service,
    recover: (
      request: Readonly<{
        path?: string;
        additional_paths?: readonly string[];
      }> = {},
      options?: Parameters<typeof service.recover>[1],
    ) =>
      service.recover({ path, output_directory: output, ...request }, options),
    path,
    output,
    root,
    launches,
  };
};
