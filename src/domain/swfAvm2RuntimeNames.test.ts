import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const builtin = "http://adobe.com/AS3/2006/builtin";
const read = (
  code: readonly number[],
  {
    kind = 15,
    ns = 22,
    uri = "",
    method = "draw",
    index = 2,
    param = "key",
    maxStack = 5,
  } = {},
) => {
  const strings = [uri, method, "items", param, "value"];
  return inspectAbc(
    traceAbc(code, {
      constantPool: [
        1,
        1,
        1,
        strings.length + 1,
        ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
        3,
        ns,
        1,
        22,
        0,
        1,
        3,
        kind,
        ...(kind === 15 || kind === 16 ? [index] : []),
        7,
        2,
        2,
      ],
      signature: [3, 0, 0, 0, 0, 0, 128, 3, 4, 5],
      locals: 4,
      maxStack,
    }),
    new Budget(4096),
  );
};
const infer = (...args: Parameters<typeof read>) => {
  const abc = read(...args);
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

it.each([
  [[0xd1, 0x31, 1, 0x66, 1, 0x48], "return (items).draw;"],
  [[0x31, 1, 0xd1, 0x2b, 0x66, 1, 0x48], "return (items).draw;"],
  [[0xd1, 0x31, 1, 0x6a, 1, 0x48], "return delete (items).draw;"],
  [[0xd1, 0x31, 1, 0xd3, 0x61, 1, 0x47], "(items).draw = value;"],
  [[0xd1, 0x31, 1, 0xd2, 0x46, 1, 1, 0x48], "return (items).draw(key);"],
  [[0xd1, 0x31, 1, 0xd2, 0xd3, 0x4f, 1, 2, 0x47], "(items).draw(key, value);"],
] as const)(
  "uses a literal public namespace for RTQName in %j",
  (code, source) => {
    expect(infer(code)).toEqual({ status: "inferred", source });
  },
);
it.each([
  [[0xd1, 0x31, 1, 0xd2, 0x66, 1, 0x48], "return (items)[key];"],
  [[0xd1, 0x31, 1, 0xd2, 0x6a, 1, 0x48], "return delete (items)[key];"],
  [[0xd1, 0x31, 1, 0xd2, 0xd3, 0x68, 1, 0x47], "(items)[key] = value;"],
  [
    [0xd1, 0x31, 1, 0xd2, 0xd3, 0x46, 1, 1, 0x48],
    "return (items)[key](value);",
  ],
  [
    [0xd0, 0x46, 2, 0, 0x31, 1, 0xd1, 0x46, 2, 0, 0xd3, 0x4f, 1, 1, 0x47],
    "((this).draw())[(items).draw()](value);",
  ],
] as const)(
  "pops an RTQNameL key before its namespace in %j",
  (code, source) => {
    expect(infer(code, { kind: 17 })).toEqual({ status: "inferred", source });
  },
);
it("retains a literal AS3 namespace", () => {
  expect(
    infer([0xd1, 0x31, 1, 0x46, 1, 0, 0x48], {
      ns: 8,
      uri: builtin,
      method: "toUpperCase",
    }),
  ).toEqual({
    status: "inferred",
    source: "return (items).AS3::toUpperCase();",
  });
});
it.each([
  { kind: 16 },
  { kind: 18 },
  { index: 0 },
  { method: "draw.more" },
  { method: "class" },
  { ns: 5 },
  { uri: "example" },
  { ns: 8 },
  { ns: 8, uri: builtin, param: "AS3" },
  { ns: 22, uri: builtin },
])("declines ambiguous runtime names %#", (options) => {
  expect(infer([0xd1, 0x31, 1, 0x66, 1, 0x48], options)).toMatchObject({
    status: "unsupported",
  });
});
it.each([
  [0xd1, 0xd2, 0x66, 1, 0x48],
  [0xd1, 0x2c, 1, 0x66, 1, 0x48],
  [0x31, 1, 0x48],
  [0x31, 1, 0x66, 2, 0x48],
  [0xd1, 0x31, 1, 0x46, 2, 1, 0x48],
  [0x5d, 2, 0x31, 1, 0x66, 1, 0x48],
  [0x31, 1, 0x60, 1, 0x48],
  [0x31, 1, 0x5d, 1, 0x66, 1, 0x48],
])("refuses unproven or misplaced namespaces %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "unsupported" });
});
it("does not turn a dynamic AS3 key into a public lookup", () => {
  expect(
    infer([0xd1, 0x31, 1, 0xd2, 0x66, 1, 0x48], {
      ns: 8,
      uri: builtin,
      kind: 17,
    }),
  ).toMatchObject({ status: "unsupported" });
});
it.each([
  [0x31, 0, 0x48],
  [0x31, 3, 0x48],
  [0x31, 1, 0x66, 1, 0x48],
  [0x66, 1, 0x48],
  [0x31],
])("checks namespace operands and receiver depth %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "malformed" });
});
it("charges pushed namespaces against max_stack", () => {
  expect(infer([0xd1, 0x31, 1, 0x66, 1, 0x48], { maxStack: 1 })).toEqual({
    status: "malformed",
    offset: 1,
  });
});
it("validates the RTQName string index even in an unused pool entry", () => {
  expect(read([0x47], { index: 6 })).toMatchObject({ status: "malformed" });
});

it("checks swap depth before treating a namespace as an expression", () => {
  expect(infer([0x31, 1, 0x2b, 0x48])).toEqual({
    status: "malformed",
    offset: 2,
  });
});
