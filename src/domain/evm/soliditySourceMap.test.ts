import { describe, expect, it } from "vitest";

import {
  decodeSoliditySourceMap,
  soliditySourceMapDecodingSchema,
  type SoliditySourceMapRequest,
} from "./soliditySourceMap.js";

const UNIT = "Probe.sol";
const STOP = "00";
const PUSH0 = "5f";
const PUSH1 = "60ff";
const PUSH32 = `7f${"11".repeat(32)}`;

interface Node {
  readonly object: string;
  readonly sourceMap?: string;
  readonly generatedSources?: readonly object[];
}
const yul = (id: number, contents: string) => ({
  id,
  name: "#utility.yul",
  language: "Yul",
  contents,
});
const metadataFor = (recorded: object) =>
  JSON.stringify({ sources: { [UNIT]: recorded } });
const output = (
  deployedBytecode: Node,
  bytecode?: Node,
  metadata = metadataFor({ urls: ["dweb:/ipfs/recorded"] }),
) => ({
  sources: { [UNIT]: { id: 0 } },
  contracts: {
    [UNIT]: { Probe: { metadata, evm: { bytecode, deployedBytecode } } },
  },
});
const request = (
  pcs: readonly number[],
  source?: string | Uint8Array,
  extra: Partial<SoliditySourceMapRequest> = {},
): SoliditySourceMapRequest => ({
  sourceUnit: UNIT,
  contract: "Probe",
  code: "deployed",
  artifactBinding: "matched",
  pcs,
  ipfsCid: () => "recorded",
  suppliedSources: new Map(
    source === undefined ? [] : [[UNIT, Buffer.from(source)]],
  ),
  maxSnippetBytes: 240,
  checkpoint: async () => {},
  parseMetadata: async (text) => {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return undefined;
    }
  },
  ...extra,
});
const decode = async (artifact: unknown, input: SoliditySourceMapRequest) => {
  const result = await decodeSoliditySourceMap(artifact, input);
  if (!result.ok) throw new Error(result.error.kind);
  return soliditySourceMapDecodingSchema.parse(result.value);
};
const failure = async (artifact: unknown, input = request([0])) => {
  const result = await decodeSoliditySourceMap(artifact, input);
  return result.ok ? "decoded" : result.error.kind;
};

describe("instruction and entry association", () => {
  it("joins entries to byte PCs across PUSH immediates", async () => {
    const { association, mappings } = await decode(
      output({
        object: PUSH0 + PUSH1 + PUSH32 + STOP,
        sourceMap: "0:1:0:-:0;1:1;2:1;3:1",
      }),
      request([0, 1, 3, 36]),
    );
    expect(association).toBe("aligned");
    expect(
      mappings.map(({ instruction, span }) => [
        instruction?.start_pc,
        instruction?.end_pc,
        instruction?.opcode,
        span?.start,
      ]),
    ).toEqual([
      [0, 1, "0x5f", 0],
      [1, 3, "0x60", 1],
      [3, 36, "0x7f", 2],
      [36, 37, "0x00", 3],
    ]);
  });

  it("names the containing instruction for a PC inside PUSH data", async () => {
    const { mappings } = await decode(
      output({ object: PUSH32 + STOP, sourceMap: "0:1:0:-:0;" }),
      request([20], "a"),
    );
    expect(mappings[0]).toMatchObject({
      status: "not_instruction_start",
      instruction: { start_pc: 0, end_pc: 33 },
      span: null,
      source: null,
    });
  });

  it("reports data after the map without decoding it as a truncated PUSH", async () => {
    const { mappings, coverage } = await decode(
      output({ object: `${STOP}fe7f00`, sourceMap: "0:1:0:-:0" }),
      request([1, 2, 4]),
    );
    expect(mappings).toMatchObject([
      { status: "beyond_map", instruction: null },
      { status: "beyond_map", instruction: null },
      { status: "out_of_range", instruction: null },
    ]);
    expect(coverage).toMatchObject({
      instructions: 1,
      bytes_beyond_map: 3,
      truncated_instruction: 0,
    });
  });

  it("keeps the range of a truncated PUSH but no verified source", async () => {
    const artifact = (object: string) =>
      output({ object, sourceMap: "0:1:0:-:0" });
    const complete = await decode(artifact("61ffff"), request([0], "a"));
    expect(complete.mappings[0]?.source?.snippet?.text).toBe("a");
    const { sources, mappings, coverage } = await decode(
      artifact("61ff"),
      request([0, 1], "a"),
    );
    expect(sources[0]?.binding).toBe("verified");
    expect(mappings).toMatchObject([
      {
        status: "truncated_instruction",
        instruction: { start_pc: 0, end_pc: 2, opcode: "0x61" },
        span: null,
        source: null,
      },
      { status: "not_instruction_start", span: null, source: null },
    ]);
    expect(coverage).toMatchObject({
      entries: 1,
      mapped: 0,
      truncated_instruction: 1,
      bytes_beyond_map: 0,
    });
  });

  it("withholds every span when entries outnumber instructions", async () => {
    const { association, mappings } = await decode(
      output({ object: STOP, sourceMap: "0:1:0:-:0;;" }),
      request([0], "a"),
    );
    expect(association).toBe("mismatch");
    expect(mappings[0]).toMatchObject({
      status: "association_mismatch",
      span: null,
      source: null,
    });
  });

  it("maps nothing from an empty source map", async () => {
    const { mappings, coverage } = await decode(
      output({ object: STOP, sourceMap: "" }),
      request([0]),
    );
    expect(mappings[0]?.status).toBe("beyond_map");
    expect(coverage).toMatchObject({ entries: 0, bytes_beyond_map: 1 });
  });
});

