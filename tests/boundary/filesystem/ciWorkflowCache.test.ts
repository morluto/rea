import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { expect, it, vi } from "vitest";
import { YAMLParseError } from "yaml";

import { readWorkflow } from "../../support/workflowSteps.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

it("isolates CI workflow reads and refreshes changed YAML", async () => {
  const source = "jobs: { build: { name: first } }";
  const expected = { jobs: { build: { name: "first" } } };
  const read = vi.mocked(readFile);
  for (const edit of ["initial edit", "cache hit edit"]) {
    read.mockResolvedValueOnce(source);
    const workflow = await readWorkflow();
    assert.deepStrictEqual(workflow, expected);
    workflow.jobs.build.name = edit;
  }

  read.mockResolvedValueOnce(source);
  await expect(readWorkflow()).resolves.toEqual(expected);
  read.mockResolvedValueOnce("jobs: { build: { name: other } }");
  await expect(readWorkflow()).resolves.toEqual({
    jobs: { build: { name: "other" } },
  });
});

it("surfaces parse and read failures after a successful workflow read", async () => {
  const missing = Object.assign(new Error("missing workflow"), {
    code: "ENOENT",
  });
  vi.mocked(readFile)
    .mockResolvedValueOnce("name: valid")
    .mockResolvedValueOnce("name: [")
    .mockRejectedValueOnce(missing);
  await expect(readWorkflow()).resolves.toEqual({ name: "valid" });
  await expect(readWorkflow()).rejects.toBeInstanceOf(YAMLParseError);
  await expect(readWorkflow()).rejects.toBe(missing);
});
