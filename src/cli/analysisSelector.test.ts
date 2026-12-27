import { expect, it } from "vitest";

import { selectCliAnalysisSelector } from "./analysisSelector.js";

const select = (
  positional: string | undefined,
  named: string | undefined,
  kind: "text" | "native" = "native",
  required = true,
) => {
  const result = selectCliAnalysisSelector(positional, named, {
    option: "address",
    operation: "xrefs",
    kind,
    required,
  });
  return result.ok ? result.value : result.error.issues?.[0]?.reason;
};

it.each([
  ["main", undefined, "main"],
  [undefined, "-main", "-main"],
  ["main", "main", "main"],
  ["0x1a", "0x001A", "0x001A"],
  ["ram:0x1", "RAM:0x1", "invalid_value"],
  ["Symbol", "symbol", "invalid_value"],
  [undefined, undefined, "missing_argument"],
])("selects a native object from %s and %s", (positional, named, expected) => {
  expect(select(positional, named)).toBe(expected);
});

it("keeps text selectors exact and omission optional when allowed", () => {
  expect(select("0x1a", "0x1A", "text")).toBe("invalid_value");
  expect(select(undefined, undefined, "text", false)).toBeUndefined();
});
