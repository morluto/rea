import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_SWF_READER_LIMITS,
  type SwfReaderLimits,
} from "./artifactReaderLimits.js";
import {
  swfBinaryDataMetadataSchema,
  swfMetadataSchema,
} from "./formatMetadata/swfMetadata.js";
import { createSwfDecoder, type SwfMovie } from "./swfMovie.js";

// Fixtures follow the SWF File Format Specification (version 19) rather than
// this parser: an 8-byte header (signature, version, UI32 FileLength of the
// uncompressed movie), a RECT, a UI16 8.8 frame rate, a UI16 frame count, then
// RECORDHEADER-framed tags that end with End (code 0).

const END = 0;
const SHOW_FRAME = 1;
const FILE_ATTRIBUTES = 69;
const SYMBOL_CLASS = 76;
const DEFINE_BINARY_DATA = 87;

interface Stage {
  readonly bits: number;
  readonly x_min: number;
  readonly x_max: number;
  readonly y_min: number;
  readonly y_max: number;
}

const DEFAULT_STAGE: Stage = {
  bits: 15,
  x_min: 0,
  x_max: 11_000,
  y_min: -400,
  y_max: 8_000,
};

/** RECT: UB[5] Nbits, then Xmin, Xmax, Ymin, Ymax as SB[Nbits], MSB first. */
const rect = ({ bits, x_min, x_max, y_min, y_max }: Stage): Buffer => {
  const fields = [bits.toString(2).padStart(5, "0")];
  for (const value of [x_min, x_max, y_min, y_max]) {
    const encoded = value < 0 ? 2 ** bits + value : value;
    fields.push(bits === 0 ? "" : encoded.toString(2).padStart(bits, "0"));
  }
  const stream = fields.join("");
  const padded = stream.padEnd(Math.ceil(stream.length / 8) * 8, "0");
  return Buffer.from(
    Array.from({ length: padded.length / 8 }, (_, index) =>
      Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2),
    ),
  );
};

/** RECORDHEADER: short form below 63 bytes, otherwise 0x3f and an SI32. */
const tag = (code: number, payload: Buffer = Buffer.alloc(0)): Buffer => {
  const long = payload.length >= 0x3f;
  const header = Buffer.alloc(long ? 6 : 2);
  header.writeUInt16LE((code << 6) | (long ? 0x3f : payload.length));
  if (long) header.writeInt32LE(payload.length, 2);
  return Buffer.concat([header, payload]);
};

const longTag = (code: number, payload: Buffer): Buffer => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE((code << 6) | 0x3f);
  header.writeInt32LE(payload.length, 2);
  return Buffer.concat([header, payload]);
};

const fileAttributes = (flags: number): Buffer => {
  const payload = Buffer.alloc(4);
  payload.writeUInt32LE(flags);
  return tag(FILE_ATTRIBUTES, payload);
};

/** DefineBinaryData: UI16 character ID, UI32 reserved (0), then the data. */
const binaryData = (id: number, data: Buffer, reserved = 0): Buffer => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id);
  header.writeUInt32LE(reserved, 2);
  return tag(DEFINE_BINARY_DATA, Buffer.concat([header, data]));
};

/** SymbolClass: UI16 count, then UI16 character ID and a NUL-ended name. */
const symbolClassPayload = (
  symbols: readonly (readonly [number, string])[],
): Buffer => {
  const count = Buffer.alloc(2);
  count.writeUInt16LE(symbols.length);
  return Buffer.concat([
    count,
    ...symbols.map(([id, name]) => {
      const idBytes = Buffer.alloc(2);
      idBytes.writeUInt16LE(id);
      return Buffer.concat([idBytes, Buffer.from(name, "utf8"), Buffer.of(0)]);
    }),
  ]);
};

interface MovieOptions {
  readonly signature?: "FWS" | "CWS" | "ZWS";
  readonly version?: number;
  readonly stage?: Stage;
  /** 8.8 fixed point; 0x1880 is 24.5 frames per second. */
  readonly frameRate?: number;
  readonly frameCount?: number;
  /** Append an empty End tag. */
  readonly end?: boolean;
  /** Override the header's FileLength. */
  readonly declaredBytes?: number;
}

