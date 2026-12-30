import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...items: number[]) => [0x96, items.length, 0, ...items];
const word = (s: string) => push(0, ...Buffer.from(s), 0);
const integer = (n: number) => push(7, n, 0, 0, 0);
const jump = (n: number) => [0x99, 2, 0, n & 255, (n >> 8) & 255];
const test = (values: number[], n: number) => [
  0x4c,
  ...values,
  0x66,
  0x9d,
  2,
  0,
  n & 255,
  (n >> 8) & 255,
];
const mode = [...word("mode"), 0x1c];
const otherwise = [0x17, ...word("other"), 0x26, ...jump(9)];
const choices = [...test(integer(0), 32), ...test(integer(1), 24)];
const actions = [0x17, 7, ...jump(2), 0x17, 6];
const complete = [...choices, ...otherwise, ...actions, 4];
const infer = (code: number[], version = 7, budget = 4096) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(budget));

it("recovers a Flasm switch and leaves the common tail outside", () => {
  expect(infer([...mode, ...complete])).toEqual({
    status: "inferred",
    source: [
      "switch (mode) {",
      "  case 0:",
      "    stop();",
      "    break;",
      "  case 1:",
      "    play();",
      "    break;",
      "  default:",
      '    trace("other");',
      "    break;",
      "}",
      "nextFrame();",
    ].join("\n"),
  });
});
it("evaluates a call selector once and groups shared target labels", () => {
  const selector = [...integer(0), ...word("choose"), 0x3d];
  const tail = [...test(word("fast"), 6), 0x17, ...jump(2), 0x17, 6];
  expect(
    infer([...selector, ...test(integer(5), tail.length - 2), ...tail]),
  ).toEqual({
    status: "inferred",
    source: [
      "switch (choose()) {",
      "  case 5:",
      '  case "fast":',
      "    play();",
      "    break;",
      "}",
    ].join("\n"),
  });
});
it("groups labels that share a body after a different case", () => {
  expect(
    infer([
      ...mode,
      ...test(integer(0), 36),
      ...test(integer(1), 28),
      ...test(integer(2), 6),
      0x17,
      ...jump(14),
      0x17,
      7,
      ...jump(7),
      0x17,
      6,
      ...jump(0),
      4,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "switch (mode) {",
      "  case 0:",
      "  case 2:",
      "    stop();",
      "    break;",
      "  case 1:",
      "    play();",
      "    break;",
      "}",
      "nextFrame();",
    ].join("\n"),
  });
});
it("falls through only when a jump skips the next selector pop", () => {
  const fall = [0x17, 7, ...jump(1), 0x17, 6];
  expect(infer([...mode, ...choices, ...otherwise, ...fall, 4])).toEqual({
    status: "inferred",
    source: [
      "switch (mode) {",
      "  case 0:",
      "    stop();",
      "  case 1:",
      "    play();",
      "    break;",
      "  default:",
      '    trace("other");',
      "    break;",
      "}",
      "nextFrame();",
    ].join("\n"),
  });
});

it("does not treat a jump into a case body as fallthrough", () => {
  const skip = [0x17, 7, ...jump(2), 0x17, 6, 4];
  expect(
    infer([
      ...mode,
      ...choices,
      ...otherwise.slice(0, -5),
      ...jump(10),
      ...skip,
    ]),
  ).toMatchObject({
    status: "unsupported",
  });
});

it("keeps cases whose bodies appear in the opposite order", () => {
  expect(
    infer([
      ...mode,
      ...test(integer(0), 39),
      ...test(integer(1), 17),
      ...otherwise,
      ...actions,
      4,
    ]),
  ).toEqual({
    status: "inferred",
    source: [
      "switch (mode) {",
      "  case 1:",
      "    stop();",
      "    break;",
      "  case 0:",
      "    play();",
      "    break;",
      "  default:",
      '    trace("other");',
      "    break;",
      "}",
      "nextFrame();",
    ].join("\n"),
  });
});
it("uses the current constant pool for one label", () => {
  const pool = [0x88, 4, 0, 1, 0, 65, 0];
  expect(
    infer([
      ...pool,
      ...mode,
      ...test(push(8, 0), 6),
      0x17,
      ...jump(2),
      0x17,
      7,
    ]),
  ).toEqual({
    status: "inferred",
    source: 'switch (mode) {\n  case "A":\n    stop();\n    break;\n}',
  });
});
it("keeps a nested conditional inside a switch case", () => {
  const body = [0x17, ...push(5, 1), 0x9d, 2, 0, 1, 0, 7];
  expect(
    infer([
      ...mode,
      ...test(integer(1), 6),
      0x17,
      ...jump(body.length),
      ...body,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "switch (mode) {\n  case 1:\n    if (!(true)) {\n      stop();\n    }\n    break;\n}",
  });
});
it.each([
  [0x4c, 0x17],
  [...test(integer(1), 6), 7, ...jump(2), 0x17, 7],
  [...test(integer(1), 6), 0x17, ...jump(2), 7, 7],
  [...test(integer(1), 6), 0x17, ...jump(2), 0x17, 0x26],
  [...test(integer(1), 6), 0x17, ...jump(2), 0x17, 0x12],
  [...test(integer(1), 6), 0x17, ...jump(20), 0x17, 7],
  [...test(integer(1), 6), 0x17, ...jump(0), 0x17, 7],
  [...test(integer(1), -1), 0x17, ...jump(2), 0x17, 7],
  [...test(integer(1), 28672), 0x17, ...jump(2), 0x17, 7],
  [...test(push(5, 1, 5, 0), 6), 0x17, ...jump(2), 0x17, 7],
  [...test(push(8, 2), 6), 0x17, ...jump(2), 0x17, 7],
  [...test(integer(0), 32), ...test(integer(0), 24), ...otherwise, ...actions],
  [...choices, ...otherwise, 0x17, 7, ...jump(0), 0x17, 6],
  [...choices, ...otherwise, 0x17, 7, 7, 7, 7, 7, 7, 0x17, 6],
  [0x4c, 0x96, 255, 255, 0],
  [0x4c, ...integer(1), 0x66, 0x9d, 2, 0, 6],
  [0x4c, ...integer(1), 0x49, 0x9d, 2, 0, 6, 0, 0x17, ...jump(2), 0x17, 7],
])(
  "declines an incomplete, non-strict or ambiguous dispatch %#",
  (...bytes) => {
    expect(["malformed", "unsupported"]).toContain(
      infer([...mode, ...bytes]).status,
    );
  },
);
it("requires strict comparison support and a balanced stack", () => {
  expect(infer([...mode, ...complete], 5)).toMatchObject({
    status: "unsupported",
  });
  expect(infer([...mode, ...mode, ...complete])).toMatchObject({
    status: "unsupported",
  });
  expect(infer([...mode, ...complete], 7, 104)).toMatchObject({
    status: "limited",
  });
});
