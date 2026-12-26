import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (
  code: readonly number[],
  {
    kind = 27,
    ns = 22,
    uri = "",
    set = [1],
    index = 1,
    maxStack = 5,
    receiver = "items",
  } = {},
) => {
  const strings = [uri, "draw", receiver, "key", "value"];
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
        2,
        set.length,
        ...set,
        3,
        kind,
        index,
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
  [[0xd1, 0xd2, 0x66, 1, 0x73, 0x48], "return int((items)[key]);"],
  [[0xd1, 0x6a, 2, 0x48], "return delete (items).draw;"],
  [
    [0xd1, 0xd2, 0x6a, 1, 0x29, 0x26, 0x48],
    "delete (items)[key];\nreturn true;",
  ],
  [
    [0xd1, 0x46, 2, 0, 0xd2, 0x46, 2, 0, 0x6a, 1, 0x48],
    "return delete ((items).draw())[(key).draw()];",
  ],
  [[0xd1, 0x24, 2, 0x66, 1, 0x48], "return (items)[2];"],
  [[0xd1, 0x2c, 2, 0x66, 1, 0x48], 'return (items)["draw"];'],
  [[0xd1, 0xd2, 0xd3, 0x61, 1, 0x47], "(items)[key] = value;"],
  [[0xd1, 0xd2, 0xd3, 0x68, 1, 0x47], "(items)[key] = value;"],
  [[0xd1, 0xd2, 0x46, 1, 0, 0x48], "return (items)[key]();"],
  [[0xd1, 0xd2, 0xd3, 0x26, 0x4f, 1, 2, 0x47], "(items)[key](value, true);"],
  [
    [0xd0, 0x46, 2, 0, 0xd1, 0x46, 2, 0, 0xd2, 0x46, 2, 0, 0x46, 1, 1, 0x48],
    "return ((this).draw())[(items).draw()]((key).draw());",
  ],
] as const)("keeps the position of a runtime key in %j", (code, source) => {
  expect(infer(code)).toEqual({ status: "inferred", source });
});

it.each([
  { kind: 27, set: [1, 2], label: "multinameL" },
  { kind: 28, set: [1], label: "multinameLA" },
  { kind: 28, set: [1, 2], label: "multinameLA" },
])(
  "keeps a runtime key and its namespace set for $label ($set)",
  ({ kind, set, label }) => {
    const options = { kind, set };
    for (const [op, operation] of [
      [0x66, "getproperty"],
      [0x59, "getdescendants"],
      [0x6a, "deleteproperty"],
    ] as const) {
      expect(infer([0xd1, 0xd2, op, 1, 0x48], options)).toEqual({
        status: "inferred",
        source: `return AVM2.${operation}(items, AVM2.${label}(1, key));`,
      });
      expect(infer([0xd1, op, 1, 0x48], options)).toEqual({
        status: "malformed",
        offset: 1,
      });
      expect(
        infer([0xd1, 0xd2, op, 1, 0x48], { ...options, receiver: "AVM2" }),
      ).toEqual({ status: "unsupported", offset: 2 });
      expect(infer([0x5e, 2, 0xd2, op, 1, 0x48], options)).toEqual({
        status: "unsupported",
        offset: 3,
      });
    }
    const write = [0xd1, 0xd2, 0xd3, 0x61, 1, 0x47];
    expect(infer(write, options)).toEqual({
      status: "inferred",
      source: `AVM2.setproperty(items, AVM2.${label}(1, key), value);`,
    });
    expect(infer(write.slice(1), options)).toEqual({
      status: "malformed",
      offset: 2,
    });
    expect(infer(write, { ...options, receiver: "AVM2" })).toEqual({
      status: "unsupported",
      offset: 3,
    });
    expect(infer([0x5e, 2, ...write.slice(1)], options)).toEqual({
      status: "unsupported",
      offset: 4,
    });
    expect(infer([0xd1, 0xd2, 0xd3, 0x68, 1, 0x47], options)).toEqual({
      status: "unsupported",
      offset: 3,
    });
  },
);

it("reads the receiver before the key and evaluates both calls once", () => {
  expect(
    infer([0xd1, 0x46, 2, 0, 0xd2, 0x46, 2, 0, 0x66, 1, 0x48], { kind: 28 }),
  ).toEqual({
    status: "inferred",
    source:
      "return AVM2.getproperty((items).draw(), AVM2.multinameLA(1, (key).draw()));",
  });
});

