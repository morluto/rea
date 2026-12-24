import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const first = [0x20, 0x82, 0x63, 4];
const defaults = [...first, 0x24, 0, 0x63, 5];
const call = [0xd1, 0x64, 0x41, 0, 0x73, 0x48];
const read = ({
  before = [] as number[],
  binding = [0x20, 0x82, 0xd7],
  init = defaults,
  main = call,
  handlerDebug = [] as number[],
  fallback = [0xd3, 0x63, 4, 0x62, 4, 3],
  locals = 6,
  name = "String",
  property = "current",
  namespace = 22,
  named = false,
  startDelta = 0,
  secondBody = [] as number[],
  budget = new Budget(8192),
} = {}) => {
  const prefix = [
    0xd0,
    0x30,
    0x57,
    0x2a,
    0xd6,
    0x30,
    ...before,
    ...binding,
    ...init,
  ];
  const end = prefix.length + main.length;
  const handler = [
    0xd0,
    0x30,
    0xd2,
    0x30,
    ...handlerDebug,
    0x82,
    0xd7,
    ...fallback,
  ];
  const code = [
    ...prefix,
    ...main,
    0x10,
    handler.length,
    0,
    0,
    ...handler,
    0x47,
  ];
  const abc = inspectAbc(
    traceAbc(code, {
      locals,
      maxScope: 2,
      ...(secondBody.length ? { secondBody } : {}),
      signature: named ? [1, 0, 0, 0, 130, 1] : [1, 0, 0, 0, 2],
      constantPool: [
        1,
        1,
        1,
        4,
        Buffer.byteLength(name),
        ...Buffer.from(name),
        Buffer.byteLength(property),
        ...Buffer.from(property),
        3,
        ...Buffer.from("Lib"),
        2,
        namespace,
        0,
        1,
        4,
        7,
        1,
        1,
        7,
        1,
        2,
        7,
        1,
        3,
      ],
      exceptions: [1, prefix.length + startDelta, end, end + 4, 0, 0],
    }),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

it("keeps a preinitialized register in both paths", () => {
  expect(read({ init: first, main: [0xd1, 0x63, 4, 0x62, 4, 0x48] })).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\ntry {\n  local4 = arg1;\n  return local4;\n} catch (caught3:*) {\n  local4 = caught3;\n  throw local4;\n}",
  });
});

it("assigns the initialized result inside the handler guard before returning", () => {
  const yes = [0x62, 4, 0x73, 0x63, 5, 0x62, 5, 0x48, 0x10, 2, 0, 0];
  const fallback = [
    0xd3,
    0x82,
    0x63,
    4,
    0x62,
    4,
    0x12,
    yes.length,
    0,
    0,
    ...yes,
    0xd3,
    3,
  ];
  expect(read({ fallback })).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\nvar local5 = 0;\ntry {\n  return int(AVM2.call(arg1, AVM2.global));\n} catch (caught3:*) {\n  local4 = caught3;\n  if (local4) {\n    local5 = int(local4);\n    return local5;\n  }\n  throw caught3;\n}",
  });
});

it.each([
  [[0x26], "true"],
  [[0x27], "false"],
  [[0x28], "NaN"],
  [[0x24, 0xff], "-1"],
  [[0x25, 0xe8, 0x07], "1000"],
  [[0x25, 0x80, 0x80, 0x02], "-32768"],
  [[0x20, 0x86, 1], "(null as String)"],
] as const)("retains a literal initializer %j", (ops, value) => {
  expect(
    read({ init: [...first, ...ops, 0x63, 5], fallback: [0x62, 5, 0x48] }),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("var local5 = " + value + ";"),
  });
});

it("retains an undefined initializer in both paths", () => {
  expect(
    read({
      init: [...first, 0x21, 0x82, 0x63, 5],
      fallback: [0x62, 5, 0x48],
    }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\nvar local5 = undefined;\ntry {\n  return int(AVM2.call(arg1, AVM2.global));\n} catch (caught3:*) {\n  return local5;\n}",
  });
});

