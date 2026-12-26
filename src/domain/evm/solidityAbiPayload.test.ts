import { describe, expect, it } from "vitest";
import { z } from "zod";

import { parseSolidityAbi } from "./solidityAbi.js";
import {
  abiPayloadMatchShape,
  matchAbiPayload,
  type AbiPayloadSelection,
} from "./solidityAbiMatch.js";
import {
  abiPayloadSelection,
  decodeSolidityAbiPayloadInputSchema,
} from "./solidityAbiPayload.js";

const matchSchema = z.strictObject(abiPayloadMatchShape);
const word = (value: number | bigint): string =>
  value.toString(16).padStart(64, "0");
const text = (value: string): string =>
  word(value.length) + Buffer.from(value).toString("hex").padEnd(64, "0");
const bytes = (...parts: readonly string[]) =>
  Buffer.from(parts.join(""), "hex");
const uint = (name: string) => ({ name, type: "uint256" });
const fn = (name: string, inputs: unknown[], outputs: unknown[] = []) => ({
  type: "function",
  name,
  inputs,
  outputs,
});
const event = (
  name: string,
  inputs: readonly (readonly [string, string, boolean])[],
  anonymous = false,
) => ({
  type: "event",
  name,
  anonymous,
  inputs: inputs.map(([key, type, indexed]) => ({ name: key, type, indexed })),
});

const attempt = (
  abi: readonly unknown[],
  payload: Uint8Array,
  selection: AbiPayloadSelection,
  maximumWords = 1000,
) => {
  const parsed = parseSolidityAbi(JSON.stringify(abi));
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.value.rejected).toEqual([]);
  return matchAbiPayload(parsed.value.items, payload, selection, maximumWords);
};
const match = (...input: Parameters<typeof attempt>) => {
  const result = attempt(...input);
  if (!result.ok) throw new Error(result.error);
  return matchSchema.parse(result.value);
};