describe("source map entries", () => {
  const rows = async (sourceMap: string) =>
    (
      await decode(
        output({
          object: STOP.repeat(sourceMap.split(";").length),
          sourceMap,
        }),
        request(sourceMap.split(";").map((_, index) => index)),
      )
    ).mappings;

  it("inherits omitted fields and whole entries", async () => {
    expect(
      (await rows("5:7:0:-:0;;:2:::1;9::::;::-1:o")).map((row) => [
        row.span?.start,
        row.span?.length,
        row.jump,
        row.modifier_depth,
        row.status,
      ]),
    ).toEqual([
      [5, 7, "-", 0, "mapped"],
      [5, 7, "-", 0, "mapped"],
      [5, 2, "-", 1, "mapped"],
      [9, 2, "-", 1, "mapped"],
      [undefined, undefined, "o", 1, "compiler_internal"],
    ]);
  });

  it("keeps an absent modifier depth unknown", async () => {
    expect((await rows("0:1:0:i"))[0]).toMatchObject({
      status: "mapped",
      jump: "i",
      modifier_depth: null,
    });
  });

  it.each([
    ["missing first fields", ":1:0:-:0"],
    ["non-integer start", "1x:1:0:-:0"],
    ["unknown jump", "0:1:0:x:0"],
    ["negative depth", "0:1:0:-:-1"],
    ["source below -1", "0:1:-2:-:0"],
    ["extra field", "0:1:0:-:0:9"],
    ["unsafe integer", "99999999999999999999:1:0:-:0"],
  ])("rejects an entry with %s", async (_, sourceMap) => {
    expect((await rows(sourceMap))[0]).toMatchObject({
      status: "invalid_entry",
      span: null,
      source: null,
    });
  });

  it("inherits valid fields past an entry with an extra field", async () => {
    expect(
      (await rows("3:1:0:-:0:9;")).map(({ status, span }) => [
        status,
        span?.start,
      ]),
    ).toEqual([
      ["invalid_entry", undefined],
      ["mapped", 3],
    ]);
  });

  it("recovers after an invalid field is replaced", async () => {
    expect((await rows("x:1:0:-:0;;4")).map(({ status }) => status)).toEqual([
      "invalid_entry",
      "invalid_entry",
      "mapped",
    ]);
  });
});

