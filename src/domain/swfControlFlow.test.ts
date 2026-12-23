import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const condition = [0x96, 2, 0, 5, 1];
const branch = (size: number) => [0x9d, 2, 0, size, 0];
const jump = (size: number) => [0x99, 2, 0, size & 255, (size >> 8) & 255];
const infer = (code: number[]) =>
  inferAvm1(Buffer.from([...code, 0]), 7, new Budget(8192));

it("recovers an action skipped by a conditional jump", () => {
  expect(infer([...condition, ...branch(1), 7])).toEqual({
    status: "inferred",
    source: "if (!(true)) {\n  stop();\n}",
  });
});
it("reverses the fall-through and taken arms without reversing effects", () => {
  expect(infer([...condition, ...branch(6), 7, ...jump(1), 6, 4])).toEqual({
    status: "inferred",
    source: "if (true) {\n  play();\n} else {\n  stop();\n}\nnextFrame();",
  });
});
it("requires a loop back edge to reach the beginning of the test", () => {
  expect(infer([...condition, ...branch(6), 7, ...jump(-16)])).toEqual({
    status: "inferred",
    source: "while (!(true)) {\n  stop();\n}",
  });
  expect(infer([...condition, ...branch(6), 7, ...jump(-15)])).toMatchObject({
    status: "unsupported",
  });
});
it("reads a named function with a parameter and a body outside the action length", () => {
  const code = [0x96, 3, 0, 0, 120, 0, 0x1c, 0x3e];
  expect(
    infer([0x9b, 8, 0, 102, 0, 1, 0, 120, 0, code.length, 0, ...code, 6]),
  ).toEqual({
    status: "inferred",
    source: "var f = function(x) {\n  return x;\n};\nplay();",
  });
});
it("accepts a register-free DefineFunction2 with a terminated body", () => {
  expect(infer([0x8e, 9, 0, 102, 0, 0, 0, 0, 0, 0, 2, 0, 7, 0])).toEqual({
    status: "inferred",
    source: "var f = function() {\n  stop();\n};",
  });
});
it.each([
  [...condition, ...branch(2), 0x96, 2, 0, 5, 1],
  [...condition, ...branch(4), 7],
  [0x9b, 6, 0, 102, 0, 0, 0, 4, 0, 6],
  [0x9b, 6, 0, 102, 0, 5, 0, 0, 0],
])("does not cross region boundaries %#", (...code) => {
  expect(infer(code)).toMatchObject({ status: "malformed" });
});
it("does not merge an unknown operand stack or a changed constant pool", () => {
  expect(infer([...condition, ...branch(5), ...condition, 0x26])).toMatchObject(
    { status: "unsupported" },
  );
  expect(infer([...condition, ...branch(5), 0x88, 2, 0, 0, 0])).toMatchObject({
    status: "unsupported",
  });
});
it("withholds a loop that would move a timeline action outside the condition", () => {
  expect(infer([...condition, 6, ...branch(6), 7, ...jump(-17)])).toMatchObject(
    { status: "unsupported" },
  );
});
it("bounds nested blocks without consuming the JavaScript call stack", () => {
  let code = [7];
  for (let i = 0; i < 64; i++)
    code = [
      ...condition,
      0x9d,
      2,
      0,
      code.length & 255,
      code.length >> 8,
      ...code,
    ];
  expect(infer(code)).toMatchObject({ status: "limited" });
});

it("binds a named function where its definition replaces an earlier value", () => {
  const assign = [0x96, 8, 0, 0, 102, 0, 7, 1, 0, 0, 0, 0x1d];
  const define = [0x9b, 6, 0, 102, 0, 0, 0, 0, 0];
  const trace = [0x96, 3, 0, 0, 102, 0, 0x1c, 0x26];
  expect(infer([...assign, ...define, ...trace])).toEqual({
    status: "inferred",
    source: "f = 1;\nvar f = function() {};\ntrace(f);",
  });
});
it("reads the loop variable again after the body changes it", () => {
  const test = [0x96, 3, 0, 0, 120, 0, 0x1c];
  const assign = [0x96, 5, 0, 0, 120, 0, 5, 1, 0x1d];
  const size = test.length + 5 + assign.length + 5;
  expect(
    infer([...test, ...branch(assign.length + 5), ...assign, ...jump(-size)]),
  ).toEqual({
    status: "inferred",
    source: "while (!(x)) {\n  x = true;\n}",
  });
  expect(
    infer([
      ...test,
      ...branch(assign.length + 5),
      ...assign,
      ...jump(-size + 6),
    ]),
  ).toMatchObject({ status: "unsupported" });
});

const literal = (text: string) => {
  const bytes = [...Buffer.from(text)];
  return [0x96, bytes.length + 2, 0, 0, ...bytes, 0];
};
const callback = (body: number[]) => [
  0x9b,
  5,
  0,
  0,
  0,
  0,
  body.length,
  0,
  ...body,
];

it("keeps an anonymous callback on the stack until the prototype assignment", () => {
  const target = [...literal("Widget"), 0x1c, ...literal("prototype"), 0x4e];
  const body = [...literal("this"), 0x1c, ...literal("label"), 0x4e, 0x26];
  expect(
    infer([...target, ...literal("onRelease"), ...callback(body), 0x4f, 6]),
  ).toEqual({
    status: "inferred",
    source:
      '((Widget)["prototype"])["onRelease"] = function() {\n  trace((this)["label"]);\n};\nplay();',
  });
});
it("returns an anonymous DefineFunction2 with its own parameter scope", () => {
  const read = [...literal("arg"), 0x1c, 0x3e];
  const inner = [
    0x8e,
    13,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    ...Buffer.from("arg"),
    0,
    read.length,
    0,
    ...read,
    0x3e,
  ];
  expect(infer([...literal("factory"), ...callback(inner), 0x3c])).toEqual({
    status: "inferred",
    source:
      "var factory = function() {\n  return function(arg) {\n    return arg;\n  };\n};",
  });
});
it("does not bind an anonymous function or move it across an unrelated statement", () => {
  const fn = callback([7]);
  expect(infer(fn)).toMatchObject({ status: "unsupported" });
  expect(infer([...literal("handler"), ...fn, 6, 0x1d])).toMatchObject({
    status: "unsupported",
  });
  expect(
    infer([...literal("handler"), 0x9b, 6, 0, 0, 1, 0, 0, 0, 0, 0x1d]),
  ).toMatchObject({ status: "unsupported" });
  expect(
    infer([...literal("handler"), ...callback([0x96]), 0x1d]),
  ).toMatchObject({ status: "malformed" });
});
