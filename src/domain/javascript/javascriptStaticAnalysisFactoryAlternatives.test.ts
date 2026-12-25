import { expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

it.each([
  ["conditional opaque factory", "flag?native:getFactory()", null],
  ["logical opaque factory", "native||getFactory()", null],
  ["optional opaque factory", "flag?native:getFactory?.()", null],
  ["constructed opaque factory", "flag?native:new Factory()", null],
  ["opaque member factory", "flag?native:getContainer().make", null],
  ["unbound member factory", "flag?native:holder.make", null],
  ["known native choices", "flag?native:native", "./window.cjs"],
  ["only opaque factory", "getFactory()", undefined],
  ["only local factory", "()=>()=>({})", undefined],
] as const)(
  "retains every selected origin for %s",
  (_name, choice, specifier) => {
    const analysis = analyzeJavaScriptStaticSource(
      `import{createRequire as native}from'node:module';const make=${choice};const load=make(import.meta.url);load('./window.cjs');`,
    );
    expect(analysis.parse_error_count).toBe(0);
    expect(
      analysis.references.filter(({ kind }) => kind === "require"),
    ).toEqual(
      specifier === undefined
        ? []
        : [expect.objectContaining({ kind: "require", specifier })],
    );
  },
);
