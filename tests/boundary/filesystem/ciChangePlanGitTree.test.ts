import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowFixtureEnvironment,
  workflowGit,
} from "../../support/workflowGit.js";
const write = async (dir: string, paths: readonly string[], text: string) => {
  for (const path of paths) {
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
};
const commit = async (directory: string) => {
  await workflowGit(directory, ["add", "."]);
  await workflowGit(directory, ["commit", "-m", "fixture"]);
  return workflowGit(directory, ["rev-parse", "HEAD"]);
};
it("lists the checked-out Git tree once while planning a pull request", async () => {
  const directory = await createTestTempDirectory("rea-ci-plan-tree-");
  await workflowGit(directory, ["init", "--template="]);
  const changed = "scripts/lib/plan-changed.mjs";
  await write(
    directory,
    [
      changed,
      ...Array.from({ length: 33 }, (_, index) => `tests/f${index}.test.ts`),
      ...Array.from({ length: 33 }, (_, index) => `scripts/c${index}.mjs`),
    ],
    "export {};\n",
  );
  const base = await commit(directory);
  await write(directory, [changed], "export const value = 2;\n");
  const head = await commit(directory);
  const trace = join(directory, "git-trace.log");
  await executeWorkflowFixture(
    process.execPath,
    [fileURLToPath(new URL("../../../scripts/ci/plan.mjs", import.meta.url))],
    {
      cwd: directory,
      env: {
        ...workflowFixtureEnvironment(),
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: base,
        HEAD_SHA: head,
        GIT_TRACE: trace,
      },
    },
  );
  const calls = await readFile(trace, "utf8");
  expect(calls.match(/built-in: git ls-tree -rz HEAD/gu)).toHaveLength(1);
});
