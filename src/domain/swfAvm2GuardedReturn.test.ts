import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { inferAvm2 } from "./swfAvm2.js";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";

const call = [0xd1, 0x64, 0x41, 0, 0x73, 0x48];
const restore = [0xd0, 0x30, 0xd2, 0x30, 0x82, 0xd7];
const empty = [0x20, 0x82, 0xd7];
const read = ({
  setup = empty,
  condition = [0xd1],
  test = 0x12,
  delta = 0,
  before = [] as number[],
  body = call,
  handler = restore,
  skip = 0,
  suffix = [0x24, 2, 0x48],
  maxStack = 2,
  maxScope = 2,
  locals = 4,
  budget = new Budget(8192),
} = {}) => {
  const end = body.length + 4 + handler.length;
  const head = [
    0xd0,
    0x30,
    0x57,
    0x2a,
    0xd6,
    0x30,
    ...setup,
    ...condition,
    test,
    end + delta + before.length,
    0,
    0,
    ...before,
  ];
  const code = [
    ...head,
    ...body,
    0x10,
    handler.length + skip,
    0,
    0,
    ...handler,
    ...suffix,
  ];
  const stop = head.length + body.length;
  const result = inspectAbc(
    traceAbc(code, {
      maxScope,
      maxStack,
      locals,
      signature: [1, 0, 0, 0, 2],
      exceptions: [1, head.length, stop, stop + 4, 0, 0],
    }),
    budget,
  );
  if (result.status !== "decoded") return result;
  return result.methods[0]!.reconstruction;
};
const expected = (tail = "return 2;") => ({
  status: "inferred",
  source:
    "var local3 = null;\nif (arg1) {\n  try {\n    return int(AVM2.call(arg1, AVM2.global));\n  } catch (caught3:*) {\n    local3 = caught3;\n  }\n}\n" +
    tail,
});
it("keeps a protected return inside a condition", () => {
  expect(read()).toEqual(expected());
});
it("keeps the method scope restriction after a guarded return", () => {
  expect(read({ suffix: [0xd0, 0x30, 0x47] })).toEqual({
    status: "unsupported",
    offset: 31,
  });
});
it("keeps the original local for a later read on both paths", () => {
  expect(read({ suffix: [0xd3, 0x48] })).toEqual(expected("return local3;"));
});
it("keeps a guarded return inside a loop and resumes at the loop test", () => {
  const prefix = [0x10, 22, 0, 0, 0x09];
  const suffix = [0x27, 0x11, 0xe5, 0xff, 0xff, 0x24, 2, 0x48];
  expect(read({ condition: [...prefix, 0xd1], suffix })).toEqual({
    status: "inferred",
    source:
      "var local3 = null;\nwhile (false) {\n  if (arg1) {\n    try {\n      return int(AVM2.call(arg1, AVM2.global));\n    } catch (caught3:*) {\n      local3 = caught3;\n    }\n  }\n}\nreturn 2;",
  });
});
it.each([
  { setup: [] },
  { setup: [0x20, 0x82, 0xd6, ...empty] },
  { condition: [0xd2] },
  { body: [0xd2, 0x48] },
  { body: [0xd1, 0xd5, 0xd1, 0x48] },
  { body: [0x26, 0x12, 1, 0, 0, 0xd1, 0x48] },
  { body: [0xd1, 0x48, ...call] },
  { body: [0xd1, ...call], maxStack: 3 },
  { condition: [0xd1, 0xd1] },
  { delta: -1 },
  { delta: 1 },
  { test: 0x10 },
  { skip: -1 },
  { skip: 1 },
  { handler: restore.with(2, 0xd3) },
  { handler: restore.with(5, 0xd6) },
  { handler: restore.with(5, 0xd5) },
  { suffix: [0xd2, 0x48] },
  { suffix: [0xd1, 0xd6, 0xd1, 0x48] },
])("declines an ambiguous guarded return %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it.each([{ maxStack: 1 }, { maxScope: 1 }, { locals: 3 }])(
  "enforces the original method bounds %#",
  (options) => {
    expect(read(options)).toMatchObject({ status: "malformed" });
  },
);
it("checks the declared stack size inside the guarded return", () => {
  expect(read({ body: [0xd1, ...call] })).toEqual({
    status: "malformed",
    offset: 16,
  });
});
it("keeps the original instruction offset for a missing value", () => {
  expect(read({ body: [0x48] })).toEqual({ status: "malformed", offset: 14 });
});
it("charges the whole conditional and fallback to one budget", () => {
  const budget = new Budget(8192);
  expect(read({ budget })).toEqual(expected());
  expect(read({ budget: new Budget(budget.used) })).toEqual(expected());
  expect(read({ budget: new Budget(budget.used - 1) })).toMatchObject({
    status: "limited",
  });
});

