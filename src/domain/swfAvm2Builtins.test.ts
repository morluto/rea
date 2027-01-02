import { expect, it } from "vitest";
import { Budget } from "./budget.js";
import { inspectAbc } from "./swfAbc.js";
import { traceAbc } from "../../tests/fixtures/swfMovie.js";

const uri = "http://adobe.com/AS3/2006/builtin";
const infer = (
  code: readonly number[],
  {
    namespace = uri,
    kind = 8,
    method = "toUpperCase",
    parameter = "text",
    qname = 7,
  } = {},
) => {
  const strings = [namespace, method, "String", parameter];
  const abc = inspectAbc(
    traceAbc(code, {
      constantPool: [
        1,
        1,
        1,
        strings.length + 1,
        ...strings.flatMap((s) => [Buffer.byteLength(s), ...Buffer.from(s)]),
        3,
        kind,
        1,
        22,
        0,
        1,
        3,
        qname,
        1,
        2,
        7,
        2,
        3,
      ],
      signature: [1, 0, 0, 0, 128, 4],
      locals: 2,
    }),
    new Budget(4096),
  );
  if (abc.status !== "decoded") throw new Error(abc.status);
  return abc.methods[0]!.reconstruction;
};
const upper = [0xd1, 0x46, 1, 0, 0x80, 2, 0x48];
it("keeps the AS3 namespace on a built-in string method", () => {
  expect(infer(upper)).toEqual({
    status: "inferred",
    source: "return AVM2.coerce_s((text).AS3::toUpperCase());",
  });
});
it("reads an AS3-qualified member before it is called", () => {
  expect(infer([0xd1, 0x66, 1, 0x48])).toEqual({
    status: "inferred",
    source: "return (text).AS3::toUpperCase;",
  });
});
it("retains arguments of a call without a result", () => {
  expect(
    infer([0xd1, 0x24, 5, 0x4f, 1, 1, 0x47], { method: "charAt" }),
  ).toEqual({ status: "inferred", source: "(text).AS3::charAt(5);" });
});
it.each([
  { kind: 22 },
  { kind: 23 },
  { qname: 13 },
  { namespace: "", method: uri + ".toUpperCase" },
  { namespace: "", method: "AS3::toUpperCase" },
  { method: "name.with.dots" },
  { method: "private" },
  { parameter: "AS3" },
  { method: "bad()" },
])("does not invent a built-in access for %j", (options) => {
  expect(infer(upper, options)).toEqual({ status: "unsupported", offset: 1 });
});
it("keeps a private namespace with the built-in URI distinct from AS3", () => {
  expect(infer(upper, { kind: 5 })).toEqual({
    status: "inferred",
    source:
      'return AVM2.coerce_s(AVM2.callproperty(text, AVM2.privateName(1, 1, "toUpperCase")));',
  });
});

it("keeps an ordinary public method unqualified", () => {
  expect(infer(upper, { kind: 22, namespace: "" })).toEqual({
    status: "inferred",
    source: "return AVM2.coerce_s((text).toUpperCase());",
  });
});

const custom = { namespace: "haxe:IMap", method: "get" };
const key = 'AVM2.qname(1, "haxe:IMap", "get")';

it("keeps the explicit namespace in a descendant search", () => {
  const code = [0xd1, 0x59, 1, 0x48];
  expect(infer(code, custom)).toEqual({
    status: "inferred",
    source: `return AVM2.getdescendants(text, ${key});`,
  });
  expect(infer(code, { kind: 22, namespace: "" })).toEqual({
    status: "inferred",
    source: 'return AVM2.getdescendants(text, 1, "toUpperCase");',
  });
  expect(infer(code)).toEqual({ status: "unsupported", offset: 1 });
});

it.each([
  [
    [0xd1, 0x24, 5, 0x46, 1, 1, 0x48],
    `return AVM2.callproperty(text, ${key}, 5);`,
  ],
  [[0xd1, 0x24, 6, 0x4f, 1, 1, 0x47], `AVM2.callpropvoid(text, ${key}, 6);`],
  [[0xd1, 0x66, 1, 0x48], `return AVM2.getproperty(text, ${key});`],
  [[0xd1, 0x20, 0x61, 1, 0x47], `AVM2.setproperty(text, ${key}, null);`],
  [[0xd1, 0x20, 0x68, 1, 0x47], `AVM2.initproperty(text, ${key}, null);`],
  [[0xd1, 0x6a, 1, 0x48], `return AVM2.deleteproperty(text, ${key});`],
  [[0xd1, 0x4a, 1, 0, 0x48], `return AVM2.constructprop(text, ${key});`],
  [
    [0x5d, 1, 0x66, 1, 0x48],
    `return AVM2.getproperty(AVM2.findpropstrict(1), ${key});`,
  ],
] as const)(
  "preserves the URI, pool index and operand order of a named namespace %#",
  (code, source) => {
    expect(infer(code, custom)).toEqual({ status: "inferred", source });
    expect(infer(code, { ...custom, parameter: "AVM2" })).toMatchObject({
      status: "unsupported",
    });
  },
);

it.each([uri + "/", "https://adobe.com/AS3/2006/builtin", 'game."world"\n'])(
  "quotes a non-builtin namespace without turning it into a qualifier %#",
  (namespace) => {
    const method = namespace.startsWith("game") ? "draw.frame" : "toUpperCase";
    expect(infer(upper, { namespace, method })).toEqual({
      status: "inferred",
      source: `return AVM2.coerce_s(AVM2.callproperty(text, AVM2.qname(1, ${JSON.stringify(namespace)}, "${method}")));`,
    });
  },
);

it.each([
  [0x66, "getproperty"],
  [0x59, "getdescendants"],
  [0x6a, "deleteproperty"],
] as const)(
  "preserves the qualified attribute index with %i",
  (op, operation) => {
    expect(infer([0xd1, op, 1, 0x48], { ...custom, qname: 13 })).toEqual({
      status: "inferred",
      source: `return AVM2.${operation}(text, AVM2.attribute(1, "get"));`,
    });
  },
);

it("keeps explicit namespaces out of lexical names, attributes and unrelated scopes", () => {
  for (const code of [
    [0x60, 1, 0x48],
    [0x5d, 2, 0x66, 1, 0x48],
  ]) {
    expect(infer(code, custom)).toMatchObject({ status: "unsupported" });
  }
  expect(infer(upper, { ...custom, qname: 13 })).toMatchObject({
    status: "unsupported",
  });
  expect(infer([0xd1, 0x46, 1, 1, 0x48], custom)).toEqual({
    status: "malformed",
    offset: 1,
  });
});

it("bounds repeated escaped namespace references", () => {
  const accesses = Array.from({ length: 15 }, () => [0xd1, 0x4f, 1, 0]).flat();
  expect(infer([...accesses, 0x47], custom)).toMatchObject({
    status: "inferred",
  });
  expect(
    infer([...accesses, 0x47], { namespace: "\0".repeat(100) }),
  ).toMatchObject({ status: "limited" });
});
