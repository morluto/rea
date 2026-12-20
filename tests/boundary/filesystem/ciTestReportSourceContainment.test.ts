import { execFile } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { workflowGit } from "../../support/workflowGit.js";

const execute = promisify(execFile);
const script = new URL("../../../scripts/ci/test-report.mjs", import.meta.url);

it("rejects a skipped test source reached through a symlink outside the checkout", async () => {
  const root = await createTestTempDirectory("rea-ci-report-symlink-");
  await workflowGit(root, ["init"]);
  await mkdir(join(root, "tests"));
  const outside = await createTestTempDirectory("rea-ci-report-outside-");
  const source = join(outside, "gated.test.ts");
  await writeFile(
    source,
    'describe.skipIf(process.platform !== "darwin")("macOS", () => {});\n',
  );
  await symlink(source, join(root, "tests/gated.test.ts"));
  await workflowGit(root, ["add", "tests"]);
  await writeFile(
    join(root, "test-timings.json"),
    JSON.stringify({
      version: 1,
      success: true,
      files: [{ name: "tests/gated.test.ts", durationMs: 1, state: "skipped" }],
    }),
  );
  const summary = join(root, "summary.md");
  await writeFile(summary, "");
  const selection = JSON.stringify({
    version: 3,
    mode: "selected",
    reason: "Affected tests: 1 changed",
    files: ["tests/gated.test.ts"],
    shards: 1,
  });
  await expect(
    execute(process.execPath, [fileURLToPath(script)], {
      cwd: root,
      env: {
        ...process.env,
        SHARD_RESULT: "success",
        MERGE_RESULT: "success",
        SOURCE_REQUIRED: "false",
        SOURCE_RESULT: "",
        CI_VERIFY_TEST_INVENTORY: "true",
        CI_TEST_SELECTION: selection,
        CI_APPLE_SELECTED: "true",
        CI_WINDOWS_SELECTED: "false",
        CI_COMPARE_TEST_SHADOW: "false",
        GITHUB_STEP_SUMMARY: summary,
      },
    }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining(
      "Skipped test source is outside the checkout: tests/gated.test.ts",
    ),
  });
});
