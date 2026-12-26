import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm2 } from "./swfAvm2.js";

const pools = {
  integers: [0],
  unsigned: [0],
  doubles: [NaN],
  strings: ["", "ok", "no"],
  names: [null, "trace", "Widget"],
  qualifiedNames: new Set<number>(),
};
const infer = (code: number[], stack = 4, budget = 4096) =>
  inferAvm2(Buffer.from(code), pools, new Budget(budget), {
    maxStack: stack,
    locals: 4,
    parameterNames: ["flag", "x", "y"],
    scopeLimit: 1,
  });
const branch = (op: number, n: number) => [
  op,
  n & 255,
  (n >> 8) & 255,
  (n >> 16) & 255,
];
const choice = (first = [0xd2], second = [0xd3], op = 0x12) => [
  ...branch(op, first.length + 4),
  ...first,
  ...branch(0x10, second.length),
  ...second,
];
const ok = (source: string) => ({ status: "inferred", source });
it("joins one value per arm before the return", () => {
  expect(infer([0xd1, ...choice(), 0x48])).toEqual(
    ok("return (flag ? x : y);"),
  );
  expect(infer([0xd1, ...choice([0xd3], [0xd2], 0x11), 0x48])).toEqual(
    ok("return (!(flag) ? y : x);"),
  );
});
it("keeps pending operands and evaluation order around the whole choice", () => {
  expect(
    infer([0x24, 1, 0xd1, ...choice([0xd2], [0x24, 2]), 0xc5, 0x48]),
  ).toEqual(ok("return AVM2.add_i(1, (flag ? x : 2));"));
  expect(
    infer([
      0xd2,
      0xd2,
      0x24,
      0,
      ...choice([0x24, 1], [0x24, 0], 0x0e),
      0xc5,
      0x48,
    ]),
  ).toEqual(ok("return AVM2.add_i(x, ((x > 0) ? 1 : 0));"));
});
it("preserves a pending call receiver and a scope lookup", () => {
  const strings = choice([0x2c, 1, 0x82], [0x2c, 2, 0x82]);
  expect(infer([0x60, 2, 0xd1, ...strings, 0x4f, 1, 1, 0x47])).toEqual(
    ok('(Widget).trace((flag ? "ok" : "no"));'),
  );
  expect(infer([0x5d, 1, 0xd1, ...strings, 0x4f, 1, 1, 0x47])).toEqual(
    ok('trace((flag ? "ok" : "no"));'),
  );
});
const repeating = (test: number[], target = 0) => {
  const call = [0x5d, 1, 0xd3, 0x4f, 1, 1];
  return [
    ...test,
    ...branch(0x12, call.length + 4),
    ...call,
    ...branch(0x10, target - test.length - call.length - 8),
    0x47,
  ];
};
it.each([0, 1])(
  "repeats the whole choice from its label or first operand at %i",
  (target) => {
    const test = [0x09, 0xd1, ...choice()];
    expect(infer(repeating(test, target))).toEqual(
      ok("while ((flag ? x : y)) {\n  trace(y);\n}"),
    );
  },
);
it("declines a back edge to just one arm of a joined choice", () => {
  const test = [0xd1, ...choice()];
  expect(infer(repeating(test, test.length - 1))).toMatchObject({
    status: "unsupported",
  });
});
it("repeats the whole boolean default or leaves the loop opaque", () => {
  const test = [0x27, 0xd1, ...branch(0x12, 3), 0x29, 0xd2, 0x76];
  expect(infer(repeating(test))).toEqual(
    ok("while ((flag ? Boolean(x) : false)) {\n  trace(y);\n}"),
  );
  expect(infer(repeating(test, 7))).toMatchObject({ status: "unsupported" });
});
it("restores the outermost test after nested values join", () => {
  const test = [0xd1, ...choice([0xd3], [0xd2, ...choice()])];
  expect(infer(repeating(test))).toEqual(
    ok("while ((flag ? y : (x ? x : y))) {\n  trace(y);\n}"),
  );
  expect(infer(repeating(test, test.length - 1))).toMatchObject({
    status: "unsupported",
  });
});
it("emits a local assignment only after both arms join", () => {
  expect(infer([0xd1, ...choice(), 0x73, 0xd6, 0xd2, 0x48])).toEqual(
    ok("x = int((flag ? x : y));\nreturn x;"),
  );
});
it("preserves calls inside the selected arm", () => {
  expect(
    infer([0xd1, ...choice([0xd2, 0x46, 1, 0], [0xd3, 0x46, 1, 0]), 0x48]),
  ).toEqual(ok("return (flag ? (x).trace() : (y).trace());"));
});
it("nests choices in either arm without flattening them", () => {
  const inner = [0xd2, ...choice([0x24, 1], [0x24, 0])];
  expect(infer([0xd1, ...choice(inner, [0xd3]), 0x48])).toEqual(
    ok("return (flag ? (x ? 1 : 0) : y);"),
  );
  expect(infer([0xd1, ...choice([0xd3], inner), 0x48])).toEqual(
    ok("return (flag ? y : (x ? 1 : 0));"),
  );
});
it.each([
  [0xd1, ...choice([0xd2, 0xd3], [0xd2]), 0x48],
  [0xd1, ...choice([0xd2], [0xd3, 0xd2]), 0x48],
  [0xd1, ...choice([0xd2], [2]), 0x48],
  [0xd1, ...choice([2], [0xd3]), 0x48],
  [0xd1, ...choice([0xd2, 0xd7, 0xd2], [0xd3]), 0x48],
  [0xd1, ...choice([0xd2], [0xd3, 0xd6, 0xd3]), 0x48],
  [0xd2, 0xd1, ...choice([0x73, 0xd3], [0xd2]), 0xc5, 0x48],
  [0xd2, 0xd1, ...choice([0xd3], [0x73, 0xd2]), 0xc5, 0x48],
  [0xd1, ...choice([0x5d, 1], [0x5d, 1]), 0x48],
  [0xd1, ...choice([0xd0, 0x30, 0xd2], [0xd3]), 0x48],
  [0xd1, ...choice([0xd2], [0xd3, 0x48]), 0x47],
])(
  "declines uneven stacks, replaced operands and mixed statements %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);
it("limits the combined expression and keeps counting saved operands", () => {
  const code = [0xd2, 0xd1, ...choice(), 0xc5, 0x48];
  expect(infer(code, 1)).toMatchObject({ status: "malformed" });
  expect(infer(code, 2, code.length + 10)).toMatchObject({ status: "limited" });
});
it("checks the join against instruction boundaries", () => {
  expect(
    infer([0xd1, ...branch(0x12, 5), 0xd2, ...branch(0x10, 1), 0x24, 0, 0x48]),
  ).toEqual({ status: "malformed", offset: 11 });
});

it.each([
  [0x27, 0x12, "(flag ? Boolean(x) : false)"],
  [0x26, 0x11, "(!(flag) ? Boolean(x) : true)"],
] as const)("preserves a short-circuit default %i", (value, op, expected) => {
  expect(
    infer([value, 0xd1, ...branch(op, 3), 0x29, 0xd2, 0x76, 0x48]),
  ).toEqual(ok("return " + expected + ";"));
});
it("can use a short-circuit value as another branch test", () => {
  expect(
    infer([
      0x27,
      0xd1,
      ...branch(0x12, 3),
      0x29,
      0xd2,
      0x76,
      ...branch(0x12, 2),
      0xd3,
      0x48,
      0x27,
      0x48,
    ]),
  ).toEqual(
    ok("if ((flag ? Boolean(x) : false)) {\n  return y;\n}\nreturn false;"),
  );
});
it("retains earlier operands under a boolean default", () => {
  expect(
    infer([
      0x60,
      2,
      0x27,
      0xd1,
      ...branch(0x12, 3),
      0x29,
      0xd2,
      0x76,
      0x4f,
      1,
      1,
      0x47,
    ]),
  ).toEqual(ok("(Widget).trace((flag ? Boolean(x) : false));"));
});
it.each([
  [0xd2, 0xd1, ...branch(0x12, 2), 0x29, 0xd3, 0x48],
  [0x27, 0xd1, ...branch(0x12, 1), 0x29, 0x48],
  [0x27, 0xd1, ...branch(0x12, 3), 0x29, 0xd2, 0xd3, 0x48],
  [0x27, 0xd1, ...branch(0x12, 4), 0x29, 0xd2, 0xd7, 0xd3, 0x48],
  [0x27, 0xd1, ...branch(0x12, 6), 0x29, 0xd2, ...branch(0x10, 1), 0xd3, 0x48],
])(
  "keeps deferred defaults and unbalanced replacement paths opaque %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);

const nestedReturns = [
  0xd1,
  0x96,
  ...branch(0x12, 17),
  0xd2,
  ...branch(0x12, 6),
  0xd3,
  0x48,
  ...branch(0x10, 2),
  0x27,
  0x48,
  ...branch(0x10, 2),
  0x26,
  0x48,
];
it("follows nested boolean returns when the unreachable jumps join", () => {
  expect(infer(nestedReturns)).toEqual(
    ok(
      "if (!(flag)) {\n  if (x) {\n    return y;\n  }\n  return false;\n}\nreturn true;",
    ),
  );
});
it.each([
  nestedReturns.with(14, 1),
  nestedReturns.with(14, 3),
  nestedReturns.with(19, 0x02),
  nestedReturns.with(20, 1),
  [
    ...nestedReturns.slice(0, 17),
    0x02,
    0x24,
    0x10,
    0x02,
    0x02,
    0x48,
    0x26,
    0x48,
  ],
])(
  "requires the outer jump to follow a terminal instruction at the exact join %#",
  (...code) => {
    expect(infer(code)).toMatchObject({ status: "unsupported" });
  },
);
