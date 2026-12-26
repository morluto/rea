import { describe, expect, it } from "vitest";

import { Budget } from "../budget.js";
import { ParseFailureError } from "../parseFailure.js";
import { parseSolidityAbi } from "./solidityAbi.js";
import { decodeAbiParameters, type AbiRow } from "./solidityAbiDecode.js";

interface Input {
  readonly name?: string;
  readonly type: string;
  readonly components?: readonly Input[];
}
const parameters = (...inputs: readonly (string | Input)[]) => {
  const abi = parseSolidityAbi(
    JSON.stringify([
      {
        type: "function",
        name: "f",
        inputs: inputs.map((input) =>
          typeof input === "string" ? { type: input } : input,
        ),
      },
    ]),
  );
  const item = abi.ok ? abi.value.items[0] : undefined;
  if (item === undefined) throw new Error("Fixture ABI was not admitted");
  return item.inputs;
};

const word = (value: number | bigint): string =>
  BigInt.asUintN(256, BigInt(value)).toString(16).padStart(64, "0");
const padded = (text: string): string =>
  Buffer.from(text).toString("hex").padEnd(64, "0");
const payload = (...words: readonly string[]) =>
  Buffer.from(words.join(""), "hex");

const decode = (
  types: ReturnType<typeof parameters>,
  data: Uint8Array,
  { start = 0 } = {},
) => decodeAbiParameters(types, data, start, new Budget(10_000));

const contents = (rows: readonly AbiRow[]) =>
  Object.fromEntries(
    rows.map(({ path, content }) => [
      path,
      "value" in content
        ? content.value
        : content.kind === "array"
          ? `length ${String(content.length)}`
          : content.reason,
    ]),
  );

describe("Solidity ABI specification examples", () => {
  it("decodes sam(bytes,bool,uint256[])", () => {
    const data = payload(
      ...[0x60, 1, 0xa0, 4].map(word),
      padded("dave"),
      ...[3, 1, 2, 3].map(word),
    );
    const result = decode(parameters("bytes", "bool", "uint256[]"), data);
    expect(result).toMatchObject({ status: "decoded", notes: [] });
    expect(contents(result.values)).toEqual({
      0: "0x64617665",
      1: true,
      2: "length 3",
      "2[0]": "1",
      "2[1]": "2",
      "2[2]": "3",
    });
  });

  it("decodes f(uint256,uint32[],bytes10,bytes) after a selector", () => {
    const data = payload(
      "8be65246",
      word(0x123),
      word(0x80),
      padded("1234567890"),
      word(0xe0),
      ...[2, 0x456, 0x789, 13].map(word),
      padded("Hello, world!"),
    );
    const result = decode(
      parameters("uint256", "uint32[]", "bytes10", "bytes"),
      data,
      { start: 4 },
    );
    expect(result).toMatchObject({ status: "decoded", notes: [] });
    expect(contents(result.values)).toEqual({
      0: "291",
      1: "length 2",
      "1[0]": "1110",
      "1[1]": "1929",
      2: "0x31323334353637383930",
      3: `0x${Buffer.from("Hello, world!").toString("hex")}`,
    });
    const { offset, length } = result.values.at(-1)!.range;
    expect(data.subarray(offset, offset + length).toString()).toBe(
      "Hello, world!",
    );
  });

  it("decodes g(uint256[][],string[])", () => {
    const data = payload(
      ...[0x40, 0x140, 2, 0x40, 0xa0, 2, 1, 2, 1, 3].map(word),
      ...[3, 0x60, 0xa0, 0xe0, 3].map(word),
      padded("one"),
      word(3),
      padded("two"),
      word(5),
      padded("three"),
    );
    const result = decode(parameters("uint256[][]", "string[]"), data);
    expect(result).toMatchObject({ status: "decoded", notes: [] });
    expect(contents(result.values)).toEqual({
      0: "length 2",
      "0[0]": "length 2",
      "0[0][0]": "1",
      "0[0][1]": "2",
      "0[1]": "length 1",
      "0[1][0]": "3",
      1: "length 3",
      "1[0]": "one",
      "1[1]": "two",
      "1[2]": "three",
    });
  });
});