describe("source identity and snippets", () => {
  it("resolves one generated id to the selected code kind's own text", async () => {
    const artifact = output(
      {
        object: STOP,
        sourceMap: "0:4:1:-:0",
        generatedSources: [yul(1, "runs")],
      },
      {
        object: STOP,
        sourceMap: "0:4:1:-:0",
        generatedSources: [yul(1, "init")],
      },
    );
    const text = async (code: "creation" | "deployed") =>
      (await decode(artifact, request([0], undefined, { code }))).mappings[0]
        ?.source;
    expect(await text("deployed")).toMatchObject({
      kind: "generated",
      language: "Yul",
      snippet: { text: "runs" },
    });
    expect(await text("creation")).toMatchObject({ snippet: { text: "init" } });
  });

  it.each([
    ["two originals", { [UNIT]: { id: 0 }, "Other.sol": { id: 0 } }, []],
    [
      "an original and a generated source",
      { [UNIT]: { id: 0 } },
      [yul(0, "a")],
    ],
    [
      "two generated sources",
      { [UNIT]: { id: 0 } },
      [yul(1, "a"), yul(1, "b")],
    ],
    ["a source with id -1", { [UNIT]: { id: -1 } }, []],
    ["a source without an id", { [UNIT]: {} }, []],
  ])("refuses %s it cannot identify", async (_, sources, generatedSources) => {
    const artifact = output({
      object: STOP,
      sourceMap: "0:1:0:-:0",
      generatedSources,
    });
    expect(await failure({ ...artifact, sources }, request([0], "a"))).toBe(
      "malformed_artifact",
    );
  });

  it("does not borrow a generated source from the other code kind", async () => {
    const decoded = await decode(
      output(
        { object: STOP, sourceMap: "0:4:1:-:0" },
        {
          object: STOP,
          sourceMap: "0:4:1:-:0",
          generatedSources: [yul(1, "init")],
        },
      ),
      request([0]),
    );
    expect(decoded.generated_sources).toBe("not_reported");
    expect(decoded.mappings[0]).toMatchObject({
      status: "unknown_source_id",
      span: { source_id: 1, start: 0, length: 4 },
      source: null,
    });
  });

  it("counts UTF-8 bytes for spans and lines", async () => {
    const source = "// Grüße 🚀\ncontract";
    const start = Buffer.byteLength("// Grüße 🚀\n");
    const { mappings } = await decode(
      output({ object: STOP, sourceMap: `${String(start)}:8:0:-:0` }),
      request([0], source),
    );
    expect(mappings[0]?.source).toMatchObject({
      span_status: "verified",
      line: 2,
      snippet: { text: "contract", truncated: false },
    });
  });

  it("numbers lines around newlines in any PC order", async () => {
    const { mappings } = await decode(
      output({ object: STOP.repeat(6), sourceMap: "5:1:0:-:0;1;2;3;4;0" }),
      request([0, 1, 2, 3, 4, 5, 0], "a\nb\n\nc"),
    );
    expect(mappings.map((row) => row.source?.line)).toEqual([
      4, 1, 2, 2, 3, 1, 4,
    ]);
  });

  it.each([
    ["start splits a character", "1:2", "not_char_boundary"],
    ["end splits a character", "0:1", "not_char_boundary"],
    ["end is past the source", "0:9", "out_of_range"],
    ["start is negative", "-1:1", "out_of_range"],
    ["length is negative", "2:-1", "out_of_range"],
  ])("gives no snippet when the %s", async (_, span, span_status) => {
    const { mappings } = await decode(
      output({ object: STOP, sourceMap: `${span}:0:-:0` }),
      request([0], "éab"),
    );
    expect(mappings[0]).toMatchObject({
      status: "mapped",
      source: { span_status, line: null, snippet: null },
    });
  });

  it("gives no snippet for a source that was not verified", async () => {
    const { mappings } = await decode(
      output({ object: STOP, sourceMap: "0:1:0:-:0" }),
      request([0]),
    );
    expect(mappings[0]).toMatchObject({
      span: { source_id: 0, start: 0, length: 1 },
      source: { span_status: "source_unverified", snippet: null },
    });
  });

  it.each([
    ["verified", null, metadataFor({ content: "ab" })],
    ["mismatch", null, metadataFor({ content: "ab\n" })],
    ["verified", null, metadataFor({ urls: ["bzz-raw://1", "dweb:/ipfs/x"] })],
    ["mismatch", null, metadataFor({ urls: ["dweb:/ipfs/y"] })],
    ["unverified", "no_recorded_content", metadataFor({ urls: ["bzzr://1"] })],
    ["unverified", "no_recorded_content", '{"sources":{}}'],
    ["unverified", "no_metadata", ""],
  ])(
    "binds a supplied source as %s (%s)",
    async (binding, reason, metadata) => {
      const { sources, mappings } = await decode(
        output({ object: STOP, sourceMap: "0:1:0:-:0" }, undefined, metadata),
        request([0], "ab", { ipfsCid: () => "x" }),
      );
      expect(sources).toEqual([{ name: UNIT, binding, reason }]);
      expect(mappings[0]?.source).toMatchObject(
        binding === "verified"
          ? { span_status: "verified", snippet: { text: "a" } }
          : { span_status: "source_unverified", snippet: null },
      );
    },
  );

  it("explains a source that cannot be compared", async () => {
    const artifact = output({ object: STOP, sourceMap: "0:1:0:-:0" });
    const reason = async (extra: Partial<SoliditySourceMapRequest>) =>
      (await decode(artifact, request([0], "a", extra))).sources[0]?.reason;
    expect(await reason({ ipfsCid: () => undefined })).toBe(
      "source_exceeds_hashable_size",
    );
    expect(
      await reason({
        suppliedSources: new Map([["Other.sol", Buffer.from("a")]]),
      }),
    ).toBe("unknown_source");
  });

  it("truncates a long snippet at a character boundary", async () => {
    const { mappings } = await decode(
      output({ object: STOP, sourceMap: "0:5:0:-:0" }),
      request([0], "aééé", { maxSnippetBytes: 4 }),
    );
    expect(mappings[0]?.source?.snippet).toEqual({
      text: "aé",
      truncated: true,
    });
  });
});

