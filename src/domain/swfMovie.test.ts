import { describe, expect, it } from "vitest";
import { deflateSync, inflateSync } from "node:zlib";
import { createPngChunkReader, readPngHeaderDimensions } from "./pngHeader.js";
import {
  embeddedImages,
  splitJpeg,
  splitImagePayload,
} from "../../tests/fixtures/swfImage.js";
import {
  swfShape,
  gradientShape,
  lastStyleShape,
  layeredShape,
  morphGradient,
  morphShape,
} from "../../tests/fixtures/swfShape.js";

import {
  traceAbc,
  swfBinaryData,
  swfMovie,
  swfTag,
} from "../../tests/fixtures/swfMovie.js";
import {
  DEFAULT_SWF_READER_LIMITS,
  type SwfReaderLimits,
} from "./artifactReaderLimits.js";
import type { RegionDecodeFailure } from "./firmware/regionDecoder.js";
import type { Result } from "./result.js";
import { formatMetadataDeclaration } from "./artifactFormatMetadata.js";
import { BinaryReader } from "./binaryContainer.js";
import { createSwfDecoder } from "./swfMovie.js";

const END = 0;
const SHOW_FRAME = 1;
const FILE_ATTRIBUTES = 69;
const SYMBOL_CLASS = 76;
const DEFINE_BINARY_DATA = 87;

const FWS = swfMovie([]);
const CWS = swfMovie([], "CWS");
const TAGS_OFFSET = 8 + 4 + 2 + 2;

const decode = (
  bytes: Uint8Array,
  fileBytes = bytes.length,
  expandedBytes?: number,
  limits: SwfReaderLimits = DEFAULT_SWF_READER_LIMITS,
) => {
  const decoder = createSwfDecoder(fileBytes, limits, expandedBytes);
  if (!decoder.ok) return decoder;
  const written = decoder.value.write(bytes);
  if (!written.ok) return written;
  const result = decoder.value.finish();
  if (!result.ok) return result;
  if ("lzma" in result.value) throw new Error("Expected FWS or CWS");
  return { ok: true, value: result.value } as const;
};

const outcome = <T>(result: Result<T, RegionDecodeFailure>) => {
  if (result.ok) return { ok: true };
  const { message, ...facts } = result.error;
  expect(message).not.toBe("");
  return { ok: false, error: facts };
};

const patched = (bytes: Buffer, edit: (copy: Buffer) => void): Buffer => {
  const copy = Buffer.from(bytes);
  edit(copy);
  return copy;
};

const declaring = (bytes: Buffer, declaredBytes: number): Buffer =>
  patched(bytes, (copy) => copy.writeUInt32LE(declaredBytes, 4));

const unterminated = (tags: readonly Buffer[]): Buffer => {
  const bytes = swfMovie(tags).subarray(0, -2);
  return declaring(bytes, bytes.length);
};

const rect = (bits: number, twips: readonly number[]): Buffer => {
  const stream = [
    bits.toString(2).padStart(5, "0"),
    ...twips.map((value) =>
      bits === 0
        ? ""
        : (value < 0 ? 2 ** bits + value : value)
            .toString(2)
            .padStart(bits, "0"),
    ),
  ].join("");
  const padded = stream.padEnd(Math.ceil(stream.length / 8) * 8, "0");
  return Buffer.from(
    Array.from({ length: padded.length / 8 }, (_, index) =>
      Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2),
    ),
  );
};

const withStage = (bits: number, twips: readonly number[]): Buffer => {
  const bytes = Buffer.concat([
    FWS.subarray(0, 8),
    rect(bits, twips),
    FWS.subarray(12),
  ]);
  return declaring(bytes, bytes.length);
};

const malformed = { kind: "malformed" } as const;
const truncated = (availableBytes: number, requiredBytes: number) =>
  ({ kind: "truncated", extent: { availableBytes, requiredBytes } }) as const;

interface RefusalCase {
  readonly name: string;
  readonly bytes: Buffer;
  readonly expected:
    | typeof malformed
    | ReturnType<typeof truncated>
    | { readonly kind: "truncated" };
}

const FRAMING_REFUSALS: readonly RefusalCase[] = [
  {
    name: "an unknown signature",
    bytes: patched(FWS, (copy) => copy.write("GWS")),
    expected: malformed,
  },
  {
    name: "version zero",
    bytes: patched(FWS, (copy) => (copy[3] = 0)),
    expected: malformed,
  },
  {
    name: "a compressed movie below version 6",
    bytes: patched(CWS, (copy) => (copy[3] = 5)),
    expected: malformed,
  },
  {
    name: "a declared length too small for the movie header",
    bytes: Buffer.concat([declaring(FWS.subarray(0, 8), 14), Buffer.alloc(6)]),
    expected: malformed,
  },
  {
    name: "an uncompressed body shorter than its declared length",
    bytes: declaring(FWS, FWS.length + 3),
    expected: truncated(FWS.length, FWS.length + 3),
  },
  {
    name: "an End tag past the declared length",
    bytes: declaring(FWS, FWS.length - 2),
    expected: malformed,
  },
  {
    name: "a tag past the declared length of a longer file",
    bytes: declaring(
      swfMovie([swfTag(SHOW_FRAME, Buffer.of(7, 0))]),
      FWS.length + 1,
    ),
    expected: malformed,
  },
  {
    name: "a zlib stream shorter than the declared length",
    bytes: declaring(CWS, FWS.length + 1),
    expected: malformed,
  },
  {
    name: "a compressed body cut before the zlib stream ends",
    bytes: CWS.subarray(0, -1),
    expected: { kind: "truncated" } as const,
  },
  {
    name: "a zlib stream longer than the declared length",
    bytes: declaring(CWS, FWS.length - 1),
    expected: malformed,
  },
  {
    name: "a corrupt zlib stream",
    bytes: Buffer.concat([CWS.subarray(0, 8), Buffer.from("not zlib")]),
    expected: malformed,
  },
  {
    name: "a stage rectangle that runs past the body",
    bytes: Buffer.concat([
      declaring(FWS.subarray(0, 8), 15),
      Buffer.of(0xf8, 0, 0, 0, 0, 0, 0),
    ]),
    expected: truncated(15, 8 + 17 + 4),
  },
];

it.each([
  [Buffer.of(42, 0, 0x7f, 1, 0, 0, 0), "uses reserved sound format 7"],
  [Buffer.of(42, 0, 0x30), "has an incomplete header"],
  [Buffer.of(0, 0, 0x30, 1, 0, 0, 0), "uses reserved character ID 0"],
  [Buffer.of(42, 0, 0x23, 1, 0, 0, 0, 0), "has an incomplete MP3 seek offset"],
  [
    Buffer.of(42, 0, 0x23, 1, 0, 0, 0, 0, 0, 0xff, 0xfb),
    "cannot select the 5.5 kHz rate for MP3",
  ],
] as const)(
  "reports the reason an event sound was rejected (%#)",
  (payload, reason) => {
    expect(decode(swfMovie([swfTag(14, payload)]))).toEqual({
      ok: false,
      error: { kind: "malformed", message: `SWF DefineSound ${reason}.` },
    });
  },
);

it("preserves a defined event sound without a converter and rejects a repeated ID", () => {
  const tag = swfTag(14, Buffer.of(42, 0, 0xbf, 1, 0, 0, 0, 0xab));
  const result = decode(swfMovie([tag]));
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.sounds[0]?.bytes).toEqual(Buffer.of(0xab));
  expect(decode(swfMovie([tag, tag]))).toEqual({
    ok: false,
    error: {
      kind: "malformed",
      message: "SWF DefineSound repeats a character ID.",
    },
  });
});

const mp3StreamHead = swfTag(18, Buffer.of(0x0e, 0x2f, 0x80, 4, 0xfe, 0xff));
const streamBlock = swfTag(19, Buffer.of(0x40, 2, 3, 0, 0xff, 0xfb));
const spriteStream = (...tags: Buffer[]) =>
  swfTag(39, Buffer.concat([Buffer.of(11, 0, 2, 0), ...tags, swfTag(END)]));

it("keeps the parent stream across sprite definitions and starts a new stream at the next header", () => {
  const result = decode(
    swfMovie([
      mp3StreamHead,
      streamBlock,
      swfTag(SHOW_FRAME),
      spriteStream(
        swfTag(45, Buffer.of(0x0f, 0x6a, 2, 0)),
        swfTag(SHOW_FRAME),
        swfTag(19, Buffer.of(9, 8, 7)),
      ),
      swfTag(19, Buffer.of(0, 0, 0xff, 0xff)),
      swfTag(SHOW_FRAME),
      swfTag(45, Buffer.of(0x0f, 0x30, 1, 0)),
      swfTag(19, Buffer.of(128)),
    ]),
  );
  if (!result.ok) throw new Error(result.error.message);
  const streams = result.value.soundStreams;
  expect(streams.map((s) => s.blocks.length)).toEqual([2, 1, 1]);
  const first = streams[0]!.blocks[0]!;
  expect(first.metadata).toMatchObject({
    kind: "swf-sound-block",
    normalized_header_offset: 16,
    normalized_tag_offset: 24,
    normalized_payload_offset: 30,
    header_code: 18,
    sprite_id: null,
    frame: 1,
    sound_format: 2,
    channels: 2,
    rate_code: 3,
    sample_bits: 16,
    samples_per_block: 1152,
    latency_seek: -2,
    sample_count: 576,
    seek_samples: 3,
  });
  expect([...first.bytes]).toEqual([255, 251]);
  expect(streams[0]!.blocks[1]).toMatchObject({
    metadata: { sprite_id: null, frame: 2, sample_count: 0, seek_samples: -1 },
  });
  expect(streams[0]!.blocks[1]!.bytes.length).toBe(0);
  const nested = streams[1]!.blocks[0]!;
  expect(nested.metadata).toMatchObject({
    header_code: 45,
    sprite_id: 11,
    frame: 2,
    sound_format: 6,
    channels: 1,
    rate_code: 2,
    sample_count: null,
    seek_samples: null,
    latency_seek: null,
  });
  expect([...nested.bytes]).toEqual([9, 8, 7]);
  expect(streams[2]!.blocks[0]!.metadata).toMatchObject({
    frame: 3,
    sprite_id: null,
    sound_format: 3,
  });
  const declared = formatMetadataDeclaration(first.metadata);
  expect(declared).toEqual(
    formatMetadataDeclaration({
      ...first.metadata,
      normalized_header_offset: 60,
      normalized_tag_offset: 68,
      normalized_payload_offset: 74,
    }),
  );
  expect(declared).not.toEqual(
    formatMetadataDeclaration({ ...first.metadata, latency_seek: 3 }),
  );
});

it.each([
  ["missing stream sample count", [swfTag(45, Buffer.of(0x0a, 0x3a, 8))]],
  ["missing MP3 header latency", [swfTag(18, Buffer.of(0x0f, 0x2f, 1, 0, 0))]],
  ["duplicate block in one frame", [mp3StreamHead, streamBlock, streamBlock]],
  ["orphan block", [streamBlock]],
  [
    "sprite borrowing the parent header",
    [mp3StreamHead, spriteStream(streamBlock)],
  ],
  [
    "parent borrowing a sprite header",
    [spriteStream(mp3StreamHead), streamBlock],
  ],
] as const)("preserves later entries after %s", (_, tags) => {
  const result = decode(swfMovie([...tags, swfTag(12, Buffer.of(7, 0))]));
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.streamLimitations.length).toBeGreaterThan(0);
  expect(result.value.scripts[0]?.metadata.tag_code).toBe(12);
});

