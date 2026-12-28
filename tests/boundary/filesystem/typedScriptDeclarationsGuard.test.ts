import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { findTypedScriptSiblingDeclarations } from "../../../scripts/verify/typed-script-declarations-guard.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";

it.each([
  ["scripts/lib/example.mjs", "scripts/lib/example.d.mts"],
  ["scripts/lib/example.mjs", "scripts/lib/example.d.ts"],
  ["scripts/lib/example.js", "scripts/lib/example.d.ts"],
])("rejects %s when sibling %s exists", async (scriptPath, declarationPath) => {
  const root = await createTestTempDirectory("rea-typed-script-guard-");
  await writeFixtureFiles(root, {
    "tsconfig.scripts.json": JSON.stringify({ files: [scriptPath] }),
    [scriptPath]: "export const value = 1;\n",
    [declarationPath]: "export declare const value: number;\n",
  });

  await expect(findTypedScriptSiblingDeclarations(root)).resolves.toEqual([
    declarationPath,
  ]);
});

it("accepts a typed script with no sibling declaration file", async () => {
  const root = await createTestTempDirectory("rea-typed-script-guard-");
  const scriptPath = "scripts/lib/example.mjs";
  await writeFixtureFiles(root, {
    "tsconfig.scripts.json": JSON.stringify({ files: [scriptPath] }),
    [scriptPath]: "export const value = 1;\n",
  });

  await expect(findTypedScriptSiblingDeclarations(root)).resolves.toEqual([]);
});

it("reports no sibling declaration for this repository's typed scripts", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));

  await expect(findTypedScriptSiblingDeclarations(root)).resolves.toEqual([]);
});
