import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const branch = (op: number, delta: number) => [
  op,
  delta & 255,
  (delta >> 8) & 255,
  (delta >> 16) & 255,
];
const trace = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
const loop = (
  body: readonly number[],
  test: readonly number[],
  op: number,
  extra = 0,
) => [
  ...branch(0x10, body.length + 1),
  0x09,
  ...body,
  ...test,
  ...branch(op, -(body.length + test.length + 5) + extra),
];
const infer = (code: number[], budget = 4096) => {
  const abc = inspectAbc(
    traceAbc([...code, 0x47], { locals: 2, signature: [1, 0, 0, 0, 0] }),
    new Budget(budget),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};

it.each([
  [[0xd1], 0x11, "arg1"],
  [[0xd1], 0x12, "!(arg1)"],
  [[0xd1, 0x24, 5], 0x15, "(arg1 < 5)"],
  [[0xd1, 0x24, 5], 0x18, "(arg1 >= 5)"],
  [[0xd1, 0x28], 0x0f, "!((arg1 >= NaN))"],
  [[0xd1, 0x26], 0x1a, "(arg1 !== true)"],
  [[0xd1, 0x46, 1, 0], 0x11, "(arg1).trace()"],
] as const)(
  "inverts the jump layout without reversing the condition in case %#",
  (test, op, condition) => {
    expect(infer(loop(trace, test, op))).toEqual({
      status: "inferred",
      source: `while (${condition}) {\n  trace("hello");\n}`,
    });
  },
);
it("does not move statements across either loop boundary", () => {
  const first = loop(trace, [0xd1], 0x11);
  const second = loop([], [0xd1], 0x12);
  expect(infer([...trace, ...first, ...second, ...trace])).toEqual({
    status: "inferred",
    source: [
      'trace("hello");',
      "while (arg1) {",
      '  trace("hello");',
      "}",
      "while (!(arg1)) {}",
      'trace("hello");',
    ].join("\n"),
  });
});
it.each([
  [loop(trace, [0xd1], 0x11, 1), "unsupported"],
  [loop(trace, [0xd1], 0x11, -1), "unsupported"],
  [loop(trace, [0xd1], 0x11, -5), "malformed"],
  [loop(trace, [0xd1], 0x10), "unsupported"],
  [loop([0x47], [0xd1], 0x11), "unsupported"],
  [loop([0xd0, 0x30], [0xd1], 0x11), "unsupported"],
  [loop([0x09], [0xd1], 0x11), "unsupported"],
  [loop([0xd1], [0xd1], 0x11), "unsupported"],
  [loop(trace, [...trace, 0xd1], 0x11), "unsupported"],
  [loop(trace, [0xd1, 0xd1], 0x11), "unsupported"],
  [loop(trace, [], 0x11), "malformed"],
  [loop(trace, [0xd1], 0x15), "malformed"],
  [[0xd1, ...loop(trace, [0xd1], 0x11)], "unsupported"],
  [[...branch(0x10, 2), 0x09, 0x24, 3, 0x48], "malformed"],
  [[...branch(0x10, 1), 0x09, 0x47], "unsupported"],
  [[...branch(0x10, 2), 0x02, 0x02, 0x26, ...branch(0x11, -7)], "unsupported"],
  [loop(loop(trace, [0xd1], 0x11), [0xd1], 0x11), "unsupported"],
] as const)("rejects an unbalanced or unstructured loop %#", (code, status) => {
  expect(infer([...code])).toMatchObject({ status });
});

it("keeps a Haxe counter initialized before the jump and returned after the test", () => {
  const abc = inspectAbc(
    traceAbc(
      [
        0x24, 0, 0x73, 0xd6, 0x10, 3, 0, 0, 0x09, 0xc2, 2, 0xd2, 0xd1, 0x15,
        0xf7, 0xff, 0xff, 0xd2, 0x48,
      ],
      { signature: [1, 0, 0, 0, 0], locals: 3 },
    ),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  expect(abc.methods[0]!.reconstruction).toEqual({
    status: "inferred",
    source: [
      "var local2 = int(0);",
      "while ((local2 < arg1)) {",
      "  local2 = int(int(local2) + 1);",
      "}",
      "return local2;",
    ].join("\n"),
  });
});