it.each([
  { init: [...first, ...first] },
  { init: [0x27, 0xd4] },
  { init: [0x27, 0xd5] },
  { init: [0x27, 0xd6] },
  { init: [0x27, 0xd7] },
  { init: [0xd1, 0x63, 4] },
  { init: [0x20, 0x80, 1, 0x63, 4] },
  { init: [0x20, 0x86, 1, 0x63, 4], namespace: 8 },
  { init: [0x20, 0x86, 1, 0x63, 4], name: "local4" },
  { init: [0x20, 0x86, 1, 0x63, 4], named: true },
  { startDelta: -1 },
  { name: "local4", named: true },
  { name: "local4", main: [0x60, 1, 0x48] },
  { name: "local5", fallback: [0x60, 1, 0x48] },
  { fallback: [0x62, 6, 0x48], locals: 7 },
  { fallback: [0xd3, 0x63, 6, 0xd3, 3], locals: 7 },
])("declines ambiguous or incomplete declarations in case %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it("checks an initializer type index against the ABC pool", () => {
  expect(read({ init: [0x20, 0x86, 4, 0x63, 4] })).toEqual({
    status: "malformed",
    offset: 9,
  });
});

it("checks the local count before publishing an initializer", () => {
  expect(read({ locals: 5 })).toMatchObject({ status: "malformed" });
});

it("prevents closures on either path from capturing a synthetic local", () => {
  const closure = [0x40, 1, 0x48];
  const scope = { name: "local4", secondBody: [0x60, 1, 0x48] };
  expect(read({ ...scope, main: closure })).toEqual({
    status: "unsupported",
    offset: 17,
  });
  expect(read({ ...scope, fallback: closure })).toEqual({
    status: "unsupported",
    offset: 33,
  });
  expect(read({ main: closure, secondBody: [0x47] })).toMatchObject({
    status: "inferred",
  });
});

it("charges declarations to the same allowance as the protected code", () => {
  const budget = new Budget(8192);
  expect(read({ budget })).toMatchObject({ status: "inferred" });
  expect(read({ budget: new Budget(budget.used - 1) })).toMatchObject({
    status: "limited",
  });
});

