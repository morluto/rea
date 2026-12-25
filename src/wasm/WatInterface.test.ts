import { expect, it } from "vitest";
import { parseWatInterface } from "./WatInterface.js";
import { parseWatModule } from "./WatModule.js";

it("resolves imported index spaces and decoded escaped names without depending on body/type numbering", () => {
  const imported = String.raw`(import "a\22b" "\ef\bb\bf\00\0a" (func (;0;) (type 0)))`;
  const exported = '(export "" (func 1))';
  const report = parseWatModule(`(module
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
  const report = parseWatModule(`(module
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

it("gives every recursion group member its own type index and label", () => {
  const report = parseWatModule(`(module
    (type (func (param i32)))
    (rec
      (type $node (sub (struct (field (ref null $leaf)))))
      (type $leaf (sub final $node (struct (field (ref null $leaf)) (field i8))))
      (type $visit (func (param f32) (result i64))))
    (rec)
    (type $open (sub (func (param f64))))
    (type $closed (sub final $open (func (param f64))))
    (type (func (result v128)))
    (func (type 0)) (func (type $visit)) (func (type 3)) (func (type $open))
    (func (type 5)) (func (type 6)) (func (type $leaf)) (func (type 7))
    ${Array.from({ length: 8 }, (_, i) => `(export "f${String(i)}" (func ${String(i)}))`).join(" ")})`);
  const signature = (params: string[], results: string[] = []) => ({
    kind: "func",
    params,
    results,
  });
  expect(report.interface.entries.map((entry) => entry.signature)).toEqual([
    signature(["i32"]),
    signature(["f32"], ["i64"]),
    signature(["f32"], ["i64"]),
    signature(["f64"]),
    signature(["f64"]),
    signature([], ["v128"]),
    null,
    null,
  ]);
});

it.each([
  "(rec (type (struct)) (unexpected) (type (func)))",
  "(rec (type (struct)) unexpected (type (func)))",
])(
  "leaves type uses unknown when a recursion group has another member: %s",
  (group) => {
    const report = parseWatModule(
      `(module ${group} (type (func)) (func (type 1)) (export "f" (func 0)))`,
    ).interface;
    expect(report.entries).toMatchObject([
      { name: "f", signature: null, issue: expect.any(String) },
    ]);
  },
);

it("skips the name annotations print adds to definitions with empty or repeated names", () => {
  const report = parseWatModule(String.raw`(module
    (type $"#type0 " (@name "") (;0;) (func (param i32)))
    (rec (type $"#type1 " (@name ")") (;1;) (func (result i64))))
    (import "e" "global" (global $"#global0 " (@name "") (;0;) (mut anyref)))
    (import "e" "memory" (memory $"#memory0 " (@name "") (;0;) 1))
    (func $"#func0 " (@name "") (;0;) (type $"#type0 ") (param i32))
    (func (@name "") (;1;) (type $"#type1 ") (result i64) unreachable)
    (export "f" (func $"#func0 ")) (export "g" (func 1)))`);
  expect(report.interface.entries.map((entry) => entry.signature)).toEqual([
    { kind: "global", value_type: "anyref", mutable: true },
    {
      kind: "memory",
      page_size: "65536",
      address_type: "i32",
      minimum: "1",
      maximum: null,
      shared: false,
    },
    { kind: "func", params: ["i32"], results: [] },
    { kind: "func", params: [], results: ["i64"] },
  ]);
});

it("records abstract references in one spelling and leaves a module's own types unknown", () => {
  const imported = (type: string) =>
    parseWatModule(`(module
      (type $own (struct))
      (import "e" "func" (func (param ${type}) (result ${type})))
      (import "e" "global" (global (mut ${type})))
      (import "e" "constant" (global ${type}))
      (import "e" "table" (table 1 3 ${type})))`).interface.entries;
  for (const [type, expected] of [
    ["(ref null any)", "anyref"],
    ["(ref null (; note ;) extern)", "externref"],
    ["(ref  extern)", "(ref extern)"],
    ["i31ref", "i31ref"],
    ["(ref null noexn)", "nullexnref"],
    ["(ref struct)", "(ref struct)"],
  ] as const) {
    const entries = imported(type);
    expect(entries.map((entry) => entry.issue)).toEqual([
      null,
      null,
      null,
      null,
    ]);
    expect(entries.map((entry) => entry.signature)).toEqual([
      { kind: "func", params: [expected], results: [expected] },
      { kind: "global", value_type: expected, mutable: true },
      { kind: "global", value_type: expected, mutable: false },
      {
        kind: "table",
        element: expected,
        address_type: "i32",
        minimum: "1",
        maximum: "3",
        shared: false,
      },
    ]);
  }
  for (const type of [
    "(ref 0)",
    "(ref null 0)",
    "(ref null $own)",
    "(ref (exact 0))",
    "(ref unexpected)",
  ])
    for (const entry of imported(type))
      expect(entry).toMatchObject({
        signature: null,
        issue: expect.any(String),
      });
});

it.each(["\t", "\n", " (; outer (; nested ;) ;) "])(
  "uses parsed group heads for type uses and mutable globals with %j separators",
  (separator) => {
    const imported = `(import "env" "f" (func (${separator}type${separator}$signature)))`;
    const global = `(global $g (${separator}mut${separator}i64) (i64.const 1))`;
    const result = parseWatModule(`(module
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
  const custom = parseWatModule(
    '(module (memory 1 2 (pagesize 1)) (export "m" (memory 0)))',
  ).interface;
  expect(custom.entries[0]?.signature).toMatchObject({
    kind: "memory",
    page_size: "1",
  });
  const unknown = parseWatModule(
    String.raw`(module (memory 1 (future-proposal "ignored\ff")) (export "m" (memory 0)))`,
  ).interface;
  expect(unknown.entries).toMatchObject([
    { name: "m", signature: null, issue: expect.stringMatching(/\S/u) },
  ]);
});

it("recovers typed name expansion with a larger selected interface allowance", () => {
  const name = "x".repeat(500);
  const wat = `(module (import "${name}" "f" (func)))`;
  expect(parseWatModule(wat, 1024).interface).toMatchObject({
    state: "partial",
    entries: [],
    issues: expect.arrayContaining([
      expect.stringContaining("max_interface_bytes"),
    ]),
  });
  expect(parseWatModule(wat, 8192).interface).toMatchObject({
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
  const report = parseWatModule(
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
  const report = parseWatModule(`(module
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
    const result = parseWatModule(source.replaceAll("\n", newline));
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
    expect(() => parseWatModule(source)).toThrow(
      expect.objectContaining({
        _tag: "WasmAdmissionError",
        code: "incomplete_comment",
      }),
    );
});

it("rejects a second module after a CR-terminated line comment", () => {
  expect(() => parseWatModule("(module) ;; comment\r(module)")).toThrow(
    expect.objectContaining({
      _tag: "WasmAdmissionError",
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
  const report = parseWatModule(`(module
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

it("reads commented rec forms and enforces tight interface budgets", () => {
  const commentedRec = parseWatInterface([
    "( (; block comment before head ;) rec (type $a (func)))",
    "(type (func (param i32)))",
    "(func $f (type 1))",
    '(export "f" (func $f))',
  ]);
  expect(commentedRec.state).toBe("complete");
  expect(commentedRec.entries[0]).toMatchObject({
    name: "f",
    signature: { kind: "func", params: ["i32"], results: [] },
    issue: null,
  });

  const manyFunctions = Array.from(
    { length: 50 },
    (_, i) =>
      `(func $f${i} (param i32) (result i64)) (export "e${i}" (func $f${i}))`,
  ).join("\n");
  const budgeted = parseWatModule(`(module ${manyFunctions})`, 512).interface;
  expect(budgeted.state).toBe("partial");
  expect(budgeted.entries.length).toBeLessThan(50);
  expect(
    budgeted.issues.some((issue) =>
      issue.includes("Pass a larger max_interface_bytes"),
    ),
  ).toBe(true);
});

it("resolves quoted identifiers whose text contains whitespace, parentheses and escapes", () => {
  const report = parseWatModule(String.raw`(module
  (type $t (;0;) (func (param i32)))
  (import "env" "a b" (func $"a b" (;0;) (type $t) (param i32)))
  (export "x" (func $dup))
  (export "y" (func $"#func2 dup"))
  (export "z" (func $"(paren) \u{22}q\u{22}"))
  (export "w" (func $"a b"))
  (func $dup (;1;) (type $t) (param i32))
  (func $"#func2 dup" (@name "dup") (;2;) (type $t) (param i32))
  (func $"(paren) \u{22}q\u{22}" (;3;) (type $t) (param i32))
)`).interface;
  expect(report.issues).toEqual([]);
  expect(
    report.entries.map(({ direction, name, index, signature }) => ({
      direction,
      name,
      index,
      params: signature?.kind === "func" ? signature.params : null,
    })),
  ).toEqual([
    { direction: "import", name: "a b", index: 0, params: ["i32"] },
    { direction: "export", name: "x", index: 1, params: ["i32"] },
    { direction: "export", name: "y", index: 2, params: ["i32"] },
    { direction: "export", name: "z", index: 3, params: ["i32"] },
    { direction: "export", name: "w", index: 0, params: ["i32"] },
  ]);
});
