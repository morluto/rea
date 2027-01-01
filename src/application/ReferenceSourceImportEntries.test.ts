import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { parseReferenceSourceEntries } from "./ReferenceSourceImportEntries.js";
import {
  historicalSourceInventoryHasPartialFacts,
  historicalSourceIndexes,
} from "../domain/referenceSourceGraph.js";
import type { ReferenceSourceRead } from "../reference/ReferenceSourceReaderTypes.js";

const expectedInternalEdge = (
  fromPath: string,
  to: string,
  kind: "requires" | "imports",
) => ({
  from_path: fromPath,
  to,
  kind,
  resolution: "internal",
  parse_state: "parsed",
});

const sourceFile = (
  path: string,
  content: string,
): ReferenceSourceRead["entries"][number] => ({
  status: "read",
  kind: "file",
  path,
  bytes: Buffer.from(content),
  size: Buffer.byteLength(content),
});

const uncountedSourceRead = (
  entries: ReferenceSourceRead["entries"],
): ReferenceSourceRead => ({
  root: "/selected/source",
  bytesRead: 0,
  limitations: [],
  entries,
});

const readSourceFiles = (
  files: readonly (readonly [
    path: string,
    content: string,
    ...expectations: unknown[],
  ])[],
): ReferenceSourceRead => ({
  root: "/selected/source",
  entries: files.map(([path, content]) => sourceFile(path, content)),
  bytesRead: files.reduce(
    (sum, [, content]) => sum + Buffer.byteLength(content),
    0,
  ),
  limitations: [],
});

it("projects an unsupported non-regular entry as unknown kind instead of file", () => {
  const read: ReferenceSourceRead = {
    root: "/selected/source",
    entries: [
      {
        status: "failed",
        kind: "other",
        path: "src/pipe",
        code: "unsupported",
        message: "Entry is not a regular file",
        size: 0,
      },
    ],
    bytesRead: 0,
    limitations: [],
  };
  const parsed = parseReferenceSourceEntries(read, []);
  expect(parsed.entries).toContainEqual({
    path: "src/pipe",
    kind: "unknown",
    classifications: ["unknown"],
    limitations: [
      "Entry is not a regular file Exclude this entry or replace it with a regular file.",
    ],
  });
  expect(parsed.entries.some((entry) => entry.kind === "file")).toBe(false);
});

it("keeps a failed regular file as file kind", () => {
  const read: ReferenceSourceRead = {
    root: "/selected/source",
    entries: [
      {
        status: "failed",
        kind: "file",
        path: "src/broken.ts",
        code: "io",
        message: "Entry could not be read",
      },
    ],
    bytesRead: 0,
    limitations: [],
  };
  const parsed = parseReferenceSourceEntries(read, []);
  expect(parsed.entries).toContainEqual({
    path: "src/broken.ts",
    kind: "file",
    sha256: null,
    size: null,
    language: null,
    classifications: ["source"],
    content_state: "unreadable",
    limitations: [
      "Entry could not be read This file could not be read. Check its permissions, then try again.",
    ],
  });
});

it("keeps source entries when a module has an empty specifier", () => {
  const files = [
    ["main.mjs", 'import "";\n'],
    ["other.txt", "retained\n"],
  ] as const;
  const read = readSourceFiles(files);

  const parsed = parseReferenceSourceEntries(read, []);

  expect(parsed.entries.map(({ path }) => path)).toEqual([
    "main.mjs",
    "other.txt",
  ]);
  expect(parsed.relationships).toEqual([]);
  expect(parsed.limitations).toHaveLength(1);
  expect(parsed.limitations[0]).toContain("main.mjs");
  expect(parsed.limitations[0]).toMatch(/empty.*specifier/iu);
  expect(parsed.limitations[0]).toMatch(/not recorded.*relationship/iu);
});