describe("Solidity ABI values", () => {
  it("resolves nested tuple offsets against their own base", () => {
    const outer: Input = {
      name: "order",
      type: "tuple",
      components: [
        { name: "id", type: "uint8" },
        {
          name: "item",
          type: "tuple",
          components: [
            { name: "label", type: "string" },
            { name: "pair", type: "bool[2]" },
          ],
        },
      ],
    };
    const result = decode(
      parameters(outer, "uint256"),
      payload(...[0x40, 9, 7, 0x40, 0x60, 1, 0, 2].map(word), padded("ok")),
    );
    expect(result).toMatchObject({ status: "decoded", notes: [] });
    expect(contents(result.values)).toEqual({
      "order.id": "7",
      "order.item.label": "ok",
      "order.item.pair": "length 2",
      "order.item.pair[0]": true,
      "order.item.pair[1]": false,
      1: "9",
    });
  });

  it.each([
    ["uint256", (1n << 256n) - 1n],
    ["int256", (1n << 255n) - 1n],
    ["int256", -(1n << 255n)],
    ["int8", -128n],
    ["uint8", 255n],
  ])("keeps the %s value %s exact through JSON", (type, value) => {
    const { status, values } = decode(parameters(type), payload(word(value)));
    expect(status).toBe("decoded");
    expect(JSON.parse(JSON.stringify(values[0]?.content))).toEqual({
      kind: "integer",
      value: value.toString(),
    });
  });

  it("decodes addresses and external function values", () => {
    const callback = "ab".repeat(24);
    expect(
      contents(
        decode(
          parameters("address", "function"),
          payload(
            `${"00".repeat(12)}${"cd".repeat(20)}`,
            callback.padEnd(64, "0"),
          ),
        ).values,
      ),
    ).toEqual({ 0: `0x${"cd".repeat(20)}`, 1: `0x${callback}` });
  });

  it("keeps the bytes of a string that is not UTF-8", () => {
    expect(
      decode(
        parameters("string"),
        payload(word(0x20), word(2), "c328".padEnd(64, "0")),
      ),
    ).toMatchObject({
      status: "decoded",
      values: [{ content: { kind: "invalid_utf8", value: "0xc328" } }],
    });
  });
});

