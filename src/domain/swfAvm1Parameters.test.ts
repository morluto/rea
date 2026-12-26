import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const name = (text: string) => [...Buffer.from(text), 0];
const push = (text: string) => [0x96, text.length + 2, 0, 0, ...name(text)];
const read = (text: string) => [...push(text), 0x1c, 0x3e];
const fn = (params: string[], body: number[], label = "pick") => {
  const header = [
    ...name(label),
    params.length,
    0,
    ...params.flatMap(name),
    body.length,
    0,
  ];
  return [0x9b, header.length, 0, ...header, ...body];
};
const infer = (version: number, bytes: number[]) =>
  inferAvm1(Buffer.from([...bytes, 0]), version, new Budget(4096));

it.each([5, 6])(
  "uses the declared spelling of a SWF %i parameter",
  (version) => {
    expect(infer(version, fn(["Answer"], read("ANSWER")))).toEqual({
      status: "inferred",
      source: "var pick = function(Answer) {\n  return Answer;\n};",
    });
  },
);
it("keeps a differently spelled variable separate in SWF 7", () => {
  expect(infer(7, fn(["Answer"], read("ANSWER")))).toMatchObject({
    source: expect.stringContaining("return ANSWER;"),
  });
});
it("uses the closest matching parameter through nested functions", () => {
  const inner = fn(["FIRST"], read("First"), "inner");
  const outer = fn(["first"], inner);
  expect(infer(6, outer)).toMatchObject({
    source: expect.stringContaining("return FIRST;"),
  });
  expect(infer(6, fn(["first"], fn([], read("First"), "inner")))).toMatchObject(
    {
      source: expect.stringContaining("return first;"),
    },
  );
});
it("rejects aliases in the same parameter list only before SWF 7", () => {
  const code = fn(["first", "First"], read("First"));
  for (const version of [5, 6])
    expect(infer(version, code)).toEqual({ status: "unsupported", offset: 0 });
  expect(infer(7, code)).toMatchObject({
    source: expect.stringContaining("function(first, First)"),
  });
});
it("keeps differently spelled references to register-only parameters unavailable", () => {
  const body = read("FIRST");
  const header = [
    ...name("pick"),
    1,
    0,
    1,
    0,
    0,
    1,
    ...name("First"),
    body.length,
    0,
  ];
  const code = [0x8e, header.length, 0, ...header, ...body];
  expect(infer(6, code)).toMatchObject({ status: "unsupported" });
  expect(infer(7, code)).toMatchObject({
    source: expect.stringContaining("return FIRST;"),
  });
});
it("does not let a parameter shadow a printed timeline operation", () => {
  const code = fn(["NextFrame"], [0x04]);
  expect(infer(6, code)).toMatchObject({ status: "unsupported" });
  expect(infer(7, code)).toMatchObject({ status: "inferred" });
});