it("resolves immediately invoked loaders from their proven source bases", () => {
  const files = [
    [
      "main.cjs",
      '(() => require)()("./dep.cjs"); (() => () => {})()("./local.cjs");',
    ],
    [
      "main.mjs",
      [
        'import {createRequire} from "node:module";',
        'createRequire(new URL("./sub/base.cjs", import.meta.url))("./dep.cjs");',
        'createRequire(new URL("./sub/base.cjs", import.meta.url)).call(null, "./member.cjs");',
      ].join("\n"),
    ],
    ["dep.cjs", ""],
    ["sub/dep.cjs", ""],
    ["member.cjs", ""],
    ["sub/member.cjs", ""],
  ] as const;
  const parsed = parseReferenceSourceEntries(readSourceFiles(files), []);
  expect(
    parsed.relationships.filter(({ kind }) => kind === "requires"),
  ).toEqual([
    expectedInternalEdge("main.cjs", "dep.cjs", "requires"),
    expectedInternalEdge("main.mjs", "sub/dep.cjs", "requires"),
  ]);
});

it.each([
  ["function load(name) { require(name); }", true],
  ["function load(args) { require.apply(null, args); }", true],
  ["function load(require, name) { require(name); }", false],
  ["require(7); require();", false],
] as const)(
  "reports unresolved CommonJS target coverage for %s",
  (source, partial) => {
    const bytes = Buffer.from(source);
    const parsed = parseReferenceSourceEntries(
      {
        root: "/selected/source",
        entries: [
          {
            status: "read",
            kind: "file",
            path: "main.cjs",
            bytes,
            size: bytes.length,
          },
        ],
        bytesRead: bytes.length,
        limitations: [],
      },
      [],
    );
    expect(parsed.relationships).toEqual([]);
    expect(
      historicalSourceInventoryHasPartialFacts({
        ...parsed,
        parse_failures: parsed.parseFailures,
        exclusions: [],
      }),
    ).toBe(partial);
    expect(parsed.entries[0]?.limitations).toEqual(parsed.limitations);
  },
);

it("retains Kotlin source identity and language across the inventory projection", () => {
  const files = [
    [
      "MainActivity.kt",
      "import android.app.Activity\nclass MainActivity : Activity()\n",
      ["source"],
      "Kotlin",
    ],
    ["task.kts", 'println("hello")\n', ["source"], "Kotlin"],
    [
      "build.gradle.kts",
      'plugins { kotlin("jvm") version "2.3.0" }\n',
      ["manifest", "source"],
      "Kotlin",
    ],
    ["MainActivity.kt.backup", "backup\n", ["unknown"], null],
    ["Legacy.java", "class Legacy {}\n", ["source"], "Java"],
  ] as const;
  const read = readSourceFiles(files);
  const parsed = parseReferenceSourceEntries(read, []);
  for (const [path, content, classifications, language] of files)
    expect(parsed.entries).toContainEqual({
      path,
      kind: "file",
      language,
      classifications,
      size: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
      content_state: "hashed",
      limitations: [],
    });
  expect(historicalSourceIndexes(parsed.entries)).toEqual({
    languages: ["Java", "Kotlin"],
    manifests: ["build.gradle.kts"],
  });
  expect(parsed.parseFailures).toEqual([]);
  expect(parsed.relationships).toEqual([]);
});

