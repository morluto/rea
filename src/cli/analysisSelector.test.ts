import { expect, it } from "vitest";

import { selectCliAnalysisSelector } from "./analysisSelector.js";

const select = (
  positional: string | undefined,
  named: string | undefined,
  kind: "text" | "native" = "native",
  required = true,
) =>
  selectCliAnalysisSelector(positional, named, {
    option: "address",
    operation: "xrefs",
    kind,
    required,
  });
const refusal = (reason: string) => ({
  ok: false,
  error: { issues: [{ path: ["address"], reason }] },
});

it.each([
  ["main", undefined, "main"],
  [undefined, "-main", "-main"],
  ["main", "main", "main"],
  ["0x1a", "0x001A", "0x001A"],
])("selects a native object from %s and %s", (positional, named, value) => {
  expect(select(positional, named)).toEqual({ ok: true, value });
});

it.each([
  ["ram:0x1", "RAM:0x1", "invalid_value"],
  ["Symbol", "symbol", "invalid_value"],
  [undefined, undefined, "missing_argument"],
])("refuses native selectors %s and %s", (positional, named, reason) => {
  expect(select(positional, named)).toMatchObject(refusal(reason));
});

it("keeps text selectors exact and omission optional when allowed", () => {
  expect(select("0x1a", "0x1A", "text")).toMatchObject(
    refusal("invalid_value"),
  );
  expect(select(undefined, undefined, "text", false)).toEqual({
    ok: true,
    value: undefined,
  });
});