const value = [0x60, 3, 0x66, 2, 0x80, 1, 0x63, 4];
const computed = [0xd1, 0x24, 1, 0xc5, 0x73, 0x63, 4];
it("reads a public static property and coerces it before try", () => {
  expect(
    read({ init: value, name: "MovieClip", main: [0x62, 4, 0x48] }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = AVM2.coerce((Lib).current, MovieClip);\ntry {\n  return local4;\n} catch (caught3:*) {\n  local4 = caught3;\n  throw local4;\n}",
  });
});
it.each([
  ["String", "coerce_s"],
  ["Object", "coerce_o"],
])("uses the dedicated %s coercion before a protected range", (name, op) => {
  expect(read({ init: value, name })).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "var local4 = AVM2." + op + "((Lib).current);\ntry {",
    ),
  });
});
it.each([
  [0xc5, "add_i"],
  [0xc6, "subtract_i"],
  [0xc7, "multiply_i"],
] as const)(
  "keeps the signed integer operation %# and its conversion before try",
  (opcode, name) => {
    expect(read({ init: computed.with(3, opcode).with(2, 255) })).toMatchObject(
      {
        status: "inferred",
        source: expect.stringContaining(
          "var local4 = int(AVM2." + name + "(arg1, -1));\ntry {",
        ),
      },
    );
  },
);
it("reads the signed coercion alias in an initializer before try", () => {
  expect(read({ init: computed.with(4, 0x83) })).toEqual(
    read({ init: computed }),
  );
  expect(read({ init: computed.with(4, 0x88) })).toMatchObject({
    status: "unsupported",
  });
});
it("uses a previous local and checks its numbered register", () => {
  expect(
    read({ init: [...first, 0x62, 4, 0x24, 2, 0xc7, 0x73, 0x63, 5] }),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining(
      "var local4 = null;\nvar local5 = int(AVM2.multiply_i(local4, 2));\ntry {",
    ),
  });
});
it.each([
  { init: value, namespace: 8 },
  { init: value, name: "local4" },
  { init: value, property: "bad.key" },
  { init: value, property: "invalid-key" },
  { init: value, name: "Lib" },
  { init: value, name: "AVM2", named: true },
  { init: value.with(2, 0x61) },
  { init: value.with(4, 0x86) },
  { init: computed.with(0, 0xd2) },
  { init: computed.with(0, 0xd3) },
  { init: computed.with(3, 0x1e) },
  { init: computed.with(3, 0xa0) },
  { init: computed.with(4, 0x75) },
  { init: computed, name: "int", named: true },
  { init: computed, name: "AVM2", named: true },
  { init: computed, startDelta: -1 },
  { init: [0x62, 4, ...computed.slice(1)] },
])("rejects ambiguous or incomplete computed initializers %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});
it("checks public property indices and charges the entire expression", () => {
  expect(read({ init: value.with(3, 4) })).toMatchObject({
    status: "malformed",
  });
  const budget = new Budget(8192);
  const result = read({ init: value, budget });
  expect(result).toMatchObject({ status: "inferred" });
  expect(read({ init: value, budget: new Budget(budget.used) })).toEqual(
    result,
  );
  expect(
    read({ init: value, budget: new Budget(budget.used - 1) }),
  ).toMatchObject({ status: "limited" });
});

it("keeps initialized locals on either side of the catch slot", () => {
  const before = [0x20, 0x86, 1, 0x63, 4];
  expect(
    read({ before, init: [0x24, 0, 0x63, 5], main: [0x62, 4, 0x48] }),
  ).toEqual({
    status: "inferred",
    source:
      "var local4 = (null as String);\nvar local5 = 0;\ntry {\n  return local4;\n} catch (caught3:*) {\n  local4 = caught3;\n  throw local4;\n}",
  });
});
it("finds the catch variable from the restored handler when two slots have the same null initializer", () => {
  expect(read({ before: first, init: [], main: [0x62, 4, 0x48] })).toEqual({
    status: "inferred",
    source:
      "var local4 = null;\ntry {\n  return local4;\n} catch (caught3:*) {\n  local4 = caught3;\n  throw local4;\n}",
  });
});
it.each([
  { binding: [] },
  { binding: [0x20, 0x86, 1, 0xd7] },
  { binding: [0x26, 0xd7] },
  { binding: [0x24, 0, 0xd7] },
  { binding: [0xd1, 0x24, 1, 0xc5, 0x73, 0xd7] },
  { before: [0x20, 0x82, 0xd7] },
  { before: [0x20, 0x82, 0xd6] },
  { before: [0x20, 0x82, 0xd5] },
  { before: [0xd3, 0x24, 1, 0xc5, 0x73, 0x63, 5] },
  { before: [0x24, 0, 0x63, 4], init: [0x24, 1, 0x63, 4] },
])(
  "rejects a missing, duplicate or incompatible initializer in case %#",
  (options) => {
    expect(read({ init: [], fallback: [0xd3, 3], ...options })).toMatchObject({
      status: "unsupported",
    });
  },
);

const debugLocal = [0xef, 1, 2, 2, 0xac, 0x02];

it.each([
  { before: [0xf1, 2, 0xf0, 0x81, 1, ...debugLocal] },
  { init: [...first, ...debugLocal, 0x24, 0, 0x63, 5, 0xf0, 0x7f] },
  { handlerDebug: [...debugLocal, 0xf0, 0x87, 1] },
])("keeps catch setup unchanged across debug records %#", (options) => {
  const clean = read();
  expect(clean.status).toBe("inferred");
  expect(read(options)).toEqual(clean);
});

it.each<[Parameters<typeof read>[0], string]>([
  [{ before: [0xf1, 0] }, "malformed"],
  [{ handlerDebug: [0xf1, 4] }, "malformed"],
  [{ init: [...defaults, ...debugLocal], startDelta: -1 }, "malformed"],
  [{ handlerDebug: [...debugLocal, 0x26] }, "unsupported"],
  [{ handlerDebug: [0xef, 1, 1, 2, 0xff, 0xff, 0xff, 0xff, 4] }, "malformed"],
])(
  "requires complete debug records inside the setup boundary %#",
  (options, status) => {
    expect(read(options)).toMatchObject({ status });
  },
);