describe("artifact admission", () => {
  const mapped = { object: STOP, sourceMap: "0:1:0:-:0" };

  it.each([
    ["no_bytecode", { ...mapped, object: "" }],
    ["unlinked_bytecode", { ...mapped, object: `73__$${"a".repeat(34)}$__` }],
    ["eof_bytecode", { ...mapped, object: "ef0001" }],
    ["malformed_artifact", { ...mapped, object: "0" }],
    ["malformed_artifact", { ...mapped, object: "zz" }],
    ["source_map_not_requested", { object: STOP }],
  ])("reports %s", async (kind, node) => {
    expect(await failure(output(node))).toBe(kind);
  });

  it("requires the exact contract and code kind", async () => {
    const artifact = output(mapped);
    expect(
      await failure(artifact, request([0], undefined, { contract: "X" })),
    ).toBe("contract_not_found");
    expect(
      await failure(
        artifact,
        request([0], undefined, { contract: "toString" }),
      ),
    ).toBe("contract_not_found");
    expect(
      await failure(artifact, request([0], undefined, { code: "creation" })),
    ).toBe("code_not_requested");
    expect(await failure([])).toBe("malformed_artifact");
  });
});

describe("cooperative decoding", () => {
  const stopAfter = (allowed: number) => {
    let calls = 0;
    return async () => {
      calls += 1;
      if (calls > allowed) throw new Error("stopped");
    };
  };

  it.each([
    [
      "source map entries",
      output({
        object: STOP.repeat(140_000),
        sourceMap: `0:1:0:-:0${";".repeat(139_999)}`,
      }),
      request([0]),
    ],
    [
      "source lines",
      output({
        object: STOP,
        sourceMap: "3000000:1:1:-:0",
        generatedSources: [yul(1, "\n".repeat(3_000_001))],
      }),
      request([0]),
    ],
    [
      "requested PCs",
      output({ object: STOP, sourceMap: "0:1:0:-:0" }),
      request(Array.from({ length: 1000 }, () => 0)),
    ],
  ])("can stop part way through %s", async (_, artifact, input) => {
    await expect(
      decodeSoliditySourceMap(artifact, { ...input, checkpoint: stopAfter(2) }),
    ).rejects.toThrow("stopped");
  });
});
