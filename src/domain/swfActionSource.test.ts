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

const inferActions = (code: number[], version = 7, limit = 1024) =>
  inferAvm1(Buffer.from([...code, 0]), version, new Budget(limit));
const field = [...read, ...push(0, ...Buffer.from("a.b"), 0), 0x3a];
const unqualified = [...push(...x), 0x3b];
it("keeps a dotted key literal and the Boolean result of each deletion", () => {
  expect(inferActions([...field, 0x26, ...unqualified, 0x17], 5)).toEqual({
    status: "inferred",
    source: 'trace(delete (x)["a.b"]);\ndelete x;',
  });
});
it("uses a computed key and keeps a discarded deletion", () => {
  expect(inferActions([...read, ...push(0, 121, 0), 0x1c, 0x3a, 0x17])).toEqual(
    {
      status: "inferred",
      source: "delete (x)[y];",
    },
  );
  expect(inferActions([...unqualified, 0x26])).toEqual({
    status: "inferred",
    source: "trace(delete x);",
  });
});
it.each([field, unqualified])(
  "requires SWF 5 and a listing allowance for deletion %#",
  (...code) => {
    expect(inferActions([...code, 0x17], 4)).toMatchObject({
      status: "unsupported",
    });
    expect(inferActions([...code, 0x17], 7, code.length + 2)).toMatchObject({
      status: "limited",
    });
  },
);
it.each([[0x3a], [0x3b], [...push(...x), 0x3a]])(
  "requires all deletion operands %#",
  (...code) => {
    expect(inferActions([...code, 0x26])).toMatchObject({
      status: "malformed",
    });
  },
);
it.each(["this", "a.b", "clip:x", "register.1", "trace", "_root"])(
  "declines ambiguous unqualified target %s",
  (name) => {
    expect(
      inferActions([...push(0, ...Buffer.from(name), 0), 0x3b, 0x17]),
    ).toMatchObject({ status: "unsupported" });
  },
);
it("declines a computed variable path and a read deferred past deletion", () => {
  expect(inferActions([...read, 0x3b, 0x17])).toMatchObject({
    status: "unsupported",
  });
  expect(inferActions([...read, ...unqualified, 0x17, 0x26])).toMatchObject({
    status: "unsupported",
  });
});

it("keeps a declaration separate from its first assignment in SWF 5", () => {
  const sequence = [...push(...x), 0x41, ...assign(1), ...read, 0x26, 0];
  expect(inferAvm1(Buffer.from(sequence), 5, new Budget(1024))).toEqual({
    status: "inferred",
    source: "var x;\nx = 1;\ntrace(x);",
  });
  expect(
    inferAvm1(Buffer.from(sequence), 5, new Budget(sequence.length + 3)),
  ).toEqual({ status: "limited", offset: 6 });
});
it.each([
  [...push(...x), 0x41],
  [...push(...x, 7, 1, 0, 0, 0), 0x3c],
])("rejects SWF 5 declarations in an earlier movie %#", (...code) => {
  expect(
    inferAvm1(Buffer.from([...code, 0]), 4, new Budget(1024)),
  ).toMatchObject({ status: "unsupported" });
});
it("requires a name for an uninitialized local", () => {
  expect(inferAvm1(Buffer.from([0x41, 0]), 7, new Budget(256))).toEqual({
    status: "malformed",
    offset: 0,
  });
});
it.each(["clip:field", "public", "_root", "trace"])(
  "declines the invalid or colliding local name %s",
  (name) => {
    expect(
      inferAvm1(
        Buffer.from([...push(0, ...Buffer.from(name), 0), 0x41, 0]),
        7,
        new Budget(256),
      ),
    ).toMatchObject({ status: "unsupported" });
  },
);
const float = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeFloatLE(value);
  return [...bytes];
};
const binary = (op: number, version: number) =>
  inferActions([...push(1, ...float(1), 1, ...float(2)), op, 0x26], version);
it.each([
  [0x3f, 5],
  [0x47, 5],
  [0x48, 5],
  [0x49, 5],
  [0x60, 5],
  [0x61, 5],
  [0x62, 5],
  [0x63, 5],
  [0x64, 5],
  [0x65, 5],
  [0x66, 6],
  [0x67, 6],
] as const)(
  "requires the introducing movie version for operator %#",
  (op, introduced) => {
    expect(binary(op, introduced - 1)).toMatchObject({ status: "unsupported" });
    expect(binary(op, introduced)).toMatchObject({ status: "inferred" });
  },
);

it.each([
  ["string", x, 4],
  ["float", [1, ...float(1.5)], 4],
  ["null", [2], 5],
  ["undefined", [3], 5],
  ["Boolean", [5, 1], 5],
  ["double", [6, 0, 0, 0, 0, 0, 0, 0, 0], 5],
  ["integer", [7, 1, 0, 0, 0], 5],
] as const)(
  "requires the introducing version for an ActionPush %s",
  (_name, value, version) => {
    const code = [...push(...value), 0x26];
    expect(inferActions(code, version - 1)).toEqual({
      status: "unsupported",
      offset: 0,
    });
    expect(inferActions(code, version)).toMatchObject({ status: "inferred" });
  },
);
it.each([4, 8, 9])(
  "checks the SWF version before reading ActionPush type %i",
  (kind) => {
    const code = push(...x, kind);
    expect(inferActions(code, 4)).toEqual({ status: "unsupported", offset: 0 });
    expect(inferActions(code, 5)).toEqual({ status: "malformed", offset: 0 });
  },
);
const pool = [0x88, 4, 0, 1, 0, 120, 0];
it("requires SWF 5 for ActionConstantPool", () => {
  expect(inferActions(pool, 4)).toEqual({ status: "unsupported", offset: 0 });
  expect(inferActions(pool, 5)).toEqual({ status: "inferred", source: "" });
});
it.each([
  [8, 0],
  [9, 0, 0],
])("reads a SWF 5 constant pool reference %#", (...value) => {
  expect(inferActions([...pool, ...push(...value), 0x26], 5)).toEqual({
    status: "inferred",
    source: 'trace("x");',
  });
});