it("preserves a discarded null before the protected branch resumes", () => {
  const result = expected();
  expect(read({ handler: [...restore, 0x20, 0x82, 0x29] })).toEqual({
    ...result,
    source: result.source.replace(
      "local3 = caught3;",
      "local3 = caught3;\n    void (null);",
    ),
  });
});
it.each([
  [0xd1, 0x82, 0x29],
  [0x20, 0x80, 0x29],
  [0x20, 0x82, 0xd7],
  [0x20, 0x82],
  [0x20, 0x82, 0x29, 0x02],
])("requires an exact discard in a guarded return %#", (...extra) => {
  expect(read({ handler: [...restore, ...extra] })).toMatchObject({
    status: "unsupported",
  });
});

it.each([false, true])(
  "keeps a typed initializer whose operands spell a branch, matching target = %s",
  (matchingTarget) => {
    const head = Buffer.from([
      0xd0,
      0x30,
      0x57,
      0x2a,
      0xd6,
      0x30,
      ...empty,
      0x20,
      0x86,
      18,
      0x63,
      0x80,
      1,
    ]);
    const distance = head.readIntLE(head.length - 3, 3);
    const main = Buffer.from([0xd1, 0x48]);
    const skip = Buffer.from([0x10, restore.length, 0, 0, ...restore]);
    const pad = Buffer.alloc(distance - main.length - skip.length, 0x02);
    const before = matchingTarget ? pad : Buffer.alloc(0);
    const after = matchingTarget ? Buffer.alloc(0) : pad;
    const code = Buffer.concat([
      head,
      before,
      main,
      skip,
      after,
      Buffer.from([0x62, 0x80, 1, 0x48]),
    ]);
    const start = head.length;
    const end = start + before.length + main.length;
    const names = Array<string | null>(19).fill(null);
    names[18] = "Item";
    expect(
      inferAvm2(
        code,
        {
          integers: [0],
          unsigned: [0],
          doubles: [NaN],
          strings: [""],
          names,
          qualifiedNames: new Set<number>(),
        },
        new Budget(1024 * 1024),
        {
          locals: 129,
          maxStack: 2,
          scopeLimit: 2,
          parameterNames: [null],
          handler: {
            start,
            end,
            target: end + 4,
            publicType: (id) => names[id] ?? undefined,
          },
        },
      ),
    ).toEqual({
      status: "inferred",
      source:
        "var local128 = (null as Item);\ntry {\n  return arg1;\n} catch (caught3:*) {\n  return local128;\n}",
    });
  },
);

it("keeps one copy of earlier locals when a guard follows the initializers", () => {
  const options = { setup: [0x24, 7, 0x63, 4, ...empty], locals: 5 };
  const budget = new Budget(8192);
  const result = {
    status: "inferred",
    source: "var local4 = 7;\n" + expected().source,
  };
  expect(read({ ...options, budget })).toEqual(result);
  expect(read({ ...options, budget: new Budget(budget.used) })).toEqual(result);
  expect(
    read({ ...options, budget: new Budget(budget.used - 1) }),
  ).toMatchObject({ status: "limited" });
});

it("retains a malformed local before a guard", () => {
  expect(
    read({ setup: [0x24, 7, 0x63, 5, ...empty], locals: 5 }),
  ).toMatchObject({ status: "malformed" });
});

const positions = [0xf1, 1, 0xf0, 0xb8, 1, 0xef, 1, 2, 0, 9];
it("preserves a protected return with debug positions on both boundaries", () => {
  expect(
    read({
      before: positions,
      body: [0xf0, 0xb9, 1, ...call],
      handler: [...restore, ...positions],
    }),
  ).toEqual(expected());
});

it.each([{ before: positions }, { handler: [...restore, ...positions] }])(
  "accepts positions independently at either boundary %#",
  (options) => {
    expect(read(options)).toEqual(expected());
  },
);

it.each([
  { before: [...positions, 0x02] },
  { before: [...positions, 0xd1, 0x29] },
  { handler: [...restore, ...positions, 0x02] },
  { before: positions, delta: -1 },
])("keeps the guarded region exact in case %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it.each([
  { before: [0xf1, 3] },
  { before: [0xf0, 0x80] },
  { handler: [...restore, 0xf1, 3] },
  { handler: [...restore, 0xef, 1, 1, 1, 0x80] },
])("validates position operands at either boundary %#", (options) => {
  expect(read(options)).toMatchObject({ status: "malformed" });
});

it("permits debug positions surrounding an exact discarded null", () => {
  const discard = [0x20, 0x82, 0x29];
  expect(
    read({ handler: [...restore, ...positions, ...discard, ...positions] }),
  ).toEqual(read({ handler: [...restore, ...discard] }));
  expect(read({ handler: [...restore, ...discard, 0xf0, 0x80] })).toMatchObject(
    { status: "malformed" },
  );
});
