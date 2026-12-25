import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...body: number[]) => [0x96, body.length, 0, ...body];
const word = (name: string) => push(0, ...Buffer.from(name), 0);
const number = (n: number) => push(7, n, 0, 0, 0);
const get = (name: string) => [...word(name), 0x1c];
const slot = (n: number) => push(4, n);
const store = (n: number) => [0x87, 1, 0, n];
const branch = (body: number[]) => [
  ...get("Board"),
  0x9d,
  2,
  0,
  body.length,
  0,
  ...body,
];
const constructor = [0x8e, 8, 0, 0, 0, 0, 3, 0x19, 0, 0, 0];
const install = [
  ...get("_global"),
  ...word("Board"),
  ...constructor,
  ...store(0),
  0x4f,
  ...slot(0),
  ...word("prototype"),
  0x4e,
  ...store(1),
  0x17,
];
const flags = [
  ...number(1),
  ...push(2),
  ...slot(1),
  ...number(3),
  ...word("ASSetPropFlags"),
  0x3d,
  0x17,
];
const infer = (bytes: number[], budget = 4096) =>
  inferAvm1(Buffer.from([...bytes, 0]), 7, new Budget(budget));

it("keeps class registration and the prototype reference under the same guard", () => {
  expect(infer(branch([...install, ...flags]))).toEqual({
    status: "inferred",
    source: [
      "if (!(Board)) {",
      "  var register0;",
      '  (_global)["Board"] = (register0 = function() {});',
      '  var register1 = (register0)["prototype"];',
      "  ASSetPropFlags(register1, null, 1);",
      "}",
    ].join("\n"),
  });
});
const call = (name: string) => [...number(0), ...word(name), 0x3d];
it("keeps a computed key ahead of the stored value on a fresh object", () => {
  expect(
    infer([
      ...number(0),
      0x43,
      ...call("key"),
      ...call("create"),
      ...store(2),
      0x4f,
    ]),
  ).toEqual({
    status: "inferred",
    source: "var register2;\n({})[key()] = (register2 = create());",
  });
});
it("declines a computed key when the receiver could be the timeline", () => {
  expect(
    infer([
      ...call("target"),
      ...call("key"),
      ...call("create"),
      ...store(2),
      0x4f,
    ]),
  ).toMatchObject({ status: "unsupported" });
});
it("preserves the order of the receiver and stored value", () => {
  expect(
    infer([
      ...call("target"),
      ...word("child"),
      ...call("create"),
      ...store(2),
      0x4f,
      ...slot(2),
      ...word("next"),
      ...number(5),
      ...store(2),
      0x4f,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      'var register2;\n(target())["child"] = (register2 = create());\n(register2)["next"] = (register2 = 5);',
  });
});
it("preserves updates to a previously assigned global register", () => {
  expect(
    infer([
      ...number(1),
      ...store(0),
      0x17,
      ...branch([...number(2), ...store(0), 0x17]),
      ...slot(0),
      0x26,
    ]),
  ).toEqual({
    status: "inferred",
    source:
      "var register0 = 1;\nif (!(Board)) {\n  register0 = 2;\n}\ntrace(register0);",
  });
});
it("does not export a new branch register or shadow a variable outside the guard", () => {
  const name = [...get("register0"), 0x26];
  for (const code of [
    [...branch(install), ...slot(0), 0x26],
    [...branch(install), ...flags],
    [...branch(install), ...name],
    [...name, ...branch(install)],
    [...branch(install), ...branch(flags)],
  ])
    expect(infer(code)).toMatchObject({ status: "unsupported" });
});
it("declines a variable with the same spelling as an unbound register in a call", () => {
  expect(
    infer([...get("register1"), ...number(1), ...word("use"), 0x3d, 0x17]),
  ).toMatchObject({ status: "unsupported" });
});
it("checks the timeline key before combining a register and a member store", () => {
  expect(
    infer([
      ...get("this"),
      ...word("register0"),
      ...constructor,
      ...store(0),
      0x4f,
    ]),
  ).toMatchObject({ status: "unsupported" });
});
it("does not move a store past unrelated pending operands", () => {
  expect(
    infer([
      ...get("Board"),
      ...word("key"),
      ...number(3),
      ...store(1),
      0x17,
      0x4f,
    ]),
  ).toMatchObject({ status: "unsupported" });
});
it("charges the guard, declaration and inline assignment to the source budget", () => {
  const code = branch([...install, ...flags]);
  expect(infer(code, code.length + 64)).toMatchObject({ status: "limited" });
});
