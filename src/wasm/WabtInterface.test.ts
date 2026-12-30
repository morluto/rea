import { expect, it } from "vitest";
import { parseWabtWat } from "./WabtWat.js";

it("resolves imported index spaces and decoded escaped names without depending on body/type numbering", () => {
  const imported = String.raw`(import "a\22b" "\ef\bb\bf\00\0a" (func (;0;) (type 0)))`;
  const exported = '(export "" (func 1))';
  const report = parseWabtWat(`(module
    (type (;0;) (func (param i32) (result i64)))
    ${imported}
    (func (;1;) (type 0) (param i32) (result i64) local.get 0 i64.extend_i32_s)
    ${exported})`);
  expect(report.imports).toEqual([imported]);
  expect(report.exports).toEqual([exported]);
  expect(report.interface.entries).toMatchObject([
    {
      direction: "import",
      module: 'a"b',
      name: "\ufeff\0\n",
      index: 0,
      signature: { kind: "func", params: ["i32"], results: ["i64"] },
    },
    {
      direction: "export",
      name: "",
      index: 1,
      signature: { kind: "func", params: ["i32"], results: ["i64"] },
    },
  ]);
});

it("retains exact memory/table/global/tag declarations and keeps unsupported references unknown", () => {
  const report = parseWabtWat(`(module
    (type (func (param i32)))
    (type (struct (field i32)))
    (import "env" "table" (table 1 3 funcref))
    (memory i64 2 4 shared)
    (global (mut i64) (i64.const 1))
    (tag (type 0))
    (func (type 0))
    (func (param (ref null 1)))
    (export "memory" (memory 0)) (export "global" (global 0))
    (export "tag" (tag 0)) (export "gc" (func 1)))`).interface;
  expect(report.entries.map((e) => e.signature)).toEqual([
    {
      kind: "table",
      element: "funcref",
      address_type: "i32",
      minimum: "1",
      maximum: "3",
      shared: false,
    },
    {
      kind: "memory",
      page_size: "65536",
      address_type: "i64",
      minimum: "2",
      maximum: "4",
      shared: true,
    },
    { kind: "global", value_type: "i64", mutable: true },
    { kind: "tag", params: ["i32"], results: [] },
    null,
  ]);
  expect(report.entries[4]?.issue).toBeTruthy();
});

it("does not bind recursive-type index spaces by guessing their cardinality", () => {
  const report = parseWabtWat(
    `(module (rec (type (struct)) (type (func))) (func (type 1)) (export "f" (func 0)))`,
  ).interface;
  expect(report.entries).toMatchObject([
    { name: "f", signature: null, issue: expect.any(String) },
  ]);
});

it.each(["\t", "\n", " (; outer (; nested ;) ;) "])(
  "uses parsed group heads for type uses and mutable globals with %j separators",
  (separator) => {
    const imported = `(import "env" "f" (func (${separator}type${separator}$signature)))`;
    const global = `(global $g (${separator}mut${separator}i64) (i64.const 1))`;
    const result = parseWabtWat(`(module
      (type $signature (func (param i32) (result i64)))
      ${imported}
      (func (${separator}type${separator}99))
      ${global}
      (tag (${separator}type${separator}$signature))
      (export "unknown" (func 1))
      (export "global" (global $g))
      (export "tag" (tag 0)))`);
    expect(result.imports).toEqual([imported]);
    expect(result.interface.state).toBe("complete");
    expect(result.interface.entries).toMatchObject([
      {
        name: "f",
        signature: { kind: "func", params: ["i32"], results: ["i64"] },
        wat_form: imported,
        issue: null,
      },
      { name: "unknown", index: 1, signature: null, issue: expect.any(String) },
      {
        name: "global",
        signature: { kind: "global", value_type: "i64", mutable: true },
        issue: null,
      },
      {
        name: "tag",
        signature: { kind: "tag", params: ["i32"], results: ["i64"] },
        issue: null,
      },
    ]);
  },
);

it("preserves custom memory page sizes and treats unadmitted nested declarations as unknown", () => {
  const custom = parseWabtWat(
    '(module (memory 1 2 (pagesize 1)) (export "m" (memory 0)))',
  ).interface;
  expect(custom.entries[0]?.signature).toMatchObject({
    kind: "memory",
    page_size: "1",
  });
  const unknown = parseWabtWat(
    String.raw`(module (memory 1 (future-proposal "ignored\ff")) (export "m" (memory 0)))`,
  ).interface;
  expect(unknown.entries).toMatchObject([
    { name: "m", signature: null, issue: expect.stringMatching(/\S/u) },
  ]);
});