it("resolves declared package mains and index fallback from source-owned fields", () => {
  const files = [
    [
      "main.cjs",
      'require("./pkg");\nrequire("./dep");\nrequire("./fallback");\n',
    ],
    [
      "main.cts",
      'import dep = require("./typed");\n' +
        'require("./typed");\n' +
        'import data = require("./json-package");\n' +
        'require("./emitted.js");\n',
    ],
    ["pkg/package.json", '{"main":"actual.js"}\n'],
    ["pkg/actual.js", 'module.exports = "package main";\n'],
    ["fallback/package.json", "{}\n"],
    ["fallback/index.js", 'module.exports = "index";\n'],
    ["fallback/phantom.js", 'module.exports = "host decoy";\n'],
    ["dep.js", 'module.exports = "file";\n'],
    ["dep/index.ts", 'export const value = "index";\n'],
    ["typed.js", 'module.exports = "runtime file";\n'],
    ["typed/index.ts", 'export const value = "source index";\n'],
    ["json-package/package.json", '{"main":"data"}\n'],
    ["json-package/data.json", '{"value":"package main"}\n'],
    ["json-package/index.js", 'module.exports = "fallback index";\n'],
    ["emitted.ts", 'export const value = "source counterpart";\n'],
  ] as const;
  const read = readSourceFiles(files);

  const previous = Object.getOwnPropertyDescriptor(Object.prototype, "main");
  let parsed: ReturnType<typeof parseReferenceSourceEntries>;
  try {
    Object.defineProperty(Object.prototype, "main", {
      configurable: true,
      writable: true,
      value: "phantom.js",
    });
    parsed = parseReferenceSourceEntries(read, []);
  } finally {
    if (previous === undefined)
      Reflect.deleteProperty(Object.prototype, "main");
    else Object.defineProperty(Object.prototype, "main", previous);
  }

  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cjs", "fallback/index.js", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cjs", "pkg/actual.js", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cjs", "dep.js", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cts", "typed/index.ts", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cts", "typed.js", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cts", "json-package/data.json", "requires"),
  );
  expect(parsed.relationships).toContainEqual(
    expectedInternalEdge("main.cts", "emitted.ts", "requires"),
  );
});

it("matches package manifests by exact or unique canonical directory identity", () => {
  const composed = "caf\u00e9";
  const decomposed = "cafe\u0301";
  const composedTwin = "r\u00e9sum\u00e9";
  const decomposedTwin = "re\u0301sume\u0301";
  const files = [
    [
      "main.cjs",
      [composed, composedTwin, decomposedTwin]
        .map((name) => `require(${JSON.stringify(`./${name}`)});`)
        .join("\n"),
    ],
    [`${decomposed}/package.json`, '{"main":"unique.js"}\n'],
    [`${decomposed}/unique.js`, 'module.exports = "unique";\n'],
    [`${composed}/unique.js`, 'module.exports = "unrelated exact spelling";\n'],
    [`${composedTwin}/package.json`, '{"main":"exact-composed.js"}\n'],
    [`${composedTwin}/exact-composed.js`, 'module.exports = "composed";\n'],
    [`${decomposedTwin}/package.json`, '{"main":"exact-decomposed.js"}\n'],
    [
      `${decomposedTwin}/exact-decomposed.js`,
      'module.exports = "decomposed";\n',
    ],
  ] as const;
  const read = readSourceFiles(files);

  const parsed = parseReferenceSourceEntries(read, []);

  expect(parsed.relationships.map(({ to }) => to)).toEqual([
    `${decomposed}/unique.js`,
    `${composedTwin}/exact-composed.js`,
    `${decomposedTwin}/exact-decomposed.js`,
  ]);
});

it("resolves extensionless imports and requires to .mts and .cts files and directory indexes", () => {
  const files = [
    [
      "src/index.ts",
      'import "./esm";\nimport "./pkg-esm";\nimport cjs = require("./cjs");\nimport pkgCjs = require("./pkg-cjs");\n',
    ],
    ["src/esm.mts", "export const esm = 1;\n"],
    ["src/pkg-esm/index.mts", "export const pkgEsm = 2;\n"],
    ["src/cjs.cts", "module.exports = { cjs: 3 };\n"],
    ["src/pkg-cjs/index.cts", "module.exports = { pkgCjs: 4 };\n"],
  ] as const;
  const read = readSourceFiles(files);
  const parsed = parseReferenceSourceEntries(read, []);
  expect(parsed.relationships).toEqual(
    expect.arrayContaining([
      expectedInternalEdge("src/index.ts", "src/esm.mts", "imports"),
      expectedInternalEdge("src/index.ts", "src/pkg-esm/index.mts", "imports"),
      expectedInternalEdge("src/index.ts", "src/cjs.cts", "requires"),
      expectedInternalEdge("src/index.ts", "src/pkg-cjs/index.cts", "requires"),
    ]),
  );
});

