import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inferAvm1 } from "./swfActionSource.js";

const push = (...values: number[]) => [0x96, values.length, 0, ...values];
const x = [0, 120, 0];
const assign = (n: number) => [...push(...x, 7, n, 0, 0, 0), 0x1d];
const read = [...push(...x), 0x1c];

it.each([
  read,
  [...read, ...push(0, 121, 0), 0x4e],
  [...read, ...push(7, 1, 0, 0, 0), 0x47],
])(
  "does not defer a saved read past another assignment %#",
  (...expression) => {
    const bytes = Buffer.from([
      ...assign(1),
      ...expression,
      ...assign(2),
      0x26,
      0,
    ]);
    expect(inferAvm1(bytes, 7, new Budget(1024))).toEqual({
      status: "unsupported",
      offset: bytes.length - 3,
    });
  },
);

it.each([
  "this",
  "public",
  "interface",
  "super",
  "private",
  "as",
  "static",
  "get",
  "set",
])("declines a reserved binding %s", (name) => {
  const bytes = Buffer.from([
    ...push(0, ...Buffer.from(name), 0, 7, 1, 0, 0, 0),
    0x3c,
    0,
  ]);
  expect(inferAvm1(bytes, 7, new Budget(1024))).toMatchObject({
    status: "unsupported",
  });
});

it("accounts for escaped pool text even when it is never pushed", () => {
  const bytes = Buffer.from([0x88, 4, 0, 1, 0, 10, 0, 0]);
  expect(inferAvm1(bytes, 7, new Budget(bytes.length + 3))).toEqual({
    status: "limited",
    offset: 0,
  });
  expect(inferAvm1(bytes, 7, new Budget(bytes.length + 4))).toEqual({
    status: "inferred",
    source: "",
  });
});
