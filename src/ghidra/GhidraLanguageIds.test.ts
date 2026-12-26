import { expect, it } from "vitest";

import { nativeReferenceProcessorForLanguageId } from "./GhidraLanguageIds.js";

it.each([
  ["ARM:LE:32:Cortex", "cortex-m"],
  ["ARM:BE:32:Cortex", "cortex-m"],
  ["ARM:LE:32:v8-m", "cortex-m"],
  ["ARM:BE:32:v8-m", "cortex-m"],
  ["Xtensa:LE:32:default", "xtensa"],
  ["MIPS:LE:32:default", "mips32le"],
  ["MIPS:BE:32:default", "mips32be"],
  ["MIPS:LE:32:16e", "mips32le"],
  ["PowerPC:BE:32:default", "ppc32be"],
  ["PowerPC:BE:32:e500", "ppc32be"],
  ["RISCV:LE:32:default", "riscv32"],
  ["RISCV:LE:64:default", "riscv64"],
  ["AARCH64:LE:64:v8A", "arm64"],
])("maps %s to %s", (language, processor) => {
  expect(nativeReferenceProcessorForLanguageId(language)).toBe(processor);
});

it.each([
  "ARM:LE:32:v8",
  "ARM:LE:32:v7",
  "ARM:LE:64:v8A",
  "x86:LE:32:default",
  "PowerPC:BE:64:default",
  "PowerPC:LE:32:default",
  "RISCV:BE:32:default",
  "MIPS:LE:64:default",
  "",
])("does not map %s to a reference processor", (language) => {
  expect(nativeReferenceProcessorForLanguageId(language)).toBeUndefined();
});
