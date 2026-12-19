import { expect, it } from "vitest";

import { analysisErrorRemediationAction } from "./analysisErrorPresentation.js";
import { javaScriptMemberMutationRefusal } from "./javascript/javascriptSemanticWorkAllowance.js";
import { parseReferenceSourceImports } from "./referenceSourceImportParsing.js";

const SOURCE = [
  "function probe(input, env) { var m; if (env.first) m = env.first.info;",
  ...Array.from(
    { length: 4 },
    (_, index) =>
      `if (/case${String(index)}/.test(input)) m = m[${String(index % 2)}];`,
  ),
  "m[1] = input.length; return m; }",
  "module.exports = probe;",
  'const other = require.call(null, "./other");',
  'import("./lazy");',
].join("\n");

it.each([
  "",
  'async function acquire() { return await import("node:events"); }',
  'const acquired = process.getBuiltinModule("events");',
])(
  "keeps default-budget require proofs beside unrelated acquisitions: %s",
  (extra) => {
    const parsed = parseReferenceSourceImports(
      "probe.js",
      Buffer.from(SOURCE + "\n" + extra),
      "JavaScript",
      "commonjs",
    );
    expect(parsed.relationships.map(({ kind, to }) => [kind, to])).toEqual(
      expect.arrayContaining([
        ["requires", "./other"],
        ["imports", "./lazy"],
      ]),
    );
    expect(parsed.limitations).not.toContainEqual(
      expect.stringContaining("member-mutation phase was refused"),
    );
  },
);

it("distinguishes relative imports from dot-prefixed bare specifiers", () => {
  const parsed = parseReferenceSourceImports(
    "main.mjs",
    Buffer.from(`
      import ".";
      import "..";
      import "./dep.mjs";
      import "../shared.mjs";
      import ".env";
      import "..config";
    `),
    "JavaScript",
    "module",
  );
  expect(parsed.parse_failures).toEqual([]);
  expect(
    parsed.relationships.map(({ to, resolution }) => [to, resolution]),
  ).toEqual([
    [".", "internal"],
    ["..", "internal"],
    ["./dep.mjs", "internal"],
    ["../shared.mjs", "internal"],
    [".env", "external"],
    ["..config", "external"],
  ]);
});

it("keeps declaration-level imports when the member-mutation phase is refused", () => {
  const admitted = parseReferenceSourceImports(
    "probe.js",
    Buffer.from(SOURCE),
    "JavaScript",
    "commonjs",
  );
  expect(admitted.relationships.map(({ to, kind }) => [kind, to])).toEqual(
    expect.arrayContaining([
      ["requires", "./other"],
      ["imports", "./lazy"],
    ]),
  );
  const refused = parseReferenceSourceImports(
    "probe.js",
    Buffer.from(SOURCE),
    "JavaScript",
    "commonjs",
    { aliasStates: 1, source: "setting" },
  );
  expect(refused.relationships.map(({ to, kind }) => [kind, to])).toEqual([
    ["imports", "./lazy"],
  ]);
  expect(refused.parse_failures).toEqual([]);
  const owner = javaScriptMemberMutationRefusal(
    "analyze_javascript_semantics",
    {
      aliasStates: 1,
      source: "setting",
    },
  );
  const recovery = analysisErrorRemediationAction(owner);
  if (recovery === undefined)
    throw new Error("expected typed member-mutation recovery");
  expect(
    refused.limitations.filter(
      (limitation) =>
        limitation.includes("probe.js") && limitation.includes(recovery),
    ),
  ).toHaveLength(1);
});

it.each([
  ["main.mjs", "commonjs", true],
  ["main.js", "module", true],
  ["main.cjs", "module", true],
  ["main.js", "commonjs", true],
  ["main.mts", "commonjs", true],
  ["main.cts", "module", true],
  ["main.ts", "commonjs", true],
  ["main.tsx", "module", true],
  ["main.TSX", "module", true],
  ["main.jsx", "commonjs", true],
  [".js", "module", true],
  [".mjs", "module", true],
  [".mjs", "commonjs", true],
  [".js", "commonjs", true],
  [".cjs", "module", true],
  [".CJS", "module", true],
  [".JS", "module", true],
  [".MJS", "module", true],
  [".cjs", "commonjs", true],
] as const)(
  "retains the loader's BOM/hashbang semantics for %s (%s)",
  (path, packageType, valid) => {
    const esm =
      (path.endsWith(".mjs") && path !== ".mjs") ||
      path.endsWith(".mts") ||
      path.endsWith(".jsx") ||
      (path.startsWith(".") && packageType === "module") ||
      (!path.endsWith(".cjs") &&
        !path.endsWith(".cts") &&
        packageType === "module");
    const statement = esm ? 'import "./dep.mjs";' : 'require("./dep.cjs");';
    const parsed = parseReferenceSourceImports(
      path,
      Buffer.from(`\uFEFF#!/usr/bin/env node\n${statement}`),
      path.endsWith("js") ? "JavaScript" : "TypeScript",
      packageType,
    );
    if (valid) {
      expect(parsed.parse_failures).toEqual([]);
      expect(parsed.relationships).toMatchObject([
        {
          to: esm ? "./dep.mjs" : "./dep.cjs",
          parse_state:
            path.startsWith(".") ||
            path === "main.cjs" ||
            (path === "main.js" && packageType === "commonjs")
              ? "partial"
              : "parsed",
        },
      ]);
    } else {
      expect(parsed.parse_failures).toHaveLength(1);
      expect(parsed.relationships).toEqual([]);
    }
  },
);

it.each([
  ["main.js", "unknown"],
  ["main.js", "unspecified"],
  [".cjs", "unknown"],
  [".js", "unspecified"],
] as const)(
  "retains a conditional dependency without a strict-mode error for %s in a %s package",
  (path, mode) => {
    const parsed = parseReferenceSourceImports(
      path,
      Buffer.from(
        '\uFEFF#!/usr/bin/env node\nwith ({}) {}\nrequire("./dep.cjs");',
      ),
      "JavaScript",
      mode,
    );
    expect(parsed.parse_failures).toEqual([]);
    expect(parsed.relationships).toMatchObject([
      { to: "./dep.cjs", parse_state: "partial" },
    ]);
    expect(parsed.limitations).toContainEqual(
      expect.stringContaining("package loader mode is unknown"),
    );
  },
);