describe("Solidity ABI payload faults", () => {
  const huge = word((1n << 256n) - 1n);

  it.each([
    ["uint256", ["00"], "truncated", { offset: 0, length: 1 }],
    ["uint256", [], "truncated", { offset: 0, length: 0 }],
    ["uint256[3]", [word(1), word(2)], "truncated", { offset: 0, length: 32 }],
    ["uint256[4294967296]", [word(1)], "truncated", { offset: 0, length: 32 }],
    ["string", [word(0x20)], "truncated", { offset: 32, length: 0 }],
    ["string", [word(0x21)], "offset_out_of_bounds", { offset: 0, length: 32 }],
    ["string", [huge], "offset_out_of_bounds", { offset: 0, length: 32 }],
    [
      "bytes",
      [word(0x20), word(33), word(0)],
      "length_exceeds_payload",
      { offset: 32, length: 32 },
    ],
    [
      "uint256[]",
      [word(0x20), huge],
      "length_exceeds_payload",
      { offset: 32, length: 32 },
    ],
    [
      "uint256[]",
      [word(0x20), word(2), word(1)],
      "length_exceeds_payload",
      { offset: 32, length: 32 },
    ],
    ["uint8", [word(256)], "noncanonical_word", { offset: 0, length: 32 }],
    ["int8", [word(128)], "noncanonical_word", { offset: 0, length: 32 }],
    ["bool", [word(2)], "noncanonical_word", { offset: 0, length: 32 }],
    [
      "address",
      [word(1n << 160n)],
      "noncanonical_word",
      { offset: 0, length: 32 },
    ],
    ["bytes4", [word(1)], "noncanonical_word", { offset: 0, length: 32 }],
  ])("reports %s fault %# with its bytes", (type, words, code, range) => {
    expect(decode(parameters(type), payload(...words))).toMatchObject({
      status: "malformed",
      values: [
        { path: "0", range, content: { kind: "undecoded", reason: code } },
      ],
      notes: [],
    });
  });

  it("keeps values around a fault", () => {
    const result = decode(
      parameters("uint256", "string", "bool"),
      payload(word(7), huge, word(1)),
    );
    expect(result.status).toBe("malformed");
    expect(contents(result.values)).toEqual({
      0: "7",
      1: "offset_out_of_bounds",
      2: true,
    });
  });

  it("never reads past a truncation", () => {
    const types = parameters("uint256", "string[]", "bytes");
    const complete = payload(
      ...[1, 0x60, 0xe0, 1, 0x20, 2].map(word),
      padded("hi"),
      ...[1].map(word),
      padded("x"),
    );
    expect(decode(types, complete)).toMatchObject({
      status: "decoded",
      notes: [],
    });
    for (let length = 0; length <= complete.length - 32; length++)
      expect(decode(types, complete.subarray(0, length)).status).toBe(
        "malformed",
      );
  });

  it("notes trailing bytes and unusual padding without failing", () => {
    const start = payload(word(0x20), word(1));
    const types = parameters("bytes");
    const notes = (...tail: readonly string[]) =>
      decode(types, Buffer.concat([start, payload(...tail)]));
    expect(notes(padded("x"), "beef")).toMatchObject({
      status: "decoded",
      notes: [{ code: "trailing_bytes", range: { offset: 96, length: 2 } }],
    });
    expect(notes("78".repeat(32))).toMatchObject({
      status: "decoded",
      notes: [
        { code: "nonzero_bytes_padding", range: { offset: 65, length: 31 } },
      ],
    });
    expect(notes("78")).toMatchObject({
      status: "decoded",
      notes: [
        { code: "missing_bytes_padding", range: { offset: 65, length: 0 } },
      ],
    });
  });
});

describe("Solidity ABI expansion limits", () => {
  const limited = (
    types: ReturnType<typeof parameters>,
    data: Uint8Array,
    maximumWords: number,
  ): number | undefined => {
    const budget = new Budget(maximumWords);
    try {
      decodeAbiParameters(types, data, 0, budget);
      return undefined;
    } catch (cause: unknown) {
      if (!(cause instanceof ParseFailureError)) throw cause;
      const { failure } = cause as ParseFailureError<"limit">;
      expect(failure).toMatchObject({
        kind: "limit",
        limit: { name: "max_decoded_words", maximum: maximumWords },
      });
      return Number(failure.limit.required);
    }
  };
  const sharedOffsets = (count: number, ...tail: readonly string[]) =>
    payload(
      word(0x20),
      word(count),
      ...Array.from({ length: count }, () => word(count * 32)),
      ...tail,
    );

  it("stops nested arrays that share one encoding", () => {
    const inner = Array.from({ length: 1000 }, () => word(1));
    expect(
      limited(
        parameters("uint256[][]"),
        sharedOffsets(1000, word(1000), ...inner),
        5000,
      ),
    ).toBe(5006);
  });

  it("counts repeated byte content, not only values", () => {
    expect(
      limited(
        parameters("bytes[]"),
        sharedOffsets(100, word(32_000), "ab".repeat(32_000)),
        5000,
      ),
    ).toBeGreaterThan(5000);
  });

  it("counts repeated ABI names", () => {
    expect(
      limited(
        parameters({
          type: "tuple[]",
          components: [{ name: "n".repeat(32_000), type: "bool" }],
        }),
        payload(
          word(0x20),
          word(100),
          ...Array.from({ length: 100 }, () => word(1)),
        ),
        5000,
      ),
    ).toBeGreaterThan(5000);
  });

  it("admits a payload at the exact limit", () => {
    const data = payload(word(0x20), word(3), word(1), word(2), word(3));
    expect(limited(parameters("uint256[]"), data, 4)).toBeUndefined();
    expect(limited(parameters("uint256[]"), data, 3)).toBe(4);
  });
});