it("resolves extensionless TypeScript imports to declaration files and directory indexes", () => {
  const read = readSourceFiles([
    [
      "src/main.ts",
      'import type { User } from "./types";\nimport type { Post } from "./api";\nimport type { Tag } from "./api/";\nimport type { Role } from "./user.model";\nimport theme from "./theme.css";\nimport type { Env } from "./.env";\nimport legacy = require("./legacy");\n',
    ],
    ["src/types.d.ts", "export interface User { id: string }\n"],
    ["src/api.d.ts", "export interface Post { id: string }\n"],
    ["src/api/index.d.ts", "export interface Tag { id: string }\n"],
    ["src/user.model.d.ts", "export type Role = 1;\n"],
    ["src/theme.d.css.ts", "declare const theme: 1;\nexport default theme;\n"],
    ["src/theme.css.d.ts", "declare const theme: 2;\nexport default theme;\n"],
    ["src/.d.env.ts", "export type Env = 1;\n"],
    ["src/.env.d.ts", "export type Env = 2;\n"],
    ["src/legacy.d.ts", "declare const legacy: 1;\nexport = legacy;\n"],
  ]);

  expect(parseReferenceSourceEntries(read, []).relationships).toEqual([
    expectedInternalEdge("src/main.ts", "src/types.d.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/api.d.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/api/index.d.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/user.model.d.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/theme.d.css.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/.d.env.ts", "imports"),
    expectedInternalEdge("src/main.ts", "src/legacy.d.ts", "requires"),
  ]);
});

it("uses a declaration file only when a TypeScript import has no runtime target", () => {
  const read = readSourceFiles([
    [
      "main.ts",
      'import "./source";\nimport "./runtime";\nimport "./pkg";\nimport "./typed";\nimport type { Api } from "./declared";\nimport "./explicit.mts";\n',
    ],
    ["loader.cts", 'require("./types");\n'],
    ["main.js", 'import "./types";\n'],
    ["source.ts", "export const value = 1;\n"],
    ["source.d.ts", "export declare const value: number;\n"],
    ["runtime.js", "export const value = 1;\n"],
    ["runtime.d.ts", "export declare const value: number;\n"],
    ["pkg/package.json", '{"main":"lib.js"}\n'],
    ["pkg/lib.js", "module.exports = 1;\n"],
    ["typed/package.json", '{"main":"lib.js"}\n'],
    ["typed/lib.js", "module.exports = 1;\n"],
    ["typed/index.d.ts", "export declare const value: 1;\n"],
    ["declared/package.json", '{"types":"public.d.ts"}\n'],
    ["declared/public.d.ts", "export interface Api { id: string }\n"],
    ["declared/index.d.ts", "export interface Internal { id: string }\n"],
    ["explicit.d.mts", "export declare const value: number;\n"],
    ["explicit.mts.d.ts", "export declare const value: string;\n"],
    ["types.d.ts", "export interface User { id: string }\n"],
  ]);

  expect(
    parseReferenceSourceEntries(read, [
      {
        path: "pkg/index.d.ts",
        entry_kind: "file",
        reason: "caller-excluded",
        pattern: "pkg/index.d.ts",
      },
    ]).relationships.map(({ from_path, to, resolution }) => [
      from_path,
      to,
      resolution,
    ]),
  ).toEqual([
    ["main.ts", "source.ts", "internal"],
    ["main.ts", "runtime.js", "internal"],
    ["main.ts", "pkg/lib.js", "internal"],
    ["main.ts", "typed/lib.js", "internal"],
    ["main.ts", "declared", "unresolved"],
    ["main.ts", "explicit.mts", "unresolved"],
    ["loader.cts", "types", "unresolved"],
    ["main.js", "types", "unresolved"],
  ]);
});

