import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { parseWatModule } from "./WatModule.js";

const refused = (code: string) =>
  expect.objectContaining({ _tag: "WasmAdmissionError", code });

it("extracts recorded WAT forms and refuses malformed outer framing", async () => {
  const text = await readFile(
    new URL("../../tests/fixtures/wasm/decoded.wat", import.meta.url),
    "utf8",
  );
  expect(parseWatModule(text)).toMatchObject({
    imports: ['(import "env" "foo" (func $foo (;0;) (type 0)))'],
    exports: ['(export "memory" (memory 0))', '(export "run" (func 1))'],
    customSectionWarnings: [],
  });
  expect(() => parseWatModule('(module (export "unfinished"')).toThrow(
    refused("incomplete_output"),
  );
  expect(() => parseWatModule("(module) unexpected")).toThrow(
    refused("unexpected_text"),
  );
  expect(() => parseWatModule("(module) (module)")).toThrow(
    refused("unexpected_second_module"),
  );
  expect(() => parseWatModule("(component)")).toThrow(
    refused("unsupported_module_prefix"),
  );
});

it("lifts print's custom-section parse failures into warnings", () => {
  const text = [
    "(module",
    "  ;; failed to parse custom section `producers`: unexpected end-of-file (at offset 0x16)",
    '  (@custom "producers" (before first) "\\05\\01")',
    ")",
    "",
  ].join("\n");
  expect(parseWatModule(text).customSectionWarnings).toEqual([
    "failed to parse custom section `producers`: unexpected end-of-file (at offset 0x16)",
  ]);
});

it("ignores failure-shaped text that print did not emit as a module-level comment", () => {
  const text = [
    "(module",
    "  (func",
    "    ;; failed to parse custom section `inner`: nested",
    "  )",
    '  (@custom "x" "failed to parse custom section `quoted`")',
    "  (; failed to parse custom section `block` ;)",
    ")",
    "",
  ].join("\n");
  expect(parseWatModule(text).customSectionWarnings).toEqual([]);
});
