import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { referenceSourceGraph } from "../../support/referenceSourceResourceScope.js";

const writeSources = async (root: string, sources: Record<string, string>) => {
  await Promise.all(
    Object.entries(sources).map(async ([path, source]) => {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), source);
    }),
  );
};

it("shares runtime authority without promoting unresolved source contexts", async () => {
  const root = await createTestTempDirectory(
    "rea-reference-runtime-authority-",
  );
  const request = 'require("./dep.cjs");\n';
  const derived = [
    'const { createRequire } = require("node:module");',
    'const load = createRequire(import.meta.url); load("./dep.cjs");',
  ].join("\n");
  const sources = {
    "package.json": '{"type":"module"}\n',
    ".gitignore": "excluded/package.json\n",
    "main.js": request,
    "main.ts": request,
    "derived.js": derived,
    "derived.mjs": derived,
    "main.cjs": request,
    "main.cts": request,
    "dep.cjs": "module.exports = 1;\n",
    "untyped/package.json": "{}\n",
    "untyped/main.js": request,
    "untyped/dep.cjs": "module.exports = 2;\n",
    "untyped/syntax.js": request + "export {};\n",
    "untyped/erased.ts": 'import type { Stats } from "node:fs";\n' + request,
    "unknown/package.json": "{\n",
    "unknown/main.ts": request,
    "unknown/main.jsx": request,
    "unknown/main.tsx": request,
    "unknown/factory.js": derived,
    "unknown/dep.cjs": "module.exports = 3;\n",
    "excluded/package.json": '{"type":"commonjs"}\n',
    "excluded/main.js": request,
    "excluded/dep.cjs": "module.exports = 4;\n",
    "factory.mjs": [
      'import { createRequire } from "node:module";',
      'const load = createRequire(import.meta.url); load("./dep.cjs");',
    ].join("\n"),
  };
  await writeSources(root, sources);
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([]);
  const requires = graph.relationships.filter(
    ({ kind }) => kind === "requires",
  );
  for (const [from_path, to] of [
    ["main.cjs", "dep.cjs"],
    ["main.cts", "dep.cjs"],
    ["untyped/main.js", "untyped/dep.cjs"],
    ["factory.mjs", "dep.cjs"],
  ])
    expect(requires).toContainEqual({
      from_path,
      to,
      kind: "requires",
      resolution: "internal",
      parse_state: "parsed",
    });
  for (const from_path of [
    "untyped/erased.ts",
    "unknown/main.ts",
    "unknown/main.jsx",
    "unknown/main.tsx",
    "unknown/factory.js",
    "excluded/main.js",
  ]) {
    expect(requires).toContainEqual({
      from_path,
      to: "./dep.cjs",
      kind: "requires",
      resolution: "unknown",
      parse_state: "partial",
    });
    expect(graph.entries).toContainEqual(
      expect.objectContaining({
        path: from_path,
        limitations: [expect.stringContaining("Module context is unknown")],
      }),
    );
  }
  expect(requires).toContainEqual({
    from_path: "unknown/factory.js",
    to: "node:module",
    kind: "requires",
    resolution: "unknown",
    parse_state: "partial",
  });
  expect(requires).toHaveLength(11);
  for (const path of [
    "main.js",
    "main.ts",
    "derived.js",
    "derived.mjs",
    "untyped/syntax.js",
  ])
    expect(requires.filter(({ from_path }) => from_path === path)).toEqual([]);
  expect(graph.entries).toContainEqual(
    expect.objectContaining({
      path: "derived.js",
      sha256: createHash("sha256").update(derived).digest("hex"),
      content_state: "hashed",
    }),
  );
});

