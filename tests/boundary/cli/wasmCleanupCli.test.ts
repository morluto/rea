import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";

import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { moduleWasmBytes } from "../../fixtures/wasm/artifact.js";

const canDenyCleanup = process.platform !== "win32" && process.getuid?.() !== 0;

cliTest.runIf(canDenyCleanup)(
  "retains wasm evidence and primary diagnostics when real scratch cleanup is denied",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-wasm-cleanup-cli-");
    const tools = join(directory, "tools");
    const artifact = join(directory, "module.wasm");
    const locked = join(directory, "locked-paths.txt");
    await mkdir(tools);
    const wasm = moduleWasmBytes();
    expect(wasm).toHaveLength(91);
    await writeFile(artifact, wasm);
    execFileSync(process.execPath, [
      "-e",
      "WebAssembly.compile(require('node:fs').readFileSync(process.argv[1])).catch(() => { process.exitCode = 1; });",
      artifact,
    ]);
    const fixture = (name: string) =>
      fileURLToPath(new URL(`../../fixtures/wasm/${name}`, import.meta.url));
    const executable = join(tools, "wasm-tools");
    const deny = `mkdir denied\nprintf '%s\\n' "$PWD/denied" >> "$REA_LOCKED_PATHS"\nprintf marker > denied/marker\nchmod 000 denied`;
    await writeFile(
      executable,
      `#!/bin/sh
case "$1" in
  --version) echo 'wasm-tools 1.264.0' ;;
  validate)
    case " $* " in
      *" --validate-custom "*) ;;
      *) if [ "$REA_PRIMARY_FAILURE" = "1" ]; then ${deny}
           echo 'fixture validation rejected' >&2
           exit 1
         fi ;;
    esac ;;
  objdump) cat "$REA_FIXTURE_OBJDUMP" ;;
  print)
    case " $* " in
      *" --skeleton "*) cat "$REA_FIXTURE_SKELETON" ;;
      *) if [ "$REA_DENY_CLEANUP" = "1" ]; then ${deny}; fi
         cat "$REA_FIXTURE_WAT" ;;
    esac ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o700 },
    );
    await chmod(executable, 0o700);

    const environment = {
      ...process.env,
      REA_WASM_TOOLS_PATH: executable,
      REA_FIXTURE_OBJDUMP: fixture("objdump.txt"),
      REA_FIXTURE_WAT: fixture("decoded.wat"),
      REA_FIXTURE_SKELETON: fixture("skeleton.wat"),
      REA_LOCKED_PATHS: locked,
      TMPDIR: directory,
      TMP: directory,
      TEMP: directory,
    };
    const invoke = (extra: NodeJS.ProcessEnv = {}) =>
      cli.run({
        arguments: ["inspect-wasm-artifact", artifact, "--format", "json"],
        environment: {
          ...environment,
          ...extra,
        },
      });
    const restoreDeniedDirectories = async () => {
      let paths: string[] = [];
      try {
        paths = (await readFile(locked, "utf8")).trim().split("\n");
      } catch (cause: unknown) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        )
          return;
        throw cause;
      }
      for (const path of paths) await chmod(path, 0o700);
    };

    try {
      const controlInvocation = await invoke();
      expect(controlInvocation.exitCode, controlInvocation.stderr).toBe(0);
      expect(controlInvocation.signal).toBeNull();
      const control = parseEvidence(controlInvocation.json);
      expect(control.normalized_result).toMatchObject({ validation: "valid" });

      const completedThenCleanupFailsInvocation = await invoke({
        REA_DENY_CLEANUP: "1",
      });
      expect(
        completedThenCleanupFailsInvocation.exitCode,
        completedThenCleanupFailsInvocation.stderr,
      ).toBe(1);
      expect(completedThenCleanupFailsInvocation.signal).toBeNull();
      const completedThenCleanupFails = analysisErrorProjectionSchema.parse(
        completedThenCleanupFailsInvocation.json,
      );
      expect(completedThenCleanupFails).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          cleanup: "incomplete",
          partial_observation: {
            normalized_result: { validation: "valid" },
          },
        },
      });

      await restoreDeniedDirectories();
      await writeFile(locked, "");
      const primaryAndCleanupFailInvocation = await invoke({
        REA_PRIMARY_FAILURE: "1",
      });
      expect(
        primaryAndCleanupFailInvocation.exitCode,
        primaryAndCleanupFailInvocation.stderr,
      ).toBe(1);
      expect(primaryAndCleanupFailInvocation.signal).toBeNull();
      const primaryAndCleanupFail = analysisErrorProjectionSchema.parse(
        primaryAndCleanupFailInvocation.json,
      );
      expect(primaryAndCleanupFail).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          execution_failure: "invalid_request",
          diagnostics: {
            primary_error: { code: "cleanup_incomplete" },
            cleanup_error: { code: "cleanup_incomplete" },
          },
        },
      });
      expect(JSON.stringify(primaryAndCleanupFail.details)).toContain(
        "fixture validation rejected",
      );
    } finally {
      await restoreDeniedDirectories();
    }
  },
);
