import { afterAll, beforeAll } from "vitest";

import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../support/workspace/workspaceFixture.js";

export const stageArtifact = <T>(write: (root: string) => Promise<T>) => {
  let root = "";
  let input: T;
  beforeAll(async () => {
    const workspace = await createTestWorkspace("rea-javascript-artifact-");
    root = workspace.root;
    input = await write(await workspace.mkdir("input"));
  });
  afterAll(async () => {
    if (root) await removeTestWorkspace(root);
  });
  return () => input;
};
