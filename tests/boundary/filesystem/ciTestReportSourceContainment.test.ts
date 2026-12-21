import { execFile } from "node:child_process";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { workflowGit } from "../../support/workflowGit.js";

const execute = promisify(execFile);
const script = new URL("../../../scripts/ci/test-report.mjs", import.meta.url);

it.each([
  { scope: "all-skipped macOS", platform: "darwin", outside: true },
  { scope: "mixed Windows", platform: "win32", outside: true },
  { scope: "mixed Windows", platform: "win32", outside: false },
])(
  "checks $scope source containment (outside: $outside)",
  async ({ platform, outside }) => {
    const root = await createTestTempDirectory("rea-ci-report-symlink-");
    await workflowGit(root, ["init"]);
    await mkdir(join(root, "tests"));
    const sourceRoot = outside
      ? await createTestTempDirectory("rea-ci-report-outside-")
      : root;
    const source = join(sourceRoot, "gated-source.ts");
    await writeFile(
      source,
      `it.runIf(process.platform === ${JSON.stringify(platform)})("native", () => {});\n`,
    );
    const skipped = "tests/gated.test.ts";
    await symlink(source, join(root, skipped));
    const files = [{ name: skipped, durationMs: 1, state: "skipped" }];
    if (platform === "win32") {
      const portable = "tests/portable.test.ts";
      await writeFile(join(root, portable), 'it("portable", () => {});\n');
      files.push({ name: portable, durationMs: 1, state: "passed" });
    }
    await workflowGit(root, ["add", "tests"]);
    await writeFile(
      join(root, "test-timings.json"),
      JSON.stringify({ version: 1, success: true, files }),
    );
    const summary = join(root, "summary.md");
    await writeFile(summary, "");
    const result = execute(process.execPath, [fileURLToPath(script)], {
      cwd: root,
      env: {
        ...process.env,
        SHARD_RESULT: "success",
        MERGE_RESULT: "success",
        SOURCE_REQUIRED: "false",
        SOURCE_RESULT: "",
        CI_VERIFY_TEST_INVENTORY: "true",
        CI_TEST_SELECTION: JSON.stringify({
          version: 3,
          mode: "selected",
          reason: "Affected tests: source containment",
          files: files.map(({ name }) => name),
          shards: 1,
        }),
        CI_APPLE_SELECTED: String(platform === "darwin"),
        CI_WINDOWS_SELECTED: String(platform === "win32"),
        CI_COMPARE_TEST_SHADOW: "false",
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    if (outside) {
      await expect(result).rejects.toMatchObject({
        stderr: expect.stringContaining(
          `Skipped test source is outside the checkout: ${skipped}`,
        ),
      });
    } else {
      await result;
      const windows = await readFile(
        join(root, ".cache/ci-windows-test-files.json"),
        "utf8",
      );
      expect(JSON.parse(windows)).toEqual([skipped]);
    }
  },
);
