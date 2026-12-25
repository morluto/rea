import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...body: number[]) => [0x96, body.length, 0, ...body];
const jump = (n: number, op = 0x99) => [op, 2, 0, n & 255, (n >> 8) & 255];
const value = (n: number) => push(7, n, 0, 0, 0);
const saved = [...push(4, 1), 0x87, 1, 0, 0];
const choose = (
  cases: [number, number][],
  fallback: number,
  blocks: number[][],
) => {
  const offsets = [0];
  for (const block of blocks) offsets.push(offsets.at(-1)! + block.length);
  const tests = cases.map(([n], i) => [
    ...push(...(i ? [4, 0] : []), 7, n, 0, 0, 0),
    0x66,
  ]);
  let remaining = tests.reduce((n, t) => n + t.length + 5, 5);
  return [
    ...saved,
    ...tests.flatMap((t, i) => {
      remaining -= t.length + 5;
      return [...t, ...jump(remaining + offsets[cases[i]![1]]!, 0x9d)];
    }),
    ...jump(offsets[fallback]!),
    ...blocks.flat(),
  ];
};
const infer = (code: number[], limit = 4096, parameters = ["i"]) => {
  const body = [...code, ...push(4, 1), 0x3e];
  const header = [
    102,
    0,
    parameters.length,
    0,
    4,
    0,
    0,
    ...parameters.flatMap((name, i) => [i + 1, ...Buffer.from(name), 0]),
    body.length & 255,
    body.length >> 8,
  ];
  return inferAvm1(
    Buffer.from([0x8e, header.length, 0, ...header, ...body, 0]),
    7,
    new Budget(limit),
  );
};

it("groups shared labels and keeps fallthrough, early return and the common tail", () => {
  const code = choose(
    [
      [1, 0],
      [2, 0],
      [3, 1],
      [4, 2],
    ],
    3,
    [[6], [7, ...jump(10)], [...value(9), 0x3e], [4]],
  );
  expect(infer(code)).toEqual({
    status: "inferred",
    source: [
      "var f = function(i) {",
      "  var register0 = i;",
      "  switch (register0) {",
      "    case 1:",
      "    case 2:",
      "      play();",
      "    case 3:",
      "      stop();",
      "      break;",
      "    case 4:",
      "      return 9;",
      "    default:",
      "      nextFrame();",
      "      break;",
      "  }",
      "  return i;",
      "};",
    ].join("\n"),
  });
});
it("handles a leading default that falls into a case", () => {
  const code = choose(
    [
      [1, 1],
      [2, 2],
    ],
    0,
    [[4], [6, ...jump(6)], [7, ...jump(0)]],
  );
  expect(infer(code)).toMatchObject({
    source: expect.stringContaining(
      "default:\n      nextFrame();\n    case 1:",
    ),
  });
});
it("keeps a fallback after terminal cases as a shared continuation", () => {
  const code = choose(
    [
      [1, 0],
      [2, 1],
    ],
    2,
    [
      [...value(1), 0x3e],
      [...value(2), 0x2a],
    ],
  );
  expect(infer(code)).toMatchObject({
    source: expect.stringContaining("throw 2;\n  }\n  return i;"),
  });
});
it("reuses a local selector in a nested switch before the outer break", () => {
  const inner = choose([[1, 0]], 1, [[6, ...jump(1)], [7]]);
  const code = choose([[2, 0]], 1, [[...inner, ...jump(1)], [4]]);
  const result = infer(code);
  expect(result).toMatchObject({ status: "inferred" });
  if (result.status === "inferred") {
    expect(result.source.match(/switch \(register0\)/gu)).toHaveLength(2);
    expect(result.source.match(/var register0/gu)).toHaveLength(1);
    expect(result.source).toContain("      }\n      break;\n    default:");
  }
});
it("keeps an if and jump comparing two register parameters", () => {
  const condition = [
    ...saved,
    ...push(4, 2),
    0x66,
    ...jump(5, 0x9d),
    ...jump(1),
    7,
  ];
  expect(infer(condition, 4096, ["i", "j"])).toEqual({
    status: "inferred",
    source: [
      "var f = function(i, j) {",
      "  var register0 = i;",
      "  if ((register0 === j)) {",
      "    stop();",
      "  } else {}",
      "  return i;",
      "};",
    ].join("\n"),
  });
});

it("still reports a truncated register in a comparison as malformed", () => {
  const code = [...saved, ...push(4), 0x66, ...jump(5, 0x9d), ...jump(1), 7];
  expect(infer(code)).toMatchObject({ status: "malformed" });
});

it("leaves a single comparison without a dispatch jump as an if", () => {
  expect(
    infer([...saved, ...value(1), 0x66, ...jump(1, 0x9d), 6]),
  ).toMatchObject({
    source: expect.stringContaining("if (!((register0 === 1)))"),
  });
});
it("declines duplicate labels, mismatched exits and jumps into a case", () => {
  const cases: [number, number][] = [
    [1, 0],
    [2, 1],
  ];
  for (const code of [
    choose(
      [
        [1, 0],
        [1, 1],
      ],
      2,
      [[6], [7], [4]],
    ),
    choose(cases, 2, [
      [6, ...jump(7)],
      [7, ...jump(2)],
      [4, 5],
    ]),
    choose(cases, 2, [[6, ...jump(1)], [7, 5], [4]]),
  ])
    expect(infer(code)).toMatchObject({ status: "unsupported" });
});
it("charges test literals and nested statements to the script budget", () => {
  const code = choose(
    [
      [1, 0],
      [2, 1],
    ],
    2,
    [[6, ...jump(2)], [7], [4]],
  );
  expect(infer(code, code.length + 75)).toMatchObject({ status: "limited" });
});