it.each([0, 1, 2, 3])("retains an MP3 block with %i prefix bytes", (length) => {
  const raw = Buffer.of(42, 0, 1).subarray(0, length);
  const result = decode(
    swfMovie([mp3StreamHead, swfTag(19, raw), swfTag(SHOW_FRAME), streamBlock]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.soundStreams[0]!.joined).toBeUndefined();
  const blocks = result.value.soundStreams[0]!.blocks;
  expect(blocks).toHaveLength(2);
  const first = blocks[0]!;
  expect(first.bytes.equals(raw)).toBe(true);
  expect(first.metadata).toMatchObject({
    frame: 1,
    normalized_payload_offset: 26,
    sample_count: length < 2 ? null : 42,
    seek_samples: null,
  });
  expect(formatMetadataDeclaration(first.metadata)?.unreadable).toEqual(
    length < 2 ? ["sample_count", "seek_samples"] : ["seek_samples"],
  );
  expect(blocks[1]?.metadata).toMatchObject({
    frame: 2,
    sample_count: 576,
    seek_samples: 3,
  });
  expect(result.value.streamLimitations).toHaveLength(1);
});

it.each([18, 45])(
  "stops the previous stream at nonzero reserved bits in tag %i",
  (code) => {
    const header = (flags: number) =>
      swfTag(code, Buffer.of(flags, 0x30, 1, 0));
    const block = (value: number) => swfTag(19, Buffer.of(value, value));
    const result = decode(
      swfMovie([
        header(0x0f),
        block(1),
        swfTag(SHOW_FRAME),
        header(0x1f),
        block(2),
        swfTag(SHOW_FRAME),
        header(0x0f),
        block(3),
        swfTag(SHOW_FRAME),
      ]),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.streamLimitations).toEqual([
      "An SWF sound stream header has nonzero reserved bits and was skipped.",
      "An SWF sound block without a readable header on its timeline was skipped.",
    ]);
    expect(
      result.value.soundStreams.map((stream) =>
        stream.joined?.bytes.subarray(44),
      ),
    ).toEqual([Buffer.of(1, 1), Buffer.of(3, 3)]);
  },
);

it("checks the SoundStreamHead2 MP3 data rate independently of playback", () => {
  const frame = (playback: number, encoding: number) => [
    swfTag(45, Buffer.of(playback, encoding, 0x40, 2, 0, 0)),
    streamBlock,
    swfTag(SHOW_FRAME),
  ];
  const result = decode(
    swfMovie([
      ...frame(0x02, 0x27),
      ...frame(0x0e, 0x23),
      ...frame(0x0e, 0x2f),
    ]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.streamLimitations).toEqual([
    "An SWF SoundStreamHead2 header selects the invalid 5.5 kHz rate for MP3 and was skipped.",
    "An SWF sound block without a readable header on its timeline was skipped.",
  ]);
  expect(
    result.value.soundStreams.map((stream) =>
      stream.blocks.map((block) => block.metadata),
    ),
  ).toMatchObject([[{ frame: 1, rate_code: 1 }], [{ frame: 3, rate_code: 3 }]]);
});

it("does not borrow a stale header or repeat the same limitation for every block", () => {
  const result = decode(
    swfMovie([
      mp3StreamHead,
      streamBlock,
      streamBlock,
      swfTag(SHOW_FRAME),
      swfTag(45, Buffer.of(0)),
      streamBlock,
      swfTag(SHOW_FRAME),
      streamBlock,
      mp3StreamHead,
      streamBlock,
    ]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.streamLimitations).toHaveLength(3);
  expect(
    result.value.soundStreams.map((s) => s.blocks.map((b) => b.metadata.frame)),
  ).toEqual([[1], [3]]);
});

it.each(["FWS", "CWS"])(
  "joins MP3 in %s stream order without headers or sprite audio",
  (signature) => {
    const tags = [
      mp3StreamHead,
      streamBlock,
      swfTag(SHOW_FRAME),
      spriteStream(mp3StreamHead, swfTag(19, Buffer.of(1, 0, 0, 0, 91))),
      swfTag(19, Buffer.of(0, 0, 0xff, 0xff)),
      swfTag(SHOW_FRAME),
      swfTag(SHOW_FRAME),
      swfTag(19, Buffer.of(3, 0, 0xfe, 0xff, 5, 6, 7)),
    ];
    const movie = swfMovie(tags, signature);
    const header = signature === "FWS" ? 0 : swfMovie(tags).length - 8;
    const parsed = decode(movie, movie.length, header + 6);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const [main, child] = parsed.value.soundStreams;
    expect([...main!.joined!.bytes]).toEqual([255, 251, 5, 6, 7]);
    expect(main!.joined!.metadata).toMatchObject({
      kind: "swf-sound-stream",
      sprite_id: null,
      header_code: 18,
      sound_format: 2,
      normalized_header_offset: 16,
      first_frame: 1,
      last_frame: 4,
      block_count: 3,
      sample_count: 579,
      latency_seek: -2,
    });
    expect([...child!.joined!.bytes]).toEqual([91]);
    expect(child!.joined!.metadata).toMatchObject({
      sprite_id: 11,
      first_frame: 1,
      last_frame: 1,
      block_count: 1,
      sample_count: 1,
    });
    const limited = decode(movie, movie.length, header + 4);
    if (!limited.ok) throw new Error(limited.error.message);
    expect(limited.value.soundStreams[0]?.joined).toBeUndefined();
    expect(
      limited.value.soundStreams[0]?.blocks.map(
        (b) => b.metadata.conversion_limits,
      ),
    ).toEqual([
      [
        {
          parameter: "artifact_limits.expanded_bytes",
          effective: header + 4,
          required_at_least: header + 5,
        },
      ],
      undefined,
      undefined,
    ]);
    expect(
      limited.value.soundStreams[0]?.blocks.map((b) => b.bytes.length),
    ).toEqual([2, 0, 3]);
    expect(limited.value.soundStreams[1]?.joined?.bytes.length).toBe(1);
  },
);

it.each([
  [
    "short prefix",
    [swfTag(SHOW_FRAME), swfTag(19, Buffer.of(1, 2, 3))],
    [2, 3, 2],
  ],
  ["duplicate frame", [streamBlock], [2, 2]],
] as const)(
  "omits only the incomplete MP3 stream after a %s",
  (_, blocks, lengths) => {
    const movie = swfMovie([
      mp3StreamHead,
      streamBlock,
      ...blocks,
      swfTag(SHOW_FRAME),
      streamBlock,
      swfTag(SHOW_FRAME),
      mp3StreamHead,
      streamBlock,
    ]);
    for (const allowance of [2, movie.length]) {
      const result = decode(movie, movie.length, allowance);
      if (!result.ok) throw new Error(result.error.message);
      const [partial, complete] = result.value.soundStreams;
      expect(result.value.streamLimitations).toHaveLength(1);
      expect(partial?.joined).toBeUndefined();
      expect(partial?.blocks.map((b) => b.bytes.length)).toEqual(lengths);
      expect(partial?.blocks[0]?.metadata.conversion_limits).toBeUndefined();
      expect(complete?.joined?.bytes).toEqual(Buffer.of(255, 251));
    }
  },
);

it("does not produce an empty or unsupported stream file", () => {
  const parsed = decode(
    swfMovie([
      mp3StreamHead,
      mp3StreamHead,
      swfTag(19, Buffer.of(0, 0, 0, 0)),
      swfTag(SHOW_FRAME),
      swfTag(45, Buffer.of(14, 0x6f, 1, 0)),
      swfTag(19, Buffer.of(5, 6)),
    ]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.soundStreams.map((s) => s.joined)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

const streamSamples = (flags: number, ...samples: number[][]) => [
  swfTag(45, Buffer.of(15, flags, 8, 0)),
  ...samples.flatMap((sample) => [
    swfTag(19, Buffer.from(sample)),
    swfTag(SHOW_FRAME),
  ]),
];
it.each([
  [0x30, 1, 8, 5512, [[0, 127], [255]]],
  [0x08, 1, 8, 22050, [[5], [6, 7]]],
  [0x3f, 2, 16, 44100, [[1, 2, 3, 4], [], [5, 6, 7, 8, 9, 10, 11, 12]]],
] as const)(
  "builds one WAV header for complete blocks of PCM %#",
  (flags, channels, bits, rate, blocks) => {
    const movie = swfMovie(streamSamples(flags, ...blocks.map((b) => [...b])));
    const samples = blocks.flat();
    const padded = samples.length + (samples.length % 2);
    const parsed = decode(movie, movie.length, 44 + padded);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const track = parsed.value.soundStreams[0]?.joined;
    if (!track) throw new Error("Missing PCM stream");
    expect(track.metadata).toMatchObject({
      wave_rate_hz: rate,
      sample_count: 3,
      block_count: blocks.length,
      latency_seek: null,
    });
    const bytes = track.bytes;
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(bytes.length).toBe(44 + padded);
    expect(bytes.readUInt32LE(24)).toBe(rate);
    expect(bytes.readUInt16LE(22)).toBe(channels);
    expect(bytes.readUInt16LE(34)).toBe(bits);
    expect(bytes.readUInt32LE(40)).toBe(samples.length);
    expect([...bytes.subarray(44, 44 + samples.length)]).toEqual(samples);
    if (padded !== samples.length) expect(bytes.at(-1)).toBe(0);
    const low = decode(movie, movie.length, 43 + padded);
    if (!low.ok) throw new Error(low.error.message);
    expect(low.value.soundStreams[0]?.joined).toBeUndefined();
    const [first, ...rest] = low.value.soundStreams[0]!.blocks;
    expect(first?.metadata.conversion_limits).toEqual([
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: 43 + padded,
        required_at_least: 44 + padded,
      },
    ]);
    expect(rest).toHaveLength(blocks.length - 1);
    for (const block of rest)
      expect(block.metadata.conversion_limits).toBeUndefined();
  },
);

it("keeps the WAV allowance for the next stream after a duplicate PCM block", () => {
  const movie = swfMovie([
    swfTag(18, Buffer.of(15, 0x30, 1, 0)),
    swfTag(19, Buffer.of(1)),
    swfTag(19, Buffer.of(2)),
    ...streamSamples(0x30, [3, 4]),
  ]);
  const parsed = decode(movie, movie.length, 46);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const [incomplete, next] = parsed.value.soundStreams;
  expect(incomplete?.joined).toBeUndefined();
  expect(incomplete?.blocks[0]?.bytes).toEqual(Buffer.of(1));
  expect(incomplete?.blocks[0]?.metadata.conversion_limits).toBeUndefined();
  expect(next?.joined?.bytes.subarray(44)).toEqual(Buffer.of(3, 4));
});

const stereoAdpcm = [0x80, 0, 0, 0, 0, 1, 0xfc];

it("starts each ADPCM stream block with its own predictors and ignores the header average", () => {
  const blocks = [stereoAdpcm, [0x80, 0, 0x40, 0xff, 0xfe, 0]];
  const movie = swfMovie(streamSamples(0x1f, ...blocks));
  const decoded = decode(movie, movie.length, 56);
  if (!decoded.ok) throw new Error(decoded.error.message);
  const stream = decoded.value.soundStreams[0]!;
  expect(stream.joined?.metadata).toMatchObject({
    sound_format: 1,
    samples_per_block: 8,
    sample_count: 3,
    block_count: 2,
    wave_rate_hz: 44100,
  });
  const bytes = stream.joined!.bytes;
  expect(bytes.readUInt32LE(40)).toBe(12);
  expect(
    Array.from({ length: 6 }, (_, index) => bytes.readInt16LE(44 + 2 * index)),
  ).toEqual([0, 0, 11, -11, 1, -2]);
  expect(stream.blocks.map((block) => [...block.bytes])).toEqual(blocks);
  const low = decode(movie, movie.length, 55);
  if (!low.ok) throw new Error(low.error.message);
  expect(low.value.soundStreams[0]?.joined).toBeUndefined();
  const retained = low.value.soundStreams[0]!.blocks;
  expect(retained.map((block) => [...block.bytes])).toEqual(blocks);
  expect(retained[0]?.metadata.conversion_limits).toEqual([
    {
      parameter: "artifact_limits.expanded_bytes",
      effective: 55,
      required_at_least: 56,
    },
  ]);
  expect(retained[1]?.metadata.conversion_limits).toBeUndefined();
});

it("keeps the WAV allowance for the next stream after an ambiguous ADPCM block", () => {
  const first = [0x80, 0, 0];
  const ambiguous = [0x80, 0, 0, 0];
  const movie = swfMovie([
    ...streamSamples(0x1e, first, ambiguous),
    ...streamSamples(0x1e, [0x80, 0, 0x40]),
  ]);
  const parsed = decode(movie, movie.length, 46);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const [skipped, next] = parsed.value.soundStreams;
  expect(skipped?.joined).toBeUndefined();
  expect(skipped?.blocks.map((block) => [...block.bytes])).toEqual([
    first,
    ambiguous,
  ]);
  expect(skipped?.blocks[0]?.metadata.conversion_limits).toBeUndefined();
  expect(next?.joined?.bytes.subarray(44)).toEqual(Buffer.of(1, 0));
});

it("accounts for partial and complete packets in the same block", () => {
  const block = Array<number>(4107).fill(0);
  block[0] = 0x80;
  const parsed = decode(swfMovie(streamSamples(0x1f, block)));
  if (!parsed.ok) throw new Error(parsed.error.message);
  const track = parsed.value.soundStreams[0]?.joined;
  expect(track?.metadata.sample_count).toBe(4097);
  expect(track?.bytes.readUInt32LE(40)).toBe(4097 * 4);
  block.pop();
  const short = decode(swfMovie(streamSamples(0x1f, block)));
  if (!short.ok) throw new Error(short.error.message);
  expect(short.value.soundStreams[0]?.joined).toBeUndefined();
});

it.each([
  [0x1e, [0x80, 0, 0, 0]],
  [0x1e, [0x40, 0, 0, 0]],
  [0x1e, [0x80, 0]],
  [0x1e, []],
  [0x1c, [0x80, 0, 0]],
] as const)(
  "preserves only the blocks for ambiguous, incomplete or inconsistent ADPCM %#",
  (flags, bytes) => {
    const original = [[0x80, 0, 0], [...bytes]];
    const decoded = decode(swfMovie(streamSamples(flags, ...original)));
    if (!decoded.ok) throw new Error(decoded.error.message);
    const stream = decoded.value.soundStreams[0]!;
    expect(stream.joined).toBeUndefined();
    expect(stream.blocks.map((block) => [...block.bytes])).toEqual(original);
  },
);

it("leaves split frames, native 16-bit PCM and empty PCM as blocks", () => {
  const parsed = decode(
    swfMovie([
      ...streamSamples(0x3f, [1, 2], [3, 4]),
      ...streamSamples(0x0f, [1, 2, 3, 4]),
      ...streamSamples(0x30, []),
    ]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.soundStreams.map((s) => s.joined)).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
});

const TAG_REFUSALS: readonly RefusalCase[] = [
  {
    name: "a DefineSound without a complete sample count",
    bytes: swfMovie([swfTag(14, Buffer.from([1, 0, 0x3e, 1, 0, 0]))]),
    expected: malformed,
  },
  {
    name: "a DefineSound MP3 missing the second seek byte",
    bytes: swfMovie([swfTag(14, Buffer.from([1, 0, 0x2e, 1, 0, 0, 0, 0]))]),
    expected: malformed,
  },
  {
    name: "two event sounds with the same character ID",
    bytes: swfMovie(
      Array.from({ length: 2 }, () =>
        swfTag(14, Buffer.from([1, 0, 0x6e, 1, 0, 0, 0, 7])),
      ),
    ),
    expected: malformed,
  },
  {
    name: "a stream without an End tag",
    bytes: unterminated([swfTag(SHOW_FRAME)]),
    expected: malformed,
  },
  {
    name: "an End tag with a payload",
    bytes: unterminated([swfTag(END, Buffer.of(0))]),
    expected: malformed,
  },
  {
    name: "tags after End",
    bytes: unterminated([swfTag(END), swfTag(SHOW_FRAME)]),
    expected: malformed,
  },
  {
    name: "a lone byte where a tag header belongs",
    bytes: unterminated([swfTag(SHOW_FRAME), Buffer.of(0)]),
    expected: truncated(TAGS_OFFSET + 3, TAGS_OFFSET + 4),
  },
  {
    name: "a long tag header without its length",
    bytes: unterminated([Buffer.of(0x3f, 0x00, 0x01, 0x00)]),
    expected: truncated(TAGS_OFFSET + 4, TAGS_OFFSET + 6),
  },
  {
    name: "a negative long tag length",
    bytes: swfMovie([
      Buffer.of(0x7f, 0x00, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0),
    ]),
    expected: malformed,
  },
  {
    name: "a tag payload that runs past the movie",
    bytes: unterminated([Buffer.of((SHOW_FRAME << 6) | 5, 0, 1, 2)]),
    expected: truncated(TAGS_OFFSET + 4, TAGS_OFFSET + 7),
  },
  {
    name: "a FileAttributes tag of the wrong size",
    bytes: swfMovie([swfTag(FILE_ATTRIBUTES, Buffer.of(8, 0, 0))]),
    expected: malformed,
  },
  {
    name: "a repeated FileAttributes tag",
    bytes: swfMovie([
      swfTag(FILE_ATTRIBUTES, Buffer.of(8, 0, 0, 0)),
      swfTag(FILE_ATTRIBUTES, Buffer.of(8, 0, 0, 0)),
    ]),
    expected: malformed,
  },
  {
    name: "a DefineBinaryData header one byte short",
    bytes: swfMovie([swfTag(DEFINE_BINARY_DATA, Buffer.of(1, 0, 0, 0, 0))]),
    expected: malformed,
  },
  {
    name: "DefineBinaryData with character ID 0",
    bytes: swfMovie([swfBinaryData(0, Buffer.from("a"))]),
    expected: malformed,
  },
  {
    name: "a repeated DefineBinaryData character ID",
    bytes: swfMovie([
      swfBinaryData(2, Buffer.from("a")),
      swfBinaryData(2, Buffer.from("b")),
    ]),
    expected: malformed,
  },
  {
    name: "DefineBinaryData with a nonzero reserved field",
    bytes: swfMovie([
      swfTag(DEFINE_BINARY_DATA, Buffer.of(2, 0, 1, 0, 0, 0, 0x61)),
    ]),
    expected: malformed,
  },
  {
    name: "a SymbolClass without a count",
    bytes: swfMovie([swfTag(SYMBOL_CLASS, Buffer.of(1))]),
    expected: malformed,
  },
  {
    name: "a SymbolClass with fewer symbols than its count",
    bytes: swfMovie([swfTag(SYMBOL_CLASS, Buffer.from("\x02\0\x01\0A\0"))]),
    expected: malformed,
  },
  {
    name: "a SymbolClass name without a terminator",
    bytes: swfMovie([swfTag(SYMBOL_CLASS, Buffer.from("\x01\0\x01\0AB"))]),
    expected: malformed,
  },
  {
    name: "a SymbolClass name that is not UTF-8",
    bytes: swfMovie([
      swfTag(SYMBOL_CLASS, Buffer.of(1, 0, 1, 0, 0xc3, 0x28, 0)),
    ]),
    expected: malformed,
  },
  {
    name: "bytes after the declared SymbolClass symbols",
    bytes: swfMovie([swfTag(SYMBOL_CLASS, Buffer.from("\x01\0\x01\0A\0\0"))]),
    expected: malformed,
  },
];

describe("SWF framing", () => {
  it.for(FRAMING_REFUSALS)("refuses $name", ({ bytes, expected }) => {
    expect(outcome(decode(bytes))).toEqual({ ok: false, error: expected });
  });
});

describe("SWF tag stream", () => {
  it.for(TAG_REFUSALS)("refuses $name", ({ bytes, expected }) => {
    expect(outcome(decode(bytes))).toEqual({ ok: false, error: expected });
  });
});

it.each(["FWS", "CWS"])(
  "reads embedded images in definition order from %s",
  (signature) => {
    const images = embeddedImages();
    const tags = Object.values(images).map((image, index) =>
      swfTag(21, Buffer.concat([Buffer.of(22 + index, 0), image])),
    );
    const result = decode(swfMovie(tags, signature));
    if (!result.ok) throw new Error(result.error.message);
    let at = TAGS_OFFSET;
    expect(result.value.images).toHaveLength(3);
    for (const [i, entry] of result.value.images.entries()) {
      const bytes = Object.values(images)[i]!;
      const tag = tags[i]!;
      expect(entry.metadata).toMatchObject({
        kind: "swf-image",
        tag_code: 21,
        character_id: 22 + i,
        image_format: Object.keys(images)[i],
        width: 3,
        height: 2,
        normalized_tag_offset: at,
        normalized_payload_offset: at + tag.length - bytes.length,
        conversion: "embedded",
      });
      expect(entry.bytes.equals(bytes)).toBe(true);
      at += tag.length;
    }
  },
);

it.each([35, 90] as const)(
  "separates JPEG and opacity data in tag %i",
  (code) => {
    const { jpeg } = embeddedImages();
    const alpha = deflateSync(Buffer.of(1, 2, 3, 4, 5, 6));
    const payload = splitImagePayload(code, jpeg, alpha);
    const tag = swfTag(code, payload);
    const result = decode(swfMovie([tag]));
    if (!result.ok) throw new Error(result.error.message);
    const image = result.value.images[0]!;
    const end = TAGS_OFFSET + tag.length;
    expect(image.bytes.equals(jpeg)).toBe(true);
    expect(image.metadata).toMatchObject({
      tag_code: code,
      width: 3,
      height: 2,
      character_id: 37,
      normalized_payload_offset: end - alpha.length - jpeg.length,
    });
    if (code === 90)
      expect(formatMetadataDeclaration(image.metadata)).not.toEqual(
        formatMetadataDeclaration({ ...image.metadata, deblock_raw: 0 }),
      );
    expect(image.metadata.deblock_raw).toBe(code === 90 ? 128 : undefined);
    expect(image.alpha?.metadata).toMatchObject({
      kind: "swf-image-alpha",
      character_id: 37,
      tag_code: code,
      normalized_payload_offset: end - alpha.length,
      width: 3,
      height: 2,
    });
    expect(image.alpha?.bytes.equals(alpha)).toBe(true);
  },
);

const opacityImage = (alpha: Buffer, code: 35 | 90 = 35) =>
  swfTag(code, splitImagePayload(code, embeddedImages().jpeg, alpha));
const sixPixels = Buffer.of(0, 51, 102, 153, 204, 255);
const sixCompressed = deflateSync(sixPixels);
const firstImage = (
  data: Buffer,
  expanded?: number,
  maximum = DEFAULT_SWF_READER_LIMITS.movie_bytes,
) => {
  const result = decode(data, data.length, expanded, {
    ...DEFAULT_SWF_READER_LIMITS,
    movie_bytes: maximum,
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.images[0]!;
};

const sharedPhoto = (scans: Buffer, id = 17) =>
  Buffer.concat([Buffer.of(id, 0), scans]);

it.each(["FWS", "CWS"])(
  "reconstructs several JPEGs with one shared table in %s",
  (signature) => {
    const { jpeg, tables, scans } = splitJpeg();
    const first = swfTag(6, sharedPhoto(scans));
    const data = swfMovie(
      [first, swfTag(8, tables), swfTag(6, sharedPhoto(scans, 18))],
      signature,
    );
    const result = decode(data);
    if (!result.ok) throw new Error(result.error.message);
    const entries = result.value.images;
    expect(entries).toHaveLength(2);
    const normalized = swfMovie([
      first,
      swfTag(8, tables),
      swfTag(6, sharedPhoto(scans, 18)),
    ]);
    for (const [i, entry] of entries.entries()) {
      expect(entry.bytes.equals(jpeg)).toBe(true);
      expect(entry.metadata).toMatchObject({
        tag_code: 6,
        character_id: i + 17,
        conversion: "jpeg",
        image_format: "jpeg",
        width: 3,
        height: 2,
        normalized_payload_offset:
          i === 0 ? normalized.indexOf(scans) : normalized.lastIndexOf(scans),
      });
    }
  },
);

it("skips legacy marker pairs on tables and scans only before SWF 8", () => {
  const { jpeg, tables, scans } = splitJpeg();
  const prefix = Buffer.from("ffd9ffd8", "hex");
  const payload = sharedPhoto(Buffer.concat([prefix, scans]));
  const data = swfMovie([
    swfTag(8, Buffer.concat([prefix, tables])),
    swfTag(6, payload),
  ]);
  data[3] = 7;
  const entry = firstImage(data);
  expect(entry.bytes.equals(jpeg)).toBe(true);
  expect(entry.metadata.normalized_payload_offset).toBe(
    data.lastIndexOf(scans),
  );
  data[3] = 8;
  expect(firstImage(data).bytes.equals(payload)).toBe(true);
});

it("distinguishes absent JPEG tables from malformed or repeated tables", () => {
  const { tables, scans } = splitJpeg();
  const raw = sharedPhoto(scans);
  const record = swfTag(6, raw);
  const valid = swfTag(8, tables);
  const invalid = swfTag(8, tables.subarray(0, -1));
  const expectRaw = (
    conversion: "unsupported" | "malformed",
    ...tags: Buffer[]
  ) => {
    const entry = firstImage(swfMovie(tags));
    expect(entry.metadata).toMatchObject({
      tag_code: 6,
      image_format: null,
      conversion,
    });
    expect(entry.bytes).toEqual(raw);
  };
  expectRaw("unsupported", record);
  expectRaw("unsupported", sprite(7, valid), record);
  for (const tags of [
    [valid, record, valid],
    [invalid, record, valid],
    [valid, invalid, record],
    [invalid, record],
    [swfTag(8, Buffer.from("ffd8ffd9", "hex")), record],
    [swfTag(8, Buffer.from("ffd8ffdb000300ffd9", "hex")), record],
    [swfTag(8, Buffer.from("ffd8ffc4000300ffd9", "hex")), record],
    [swfTag(8, Buffer.from("ffd8ffdbffff00ffd9", "hex")), record],
    [swfTag(8, scans), record],
  ])
    expectRaw("malformed", ...tags);
});

describe("DefineBits images that carry their own tables", () => {
  const { jpeg, tables, scans } = splitJpeg();
  const empty = swfTag(8, Buffer.alloc(0));
  const own = sharedPhoto(jpeg);
  const replaceTables = (marker: number, replacement: Buffer) => {
    const signature = Buffer.of(0xff, marker);
    const parts: Buffer[] = [];
    let start = 0;
    for (let at; (at = jpeg.indexOf(signature, start)) !== -1;) {
      parts.push(jpeg.subarray(start, at), replacement);
      start = at + 2 + jpeg.readUInt16BE(at + 2);
    }
    return sharedPhoto(Buffer.concat([...parts, jpeg.subarray(start)]));
  };
  const withoutTables = (marker: number) =>
    replaceTables(marker, Buffer.alloc(0));
  const emptyTables = (marker: number) =>
    replaceTables(marker, Buffer.of(0xff, marker, 0, 2));

  it.each([
    ["an empty JPEGTables record", [empty]],
    ["no JPEGTables record", []],
  ])("saves the original JPEG with %s", (_, records) => {
    const movie = swfMovie([...records, swfTag(6, own)]);
    const entry = firstImage(movie);
    expect(entry.bytes.equals(jpeg)).toBe(true);
    expect(entry.metadata).toMatchObject({
      tag_code: 6,
      character_id: 17,
      conversion: "embedded",
      image_format: "jpeg",
      width: 3,
      height: 2,
      normalized_payload_offset: movie.indexOf(jpeg),
    });
  });

  it("does not add shared tables to a later JPEG tag", () => {
    const entry = firstImage(swfMovie([swfTag(8, tables), swfTag(21, own)]));
    expect(entry.metadata).toMatchObject({
      tag_code: 21,
      conversion: "embedded",
    });
    expect(entry.bytes.equals(jpeg)).toBe(true);
  });

  it("removes stray markers after the image's own tables", () => {
    const at = jpeg.indexOf(Buffer.of(0xff, 0xc0));
    const stray = Buffer.concat([
      jpeg.subarray(0, at),
      Buffer.from("ffd9ffd8", "hex"),
      jpeg.subarray(at),
    ]);
    const movie = swfMovie([empty, swfTag(6, sharedPhoto(stray))]);
    const entry = firstImage(movie);
    expect(entry.bytes.equals(jpeg)).toBe(true);
    expect(entry.metadata).toMatchObject({
      conversion: "embedded",
      normalized_removed_markers_offset: movie.indexOf(stray) + at,
    });
  });

  const patched = (
    ...changes: (readonly [offset: number, value: number])[]
  ) => {
    const image = Buffer.from(jpeg);
    for (const [offset, value] of changes) image[offset] = value;
    return image;
  };
  const markerAt = (marker: number, from = 0) =>
    jpeg.indexOf(Buffer.of(0xff, marker), from);
  const dqtId = markerAt(0xdb) + 4;
  const dcId = markerAt(0xc4) + 4;
  const acId = markerAt(0xc4, dcId) + 4;
  const frameAt = markerAt(0xc0);
  const frameTable = frameAt + 12;
  const scanAt = markerAt(0xda);
  const scanTables = scanAt + 6;

  it.each([
    [
      "matching table numbers",
      patched(
        [dqtId, 1],
        [frameTable, 1],
        [dcId, 1],
        [acId, 0x11],
        [scanTables, 0x11],
      ),
    ],
    [
      "a progressive DC scan without its AC table",
      patched([frameAt + 1, 0xc2], [acId, 0x11]),
    ],
    [
      "a progressive AC scan without its DC table",
      patched([frameAt + 1, 0xc2], [scanAt + 7, 1], [dcId, 1]),
    ],
  ])("saves the original JPEG with %s", (_, image) => {
    const entry = firstImage(swfMovie([empty, swfTag(6, sharedPhoto(image))]));
    expect(entry.metadata).toMatchObject({ conversion: "embedded" });
    expect(entry.bytes.equals(image)).toBe(true);
  });

  it.each([
    ["quantization table", patched([dqtId, 1])],
    ["DC table", patched([dcId, 1])],
    ["AC table", patched([acId, 0x11])],
    ["frame component", patched([scanAt + 5, 9])],
    ["DC table of a progressive scan", patched([frameAt + 1, 0xc2], [dcId, 1])],
    [
      "AC table of a progressive scan",
      patched([frameAt + 1, 0xc2], [scanAt + 7, 1], [acId, 0x11]),
    ],
  ])("keeps the tag payload when a scan has no matching %s", (_, image) => {
    const raw = sharedPhoto(image);
    const entry = firstImage(swfMovie([empty, swfTag(6, raw)]));
    expect(entry.metadata).toMatchObject({
      conversion: "malformed",
      image_format: null,
    });
    expect(entry.bytes.equals(raw)).toBe(true);
  });

  it.each([
    ["no tables of its own", sharedPhoto(scans), [empty], "malformed"],
    ["no quantization table", withoutTables(0xdb), [empty], "malformed"],
    ["no Huffman table", withoutTables(0xc4), [empty], "malformed"],
    ["no Huffman table", withoutTables(0xc4), [], "unsupported"],
    ["an empty quantization table", emptyTables(0xdb), [empty], "malformed"],
    ["an empty Huffman table", emptyTables(0xc4), [empty], "malformed"],
    ["an empty Huffman table", emptyTables(0xc4), [], "unsupported"],
    ["repeated empty tables", own, [empty, empty], "malformed"],
    ["later shared tables", own, [empty, swfTag(8, tables)], "malformed"],
  ])("keeps the tag payload with %s %#", (_, raw, records, conversion) => {
    const entry = firstImage(swfMovie([...records, swfTag(6, raw)]));
    expect(entry.metadata).toMatchObject({ conversion, image_format: null });
    expect(entry.bytes.equals(raw)).toBe(true);
  });
});

it.each([1, 2])(
  "checks every value of a shared %i-byte quantization table",
  (width) => {
    const { tables, scans } = splitJpeg();
    const raw = sharedPhoto(scans);
    const values = Buffer.alloc(64 * width, 1);
    if (width === 2) {
      values[0] = 0;
      values[3] = 0;
    }
    const photo = () => {
      const shared = Buffer.concat([
        tables.subarray(0, -2),
        Buffer.of(0xff, 0xdb, 0, values.length + 3, width === 1 ? 1 : 0x11),
        values,
        Buffer.of(0xff, 0xd9),
      ]);
      return firstImage(swfMovie([swfTag(8, shared), swfTag(6, raw)]));
    };
    expect(photo().metadata.conversion).toBe("jpeg");
    for (const index of [0, 31, 63]) {
      const from = index * width;
      values.fill(0, from, from + width);
      const entry = photo();
      expect(entry.metadata.conversion).toBe("malformed");
      expect(entry.bytes.equals(raw)).toBe(true);
      values.fill(1, from, from + width);
    }
  },
);

const huffmanPhoto = (counts: number[]) => {
  const { tables, scans } = splitJpeg();
  const raw = sharedPhoto(scans);
  const lengths = Buffer.alloc(16);
  lengths.set(counts);
  const symbols = counts.reduce((sum, n) => sum + n, 0);
  const shared = Buffer.concat([
    tables.subarray(0, -2),
    Buffer.of(0xff, 0xc4, 0, 19 + symbols, 0x10),
    lengths,
    Buffer.from("000102030405060708090a111213141516", "hex").subarray(
      0,
      symbols,
    ),
    Buffer.of(0xff, 0xd9),
  ]);
  const entry = firstImage(swfMovie([swfTag(8, shared), swfTag(6, raw)]));
  return { raw, entry };
};

it.each([[3], [2], [1, 3], [1, 2], [...Array<number>(15).fill(1), 2]])(
  "keeps the original tag when Huffman lengths consume the reserved code %#",
  (...counts) => {
    const { raw, entry } = huffmanPhoto(counts);
    expect(entry.metadata).toMatchObject({
      conversion: "malformed",
      image_format: null,
    });
    expect(entry.bytes.equals(raw)).toBe(true);
  },
);

it("accepts a shared Huffman table with one code left at length sixteen", () => {
  const { entry } = huffmanPhoto(Array<number>(16).fill(1));
  expect(entry.metadata.conversion).toBe("jpeg");
});

it("does not join a JPEG table to PNG bytes, short scans or invalid character IDs", () => {
  const { tables, scans } = splitJpeg();
  const { png } = embeddedImages();
  for (const raw of [
    sharedPhoto(png),
    sharedPhoto(scans.subarray(0, -2)),
    sharedPhoto(scans, 0),
    Buffer.of(1),
  ]) {
    const entry = firstImage(swfMovie([swfTag(8, tables), swfTag(6, raw)]));
    expect(entry.metadata.image_format).toBeNull();
    expect(entry.bytes.equals(raw)).toBe(true);
  }
});

it("charges the repeated table before joining every JPEG", () => {
  const { jpeg, tables, scans } = splitJpeg();
  const raw = sharedPhoto(scans);
  const tag = swfTag(6, raw);
  const data = swfMovie([swfTag(8, tables), tag, tag]);
  const expected = jpeg.length * 2;
  const result = decode(data, data.length, expected - 1);
  if (!result.ok) throw new Error(result.error.message);
  const [first, second] = result.value.images;
  expect(first?.bytes.equals(jpeg)).toBe(true);
  expect(second?.bytes.equals(raw)).toBe(true);
  expect(second?.metadata).toMatchObject({
    image_format: null,
    conversion: "limited",
    conversion_limits: [
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: expected - 1,
        required_at_least: expected,
      },
    ],
  });
  const exact = decode(data, data.length, expected);
  if (!exact.ok) throw new Error(exact.error.message);
  expect(exact.value.images[1]?.bytes.equals(jpeg)).toBe(true);
});

it.each([35, 90] as const)(
  "exports exact grayscale samples from tag %i",
  (code) => {
    const image = firstImage(swfMovie([opacityImage(sixCompressed, code)]));
    expect(image.alpha?.bytes).toEqual(sixCompressed);
    expect(image.alpha?.metadata).toMatchObject({
      encoding: "zlib",
      conversion: "png",
    });
    expect(image.alphaPng?.metadata).toEqual({
      ...image.alpha!.metadata,
      encoding: "png",
    });
    const bytes = image.alphaPng!.bytes;
    expect(readPngHeaderDimensions(bytes)).toEqual({ width: 3, height: 2 });
    const chunk = createPngChunkReader(bytes);
    expect(bytes.subarray(24, 26)).toEqual(Buffer.of(8, 0));
    const pixels = chunk(33);
    if (!pixels.ok) throw new Error(pixels.error);
    expect(pixels.value.type).toBe("IDAT");
    expect(inflateSync(pixels.value.data)).toEqual(
      Buffer.of(0, 0, 51, 102, 0, 153, 204, 255),
    );
    expect(chunk(pixels.value.nextOffset)).toMatchObject({
      ok: true,
      value: { type: "IEND", nextOffset: bytes.length },
    });
  },
);

it.each([
  deflateSync(sixPixels.subarray(1)),
  deflateSync(Buffer.alloc(7)),
  sixCompressed.subarray(0, -1),
  Buffer.concat([sixCompressed, Buffer.of(1)]),
  Buffer.concat([sixCompressed, sixCompressed]),
  Buffer.of(0, 1, 2, 3),
])(
  "preserves invalid compressed opacity data without generating a mask %#",
  (alpha) => {
    const image = firstImage(swfMovie([opacityImage(alpha)]));
    expect(image.alpha?.bytes).toEqual(alpha);
    expect(image.alpha?.metadata.conversion).toBe("malformed");
    expect(image.alphaPng).toBeUndefined();
    expect(image.bytes).toEqual(embeddedImages().jpeg);
  },
);

it.each(["FWS", "CWS"] as const)(
  "charges opacity, scanlines and encoded output once for %s",
  (signature) => {
    const tag = opacityImage(sixCompressed);
    const data = swfMovie([tag], signature);
    const inflated = signature === "FWS" ? 0 : swfMovie([tag]).length - 8;
    const png = firstImage(data).alphaPng!;
    expect(png).toBeDefined();
    const minimum = inflated + 6 + 8 + png.bytes.length;
    for (const [effective, required] of [
      [inflated + 5, inflated + 6],
      [inflated + 13, inflated + 14],
      [minimum - 1, minimum],
    ] as const) {
      const image = firstImage(data, effective);
      expect(image.alphaPng).toBeUndefined();
      expect(image.alpha?.metadata).toMatchObject({
        conversion: "limited",
        conversion_limits: [
          {
            parameter: "artifact_limits.expanded_bytes",
            effective,
            required_at_least: required,
          },
        ],
      });
    }
    expect(firstImage(data, minimum).alphaPng?.bytes).toEqual(png.bytes);
  },
);

it.each([0, 56, 57, 58, 61])(
  "bounds mask compression with %i bytes left for the PNG",
  (available) => {
    const data = swfMovie([opacityImage(sixCompressed)]);
    const effective = 6 + 8 + available;
    const image = firstImage(data, effective);
    expect(image.alphaPng).toBeUndefined();
    expect(image.alpha?.bytes).toEqual(sixCompressed);
    expect(image.alpha?.metadata).toMatchObject({
      conversion: "limited",
      conversion_limits: [
        {
          parameter: "artifact_limits.expanded_bytes",
          effective,
          required_at_least: 6 + 8 + Math.max(58, available + 1),
        },
      ],
    });
  },
);

it("charges a joined stream before an earlier opacity mask", () => {
  const mask = opacityImage(sixCompressed);
  const png = firstImage(swfMovie([mask])).alphaPng!;
  const data = swfMovie([mask, mp3StreamHead, streamBlock]);
  const minimum = 2 + 6 + 8 + png.bytes.length;
  const limited = decode(data, data.length, minimum - 1);
  if (!limited.ok) throw new Error(limited.error.message);
  expect(limited.value.soundStreams[0]?.joined?.bytes).toEqual(
    Buffer.of(0xff, 0xfb),
  );
  const image = limited.value.images[0]!;
  expect(image.alphaPng).toBeUndefined();
  expect(image.alpha?.bytes).toEqual(sixCompressed);
  expect(image.alpha?.metadata.conversion_limits?.[0]).toMatchObject({
    effective: minimum - 1,
    required_at_least: minimum,
  });
  const exact = decode(data, data.length, minimum);
  if (!exact.ok) throw new Error(exact.error.message);
  expect(exact.value.images[0]?.alphaPng?.bytes).toEqual(png.bytes);
});

it("returns the unused PNG allowance to the next image", () => {
  const first = opacityImage(sixCompressed);
  const png = firstImage(swfMovie([first])).alphaPng!;
  const data = swfMovie([first, opacityImage(sixCompressed, 90)]);
  const minimum = 2 * (6 + 8 + png.bytes.length);
  const parsed = decode(data, data.length, minimum);
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.images.map((i) => i.alphaPng?.bytes)).toEqual([
    png.bytes,
    png.bytes,
  ]);
  const limited = decode(data, data.length, minimum - 1);
  if (!limited.ok) throw new Error(limited.error.message);
  expect(limited.value.images[0]?.alphaPng?.bytes).toEqual(png.bytes);
  expect(
    limited.value.images[1]?.alpha?.metadata.conversion_limits?.[0],
  ).toMatchObject({ effective: minimum - 1, required_at_least: minimum });
});

it("bounds the decoded mask using the declared dimensions before inflation", () => {
  const jpeg = Buffer.from(embeddedImages().jpeg);
  const frame = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
  expect(frame).toBeGreaterThan(0);
  jpeg.fill(255, frame + 5, frame + 9);
  const data = swfMovie([
    swfTag(35, splitImagePayload(35, jpeg, sixCompressed)),
  ]);
  const image = firstImage(data, data.length, data.length);
  expect(image.alpha?.metadata).toMatchObject({
    conversion: "limited",
    conversion_limits: [
      {
        parameter: "artifact_limits.swf.movie_bytes",
        effective: data.length,
        required_at_least: 65535 ** 2,
      },
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: data.length,
        required_at_least: 65535 ** 2,
      },
    ],
  });
  expect(image.alpha?.bytes).toEqual(sixCompressed);
});

it("shares the opacity allowance across tags, including failed inflations", () => {
  const tags = [
    opacityImage(deflateSync(Buffer.alloc(7))),
    opacityImage(sixCompressed, 90),
  ];
  const data = swfMovie(tags);
  const parsed = decode(data, data.length, 11);
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(
    parsed.value.images.map((entry) => entry.alpha?.metadata.conversion),
  ).toEqual(["malformed", "limited"]);
  expect(parsed.value.images[1]!.alpha?.metadata.conversion_limits).toEqual([
    {
      parameter: "artifact_limits.expanded_bytes",
      effective: 11,
      required_at_least: 12,
    },
  ]);
});

it.each([35, 90] as const)(
  "accepts an embedded PNG or GIF without a second plane in tag %i",
  (code) => {
    const { png, gif } = embeddedImages();
    for (const bytes of [png, gif]) {
      const result = decode(
        swfMovie([swfTag(code, splitImagePayload(code, bytes))]),
      );
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.images[0]?.bytes.equals(bytes)).toBe(true);
      expect(result.value.images[0]?.alpha).toBeUndefined();
    }
  },
);

it.each([35, 90] as const)(
  "keeps the payload when the image or alpha boundary is invalid in tag %i",
  (code) => {
    const { jpeg, png } = embeddedImages();
    const data = splitImagePayload(code, jpeg);
    const huge = Buffer.from(data);
    huge.writeUInt32LE(0xffffffff, 2);
    const zero = Buffer.from(data);
    zero.writeUInt32LE(0, 2);
    const cases = [
      huge,
      zero,
      data.subarray(0, code === 35 ? 5 : 7),
      data.subarray(0, -1),
      splitImagePayload(code, png, Buffer.of(42)),
    ];
    const result = decode(swfMovie(cases.map((bytes) => swfTag(code, bytes))));
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.images).toHaveLength(cases.length);
    for (const [i, v] of result.value.images.entries()) {
      expect(v.alpha).toBeUndefined();
      expect(v.metadata.conversion).toBe("malformed");
      expect(v.bytes.equals(cases[i]!)).toBe(true);
    }
  },
);

it("matches the JPEG4 color and opacity ranges written by Ruffle's swf 0.5.0", () => {
  const { jpeg } = embeddedImages();
  const mask = Buffer.from("789c5370685870e03f0008650340", "hex");
  const movie = Buffer.concat([
    Buffer.from(
      "4657530dd0000000380780140000010100bf16b50000004d009f000000c000",
      "hex",
    ),
    jpeg,
    mask,
    Buffer.of(64, 0, 0, 0),
  ]);
  expect(movie.length).toBe(208);
  const result = decode(movie);
  if (!result.ok) throw new Error(result.error.message);
  const image = result.value.images[0]!;
  expect(image.metadata).toMatchObject({
    tag_code: 90,
    character_id: 77,
    deblock_raw: 192,
    normalized_tag_offset: 17,
    normalized_payload_offset: 31,
  });
  expect(image.bytes.length).toBe(159);
  expect(image.bytes.equals(movie.subarray(31, 190))).toBe(true);
  expect(image.alpha?.metadata.normalized_payload_offset).toBe(190);
  expect(image.alpha?.bytes.equals(movie.subarray(190, 204))).toBe(true);
});
it.each([
  [[5, 0, 2, 0, 0, 0, 192, 0, 1], 192, "malformed"],
  [[5, 0, 1, 0, 0, 0, 64, 0, 1], 64, "unsupported"],
  [[5, 0, 0, 0, 0, 0, 0, 0], 0, "malformed"],
  [[5, 0, 1, 0, 0, 0, 64], undefined, "malformed"],
] as const)(
  "retains the available JPEG4 settings on a rejected image %#",
  (payload, deblock, conversion) => {
    const bytes = Buffer.from(payload);
    const result = decode(swfMovie([swfTag(90, bytes)]));
    if (!result.ok) throw new Error(result.error.message);
    const image = result.value.images[0]!;
    expect(image.metadata.conversion).toBe(conversion);
    expect(image.metadata.deblock_raw).toBe(deblock);
    expect(formatMetadataDeclaration(image.metadata)?.unreadable).toEqual(
      deblock === undefined ? ["deblock_raw"] : [],
    );
    expect(image.bytes.equals(bytes)).toBe(true);
    expect(image.alpha).toBeUndefined();
  },
);

it("keeps the alpha offset independent of a legacy JPEG prefix", () => {
  const { jpeg } = embeddedImages();
  const alpha = Buffer.of(255, 254);
  const payload = splitImagePayload(
    35,
    Buffer.concat([Buffer.of(255, 217, 255, 216), jpeg]),
    alpha,
  );
  const movie = swfMovie([swfTag(35, payload)]);
  movie[3] = 7;
  const result = decode(movie);
  if (!result.ok) throw new Error(result.error.message);
  const entry = result.value.images[0]!;
  expect(entry.bytes.equals(jpeg)).toBe(true);
  expect(entry.alpha?.bytes.equals(alpha)).toBe(true);
  expect(entry.alpha?.metadata.normalized_payload_offset).toBe(
    movie.length - 4,
  );
});

const STRAY_MARKERS = Buffer.of(255, 217, 255, 216);
const withStrayMarkers = (image: Buffer, ...offsets: readonly number[]) =>
  offsets
    .toSorted((left, right) => right - left)
    .reduce(
      (bytes, at) =>
        Buffer.concat([
          bytes.subarray(0, at),
          STRAY_MARKERS,
          bytes.subarray(at),
        ]),
      image,
    );
const imageOf = (version: number, tag: Buffer) => {
  const movie = swfMovie([tag]);
  movie[3] = version;
  const result = decode(movie);
  if (!result.ok) throw new Error(result.error.message);
  return { movie, image: result.value.images[0]! };
};
const jpegSegments = (jpeg: Buffer) => {
  const tables = jpeg.indexOf(Buffer.of(255, 219));
  const frame = jpeg.indexOf(Buffer.of(255, 192));
  const scan = jpeg.indexOf(Buffer.of(255, 218));
  return { tables, frame, scan };
};

it.each([
  { version: 7, place: "start" },
  { version: 7, place: "tables" },
  { version: 9, place: "tables" },
  { version: 9, place: "frame" },
] as const)(
  "removes stray JPEG markers before the $place in SWF $version",
  ({ version, place }) => {
    const { jpeg } = embeddedImages();
    const at = place === "start" ? 2 : jpegSegments(jpeg)[place];
    const alpha = deflateSync(Buffer.of(1, 2, 3, 4, 5, 6));
    const { movie, image } = imageOf(
      version,
      swfTag(35, splitImagePayload(35, withStrayMarkers(jpeg, at), alpha)),
    );
    const start = movie.indexOf(jpeg.subarray(0, at));
    expect(image.bytes.equals(jpeg)).toBe(true);
    expect(image.metadata).toMatchObject({
      conversion: "embedded",
      image_format: "jpeg",
      width: 3,
      height: 2,
      normalized_payload_offset: start,
      normalized_removed_markers_offset: start + at,
    });
    expect(
      movie.subarray(start + at, start + at + 4).equals(STRAY_MARKERS),
    ).toBe(true);
    expect(image.alpha?.bytes.equals(alpha)).toBe(true);
    expect(image.alpha?.metadata.normalized_payload_offset).toBe(
      movie.indexOf(alpha),
    );
  },
);

it.each(["FWS", "CWS"] as const)(
  "charges only assembled JPEGs before their masks in %s",
  (signature) => {
    const { jpeg } = embeddedImages();
    const joined = withStrayMarkers(jpeg, jpegSegments(jpeg).frame);
    const payload = splitImagePayload(90, joined, sixCompressed);
    const movie = swfMovie(
      [
        swfTag(21, Buffer.concat([Buffer.of(1, 0), STRAY_MARKERS, jpeg])),
        swfTag(21, Buffer.concat([Buffer.of(2, 0), joined])),
        swfTag(90, payload),
      ],
      signature,
    );
    const images = (expanded: number) => {
      const result = decode(movie, movie.length, expanded);
      if (!result.ok) throw new Error(result.error.message);
      return result.value.images;
    };
    const inflated = signature === "FWS" ? 0 : movie.readUInt32LE(4) - 8;
    const minimum = inflated + 2 * jpeg.length;
    const [leading, first, last] = images(minimum - 1);
    expect(leading?.bytes).toEqual(jpeg);
    expect(first?.bytes).toEqual(jpeg);
    expect(last?.bytes).toEqual(payload);
    expect(last?.metadata).toMatchObject({
      conversion: "limited",
      deblock_raw: 128,
      conversion_limits: [
        {
          parameter: "artifact_limits.expanded_bytes",
          effective: minimum - 1,
          required_at_least: minimum,
        },
      ],
    });
    expect(last?.alpha).toBeUndefined();
    const exact = images(minimum)[2]!;
    expect(exact.bytes).toEqual(jpeg);
    expect(exact.alpha?.bytes).toEqual(sixCompressed);
    expect(exact.alpha?.metadata.conversion).toBe("limited");
  },
);

it("charges a JPEG assembled from shared tables and split scan data once", () => {
  const { jpeg, tables, scans } = splitJpeg();
  const raw = sharedPhoto(withStrayMarkers(scans, 2));
  const movie = swfMovie([swfTag(8, tables), swfTag(6, raw)]);
  const short = firstImage(movie, jpeg.length - 1);
  expect(short.bytes).toEqual(raw);
  expect(short.metadata.conversion_limits).toEqual([
    {
      parameter: "artifact_limits.expanded_bytes",
      effective: jpeg.length - 1,
      required_at_least: jpeg.length,
    },
  ]);
  const exact = firstImage(movie, jpeg.length);
  expect(exact.bytes).toEqual(jpeg);
  expect(exact.metadata).toMatchObject({
    conversion: "jpeg",
    normalized_removed_markers_offset: movie.indexOf(raw) + 4,
  });
});

it("skips leading stray JPEG markers in SWF 9", () => {
  const { jpeg } = embeddedImages();
  const { movie, image } = imageOf(
    9,
    swfTag(21, Buffer.concat([Buffer.of(22, 0), STRAY_MARKERS, jpeg])),
  );
  expect(image.bytes.equals(jpeg)).toBe(true);
  expect(image.metadata.normalized_payload_offset).toBe(movie.indexOf(jpeg));
  expect(image.metadata).not.toHaveProperty(
    "normalized_removed_markers_offset",
  );
});

it("does not skip stray JPEG markers before a PNG", () => {
  const { png } = embeddedImages();
  const payload = Buffer.concat([Buffer.of(22, 0), STRAY_MARKERS, png]);
  const { image } = imageOf(9, swfTag(21, payload));
  expect(image.metadata.conversion).toBe("unsupported");
  expect(image.bytes.equals(payload)).toBe(true);
});

it.each([
  "repeated",
  "after the frame header",
  "end marker alone",
  "two end markers",
])("keeps a JPEG malformed when its stray markers are %s", (problem) => {
  const { jpeg } = embeddedImages();
  const { tables, frame, scan } = jpegSegments(jpeg);
  const image =
    problem === "repeated"
      ? withStrayMarkers(jpeg, tables, frame)
      : problem === "after the frame header"
        ? withStrayMarkers(jpeg, scan)
        : Buffer.concat([
            jpeg.subarray(0, tables),
            STRAY_MARKERS.subarray(0, 2),
            problem === "two end markers"
              ? STRAY_MARKERS.subarray(0, 2)
              : Buffer.alloc(0),
            jpeg.subarray(tables),
          ]);
  const payload = Buffer.concat([Buffer.of(22, 0), image]);
  const result = imageOf(9, swfTag(21, payload)).image;
  expect(result.metadata.conversion).toBe("malformed");
  expect(result.bytes.equals(payload)).toBe(true);
});

it("keeps a standalone JPEG after the legacy end and start markers", () => {
  const { jpeg } = embeddedImages();
  const tag = swfTag(
    21,
    Buffer.concat([Buffer.of(22, 0, 255, 217, 255, 216), jpeg]),
  );
  const bytes = swfMovie([tag]);
  bytes[3] = 7;
  const result = decode(bytes);
  if (!result.ok) throw new Error(result.error.message);
  const { metadata, bytes: content } = result.value.images[0]!;
  expect(content.equals(jpeg)).toBe(true);
  expect(metadata.normalized_payload_offset).toBe(
    TAGS_OFFSET + tag.length - jpeg.length,
  );
  const declaration = formatMetadataDeclaration(metadata);
  expect(declaration).toEqual(
    formatMetadataDeclaration({
      ...metadata,
      normalized_tag_offset: 99,
      normalized_payload_offset: 105,
    }),
  );
  expect(declaration).not.toEqual(
    formatMetadataDeclaration({ ...metadata, character_id: 88 }),
  );
});

it("accepts a GIF with only a local color table", () => {
  const local = Buffer.from(
    "474946383961030002007700002c0000000003000200800000000000000202845f003b",
    "hex",
  );
  const result = decode(
    swfMovie([swfTag(21, Buffer.concat([Buffer.of(52, 0), local]))]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.images[0]?.metadata).toMatchObject({
    conversion: "embedded",
    image_format: "gif",
    width: 3,
    height: 2,
  });
  expect(result.value.images[0]?.bytes.equals(local)).toBe(true);
});

it("keeps a GIF trailer separate from the declared global color table", () => {
  const { gif } = embeddedImages();
  const id = Buffer.of(51, 0);
  const missing = Buffer.from("474946383961030002008000003b", "hex");
  const trailerInTable = Buffer.concat([gif.subarray(0, 18), Buffer.of(0x3b)]);
  const oversized = Buffer.from(gif);
  oversized[10] = 0xf7;
  const bad = [missing, trailerInTable, oversized].map((image) =>
    Buffer.concat([id, image]),
  );
  const result = decode(swfMovie(bad.map((b) => swfTag(21, b))));
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.images).toHaveLength(bad.length);
  for (const [index, entry] of result.value.images.entries()) {
    expect(entry.metadata).toMatchObject({
      conversion: "malformed",
      image_format: null,
    });
    expect(entry.bytes.equals(bad[index]!)).toBe(true);
  }
});

it("keeps malformed or unknown image records and subsequent scripts intact", () => {
  const { jpeg, png, gif } = embeddedImages();
  const size = Buffer.from(jpeg);
  size.writeUInt16BE(0xffff, 4);
  const id = Buffer.of(12, 0);
  const bad = [
    Buffer.of(12),
    Buffer.concat([Buffer.of(0, 0), jpeg]),
    Buffer.concat([id, Buffer.of(1, 2, 3)]),
    ...[
      size,
      jpeg.subarray(0, -1),
      png.subarray(0, -1),
      gif.subarray(0, -1),
    ].map((buffer) => Buffer.concat([id, buffer])),
  ];
  const result = decode(
    swfMovie([...bad.map((b) => swfTag(21, b)), swfTag(12, Buffer.of(7, 0))]),
  );
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.images.map((i) => i.metadata.conversion)).toEqual([
    "malformed",
    "malformed",
    "unsupported",
    "malformed",
    "malformed",
    "malformed",
    "malformed",
  ]);
  for (const [i, { bytes, metadata }] of result.value.images.entries()) {
    expect(bytes.equals(bad[i]!)).toBe(true);
    expect(metadata.image_format).toBeNull();
  }
  expect(result.value.scripts[0]?.metadata.reconstruction).toMatchObject({
    source: "stop();",
  });
});

it("leaves compressed image data byte-for-byte even with no expansion allowance", () => {
  const { png } = embeddedImages();
  const file = swfMovie([swfTag(21, Buffer.concat([Buffer.of(8, 0), png]))]);
  const result = decode(file, file.length, 0);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.images[0]?.bytes.equals(png)).toBe(true);
});

it.each([
  [2, 255, [0xff]],
  [22, 254, [0xfe]],
  [22, 255, [0xff, 0xff, 0]],
  [22, 256, [0xff, 0, 1]],
] as const)(
  "uses the last fill and stroke of shape tag %i with %i styles",
  (code, count, encodedCount) => {
    const result = decode(
      swfMovie([lastStyleShape(code, count, encodedCount)]),
    );
    if (!result.ok) throw new Error(result.error.message);
    const shape = result.value.shapes[0]!;
    expect(shape.metadata.conversion).toBe("svg");
    const svg = shape.bytes.toString();
    expect(svg).toContain('fill="#1464b4"');
    expect(svg).toContain('stroke="#321428"');
  },
);

it.each([2, 22, 32, 83] as const)(
  "exports solid fills and round strokes for shape tag %i",
  (code) => {
    const result = decode(
      swfMovie([swfShape(code, { stroke: true, rule: 4 })]),
    );
    if (!result.ok) throw new Error(result.error.message);
    const entry = result.value.shapes[0]!;
    expect(entry.metadata).toMatchObject({
      kind: "swf-shape",
      character_id: 41,
      tag_code: code,
      conversion: "svg",
    });
    const svg = entry.bytes.toString();
    expect(svg).toContain('width="52" height="32" viewBox="-20 -20 1040 640"');
    expect(svg).toContain('fill="#1464b4"');
    expect(svg).toContain('stroke="#321428"');
    expect(svg).toContain('stroke-width="40"');
    expect(svg).toContain("M0 0L1000 0L1000 600L0 600L0 0Z");
    expect(svg.includes("opacity=")).toBe(code === 32 || code === 83);
    expect(svg).toContain(
      code === 83 ? 'fill-rule="nonzero"' : 'fill-rule="evenodd"',
    );
  },
);

it.each([
  [[0x50, 0x01], "butt", "bevel", undefined],
  [[0xa0, 0x02, 128, 3], "square", "miter", 3.5],
  [[0x00, 0x04], "round", "round", undefined],
] as const)(
  "keeps line joins, caps and closure for stroke %#",
  (style, cap, join, miter) => {
    const parsed = decode(
      swfMovie([swfShape(83, { stroke: true, lineStyle: Buffer.from(style) })]),
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    const { metadata, bytes } = parsed.value.shapes[0]!;
    expect(metadata.conversion).toBe("svg");
    const path = bytes
      .toString()
      .split("\n")
      .find((line) => line.includes('stroke-width="40"'))!;
    expect(path).toContain(`stroke-linecap="${cap}"`);
    expect(path).toContain(`stroke-linejoin="${join}"`);
    if (miter) expect(path).toContain(`stroke-miterlimit="${miter}"`);
    expect(path.includes("L0 0Z")).toBe(!(style[1]! & 4));
  },
);
it.each([
  [0, "L0 0ZM0 0L300 0"],
  [4, "L0 0L300 0"],
] as const)(
  "preserves the join after returning to the start with line flags %i",
  (flags, path) => {
    const movie = swfMovie([
      swfShape(83, {
        stroke: true,
        strokeTail: true,
        lineStyle: Buffer.of(0, flags),
      }),
    ]);
    const parsed = decode(movie);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const svg = parsed.value.shapes[0]!.bytes.toString();
    expect(svg).toContain('d="M0 0L1000 0L1000 600L0 600' + path + '"');
  },
);

it("keeps non-scaling stroke widths in screen pixels", () => {
  const parsed = decode(
    swfMovie([swfShape(83, { stroke: true, lineStyle: Buffer.of(6, 0) })]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.shapes[0]!.bytes.toString()).toContain(
    'stroke-width="2" vector-effect="non-scaling-stroke"',
  );
});
const strokeGradient = Buffer.of(
  0x08,
  0,
  0x10,
  0,
  2,
  0,
  255,
  0,
  0,
  255,
  255,
  0,
  0,
  255,
  128,
);

it("uses the stroke gradient without changing the solid fill", () => {
  const parsed = decode(
    swfMovie([
      swfShape(83, {
        stroke: true,
        lineStyle: strokeGradient,
        linePaint: true,
      }),
    ]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  const svg = parsed.value.shapes[0]!.bytes.toString();
  expect(svg).toContain('fill="#1464b4"');
  expect(svg).toContain('<linearGradient id="stroke1"');
  expect(svg).toContain('stroke="url(#stroke1)"');
  expect(svg).toContain('gradientTransform="matrix(1 0 0 1 0 0)"');
});

it("charges no SVG bytes for an unused gradient stroke", () => {
  const options = { stroke: true, drawStroke: false };
  const plain = decode(swfMovie([swfShape(83, options)]));
  if (!plain.ok) throw new Error(plain.error.message);
  const expected = plain.value.shapes[0]!.bytes;
  const movie = swfMovie([
    swfShape(83, { ...options, lineStyle: strokeGradient, linePaint: true }),
  ]);
  const result = decode(movie, movie.length, expected.length);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.shapes[0]?.metadata.conversion).toBe("svg");
  expect(result.value.shapes[0]?.bytes.equals(expected)).toBe(true);
});

it.each([
  [0xc0, 0, "malformed"],
  [0x30, 0, "malformed"],
  [0, 0x08, "malformed"],
  [0, 3, "malformed"],
  [0x40, 2, "unsupported"],
  [0x04, 0, "unsupported"],
  [0x02, 0, "unsupported"],
  [0x01, 0, "unsupported"],
] as const)("leaves the original stroke style available %#", (a, b, status) => {
  const shape = swfShape(83, { stroke: true, lineStyle: Buffer.of(a, b) });
  const parsed = decode(swfMovie([shape]));
  if (!parsed.ok) throw new Error(parsed.error.message);
  const entry = parsed.value.shapes[0]!;
  expect(entry.metadata.conversion).toBe(status);
  expect(entry.bytes.equals(shape.subarray(2))).toBe(true);
});

it("reverses left-hand fills and preserves the quadratic control point", () => {
  const result = decode(
    swfMovie([swfShape(32, { reverse: true, curved: true })]),
  );
  if (!result.ok) throw new Error(result.error.message);
  const svg = result.value.shapes[0]!.bytes.toString();
  expect(svg).toContain('viewBox="0 -50 1000 650"');
  expect(svg).toContain("Q500 -100 0 0");
});

it("keeps the stroke around a curve outside the DefineShape4 edge bounds", () => {
  const parsed = decode(
    swfMovie([swfShape(83, { stroke: true, curved: true })]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.shapes[0]!.bytes.toString()).toContain(
    'viewBox="-20 -70 1040 690"',
  );
});

it.each([2, 22, 32, 83] as const)(
  "exports two transformed gradient stops in shape tag %i",
  (code) => {
    const parsed = decode(
      swfMovie([gradientShape(code, 0x10, { rotate: true })]),
    );
    if (!parsed.ok) throw new Error(parsed.error.message);
    const { metadata, bytes } = parsed.value.shapes[0]!;
    expect(metadata.conversion).toBe("svg");
    const svg = bytes.toString();
    expect(svg).toContain('<linearGradient id="fill1"');
    expect(svg).toContain('x1="-16384" y1="0" x2="16384" y2="0"');
    expect(svg).toContain('gradientUnits="userSpaceOnUse"');
    expect(svg).toContain(
      'gradientTransform="matrix(0.030517578125 0.015625 -0.015625 0.018310546875 500 300)"',
    );
    expect(svg).toContain('<stop offset="0" stop-color="#ff1400"');
    expect(svg).toContain('<stop offset="1" stop-color="#0050ff"');
    expect(svg.includes('stop-opacity="0.5019607843137255"')).toBe(code >= 32);
    expect(svg).toContain('<path fill="url(#fill1)"');
  },
);
it.each([
  [0x12, 0x42, 0, "reflect", "sRGB"],
  [0x13, 0x92, -128, "repeat", "linearRGB"],
] as const)(
  "keeps radial mode %i and signed focal offset",
  (fill, mode, focal, spread, rgb) => {
    const parsed = decode(swfMovie([gradientShape(83, fill, { mode, focal })]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const svg = parsed.value.shapes[0]!.bytes.toString();
    expect(svg).toContain('<radialGradient id="fill1"');
    expect(svg).toContain(`cx="0" cy="0" r="16384" fx="${focal * 64}" fy="0"`);
    expect(svg).toContain(`spreadMethod="${spread}"`);
    expect(svg).toContain(`color-interpolation="${rgb}"`);
  },
);

it.each([
  [2, 0x10, { mode: 0x42 }],
  [22, 0x12, { mode: 9 }],
  [32, 0x13, { focal: 128 }],
  [83, 0x10, { mode: 0 }],
  [83, 0x12, { mode: 0x22 }],
  [83, 0x13, { mode: 0xc2 }],
  [83, 0x13, { focal: 257 }],
  [83, 0x13, { focal: 257, unused: true }],
  [83, 0x10, { first: 100, last: 50 }],
] as const)(
  "retains invalid gradient data as raw bytes %#",
  (code, fill, options) => {
    const shape = gradientShape(code, fill, options);
    const parsed = decode(swfMovie([shape]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.shapes[0]!.metadata.conversion).toBe("malformed");
    expect(parsed.value.shapes[0]!.bytes.equals(shape.subarray(2))).toBe(true);
  },
);

it("spends SVG bytes only on gradients with visible paths", () => {
  const reference = decode(swfMovie([swfShape(83), swfShape(2)]));
  if (!reference.ok) throw new Error(reference.error.message);
  const previews = reference.value.shapes.map((shape) => shape.bytes);
  const movie = swfMovie([
    gradientShape(83, 0x10, { unused: true }),
    swfShape(2),
  ]);
  const limit = previews[0]!.length + previews[1]!.length;
  const result = decode(movie, movie.length, limit);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.shapes.map((shape) => shape.metadata.conversion)).toEqual(
    ["svg", "svg"],
  );
  expect(result.value.shapes.map((shape) => shape.bytes)).toEqual(previews);
});

it.each([22, 32, 83] as const)(
  "keeps each layer's fills below its strokes for shape tag %i",
  (code) => {
    const result = decode(swfMovie([layeredShape(code)]));
    if (!result.ok) throw new Error(result.error.message);
    const shape = result.value.shapes[0]!;
    expect(shape.metadata.conversion).toBe("svg");
    const paths = shape.bytes.toString().split("<path ").slice(1);
    expect(paths).toHaveLength(4);
    expect(paths[0]).toContain('fill="#ff0000"');
    expect(paths[1]).toContain('stroke="#101820"');
    expect(paths[2]).toContain('fill="#008000"');
    expect(paths[2]).toContain("L500 0");
    expect(paths[3]).toContain('fill="#0000ff"');
    expect(paths[3]).toContain("M500 0");
  },
);
it("remaps the active style index and keeps gradient IDs distinct across layers", () => {
  const result = decode(
    swfMovie([layeredShape(32, { gradients: true, retain: true })]),
  );
  if (!result.ok) throw new Error(result.error.message);
  const svg = result.value.shapes[0]!.bytes.toString();
  expect(svg.match(/id="fill\d+"/g)).toEqual([
    'id="fill1"',
    'id="fill2"',
    'id="fill3"',
  ]);
  expect(svg.match(/url\(#fill\d+\)/g)).toEqual([
    "url(#fill1)",
    "url(#fill2)",
    "url(#fill3)",
  ]);
});
it.each([false, true])(
  "draws both gradient strokes above their own fills with retained styles %s",
  (retain) => {
    const result = decode(
      swfMovie([layeredShape(83, { gradients: true, strokes: true, retain })]),
    );
    if (!result.ok) throw new Error(result.error.message);
    const shape = result.value.shapes[0]!;
    expect(shape.metadata.conversion).toBe("svg");
    const svg = shape.bytes.toString();
    expect(svg.match(/id="stroke\d+"/g)).toEqual([
      'id="stroke1"',
      'id="stroke2"',
    ]);
    expect(svg.match(/url\(#(?:fill|stroke)\d+\)/g)).toEqual([
      "url(#fill1)",
      "url(#stroke1)",
      "url(#fill2)",
      "url(#fill3)",
      "url(#stroke2)",
    ]);
    expect(svg).toContain('stroke="url(#stroke1)" stroke-width="40"');
    expect(svg).toContain('stroke="url(#stroke2)" stroke-width="60"');
  },
);

it.each([
  [2, {}, "unsupported"],
  [22, { invalid: true }, "malformed"],
  [32, { cut: true }, "malformed"],
] as const)(
  "keeps raw bytes for invalid style replacement %#",
  (code, options, reason) => {
    const tag = layeredShape(code, options);
    const result = decode(swfMovie([tag]));
    if (!result.ok) throw new Error(result.error.message);
    const shape = result.value.shapes[0]!;
    expect(shape.metadata.conversion).toBe(reason);
    expect(
      shape.bytes.equals(
        tag.subarray((tag.readUInt16LE(0) & 63) === 63 ? 6 : 2),
      ),
    ).toBe(true);
  },
);
it("restores the output allowance if the second drawing layer does not fit", () => {
  const movie = swfMovie([layeredShape(32), swfShape(32)]);
  const ref = decode(movie);
  if (!ref.ok) throw new Error(ref.error.message);
  const allowance = ref.value.shapes[0]!.bytes.length - 1;
  const result = decode(movie, movie.length, allowance);
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.shapes.map((s) => s.metadata.conversion)).toEqual([
    "limited",
    "svg",
  ]);
});

it("leaves the SVG allowance intact when gradient stops do not fit", () => {
  const tags = [gradientShape(83, 0x10), swfShape(2)];
  const movie = swfMovie(tags);
  const reference = decode(movie);
  if (!reference.ok) throw new Error(reference.error.message);
  const allowance = reference.value.shapes[1]!.bytes.length;
  const parsed = decode(movie, movie.length, allowance);
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.shapes.map((s) => s.metadata.conversion)).toEqual([
    "limited",
    "svg",
  ]);
  expect(parsed.value.shapes[1]!.bytes.length).toBe(allowance);
});

it("preserves the complete tag payload when a vector preview is unavailable", () => {
  const unsupported = swfShape(32, { fill: 0x40 });
  const data = swfMovie([
    unsupported,
    swfShape(22, { open: true }),
    swfTag(2, Buffer.of(1)),
    swfShape(32),
  ]);
  const result = decode(data);
  if (!result.ok) throw new Error(result.error.message);
  const shapes = result.value.shapes;
  expect(shapes.map((s) => s.metadata.conversion)).toEqual([
    "unsupported",
    "malformed",
    "malformed",
    "svg",
  ]);
  expect(shapes[0]?.bytes.equals(unsupported.subarray(2))).toBe(true);
  expect(shapes[2]?.metadata.character_id).toBeNull();
  const limited = decode(data, data.length, 15);
  if (!limited.ok) throw new Error(limited.error.message);
  expect(limited.value.shapes[3]?.metadata).toMatchObject({
    conversion: "limited",
    conversion_limits: [
      { parameter: "artifact_limits.expanded_bytes", effective: 15 },
    ],
  });
});

it("identifies the exhausted shape work allowance without discarding the tag", () => {
  const tag = swfShape(32);
  const data = swfMovie([tag]);
  const result = decode(data, data.length, undefined, {
    ...DEFAULT_SWF_READER_LIMITS,
    tag_count: 3,
  });
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.shapes[0]).toMatchObject({
    metadata: {
      conversion: "limited",
      conversion_limits: [
        {
          parameter: "artifact_limits.swf.tag_count",
          effective: 3,
          required_at_least: 4,
        },
      ],
    },
    bytes: tag.subarray(2),
  });
});

it("reports both media controls when neither can fit the SVG", () => {
  const data = swfMovie([swfShape(32)]);
  const parsed = decode(data, data.length, data.length, {
    ...DEFAULT_SWF_READER_LIMITS,
    movie_bytes: data.length,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  const controls = parsed.value.shapes[0]!.metadata.conversion_limits!;
  expect(controls.map(({ parameter }) => parameter)).toEqual([
    "artifact_limits.swf.movie_bytes",
    "artifact_limits.expanded_bytes",
  ]);
  for (const control of controls) {
    expect(control.effective).toBe(data.length);
    expect(control.required_at_least).toBeGreaterThan(data.length);
  }
});

it("counts the inflated body once when reporting the expansion required for a shape", () => {
  const tags = [swfShape(32)];
  const stored = swfMovie(tags);
  const packed = swfMovie(tags, "CWS");
  const inflated = stored.length - 8;
  const minimum = (data: Buffer, effective: number) => {
    const result = decode(data, data.length, effective);
    if (!result.ok) throw new Error(result.error.message);
    const controls = result.value.shapes[0]!.metadata.conversion_limits!;
    expect(controls).toMatchObject([
      { parameter: "artifact_limits.expanded_bytes", effective },
    ]);
    return controls[0]!.required_at_least;
  };
  expect(minimum(packed, inflated + 10)).toBe(inflated + minimum(stored, 10));
});

const pcm = (flags: number, frames: number, samples: number[], id = 1) =>
  swfTag(14, Buffer.from([id, 0, flags, frames, 0, 0, 0, ...samples]));

it.each([
  [0x00, 1, 8, 5512],
  [0x34, 1, 8, 11025],
  [0x39, 2, 8, 22050],
  [0x3f, 2, 16, 44100],
] as const)(
  "exports PCM declaration %# with frame-aligned WAV chunks",
  (flags, channels, bits, hz) => {
    const width = (bits / 8) * channels;
    const samples = Array.from(
      { length: width * 3 },
      (_, i) => (i * 137) % 256,
    );
    const parsed = decode(swfMovie([pcm(flags, 3, samples)]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const { bytes, metadata } = parsed.value.sounds[0]!;
    expect(metadata).toMatchObject({
      wave_rate_hz: hz,
      channels,
      sample_count: 3,
      sample_bits: bits,
    });
    const field = new BinaryReader(bytes, true, "wav");
    const expectedLength = 44 + samples.length + (samples.length % 2);
    expect(bytes.length).toBe(expectedLength);
    expect(bytes.toString("ascii", 0, 4)).toBe("RIFF");
    expect(field.u32(4)).toBe(expectedLength - 8);
    expect(bytes.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(field.u32(16)).toBe(16);
    expect(field.u16(20)).toBe(1);
    expect(field.u16(22)).toBe(channels);
    expect(field.u32(24)).toBe(hz);
    expect(field.u32(28)).toBe(hz * width);
    expect(field.u16(32)).toBe(width);
    expect(field.u16(34)).toBe(bits);
    expect(bytes.toString("ascii", 36, 40)).toBe("data");
    expect(field.u32(40)).toBe(samples.length);
    expect([...bytes.subarray(44, 44 + samples.length)]).toEqual(samples);
    if (samples.length % 2) expect(bytes.at(-1)).toBe(0);
  },
);

const adpcm = (frames: number, data: string, stereo = false) =>
  swfMovie([pcm(stereo ? 0x1f : 0x1e, frames, [...Buffer.from(data, "hex")])]);

it.each([
  ["0000001e", [0, 3, 13, 0, -5]],
  ["4000000fc0", [0, 1, 12, -6, -10]],
  ["80000007f8", [0, 0, 11, -19, -23]],
  ["c0000003ff00", [0, 0, 11, -54, -63]],
] as const)(
  "decodes signed ADPCM codes of width %# plus two",
  (data, samples) => {
    const parsed = decode(adpcm(5, data));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const sound = parsed.value.sounds[0]!;
    expect(sound.metadata).toMatchObject({
      wave_rate_hz: 44100,
      sound_format: 1,
    });
    const reader = new BinaryReader(sound.bytes, true, "wav");
    expect(samples.map((_, i) => reader.i16(44 + 2 * i))).toEqual(samples);
  },
);

it("saturates independent left and right predictors", () => {
  const parsed = decode(adpcm(2, "9fffbf8001fdfc", true));
  if (!parsed.ok) throw new Error(parsed.error.message);
  const reader = new BinaryReader(parsed.value.sounds[0]!.bytes, true, "wav");
  expect([44, 46, 48, 50].map((i) => reader.i16(i))).toEqual([
    32766, -32767, 32767, -32768,
  ]);
});

it("resets the predictor and step index at a 4096-sample packet boundary", () => {
  const payload = Buffer.alloc(2054);
  payload[0] = 0x80;
  payload[2050] = 0x70;
  payload[2051] = 0x04;
  payload[2052] = 0x04;
  const parsed = decode(
    swfMovie([
      swfTag(14, Buffer.concat([Buffer.of(1, 0, 0x1e, 2, 16, 0, 0), payload])),
    ]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  const reader = new BinaryReader(parsed.value.sounds[0]!.bytes, true, "wav");
  expect(reader.i16(44 + 2 * 4095)).toBe(11);
  expect(reader.i16(44 + 2 * 4096)).toBe(64);
  expect(reader.i16(44 + 2 * 4097)).toBe(68);
});

it.each(["", "8000", "80000007", "80000007f800"])(
  "preserves a non-matching ADPCM record %#",
  (data) => {
    const parsed = decode(adpcm(5, data));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const sound = parsed.value.sounds[0]!;
    expect(sound.metadata).not.toHaveProperty("wave_rate_hz");
    expect(sound.bytes.toString("hex")).toBe(data);
  },
);

it("checks the decoded buffer length before allocating the WAV", () => {
  const movie = adpcm(5, "0000001e");
  const parsed = decode(movie, movie.length, 53);
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.sounds[0]?.bytes.toString("hex")).toBe("0000001e");
  expect(parsed.value.sounds[0]?.metadata.conversion_limits).toEqual([
    {
      parameter: "artifact_limits.expanded_bytes",
      effective: 53,
      required_at_least: 54,
    },
  ]);
});

it("identifies both limits before falling back to the unconverted sound", () => {
  const movie = swfMovie([pcm(0x30, 3, [0, 128, 255])]);
  const parsed = decode(movie, movie.length, 47, {
    ...DEFAULT_SWF_READER_LIMITS,
    movie_bytes: movie.length,
  });
  if (!parsed.ok) throw new Error(parsed.error.message);
  expect(parsed.value.sounds[0]).toMatchObject({
    bytes: Buffer.from([0, 128, 255]),
    metadata: {
      conversion_limits: [
        {
          parameter: "artifact_limits.swf.movie_bytes",
          effective: movie.length,
          required_at_least: 48,
        },
        {
          parameter: "artifact_limits.expanded_bytes",
          effective: 47,
          required_at_least: 48,
        },
      ],
    },
  });
  const exact = decode(movie, movie.length, 48, {
    ...DEFAULT_SWF_READER_LIMITS,
    movie_bytes: 48,
  });
  if (!exact.ok) throw new Error(exact.error.message);
  expect(exact.value.sounds[0]?.bytes.length).toBe(48);
  expect(exact.value.sounds[0]?.metadata).not.toHaveProperty(
    "conversion_limits",
  );
});

it("keeps platform-dependent, incomplete and excess PCM as raw data", () => {
  const parsed = decode(
    swfMovie([
      pcm(0x0e, 1, [9, 1]),
      pcm(0x3f, 1, [9, 1], 2),
      pcm(0x30, 1, [9, 1], 3),
    ]),
  );
  if (!parsed.ok) throw new Error(parsed.error.message);
  for (const { metadata, bytes } of parsed.value.sounds) {
    expect(metadata).not.toHaveProperty("wave_rate_hz");
    expect(metadata).not.toHaveProperty("conversion_limits");
    expect([...bytes]).toEqual([9, 1]);
  }
});

it.each(["FWS", "CWS"] as const)(
  "shares the %s expansion allowance between sounds",
  (signature) => {
    const tags = [pcm(0x30, 1, [15]), pcm(0x30, 1, [16], 2)];
    const movie = swfMovie(tags, signature);
    const headerCharge = signature === "CWS" ? swfMovie(tags).length - 8 : 0;
    const parsed = decode(movie, movie.length, headerCharge + 46);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(parsed.value.sounds.map((s) => s.bytes.length)).toEqual([46, 1]);
    expect(parsed.value.sounds[1]?.metadata).not.toHaveProperty("wave_rate_hz");
    expect(parsed.value.sounds[0]?.metadata).not.toHaveProperty(
      "conversion_limits",
    );
    expect(parsed.value.sounds[1]?.metadata.conversion_limits).toEqual([
      {
        parameter: "artifact_limits.expanded_bytes",
        effective: headerCharge + 46,
        required_at_least: headerCharge + 92,
      },
    ]);
  },
);

it("keeps the original sound data and compares its declarations separately from its location", () => {
  const bytes = Buffer.from([0x1d, 0x46]);
  const decoded = decode(
    swfMovie([
      swfTag(
        14,
        Buffer.concat([
          Buffer.from([2, 0, 0x6e, 0xff, 0xff, 0xff, 0xff]),
          bytes,
        ]),
      ),
    ]),
  );
  if (!decoded.ok) throw new Error(decoded.error.message);
  const [sound] = decoded.value.sounds;
  expect(sound?.bytes.equals(bytes)).toBe(true);
  const metadata = sound!.metadata;
  expect(metadata).toMatchObject({
    sound_format: 6,
    sample_count: 0xffff_ffff,
    channels: 1,
    sample_bits: 16,
    normalized_payload_offset: 25,
    seek_samples: null,
  });
  const declaration = formatMetadataDeclaration(metadata);
  expect(declaration).toEqual(
    formatMetadataDeclaration({
      ...metadata,
      normalized_tag_offset: 26,
      normalized_payload_offset: 35,
    }),
  );
  expect(declaration).not.toEqual(
    formatMetadataDeclaration({ ...metadata, sample_count: 1 }),
  );
});

describe("SWF decoding at the edges", () => {
  it.for([
    { bits: 0, twips: [0, 0, 0, 0] },
    { bits: 1, twips: [-1, 0, 0, -1] },
    { bits: 16, twips: [-32_768, 32_767, -1, 1] },
    { bits: 31, twips: [-(2 ** 30), 2 ** 30 - 1, -123_456_789, 987_654_321] },
  ] as const)(
    "decodes a $bits-bit signed stage rectangle",
    ({ bits, twips }) => {
      const result = decode(withStage(bits, twips));
      if (!result.ok) throw new Error(result.error.message);
      const [x_min, x_max, y_min, y_max] = twips;
      expect(result.value.metadata).toMatchObject({
        stage_twips: { x_min, x_max, y_min, y_max },
        frame_rate: 24.5,
        frame_count: 1,
      });
    },
  );

  it.each(["FWS", "CWS"])(
    "isolates script ranges in %s without interpreting their names as paths",
    (signature) => {
      const actions = Buffer.from([7, 0]);
      const abc = Buffer.from([16, 0, 46, 0]);
      const tags = [
        swfTag(12, actions),
        swfTag(59, Buffer.from([0x34, 0x12, 7, 0])),
        swfTag(72, abc),
        swfTag(82, Buffer.concat([Buffer.from("\x01\0\0\0../Ω\0"), abc])),
      ];
      const normalized = swfMovie(tags);
      const result = decode(swfMovie(tags, signature));
      if (!result.ok) throw new Error(result.error.message);
      const scripts = result.value.scripts;
      expect(
        scripts.map(({ bytes }) => Buffer.from(bytes).toString("hex")),
      ).toEqual(["0700", "0700", "10002e00", "10002e00"]);
      expect(scripts.map(({ metadata }) => metadata)).toMatchObject([
        { tag_code: 12, normalized_payload_offset: 18 },
        { tag_code: 59, init_sprite_id: 0x1234, normalized_payload_offset: 24 },
        { tag_code: 72, abc_name: null, abc_flags: null },
        {
          tag_code: 82,
          abc_name: "../Ω",
          abc_flags: 1,
          normalized_payload_offset: normalized.lastIndexOf(abc),
        },
      ]);
    },
  );

  it.each([
    swfTag(59, Buffer.from([1])),
    swfTag(82, Buffer.alloc(4)),
    swfTag(82, Buffer.from([0, 0, 0, 0, 0xff, 0])),
    swfTag(82, Buffer.from([0, 0, 0, 0, 65])),
  ])(
    "refuses incomplete script framing without reading into the next tag",
    (tag) => {
      expect(outcome(decode(swfMovie([tag, swfTag(1)])))).toEqual({
        ok: false,
        error: malformed,
      });
    },
  );

  it("reconstructs a constant pool, variable, expression and trace from initializer bytecode", () => {
    const actions = Buffer.from([
      0x88, 4, 0, 1, 0, 120, 0, 0x96, 12, 0, 8, 0, 7, 2, 0, 0, 0, 7, 3, 0, 0, 0,
      0x47, 0x3c, 0x96, 2, 0, 8, 0, 0x1c, 0x26, 0x07, 0,
    ]);
    const result = decode(
      swfMovie(
        [swfTag(59, Buffer.concat([Buffer.from([1, 0]), actions]))],
        "CWS",
      ),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts[0]?.metadata.reconstruction).toEqual({
      status: "inferred",
      source: "var x = (2 + 3);\ntrace(x);\nstop();",
    });
    expect(Buffer.from(result.value.scripts[0]!.bytes).equals(actions)).toBe(
      true,
    );
  });

  it.each([
    [[7, 0x99, 2, 0, 0, 0, 0], "unsupported", 1],
    [[0x26, 0], "malformed", 0],
    [[0x96, 2, 0, 8, 1, 0], "malformed", 0],
    [[0x96, 2, 0, 0, 65, 0], "malformed", 0],
    [[0x07], "malformed", 1],
    [[0, 0x06], "malformed", 0],
  ] as const)(
    "keeps raw bytes but withholds partial source for %j",
    (input, status, offset) => {
      const bytes = Buffer.from(input);
      const result = decode(swfMovie([swfTag(12, bytes)]));
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.scripts[0]?.metadata.reconstruction).toEqual({
        status,
        offset,
      });
      expect(Buffer.from(result.value.scripts[0]!.bytes).equals(bytes)).toBe(
        true,
      );
    },
  );

  it("reads word-swapped AVM1 doubles without rounding to single precision", () => {
    const bytes = Buffer.from([
      0x96, 9, 0, 6, 0, 0, 0xf8, 0x3f, 0, 0, 0, 0, 0x26, 0,
    ]);
    const result = decode(swfMovie([swfTag(12, bytes)]));
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts[0]?.metadata.reconstruction).toEqual({
      status: "inferred",
      source: "trace(1.5);",
    });
  });

  it("adds AMF packet metadata without changing the extracted binary data", () => {
    const packet = Buffer.from(
      "00000000000100034f757400022f31000000050200026f6b",
      "hex",
    );
    const result = decode(swfMovie([swfBinaryData(7, packet)], "CWS"));
    if (!result.ok) throw new Error(result.error.message);
    const entry = result.value.binaryData[0]!;
    expect(packet.equals(entry.bytes)).toBe(true);
    expect(entry.metadata).toMatchObject({
      kind: "swf-binary-data",
      character_id: 7,
      amf: {
        version: 0,
        headers: [],
        messages: [
          {
            target_uri: "Out",
            response_uri: "/1",
            values: [{ parent: null, key: null, kind: "string", value: "ok" }],
          },
        ],
      },
    });
  });

  it("merges a character's names across SymbolClass tags", () => {
    const result = decode(
      swfMovie([
        swfBinaryData(9, Buffer.from("data")),
        swfTag(SYMBOL_CLASS, Buffer.from("\x01\0\x09\0Example.Child\0")),
        swfTag(SYMBOL_CLASS, Buffer.from("\x01\0\x09\0Example.Ω\0")),
      ]),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.binaryData[0]?.metadata.symbol_names).toEqual([
      "Example.Child",
      "Example.Ω",
    ]);
  });

  it("admits a compressed body at exactly expanded_bytes and refuses one less", () => {
    const body = FWS.length - 8;
    expect(decode(CWS, CWS.length, body).ok).toBe(true);
    expect(outcome(decode(CWS, CWS.length, body - 1))).toEqual({
      ok: false,
      error: {
        kind: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective: body - 1,
          required: body,
          unit: "bytes",
        },
        boundary: "memory",
      },
    });
  });
});

describe("AVM1 button handlers", () => {
  const character = [1, 9, 0, 1, 0, 0];
  const button2 = (...actions: number[]) =>
    swfTag(34, Buffer.from([1, 0, 0, 10, 0, ...character, 0, 0, ...actions]));
  it.each([
    [3, 0, "on (rollOver, rollOut)"],
    [0, 0, undefined],
    [8, 7, undefined],
    [0x100, 0, undefined],
    [0x81, 0, undefined],
    [0, 1, 'on (keyPress "<Left>")'],
    [0, 19, 'on (keyPress "<Escape>")'],
    [0, 65, 'on (keyPress "A")'],
    [0, 34, 'on (keyPress "\\"")'],
    [4, 92, 'on (press, keyPress "\\\\")'],
    [0, 127, undefined],
  ] as const)(
    "renders only complete button conditions %i and key %i",
    (bits, key, expected) => {
      const flags = bits | (key << 9);
      const result = decode(
        swfMovie([button2(0, 0, flags & 255, flags >> 8, 7, 0)]),
      );
      if (!result.ok) throw new Error(result.error.message);
      const metadata = result.value.scripts[0]!.metadata;
      expect(metadata).toMatchObject({
        button: { conditions: flags },
        reconstruction: { source: "stop();" },
      });
      expect(metadata.handler_header).toBe(expected);
      const declaration = formatMetadataDeclaration(metadata);
      expect(declaration).toMatchObject({ facts: { button: metadata.button } });
      expect(declaration).toEqual(
        formatMetadataDeclaration({
          ...metadata,
          handler_header: "different presentation",
        }),
      );
    },
  );

  it("gives all action bodies priority when only one header fits", () => {
    const bytes = swfMovie([button2(5, 0, 4, 0, 0, 0, 0, 8, 0, 7, 0)]);
    const decoder = createSwfDecoder(bytes.length, {
      ...DEFAULT_SWF_READER_LIMITS,
      symbol_bytes: 3 + "stop();\n".length + "on (press)".length,
    });
    if (!decoder.ok) throw new Error(decoder.error.message);
    expect(decoder.value.write(bytes).ok).toBe(true);
    const result = decoder.value.finish();
    if (!result.ok || !("scripts" in result.value))
      throw new Error("Missing action lists");
    const [first, second] = result.value.scripts;
    expect(first?.metadata.handler_header).toBe("on (press)");
    expect(second?.metadata.reconstruction).toEqual({
      status: "inferred",
      source: "stop();",
    });
    expect(second?.metadata).not.toHaveProperty("handler_header");
  });

  it.each(["FWS", "CWS"])(
    "keeps the tag offset and individual handler bytes in %s",
    (signature) => {
      const tags = [
        swfTag(7, Buffer.from([5, 0, ...character, 0, 7, 0])),
        button2(6, 0, 4, 0, 6, 0, 0, 0, 8, 26, 7, 0),
      ];
      const normalized = swfMovie(tags);
      const movie = decode(swfMovie(tags, signature));
      if (!movie.ok) throw new Error(movie.error.message);
      const scripts = movie.value.scripts;
      expect(scripts.map((row) => row.metadata)).toMatchObject([
        {
          tag_code: 7,
          handler_header: "on (release)",
          button: {
            character_id: 5,
            conditions: null,
            key_code: null,
            events: ["release"],
          },
          reconstruction: { source: "stop();" },
        },
        {
          tag_code: 34,
          handler_header: "on (press)",
          button: {
            character_id: 1,
            conditions: 4,
            key_code: null,
            events: ["press"],
          },
          reconstruction: { source: "play();" },
        },
        {
          tag_code: 34,
          handler_header: 'on (release, keyPress "<Enter>")',
          button: {
            character_id: 1,
            conditions: 6664,
            key_code: 13,
            events: ["release"],
          },
          reconstruction: { source: "stop();" },
        },
      ]);
      expect(scripts[1]!.metadata.normalized_tag_offset).toBe(
        scripts[2]!.metadata.normalized_tag_offset,
      );
      for (const script of scripts) {
        const start = script.metadata.normalized_payload_offset;
        expect(normalized.subarray(start, start + 2).equals(script.bytes)).toBe(
          true,
        );
      }
    },
  );
  it("compares button conditions even when handlers share their bytecode", () => {
    const result = decode(
      swfMovie([button2(6, 0, 4, 0, 7, 0, 0, 0, 8, 0, 7, 0)]),
    );
    if (!result.ok) throw new Error(result.error.message);
    const [press, release] = result.value.scripts;
    expect(Buffer.from(press!.bytes).equals(release!.bytes)).toBe(true);
    expect(formatMetadataDeclaration(press!.metadata)).not.toEqual(
      formatMetadataDeclaration(release!.metadata),
    );
  });
  it("skips scale and rotate matrix bits before a legacy handler", () => {
    const bytes = Buffer.from([1, 0, 1, 2, 0, 1, 0, 0x84, 0x84, 0, 0, 6, 0]);
    const result = decode(swfMovie([swfTag(7, bytes)]));
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts[0]?.metadata.reconstruction).toEqual({
      status: "inferred",
      source: "play();",
    });
  });
  it("does not turn a button with no actions into a script", () => {
    const result = decode(
      swfMovie([swfTag(34, Buffer.from([2, 0, 0, 0, 0, ...character, 0, 0]))]),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.scripts).toEqual([]);
  });
  it.each([
    swfTag(7, Buffer.from([1, 0, 1, 2, 0, 1, 0, 0xff])),
    swfTag(7, Buffer.from([1, 0, 1, 2])),
    swfTag(34, Buffer.from([1, 0, 0, 6, 0, 0])),
    button2(1, 0, 8, 0, 6, 0),
    button2(9, 0, 8, 0, 6, 0),
    button2(6, 0, 8, 0, 6, 0),
    button2(0, 0, 8, 0),
  ])("rejects inconsistent button framing %#", (tag) => {
    expect(outcome(decode(swfMovie([tag])))).toEqual({
      ok: false,
      error: malformed,
    });
  });
  it("caps the number of action ranges independently of the number of tags", () => {
    const bytes = swfMovie([
      button2(5, 0, 4, 0, 0, 5, 0, 8, 0, 0, 0, 0, 4, 0, 0),
    ]);
    const decoder = createSwfDecoder(bytes.length, {
      ...DEFAULT_SWF_READER_LIMITS,
      tag_count: 2,
    });
    if (!decoder.ok) throw new Error(decoder.error.message);
    expect(decoder.value.write(bytes).ok).toBe(true);
    expect(decoder.value.finish()).toMatchObject({
      ok: false,
      error: {
        kind: "limit",
        readerLimit: { parameter: "artifact_limits.swf.tag_count" },
      },
    });
  });
});

describe("SWF streaming decoder", () => {
  const limits = (movie_bytes: number): SwfReaderLimits => ({
    ...DEFAULT_SWF_READER_LIMITS,
    movie_bytes,
  });

  it("decodes the same movie wherever the input is split", () => {
    const bytes = swfMovie([swfBinaryData(1, Buffer.from("chunked"))], "CWS");
    const whole = decode(bytes);
    if (!whole.ok) throw new Error(whole.error.message);
    for (let split = 0; split <= bytes.length; split += 1) {
      const decoder = createSwfDecoder(bytes.length, DEFAULT_SWF_READER_LIMITS);
      if (!decoder.ok) throw new Error(decoder.error.message);
      expect(decoder.value.write(bytes.subarray(0, split)).ok).toBe(true);
      expect(decoder.value.write(bytes.subarray(split)).ok).toBe(true);
      const parts = decoder.value.finish();
      if (!parts.ok) throw new Error(parts.error.message);
      if ("lzma" in parts.value) throw new Error("Expected CWS");
      expect(parts.value.metadata).toEqual(whole.value.metadata);
      expect(parts.value.binaryData.map(({ metadata }) => metadata)).toEqual(
        whole.value.binaryData.map(({ metadata }) => metadata),
      );
    }
  });

  it("decodes only the bytes received when finished early", () => {
    expect(outcome(decode(FWS.subarray(0, 5), FWS.length))).toEqual({
      ok: false,
      error: truncated(5, 8),
    });
    expect(outcome(decode(FWS.subarray(0, -1), FWS.length))).toEqual({
      ok: false,
      error: truncated(FWS.length - 1, FWS.length),
    });
  });

  it("refuses a write past the admitted size and keeps the earlier bytes", () => {
    const decoder = createSwfDecoder(FWS.length, DEFAULT_SWF_READER_LIMITS);
    if (!decoder.ok) throw new Error(decoder.error.message);
    expect(decoder.value.write(FWS).ok).toBe(true);
    expect(outcome(decoder.value.write(Buffer.of(0)))).toEqual({
      ok: false,
      error: { kind: "limit", boundary: "file-size" },
    });
    expect(decoder.value.finish().ok).toBe(true);
  });

  it("refuses a file above movie_bytes before buffering any of it", () => {
    expect(outcome(createSwfDecoder(101, limits(100)))).toEqual({
      ok: false,
      error: {
        kind: "limit",
        readerLimit: {
          parameter: "artifact_limits.swf.movie_bytes",
          effective: 100,
          required: 101,
          unit: "bytes",
        },
        boundary: "file-size",
      },
    });
    expect(createSwfDecoder(100, limits(100)).ok).toBe(true);
  });
});

describe("embedded AVM2 bytecode", () => {
  const inspect = (bytes: Buffer) => {
    const result = decode(swfMovie([swfTag(72, bytes)]));
    if (!result.ok) throw new Error(result.error.message);
    const script = result.value.scripts[0]!;
    expect(Buffer.from(script.bytes).equals(bytes)).toBe(true);
    return script.metadata.abc;
  };

  it("distinguishes class and instance traits even when method names are stripped", () => {
    const bytes = traceAbc([0x47], {
      withClass: true,
      instanceTraits: [2, 1, 2, 0, 0, 1, 3, 0, 1],
      classTraits: [1, 1, 6, 1, 1, 0],
    });
    expect(inspect(bytes)).toMatchObject({
      classes: [
        {
          instance_traits: [
            { kind: "getter", method_index: 0, name: "trace" },
            { kind: "setter", method_index: 1 },
          ],
          class_traits: [
            { kind: "const", declared_type: "trace", method_index: null },
          ],
        },
      ],
    });
  });
  it.each([
    [1, 1, 1, 0, 3],
    [1, 1, 4, 1, 1],
    [1, 1, 65, 1, 1, 1, 0],
  ])("checks trait references %#", (...instanceTraits) => {
    expect(
      inspect(traceAbc([0x47], { withClass: true, instanceTraits })),
    ).toMatchObject({ status: "malformed" });
  });
  it("maps script and class initializers and method offsets into the original ABC", () => {
    const bytes = traceAbc([0xd0, 0x49, 0, 0x47], { withClass: true });
    expect(inspect(bytes)).toEqual({
      status: "decoded",
      major: 46,
      minor: 16,
      method_count: 3,
      methods_without_bodies: [
        { method_index: 1, name: null, parameters: [], return_type: null },
        { method_index: 2, name: null, parameters: [], return_type: null },
      ],
      script_initializers: [2],
      classes: [
        {
          name: "trace",
          kind: "class",
          is_sealed: false,
          is_final: false,
          base: null,
          interfaces: [],
          instance_initializer: 0,
          class_initializer: 1,
          instance_traits: [],
          class_traits: [],
        },
      ],
      methods: [
        {
          method_index: 0,
          name: null,
          parameters: [],
          return_type: null,
          code_offset: bytes.length - 6,
          code_bytes: 4,
          reconstruction: { status: "inferred", source: "super();" },
        },
      ],
    });
  });
  it.each([
    [[0x24, 255, 0x24, 3, 0xa0, 0x48], "return (-1 + 3);"],
    [[0xd0, 0x2c, 2, 0x61, 1, 0x47], '(this).trace = "hello";'],
    [[0x5e, 1, 0x2c, 2, 0x46, 1, 1, 0x48], 'return trace("hello");'],
    [[0x60, 1, 0x66, 1, 0x48], "return (trace).trace;"],
  ] as const)("infers straight-line instructions %j", (code, source) => {
    expect(inspect(traceAbc(code))).toMatchObject({
      methods: [{ reconstruction: { status: "inferred", source } }],
    });
  });
  it.each([
    [[0x47, 0x47], "unsupported"],
    [[0x10, 0, 0, 0, 0x47], "unsupported"],
    [[0x24, 0], "malformed"],
    [[0x24, 0, 0x24, 1, 0x24, 2, 0x47], "malformed"],
    [[0x5d, 1, 0x48], "unsupported"],
    [[0x4f, 1, 0xff, 0xff, 0xff, 0xff, 3], "malformed"],
    [[0x2c, 3, 0x48], "malformed"],
    [[0x2c, 0x80], "malformed"],
    [[0x48], "malformed"],
    [[0x2c, 0, 0x48], "malformed"],
  ] as const)("isolates method failures %j", (code, status) => {
    expect(inspect(traceAbc(code))).toMatchObject({
      status: "decoded",
      methods: [{ reconstruction: { status } }],
    });
  });
  it("withholds straight-line source in the presence of exception handlers", () => {
    expect(
      inspect(traceAbc([0x47], { exceptions: [1, 0, 1, 0, 0, 0] })),
    ).toMatchObject({
      methods: [{ reconstruction: { status: "unsupported", offset: 0 } }],
    });
    expect(
      inspect(traceAbc([0x47], { exceptions: [1, 0, 1, 1, 0, 0] })),
    ).toMatchObject({ status: "malformed" });
  });
  it("bounds constant pools, rejects trailing data and reports unknown versions", () => {
    expect(
      inspect(Buffer.from([16, 0, 46, 0, 255, 255, 255, 255, 4])),
    ).toMatchObject({ status: "malformed" });
    expect(
      inspect(Buffer.from([16, 0, 46, 0, 255, 255, 255, 255, 3])),
    ).toMatchObject({ status: "malformed" });
    expect(
      inspect(Buffer.concat([traceAbc(), Buffer.from([1])])),
    ).toMatchObject({ status: "malformed" });
    expect(inspect(Buffer.from([17, 0, 46, 0]))).toEqual({
      status: "unsupported",
      offset: 0,
    });
  });
});

const sprite = (id: number, ...tags: Buffer[]) =>
  swfTag(39, Buffer.concat([Buffer.of(id, 0, 2, 0), ...tags, swfTag(0)]));

describe("SWF sprite timelines", () => {
  it.each(["FWS", "CWS"])(
    "associates action lists with their own frame and sprite in %s",
    (signature) => {
      const actions = swfTag(12, Buffer.of(7, 0));
      const tags = [
        swfTag(1),
        sprite(
          23,
          actions,
          swfTag(1),
          swfTag(222, Buffer.alloc(64)),
          actions,
          swfTag(1),
        ),
        actions,
        sprite(24, swfTag(1), actions, swfTag(1)),
        swfTag(1),
      ];
      const normalized = swfMovie(tags);
      const result = decode(swfMovie(tags, signature));
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.metadata.top_level_tag_counts).toEqual([
        { code: 0, count: 1 },
        { code: 1, count: 2 },
        { code: 12, count: 1 },
        { code: 39, count: 2 },
      ]);
      const scripts = result.value.scripts;
      expect(scripts.map(({ metadata }) => metadata.timeline)).toEqual([
        { sprite_id: 23, frame: 1 },
        { sprite_id: 23, frame: 2 },
        { sprite_id: null, frame: 2 },
        { sprite_id: 24, frame: 2 },
      ]);
      let offset = 0;
      for (const { metadata, bytes } of scripts) {
        offset = normalized.indexOf(actions, offset);
        expect(metadata.normalized_tag_offset).toBe(offset);
        expect(metadata.normalized_payload_offset).toBe(offset + 2);
        expect(metadata.reconstruction).toEqual({
          status: "inferred",
          source: "stop();",
        });
        expect(Buffer.of(7, 0).equals(bytes)).toBe(true);
        offset += actions.length;
      }
      expect(
        new Set(
          scripts.map(({ metadata }) =>
            JSON.stringify(formatMetadataDeclaration(metadata)),
          ),
        ).size,
      ).toBe(4);
    },
  );
  it.each([
    Buffer.of(0, 0, 1, 0, 0, 0),
    Buffer.of(1, 0, 1),
    Buffer.of(1, 0, 1, 0),
    Buffer.of(1, 0, 1, 0, 0),
    Buffer.of(1, 0, 1, 0, 0, 0, 0, 0),
    Buffer.of(1, 0, 1, 0, 0x02, 3, 7),
    Buffer.of(1, 0, 1, 0, 0x3f, 3, 8, 0),
    Buffer.of(1, 0, 1, 0, 0x3f, 3, 6, 0, 0, 0, 7, 0),
    Buffer.concat([Buffer.of(1, 0, 1, 0), sprite(2), swfTag(0)]),
  ])(
    "does not read past a sprite boundary or descend into a second definition %#",
    (bytes) => {
      const result = decode(
        swfMovie([swfTag(39, bytes), swfTag(12, Buffer.of(6, 0))]),
      );
      expect(result).toMatchObject({ ok: false, error: { kind: "malformed" } });
    },
  );
  it("charges the two tag streams against one tag allowance", () => {
    const bytes = swfMovie([
      sprite(2, swfTag(12, Buffer.of(6, 0)), swfTag(1), swfTag(1)),
    ]);
    const run = (tag_count: number) => {
      const result = createSwfDecoder(bytes.length, {
        ...DEFAULT_SWF_READER_LIMITS,
        tag_count,
      });
      if (!result.ok) return result;
      const written = result.value.write(bytes);
      return written.ok ? result.value.finish() : written;
    };
    expect(run(6).ok).toBe(true);
    expect(run(5)).toMatchObject({
      ok: false,
      error: {
        kind: "limit",
        readerLimit: {
          parameter: "artifact_limits.swf.tag_count",
          effective: 5,
        },
      },
    });
  });
});

it.each([46, 84] as const)(
  "shares a later fill change with the end edges of morph tag %i",
  (code) => {
    const tag = morphShape(code, { changeFill: true, stroke: false });
    const parsed = decode(swfMovie([tag]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const pair = parsed.value.morphs[0]!;
    const [start, end] = pair.map((entry) => entry.bytes.toString());
    expect(start).toContain(
      'fill="#1464b4" d="M40 40L840 40L840 440L40 440L40 40Z"',
    );
    expect(start).toContain(
      'fill="#112233" d="M880 80L960 80L960 240L880 240L880 80Z"',
    );
    expect(end).toContain(
      'fill="#c8323c" fill-opacity="0.5019607843137255" d="M160 80Q460 20 760 80L760 560L160 560L160 80Z"',
    );
    expect(end).toContain(
      'fill="#aabbcc" d="M840 160L920 160L920 400L840 400L840 160Z"',
    );
  },
);

it.each([46, 84] as const)(
  "pairs the edges and shares style changes for morph tag %i",
  (code) => {
    const parsed = decode(swfMovie([morphShape(code)]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const pair = parsed.value.morphs[0]!;
    expect(pair.map((s) => s.metadata.morph_endpoint)).toEqual([
      "start",
      "end",
    ]);
    for (const shape of pair) {
      expect(shape.metadata).toMatchObject({
        kind: "swf-shape",
        character_id: 72,
        tag_code: code,
        conversion: "svg",
        normalized_tag_offset: TAGS_OFFSET,
        normalized_payload_offset: TAGS_OFFSET + 6,
      });
    }
    const start = pair[0]!.bytes.toString(),
      end = pair[1]!.bytes.toString();
    expect(start).toContain('viewBox="0 0 1000 600"');
    expect(end).toContain('viewBox="0 -20 1000 620"');
    expect(start).toContain('fill="#1464b4"');
    expect(start).toContain('stroke="#000000" stroke-width="40"');
    expect(start).toContain("M40 40L840 40L840 440L40 440L40 40Z");
    expect(end).toContain('fill="#c8323c" fill-opacity="0.5019607843137255"');
    expect(end).toContain('stroke="#50000a" stroke-width="60"');
    expect(end).toContain("M160 80Q460 20 760 80L760 560L160 560L160 80Z");
  },
);

it.each([
  [46, 0, 0, ["pad", "sRGB"]],
  [84, 0, 0, ["pad", "sRGB"]],
  [46, 1, 1, ["reflect", "linearRGB"]],
  [84, 1, 1, ["reflect", "linearRGB"]],
  [46, 2, 0, ["repeat", "sRGB"]],
  [84, 2, 1, ["repeat", "linearRGB"]],
] as const)(
  "keeps endpoint gradients in morph tag %i with spread %i and interpolation %i",
  (code, spread, interpolation, [method, space]) => {
    const tag = morphShape(code, {
      paint: morphGradient(0x10, { spread, interpolation }),
    });
    const parsed = decode(swfMovie([tag]));
    if (!parsed.ok) throw new Error(parsed.error.message);
    const pair = parsed.value.morphs[0]!;
    expect(pair.map((s) => s.metadata.conversion)).toEqual(["svg", "svg"]);
    const [start, end] = pair.map((s) => s.bytes.toString());
    for (const svg of [start, end]) {
      expect(svg).toContain('<linearGradient id="fill1"');
      expect(svg).toContain('fill="url(#fill1)"');
      expect(svg).toContain(
        `spreadMethod="${method}" color-interpolation="${space}"`,
      );
    }
    expect(start).toContain("matrix(1 0 0 1 0 0)");
    expect(start).toContain('offset="0" stop-color="#ff0000"');
    expect(start).toContain(`offset="${192 / 255}" stop-color="#0000ff"`);
    expect(end).toContain("matrix(1 0 0 1 12 -8)");
    expect(end).toContain(
      `offset="${64 / 255}" stop-color="#00ff00" stop-opacity="${128 / 255}"`,
    );
    expect(end).toContain('offset="1" stop-color="#ffffff"');
  },
);

it.each([0x10, 0x12])(
  "does not spend the output allowance on an unused morph gradient %i",
  (kind) => {
    const plain = morphShape(84, { startFill: 0 });
    const gradient = morphShape(84, {
      startFill: 0,
      paint: morphGradient(kind),
    });
    const ref = decode(swfMovie([plain]));
    if (!ref.ok) throw new Error(ref.error.message);
    const expected = ref.value.morphs[0]!.map((entry) => entry.bytes);
    expect(expected).toHaveLength(2);
    const bytes = expected.reduce((total, item) => total + item.length, 0);
    const movie = swfMovie([gradient]);
    const parsed = decode(movie, movie.length, bytes);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const pair = parsed.value.morphs[0]!;
    expect(pair.map((entry) => entry.metadata.conversion)).toEqual([
      "svg",
      "svg",
    ]);
    for (const [i, entry] of pair.entries())
      expect(entry.bytes.equals(expected[i]!)).toBe(true);
  },
);

it("gives a morph stroke a separate radial gradient at either width", () => {
  const tag = morphShape(84, {
    paint: morphGradient(0x10),
    strokePaint: morphGradient(0x12, { spread: 2, interpolation: 1 }),
  });
  const parsed = decode(swfMovie([tag]));
  if (!parsed.ok) throw new Error(parsed.error.message);
  const pair = parsed.value.morphs[0]!;
  expect(pair).toHaveLength(2);
  for (const [i, shape] of pair.entries()) {
    const svg = shape.bytes.toString();
    expect(svg).toMatch(
      /<radialGradient id="stroke1"[^>]*spreadMethod="repeat" color-interpolation="linearRGB"/u,
    );
    expect(svg).toMatch(
      /<linearGradient id="fill1"[^>]*spreadMethod="pad" color-interpolation="sRGB"/u,
    );
    expect(svg).toContain(
      `stroke="url(#stroke1)" stroke-width="${i ? 60 : 40}"`,
    );
    expect(svg).toContain('fill="url(#fill1)"');
  }
});

it.each([
  [{ paint: morphGradient(0x10, { spread: 3 }) }, "malformed"],
  [{ paint: morphGradient(0x12, { interpolation: 2 }) }, "malformed"],
  [{ strokePaint: morphGradient(0x12, { interpolation: 3 }) }, "malformed"],
  [{ paint: morphGradient(0x10, { count: 0 }) }, "malformed"],
  [{ paint: morphGradient(0x12, { count: 9 }) }, "malformed"],
  [{ paint: morphGradient(0x10, { first: 240 }) }, "malformed"],
  [{ strokePaint: morphGradient(0x12, { endLast: 17 }) }, "malformed"],
  [{ paint: morphGradient(0x13) }, "unsupported"],
  [{ offsetDelta: -1 }, "malformed"],
  [{ offsetDelta: 1 }, "malformed"],
  [{ offsetDelta: 500 }, "malformed"],
  [{ fewerEdges: true }, "malformed"],
  [{ moveFlag: 5 }, "malformed"],
  [{ startFill: 2 }, "malformed"],
  [{ flags: 4 }, "malformed"],
  [{ extra: true }, "malformed"],
  [{ fillType: 0x40 }, "unsupported"],
] as const)("retains the whole morph payload for %j", (options, reason) => {
  const tag = morphShape(84, options);
  const parsed = decode(swfMovie([tag]));
  if (!parsed.ok) throw new Error(parsed.error.message);
  const entries = parsed.value.morphs[0]!;
  expect(entries).toHaveLength(1);
  expect(entries[0]!.metadata.conversion).toBe(reason);
  expect(entries[0]!.metadata.morph_endpoint).toBeUndefined();
  expect(entries[0]!.bytes.equals(tag.subarray(6))).toBe(true);
});

it.each([{}, { paint: morphGradient(0x12) }])(
  "refunds the first SVG when the second endpoint is over budget %#",
  (options) => {
    const movie = swfMovie([
      morphShape(84, options),
      morphShape(46, { id: 73, stroke: false }),
    ]);
    const ref = decode(movie);
    if (!ref.ok) throw new Error(ref.error.message);
    const allowance =
      ref.value.morphs[0]!.reduce((n, s) => n + s.bytes.length, 0) - 1;
    const parsed = decode(movie, movie.length, allowance);
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(
      parsed.value.morphs.map((pair) => pair.map((s) => s.metadata.conversion)),
    ).toEqual([["limited"], ["svg", "svg"]]);
  },
);