describe("ABI calldata", () => {
  const calldata = { role: "calldata" } as const;

  it("selects one overload by its selector", () => {
    const abi = [
      fn("transfer", [{ name: "to", type: "address" }, uint("amount")]),
      fn("transfer", [{ name: "to", type: "address" }]),
    ];
    expect(match(abi, bytes("a9059cbb", word(5), word(9)), calldata)).toEqual({
      selector: "0xa9059cbb",
      match: "unique",
      ambiguous: false,
      unmatched: null,
      candidates: [
        {
          source: "caller_abi",
          abi_index: 0,
          kind: "function",
          signature: "transfer(address,uint256)",
          identified_by: "selector",
          status: "decoded",
          values: [
            {
              path: "to",
              type: "address",
              range: { offset: 4, length: 32 },
              content: { kind: "bytes", value: `0x${"5".padStart(40, "0")}` },
            },
            {
              path: "amount",
              type: "uint256",
              range: { offset: 36, length: 32 },
              content: { kind: "integer", value: "9" },
            },
          ],
          notes: [],
          indexed: [],
          panic_reason: null,
        },
      ],
    });
  });

  it("keeps every function behind a real selector collision", () => {
    const result = match(
      [
        fn("burn", [uint("amount")]),
        fn("collate_propagate_storage", [{ name: "x", type: "bytes16" }]),
      ],
      bytes("42966c68", word(7)),
      calldata,
    );
    expect(result).toMatchObject({
      selector: "0x42966c68",
      match: "ambiguous",
      ambiguous: true,
      candidates: [
        {
          abi_index: 0,
          status: "decoded",
          values: [{ content: { value: "7" } }],
        },
        {
          abi_index: 1,
          status: "malformed",
          values: [{ content: { reason: "noncanonical_word" } }],
        },
      ],
    });
  });

  it.each([
    ["", null, "empty_calldata"],
    ["a9059c", null, "shorter_than_selector"],
    ["deadbeef00", "0xdeadbeef", "unmatched_selector"],
  ])("keeps unmatched calldata %j raw", (hex, selector, reason) => {
    expect(match([fn("f", [])], bytes(hex), calldata)).toEqual({
      selector,
      match: "none",
      ambiguous: false,
      unmatched: { reason, raw: `0x${hex}` },
      candidates: [],
    });
  });

  it("decodes calldata of a function whose outputs are unusable", () => {
    const parsed = parseSolidityAbi(
      JSON.stringify([
        fn("burn", [uint("token-id")], [{ type: "fixed128x18" }]),
      ]),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    expect(
      matchAbiPayload(
        parsed.value.items,
        bytes("42966c68", word(7)),
        calldata,
        10,
      ),
    ).toMatchObject({
      ok: true,
      value: {
        match: "unique",
        candidates: [{ values: [{ path: "0", content: { value: "7" } }] }],
      },
    });
  });

  it("does not match an error by a function selector", () => {
    expect(
      match(
        [{ type: "error", name: "burn", inputs: [uint("amount")] }],
        bytes("42966c68", word(7)),
        calldata,
      ).match,
    ).toBe("none");
  });
});

describe("ABI revert data", () => {
  const revert = { role: "revert_data" } as const;

  it("decodes Error(string) without a caller declaration", () => {
    expect(
      match([], bytes("08c379a0", word(32), text("denied")), revert),
    ).toMatchObject({
      match: "unique",
      candidates: [
        {
          source: "solidity_builtin",
          abi_index: null,
          signature: "Error(string)",
          panic_reason: null,
          values: [
            { path: "message", content: { kind: "text", value: "denied" } },
          ],
        },
      ],
    });
  });

  it.each([
    [0x11, "arithmetic overflow or underflow"],
    [0x32, "array index out of bounds"],
    [0x99, null],
  ])("explains Panic code %i as %s", (code, panic_reason) => {
    expect(match([], bytes("4e487b71", word(code)), revert)).toMatchObject({
      candidates: [
        {
          signature: "Panic(uint256)",
          panic_reason,
          values: [{ content: { value: String(code) } }],
        },
      ],
    });
  });

  it("keeps a caller error that repeats a built-in signature", () => {
    expect(
      match(
        [{ type: "error", name: "Panic", inputs: [uint("reason")] }],
        bytes("4e487b71", word(1)),
        revert,
      ),
    ).toMatchObject({
      ambiguous: true,
      candidates: [
        { source: "solidity_builtin", abi_index: null },
        {
          source: "caller_abi",
          abi_index: 0,
          panic_reason: null,
          values: [{ path: "reason" }],
        },
      ],
    });
  });

  it.each([
    ["", null, "empty_revert"],
    ["08c3", null, "shorter_than_selector"],
    ["deadbeef", "0xdeadbeef", "unmatched_custom_error"],
  ])("keeps unmatched revert data %j raw", (hex, selector, reason) => {
    expect(match([], bytes(hex), revert)).toMatchObject({
      selector,
      match: "none",
      unmatched: { reason, raw: `0x${hex}` },
    });
  });
});

describe("ABI return data", () => {
  const abi = [
    fn("read", [], [uint("")]),
    fn("read", [], [{ name: "ok", type: "bool" }]),
    fn("other", [], [uint("")]),
  ];

  it("decodes outputs of every entry with the selected signature", () => {
    expect(
      match(abi, bytes(word(2)), { role: "return_data", function: "read()" }),
    ).toMatchObject({
      selector: null,
      ambiguous: true,
      candidates: [
        {
          abi_index: 0,
          identified_by: "caller_signature",
          values: [{ path: "0", content: { value: "2" } }],
        },
        { abi_index: 1, status: "malformed" },
      ],
    });
  });

  it.each([
    [[uint("")], "ambiguous", ["decoded", "outputs_unusable"]],
    [undefined, "unique", ["outputs_unusable"]],
  ])(
    "keeps a declaration with unusable outputs beside %j",
    (usable, expected, statuses) => {
      const parsed = parseSolidityAbi(
        JSON.stringify([
          ...(usable === undefined ? [] : [fn("rate", [], usable)]),
          fn("rate", [], [{ type: "fixed128x18" }]),
        ]),
      );
      if (!parsed.ok) throw new Error(parsed.error);
      const result = matchAbiPayload(
        parsed.value.items,
        bytes(word(2)),
        { role: "return_data", function: "rate()" },
        100,
      );
      if (!result.ok) throw new Error(result.error);
      const value = matchSchema.parse(result.value);
      expect(value.match).toBe(expected);
      expect(value.candidates.map(({ status }) => status)).toEqual(statuses);
    },
  );

  it("refuses a signature the ABI does not declare", () => {
    expect(
      attempt(abi, bytes(), { role: "return_data", function: "read" }),
    ).toEqual({ ok: false, error: "function_not_in_abi" });
  });
});

describe("ABI event logs", () => {
  const TRANSFER =
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const topic = (value: number) => `0x${word(value)}`;
  const log = (...topics: readonly string[]) =>
    ({ role: "event_log", topics }) as const;
  const erc20 = event("Transfer", [
    ["from", "address", true],
    ["to", "address", true],
    ["value", "uint256", false],
  ]);
  const erc721 = event("Transfer", [
    ["from", "address", true],
    ["to", "address", true],
    ["tokenId", "uint256", true],
  ]);

  it("keeps indexed layouts that share one event signature distinct", () => {
    expect(
      match(
        [erc20, erc721],
        bytes(word(9)),
        log(TRANSFER.toUpperCase().replace("0X", "0x"), topic(1), topic(2)),
      ),
    ).toMatchObject({
      match: "ambiguous",
      candidates: [
        {
          identified_by: "topic0",
          status: "decoded",
          values: [{ path: "value", content: { value: "9" } }],
          indexed: [
            { topic: 1, path: "from", content: { kind: "bytes" } },
            { topic: 2, path: "to", content: { kind: "bytes" } },
          ],
        },
        { status: "topic_count_mismatch", values: [], indexed: [] },
      ],
    });
  });

  it("reports indexed dynamic and aggregate values only as hashes", () => {
    const hash = `0x${"ab".repeat(32)}`;
    const result = match(
      [
        event(
          "Named",
          [
            ["label", "string", true],
            ["pair", "uint256[2]", true],
            ["flag", "bool", true],
          ],
          true,
        ),
      ],
      bytes(),
      log(hash, hash, topic(2)),
    );
    expect(result.candidates[0]).toMatchObject({
      status: "malformed",
      indexed: [
        {
          topic: 0,
          path: "label",
          content: { kind: "indexed_hash", value: hash },
        },
        { topic: 1, type: "uint256[2]", content: { kind: "indexed_hash" } },
        {
          topic: 2,
          path: "flag",
          content: { kind: "undecoded", reason: "noncanonical_word" },
        },
      ],
    });
  });

  it("offers anonymous events by topic count, including malformed ones", () => {
    const abi = [
      erc20,
      event("A", [["x", "uint8", false]], true),
      event("B", [["x", "uint256", false]], true),
      event("C", [["x", "uint256", true]], true),
    ];
    expect(match(abi, bytes(word(300)), log())).toMatchObject({
      ambiguous: true,
      candidates: [
        { abi_index: 1, identified_by: "topic_count", status: "malformed" },
        { abi_index: 2, identified_by: "topic_count", status: "decoded" },
      ],
    });
  });

  it("keeps a log that no event describes raw", () => {
    expect(match([erc20], bytes("beef"), log(topic(1)))).toMatchObject({
      match: "none",
      unmatched: { reason: "unmatched_event", raw: "0xbeef" },
    });
  });
});

describe("ABI payload limits and selection", () => {
  it("shares one word limit across all candidates", () => {
    const abi = Array.from({ length: 50 }, () => fn("burn", [uint("amount")]));
    const payload = bytes("42966c68", word(7));
    const run = (maximum: number) =>
      attempt(abi, payload, { role: "calldata" }, maximum);
    expect(run(100).ok).toBe(true);
    expect(() => run(99)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({
          kind: "limit",
          limit: { name: "max_decoded_words", maximum: 99, required: 100 },
        }),
      }),
    );
  });

  it("counts the names of indexed values reported as hashes", () => {
    const abi = [event("E", [["n".repeat(32_000), "string", true]], true)];
    const log = {
      role: "event_log",
      topics: [`0x${"ab".repeat(32)}`],
    } as const;
    expect(() => attempt(abi, bytes(), log, 1000)).toThrow(
      expect.objectContaining({
        failure: expect.objectContaining({ kind: "limit" }),
      }),
    );
    expect(attempt(abi, bytes(), log, 1010).ok).toBe(true);
  });

  const base = {
    abi_path: "/a/abi.json",
    path: "/a/payload.hex",
    encoding: "hex",
  };
  it.each([
    [{ role: "calldata" }, { role: "calldata" }],
    [
      { role: "return_data", function: "f()" },
      { role: "return_data", function: "f()" },
    ],
    [{ role: "event_log" }, { role: "event_log", topics: [] }],
  ])("accepts %j", (selected, selection) => {
    const input = decodeSolidityAbiPayloadInputSchema.parse({
      ...base,
      ...selected,
    });
    expect(input.max_decoded_words).toBe(262_144);
    expect(abiPayloadSelection(input)).toEqual(selection);
  });

  it.each([
    [{ role: "return_data" }, "function"],
    [{ role: "calldata", function: "f()" }, "function"],
    [{ role: "revert_data", topics: [] }, "topics"],
  ])("refuses %j at %s", (selected, field) => {
    const parsed = decodeSolidityAbiPayloadInputSchema.safeParse({
      ...base,
      ...selected,
    });
    expect(parsed.error?.issues.map(({ path }) => path)).toEqual([[field]]);
  });
});
