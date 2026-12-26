import { expect, it } from "vitest";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";

const infer = (
  code: number[],
  { ns = "flash", name = "Lib", kind = 22, parameter = "" } = {},
) => {
  const strings = [ns, name, "trace", "hello", parameter];
  const result = inspectAbc(
    traceAbc(code, {
      constantPool: [
        1,
        1,
        1,
        strings.length + 1,
        ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
        3,
        22,
        0,
        kind,
        1,
        1,
        3,
        7,
        2,
        2,
        7,
        1,
        3,
      ],
      ...(parameter ? { signature: [1, 0, 0, 0, 128, 5], locals: 2 } : {}),
    }),
    new Budget(4096),
  );
  if (result.status !== "decoded") throw new Error(result.status);
  return result.methods[0]!.reconstruction;
};

it("reads a Haxe package class before an unqualified static method call", () => {
  expect(infer([0x60, 1, 0x2c, 4, 0x4f, 2, 1, 0x47])).toEqual({
    status: "inferred",
    source: '(flash.Lib).trace("hello");',
  });
});

it("pairs a package lookup with its matching scope reference", () => {
  expect(
    infer([0x5d, 1, 0x66, 1, 0x48], { ns: "flash.display", name: "Sprite" }),
  ).toEqual({
    status: "inferred",
    source: "return flash.display.Sprite;",
  });
});

it("leaves a local matching only the last component unambiguous", () => {
  expect(infer([0x60, 1, 0x48], { parameter: "Lib" })).toEqual({
    status: "inferred",
    source: "return flash.Lib;",
  });
});

it.each([
  { ns: "", name: "flash.Lib" },
  { ns: "flash", name: "display.Lib" },
  { ns: "flash..display" },
  { ns: ".display" },
  { ns: "flash.default" },
  { name: "class" },
  { kind: 8 },
  { parameter: "flash" },
])("does not manufacture a package reference for %j", (options) => {
  expect(infer([0x60, 1, 0x48], options)).toEqual({
    status: "unsupported",
    offset: 0,
  });
});

it("keeps private lexical names separate from package paths", () => {
  expect(infer([0x60, 1, 0x48], { kind: 5 })).toEqual({
    status: "inferred",
    source: 'return AVM2.getlex(AVM2.privateName(1, 2, "Lib"));',
  });
});

it("keeps a private keyword separate from a public member", () => {
  expect(
    infer([0xd0, 0x66, 1, 0x48], { ns: "", name: "each", kind: 5 }),
  ).toEqual({
    status: "inferred",
    source: 'return AVM2.getproperty(this, AVM2.privateName(1, 2, "each"));',
  });
});

it("does not turn a namespaced receiver property into nested object access", () => {
  expect(infer([0xd0, 0x66, 1, 0x48])).toEqual({
    status: "unsupported",
    offset: 1,
  });
});

it("rejects a qualified assignment when a parameter shadows its package", () => {
  expect(
    infer([0x5e, 1, 0x26, 0x61, 1, 0x47], { parameter: "flash" }),
  ).toMatchObject({ status: "unsupported" });
});

it.each([
  [[0xd0, 0x66, 1, 0x48], 'return (this)["each"];'],
  [[0xd0, 0x2c, 4, 0x4f, 1, 1, 0x47], '(this)["each"]("hello");'],
  [[0xd0, 0x46, 1, 0, 0x48], 'return (this)["each"]();'],
  [[0xd0, 0x4a, 1, 0, 0x48], 'return new (this)["each"]();'],
  [[0xd0, 0x27, 0x4a, 1, 1, 0x48], 'return new (this)["each"](false);'],
  [[0xd0, 0x27, 0x61, 1, 0x47], '(this)["each"] = false;'],
  [[0xd0, 0x6a, 1, 0x48], 'return delete (this)["each"];'],
] as const)(
  "quotes a public member that is a keyword in case %#",
  (code, source) => {
    expect(infer([...code], { ns: "", name: "each" })).toEqual({
      status: "inferred",
      source,
    });
  },
);

it.each([
  { ns: "flash", name: "each" },
  { ns: "", name: "class", kind: 8 },
  { ns: "", name: "bad-name" },
  { ns: "", name: 'a"]()' },
])("keeps nonpublic or ambiguous names opaque in case %#", (options) => {
  expect(infer([0xd0, 0x66, 1, 0x48], options)).toMatchObject({
    status: "unsupported",
  });
});

it.each([
  [0x60, 1, 0x48],
  [0x5d, 1, 0x66, 1, 0x48],
  [0x5d, 1, 0x4a, 1, 0, 0x48],
  [0x5e, 2, 0x66, 1, 0x48],
])("requires an explicit receiver for a keyword member %#", (...code) => {
  expect(infer(code, { ns: "", name: "each" })).toMatchObject({
    status: "unsupported",
  });
});
