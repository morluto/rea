import { describe, expect, it } from "vitest";

import { abiSelector, parseSolidityAbi } from "./solidityAbi.js";

const parse = (value: unknown) => {
  const result = parseSolidityAbi(JSON.stringify(value));
  if (!result.ok) throw new Error(result.error);
  return result.value;
};
const fn = (name: string, inputs: unknown, outputs: unknown = []) => ({
  type: "function",
  name,
  inputs,
  outputs,
});
const typed = (type: string, components?: unknown) => ({
  name: "value",
  type,
  ...(components === undefined ? {} : { components }),
});
const inputType = (parameter: unknown) =>
  parse([fn("f", [parameter])]).items[0]?.inputs[0]?.type;

describe("Solidity ABI identities", () => {
  it.each([
    ["Error(string)", "0x08c379a0"],
    ["Panic(uint256)", "0x4e487b71"],
    ["transfer(address,uint256)", "0xa9059cbb"],
    ["balanceOf(address)", "0x70a08231"],
  ])("computes the Ethereum Keccak selector of %s", (signature, selector) => {
    expect(abiSelector(signature)).toBe(selector);
  });

  it("derives signatures, selectors and event topics from types only", () => {
    const { items, rejected, entries } = parse([
      { type: "constructor", inputs: [] },
      { type: "receive" },
      fn("transfer", [typed("address"), typed("uint256")], [typed("bool")]),
      { type: "error", name: "Denied", inputs: [typed("address")] },
      {
        type: "event",
        name: "Transfer",
        inputs: [
          { ...typed("address"), indexed: true },
          { ...typed("address"), indexed: true },
          { ...typed("uint256"), indexed: false },
        ],
      },
      { type: "event", name: "Hidden", inputs: [], anonymous: true },
    ]);
    expect(entries).toBe(6);
    expect(rejected).toEqual([]);
    expect(items).toMatchObject([
      {
        kind: "function",
        abiIndex: 2,
        signature: "transfer(address,uint256)",
        selector: "0xa9059cbb",
        outputs: { ok: true, value: [{ type: { canonical: "bool" } }] },
      },
      { kind: "error", abiIndex: 3, signature: "Denied(address)" },
      {
        kind: "event",
        abiIndex: 4,
        topic0:
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
        inputs: [{ indexed: true }, { indexed: true }, { indexed: false }],
      },
      { kind: "event", abiIndex: 5, topic0: null },
    ]);
  });

  it("keeps overloads and repeated entries distinct", () => {
    const { items } = parse([
      fn("set", [typed("uint256")]),
      fn("set", [typed("bytes32")]),
      fn("set", [typed("uint256")]),
    ]);
    expect(
      items.map(({ abiIndex, signature }) => [abiIndex, signature]),
    ).toEqual([
      [0, "set(uint256)"],
      [1, "set(bytes32)"],
      [2, "set(uint256)"],
    ]);
  });
});

