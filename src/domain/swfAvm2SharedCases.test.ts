import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";

const branch = (op: number, delta: number) => [
  op,
  delta & 255,
  (delta >> 8) & 255,
  (delta >> 16) & 255,
];
const infer = (body: number[]) => {
  const abc = inspectAbc(
    traceAbc([...body, 0x47], {
      signature: [1, 0, 0, 0, 0],
      locals: 2,
      maxStack: 3,
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
const call = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
const first = [0xd1, 0x2c, 2];
const last = [0xd1, 0x2c, 1];
const choice = (body: number[], op = 0x13) => [
  ...first,
  ...branch(op, 7),
  ...last,
  ...branch(op + 1, body.length),
  ...body,
];

it.each([
  [0x13, "=="],
  [0x19, "==="],
] as const)("short-circuits labels that share a body using %s", (op, test) => {
  expect(infer(choice(call, op))).toEqual({
    status: "inferred",
    source:
      "if (((arg1 " +
      test +
      ' "hello") || (arg1 ' +
      test +
      ' "trace"))) {\n  trace("hello");\n}',
  });
});

it("keeps three alternatives in bytecode order and emits the return once", () => {
  const head = [0xd1, 0x24, 1, ...branch(0x13, 14)];
  expect(infer([...head, ...choice([0x24, 7, 0x48])])).toEqual({
    status: "inferred",
    source:
      'if (((arg1 == 1) || (arg1 == "hello") || (arg1 == "trace"))) {\n  return 7;\n}',
  });
});

it("keeps a guard around a shared arm with a jump to the next instruction", () => {
  const guarded = choice([0xc2, 1, ...branch(0x10, 0)]);
  expect(
    infer([0xd1, ...branch(0x12, guarded.length), ...guarded, ...call]),
  ).toEqual({
    status: "inferred",
    source: [
      "if (arg1) {",
      '  if (((arg1 == "hello") || (arg1 == "trace"))) {',
      "    arg1 = int(int(arg1) + 1);",
      "  }",
      "}",
      'trace("hello");',
    ].join("\n"),
  });
});

it("keeps effects in the second test conditional on the first label missing", () => {
  const read = [0xd1, 0x46, 1, 0, 0x24, 1];
  expect(
    infer([
      ...first,
      ...branch(0x13, read.length + 4),
      ...read,
      ...branch(0x14, call.length),
      ...call,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      'if (((arg1 == "hello") || ((arg1).trace() == 1))) {\n  trace("hello");\n}',
  });
});

it.each([
  [...first, ...branch(0x13, 6), ...last, ...branch(0x14, 7), ...call],
  [...first, ...branch(0x13, 7), ...last, ...branch(0x15, 7), ...call],
  [
    ...first,
    ...branch(0x13, 14),
    ...call,
    ...last,
    ...branch(0x14, 7),
    ...call,
  ],
  [0x26, ...choice(call)],
  [0x26, ...branch(0x12, 15), ...choice(call)],
  [...first, ...branch(0x13, 8), 0x26, ...last, ...branch(0x14, 7), ...call],
  [0x26, ...branch(0x11, 7), ...last, ...branch(0x14, 7), ...call],
])("declines a crossing or unbalanced alternative %#", (...bytes) => {
  expect(infer(bytes)).toMatchObject({ status: "unsupported" });
});

it("counts every comparison against the arm limit and charges the joined expression", () => {
  const many = (count: number, budget = 32768) => {
    const tests = Array.from({ length: count }, (_, index) => [
      0xd1,
      0x24,
      index,
      ...(index + 1 === count
        ? branch(0x14, 2)
        : branch(0x13, 7 * (count - index - 1))),
    ]);
    return inferAvm2(
      Buffer.from([...tests.flat(), 0xc2, 1, 0x47]),
      {
        integers: [0],
        unsigned: [0],
        doubles: [NaN],
        strings: [""],
        names: [null],
        qualifiedNames: new Set<number>(),
      },
      new Budget(budget),
      { locals: 2, maxStack: 2, scopeLimit: 0, parameterNames: ["index"] },
    );
  };
  expect(many(32)).toMatchObject({ status: "inferred" });
  expect(many(33)).toMatchObject({ status: "limited" });
  expect(many(32, 890)).toMatchObject({ status: "limited" });
});
