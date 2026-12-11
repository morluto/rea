import { expect, it } from "vitest";

import { isCortexMLanguageId } from "./GhidraLanguageIds.js";

it.each([
  "ARM:LE:32:Cortex",
  "ARM:BE:32:Cortex",
  "ARM:LE:32:v8-m",
  "ARM:BE:32:v8-m",
])("claims %s as a Cortex-M language", (language) => {
  expect(isCortexMLanguageId(language)).toBe(true);
});

it.each([
  // Other ARM variants do not share the Cortex-M memory map.
  "ARM:LE:32:v8",
  "ARM:LE:32:v7",
  "ARM:LE:64:v8A",
  "x86:LE:32:default",
  "",
])("does not claim %s as a Cortex-M language", (language) => {
  expect(isCortexMLanguageId(language)).toBe(false);
});