it("preserves owned CommonJS factories through erased TypeScript syntax", async () => {
  const root = await createTestTempDirectory("rea-reference-ts-factory-");
  const source = [
    'import type { Stats } from "node:fs";',
    'const { createRequire } = require("node:module");',
    'const load = createRequire(__filename); load("./dep.cjs");',
  ].join("\n");
  await writeSources(root, {
    "package.json": '{"type":"module"}\n',
    "main.cts": source,
    "dep.cjs": "module.exports = 1;\n",
    "cjs/package.json": '{"type":"commonjs"}\n',
    "cjs/main.ts": source,
    "cjs/dep.cjs": "module.exports = 2;\n",
  });
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([]);
  expect(graph.relationships).toHaveLength(6);
  for (const [from_path, target] of [
    ["main.cts", "dep.cjs"],
    ["cjs/main.ts", "cjs/dep.cjs"],
  ] as const) {
    expect(graph.relationships).toContainEqual({
      from_path,
      to: "node:fs",
      kind: "imports",
      resolution: "external",
      parse_state: "parsed",
    });
    expect(graph.relationships).toContainEqual({
      from_path,
      to: "node:module",
      kind: "requires",
      resolution: "external",
      parse_state: "parsed",
    });
    expect(graph.relationships).toContainEqual({
      from_path,
      to: target,
      kind: "requires",
      resolution: "internal",
      parse_state: "parsed",
    });
  }
});

it("retains unknown bases when the selected root omits its package scope", async () => {
  const parent = await createTestTempDirectory(
    "rea-reference-unseen-authority-",
  );
  await writeSources(parent, {
    "package.json": '{"type":"module"}\n',
    "selected/main.js": 'require("./dep.cjs");\n',
    "selected/dep.cjs": "module.exports = 1;\n",
  });
  const graph = await referenceSourceGraph(join(parent, "selected"));
  expect(graph.parse_failures).toEqual([]);
  expect(graph.relationships).toEqual([
    {
      from_path: "main.js",
      to: "./dep.cjs",
      kind: "requires",
      resolution: "unknown",
      parse_state: "partial",
    },
  ]);
  expect(graph.entries.map(({ path }) => path)).toEqual(["dep.cjs", "main.js"]);
  expect(graph.limitations).toContainEqual(
    expect.stringContaining("Module context is unknown"),
  );
});

it("retains an unresolved dependency after a CommonJS filename alias write", async () => {
  const root = await createTestTempDirectory("rea-reference-wrapper-write-");
  const factory = 'const { createRequire } = require("node:module");';
  const load = 'const load = createRequire(__filename); load("./dep.cjs");';
  await writeSources(root, {
    "control.cjs": factory + load,
    "changed.cjs": factory + "arguments[3]='/elsewhere/entry.cjs';" + load,
    "dep.cjs": "module.exports = 1;",
  });
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([]);
  expect(graph.relationships).toContainEqual({
    from_path: "control.cjs",
    to: "dep.cjs",
    kind: "requires",
    resolution: "internal",
    parse_state: "parsed",
  });
  expect(
    graph.relationships.filter(
      ({ from_path, to }) =>
        from_path === "changed.cjs" && to.endsWith("dep.cjs"),
    ),
  ).toEqual([
    {
      from_path: "changed.cjs",
      to: "./dep.cjs",
      kind: "requires",
      resolution: "unknown",
      parse_state: "partial",
    },
  ]);
});

const requires = (
  from_path: string,
  to: string,
  resolution: "internal" | "unknown" = "internal",
) => ({
  from_path,
  to,
  kind: "requires",
  resolution,
  parse_state: resolution === "internal" ? "parsed" : "partial",
});