it("recovers typed name expansion with a larger selected interface allowance", () => {
  const name = "x".repeat(500);
  const wat = `(module (import "${name}" "f" (func)))`;
  expect(parseWabtWat(wat, 1024).interface).toMatchObject({
    state: "partial",
    entries: [],
    issues: expect.arrayContaining([
      expect.stringContaining("max_interface_bytes"),
    ]),
  });
  expect(parseWabtWat(wat, 8192).interface).toMatchObject({
    state: "complete",
    entries: [{ direction: "import", module: name, name: "f" }],
    issues: [],
  });
});

it("charges shared type signatures at every retained occurrence and preserves bounded partial facts", () => {
  const params = Array(64).fill("i32").join(" ");
  const exports = Array.from(
    { length: 100 },
    (_, i) => `(export "f${i}" (func 0))`,
  ).join(" ");
  const report = parseWabtWat(
    `(module (type (func (param ${params}))) (import "e" "f" (func (type 0))) ${exports})`,
    16384,
  ).interface;
  expect(report.state).toBe("partial");
  expect(report.entries.length).toBeGreaterThan(1);
  expect(report.entries.length).toBeLessThan(101);
  expect(report.entries[0]?.signature).toMatchObject({
    kind: "func",
    params: expect.any(Array),
  });
  expect(Buffer.byteLength(JSON.stringify(report))).toBeLessThan(16384);
});

it("keeps collided labels unknown in each index space and preserves numeric and unique identities", () => {
  const report = parseWabtWat(`(module
    (type $duplicate (func (param i32)))
    (type $duplicate (func (param i64)))
    (import "env" "first" (func $same (type 0)))
    (func $same (type 1))
    (func $unique (type $duplicate))
    (export "collided" (func $same))
    (export "numeric" (func 1))
    (export "ambiguous-type" (func $unique))
    (export "imported" (func 0)))`).interface;
  expect(report.entries.find((e) => e.name === "collided")).toMatchObject({
    index: null,
    signature: null,
  });
  expect(report.entries.find((e) => e.name === "numeric")).toMatchObject({
    index: 1,
    signature: { kind: "func", params: ["i64"] },
    issue: null,
  });
  expect(report.entries.find((e) => e.name === "ambiguous-type")).toMatchObject(
    { index: 2, signature: null },
  );
  expect(report.entries.find((e) => e.name === "imported")).toMatchObject({
    index: 0,
    signature: { params: ["i32"] },
  });
  expect(report.issues).toEqual([
    expect.stringContaining("type index space"),
    expect.stringContaining("func index space"),
  ]);
});

it.each(["\n", "\r", "\r\n"])(
  "shares comment framing across module and nested interface declarations with %j newlines",
  (newline) => {
    const source = `(module
    (type (func
      (param (; unmatched ) and quote " (; nested ;) ;) i32)
      ;; unmatched ( and quote "
      (result i64)))
    (import "env" "f" (func (type 0)))
    (export "f" (func 0))) ;; trailing comment without newline`;
    const result = parseWabtWat(source.replaceAll("\n", newline));
    expect(result.imports).toEqual(['(import "env" "f" (func (type 0)))']);
    expect(result.exports).toEqual(['(export "f" (func 0))']);
    expect(result.interface.entries).toMatchObject([
      {
        name: "f",
        signature: { kind: "func", params: ["i32"], results: ["i64"] },
      },
      {
        name: "f",
        signature: { kind: "func", params: ["i32"], results: ["i64"] },
      },
    ]);
  },
);

it("rejects unfinished nested comments rather than projecting a truncated interface", () => {
  for (const source of [
    "(module (type (func (param (; unfinished ) i32))))",
    "(module) (; outer (; inner ;) still open",
  ])
    expect(() => parseWabtWat(source)).toThrow(
      expect.objectContaining({
        _tag: "WabtAdmissionError",
        code: "incomplete_comment",
      }),
    );
});

it("rejects a second module after a CR-terminated line comment", () => {
  expect(() => parseWabtWat("(module) ;; comment\r(module)")).toThrow(
    expect.objectContaining({
      _tag: "WabtAdmissionError",
      code: "unexpected_second_module",
    }),
  );
});

