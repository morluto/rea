import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...bytes: number[]) => [0x96, bytes.length, 0, ...bytes];
const integer = (n: number) => push(7, n, 0, 0, 0);
const flag = push(5, 1);
const jump = (code: number, delta: number) => [
  code,
  2,
  0,
  delta & 255,
  (delta >> 8) & 255,
];
const choice = (yes: number[], no: number[], test = flag, shift = 0) => [
  ...test,
  ...jump(0x9d, no.length + 5),
  ...no,
  ...jump(0x99, yes.length + shift),
  ...yes,
];

const infer = (code: number[], version = 7, budget = 8192) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(budget));

it.each([6, 7, 8])(
  "orders the taken and skipped values in SWF %i",
  (version) => {
    expect(
      infer([...choice(integer(3), integer(4)), 0x26, 7], version),
    ).toEqual({
      status: "inferred",
      source: "trace((true ? 3 : 4));\nstop();",
    });
  },
);

it("leaves earlier operands in place and reads both nested arms", () => {
  const yes = choice(integer(1), integer(2));
  const no = choice(integer(3), integer(4), [...flag, 0x12]);
  expect(infer([...integer(5), ...choice(yes, no), 0x47, 0x26])).toEqual({
    status: "inferred",
    source: "trace((5 + (true ? (true ? 1 : 2) : (!(true) ? 3 : 4))));",
  });
});

const word = (name: string) => push(0, ...Buffer.from(name), 0);
const get = (name: string) => [...word(name), 0x1c];
const call = (name: string) => [...integer(0), ...word(name), 0x3d];

it("discards a conditional only if both arms allow pop", () => {
  const calls = choice(call("yes"), call("no"), call("test"));
  expect(infer([...calls, 0x17])).toEqual({
    status: "inferred",
    source: "(test() ? yes() : no());",
  });
  const nested = choice([...word("field"), 0x3b], calls);
  expect(infer([...nested, 0x17])).toEqual({
    status: "inferred",
    source: "(true ? delete field : (test() ? yes() : no()));",
  });
  for (const arms of [choice(calls, integer(1)), choice(get("x"), calls)])
    expect(infer([...arms, 0x17]).status).toBe("unsupported");
});

const save = [...integer(7), 0x87, 1, 0, 0, 0x17];
const memberRead = (receiver: number[], key = get("key")) => {
  const body = [...receiver, ...key, 0x4e, 0x3e];
  return [0x8e, 9, 0, 102, 0, 0, 0, 1, 0, 0, body.length, 0, ...body];
};

it("reserves generated names when either arm can read the timeline", () => {
  for (const target of [
    choice(get("_root"), get("_parent")),
    choice(get("_global"), get("item")),
    choice(get("item"), choice(get("child"), get("this"))),
  ]) {
    const read = memberRead(target);
    expect(infer([...save, ...read]).status).toBe("unsupported");
    expect(infer([...read, ...save]).status).toBe("unsupported");
    expect(infer([...save, ...memberRead(target, word("label"))]).status).toBe(
      "inferred",
    );
  }
});

it("uses the movie's case rules for conditional receivers", () => {
  const read = memberRead(choice(get("item"), get("_ROOT")));
  expect(infer([...save, ...read], 6).status).toBe("unsupported");
  expect(infer([...save, ...read], 7).status).toBe("inferred");
  expect(
    infer([...save, ...memberRead(choice(get("left"), get("right")))]).status,
  ).toBe("inferred");
});

it("keeps a call in the chosen arm and evaluates the test once", () => {
  expect(
    infer([...choice(call("yes"), call("no"), call("test")), 0x26]),
  ).toMatchObject({
    source: "trace((test() ? yes() : no()));",
  });
});

it("requires a single value without statements on every path", () => {
  for (const value of [
    [],
    [7],
    [...integer(1), ...integer(2)],
    [7, ...integer(1)],
    [...integer(1), 0x26, ...integer(2)],
  ]) {
    for (const pair of [choice(value, integer(3)), choice(integer(3), value)])
      expect(infer([...pair, 0x26]).status).toBe("unsupported");
  }
  expect(infer([...integer(1), ...choice([7], [6]), 0x26]).status).toBe(
    "unsupported",
  );
});

it("keeps direct statement branches and rejects a value on a back edge", () => {
  expect(infer(choice([7], [6]))).toMatchObject({
    source: "if (true) {\n  stop();\n} else {\n  play();\n}",
  });
  const no = integer(1);
  expect(
    infer([
      ...choice(
        integer(2),
        no,
        flag,
        -(integer(2).length + flag.length + 10 + no.length),
      ),
      0x26,
    ]).status,
  ).toBe("unsupported");
});

it("checks the join against the container and rejects incomplete pushes", () => {
  expect(infer([...choice(integer(2), integer(1), flag, 9), 0x26]).status).toBe(
    "malformed",
  );
  expect(
    infer([...choice(integer(2), integer(1), flag, -1), 0x26]).status,
  ).not.toBe("inferred");
});

it("charges output and bounds recursive value branches", () => {
  const code = [...choice(integer(2), integer(1)), 0x26];
  expect(infer(code, 7, code.length + 8).status).toBe("limited");
  let nested = integer(0);
  for (let i = 0; i < 33; i++) nested = choice(nested, integer(1));
  expect(infer([...nested, 0x26]).status).toBe("limited");
});
