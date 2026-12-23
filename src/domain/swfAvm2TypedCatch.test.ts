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
  init = [0x86, 1],
  conversion = [0x80, 1],
  type = [1],
  binding = 0,
  signature = [0, 0, 0, 2],
  fallback = [0xd3, 0x48],
  maxScope = 2,
  budget = 8192,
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
  const start = [0xd0, 0x30, 0x57, 0x2a, 0xd6, 0x30, 0x20, ...init, 0xd7];
  const body = [...start, 0x24, 4, 0x48];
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
    new Budget(budget),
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
  { name: "Error", signature: [1, 0, 0, 0, 130, 1] },
  { namespace: 8 },
  { namespace: 5 },
  { names: [2, 17] },
  { names: [2, 13, 1, 1] },
  { names: [3, 7, 1, 1, 7, 1, 1] },
])("withholds a mismatched or ambiguous handler in case %#", (options) => {
  expect(read(options)).toMatchObject({ status: "unsupported" });
});

it("checks the type reference and activation limits", () => {
  expect(read({ type: [2] })).toMatchObject({ status: "malformed" });
  expect(read({ maxScope: 1 })).toMatchObject({ status: "malformed" });
});
