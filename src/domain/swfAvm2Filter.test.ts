import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const jump = (op: number, by: number) => [
  op,
  by & 255,
  (by >> 8) & 255,
  (by >> 16) & 255,
];
const write = [0x62, 5, 0xd3, 0x62, 4, 0x61, 3];
const test = [0x32, 2, 3];
const save = [0xd2, 0xd3, 0x23, 0x2a, 0x63, 4, 0x1c];
const check = [0x60, 2, 0x2c, 3, 0xab, ...jump(0x12, write.length)];
const strings = ["XMLList", "key", "yes", "rows", ""];
const pool = [
  1,
  1,
  1,
  strings.length + 1,
  ...strings.flatMap((s) => [s.length, ...Buffer.from(s)]),
  3,
  22,
  0,
  5,
  0,
  2,
  2,
  1,
  2,
  4,
  7,
  1,
  1,
  14,
  2,
  1,
  27,
  1,
];
const loop = (
  condition = check,
  store = write,
  enter = save,
  leave = [0x1d],
) => {
  const body = [0x09, ...enter, ...condition, ...store, ...leave];
  return [
    0xd0,
    0x30,
    0xd1,
    0x78,
    0xd6,
    0x24,
    0,
    0xd7,
    0x60,
    1,
    0x2c,
    5,
    0x42,
    1,
    0x63,
    5,
    ...jump(0x10, body.length),
    ...body,
    ...test,
    ...jump(0x11, -(body.length + test.length + 4)),
    0x62,
    5,
    0x48,
  ];
};
const read = (
  code = loop(),
  {
    maxScope = 2,
    maxStack = 3,
    locals = 6,
    constantPool = pool,
    budget = new Budget(4096),
  } = {},
) => {
  const abc = inspectAbc(
    traceAbc(code, {
      constantPool,
      maxScope,
      maxStack,
      locals,
      signature: [1, 0, 0, 0, 0x80, 4],
    }),
    budget,
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
const assignment =
  "AVM2.setproperty(local5, AVM2.multinameL(3, local3), local4);";
const key = 'AVM2.getlex(AVM2.attribute(2, "key"))';
const listing = (condition?: string) => ({
  status: "inferred",
  source: [
    "var local2 = AVM2.checkfilter(rows);",
    "var local3 = 0;",
    'var local5 = new (XMLList)("");',
    "while (AVM2.hasnext2(local2, local3)) {",
    "  var local4 = AVM2.nextvalue(local2, local3);",
    "  AVM2.pushwith(local4);",
    ...(condition
      ? [`  if (${condition}) {`, `    ${assignment}`, "  }"]
      : [`  ${assignment}`]),
    "  AVM2.popscope();",
    "}",
    "return local5;",
  ].join("\n"),
});

it("keeps the XML attribute lookup inside the current row scope", () => {
  expect(read()).toEqual(listing(`(${key} == "yes")`));
});

it("reads a debug line and a direct comparison before the guarded write", () => {
  const guard = [0x60, 2, 0xf0, 12, 0x2c, 3, ...jump(0x14, write.length)];
  expect(read(loop(guard))).toEqual(listing(`!((${key} != "yes"))`));
});

it("handles a literal filter and its optimized form", () => {
  expect(read(loop([0x26, ...jump(0x12, write.length)]))).toEqual(
    listing("true"),
  );
  expect(read(loop([]))).toEqual(listing());
  expect(read(loop([0x27, ...jump(0x12, write.length)]))).toEqual(
    listing("false"),
  );
  expect(read(loop(jump(0x10, write.length)))).toEqual(listing("false"));
});

it("rejects a lookup after an unconditional jump but checks the skipped write's name", () => {
  const lookup = [0x60, 0];
  const skip = jump(0x10, write.length + lookup.length);
  expect(read(loop([...skip, ...lookup]))).toEqual({
    status: "unsupported",
    offset: 32,
  });
  expect(read(loop(jump(0x10, write.length), write.with(-1, 0)))).toEqual({
    status: "malformed",
    offset: 37,
  });
});

it.each(
  [
    loop([], []),
    loop(jump(0x10, 0), []),
    loop(check, write, save, []),
    loop(check, write, save, [0x02]),
    loop(check, write, save, [0x1d, 0x1d]),
    loop(check, write, save.with(-1, 0x30)),
    loop(check, write, save.with(-1, 0x02)),
    loop(check, write.with(-2, 0x68)),
    loop(check, write.with(-1, 2)),
    loop(check, write.with(-3, 5)),
    loop([0x26, ...jump(0x12, write.length + 1)]),
    loop([0x26, ...jump(0x12, write.length - 1)]),
    loop([0x26, ...jump(0x12, write.length + 8)]),
    loop([0x47]),
    loop(jump(0x10, write.length - 1)),
    loop([0x26, ...jump(0x10, write.length)]),
    loop([...jump(0x10, write.length + 1), 0x27]),
    loop([...jump(0x10, write.length + 4), ...jump(0x10, write.length)]),
    loop([0x60, 2, ...jump(0x12, write.length)], [0xd2, 0xd3, 0xd2, 0x61, 3]),
    loop([0x1d, ...check]),
    loop([0x60, 1, ...jump(0x12, write.length)]),
    loop([0x60, 3, ...jump(0x12, write.length)]),
    loop(check, [...write, 0x02]),
    loop().with(-2, 4),
  ].map((code) => ({ code })),
)("rejects an unbalanced scope or a mismatched filter write %#", ({ code }) => {
  expect(read(code)).toMatchObject({ status: "unsupported" });
});

it.each([{ locals: 5 }, { maxStack: 2 }, { maxScope: 1 }])(
  "enforces the declared frame %j",
  (limits) => {
    expect(read(loop(), limits)).toMatchObject({ status: "malformed" });
  },
);

it("keeps an ordinary child lookup distinct from the attribute", () => {
  const constantPool = pool.with(-5, 9);
  expect(read(loop(), { constantPool })).toEqual(
    listing('(AVM2.getlex(2, "key") == "yes")'),
  );
});

it.each([
  pool.with(-5, 9).with(-3, 0),
  pool.with(-5, 14).with(-3, 0),
  pool.with(-2, 28),
  pool.with(-1, 0),
])(
  "leaves an ambiguous or incomplete name unsupported %#",
  (...constantPool) => {
    expect(read(loop(), { constantPool })).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each([0, 4])(
  "checks filter name index %i for both lookups and writes",
  (id) => {
    expect(read(loop(check.with(1, id)))).toEqual({
      status: "malformed",
      offset: 28,
    });
    expect(read(loop(check, write.with(-1, id)))).toEqual({
      status: "malformed",
      offset: 42,
    });
  },
);

it("charges the pool entries and listing against the ABC budget", () => {
  const budget = new Budget(4096);
  expect(read(loop(), { budget })).toEqual(listing(`(${key} == "yes")`));
  expect(
    read(loop(), { budget: new Budget(4095 - budget.remaining) }),
  ).toMatchObject({ status: "limited" });
});