it("evaluates the receiver, key and replacement once in that order", () => {
  const call = [0x46, 2, 0];
  const code = [0xd1, ...call, 0xd2, ...call, 0xd3, ...call, 0x61, 1, 0x47];
  expect(infer(code, { kind: 28 })).toEqual({
    status: "inferred",
    source:
      "AVM2.setproperty((items).draw(), AVM2.multinameLA(1, (key).draw()), (value).draw());",
  });
});

it("keeps the internal namespace set Royale uses to delete an attribute", () => {
  const code = [0xd1, 0xd2, 0x6a, 1, 0x48];
  expect(infer(code, { kind: 28, ns: 23 })).toEqual({
    status: "inferred",
    source: "return AVM2.deleteproperty(items, AVM2.multinameLA(1, key));",
  });
});

it("keeps a deletion when the script discards or branches on its result", () => {
  const drop = [0xd1, 0xd2, 0x6a, 1];
  const options = { kind: 28 };
  const call = "AVM2.deleteproperty(items, AVM2.multinameLA(1, key))";
  expect(infer([...drop, 0x29, 0x47], options)).toEqual({
    status: "inferred",
    source: `${call};`,
  });
  expect(
    infer([...drop, 0x12, 2, 0, 0, 0x26, 0x48, 0x27, 0x48], options),
  ).toEqual({
    status: "inferred",
    source: `if (${call}) {\n  return true;\n}\nreturn false;`,
  });
});

it("leaves a numeric key in an explicit namespace search", () => {
  expect(infer([0xd1, 0x24, 0, 0x66, 1, 0x48], { set: [1, 2] })).toEqual({
    status: "inferred",
    source: "return AVM2.getproperty(items, AVM2.multinameL(1, 0));",
  });
});

it.each([
  { kind: 28, set: [0] },
  { kind: 28, set: [] },
  { kind: 28, set: [1, 0] },
  { kind: 28, ns: 5 },
  { kind: 28, index: 0 },
  { ns: 5 },
  { ns: 8 },
  { ns: 23 },
  { uri: "private" },
  { set: [0, 2] },
  { set: [] },
  { set: [0] },
  { index: 0 },
])("leaves unresolved namespace sets unsupported for %j", (options) => {
  expect(infer([0xd1, 0xd2, 0xd3, 0x61, 1, 0x47], options)).toEqual({
    status: "unsupported",
    offset: 3,
  });
  expect(infer([0xd1, 0xd2, 0x6a, 1, 0x48], options)).toEqual({
    status: "unsupported",
    offset: 2,
  });
  expect(infer([0xd1, 0xd2, 0x66, 1, 0x48], options)).toEqual({
    status: "unsupported",
    offset: 2,
  });
});
it.each([
  [[0x60, 1, 0x48], "unsupported", 0],
  [[0x5d, 1, 0x66, 1, 0x48], "unsupported", 0],
  [[0xd1, 0x5d, 2, 0x66, 1, 0x48], "unsupported", 3],
  [[0x5e, 2, 0xd2, 0x66, 1, 0x48], "unsupported", 3],
  [[0xd1, 0x66, 1, 0x48], "malformed", 1],
  [[0xd1, 0x6a, 1, 0x48], "malformed", 1],
  [[0x6a, 2, 0x48], "malformed", 0],
  [[0xd1, 0x6a, 0, 0x48], "malformed", 1],
  [[0x5e, 2, 0x6a, 2, 0x48], "unsupported", 2],
  [[0xd1, 0xd2, 0x61, 1, 0x47], "malformed", 2],
  [[0xd1, 0xd2, 0x46, 1, 1, 0x48], "malformed", 2],
  [[0xd1, 0xd2, 0x66, 3, 0x48], "malformed", 2],
] as const)(
  "rejects an invalid receiver or missing operand in %j",
  (code, status, offset) => {
    expect(infer(code)).toEqual({ status, offset });
  },
);
it.each([{ set: [1, 3] }, { index: 2 }])(
  "validates every namespace reference %j",
  (options) => {
    expect(read([0x47], options)).toMatchObject({ status: "malformed" });
  },
);
it("counts the index against the declared stack limit", () => {
  expect(infer([0xd1, 0xd2, 0x66, 1, 0x48], { maxStack: 1 })).toEqual({
    status: "malformed",
    offset: 1,
  });
});