it("resolves a createRequire URL base and leaves alternate search paths unknown", async () => {
  const root = await createTestTempDirectory("rea-reference-require-base-");
  await writeSources(root, {
    "main.mjs": [
      'import { createRequire } from "node:module";',
      'const custom = createRequire(new URL("./sub/entry.cjs", import.meta.url));',
      'custom("./dep.cjs");',
      "const local = createRequire(import.meta.url);",
      'local("./dep.cjs");',
      'local.resolve("./alias-options.cjs", { paths: [] });',
    ].join("\n"),
    "main.cjs": [
      'require.resolve("./dep.cjs");',
      'require.resolve("./same-path.cjs", { paths: [__dirname] });',
      'require.resolve("./dep.cjs", { paths: [__dirname + "/sub"] });',
      'require.resolve("./dep.cjs", { paths: [] });',
      'function shadow(__dirname) { require.resolve("./shadow.cjs", { paths: [__dirname] }); }',
    ].join("\n"),
    "dep.cjs": "module.exports = 'root';\n",
    "same-path.cjs": "module.exports = 'same path';\n",
    "shadow.cjs": "module.exports = 'shadow';\n",
    "sub/dep.cjs": "module.exports = 'sub';\n",
    "sub/entry.cjs": "module.exports = {};\n",
  });
  const graph = await referenceSourceGraph(root);
  expect(graph.relationships).toEqual(
    expect.arrayContaining([
      requires("main.mjs", "sub/dep.cjs"),
      requires("main.mjs", "dep.cjs"),
      requires("main.mjs", "./alias-options.cjs", "unknown"),
      requires("main.cjs", "dep.cjs"),
      requires("main.cjs", "./dep.cjs", "unknown"),
      requires("main.cjs", "same-path.cjs"),
      requires("main.cjs", "./shadow.cjs", "unknown"),
    ]),
  );
  expect(
    graph.relationships.filter(({ from_path }) => from_path === "main.cjs"),
  ).toHaveLength(4);
});

it("retains optional and returned loaders without promoting local values", async () => {
  const root = await createTestTempDirectory("rea-reference-optional-loader-");
  const returned = "const load = (() => require)(); load('./dep.cjs');\n";
  await writeSources(root, {
    "null.cjs":
      'function load() { const require = null; require?.resolve("./dep.cjs"); }',
    "shadow.cjs": 'function load(require) { require?.resolve("./dep.cjs"); }',
    "dynamic.cjs": "require.resolve?.(getTarget());",
    "missing-wrapper.mjs": 'require?.resolve("./dep.cjs");',
    "deleted.cjs": 'delete require.resolve; require.resolve?.("./dep.cjs");',
    "later-write.cjs":
      'require?.resolve("./dep.cjs"); require.resolve = () => "other";',
    "own-directory.cjs":
      'require.resolve?.("./dep.cjs", { paths: [__dirname] });',
    "factory.mjs":
      'import { createRequire } from "node:module"; const local = createRequire(new URL("./sub/entry.cjs", import.meta.url)); local?.resolve("./dep.cjs");',
    "returned.cjs": returned,
    "returned.mjs": returned,
    "local.cjs": "const load = (() => () => ({}))(); load('./dep.cjs');\n",
    "mixed.cjs":
      "const load = (() => flag ? require : replacement)(); load('./dep.cjs');\n",
    "dep.cjs": 'throw new Error("Dependency must not execute");',
    "sub/dep.cjs": 'throw new Error("Nested dependency must not execute");',
    "sub/entry.cjs": "",
  });
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([]);
  expect(graph.relationships.filter(({ kind }) => kind === "requires")).toEqual(
    [
      requires("deleted.cjs", "./dep.cjs", "unknown"),
      requires("factory.mjs", "sub/dep.cjs"),
      requires("later-write.cjs", "dep.cjs"),
      requires("own-directory.cjs", "dep.cjs"),
      requires("returned.cjs", "dep.cjs"),
    ],
  );
});

it("retains CommonJS dependency edges beside cyclic aliases and dynamic imports", async () => {
  const root = await createTestTempDirectory("rea-reference-cyclic-imports-");
  await writeSources(root, {
    "cyclic.cjs": [
      "function probe(input, env) { var m; if (env.first) m = env.first.info;",
      ...Array.from(
        { length: 4 },
        (_, index) => `if (/case${index}/.test(input)) m = m[${index % 2}];`,
      ),
      "m[1] = input.length; return m; }",
      "module.exports = probe;",
      'const other = require.call(null, "./other.cjs");',
      'import("./lazy.cjs");',
    ].join("\n"),
    "other.cjs": "module.exports = {};",
    "lazy.cjs": "module.exports = {};",
  });
  const graph = await referenceSourceGraph(root);
  expect(graph.parse_failures).toEqual([]);
  expect(graph.relationships).toHaveLength(2);
  expect(graph.relationships).toEqual(
    expect.arrayContaining([
      requires("cyclic.cjs", "other.cjs"),
      { ...requires("cyclic.cjs", "lazy.cjs"), kind: "imports" },
    ]),
  );
});
