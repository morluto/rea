import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const vector = "__AS3__.vec.Vector";
const type = (argument: number, base = 2) => [0x1d, base, 1, argument];
const read = (
  first = type(3),
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
  extra: number[][] = [],
  limit = 8192,
  element = [7, 1, 3],
  code = [0x20, 0x48],
) => {
  const words = [
    "__AS3__.vec",
    "Vector",
    "int",
    "values",
    "Table",
    "model",
    "Item",
  ];
  const names = [
    first,
    [7, 2, 2],
    element,
    type(1),
    type(0),
    [7, 1, 4],
    [7, 1, 5],
    [7, 3, 7],
    ...extra,
  ];
  const constantPool = [
    1,
    1,
    1,
    words.length + 1,
    ...words.flatMap((s) => [s.length, ...Buffer.from(s)]),
    4,
    22,
    0,
    22,
    1,
    22,
    6,
    1,
    names.length + 1,
    ...names.flat(),
  ];
  return inspectAbc(
    traceAbc(code, {
      constantPool,
      signature: [2, 1, 4, 5, 0, 0],
      locals: 3,
      ...options,
    }),
    new Budget(limit),
  );
};

it("follows forward, nested and wildcard type references in declaration order", () => {
  expect(read()).toMatchObject({
    status: "decoded",
    methods: [
      {
        return_type: vector + ".<int>",
        parameters: [
          { declared_type: vector + ".<" + vector + ".<int>>" },
          { declared_type: vector + ".<*>" },
        ],
      },
    ],
  });
});
it("preserves qualified vector element types on fields and declarations without a body", () => {
  expect(
    read(type(8), {
      withClass: true,
      bodyIndex: 1,
      instanceHeader: [7, 0, 1, 0],
      instanceTraits: [1, 6, 0, 1, 1, 0],
    }),
  ).toMatchObject({
    status: "decoded",
    classes: [
      {
        instance_traits: [
          { name: "values", declared_type: vector + ".<model.Item>" },
        ],
      },
    ],
    methods_without_bodies: [
      { method_index: 0, return_type: vector + ".<model.Item>" },
      { method_index: 2 },
    ],
  });
});
it.each([
  type(3, 0),
  type(3, 9),
  type(9),
  type(3, 4),
  type(1),
  type(4),
  [29, 2, 0],
  [29, 2, 2, 3, 3],
])("rejects malformed references, cycles and invalid arity %#", (...first) => {
  expect(read(first)).toMatchObject({ status: "malformed" });
});
it("leaves custom bases and runtime element names unresolved", () => {
  for (const abc of [read(type(8, 7)), read(type(3), {}, [], 8192, [17])])
    expect(abc).toMatchObject({
      status: "decoded",
      methods: [
        {
          return_type: null,
          parameters: [
            { declared_type: null },
            { declared_type: vector + ".<*>" },
          ],
        },
      ],
    });
});
it("does not use a parameterized type as a property name", () => {
  expect(
    read(type(3), {}, [], 8192, undefined, [0xd1, 0x66, 1, 0x48]),
  ).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "unsupported", offset: 1 } }],
  });
});
it("limits the expanded names of a long forward chain", () => {
  const extra = Array.from({ length: 60 }, (_, i) =>
    type(i === 59 ? 3 : i + 10),
  );
  expect(read(type(9), {}, extra, 4000)).toMatchObject({ status: "limited" });
  expect(read(type(9), {}, extra, 131072)).toMatchObject({ status: "decoded" });
});
