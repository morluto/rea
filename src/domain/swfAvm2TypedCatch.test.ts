import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const text = (s: string) => [Buffer.byteLength(s), ...Buffer.from(s)];

const read = ({
  name = "Error",
  pkg = "",
  namespace = 22,
  names = [2, 7, 1, 1],
  before = [] as number[],
  init = [0x86, 1],
  conversion = [0x80, 1],
  type = [1],
  binding = 0,
  signature = [0, 0, 0, 2],
  protectedCode = [0x24, 4, 0x48],
  fallback = [0xd3, 0x48],
  maxScope = 2,
  budget = new Budget(8192),
} = {}) => {
  const constantPool = [
    1,
    1,
    1,
    4,
    ...text(name),
    ...text(pkg),
    ...text("message"),
    2,
    namespace,
    2,
    1,
    ...names,
  ];
  const start = [
    0xd0,
    0x30,
    0x57,
    0x2a,
    0xd6,
    0x30,
    ...before,
    0x20,
    ...init,
    0xd7,
  ];
  const body = [...start, ...protectedCode];
  const handler = [0xd0, 0x30, 0xd2, 0x30, ...conversion, 0xd7, ...fallback];
  const code = [...body, 0x10, handler.length, 0, 0, ...handler, 0x47];
  const abc = inspectAbc(
    traceAbc(code, {
      locals: 4,
      maxScope,
      signature,
      constantPool,
      exceptions: [
        1,
        start.length,
        body.length,
        body.length + 4,
        ...type,
        binding,
      ],
    }),
    budget,
  );
  if (abc.status !== "decoded") return abc;
  return abc.methods[0]!.reconstruction;
};

it.each([
  ["Error", "", "Error"],
  ["RangeError", "flash.errors", "flash.errors.RangeError"],
])("keeps the protected type %s in a scoped handler", (name, pkg, expected) => {
  expect(read({ name, pkg })).toEqual({
    status: "inferred",
    source: `try {\n  return 4;\n} catch (caught3:${expected}) {\n  return caught3;\n}`,
  });
});

it("uses the typed register as the receiver of the fallback read", () => {
  expect(
    read({ names: [3, 7, 1, 1, 7, 1, 3], fallback: [0xd3, 0x66, 2, 0x48] }),
  ).toEqual({
    status: "inferred",
    source:
      "try {\n  return 4;\n} catch (caught3:Error) {\n  return (caught3).message;\n}",
  });
});

it("matches variable-length type references in the table and both instructions", () => {
  const names = [
    0x81,
    1,
    ...Array.from({ length: 127 }, () => [17]).flat(),
    7,
    1,
    1,
  ];
  expect(
    read({
      names,
      type: [0x80, 1],
      init: [0x86, 0x80, 1],
      conversion: [0x80, 0x80, 1],
    }),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("catch (caught3:Error)"),
  });
});

it.each([
  { init: [0x82] },
  { conversion: [0x82] },
  { init: [0x80, 1] },
  { conversion: [0x86, 1] },
  { names: [3, 7, 1, 1, 7, 1, 3], init: [0x86, 2] },
  { names: [3, 7, 1, 1, 7, 1, 3], conversion: [0x80, 2] },
  { binding: 1 },
  { signature: [0, 0, 0, 0] },
  { name: "caught3" },
  { name: "int" },
  { name: "bad.name" },
  { pkg: "bad-package" },
  { pkg: "arg1", signature: [1, 0, 0, 0, 2] },
  { namespace: 8 },
  { namespace: 5 },
  { names: [2, 17] },
  { names: [2, 13, 1, 1] },
  { names: [3, 7, 1, 1, 7, 1, 1] },
])("withholds a mismatched or ambiguous handler in case %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it("points to the handler when a parameter hides its type", () => {
  expect(read({ name: "Error", signature: [1, 0, 0, 0, 130, 1] })).toEqual({
    status: "unsupported",
    offset: 17,
  });
});

it("checks the type reference and activation limits", () => {
  expect(read({ type: [2] })).toMatchObject({ status: "malformed" });
  expect(read({ maxScope: 1 })).toMatchObject({ status: "malformed" });
});

it("rethrows a typed exception when the fallback guard fails", () => {
  expect(
    read({ fallback: [0x26, 0x12, 3, 0, 0, 0x24, 0xff, 0x48, 0xd3, 3] }),
  ).toEqual({
    status: "inferred",
    source:
      "try {\n  return 4;\n} catch (caught3:Error) {\n  if (true) {\n    return -1;\n  }\n  throw caught3;\n}",
  });
});

it("keeps a throw in the protected range and a rethrow in the handler", () => {
  expect(read({ protectedCode: [0x24, 4, 3], fallback: [0xd3, 3] })).toEqual({
    status: "inferred",
    source: "try {\n  throw 4;\n} catch (caught3:Error) {\n  throw caught3;\n}",
  });
});

it.each([{ protectedCode: [3] }, { fallback: [3] }, { fallback: [0x24, 3] }])(
  "rejects a missing throw operand or exit in case %#",
  (options) => {
    expect(read(options)).toMatchObject({ status: "malformed" });
  },
);

it("declines a protected pushbyte that leaves its literal on the stack at the join", () => {
  expect(read({ protectedCode: [0x24, 3] })).toEqual({
    status: "unsupported",
    offset: 12,
  });
});

it("leaves nonterminal and void handlers opaque", () => {
  for (const fallback of [[0x47], [0x10, 0, 0, 0], [0xd3, 0x29]])
    expect(read({ fallback })).toMatchObject({ status: "unsupported" });
});

it("keeps both exception paths within the shared allowance", () => {
  const fallback = [0xd3, 3];
  const budget = new Budget(8192);
  const result = read({ fallback, budget });
  expect(result).toMatchObject({ status: "inferred" });
  expect(read({ fallback, budget: new Budget(budget.used) })).toEqual(result);
  expect(read({ fallback, budget: new Budget(budget.used - 1) })).toEqual({
    status: "limited",
    offset: 0,
  });
});

it.each([
  [0x24, 3, 0xd7, 0xd3, 3],
  [0x24, 3, 0x63, 3, 0xd3, 0x48],
  [0xc2, 3, 0xd3, 0x48],
  [0xc3, 3, 0xd3, 3],
  [0x32, 3, 1, 0x48],
  [0x32, 1, 3, 0x48],
])(
  "does not assign another register value to a typed catch in case %#",
  (...fallback) => {
    expect(read({ fallback, signature: [1, 0, 0, 0, 2] })).toMatchObject({
      status: "unsupported",
    });
  },
);

it("still reads a typed catch into a different register", () => {
  expect(
    read({ fallback: [0xd3, 0xd5, 0xd1, 3], signature: [1, 0, 0, 0, 2] }),
  ).toMatchObject({
    status: "inferred",
    source: expect.stringContaining("arg1 = caught3;\n  throw arg1;"),
  });
});

it("requires the typed placeholder in the actual catch slot", () => {
  const before = [0x20, 0x86, 1, 0xd5];
  expect(read({ before, protectedCode: [0xd1, 0x48] })).toEqual({
    status: "inferred",
    source:
      "var local1 = (null as Error);\ntry {\n  return local1;\n} catch (caught3:Error) {\n  return caught3;\n}",
  });
  expect(read({ before, init: [0x82] })).toMatchObject({
    status: "unsupported",
  });
});
