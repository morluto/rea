import { describe, expect, it, vi } from "vitest";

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
  pcs,
  ipfsCid: () => "recorded",
  suppliedSources: new Map(
    source === undefined ? [] : [[UNIT, Buffer.from(source)]],
  ),
  maxSnippetBytes: 240,
  ...extra,
});
const decode = (artifact: unknown, input: SoliditySourceMapRequest) => {
  const result = decodeSoliditySourceMap(artifact, input);
  if (!result.ok) throw new Error(result.error.kind);
  return soliditySourceMapDecodingSchema.parse(result.value);
};
const failure = (artifact: unknown, input = request([0])) => {
  const result = decodeSoliditySourceMap(artifact, input);
  return result.ok ? "decoded" : result.error.kind;
};

describe("instruction and entry association", () => {
  it("joins entries to byte PCs across PUSH immediates", () => {
    const { association, mappings } = decode(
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

  it("names the containing instruction for a PC inside PUSH data", () => {
    const { mappings } = decode(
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

  it("reports data after the map without decoding it as a truncated PUSH", () => {
    const { mappings, coverage } = decode(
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
      truncated_push: false,
    });
  });

  it("flags a mapped PUSH that runs past the object", () => {
    const { mappings, coverage } = decode(
      output({ object: "61ff", sourceMap: "0:1:0:-:0" }),
      request([0]),
    );
    expect(mappings[0]?.instruction).toMatchObject({ end_pc: 2 });
    expect(coverage).toMatchObject({
      truncated_push: true,
      bytes_beyond_map: 0,
    });
  });

  it("withholds every span when entries outnumber instructions", () => {
    const { association, mappings } = decode(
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

  it("maps nothing from an empty source map", () => {
    const { mappings, coverage } = decode(
      output({ object: STOP, sourceMap: "" }),
      request([0]),
    );
    expect(mappings[0]?.status).toBe("beyond_map");
    expect(coverage).toMatchObject({ entries: 0, bytes_beyond_map: 1 });
  });
});

describe("source map entries", () => {
  const rows = (sourceMap: string) =>
    decode(
      output({
        object: STOP.repeat(sourceMap.split(";").length),
        sourceMap,
      }),
      request(sourceMap.split(";").map((_, index) => index)),
    ).mappings;

  it("inherits omitted fields and whole entries", () => {
    expect(
      rows("5:7:0:-:0;;:2:::1;9::::;::-1:o").map((row) => [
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

  it("keeps an absent modifier depth unknown", () => {
    expect(rows("0:1:0:i")[0]).toMatchObject({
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
  ])("rejects an entry with %s", (_, sourceMap) => {
    expect(rows(sourceMap)[0]).toMatchObject({
      status: "invalid_entry",
      span: null,
      source: null,
    });
  });

  it("inherits valid fields past an entry with an extra field", () => {
    expect(
      rows("3:1:0:-:0:9;").map(({ status, span }) => [status, span?.start]),
    ).toEqual([
      ["invalid_entry", undefined],
      ["mapped", 3],
    ]);
  });

  it("recovers after an invalid field is replaced", () => {
    expect(rows("x:1:0:-:0;;4").map(({ status }) => status)).toEqual([
      "invalid_entry",
      "invalid_entry",
      "mapped",
    ]);
  });
});

describe("source identity and snippets", () => {
  it("resolves one generated id to the selected code kind's own text", () => {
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
    const text = (code: "creation" | "deployed") =>
      decode(artifact, request([0], undefined, { code })).mappings[0]?.source;
    expect(text("deployed")).toMatchObject({
      kind: "generated",
      language: "Yul",
      snippet: { text: "runs" },
    });
    expect(text("creation")).toMatchObject({ snippet: { text: "init" } });
  });

  it("does not borrow a generated source from the other code kind", () => {
    const decoded = decode(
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
    expect(decoded.generated_sources).toBe("not_requested");
    expect(decoded.mappings[0]).toMatchObject({
      status: "unknown_source_id",
      span: { source_id: 1, start: 0, length: 4 },
      source: null,
    });
  });

  it("counts UTF-8 bytes for spans and lines", () => {
    const source = "// Grüße 🚀\ncontract";
    const start = Buffer.byteLength("// Grüße 🚀\n");
    const { mappings } = decode(
      output({ object: STOP, sourceMap: `${String(start)}:8:0:-:0` }),
      request([0], source),
    );
    expect(mappings[0]?.source).toMatchObject({
      span_status: "verified",
      line: 2,
      snippet: { text: "contract", truncated: false },
    });
  });

  it("numbers lines around a newline and scans each source once", () => {
    const source = Buffer.from("a\nb\n\nc");
    const search = vi.spyOn(source, "indexOf");
    const { mappings } = decode(
      output({ object: STOP.repeat(6), sourceMap: "0:1:0:-:0;1;2;3;4;5" }),
      request([0, 1, 2, 3, 4, 5, 5, 5], undefined, {
        suppliedSources: new Map([[UNIT, source]]),
      }),
    );
    expect(mappings.map((row) => row.source?.line)).toEqual([
      1, 1, 2, 2, 3, 4, 4, 4,
    ]);
    expect(search).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["start splits a character", "1:2", "not_char_boundary"],
    ["end splits a character", "0:1", "not_char_boundary"],
    ["end is past the source", "0:9", "out_of_range"],
    ["start is negative", "-1:1", "out_of_range"],
    ["length is negative", "2:-1", "out_of_range"],
  ])("gives no snippet when the %s", (_, span, span_status) => {
    const { mappings } = decode(
      output({ object: STOP, sourceMap: `${span}:0:-:0` }),
      request([0], "éab"),
    );
    expect(mappings[0]).toMatchObject({
      status: "mapped",
      source: { span_status, line: null, snippet: null },
    });
  });

  it("gives no snippet for a source that was not verified", () => {
    const { mappings } = decode(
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
  ])("binds a supplied source as %s (%s)", (binding, reason, metadata) => {
    const { sources, mappings } = decode(
      output({ object: STOP, sourceMap: "0:1:0:-:0" }, undefined, metadata),
      request([0], "ab", { ipfsCid: () => "x" }),
    );
    expect(sources).toEqual([{ name: UNIT, binding, reason }]);
    expect(mappings[0]?.source).toMatchObject(
      binding === "verified"
        ? { span_status: "verified", snippet: { text: "a" } }
        : { span_status: "source_unverified", snippet: null },
    );
  });

  it("explains a source that cannot be compared", () => {
    const artifact = output({ object: STOP, sourceMap: "0:1:0:-:0" });
    const reason = (extra: Partial<SoliditySourceMapRequest>) =>
      decode(artifact, request([0], "a", extra)).sources[0]?.reason;
    expect(reason({ ipfsCid: () => undefined })).toBe(
      "source_exceeds_hashable_size",
    );
    expect(
      reason({ suppliedSources: new Map([["Other.sol", Buffer.from("a")]]) }),
    ).toBe("unknown_source");
  });

  it("truncates a long snippet at a character boundary", () => {
    const { mappings } = decode(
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
  ])("reports %s", (kind, node) => {
    expect(failure(output(node))).toBe(kind);
  });

  it("requires the exact contract and code kind", () => {
    const artifact = output(mapped);
    expect(failure(artifact, request([0], undefined, { contract: "X" }))).toBe(
      "contract_not_found",
    );
    expect(
      failure(artifact, request([0], undefined, { contract: "toString" })),
    ).toBe("contract_not_found");
    expect(
      failure(artifact, request([0], undefined, { code: "creation" })),
    ).toBe("code_not_requested");
    expect(failure([])).toBe("malformed_artifact");
  });
});
