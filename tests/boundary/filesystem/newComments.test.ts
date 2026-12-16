import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowGit,
} from "../../support/workflowGit.js";

const lint = (cwd: string, ...args: string[]) =>
  executeWorkflowFixture(
    process.execPath,
    [resolve("scripts/lint/new-comments.mjs"), ...args],
    { cwd },
  );

async function fixture() {
  const root = await createTestTempDirectory("rea-comment-policy-");
  await workflowGit(root, ["init", "-q", "--template="]);
  await writeFile(
    join(root, "old file.ts"),
    "// legacy\nexport const a = 1;\n",
  );
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "fixture"]);
  return root;
}

it("locates real JS and TS comments including inline blocks without interpreting sample text", async () => {
  const root = await fixture();
  const path = join(root, "new.mts");
  await writeFile(
    path,
    [
      'const url = "https://example.test/";',
      "const sample = `// text /* text */`;",
      "const pattern = /[/*]/;",
      "/** prose */",
      "const value = /* label */ 1; // trailing",
      "/* first",
      "   second */",
    ].join("\r\n"),
  );
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /new\.mts:4:1: new standalone.*:5:15: new inline.*:5:30: new inline.*:6:1: new standalone/su,
    ),
  });
  await workflowGit(root, ["add", "."]);
  await writeFile(path, "export const value = 1;");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new.mts:5:30: new inline"),
  });
});

it("allows deletion and renaming but catches replacements and extra copies against a PR base", async () => {
  const root = await fixture();
  const base = await workflowGit(root, ["rev-parse", "HEAD"]);
  await workflowGit(root, ["mv", "old file.ts", "new file.ts"]);
  await expect(lint(root, "--staged")).resolves.toMatchObject({ stderr: "" });
  const file = join(root, "new file.ts");
  await writeFile(file, "export const a = 1;\n");
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(file, "export const a = 1; // legacy\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:1:21: new inline"),
  });
  await writeFile(file, "// legacy\n// legacy\nexport const a = 1;\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:2:1: new standalone"),
  });
  await writeFile(file, "// replacement\nexport const a = 1;\n");
  await workflowGit(root, ["commit", "-am", "replace"]);
  await expect(lint(root, "--staged", base)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("new file.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--audit", "new file.ts")).resolves.toMatchObject({
    stdout: "new file.ts:1:1: standalone\n",
  });
});

it("detects edits inside multiline comments and fails when the base is unavailable", async () => {
  const root = await fixture();
  const file = join(root, "old file.ts");
  await writeFile(file, "/*\n title\n body\n*/\n");
  await workflowGit(root, ["commit", "-am", "block"]);
  await writeFile(file, "/*\n title\n new body\n*/\n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("old file.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--staged", "absent-revision")).rejects.toMatchObject(
    {
      code: 1,
      stderr: expect.stringContaining("absent-revision"),
    },
  );
});

it("keeps typed JS, notices, compiler directives and reasoned architecture markers", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "typed.mjs"),
    [
      "#!/usr/bin/env node",
      "/* SPDX-License-Identifier: MIT */",
      "/** @param {number} n */",
      "export const identity = (n) => /** @type {number} */ (n);",
    ].join("\n"),
  );
  await writeFile(
    join(root, "valid.ts"),
    [
      "/** @alias */",
      "export const interval = poll;",
      "// @ts-expect-error invalid input under test",
      "const value: number = false;",
      "// oxlint-disable-next-line no-empty-pattern -- test runner contract",
      "const {} = {};",
      "const result = value ?? 0; // optional-fact-default: display only",
      "// distinct-adapter: checks the CLI exit code",
    ].join("\n"),
  );
  await writeFile(
    join(root, "deadline.test.ts"),
    "// @module-tag long-running\n",
  );
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(join(root, "empty.ts"), "// generation-cap:  \n");
  await expect(lint(root)).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("empty.ts:1:1: new standalone"),
  });
});

it("keeps typed JSDoc without exempting descriptions beside required tags", async () => {
  const root = await fixture();
  const file = join(root, "annotations.mjs");
  await writeFile(
    file,
    [
      "/**",
      " * @template T",
      " * @typedef {{",
      " *   item: T",
      " * }} Box",
      " */",
      "/** @callback Predicate",
      " * @param {string} value",
      " * @returns {boolean} */",
      "/** @overload",
      " * @param {string} value",
      " * @return {string} */",
      "/** @param {number} value",
      " * @returns {number} */",
      "export const identity = (value) => value;",
      "/** @internal */",
      "const sample = /** @type {Box<number>} */ ({ item: 1 });",
    ].join("\n"),
  );
  await expect(lint(root)).resolves.toMatchObject({ stderr: "" });
  await writeFile(
    file,
    [
      "/** Explanation.",
      " * @param {number} n",
      " */",
      "/** @param {number} n trailing explanation */",
      "/** @typedef {object} Options",
      " * @property {string} label details */",
      "/** @type {number} @description prose */",
      "/** @public details */",
      "/** @callback Callback",
      " * @param {number} n hidden note */",
      "export const value = 1;",
    ].join("\n"),
  );
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged")).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(
      /annotations\.mjs:1:1: new standalone.*:4:1: new standalone.*:5:1: new standalone.*:7:1: new standalone.*:8:1: new standalone.*:9:1: new standalone/su,
    ),
  });
});

it("ignores upstream comments added between the PR event and its tested merge", async () => {
  const root = await fixture();
  const eventBase = await workflowGit(root, ["rev-parse", "HEAD"]);
  await workflowGit(root, ["checkout", "-qb", "candidate"]);
  const path = join(root, "candidate.ts");
  await writeFile(path, "export const candidate = 1;\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "candidate"]);
  await workflowGit(root, ["checkout", "-qb", "upstream", eventBase]);
  await writeFile(join(root, "upstream.ts"), "// upstream only\nexport {};\n");
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-qm", "advance base"]);
  await workflowGit(root, [
    "merge",
    "--no-ff",
    "-qm",
    "test merge",
    "candidate",
  ]);
  await expect(lint(root, "--staged", eventBase)).rejects.toMatchObject({
    stderr: expect.stringContaining("upstream.ts:1:1: new standalone"),
  });
  await expect(lint(root, "--staged", "HEAD^1")).resolves.toMatchObject({
    stderr: "",
  });
  await writeFile(path, "// candidate only\nexport const candidate = 1;\n");
  await workflowGit(root, ["add", "."]);
  await expect(lint(root, "--staged", "HEAD^1")).rejects.toMatchObject({
    stderr: expect.stringContaining("candidate.ts:1:1: new standalone"),
  });
});