describe("Solidity ABI types", () => {
  it("expands nested tuples and records their layout", () => {
    expect(
      inputType(
        typed("tuple[2][]", [
          typed("uint8"),
          typed("tuple", [typed("string"), typed("bytes4[3]")]),
        ]),
      ),
    ).toMatchObject({
      canonical: "(uint8,(string,bytes4[3]))[2][]",
      dynamic: true,
      headBytes: 32,
      length: null,
      element: { length: 2, dynamic: true, headBytes: 32 },
    });
  });

  it("sizes static aggregates inline", () => {
    expect(
      inputType(typed("tuple[3]", [typed("uint256"), typed("bool[2]")])),
    ).toMatchObject({ dynamic: false, headBytes: 288 });
  });

  it.each([
    ["uint", "unknown_type"],
    ["uint7", "unknown_type"],
    ["int264", "unknown_type"],
    ["bytes0", "unknown_type"],
    ["bytes33", "unknown_type"],
    ["uint256[", "unknown_type"],
    ["uint256[01]", "unknown_type"],
    ["uint256[2]x", "unknown_type"],
    ["Lib.Data storage", "unknown_type"],
    ["fixed128x18", "unsupported_type"],
    ["ufixed", "unsupported_type"],
    ["uint256[0]", "zero_size_type"],
    ["uint256[0][]", "zero_size_type"],
    ["uint256[9007199254740991]", "type_size_out_of_range"],
    [`uint256${"[]".repeat(65)}`, "type_nesting_too_deep"],
  ])("rejects %s as %s", (type, reason) => {
    expect(parse([fn("f", [typed(type)]), fn("g", [])])).toMatchObject({
      items: [{ name: "g", abiIndex: 1 }],
      rejected: [{ index: 0, reason, type }],
    });
  });

  it("rejects empty and excessively nested tuples", () => {
    let nested: unknown = typed("uint256");
    for (let depth = 0; depth < 65; depth++) nested = typed("tuple", [nested]);
    expect(
      parse([fn("f", [typed("tuple", [])]), fn("g", [nested])]).rejected,
    ).toMatchObject([
      { index: 0, reason: "zero_size_type" },
      { index: 1, reason: "type_nesting_too_deep" },
    ]);
  });

  it.each([
    [null],
    [{ type: "struct", name: "f", inputs: [] }],
    [{ type: "function", name: "f(", inputs: [] }],
    [{ type: "function", name: "f" }],
    [fn("f", [{ name: "missing type" }])],
    [fn("f", [typed("tuple")])],
    [{ type: "event", name: "E", inputs: [typed("uint256")] }],
    [{ type: "event", name: "E", inputs: [], anonymous: "yes" }],
  ])("keeps malformed entry %# visible", (entry) => {
    expect(parse([entry])).toMatchObject({
      entries: 1,
      items: [],
      rejected: [{ index: 0, reason: "malformed_entry" }],
    });
  });
});

describe("Solidity ABI outputs", () => {
  it.each([
    ["none", "malformed_entry", null],
    [[typed("fixed128x18")], "unsupported_type", "fixed128x18"],
  ])("keeps a function whose outputs are %j", (outputs, reason, type) => {
    expect(parse([fn("burn", [typed("uint256")], outputs)])).toMatchObject({
      items: [{ signature: "burn(uint256)", outputs: { ok: false } }],
      rejected: [{ index: 0, part: "outputs", reason, type }],
    });
  });
});

describe("Solidity ABI parameter keys", () => {
  it("uses positions for unnamed and repeated names", () => {
    const named = (name: string) => ({ name, type: "bool" });
    expect(
      parse([fn("f", [named("a"), named(""), named("a")])]).items[0]?.inputs,
    ).toMatchObject([{ key: "a" }, { key: "1" }, { key: "2" }]);
  });

  it("uses positions for names that are not identifiers", () => {
    const { items, rejected } = parse([
      fn("f", [
        { name: "token-id", type: "bool" },
        { name: "a[0].b", type: "bool" },
      ]),
    ]);
    expect(items[0]?.inputs).toMatchObject([{ key: "0" }, { key: "1" }]);
    expect(rejected).toEqual([]);
  });
});

describe("Solidity ABI documents", () => {
  const abi = [fn("f", [])];

  it.each([
    ["array", abi],
    ["artifact", { contractName: "C", abi }],
    ["solc-metadata", { language: "Solidity", output: { abi } }],
  ])("recognizes the %s shape", (shape, document) => {
    expect(parse(document)).toMatchObject({ shape, items: [{ name: "f" }] });
  });

  it.each([
    ["invalid_json", "["],
    ["duplicate_json_member", '[{"type":"function","type":"error"}]'],
    ["unrecognized_shape", '{"abi":{}}'],
    ["unrecognized_shape", "null"],
    ["ambiguous_shape", '{"abi":[],"output":{"abi":[]}}'],
  ])("refuses a document as %s", (error, text) => {
    expect(parseSolidityAbi(text)).toEqual({ ok: false, error });
  });
});
