import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...data: number[]) => [0x96, data.length, 0, ...data];
const variable = (name: string) => [0, ...Buffer.from(name), 0];
const integer = (n: number) => [7, n, 0, 0, 0];
const read = (name: string) => [...push(...variable(name)), 0x1c];
const assign = (name: string, local = false) => [
  ...push(...variable(name), ...integer(0)),
  local ? 0x3c : 0x1d,
];
const step = (name: string, code: number, source = name) => [
  ...push(...variable(name), ...variable(source)),
  0x1c,
  code,
  0x1d,
];
const loop = (body: number[], delta = 0) => {
  const test = [...read("i"), ...push(...integer(5)), 0x48, 0x12];
  const back = delta - (test.length + body.length + 10);
  return [
    ...test,
    0x9d,
    2,
    0,
    body.length + 5,
    0,
    ...body,
    0x99,
    2,
    0,
    back & 255,
    (back >> 8) & 255,
  ];
};
const infer = (code: number[], version = 7, budget = 4096) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(budget));

it.each([
  [0x50, "++"],
  [0x51, "--"],
] as const)(
  "recovers numeric step %i only when the write targets the input",
  (op, sign) => {
    expect(infer(step("i", op))).toEqual({
      status: "inferred",
      source: `i${sign};`,
    });
    expect(infer(step("other", op, "i"))).toEqual({
      status: "inferred",
      source: `other = (+(i) ${sign[0]} 1);`,
    });
  },
);
it("coerces a string before an increment and leaves the original value alone", () => {
  expect(infer([...push(...variable("2")), 0x50, 0x26])).toEqual({
    status: "inferred",
    source: 'trace((+("2") + 1));',
  });
});
it("recognizes a counted loop from a Flasm action sequence", () => {
  expect(
    infer([
      ...assign("i"),
      ...loop([...read("i"), 0x26, ...step("i", 0x50)]),
      7,
    ]),
  ).toEqual({
    status: "inferred",
    source: "for (i = 0; (i < 5); i++) {\n  trace(i);\n}\nstop();",
  });
});
it("keeps the scope of a declared counter and an empty loop body", () => {
  expect(infer([...assign("i", true), ...loop(step("i", 0x51))])).toEqual({
    status: "inferred",
    source: "for (var i = 0; (i < 5); i--) {}",
  });
});
it.each([
  [
    assign("other"),
    step("i", 0x50),
    "other = 0;\nwhile ((i < 5)) {\n  i++;\n}",
  ],
  [
    [...assign("i"), 7],
    step("i", 0x50),
    "i = 0;\nstop();\nwhile ((i < 5)) {\n  i++;\n}",
  ],
  [
    assign("i"),
    [...step("i", 0x50), 7],
    "i = 0;\nwhile ((i < 5)) {\n  i++;\n  stop();\n}",
  ],
  [[], step("i", 0x50), "while ((i < 5)) {\n  i++;\n}"],
] as const)(
  "leaves unrelated statements in place for case %#",
  (before, body, source) => {
    expect(infer([...before, ...loop([...body])])).toEqual({
      status: "inferred",
      source,
    });
  },
);
it("consumes the initializer only once", () => {
  const body = loop(step("i", 0x50));
  expect(infer([...assign("i"), ...body, ...body])).toEqual({
    status: "inferred",
    source: "for (i = 0; (i < 5); i++) {}\nwhile ((i < 5)) {\n  i++;\n}",
  });
});
it("rejects a back edge into the condition", () => {
  expect(infer([...assign("i"), ...loop(step("i", 0x50), 1)])).toMatchObject({
    status: "unsupported",
  });
});
it.each([0x50, 0x51])("checks operand, version and budget for %i", (op) => {
  expect(infer([op])).toEqual({ status: "malformed", offset: 0 });
  expect(infer([...read("i"), op, 0x26], 4)).toMatchObject({
    status: "unsupported",
  });
  expect(infer([...read("i"), op, 0x26], 7, 15)).toMatchObject({
    status: "limited",
  });
  expect(infer([...read("j"), ...step("i", op), 0x26])).toMatchObject({
    status: "unsupported",
  });
});
