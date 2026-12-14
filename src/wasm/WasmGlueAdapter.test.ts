import { expect, it } from "vitest";
import { associateWasmGlue } from "./WasmGlueAdapter.js";

it("keeps exact local, ambiguous URL, computed and unparseable glue distinct", () => {
  const candidates = ["/app/module.wasm", "/other/module.wasm"];
  const result = associateWasmGlue(
    'fetch("./module.wasm"); new URL("https://example.com/module.wasm?x=1", import.meta.url); fetch(`module.wasm`); fetch(name + ".wasm");',
    "/app/glue.js",
    candidates,
  );
  expect(result.parse_status).toBe("complete");
  expect(result.references).toMatchObject([
    {
      value: "./module.wasm",
      association: "local-path-candidate",
      candidate_paths: ["/app/module.wasm"],
    },
    {
      value: "https://example.com/module.wasm?x=1",
      association: "basename-candidates",
      candidate_paths: candidates,
    },
    { value: "module.wasm", association: "local-path-candidate" },
    { value: ".wasm", association: "unresolved" },
  ]);
  expect(associateWasmGlue("function (", "/glue.js", candidates)).toEqual({
    parse_status: "failed",
    references: [],
  });
});

it("retains .wasm references in glue whose conditional arrows only parse as JavaScript", () => {
  const candidates = ["/app/module.wasm"];
  const conditional = associateWasmGlue(
    'const pick=n===0?H=>({start:H.startY}):H=>({start:H.startX});\nfetch("./module.wasm");\n',
    "/app/glue.js",
    candidates,
  );
  expect(conditional.parse_status).toBe("complete");
  expect(conditional.references).toMatchObject([
    {
      value: "./module.wasm",
      line: 2,
      column: 6,
      candidate_paths: candidates,
      association: "local-path-candidate",
      evidence_kind: "static-literal",
    },
  ]);

  expect(
    associateWasmGlue('fetch("./module.wasm");\n', "/app/glue.js", candidates)
      .references,
  ).toMatchObject([
    {
      value: "./module.wasm",
      line: 1,
      column: 6,
      association: "local-path-candidate",
    },
  ]);
});

it("retains directive literals and matches their cooked escaped path", () => {
  const candidates = ["/app/module.wasm"];
  const directive = associateWasmGlue(
    '"module.wasm";\n',
    "/app/glue.js",
    candidates,
  );
  expect(directive.references).toMatchObject([
    {
      value: "module.wasm",
      line: 1,
      column: 0,
      candidate_paths: candidates,
      association: "local-path-candidate",
      evidence_kind: "static-literal",
    },
  ]);

  const escaped = String.raw`"mod\u0075le\x2ewasm";`;
  expect(
    associateWasmGlue(escaped, "/app/glue.js", candidates).references,
  ).toMatchObject([
    {
      value: "module.wasm",
      line: 1,
      column: 0,
      candidate_paths: candidates,
      association: "local-path-candidate",
      evidence_kind: "static-literal",
    },
  ]);
  expect(
    associateWasmGlue(`;${escaped}`, "/app/glue.js", candidates).references,
  ).toMatchObject([
    {
      value: "module.wasm",
      line: 1,
      column: 1,
      candidate_paths: candidates,
      association: "local-path-candidate",
      evidence_kind: "static-literal",
    },
  ]);
});

it.each([
  ["\n", 2],
  ["\r", 2],
  ["\r\n", 2],
  ["\u2028", 3],
  ["\u2029", 3],
] as const)(
  "keeps query and fragment line breaks outside the .wasm path check: %j",
  (separator, fragmentLine) => {
    const path = "https://example.invalid/module.wasm";
    const candidates = ["/artifacts/module.wasm", "/other/module.wasm"];
    const query = `${path}?query=a${separator}b`;
    const fragment = `${path}#fragment=a${separator}b`;
    const source = [query, fragment, path + separator]
      .map((value) => `fetch(${JSON.stringify(value)});`)
      .join("\n");
    const result = associateWasmGlue(source, "/artifacts/glue.js", candidates);
    expect(result).toEqual({
      parse_status: "complete",
      references: [
        { value: query, line: 1 },
        { value: fragment, line: fragmentLine },
      ].map((reference) => ({
        ...reference,
        column: 6,
        candidate_paths: candidates,
        association: "basename-candidates",
        evidence_kind: "static-literal",
      })),
    });
  },
);

