import { writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

import { expect, it } from "vitest";

import { parseBinaryTarget } from "../../../src/application/BinaryTargetResolver.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import {
  createTestTempDirectory,
  fixturePathExists,
} from "../../fixtures/temporaryDirectory.js";
import { processTest } from "../../support/process/processFixture.js";

it.runIf(process.platform === "win32")(
  "hands native admission one drive path for every separator spelling",
  async () => {
    const directory = await createTestTempDirectory("rea-win-separators-");
    const path = join(directory, "image.exe");
    await writeFile(path, pe(0x8664));
    const spellings = [
      path,
      path.replaceAll("\\", "/"),
      path.replaceAll("\\", "\\\\"),
      path.replaceAll("\\", "//"),
    ];
    for (const spelling of spellings) {
      const target = await parseBinaryTarget(spelling);
      expect(target.ok, spelling).toBe(true);
      if (target.ok) expect(target.value.sourcePath, spelling).toBe(path);
    }
  },
);

processTest.skipIf(process.platform !== "win32")(
  "distinguishes converted Git Bash arguments from literal root-relative targets",
  async ({ processes, skip }) => {
    const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles;
    const bash = programFiles && join(programFiles, "Git", "bin", "bash.exe");
    if (!bash || !(await fixturePathExists(bash))) {
      skip("Git Bash is not installed under Program Files");
      return;
    }
    const directory = await createTestTempDirectory("rea-git-bash-");
    const path = join(directory, "sample image.exe");
    if (!/^[a-z]:\\/iu.test(path)) {
      skip("A drive-qualified temporary directory is required");
      return;
    }
    await writeFile(path, pe(0x8664));
    const drivePath =
      path[0]!.toUpperCase() + path.slice(1).replaceAll("\\", "/");
    const shellPath = `/${drivePath[0]!.toLowerCase()}${drivePath.slice(2)}`;
    const received = async (exclusion?: string) => {
      const result = await processes.run(
        bash,
        [
          "--noprofile",
          "--norc",
          "-c",
          'exec "$1" -e "process.stdout.write(process.argv[1])" "$2"',
          "rea-git-bash",
          process.execPath.replaceAll("\\", "/"),
          shellPath,
        ],
        {
          cwd: directory,
          env: {
            ...process.env,
            BASH_ENV: undefined,
            MSYS_NO_PATHCONV: undefined,
            MSYS2_ARG_CONV_EXCL: exclusion,
          },
        },
      );
      expect(result.exitCode, result.stderr).toBe(0);
      return result.stdout;
    };
    const converted = await received();
    expect(win32.normalize(converted).toLowerCase()).toBe(path.toLowerCase());
    const admitted = await parseBinaryTarget(converted, { cwd: directory });
    expect(admitted.ok).toBe(true);
    if (admitted.ok)
      expect(admitted.value.sourcePath?.toLowerCase()).toBe(path.toLowerCase());

    const literal = await received("*");
    expect(literal).toBe(shellPath);
    const refused = await parseBinaryTarget(literal, { cwd: directory });
    expect(refused.ok).toBe(false);
    if (!refused.ok)
      expect(projectAnalysisError(refused.error)).toMatchObject({
        code: "target_unavailable",
        details: { path: win32.resolve(directory, literal) },
        remediation: { action: expect.stringContaining(drivePath) },
      });
  },
);
