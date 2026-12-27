import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { summaryCell } from "../../../scripts/ci/summary-text.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";

const script = fileURLToPath(
  new URL("../../../scripts/ci/test-report.mjs", import.meta.url),
);

it("keeps a backslash from releasing an escaped table pipe", () => {
  expect(summaryCell("tests/back\\|slash.test.ts")).toBe(
    "tests/back\\\\\\|slash.test.ts",
  );
});

it.skipIf(process.platform === "win32")(
  "reports a POSIX module path with a backslash and pipe in one table cell",
  async () => {
    const root = await createTestTempDirectory("rea-summary-cell-");
    const summary = join(root, "summary.md");
    await writeFile(
      join(root, "test-timings.json"),
      JSON.stringify({
        version: 1,
        success: true,
        files: [
          {
            name: "tests/back\\|slash.test.ts",
            durationMs: 7,
            state: "passed",
          },
        ],
      }),
    );
    await writeFile(summary, "");
    await executeWorkflowFixture(process.execPath, [script], {
      cwd: root,
      env: workflowFixtureEnvironment({
        SHARD_RESULT: "success",
        MERGE_RESULT: "success",
        SOURCE_REQUIRED: "false",
        SOURCE_RESULT: "",
        CI_VERIFY_TEST_INVENTORY: "false",
        CI_TEST_SELECTION: "",
        CI_APPLE_SELECTED: "",
        CI_COMPARE_TEST_SHADOW: "false",
        GITHUB_STEP_SUMMARY: summary,
      }),
      timeout: 10_000,
    });
    expect(await readFile(summary, "utf8")).toContain(
      "| tests/back\\\\\\|slash.test.ts | 7 |",
    );
  },
);