const movieBody = (tags: readonly Buffer[], options: MovieOptions): Buffer => {
  const frames = Buffer.alloc(4);
  frames.writeUInt16LE(options.frameRate ?? 0x1880);
  frames.writeUInt16LE(options.frameCount ?? 1, 2);
  return Buffer.concat([
    rect(options.stage ?? DEFAULT_STAGE),
    frames,
    ...tags,
    ...(options.end === false ? [] : [tag(END)]),
  ]);
};

const header = (
  signature: string,
  version: number,
  declaredBytes: number,
): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.write(signature, "latin1");
  bytes[3] = version;
  bytes.writeUInt32LE(declaredBytes, 4);
  return bytes;
};

const movie = (
  tags: readonly Buffer[] = [],
  options: MovieOptions = {},
): Buffer => {
  const signature = options.signature ?? "FWS";
  const body = movieBody(tags, options);
  return Buffer.concat([
    header(
      signature,
      options.version ?? 10,
      options.declaredBytes ?? 8 + body.length,
    ),
    signature === "FWS" ? body : deflateSync(body),
  ]);
};

const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const decode = (
  bytes: Uint8Array,
  limits: SwfReaderLimits = DEFAULT_SWF_READER_LIMITS,
  expandedBytes?: number,
) => {
  const decoder = createSwfDecoder(bytes.length, limits, expandedBytes);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  return decoder.value.finish();
};