it("tests long multi-line glue literals for a .wasm suffix in linear time", () => {
  const value = `${".wasm#".repeat(32_000)}\nend`;
  const started = performance.now();
  const result = associateWasmGlue(
    `const s = ${JSON.stringify(value)};`,
    "/glue.js",
    [],
  );
  expect(result.parse_status).toBe("complete");
  expect(result.references).toHaveLength(1);
  expect(result.references[0]?.value).toBe(value);
  const negative = `${".wasm!".repeat(32_000)}\nend`;
  expect(
    associateWasmGlue(`const s = ${JSON.stringify(negative)};`, "/glue.js", []),
  ).toEqual({ parse_status: "complete", references: [] });
  expect(performance.now() - started).toBeLessThan(1_000);
  expect(
    associateWasmGlue("const s = `first\nmodule.wasm?v=1`;", "/glue.js", [])
      .references,
  ).toMatchObject([{ value: "first\nmodule.wasm?v=1", line: 1 }]);
});

it.each([
  'import source module from "./module.wasm";',
  'const module = await import.source("./module.wasm");',
  'import * as module from "./module.wasm";',
  'const module = await import("./module.wasm");',
])("retains source-phase and ordinary WASM import literals: %s", (source) => {
  const offset = source.indexOf('"./module.wasm"');
  expect(
    associateWasmGlue(source, "/app/glue.mjs", ["/app/module.wasm"]),
  ).toEqual({
    parse_status: "complete",
    references: [
      {
        value: "./module.wasm",
        line: 1,
        column: offset,
        candidate_paths: ["/app/module.wasm"],
        association: "local-path-candidate",
        evidence_kind: "static-literal",
      },
    ],
  });
});

it("matches indexed glue references case-sensitively against local candidates", () => {
  const candidates = ["/app/a.wasm", "/other/a.wasm", "/other/b.wasm"];
  const glue = associateWasmGlue(
    'fetch("A.WASM#frag"); fetch("./a.wasm"); fetch("https://cdn.example/b.WASM?q=1");',
    "/app/glue.js",
    candidates,
  );
  expect(glue.references).toMatchObject([
    {
      value: "A.WASM#frag",
      association: "unresolved",
      candidate_paths: [],
    },
    {
      value: "./a.wasm",
      association: "local-path-candidate",
      candidate_paths: ["/app/a.wasm"],
    },
    {
      value: "https://cdn.example/b.WASM?q=1",
      association: "unresolved",
      candidate_paths: [],
    },
  ]);
  const upperGlue = associateWasmGlue(
    'fetch("./A.WASM"); fetch("https://cdn.example/a.wasm?q=1");',
    "/app/glue.js",
    ["/app/A.WASM", "/other/a.wasm"],
  );
  expect(upperGlue.references).toMatchObject([
    {
      value: "./A.WASM",
      association: "local-path-candidate",
      candidate_paths: ["/app/A.WASM"],
    },
    {
      value: "https://cdn.example/a.wasm?q=1",
      association: "basename-candidates",
      candidate_paths: ["/other/a.wasm"],
    },
  ]);

  const decorated = associateWasmGlue(
    'class C { m(@dec("./a.wasm") x) {} }',
    "/app/glue.js",
    ["/app/a.wasm"],
  );
  expect(decorated.parse_status).toBe("complete");
  expect(decorated.references).toMatchObject([
    {
      value: "./a.wasm",
      association: "local-path-candidate",
      candidate_paths: ["/app/a.wasm"],
    },
  ]);
});
