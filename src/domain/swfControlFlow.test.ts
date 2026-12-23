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
    source: "function f(x) {\n  return x;\n}\nplay();",
  });
});
it("accepts a register-free DefineFunction2 with a terminated body", () => {
  expect(infer([0x8e, 9, 0, 102, 0, 0, 0, 0, 0, 0, 2, 0, 7, 0])).toEqual({
    status: "inferred",
    source: "function f() {\n  stop();\n}",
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
