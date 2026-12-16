import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect } from "vitest";

import {
  processTest,
  type TestProcesses,
} from "../../support/process/processFixture.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
  type TestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const CHILD_DIRECTORIES = 32_000;
const fixture = fileURLToPath(
  new URL("./wideDirectoryTraversal.fixture.ts", import.meta.url),
);

describe("directory traversal of a parent wider than call arguments allow", () => {
  let workspace: TestWorkspace | undefined;
  let root = "";
  beforeAll(async () => {
    workspace = await createTestWorkspace("rea-wide-directory-");
    root = await workspace.mkdir("tree");
    const batchSize = 64;
    for (let offset = 0; offset < CHILD_DIRECTORIES; offset += batchSize) {
      await Promise.all(
        Array.from(
          { length: Math.min(batchSize, CHILD_DIRECTORIES - offset) },
          (_, index) => mkdir(join(root, `d${offset + index}`)),
        ),
      );
    }
  });
  afterAll(async () => {
    if (workspace !== undefined) await removeTestWorkspace(workspace.root);
  });

  const verify = async (
    processes: TestProcesses,
    mode: "artifact" | "reference",
  ) => {
    // A smaller subprocess stack preserves the spread-argument regression
    // control while each reader still traverses real directory entries.
    const result = await processes.run(process.execPath, [
      "--stack-size=224",
      "--import",
      "tsx",
      fixture,
      mode,
      root,
      String(CHILD_DIRECTORIES),
    ]);
    expect(result, result.stderr).toMatchObject({
      exitCode: 0,
      signal: null,
    });
  };

  processTest(
    "schedules the artifact reader's children within the selected entry budget",
    async ({ processes }) => verify(processes, "artifact"),
  );

  processTest.skipIf(process.platform === "win32")(
    "reads every child directory into the reference-source inventory",
    async ({ processes }) => verify(processes, "reference"),
  );
});