it("does not infer missing candidates or manifests from partial directory enumeration", () => {
  const read: ReferenceSourceRead = uncountedSourceRead([
    sourceFile("package.json", '{"type":"commonjs"}'),
    sourceFile(
      "main.cjs",
      'require("./pkg"); require("./other"); require("./exact.js");',
    ),
    sourceFile("pkg/index.js", "module.exports = 1;"),
    sourceFile("other/index.js", "module.exports = 1;"),
    sourceFile("exact.js", "module.exports = 1;"),
    sourceFile("pkg/source.js", 'require("../exact.js");'),
    {
      status: "failed",
      kind: "directory",
      path: "pkg",
      code: "io",
      message: "Partial enumeration",
    },
    { status: "read", kind: "directory", path: "other" },
  ]);
  const parsed = parseReferenceSourceEntries(read, []);
  expect(
    parsed.relationships.filter(({ from_path }) => from_path === "main.cjs"),
  ).toEqual([
    expect.objectContaining({ to: "pkg", resolution: "unresolved" }),
    expect.objectContaining({ to: "other/index.js", resolution: "internal" }),
    expect.objectContaining({ to: "exact.js", resolution: "internal" }),
  ]);
  expect(
    parsed.relationships.filter(
      ({ from_path }) => from_path === "pkg/source.js",
    ),
  ).not.toContainEqual(expect.objectContaining({ resolution: "internal" }));
  const partialRoot = parseReferenceSourceEntries(
    { ...read, rootFailure: { code: "io", message: "Partial root" } },
    [],
  );
  expect(
    partialRoot.relationships.find(
      ({ from_path, to }) =>
        from_path === "main.cjs" && to === "other/index.js",
    ),
  ).toBeUndefined();
  expect(partialRoot.relationships).toContainEqual(
    expect.objectContaining({
      from_path: "main.cjs",
      to: "exact.js",
      resolution: "internal",
    }),
  );
});

it.each(["failed", "excluded"] as const)(
  "keeps higher priority %s candidates unknown",
  (state) => {
    const files = [
      ["main.cjs", 'require("./pkg"); require("./pkg/index.js");'],
      ["pkg/index.js", "module.exports = 1;"],
    ] as const;
    const read: ReferenceSourceRead = uncountedSourceRead([
      ...files.map(([path, content]) => sourceFile(path, content)),
      ...(state === "failed"
        ? [
            {
              status: "failed" as const,
              kind: "file" as const,
              path: "pkg.js",
              code: "io" as const,
              message: "Unreadable",
            },
          ]
        : []),
    ]);
    const parsed = parseReferenceSourceEntries(
      read,
      state === "excluded"
        ? [
            {
              path: "pkg.js",
              entry_kind: "file",
              reason: "caller-excluded",
              pattern: "pkg.js",
            },
          ]
        : [],
    );
    expect(parsed.relationships).toEqual([
      expect.objectContaining({ to: "pkg", resolution: "unresolved" }),
      expect.objectContaining({ to: "pkg/index.js", resolution: "internal" }),
    ]);
  },
);

