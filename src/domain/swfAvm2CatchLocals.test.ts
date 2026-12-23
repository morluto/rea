import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const first = [0x20, 0x82, 0x63, 4];
const defaults = [...first, 0x24, 0, 0x63, 5];
const call = [0xd1, 0x64, 0x41, 0, 0x73, 0x48];
const read = ({
  init = defaults,
  main = call,
  fallback = [0xd3, 0x63, 4, 0x62, 4, 3],
  locals = 6,
  name = "String",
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
    0x20,
    0x82,
    0xd7,
    ...init,
  ];
  const end = prefix.length + main.length;
  const handler = [0xd0, 0x30, 0xd2, 0x30, 0x82, 0xd7, ...fallback];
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
        2,
        Buffer.byteLength(name),
        ...Buffer.from(name),
        2,
        namespace,
        0,
        1,
        2,
        7,
        1,
        1,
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
  [[0x20, 0x86, 1], "(null as String)"],
] as const)("retains a literal initializer %j", (ops, value) => {
  expect(
    read({ init: [...first, ...ops, 0x63, 5], fallback: [0x62, 5, 0x48] }),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("var local5 = " + value + ";"),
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
  expect(read({ init: [0x20, 0x86, 2, 0x63, 4] })).toEqual({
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
