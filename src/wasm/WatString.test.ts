import { expect, it } from "vitest";
import { parseWatModule } from "./WatModule.js";

it("frames escaped quotes and trailing backslashes without consuming the next form", () => {
  const longRun = "\\".repeat(5);
  const names = [
    "",
    'a"b\\',
    '\\"tail',
    "\\\\",
    '\\\\"tail',
    longRun,
    longRun + '"tail',
  ];
  const imports = names.map(
    (name) => `(import "env" ${JSON.stringify(name)} (func))`,
  );
  const exported = String.raw`(export "fake\22Export[1]:" (func 0))`;
  const report = parseWatModule(`(module ${imports.join(" ")} ${exported})`);
  expect(report.imports).toEqual(imports);
  expect(report.exports).toEqual([exported]);
  expect(report.interface.entries.map(({ name }) => name)).toEqual([
    ...names,
    'fake"Export[1]:',
  ]);
});

it("rejects missing terminators, including a dangling escape or escaped last quote", () => {
  for (const source of ['"', '"payload', '"payload\\', '"payload\\"']) {
    expect(() => parseWatModule(`(module (import ${source}`)).toThrow(
      expect.objectContaining({
        _tag: "WasmAdmissionError",
        code: "incomplete_string",
      }),
    );
  }
});

it("treats comment and form punctuation inside quoted WAT as string data", () => {
  const result = parseWatModule(String.raw`(module
    (; outer " (; inner ;) ;)
    (import "env" "a\"b\\(;);;\00" (func (param i32)))
    (memory 1)
    (export "memory" (memory 0))
    (data (i32.const 0) "(; );) ;; \" \\"))`);
  expect(result.interface.entries).toMatchObject([
    {
      direction: "import",
      name: 'a"b\\(;);;\0',
      signature: { kind: "func", params: ["i32"] },
    },
    {
      direction: "export",
      name: "memory",
      signature: { kind: "memory", minimum: "1" },
    },
  ]);
  expect(() => parseWatModule('(module (import "env" "\\q" (func)))')).toThrow(
    expect.objectContaining({
      _tag: "WasmAdmissionError",
      code: "unsupported_escape",
    }),
  );
});

it("decodes the WAT \\u{hexnum} and \\' escapes that wasm-tools prints", () => {
  const imported = String.raw`(import "e\u{a}v" "q\u{22}\u{0}\u{feff}\u{1_f600}\'" (func (;0;) (type 0)))`;
  const report = parseWatModule(`(module
    (type (;0;) (func))
    ${imported})`);
  expect(report.imports).toEqual([imported]);
  expect(report.interface.entries).toMatchObject([
    { module: "e\nv", name: "q\"\0﻿\u{1f600}'" },
  ]);
});

it("rejects \\u{} escapes that do not name one Unicode scalar value", () => {
  for (const escape of [
    "\\u{d800}",
    "\\u{110000}",
    "\\u{}",
    "\\u{_1}",
    "\\u{1__2}",
    "\\u{20000000000000000}",
    `\\u{${"0".repeat(4096)}`,
  ])
    expect(() =>
      parseWatModule(`(module (import "env" "${escape}" (func)))`),
    ).toThrow(
      expect.objectContaining({
        _tag: "WasmAdmissionError",
        code: "unsupported_escape",
      }),
    );
});
