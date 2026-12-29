import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const text = (name: string) => [0, ...Buffer.from(name), 0];
const number = (value: number) => [7, value, 0, 0, 0];
const push = (...values: number[][]) => {
  const body = values.flat();
  return [0x96, body.length, 0, ...body];
};
const read = (name: string) => [...push(text(name)), 0x1c];
const infer = (code: number[], limit = 2048) =>
  inferAvm1(Buffer.from([...code, 0]), 7, new Budget(limit));
it("recovers the startup call after saving the entry marker", () => {
  const code = [
    ...push(text("MTASC_MAIN")),
    0x87,
    1,
    0,
    0,
    0x17,
    ...read("this"),
    ...push(number(1)),
    ...read("Board"),
    ...push(text("main")),
    0x52,
    0x17,
  ];
  expect(infer(code)).toEqual({
    status: "inferred",
    source: 'var register0 = "MTASC_MAIN";\n(Board)["main"](this);',
  });
});

const receiver = read("view");
const args = push(text("blue"), number(42), number(2));
const none = push(number(0));
const label = push(text("set-label"));
const call = [...none, ...push(text("next")), 0x3d];

it.each([
  [[...args, ...push(text("paint")), 0x3d, 0x17], 'paint(42, "blue");'],
  [
    [...args, ...push(text("Brush")), 0x40, 0x26],
    'trace(new Brush(42, "blue"));',
  ],
  [[...push(text("result")), ...call, 0x1d], "result = next();"],
  [
    [...args, ...receiver, ...label, 0x52, 0x17],
    '(view)["set-label"](42, "blue");',
  ],
  [
    [...args, ...receiver, ...push(text("Box")), 0x53, 0x17],
    'new (view)["Box"](42, "blue");',
  ],
  [[...none, ...receiver, ...push(text("")), 0x52, 0x17], "(view)();"],
  [[...none, ...receiver, ...push([3]), 0x52, 0x17], "(view)();"],
  [[...none, ...receiver, ...push(text("")), 0x53, 0x17], "new (view)();"],
  [[...none, ...receiver, ...push([3]), 0x53, 0x17], "new (view)();"],
  [[...args, ...receiver, ...push([3]), 0x53, 0x17], 'new (view)(42, "blue");'],
  [
    [...none, ...receiver, ...push(text("undefined")), 0x53, 0x17],
    'new (view)["undefined"]();',
  ],
  [
    [...push([2], [3], [5, 1], number(3), text("paint")), 0x3d, 0x17],
    "paint(true, undefined, null);",
  ],
  [
    [
      0x88,
      8,
      0,
      1,
      0,
      ...Buffer.from("paint"),
      0,
      ...push([1, 0, 0, 0, 0], [8, 0]),
      0x3d,
      0x17,
    ],
    "paint();",
  ],
  [
    [...push([6, 0, 0, 0, 0, 0, 0, 0, 0], text("paint")), 0x3d, 0x17],
    "paint();",
  ],
] satisfies [number[], string][])(
  "recovers the call and its result in case %#",
  (bytes, source) => {
    expect(infer(bytes)).toEqual({ status: "inferred", source });
  },
);

it.each([
  [[0x3d], "malformed"],
  [[...push(text("paint")), 0x3d], "malformed"],
  [[...push(number(2), text("paint")), 0x3d], "malformed"],
  [[...push([7, 255, 255, 255, 127], text("paint")), 0x3d], "malformed"],
  [[...none, ...label, 0x52], "malformed"],
  [[...args, ...read("targetName"), 0x3d], "unsupported"],
  [[...none, ...receiver, ...read("targetName"), 0x52], "unsupported"],
  [[...push(text("0"), text("paint")), 0x3d], "unsupported"],
  [[...push([1, 0, 0, 0, 63], text("paint")), 0x3d], "unsupported"],
  [[...none, ...push(text("bad.name")), 0x40], "unsupported"],
  [[...none, ...push(text("this")), 0x3d], "unsupported"],
  [[...none, ...push(text("trace")), 0x3d], "unsupported"],
  [
    [...none, ...receiver, ...label, 0x4e, ...push(text("")), 0x52],
    "unsupported",
  ],
  [[...call, ...push(number(1), text("paint")), 0x3d], "unsupported"],
  [
    [...receiver, ...push(number(1)), ...receiver, ...label, 0x52],
    "unsupported",
  ],
  [[...receiver, ...call, 0x17], "unsupported"],
  [[...receiver, 0x17], "unsupported"],
] satisfies [number[], string][])(
  "rejects an incomplete call or uncertain evaluation order in case %#",
  (bytes, status) => {
    expect(infer(bytes)).toEqual({ status, offset: bytes.length - 1 });
  },
);

it("charges the generated call against the reconstruction budget", () => {
  const bytes = [...call, 0x17];
  expect(infer(bytes, bytes.length + 1 + 7)).toEqual({
    status: "limited",
    offset: call.length - 1,
  });
});

it("preserves a call through a register but rejects name lookup of that register", () => {
  const wrap = (body: number[]) => {
    const header = [102, 0, 1, 0, 1, 0, 0, 1, 103, 0, body.length, 0];
    return [0x8e, header.length, 0, ...header, ...body];
  };
  const direct = wrap([...none, ...push([4, 1], text("")), 0x52, 0x3e]);
  expect(infer(direct)).toEqual({
    status: "inferred",
    source: "var f = function(g) {\n  return (g)();\n};",
  });
  const ambiguous = wrap([...none, ...push(text("g")), 0x3d, 0x3e]);
  expect(infer(ambiguous)).toEqual({
    status: "unsupported",
    offset: ambiguous.length - 2,
  });
});
