import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { expect, it } from "vitest";

import { summaryCell } from "../../../scripts/ci/summary-text.mjs";

const execute = promisify(execFile);
const script = fileURLToPath(
  new URL("../../../scripts/ci/test-report.mjs", import.meta.url),
);

it("keeps a backslash from releasing an escaped table pipe", () => {
  expect(summaryCell("tests/back\\|slash.test.ts")).toBe(
    "tests/back\\\\\\|slash.test.ts",
  );
});

it("reports a backslash-pipe module in one table cell", async () => {
  const root = await mkdtemp(join(tmpdir(), "rea-summary-cell-"));
  const summary = join(root, "summary.md");
  try {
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
    await execute(process.execPath, [script], {
      cwd: root,
      env: {
        ...process.env,
        SHARD_RESULT: "success",
        MERGE_RESULT: "success",
        SOURCE_REQUIRED: "false",
        SOURCE_RESULT: "",
        CI_VERIFY_TEST_INVENTORY: "false",
        CI_TEST_SELECTION: "",
        CI_APPLE_SELECTED: "",
        CI_COMPARE_TEST_SHADOW: "false",
        GITHUB_STEP_SUMMARY: summary,
      },
    });
    expect(await readFile(summary, "utf8")).toContain(
      "| tests/back\\\\\\|slash.test.ts | 7 |",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
