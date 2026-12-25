import { describe, expect, it } from "vitest";

import { analyzeJavaScriptStaticSource } from "../../../tests/fixtures/javascriptStaticAnalysis.js";

const worklets = (source: string) => {
  const analysis = analyzeJavaScriptStaticSource(source);
  expect(analysis.parse_error_count).toBe(0);
  return analysis.references
    .filter(({ kind }) => kind === "worklet")
    .map(({ specifier }) => specifier);
};

const load =
  'sharedStorage.worklet.addModule(new URL("./processor.js?v=2", import.meta.url))';

describe("Shared Storage worklet module load identity", () => {
  it.each([
    load,
    `window.${load}`,
    `globalThis.${load}`,
    load
      .replaceAll(".worklet", "?.worklet")
      .replace("addModule(", "addModule?.("),
  ])("resolves a module-relative URL from %s", (source) => {
    expect(worklets(`${source};`)).toEqual(["./processor.js?v=2"]);
  });

  it.each([
    'vendor.worklet.addModule("./p.js");',
    `sharedStorage.worklet.addModule = load; ${load};`,
    `sharedStorage.worklet.__proto__.addModule = load; ${load};`,
    `Worklet.prototype.addModule = load; ${load};`,
    `SharedStorageWorklet.prototype.addModule = load; ${load};`,
    `eval(code); ${load};`,
    `globalThis.sharedStorage = vendor; ${load};`,
    `const sharedStorage = vendor; ${load};`,
  ])("keeps a replaced or unproven API unattributed: %s", (source) => {
    expect(worklets(source)).toEqual([]);
  });

  it("keeps CSS worklet loads when the Shared Storage prototype changes", () => {
    expect(
      worklets(
        'SharedStorageWorklet.prototype.addModule = load; CSS.paintWorklet.addModule(new URL("./paint.js", import.meta.url));',
      ),
    ).toEqual(["./paint.js"]);
  });
});
