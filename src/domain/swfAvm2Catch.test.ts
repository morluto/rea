import { it, expect } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const read = (
  code: number[],
  range: number[],
  options: NonNullable<Parameters<typeof traceAbc>[1]> = {},
) => {
  const abc = inspectAbc(
    traceAbc(code, {
      maxScope: 2,
      locals: 4,
      exceptions: [1, ...range, 0, 0],
      ...options,
    }),
    new Budget(8192),
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};
const fallback = [0x24, 0, 0x48];
const simple = [0x24, 4, 0x48, 0xd5, ...fallback];
const prologue = [0xd0, 0x30, 0x57, 0x2a, 0xd6, 0x30, 0x20, 0x82, 0xd7];
const run = [0x60, 1, 0xd1, 0x46, 1, 1, 0x73, 0x48];
const handler = [0xd0, 0x30, 0xd2, 0x30, 0x82, 0xd7];
const guarded = [
  ...prologue,
  ...run,
  0x10,
  9,
  0,
  0,
  ...handler,
  ...fallback,
  0x47,
];
const region = [9, 17, 21];
const signature = [1, 0, 0, 0, 2];
const inferred = (statement: string, index = 1, other = "return 0;") => ({
  status: "inferred",
  source:
    "try {\n  " +
    statement +
    "\n} catch (caught" +
    index +
    ":*) {\n  " +
    other +
    "\n}",
});
it("retains a protected return and the fallback", () => {
  expect(read(simple, [0, 3, 3])).toEqual(inferred("return 4;"));
});
it.each([
  { exceptions: [1, 3, 3, 3, 0, 0] },
  { exceptions: [1, 3, 3, 3, 0, 0], signature: [0, 0, 0, 2] },
  { exceptions: [2, 0, 0, 3, 0, 0, 0, 3, 3, 0, 0] },
])("keeps the class listing around an empty try range %#", (options) => {
  const abc = inspectAbc(
    traceAbc(simple, {
      maxScope: 2,
      locals: 4,
      secondBody: [0x47],
      ...options,
    }),
    new Budget(8192),
  );
  if (abc.status !== "decoded") throw new Error(JSON.stringify(abc));
  expect(abc.methods.map(({ reconstruction }) => reconstruction)).toMatchObject(
    [{ status: "unsupported", offset: 0 }, { status: "inferred" }],
  );
});
it("does not reconstruct a catch around an empty try range", () => {
  const start = prologue.length;
  const target = start + 4;
  const code = [...prologue, 0x10, handler.length, 0, 0, ...handler, 0x47];
  expect(read(code, [start, start, target], { signature })).toMatchObject({
    status: "unsupported",
    offset: 0,
  });
});
it("rejects an exception range that ends before it starts", () => {
  expect(read(simple, [3, 2, 3])).toMatchObject({ status: "malformed" });
});
it("retains a direct catch-all that rethrows the original value", () => {
  expect(read([0x24, 4, 0x48, 0xd5, 0xd1, 3], [0, 3, 3])).toEqual(
    inferred("return 4;", 1, "throw caught1;"),
  );
});
it("uses the caught value only in the handler", () => {
  expect(
    read([0x24, 4, 0x48, 0x63, 4, 0x62, 4, 0x48], [0, 3, 3], { locals: 5 }),
  ).toEqual(inferred("return 4;", 4, "return caught4;"));
});
it("recognizes scoped activation setup and the unreachable jump to returnvoid", () => {
  expect(read(guarded, region, { signature })).toEqual(
    inferred("return int((trace).trace(arg1));", 3),
  );
});
it("reports an unsupported protected exit before interpreting the handler", () => {
  expect(
    read([0xd1, 0x47, 0x47], [0, 2, 2], { signature: [2, 0, 0, 0, 0, 0] }),
  ).toEqual({ status: "unsupported", offset: 0 });
});
const joined = [
  ...prologue,
  ...run,
  0x10,
  handler.length,
  0,
  0,
  ...handler,
  ...fallback,
];
it("accepts an unreachable jump to the first fallback instruction after restoring the scope", () => {
  expect(read(joined, region, { signature })).toEqual(
    inferred("return int((trace).trace(arg1));", 3),
  );
});
it("reports the offset of a fallback jump into the pushbyte operand", () => {
  expect(
    read(joined.with(18, handler.length + 1), region, { signature }),
  ).toEqual({
    status: "malformed",
    offset: 28,
  });
});
it.each([handler.length - 1, handler.length + 2])(
  "rejects a jump inside the handler at %i",
  (delta) => {
    expect(read(joined.with(18, delta), region, { signature })).toMatchObject({
      status: "unsupported",
    });
  },
);
it("does not turn a fallthrough to common code into a protected return", () => {
  expect(read(joined.with(16, 0x29), region, { signature })).toEqual({
    status: "inferred",
    source:
      "try {\n  void (int((trace).trace(arg1)));\n} catch (caught3:*) {}\nreturn 0;",
  });
});
it("retains the restored global scope for calls on both paths", () => {
  const call = [0x64, 0x41, 0, 0x48];
  const main = [...prologue, 0xd1, ...call];
  expect(
    read(
      [...main, ...handler, 0xd3, ...call],
      [prologue.length, main.length, main.length],
      { signature },
    ),
  ).toEqual(
    inferred(
      "return AVM2.call(arg1, AVM2.global);",
      3,
      "return AVM2.call(caught3, AVM2.global);",
    ),
  );
});
it("does not invent a global scope in a method with none", () => {
  expect(read([0x64, 0x48, 0xd5, ...fallback], [0, 2, 2])).toEqual({
    status: "malformed",
    offset: 0,
  });
});
it("resolves a function reference in the catch body against the original method table", () => {
  const code = [...simple.slice(0, 4), 0x40, 1, 0x48];
  expect(read(code, [0, 3, 3], { secondBody: [0x47] })).toEqual(
    inferred("return 4;", 1, "return AVM2.newfunction(1);"),
  );
  expect(read(code, [0, 3, 3])).toEqual({ status: "malformed", offset: 4 });
});
it("declines a catch closure that could resolve the generated binding instead of a global", () => {
  const code = [...simple.slice(0, 4), 0x40, 1, 0x48];
  expect(
    read(code, [0, 3, 3], {
      constantPool: [
        1,
        1,
        1,
        2,
        7,
        ...Buffer.from("caught1"),
        2,
        22,
        0,
        1,
        2,
        7,
        1,
        1,
      ],
      secondBody: [0x60, 1, 0x48],
    }),
  ).toEqual({ status: "unsupported", offset: 4 });
});
it.each([
  [0x40, 0, 0x48],
  [0xff, 0x48],
  [0x5d, 1, 0x66, 1, 0x48],
  [0x20, 0x86, 1, 0x48],
])(
  "declines another closure, unknown instructions and outer lookups in a captured body %#",
  (...secondBody) => {
    const code = [...simple.slice(0, 4), 0x40, 1, 0x48];
    expect(read(code, [0, 3, 3], { secondBody })).toEqual({
      status: "unsupported",
      offset: 4,
    });
  },
);
it("declines a catch closure that aliases an interface export with a global lookup", () => {
  expect(
    read([...simple.slice(0, 4), 0x40, 1, 0x48], [0, 3, 3], {
      withClass: true,
      instanceHeader: [1, 0, 5, 0],
      scriptTable: [1, 1, 1, 1, 4, 1, 0],
      secondBody: [0xd0, 0x30, 0x64, 0x20, 0x58, 0, 0x68, 1, 0x47],
    }),
  ).toEqual({ status: "unsupported", offset: 4 });
});
it("keeps the closure in the protected arm outside the catch binding", () => {
  const code = [0x40, 1, 0x48, 0xd5, ...fallback];
  expect(read(code, [0, 3, 3], { secondBody: [0x60, 1, 0x48] })).toEqual(
    inferred("return AVM2.newfunction(1);"),
  );
});
it("retains calls before a return", () => {
  const statement = [0x5d, 1, 0x2c, 2, 0x4f, 1, 1];
  expect(read([...statement, ...simple], [0, 10, 10])).toEqual(
    inferred('trace("hello");\n  return 4;'),
  );
});
it("preserves method-relative failure offsets", () => {
  expect(read([0x24, 4, 0x48, 0xd5, 0xff, 0x48], [0, 3, 3])).toEqual({
    status: "unsupported",
    offset: 4,
  });
  expect(read([0x24, 4, 0x48, 0xd5, 0x48], [0, 3, 3])).toEqual({
    status: "malformed",
    offset: 4,
  });
});
it.each([
  [0, 3, 2],
  [0, 3, 4],
  [1, 3, 3],
  [0, 2, 3],
])(
  "withholds source for overlapping or partial ranges %i-%i to %i",
  (start, end, target) => {
    expect(read(simple, [start, end, target])).toMatchObject({
      status: "unsupported",
    });
  },
);
it.each([
  { exceptions: [1, 0, 3, 3, 1, 0] },
  { exceptions: [1, 0, 3, 3, 0, 1] },
  { exceptions: [2, 0, 3, 3, 0, 0, 0, 3, 3, 0, 0] },
  { signature: [1, 0, 0, 0, 0] },
])(
  "does not guess the handler type, binding or dispatch order %j",
  (options) => {
    expect(read(simple, [0, 3, 3], options)).toMatchObject({
      status: "unsupported",
    });
  },
);
it("accepts a catch QName beyond the string pool when two namespaces share a name", () => {
  const strings = [2, 3, ...Buffer.from("err")];
  const namespaces = [3, 0x05, 0, 0x16, 0];
  const multinames = [3, 7, 1, 1, 7, 2, 1];
  const constantPool = [1, 1, 1, ...strings, ...namespaces, 1, ...multinames];
  expect(
    read(simple, [], { constantPool, exceptions: [1, 0, 3, 3, 0, 2] }),
  ).toMatchObject({
    status: "unsupported",
  });
});
it("rejects a catch name that identifies only a string", () => {
  expect(read(simple, [], { exceptions: [1, 0, 3, 3, 0, 2] })).toMatchObject({
    status: "malformed",
  });
});
it.each([
  [1, 0, 3, 3, 2, 0],
  [2, 0, 3, 3, 0, 0, 0, 3, 7, 0, 0],
])("validates every exception entry", (...exceptions) => {
  expect(read(simple, [], { exceptions })).toMatchObject({
    status: "malformed",
  });
});
it.each([
  [2, 0x02],
  [4, 0xd5],
  [7, 0x02],
  [8, 0xd5],
  [17, 0x02],
  [18, 8],
  [21, 0xd1],
  [23, 0xd3],
  [25, 0x02],
  [26, 0xd6],
  [30, 0x48],
])("rejects a different activation or control path at %i", (index, byte) => {
  expect(
    read(guarded.with(index!, byte!), region, { signature }),
  ).toMatchObject({ status: "unsupported" });
});
it("requires the activation method flag", () => {
  expect(read(guarded, region, { signature: [1, 0, 0, 0, 0] })).toMatchObject({
    status: "unsupported",
  });
});
it.each([{ maxStack: 1 }, { maxScope: 1 }, { locals: 3 }])(
  "checks activation bounds %j",
  (options) => {
    expect(read(guarded, region, { signature, ...options })).toMatchObject({
      status: "malformed",
    });
  },
);
it("rejects hidden state in either arm", () => {
  expect(read([0xd1, 0x48, 0xd5, ...fallback], [0, 2, 2])).toMatchObject({
    status: "unsupported",
  });
  expect(read([0x24, 1, 0xd6, ...simple], [0, 6, 6])).toMatchObject({
    status: "unsupported",
  });
  expect(read([...simple.slice(0, 4), 0xd2, 0x48], [0, 3, 3])).toMatchObject({
    status: "unsupported",
  });
});

it("rejects a catch binding that would hide a parameter", () => {
  const renamed = [...simple];
  renamed[3] = 0xd6;
  expect(
    read(renamed, [0, 3, 3], {
      signature: [1, 0, 0, 0, 128, 1],
      constantPool: [1, 1, 1, 2, 7, ...Buffer.from("caught2"), 1, 1, 1],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("rejects an unresolved exception type instead of treating it as a wildcard", () => {
  expect(
    read(simple, [], {
      exceptions: [1, 0, 3, 3, 1, 0],
      constantPool: [1, 1, 1, 1, 1, 1, 2, 17],
    }),
  ).toMatchObject({ status: "unsupported" });
});
it("declines an activation with body traits", () => {
  const bytes = traceAbc(guarded, {
    maxScope: 2,
    locals: 4,
    signature,
    exceptions: [1, ...region, 0, 0],
  });
  const abc = inspectAbc(
    Buffer.concat([bytes.subarray(0, -1), Buffer.from([1, 1, 0, 1, 0, 0])]),
    new Budget(8192),
  );
  expect(abc).toMatchObject({
    status: "decoded",
    methods: [{ reconstruction: { status: "unsupported" } }],
  });
});

const globalName = [0x60, 1, 0x48];
const oldValue = [0xd1, 0xc2, 1, 0x48];
const parameter = {
  signature: [1, 0, 0, 0, 0],
  constantPool: [
    1,
    1,
    1,
    2,
    6,
    ...Buffer.from("saved1"),
    2,
    22,
    0,
    1,
    2,
    7,
    1,
    1,
  ],
};
it.each([
  [globalName, oldValue],
  [oldValue, globalName],
] as const)(
  "prevents a function-scoped temporary from hiding a global in the opposite arm %#",
  (main, other) => {
    expect(
      read([...main, 0xd6, ...other], [0, main.length, main.length], parameter),
    ).toMatchObject({ status: "unsupported" });
  },
);
it("keeps direct updates that need no synthetic declaration", () => {
  expect(
    read([...globalName, 0xd6, 0xc2, 1, 0xd1, 0x48], [0, 3, 3], parameter),
  ).toEqual(
    inferred("return saved1;", 2, "arg1 = int(int(arg1) + 1);\n  return arg1;"),
  );
});

it("keeps a reassignment to an untyped catch", () => {
  expect(
    read([0x24, 4, 0x48, 0xd5, 0x24, 3, 0xd5, 0xd1, 3], [0, 3, 3]),
  ).toEqual(inferred("return 4;", 1, "caught1 = 3;\n  throw caught1;"));
});
