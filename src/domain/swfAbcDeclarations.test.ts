import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const prefix = [0xd0, 0x30, 0x64];
const create = [
  ...prefix,
  0x60,
  2,
  0x30,
  0x60,
  2,
  0x58,
  0,
  0x1d,
  0x68,
  1,
  0x47,
];
const extend = [...prefix, 0x20, 0x58, 0, 0x68, 1, 0x47];
const exported = [1, 2, 1, 1, 4, 1, 0];
const read = (
  code = create,
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
  names = ["model", "Catalog", "Base", "Labels", "Keyed"],
  budget = 8192,
) => {
  const abc = inspectAbc(
    traceAbc(code, {
      withClass: true,
      scriptTable: exported,
      bodyIndex: 2,
      maxScope: 2,
      instanceHeader: [1, 2, 3, 2, 3, 4],
      constantPool: [
        1,
        1,
        1,
        names.length + 1,
        ...names.flatMap((name) => [name.length, ...Buffer.from(name)]),
        2,
        22,
        1,
        1,
        5,
        ...[2, 3, 4, 5].flatMap((name) => [7, 1, name]),
      ],
      ...options,
    }),
    new Budget(budget),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
it.each([
  [
    create,
    [1, 2, 3, 2, 3, 4],
    "final class model.Catalog extends model.Base implements model.Labels, model.Keyed",
  ],
  [create, [1, 2, 0, 0], "dynamic class model.Catalog extends model.Base"],
  [create, [1, 2, 1, 0], "class model.Catalog extends model.Base"],
  [extend, [1, 0, 5, 0], "interface model.Catalog"],
  [
    extend,
    [1, 0, 5, 2, 3, 4],
    "interface model.Catalog extends model.Labels, model.Keyed",
  ],
] as const)(
  "reconstructs a complete export for %s %s",
  (code, instanceHeader, source) => {
    expect(
      read([...code], { instanceHeader, maxScope: code === extend ? 1 : 2 }),
    ).toEqual({ status: "inferred", source });
  },
);
it.each([true, false])(
  "resolves an interface multiname with a separate QName present %s",
  (alias) => {
    const words = ["Catalog", "Base", "Labels"];
    expect(
      read(create, {
        instanceHeader: [1, 2, 1, 1, alias ? 4 : 3],
        constantPool: [
          1,
          1,
          1,
          4,
          ...words.flatMap((name) => [name.length, ...Buffer.from(name)]),
          2,
          22,
          0,
          2,
          1,
          1,
          alias ? 5 : 4,
          7,
          1,
          1,
          7,
          1,
          2,
          ...(alias ? [7, 1, 3] : []),
          9,
          3,
          1,
        ],
      }),
    ).toEqual({
      status: "inferred",
      source: "class Catalog extends Base implements Labels",
    });
  },
);
it("keeps a colliding custom namespace opaque", () => {
  expect(
    read(create, {
      instanceHeader: [1, 2, 1, 0],
      constantPool: [
        1,
        1,
        1,
        3,
        7,
        ...Buffer.from("Catalog"),
        4,
        ...Buffer.from("Base"),
        3,
        22,
        0,
        8,
        0,
        1,
        4,
        7,
        1,
        1,
        7,
        1,
        2,
        7,
        2,
        1,
      ],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("keeps an unresolved explicit base distinct from an interface with none", () => {
  expect(
    read(extend, {
      instanceHeader: [1, 2, 5, 0],
      constantPool: [
        1,
        1,
        1,
        2,
        7,
        ...Buffer.from("Catalog"),
        2,
        22,
        0,
        1,
        3,
        7,
        1,
        1,
        17,
      ],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("leaves an unknown class flag opaque", () => {
  expect(read(create, { instanceHeader: [1, 2, 17, 0] })).toMatchObject({
    status: "unsupported",
  });
});
it("reports a truncated class operand at its byte boundary", () => {
  expect(read([...create.slice(0, 9), 0x80])).toEqual({
    status: "malformed",
    offset: 10,
  });
});
it("leaves unrelated script bodies to the method reader", () => {
  expect(read([0x24, 2, 0x48])).toEqual({
    status: "inferred",
    source: "return 2;",
  });
});
it("reads a variable length name reference", () => {
  expect(read([...create.slice(0, -2), 0x81, 0, 0x47])).toMatchObject({
    status: "inferred",
  });
});
it.each([
  [...create.slice(0, -2), 2, 0x47],
  [...create.slice(0, 7), 3, ...create.slice(8)],
  [...create.slice(0, 9), 1, ...create.slice(10)],
  [...create.slice(0, -1), 0x24, 1, 0x29, 0x47],
  [...create, 0x47],
  extend,
])("keeps unmatched opcodes or operands opaque", (...code) => {
  expect(read(code)).toMatchObject({ status: "unsupported" });
});
it.each([
  { scriptTable: [1, 2, 0] },
  { scriptTable: [1, 2, 1, 2, 4, 1, 0] },
  { scriptTable: [2, ...exported.slice(1), 2, 0] },
  { scriptTable: [1, 2, 2, 1, 4, 1, 0, 3, 0, 2, 0, 0] },
  { instanceHeader: [1, 3, 1, 0] },
  { instanceHeader: [1, 2, 1, 1, 0] },
  { instanceHeader: [1, 2, 1, 2, 3, 3] },
  { instanceHeader: [1, 2, 2, 0] },
  { instanceHeader: [1, 2, 5, 0] },
])("requires an unambiguous class and script record %j", (options) => {
  expect(read(create, options)).toMatchObject({ status: "unsupported" });
});
it.each(["a.b", "class", "bad name", "Base"])(
  "declines an ambiguous or invalid name %s",
  (name) => {
    expect(
      read(create, {}, ["model", name, "Base", "Labels", "Keyed"]),
    ).toMatchObject({ status: "unsupported" });
  },
);
it.each([{ locals: 0 }, { maxStack: 1 }, { maxScope: 1 }])(
  "checks method limits %j",
  (options) => {
    expect(read(create, options)).toMatchObject({ status: "malformed" });
  },
);
it("charges expansions to the shared budget", () => {
  expect(
    read(
      create,
      {},
      ["a".repeat(100), "Catalog", "Base", "Labels", "Keyed"],
      2500,
    ),
  ).toMatchObject({ status: "limited" });
});