it("retains observed manifests and closer completed scopes inside a partial inventory", () => {
  const files = [
    ["main.cjs", 'require("./pkg");'],
    ["pkg/package.json", '{"main":"entry.js","type":"commonjs"}'],
    ["pkg/entry.js", 'require("./known.js");'],
    ["pkg/known.js", "module.exports = 1;"],
    ["complete/source.js", 'require("./known.js");'],
    ["complete/known.js", "module.exports = 1;"],
    ["complete/package.json", '{"type":"commonjs"}'],
  ] as const;
  const parsed = parseReferenceSourceEntries(
    uncountedSourceRead([
      ...files.map(([path, content]) => sourceFile(path, content)),
      {
        status: "failed",
        kind: "directory",
        path: "pkg",
        code: "io",
        message: "Partial enumeration",
      },
      { status: "read", kind: "directory", path: "complete" },
    ]),
    [],
  );
  expect(parsed.relationships).toEqual([
    expect.objectContaining({
      from_path: "main.cjs",
      to: "pkg/entry.js",
      resolution: "internal",
    }),
    expect.objectContaining({
      from_path: "pkg/entry.js",
      to: "pkg/known.js",
      resolution: "internal",
    }),
    expect.objectContaining({
      from_path: "complete/source.js",
      to: "complete/known.js",
      resolution: "internal",
    }),
  ]);
});

it("keeps ambiguous directory coverage unknown while honoring exact directory identity", () => {
  const first = "a\u0301\u0323";
  const second = "a\u0323\u0301";
  const ambiguous = "\u1ea1\u0301";
  const files = [
    ["main.cjs", `require("./${ambiguous}/dep"); require("./${second}/dep");`],
    [`${ambiguous}/dep.js`, "module.exports = 1;"],
    [`${second}/dep.js`, "module.exports = 2;"],
  ] as const;
  const parsed = parseReferenceSourceEntries(
    uncountedSourceRead([
      ...files.map(([path, content]) => sourceFile(path, content)),
      {
        status: "failed",
        kind: "directory",
        path: first,
        code: "io",
        message: "Partial enumeration",
      },
      { status: "read", kind: "directory", path: second },
    ]),
    [],
  );
  expect(parsed.relationships).toEqual([
    expect.objectContaining({
      to: `${ambiguous}/dep`,
      resolution: "unresolved",
    }),
    expect.objectContaining({ to: `${second}/dep.js`, resolution: "internal" }),
  ]);
});

it("does not skip an ambiguous higher priority file for an observed extension fallback", () => {
  const first = "a\u0301\u0323";
  const second = "a\u0323\u0301";
  const ambiguous = "\u1ea1\u0301";
  const files = [
    ["main.cjs", `require("./${ambiguous}"); require("./${first}");`],
    [first, "module.exports = 1;"],
    [second, "module.exports = 2;"],
    [`${ambiguous}.js`, "module.exports = 3;"],
  ] as const;
  const parsed = parseReferenceSourceEntries(
    uncountedSourceRead(
      files.map(([path, content]) => sourceFile(path, content)),
    ),
    [],
  );
  expect(parsed.relationships).toEqual([
    expect.objectContaining({ to: ambiguous, resolution: "unresolved" }),
    expect.objectContaining({ to: first, resolution: "internal" }),
  ]);
});

it("prefers a later exact filename over an earlier unique canonical candidate", () => {
  const composed = "caf\u00e9";
  const decomposed = "cafe\u0301";
  const files = [
    ["main.cjs", `require("./${composed}");`],
    [decomposed, "module.exports = 1;"],
    [`${composed}.js`, "module.exports = 2;"],
  ] as const;
  const parsed = parseReferenceSourceEntries(
    uncountedSourceRead(
      files.map(([path, content]) => sourceFile(path, content)),
    ),
    [],
  );
  expect(parsed.relationships).toEqual([
    expect.objectContaining({ to: `${composed}.js`, resolution: "internal" }),
  ]);
});

it("retains a missing target's directory requirement when rebasing from the inventory root", () => {
  const read: ReferenceSourceRead = {
    root: "/selected",
    entries: [
      {
        status: "read",
        kind: "symlink",
        path: "nested/link",
        target: "sub/missing/",
        targetState: "missing",
      },
    ],
    bytesRead: 0,
    limitations: [],
  };
  expect(parseReferenceSourceEntries(read, []).entries).toContainEqual(
    expect.objectContaining({
      path: "nested/link",
      target: "../sub/missing/",
      target_state: "missing",
    }),
  );
});
