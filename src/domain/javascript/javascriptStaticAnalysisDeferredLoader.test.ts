import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const referencesFor = (source: string) =>
  (analyzeJavaScriptStaticSource(source).references ?? []).map(
    ({ kind, specifier, loader }) => ({ kind, specifier, loader }),
  );

it("forwards createRequire through a member named require", () => {
  expect(
    referencesFor(
      `import { createRequire } from "node:module";
const holder = { require: createRequire(import.meta.url) };
holder.require("x");`,
    ),
  ).toEqual([
    { kind: "static-import", specifier: "node:module", loader: undefined },
    { kind: "require", specifier: "x", loader: "create-require" },
  ]);
});

it("forwards a destructured require member alias", () => {
  expect(
    referencesFor(
      `import { createRequire } from "node:module";
const { require: load } = { require: createRequire(import.meta.url) };
load("y");`,
    ),
  ).toEqual([
    { kind: "static-import", specifier: "node:module", loader: undefined },
    { kind: "require", specifier: "y", loader: "create-require" },
  ]);
});

it("keeps a module.require member unqualified", () => {
  expect(referencesFor(`const load = module.require; load("z");`)).toEqual([
    { kind: "require", specifier: null, loader: undefined },
  ]);
});
