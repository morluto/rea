import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const setup = [0xd0, 0x30, 0x57, 0x2a, 0xd5, 0x30];
const enter = [
  0xd0, 0x30, 0xd1, 0x30, 0x5a, 0, 0x2a, 0xd6, 0x2a, 0x30, 0x2b, 0x6d, 1,
];
const caught = [0x65, 2, 0x6c, 1];
const leave = [0x1d, 8, 2];
const read = ({
  name = "problem",
  prefix = setup,
  body = [0x24, 4, 0x48],
  gap = [] as number[],
  handler = enter,
  fallback = [...caught, 0x48],
  cleanup = leave,
  tail = [] as number[],
  maxStack = 3,
  maxScope = 5,
  locals = 3,
  delta = 0,
  signature = [0, 0, 0, 2],
  bodyTraits = [0],
  ns = 0x16,
  typeNs = 0x16,
  aliasType = false,
  type = 0,
  budget = new Budget(8192),
} = {}) => {
  const end = prefix.length + body.length;
  const target = end + gap.length + 4;
  const distance = handler.length + fallback.length + cleanup.length + delta;
  const code = [
    ...prefix,
    ...body,
    ...gap,
    0x10,
    distance,
    0,
    0,
    ...handler,
    ...fallback,
    ...cleanup,
    ...tail,
    0x47,
  ];
  const strings = [
    6,
    ...[name, "Issue", "events", "first", "second"].flatMap((text) => [
      Buffer.byteLength(text),
      ...Buffer.from(text),
    ]),
  ];
  const namespaces = [4, ns, 0, typeNs, 3, 0x17, 0];
  const sets = aliasType ? [2, 1, 2] : [1];
  const multinames = [aliasType ? 6 : 5, 7, 1, 1, 7, 2, 2, 7, 3, 4, 7, 3, 5];
  if (aliasType) multinames.push(9, 2, 1);
  const constantPool = [
    1,
    1,
    1,
    ...strings,
    ...namespaces,
    ...sets,
    ...multinames,
  ];
  const abc = inspectAbc(
    traceAbc(code, {
      constantPool,
      maxScope,
      initialScope: 2,
      maxStack,
      locals,
      signature,
      bodyTraits,
      exceptions: [1, prefix.length, end, target, type, 1],
    }),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

const expected = {
  status: "inferred",
  source: "try {\n  return 4;\n} catch (problem:*) {\n  return problem;\n}",
};
it("follows a newcatch object from its local to the first scope slot", () => {
  expect(read()).toEqual(expected);
  expect(
    read({
      prefix: [0xf1, 1, 0xf0, 1, ...setup, 0xef, 1, 1, 0, 1],
    }),
  ).toEqual(expected);
});
it.each([
  [127, [0x7f]],
  [129, [0x81, 1]],
  [16385, [0x81, 0x80, 1]],
  [2097153, [0x81, 0x80, 0x80, 1]],
  [268435457, [0x81, 0x80, 0x80, 0x80, 1]],
] as const)(
  "checks popscope and kill for catch register %i",
  (index, operand) => {
    const handler = enter.toSpliced(7, 1, 0x63, ...operand);
    const cleanup = [0x1d, 8, ...operand];
    expect(read({ handler, cleanup, locals: index + 1 })).toEqual(expected);
    expect(read({ handler, cleanup, locals: index })).toMatchObject({
      status: "malformed",
    });
  },
);

it.each([[0x82, 1], [0x81], [0x81, 1, 0], [0x81, 0x80, 0x80, 0x80, 0x80, 0]])(
  "rejects a mismatched or incomplete kill operand %#",
  (...operand) => {
    expect(
      read({
        handler: enter.toSpliced(7, 1, 0x63, 0x81, 1),
        cleanup: [0x1d, 8, ...operand],
        locals: 130,
      }),
    ).toMatchObject({ status: "unsupported" });
  },
);

it("reads the exception type and binding from different QNames", () => {
  expect(read({ type: 2 })).toEqual({
    status: "inferred",
    source:
      "try {\n  return 4;\n} catch (problem:events.Issue) {\n  return problem;\n}",
  });
});
it("keeps a typed rethrow inside the named catch", () => {
  expect(read({ type: 2, fallback: [...caught, 3] })).toEqual({
    status: "inferred",
    source:
      "try {\n  return 4;\n} catch (problem:events.Issue) {\n  throw problem;\n}",
  });
});
it.each([
  { type: 1 },
  { type: 2, name: "events" },
  { type: 2, typeNs: 5 },
  { type: 2, ns: 5 },
])("declines a hidden or colliding type or binding %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it("retains an out-of-range type as a malformed ABC", () => {
  expect(read({ type: 5 })).toMatchObject({ status: "malformed" });
});
it("preserves a multiline catch across the jump and the last debug line", () => {
  expect(
    read({
      body: [0xf0, 4, 0x24, 4, 0x48],
      gap: [0xf0, 5],
      fallback: [0xf0, 6, ...caught, 0x48],
      tail: [0xf0, 8],
    }),
  ).toEqual(expected);
});
it("rejects a debug line crossing into the jump opcode", () => {
  expect(read({ gap: [0xf0] })).toEqual({ status: "malformed", offset: 10 });
});
it("keeps the original throw and rethrow apart", () => {
  expect(read({ body: [0x2c, 1, 3], fallback: [...caught, 3] })).toEqual({
    status: "inferred",
    source:
      'try {\n  throw "problem";\n} catch (problem:*) {\n  throw problem;\n}',
  });
});
it("allows a constant fallback without a scope read", () => {
  expect(read({ fallback: [0x24, 0, 0x48] })).toEqual({
    ...expected,
    source: expected.source.replace("return problem;", "return 0;"),
  });
});
it.each([
  { name: "for" },
  { name: "pkg.err" },
  { name: "Infinity" },
  { ns: 5 },
  { handler: enter.with(2, 0xd2) },
  { handler: enter.with(5, 1) },
  { handler: enter.with(7, 0xd5) },
  { handler: enter.with(12, 2) },
  { cleanup: leave.with(2, 1) },
  { delta: -1 },
  { gap: [0x26] },
  { tail: [0x27] },
  { delta: 1 },
  { body: [...caught, 0x48] },
  { fallback: [...caught.with(1, 1), 0x48] },
  { fallback: [...caught.with(3, 2), 0x48] },
  { fallback: [0xd2, 0x48] },
  { fallback: [0x40, 0, 0x48] },
  { fallback: [0x60, 1, 0x48] },
  { body: [0x02] },
  { fallback: [0x02] },
])("declines an unproven catch scope %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it.each([{ maxScope: 4 }, { maxStack: 2 }, { locals: 2 }])(
  "checks the scope, stack and register needed by newcatch %#",
  (options) => {
    expect(read(options)).toMatchObject({ status: "malformed" });
  },
);
it("charges both arms and the catch binding to the method budget", () => {
  const budget = new Budget(8192);
  expect(read({ budget })).toEqual(expected);
  expect(read({ budget: new Budget(budget.used) })).toEqual(expected);
  expect(read({ budget: new Budget(budget.used - 1) })).toMatchObject({
    status: "limited",
  });
});

const copyFirst = [0x65, 1, 0xd1, 0x6d, 1];
const copySecond = [0x65, 1, 0xd2, 0x6d, 2];
const twoArgs = {
  signature: [2, 0, 0, 0, 0, 2],
  bodyTraits: [2, 3, 0, 1, 0, 0, 4, 0, 2, 0, 0],
  locals: 5,
  prefix: [...setup.with(4, 0xd7), ...copyFirst, ...copySecond],
  body: [0x65, 1, 0x6c, 2, 0x48],
  handler: [...enter.slice(0, 7).with(2, 0xd3), 0x63, 4, ...enter.slice(8)],
  fallback: [0x65, 1, 0x6c, 1, 0x48],
  cleanup: [0x1d, 8, 4],
};
it("maps activation reads in both arms to the copied arguments", () => {
  expect(read(twoArgs)).toEqual({
    status: "inferred",
    source: "try {\n  return arg2;\n} catch (problem:*) {\n  return arg1;\n}",
  });
});
it("keeps the names from the parameter table on both paths", () => {
  expect(read({ ...twoArgs, signature: [2, 0, 0, 0, 0, 0x82, 4, 5] })).toEqual({
    status: "inferred",
    source:
      "try {\n  return second;\n} catch (problem:*) {\n  return first;\n}",
  });
});
it("does not expose package-internal slot names as lexical properties", () => {
  expect(read({ ...twoArgs, body: [0x60, 3, 0x48] })).toMatchObject({
    status: "unsupported",
  });
});
it("distinguishes the first activation slot from the first catch slot", () => {
  expect(
    read({
      ...twoArgs,
      type: 2,
      prefix: [
        ...setup.with(4, 0xd7),
        0xf0,
        1,
        ...copyFirst,
        0xef,
        1,
        1,
        2,
        3,
        ...copySecond,
        0xf0,
        4,
      ],
      body: [...twoArgs.fallback.slice(0, -1), 0x64, 0x41, 0, 0x48],
      fallback: [...caught, 0x48],
    }),
  ).toEqual({
    status: "inferred",
    source:
      "try {\n  return AVM2.call(arg1, AVM2.global);\n} catch (problem:events.Issue) {\n  return problem;\n}",
  });
});
it.each([
  { bodyTraits: [0] },
  { bodyTraits: [1, 3, 0, 1, 0, 0] },
  { bodyTraits: twoArgs.bodyTraits.with(3, 2) },
  { bodyTraits: twoArgs.bodyTraits.with(1, 1) },
  { bodyTraits: [2, 3, 0, 1, 0, 1, 1, 4, 0, 2, 0, 0] },
  { bodyTraits: twoArgs.bodyTraits.with(4, 2) },
  { bodyTraits: twoArgs.bodyTraits.with(2, 6) },
  { signature: twoArgs.signature.with(5, 6) },
  { prefix: twoArgs.prefix.with(7, 2) },
  { prefix: twoArgs.prefix.with(8, 0xd2) },
  { prefix: twoArgs.prefix.with(10, 2) },
  { prefix: [...setup.with(4, 0xd7), ...copyFirst] },
  { body: [0x65, 1, 0x6c, 3, 0x48] },
  { body: [0x65, 1, 0x6c, 0, 0x48] },
  { body: [...caught, 0x48] },
  { body: [0x24, 4, 0xd5, ...twoArgs.body] },
  { body: [0xc2, 1, ...twoArgs.body] },
  { body: [0x32, 1, 2, 0x48] },
  { body: [0x40, 0, 0x48] },
  { fallback: [0x24, 4, 0xd6, ...twoArgs.fallback] },
  { fallback: [0x65, 1, 0x24, 8, 0x6d, 1, ...caught, 0x48] },
  { name: "arg1" },
])("declines an unproven or mutable parameter copy %#", (options) => {
  expect(read({ ...twoArgs, ...options })).toMatchObject({
    status: "unsupported",
  });
});

const typedFirst = {
  ...twoArgs,
  signature: twoArgs.signature.with(2, 2),
  bodyTraits: twoArgs.bodyTraits.with(4, 2),
};

it("follows a typed copy from the signature into a fallback return", () => {
  expect(read(typedFirst)).toEqual({
    status: "inferred",
    source: "try {\n  return arg2;\n} catch (problem:*) {\n  return arg1;\n}",
  });
});

it("matches typed copies by slot ID when traits are in reverse order", () => {
  expect(
    read({
      ...typedFirst,
      signature: [2, 0, 2, 0, 0, 0x82, 4, 5],
      bodyTraits: [2, 4, 0, 2, 0, 0, 3, 0, 1, 2, 0],
      type: 2,
    }),
  ).toEqual({
    status: "inferred",
    source:
      "try {\n  return second;\n} catch (problem:events.Issue) {\n  return first;\n}",
  });
});

it("distinguishes a multiname parameter from a slot with the same printed QName", () => {
  expect(read({ ...typedFirst, aliasType: true })).toMatchObject({
    status: "inferred",
  });
  expect(
    read({
      ...typedFirst,
      aliasType: true,
      signature: twoArgs.signature.with(2, 5),
    }),
  ).toMatchObject({ status: "unsupported" });
});

it("still rejects an out-of-range parameter type before reading a copy", () => {
  expect(
    read({ ...typedFirst, signature: twoArgs.signature.with(2, 5) }),
  ).toMatchObject({ status: "malformed" });
});

it.each([
  { signature: twoArgs.signature.with(3, 2) },
  { signature: twoArgs.signature.with(2, 1) },
  { typeNs: 5 },
  { typeNs: 8 },
  { typeNs: 23 },
  {
    signature: twoArgs.signature.with(2, 3),
    bodyTraits: twoArgs.bodyTraits.with(4, 3),
  },
  { body: [0x20, 0xd5, ...twoArgs.body] },
])("declines an unverified or mutable typed copy %#", (options) => {
  expect(read({ ...typedFirst, ...options })).toMatchObject({
    status: "unsupported",
  });
});
