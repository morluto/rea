import { expect, it } from "vitest";

import { parseOutputFilter } from "../../../src/cli/outputFilter.js";

it.each([
  ["a", [[{ key: "a" }]]],
  ["a.b,c", [[{ key: "a" }, { key: "b" }], [{ key: "c" }]]],
  [
    "rows[0,3].name",
    [[{ key: "rows" }, { start: 0, end: 3 }, { key: "name" }]],
  ],
  ["a[1,2],b", [[{ key: "a" }, { start: 1, end: 2 }], [{ key: "b" }]]],
  ["a[,2]", [[{ key: "a" }, { start: 0, end: 2 }]]],
  ["a[-1,]", [[{ key: "a" }, { start: -1, end: Infinity }]]],
  ["a[0001]", [[{ key: "a" }, { index: 1 }]]],
  ["a[-0001,]", [[{ key: "a" }, { start: -1, end: Infinity }]]],
  ["a[1]", [[{ key: "a" }, { index: 1 }]]],
  ["a[ 1 ]", [[{ key: "a" }, { index: 1 }]]],
  ["a[1, 2]", [[{ key: "a" }, { start: 1, end: 2 }]]],
  ["a[ ,3]", [[{ key: "a" }, { start: 0, end: 3 }]]],
  ["a[.5,2]", [[{ key: "a" }, { start: 0.5, end: 2 }]]],
  ["a[1.,2]", [[{ key: "a" }, { start: 1, end: 2 }]]],
  ["a[-.5,]", [[{ key: "a" }, { start: -0.5, end: Infinity }]]],
  ["a[]", [[{ key: "a" }, { start: 0, end: Infinity }]]],
  ["a[[0,1]", [[{ key: "a" }, { start: NaN, end: 1 }]]],
  [
    "a[[0,1],b.c",
    [
      [{ key: "a" }, { start: NaN, end: 1 }],
      [{ key: "b" }, { key: "c" }],
    ],
  ],
  ["a..b.", [[{ key: "a" }, { key: "b" }]]],
  ["a,,b,", [[{ key: "a" }], [], [{ key: "b" }]]],
] as const)("parses %j", (expression, paths) => {
  expect(parseOutputFilter(expression)).toEqual({
    ok: true,
    value: paths.map((literal) => ({ literal })),
  });
});

it.each(["rows[[0]", "rows[[-1].name", "rows[[]"])(
  "rejects a doubled opening bracket in a single index (%s)",
  (expression) => {
    expect(parseOutputFilter(expression)).toEqual({
      ok: false,
      error: { kind: "invalid_array_index" },
    });
  },
);

it("keeps literal and separator interpretations of subsequent paths", () => {
  expect(parseOutputFilter(" a, b.c,\t[0].name,. note")).toEqual({
    ok: true,
    value: [
      { literal: [{ key: " a" }] },
      {
        literal: [{ key: " b" }, { key: "c" }],
        afterSeparator: [{ key: "b" }, { key: "c" }],
      },
      {
        literal: [{ key: "\t" }, { index: 0 }, { key: "name" }],
        afterSeparator: [{ index: 0 }, { key: "name" }],
      },
      { literal: [{ key: " note" }] },
    ],
  });
});

it.each(["a[0", "a[0,1", "a[0],b[", "]a,[0"])(
  "refuses the unclosed slice in %j",
  (expression) => {
    expect(parseOutputFilter(expression)).toEqual({
      ok: false,
      error: { kind: "unclosed_slice" },
    });
  },
);

it.each(["rows[0,1,2].name", "name,rows[-1,2,]"])(
  "refuses surplus slice bounds in %j",
  (expression) => {
    expect(parseOutputFilter(expression)).toEqual({
      ok: false,
      error: { kind: "extra_slice_bounds" },
    });
  },
);

it.each([
  "rows[x,2]",
  "rows[0,2x]",
  "rows[x]",
  "rows[[x,1]",
  "rows[[x]",
  "rows[0,2][invalid,1]",
  "rows[0x10]",
  "rows[1e3]",
  "rows[+5]",
  "rows[0,Infinity]",
  "rows[0,1e3]",
  "rows[0, +5]",
  "rows[0x10, 2]",
])("refuses a nonnumeric slice bound in %j", (expression) => {
  expect(parseOutputFilter(expression)).toEqual({
    ok: false,
    error: { kind: "invalid_slice_bound" },
  });
});

it("parses generated key paths beyond the function argument limit", () => {
  const count = 150_000;
  const result = parseOutputFilter("a.".repeat(count) + "items[1].name");
  if (!result.ok) throw new Error(result.error.kind);
  const literal = result.value[0]?.literal;
  expect(literal).toHaveLength(count + 3);
  expect(literal?.slice(-3)).toEqual([
    { key: "items" },
    { index: 1 },
    { key: "name" },
  ]);
});

it("parses a generated key run after an array selector", () => {
  const count = 150_000;
  const result = parseOutputFilter("items[1]." + "a.".repeat(count) + "name");
  if (!result.ok) throw new Error(result.error.kind);
  const literal = result.value[0]?.literal;
  expect(literal).toHaveLength(count + 3);
  expect(literal?.slice(0, 2)).toEqual([{ key: "items" }, { index: 1 }]);
  expect(literal?.slice(-2)).toEqual([{ key: "a" }, { key: "name" }]);
});