const decoded = (
  bytes: Uint8Array,
  limits?: SwfReaderLimits,
  expandedBytes?: number,
): SwfMovie => {
  const result = decode(bytes, limits, expandedBytes);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

/** Compare bytes without deep equality, which walks every byte. */
const expectBytes = (actual: Uint8Array, expected: Uint8Array): void => {
  expect(actual.length).toBe(expected.length);
  expect(Buffer.compare(actual, expected)).toBe(0);
};

/** Expect two decoded movies to agree, comparing payload bytes directly. */
const expectSameMovie = (actual: SwfMovie, expected: SwfMovie): void => {
  expect(actual.metadata).toEqual(expected.metadata);
  expect(actual.binaryData.map(({ metadata }) => metadata)).toEqual(
    expected.binaryData.map(({ metadata }) => metadata),
  );
  actual.binaryData.forEach(({ bytes }, index) =>
    expectBytes(bytes, expected.binaryData[index]?.bytes ?? new Uint8Array()),
  );
};

const limits = (selected: Partial<SwfReaderLimits>): SwfReaderLimits => ({
  ...DEFAULT_SWF_READER_LIMITS,
  ...selected,
});

describe("SWF movie header", () => {
  it("reports the header, stage, frame fields and tag counts of an uncompressed movie", () => {
    const bytes = movie([tag(SHOW_FRAME), tag(SHOW_FRAME), fileAttributes(0)], {
      version: 32,
      frameRate: 0x1880,
      frameCount: 2,
    });
    const { metadata, binaryData: payloads } = decoded(bytes);

    expect(swfMetadataSchema.parse(metadata)).toEqual({
      kind: "swf",
      signature: "FWS",
      version: 32,
      normalized_bytes: bytes.length,
      normalized_sha256: sha256(bytes),
      stage_twips: { x_min: 0, x_max: 11_000, y_min: -400, y_max: 8_000 },
      frame_rate_raw: 0x1880,
      frame_rate: 24.5,
      frame_count: 2,
      action_script_3: false,
      // Counted per code and reported in code order, End included.
      top_level_tag_counts: [
        { code: END, count: 1 },
        { code: SHOW_FRAME, count: 2 },
        { code: FILE_ATTRIBUTES, count: 1 },
      ],
    });
    expect(payloads).toEqual([]);
  });

  it("reports the normalized uncompressed identity for a zlib-compressed movie", () => {
    const tags = [fileAttributes(0x08), tag(SHOW_FRAME)];
    const fws = movie(tags);
    const cws = movie(tags, { signature: "CWS" });
    expect(cws.length).not.toBe(fws.length);

    const plain = decoded(fws).metadata;
    const packed = decoded(cws).metadata;
    expect(packed.signature).toBe("CWS");
    expect(packed.action_script_3).toBe(true);
    // FileLength counts the uncompressed movie, so both copies share one
    // normalized size and hash: that of the FWS bytes.
    expect(packed.normalized_bytes).toBe(fws.length);
    expect(packed.normalized_sha256).toBe(sha256(fws));
    expect({ ...packed, signature: "FWS" }).toEqual(plain);
  });

  it("leaves action_script_3 unknown without a FileAttributes tag", () => {
    expect(decoded(movie()).metadata.action_script_3).toBeNull();
  });

  it.for([
    { name: "zero-width rectangle", bits: 0, twips: [0, 0, 0, 0] },
    // SB[1] holds only 0 and -1.
    { name: "one-bit coordinates", bits: 1, twips: [-1, 0, 0, -1] },
    {
      name: "16-bit coordinate extremes",
      bits: 16,
      twips: [-32_768, 32_767, -1, 1],
    },
    {
      name: "31-bit coordinate extremes",
      bits: 31,
      twips: [-(2 ** 30), 2 ** 30 - 1, -123_456_789, 987_654_321],
    },
  ] as const)(
    "decodes the signed stage rectangle with $name",
    ({ bits, twips }) => {
      const [x_min, x_max, y_min, y_max] = twips;
      const { metadata } = decoded(
        movie([], { stage: { bits, x_min, x_max, y_min, y_max } }),
      );
      expect(metadata.stage_twips).toEqual({ x_min, x_max, y_min, y_max });
      // The frame fields follow the RECT's whole bytes, whatever its width.
      expect(metadata.frame_rate_raw).toBe(0x1880);
      expect(metadata.frame_count).toBe(1);
    },
  );

  it("reads 8.8 fixed-point frame rates", () => {
    expect(decoded(movie([], { frameRate: 0x0c00 })).metadata.frame_rate).toBe(
      12,
    );
    expect(
      decoded(movie([], { frameRate: 0x0001 })).metadata.frame_rate,
    ).toBeCloseTo(1 / 256);
  });
});

describe("SWF embedded binary data", () => {
  it("serves DefineBinaryData payloads with their symbols and normalized offsets", () => {
    const child = movie([tag(SHOW_FRAME)]);
    const large = Buffer.alloc(200, 0x5a);
    const bytes = movie([
      binaryData(5, Buffer.from("opaque")),
      tag(SHOW_FRAME),
      binaryData(9, child),
      binaryData(12, large),
      tag(
        SYMBOL_CLASS,
        symbolClassPayload([
          [9, "Example.Child"],
          [5, "Example.Opaque"],
          // A symbol for a character that is not binary data is kept apart.
          [40, "Example.Sprite"],
        ]),
      ),
      // A later SymbolClass adds names to the same character.
      tag(SYMBOL_CLASS, symbolClassPayload([[9, "Example.Alias"]])),
    ]);

    const payloads = decoded(bytes).binaryData;
    expect(payloads.map(({ metadata }) => metadata)).toEqual([
      {
        kind: "swf-binary-data",
        character_id: 5,
        symbol_names: ["Example.Opaque"],
        normalized_tag_offset: bytes.indexOf(
          binaryData(5, Buffer.from("opaque")),
        ),
        normalized_payload_offset: bytes.indexOf("opaque"),
        nested_swf_signature: null,
      },
      expect.objectContaining({
        character_id: 9,
        symbol_names: ["Example.Child", "Example.Alias"],
        nested_swf_signature: "FWS",
      }),
      expect.objectContaining({
        character_id: 12,
        symbol_names: [],
        nested_swf_signature: null,
      }),
    ]);
    for (const { metadata, bytes: data } of payloads) {
      swfBinaryDataMetadataSchema.parse(metadata);
      // For an uncompressed movie, normalized offsets are file offsets.
      const offset = metadata.normalized_payload_offset;
      expectBytes(bytes.subarray(offset, offset + data.length), data);
      // A long RECORDHEADER moves the payload six bytes past its tag, a short
      // one two, and DefineBinaryData's own header adds six more.
      expect(offset - metadata.normalized_tag_offset).toBe(
        (data.length + 6 >= 0x3f ? 6 : 2) + 6,
      );
    }
    expectBytes(payloads[1]?.bytes ?? new Uint8Array(), child);
    expectBytes(payloads[2]?.bytes ?? new Uint8Array(), large);
  });

  it("reports the same offsets for a compressed copy, relative to the normalized movie", () => {
    const tags = [tag(SHOW_FRAME), binaryData(3, Buffer.from("payload"))];
    const plain = decoded(movie(tags));
    const packed = decoded(movie(tags, { signature: "CWS" }));
    expect(packed.binaryData).toHaveLength(1);
    expectSameMovie(
      { ...packed, metadata: { ...packed.metadata, signature: "FWS" } },
      plain,
    );
  });

  it("accepts a long RECORDHEADER for a short payload", () => {
    const payload = Buffer.concat([
      Buffer.of(7, 0, 0, 0, 0, 0),
      Buffer.from("x"),
    ]);
    const bytes = movie([longTag(DEFINE_BINARY_DATA, payload)]);
    const [entry] = decoded(bytes).binaryData;
    expect(entry?.metadata.character_id).toBe(7);
    if (entry === undefined) throw new Error("missing binary data");
    expectBytes(entry.bytes, Buffer.from("x"));
    expect(
      entry.metadata.normalized_payload_offset -
        entry.metadata.normalized_tag_offset,
    ).toBe(6 + 6);
  });

  it("recognizes nested compressed movies by signature only", () => {
    const nested = [
      movie([], { signature: "CWS" }),
      Buffer.from("ZWS\x0d not validated"),
      Buffer.from("FW"),
    ];
    const payloads = decoded(
      movie(nested.map((data, index) => binaryData(index + 1, data))),
    ).binaryData;
    expect(
      payloads.map(({ metadata }) => metadata.nested_swf_signature),
    ).toEqual(["CWS", "ZWS", null]);
  });
});

type Expected =
  | { readonly kind: "malformed" | "unsupported"; readonly message: string }
  | {
      readonly kind: "truncated";
      readonly message: string;
      readonly extent: { availableBytes: number; requiredBytes: number };
    };

const refusal = (expected: Expected) => ({ ok: false, error: expected });

interface RefusalCase {
  readonly name: string;
  readonly bytes: Buffer;
  readonly expected: Expected;
}

const VALID_FWS = movie();
const VALID_CWS = movie([], { signature: "CWS" });

const FRAMING_REFUSALS: readonly RefusalCase[] = [
  {
    name: "an unknown signature",
    bytes: Buffer.concat([Buffer.from("GWS"), VALID_FWS.subarray(3)]),
    expected: { kind: "malformed", message: "SWF signature is missing." },
  },
  {
    name: "a header shorter than eight bytes",
    bytes: VALID_FWS.subarray(0, 5),
    expected: {
      kind: "truncated",
      message: "SWF file header ends early.",
      extent: { availableBytes: 5, requiredBytes: 8 },
    },
  },
  {
    name: "an LZMA-compressed movie",
    bytes: movie([], { signature: "ZWS" }),
    expected: {
      kind: "unsupported",
      message: "ZWS uses LZMA. Supply an FWS or CWS copy for inventory.",
    },
  },
  {
    name: "version zero",
    bytes: movie([], { version: 0 }),
    expected: {
      kind: "malformed",
      message: "SWF version or declared file length is invalid.",
    },
  },
  {
    // Compressed movies first appeared in SWF 6.
    name: "a compressed movie below version 6",
    bytes: movie([], { signature: "CWS", version: 5 }),
    expected: {
      kind: "malformed",
      message: "SWF version or declared file length is invalid.",
    },
  },
  {
    name: "a declared length too small for the movie header",
    bytes: movie([], { declaredBytes: 14 }),
    expected: {
      kind: "malformed",
      message: "SWF version or declared file length is invalid.",
    },
  },
  {
    name: "an uncompressed body shorter than its declared length",
    bytes: movie([], { declaredBytes: VALID_FWS.length + 3 }),
    expected: {
      kind: "truncated",
      message: "FWS body ends before the declared file length.",
      extent: {
        availableBytes: VALID_FWS.length,
        requiredBytes: VALID_FWS.length + 3,
      },
    },
  },
  {
    name: "bytes after an uncompressed movie",
    bytes: Buffer.concat([VALID_FWS, Buffer.of(0)]),
    expected: {
      kind: "malformed",
      message: "FWS has bytes after its declared file length.",
    },
  },
  {
    name: "bytes after the zlib stream",
    bytes: Buffer.concat([VALID_CWS, Buffer.of(0)]),
    expected: {
      kind: "malformed",
      message: "CWS has bytes after its zlib stream.",
    },
  },
  {
    name: "a zlib stream shorter than the declared length",
    bytes: movie([], {
      signature: "CWS",
      declaredBytes: 8 + movieBody([], {}).length + 1,
    }),
    expected: {
      kind: "malformed",
      message: "CWS decoded body does not match the declared file length.",
    },
  },
  {
    name: "a zlib stream longer than the declared length",
    bytes: movie([], {
      signature: "CWS",
      declaredBytes: 8 + movieBody([], {}).length - 1,
    }),
    expected: {
      kind: "malformed",
      message:
        "CWS zlib stream is invalid or expands past the declared file length.",
    },
  },
  {
    name: "a corrupt zlib stream",
    bytes: Buffer.concat([VALID_CWS.subarray(0, 8), Buffer.from("not zlib")]),
    expected: {
      kind: "malformed",
      message:
        "CWS zlib stream is invalid or expands past the declared file length.",
    },
  },
  {
    name: "a stage rectangle that runs past the body",
    // Thirty-one-bit coordinates need 17 RECT bytes; the body has 7.
    bytes: Buffer.concat([
      header("FWS", 10, 15),
      Buffer.of(0xf8, 0, 0, 0, 0, 0, 0),
    ]),
    expected: {
      kind: "truncated",
      message: "SWF stage or frame header ends early.",
      extent: { availableBytes: 15, requiredBytes: 8 + 17 + 4 },
    },
  },
];

it.for(FRAMING_REFUSALS)("refuses $name", ({ bytes, expected }) => {
  expect(decode(bytes)).toEqual(refusal(expected));
});

// A zero-width stage leaves a five-byte prefix, so offsets are easy to state.
const ZERO_STAGE = { bits: 0, x_min: 0, x_max: 0, y_min: 0, y_max: 0 };
const ZERO_STAGE_PREFIX = 8 + 1 + 4;
const raw = (body: Buffer, end = false): Buffer =>
  movie([body], { stage: ZERO_STAGE, end });

const TAG_STREAM_REFUSALS: readonly RefusalCase[] = [
  {
    name: "a stream without an End tag",
    bytes: raw(tag(SHOW_FRAME)),
    expected: { kind: "malformed", message: "SWF has no top-level End tag." },
  },
  {
    name: "an End tag with a payload",
    bytes: movie([tag(END, Buffer.of(0))], { stage: ZERO_STAGE, end: false }),
    expected: {
      kind: "malformed",
      message: "SWF End must be empty and finish the top-level tag stream.",
    },
  },
  {
    name: "tags after End",
    bytes: movie([tag(END), tag(SHOW_FRAME)], {
      stage: ZERO_STAGE,
      end: false,
    }),
    expected: {
      kind: "malformed",
      message: "SWF End must be empty and finish the top-level tag stream.",
    },
  },
  {
    name: "a lone byte where a tag header belongs",
    bytes: raw(Buffer.concat([tag(SHOW_FRAME), Buffer.of(0)])),
    expected: {
      kind: "truncated",
      message: "SWF tag header ends early.",
      extent: {
        availableBytes: ZERO_STAGE_PREFIX + 3,
        requiredBytes: ZERO_STAGE_PREFIX + 4,
      },
    },
  },
  {
    name: "a long tag header without its length",
    bytes: raw(Buffer.of(0x3f, 0x00, 0x01, 0x00)),
    expected: {
      kind: "truncated",
      message: "SWF long tag header ends early.",
      extent: {
        availableBytes: ZERO_STAGE_PREFIX + 4,
        requiredBytes: ZERO_STAGE_PREFIX + 6,
      },
    },
  },
  {
    name: "a negative long tag length",
    bytes: raw(Buffer.of(0x3f, 0x00, 0xff, 0xff, 0xff, 0xff)),
    expected: {
      kind: "malformed",
      message: "SWF long tag has a negative payload length.",
    },
  },
  {
    name: "a tag payload that runs past the movie",
    // A short ShowFrame-coded header that declares five payload bytes.
    bytes: raw(Buffer.of((SHOW_FRAME << 6) | 5, 0, 1, 2)),
    expected: {
      kind: "truncated",
      message: "SWF tag payload ends early.",
      extent: {
        availableBytes: ZERO_STAGE_PREFIX + 4,
        requiredBytes: ZERO_STAGE_PREFIX + 7,
      },
    },
  },
  {
    name: "a FileAttributes tag of the wrong size",
    bytes: movie([tag(FILE_ATTRIBUTES, Buffer.of(8, 0, 0))]),
    expected: {
      kind: "malformed",
      message: "SWF has an invalid or repeated FileAttributes tag.",
    },
  },
  {
    name: "a repeated FileAttributes tag",
    bytes: movie([fileAttributes(0x08), fileAttributes(0x08)]),
    expected: {
      kind: "malformed",
      message: "SWF has an invalid or repeated FileAttributes tag.",
    },
  },
  {
    name: "a DefineBinaryData header shorter than six bytes",
    bytes: movie([tag(DEFINE_BINARY_DATA, Buffer.of(1, 0, 0, 0, 0))]),
    expected: {
      kind: "malformed",
      message: "SWF DefineBinaryData has an incomplete header.",
    },
  },
  ...(
    [
      ["character ID 0", [binaryData(0, Buffer.from("a"))]],
      [
        "a repeated character ID",
        [binaryData(2, Buffer.from("a")), binaryData(2, Buffer.from("b"))],
      ],
      ["a nonzero reserved field", [binaryData(2, Buffer.from("a"), 1)]],
    ] as const
  ).map(([name, tags]) => ({
    name: `DefineBinaryData with ${name}`,
    bytes: movie(tags),
    expected: {
      kind: "malformed",
      message:
        "SWF DefineBinaryData has a reserved or repeated character ID or a nonzero reserved field.",
    } as const,
  })),
  {
    name: "a SymbolClass without a count",
    bytes: movie([tag(SYMBOL_CLASS, Buffer.of(1))]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass has no symbol count.",
    },
  },
  {
    name: "a SymbolClass with fewer symbols than its count",
    bytes: movie([
      tag(
        SYMBOL_CLASS,
        Buffer.concat([
          Buffer.of(2, 0),
          symbolClassPayload([[1, "A"]]).subarray(2),
        ]),
      ),
    ]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass ends before its declared symbols.",
    },
  },
  {
    // Two bytes hold a character ID but not even an empty name.
    name: "a SymbolClass symbol with an ID and no name",
    bytes: movie([tag(SYMBOL_CLASS, Buffer.of(1, 0, 1, 0))]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass ends before its declared symbols.",
    },
  },
  {
    name: "a SymbolClass name without a terminator",
    bytes: movie([tag(SYMBOL_CLASS, Buffer.of(1, 0, 1, 0, 0x41, 0x42))]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass name has no terminator.",
    },
  },
  {
    name: "a SymbolClass name that is not UTF-8",
    bytes: movie([tag(SYMBOL_CLASS, Buffer.of(1, 0, 1, 0, 0xc3, 0x28, 0))]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass name is not UTF-8.",
    },
  },
  {
    name: "bytes after the declared SymbolClass symbols",
    bytes: movie([
      tag(
        SYMBOL_CLASS,
        Buffer.concat([symbolClassPayload([[1, "A"]]), Buffer.of(0)]),
      ),
    ]),
    expected: {
      kind: "malformed",
      message: "SWF SymbolClass has bytes after its declared symbols.",
    },
  },
];

it.for(TAG_STREAM_REFUSALS)("refuses $name", ({ bytes, expected }) => {
  expect(decode(bytes)).toEqual(refusal(expected));
});

describe("SWF tag stream", () => {
  it("decodes SymbolClass names as UTF-8 and accepts an empty symbol table", () => {
    const bytes = movie([
      binaryData(1, Buffer.from("a")),
      tag(SYMBOL_CLASS, symbolClassPayload([])),
      tag(SYMBOL_CLASS, symbolClassPayload([[1, "ムービー.Ω"]])),
    ]);
    expect(decoded(bytes).binaryData[0]?.metadata.symbol_names).toEqual([
      "ムービー.Ω",
    ]);
  });
});

describe("SWF admission limits", () => {
  it("refuses a file above movie_bytes before buffering it", () => {
    expect(createSwfDecoder(101, limits({ movie_bytes: 100 }))).toEqual({
      ok: false,
      error: {
        kind: "limit",
        message: "SWF reached its artifact admission.",
        readerLimit: {
          parameter: "artifact_limits.swf.movie_bytes",
          effective: 100,
          required: 101,
          unit: "bytes",
        },
        boundary: "file-size",
      },
    });
  });

  it("refuses a compressed movie whose declared length exceeds movie_bytes", () => {
    const bytes = movie([], { signature: "CWS", declaredBytes: 4096 });
    expect(bytes.length).toBeLessThan(1024);
    expect(decode(bytes, limits({ movie_bytes: 1024 }))).toMatchObject({
      ok: false,
      error: {
        kind: "limit",
        boundary: "memory",
        readerLimit: {
          parameter: "artifact_limits.swf.movie_bytes",
          effective: 1024,
          required: 4096,
        },
      },
    });
  });

  it("refuses a compressed body larger than the call's expansion budget", () => {
    const bytes = movie([tag(SHOW_FRAME)], { signature: "CWS" });
    const body = movieBody([tag(SHOW_FRAME)], {}).length;
    expect(decode(bytes, DEFAULT_SWF_READER_LIMITS, body - 1)).toMatchObject({
      ok: false,
      error: {
        kind: "limit",
        boundary: "memory",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective: body - 1,
          required: body,
        },
      },
    });
    expect(decode(bytes, DEFAULT_SWF_READER_LIMITS, body).ok).toBe(true);
  });

  it.for([
    {
      field: "tag_count",
      // Two ShowFrame tags and End.
      tags: [tag(SHOW_FRAME), tag(SHOW_FRAME)],
      exact: 3,
      boundary: "capacity",
      unit: "count",
    },
    {
      field: "binary_data_count",
      tags: [binaryData(1, Buffer.of(1)), binaryData(2, Buffer.of(2))],
      exact: 2,
      boundary: "capacity",
      unit: "count",
    },
    {
      field: "symbol_bytes",
      // Two SymbolClass payloads of six bytes charge one aggregate budget.
      tags: [
        tag(SYMBOL_CLASS, symbolClassPayload([[1, "A"]])),
        tag(SYMBOL_CLASS, symbolClassPayload([[2, "B"]])),
      ],
      exact: 12,
      boundary: "memory",
      unit: "bytes",
    },
  ] as const)(
    "admits the exact $field and refuses one less",
    ({ field, tags, exact, boundary, unit }) => {
      const bytes = movie(tags);
      expect(decode(bytes, limits({ [field]: exact })).ok).toBe(true);
      const refused = decode(bytes, limits({ [field]: exact - 1 }));
      expect(refused).toEqual({
        ok: false,
        error: {
          kind: "limit",
          message: "SWF reached its artifact admission.",
          // Counts are found while walking, so no requirement is stated.
          readerLimit: {
            parameter: `artifact_limits.swf.${field}`,
            effective: exact - 1,
            unit,
          },
          boundary,
        },
      });
    },
  );
});

describe("SWF streaming decoder", () => {
  it("decodes a movie written in chunks like one written whole", () => {
    const bytes = movie([binaryData(1, Buffer.from("chunked"))], {
      signature: "CWS",
    });
    const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
    if (!decoder.ok) throw new Error(decoder.error.message);
    for (let offset = 0; offset < bytes.length; offset += 3)
      expect(decoder.value.write(bytes.subarray(offset, offset + 3)).ok).toBe(
        true,
      );
    const chunked = decoder.value.finish();
    if (!chunked.ok) throw new Error(chunked.error.message);
    expectSameMovie(chunked.value, decoded(bytes));
  });

  it("refuses bytes beyond the admitted file size", () => {
    const bytes = movie();
    const decoder = createSwfDecoder(
      bytes.length - 1,
      DEFAULT_SWF_READER_LIMITS,
    );
    if (!decoder.ok) throw new Error(decoder.error.message);
    expect(decoder.value.write(bytes)).toMatchObject({
      ok: false,
      error: { kind: "limit", boundary: "file-size" },
    });
  });
});