it("resolves repeated typed signatures across many functions while stopping at bodies", () => {
  const functions = Array.from(
    { length: 200 },
    (_, i) =>
      `(func $f${i} (type $sig) (local i32 i64) local.get 0 i64.extend_i32_s)`,
  ).join("\n");
  const exports = Array.from(
    { length: 200 },
    (_, i) => `(export "e${i}" (func $f${i}))`,
  ).join("\n");
  const report = parseWabtWat(`(module
    (type $sig (func\u00a0(param i32) (result i64)))
    (import "env" "imp" (func (type $sig)))
    ${functions}
    ${exports})`).interface;
  expect(report.state).toBe("complete");
  expect(report.entries).toHaveLength(201);
  expect(report.entries[0]?.signature).toEqual({
    kind: "func",
    params: ["i32"],
    results: ["i64"],
  });
  expect(report.entries[200]?.signature).toEqual({
    kind: "func",
    params: ["i32"],
    results: ["i64"],
  });
});

it("enforces tight interface budgets", () => {
  const manyFunctions = Array.from(
    { length: 50 },
    (_, i) =>
      `(func $f${i} (param i32) (result i64)) (export "e${i}" (func $f${i}))`,
  ).join("\n");
  const budgeted = parseWabtWat(`(module ${manyFunctions})`, 512).interface;
  expect(budgeted.state).toBe("partial");
  expect(budgeted.entries.length).toBeLessThan(50);
  expect(
    budgeted.issues.some((issue) =>
      issue.includes("Pass a larger max_interface_bytes"),
    ),
  ).toBe(true);
});

it("keeps compact definitions in the function index space", () => {
  const compact = parseWabtWat(
    '(module (func) (func (param i32)) (func (param i64)) (export "f" (func 1)))',
  );
  expect(compact.interface.state).toBe("complete");
  expect(compact.interface.entries).toHaveLength(1);
  expect(compact.interface.entries[0]).toMatchObject({
    name: "f",
    signature: { kind: "func", params: ["i32"], results: [] },
    issue: null,
  });
});

it("recognizes adjacent module fields and quoted names", () => {
  const adjacentString = parseWabtWat(
    '(module(import"env""g"(func (param i32))) (export"h"(func 0)))',
  );
  expect(adjacentString.imports).toHaveLength(1);
  expect(adjacentString.exports).toHaveLength(1);
  expect(adjacentString.interface.entries).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        direction: "import",
        module: "env",
        name: "g",
        signature: { kind: "func", params: ["i32"], results: [] },
      }),
      expect.objectContaining({
        direction: "export",
        name: "h",
        signature: { kind: "func", params: ["i32"], results: [] },
      }),
    ]),
  );
});

it("keeps the type index space unknown for a recursive group with leading comments", () => {
  const commentedRec = parseWabtWat(
    '(module ( (; comment ;) rec (type (struct)) (type (func))) (type (func (param i32))) (func $f (type 0)) (export "f" (func $f)))',
  );
  expect(commentedRec.interface.state).toBe("complete");
  expect(commentedRec.interface.entries[0]).toMatchObject({
    name: "f",
    signature: null,
    issue: expect.any(String),
  });
});

it("reads comments before custom names and payloads", () => {
  const commentedCustom = parseWabtWat(
    '(module ( (; c ;) @custom"name"(; c ;) "\\00\\04\\03mod"))',
  );
  expect(commentedCustom.customSectionNames).toEqual(["name"]);
  expect(commentedCustom.debugModuleNames).toEqual(["mod"]);
  expect(commentedCustom.debugNameMetadata).toBe("complete");
});

it("accepts comments at both module and field boundaries", () => {
  const form = '( ;; label\n export;; name\r"f"(func 0))';
  const result = parseWabtWat(`( (; outer ;) module(; inner ;)(func)${form})`);
  expect(result.exports).toEqual([form]);
  expect(result.interface.entries[0]).toMatchObject({
    name: "f",
    wat_form: form,
    signature: { kind: "func", params: [], results: [] },
  });
});

it.each(["(modulex (func))", '(module"bad")', "module (func)"])(
  "rejects a different module prefix in %s",
  (value) => {
    expect(() => parseWabtWat(value)).toThrow(
      expect.objectContaining({ code: "unsupported_module_prefix" }),
    );
  },
);
