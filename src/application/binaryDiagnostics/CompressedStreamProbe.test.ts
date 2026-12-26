import { syncBuiltinESMExports } from "node:module";
import zlib, {
  constants,
  crc32,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bufferByteSource, type ByteSource } from "../../domain/byteSource.js";
import {
  probeCompressedStream,
  type CompressedStreamBudget,
  type CompressedStreamFormat,
} from "./CompressedStreamProbe.js";

const factories = [
  "createInflate",
  "createInflateRaw",
  "createZstdDecompress",
] as const;
let spies: ReturnType<typeof spyFactories> = [];

const spyFactories = () => factories.map((name) => vi.spyOn(zlib, name));

const decoders = (): { readonly destroyed: boolean }[] =>
  spies.flatMap((spy) =>
    spy.mock.results.map(
      (result) => result.value as { readonly destroyed: boolean },
    ),
  );

const expectReleased = (): void => {
  expect(decoders().filter((decoder) => !decoder.destroyed)).toHaveLength(0);
};

beforeEach(() => {
  spies = spyFactories();
  syncBuiltinESMExports();
});

afterEach(() => {
  expectReleased();
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

const compressors: Record<CompressedStreamFormat, (data: Buffer) => Buffer> = {
  zlib: (data) => deflateSync(data),
  gzip: (data) => gzipSync(data),
  zstd: (data) => zstdCompressSync(data),
};
const formats = ["zlib", "gzip", "zstd"] as const;

const noise = (seed: number, length: number): Buffer => {
  const bytes = Buffer.alloc(length);
  let state = seed;
  for (let index = 0; index < length; index++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state >>> 24;
  }
  return bytes;
};

const hex = (text: string): Buffer =>
  Buffer.from(text.replaceAll(" ", ""), "hex");

const flipped = (data: Buffer, index: number, mask = 0xff): Buffer => {
  const copy = Buffer.from(data);
  const position = index < 0 ? copy.length + index : index;
  copy.writeUInt8(copy.readUInt8(position) ^ mask, position);
  return copy;
};

const budget = (
  encodedBytes = 1 << 24,
  decodedBytes = 1 << 26,
): CompressedStreamBudget => ({ encodedBytes, decodedBytes });

const trackedSource = (data: Buffer, onRead?: (count: number) => void) => {
  const reads: number[] = [];
  const source: ByteSource = {
    size: data.length,
    readRange: (offset, length) => {
      const bytes = data.subarray(offset, offset + length);
      reads.push(bytes.length);
      onRead?.(reads.length);
      return Promise.resolve(bytes);
    },
  };
  return { source, reads };
};

const reusingSource = (data: Buffer) => {
  const shared = Buffer.alloc(64 * 1024);
  let total = 0;
  const source: ByteSource = {
    size: data.length,
    readRange: (offset, length) => {
      shared.fill(0xee);
      const copied = data.copy(shared, 0, offset, offset + length);
      total += copied;
      return Promise.resolve(shared.subarray(0, copied));
    },
  };
  return { source, total: () => total };
};

const probe = (
  data: Buffer,
  format: CompressedStreamFormat,
  offset = 0,
  remaining = budget(),
) =>
  probeCompressedStream(
    bufferByteSource(data, 0),
    { format, offset },
    remaining,
  );

it("finds exactly the streams embedded in a synthetic archive", async () => {
  const parts: Buffer[] = [Buffer.from("ARC9"), Buffer.alloc(60)];
  let end = 64;
  const expected = Array.from({ length: 12 }, (_, index) => {
    const content = Buffer.from(
      noise(index + 101, 150 + index * 613).map(
        (byte) => byte % (3 + index * 11),
      ),
    );
    const stream = deflateSync(content, { level: 9 });
    const padding = Buffer.alloc(1 + index * 7);
    const offset = end;
    parts.push(stream, padding);
    end += stream.length + padding.length;
    return {
      offset,
      format: "zlib",
      outcome: "complete",
      encodedLength: stream.length,
      decodedLength: content.length,
    };
  });
  const archive = Buffer.concat([...parts, noise(7, 4096)]);
  const found: object[] = [];
  for (let offset = 0; offset + 1 < archive.length; offset++) {
    const method = archive.readUInt8(offset);
    if (
      (method & 0x0f) !== 8 ||
      method >> 4 > 7 ||
      archive.readUInt16BE(offset) % 31 !== 0
    )
      continue;
    const result = await probe(archive, "zlib", offset);
    if (result.outcome === "complete") found.push({ offset, ...result });
  }
  expect(found).toEqual(expected);
});

describe.each(formats)("%s extents", (format) => {
  const content = noise(11, 300_000);
  const stream = compressors[format](content);
  const complete = {
    format,
    outcome: "complete",
    encodedLength: stream.length,
    decodedLength: content.length,
  };

  it.each([0, 4096])(
    "reports the exact extent across reused reads with %i trailing bytes",
    async (trailing) => {
      const data = Buffer.concat([
        noise(12, 777),
        stream,
        Buffer.alloc(trailing, 0xaa),
      ]);
      const { source, total } = reusingSource(data);
      const remaining = budget();
      await expect(
        probeCompressedStream(source, { format, offset: 777 }, remaining),
      ).resolves.toEqual(complete);
      expect(budget().encodedBytes - remaining.encodedBytes).toBe(total());
    },
  );

  it.each([1, 5, 1000])("reports truncation by %i bytes", async (cut) => {
    await expect(probe(stream.subarray(0, -cut), format)).resolves.toEqual({
      format,
      outcome: "truncated",
    });
  });

  it.each([512, 1536])(
    "ends exactly on a %i byte read boundary",
    async (target) => {
      const fitted = Array.from({ length: 64 }, (_, shortfall) => {
        const data = noise(13, target - shortfall);
        return { data, encoded: compressors[format](data) };
      }).find(({ encoded }) => encoded.length === target);
      if (!fitted) throw new Error(`no ${format} fixture of ${target} bytes`);
      await expect(
        probe(Buffer.concat([fitted.encoded, noise(14, 4096)]), format),
      ).resolves.toEqual({
        format,
        outcome: "complete",
        encodedLength: target,
        decodedLength: fitted.data.length,
      });
    },
  );

  it("stops a highly compressible stream at the decoded budget", async () => {
    const bomb = compressors[format](Buffer.alloc(20 << 20));
    await expect(
      probe(bomb, format, 0, budget(1 << 24, 1 << 20)),
    ).resolves.toEqual({ format, outcome: "decoded_budget" });
  });
});

it.each(["gzip", "zstd"] as const)(
  "covers only the first of two adjacent %s streams",
  async (format) => {
    const first = compressors[format](noise(21, 900));
    const data = Buffer.concat([first, compressors[format](noise(22, 400))]);
    await expect(probe(data, format)).resolves.toEqual({
      format,
      outcome: "complete",
      encodedLength: first.length,
      decodedLength: 900,
    });
  },
);

describe("gzip framing", () => {
  const content = noise(31, 600);
  const member = gzipSync(content);
  const body = member.subarray(10);
  const header = (flags: number): Buffer => {
    const bytes = Buffer.from(member.subarray(0, 10));
    bytes.writeUInt8(flags, 3);
    return bytes;
  };
  const checksummed = header(0x02);
  const headerCrc = Buffer.alloc(2);
  headerCrc.writeUInt16LE(crc32(checksummed) & 0xffff);
  const withHeaderCrc = Buffer.concat([checksummed, headerCrc, body]);
  const extended = Buffer.concat([
    header(0x0c),
    hex("ff ff"),
    noise(32, 0xffff),
    Buffer.from("name\0"),
    body,
  ]);

  it.each([
    ["a correct header CRC", withHeaderCrc],
    ["a maximal extra field and a name", extended],
  ])("accepts %s", async (_, data) => {
    await expect(probe(data, "gzip")).resolves.toEqual({
      format: "gzip",
      outcome: "complete",
      encodedLength: data.length,
      decodedLength: content.length,
    });
  });

  const limit = 1024 * 1024;
  const named = (headerBytes: number): Buffer =>
    Buffer.concat([
      header(0x08),
      Buffer.alloc(headerBytes - 11, "A"),
      Buffer.alloc(1),
      body,
    ]);
  const unterminated = (length: number): Buffer =>
    Buffer.concat([header(0x08), Buffer.alloc(length, "A")]);
  const headerLimit = {
    format: "gzip",
    outcome: "header_limit",
    maximumHeaderBytes: limit,
  };

  it("accepts a header of exactly the limit", async () => {
    const data = named(limit);
    await expect(probe(data, "gzip")).resolves.toEqual({
      format: "gzip",
      outcome: "complete",
      encodedLength: data.length,
      decodedLength: content.length,
    });
  });

  it("stops at a header one byte over the limit", async () => {
    await expect(probe(named(limit + 1), "gzip")).resolves.toEqual(headerLimit);
  });

  it("charges no more than the limit for an unterminated name", async () => {
    const amounts = budget();
    const before = amounts.encodedBytes;
    await expect(
      probeCompressedStream(
        bufferByteSource(unterminated(4 * limit)),
        { format: "gzip", offset: 0 },
        amounts,
      ),
    ).resolves.toEqual(headerLimit);
    expect(before - amounts.encodedBytes).toBe(limit);
  });

  it("reports an unterminated name ending at the limit as truncated", async () => {
    await expect(probe(unterminated(limit - 10), "gzip")).resolves.toEqual({
      format: "gzip",
      outcome: "truncated",
    });
  });

  it.each([
    ["reserved flag", flipped(member, 3, 0x20)],
    ["header CRC", flipped(withHeaderCrc, 10)],
    ["trailer CRC", flipped(member, -8)],
    ["ISIZE", flipped(member, -4)],
  ])("rejects a wrong %s", async (_, data) => {
    await expect(probe(data, "gzip")).resolves.toEqual({
      format: "gzip",
      outcome: "invalid",
    });
  });
});

it.each([0, 1, 2, 3, 4, 5, 6, 7])(
  "accepts zlib window size CINFO %i",
  async (info) => {
    const method = (info << 4) | 8;
    const check = (31 - ((method << 8) % 31)) % 31;
    const data = Buffer.concat([
      Buffer.from([method, check]),
      hex("03 00 00 00 00 01"),
    ]);
    await expect(probe(data, "zlib")).resolves.toEqual({
      format: "zlib",
      outcome: "complete",
      encodedLength: 8,
      decodedLength: 0,
    });
  },
);

const text = Buffer.from("compressible text ".repeat(200));
const checksummedFrame = zstdCompressSync(text, {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
});

it.each([
  [
    "zlib",
    "reserved block type",
    "invalid",
    flipped(deflateSync(text), 2, 0x06),
  ],
  ["zlib", "wrong Adler-32", "invalid", flipped(deflateSync(text), -1)],
  [
    "zlib",
    "preset dictionary",
    "needs_dictionary",
    deflateSync(text, { dictionary: Buffer.from("compressible") }),
  ],
  [
    "zstd",
    "dictionary ID",
    "needs_dictionary",
    hex("28 b5 2f fd 01 58 07 01 00 00 00"),
  ],
  [
    "zstd",
    "oversized window",
    "window_too_large",
    hex("28 b5 2f fd 00 f8 01 00 00"),
  ],
  ["zstd", "corrupted frame", "invalid", flipped(checksummedFrame, -1)],
  [
    "zstd",
    "skippable magic",
    "invalid",
    hex("50 2a 4d 18 04 00 00 00 00000000"),
  ],
] as const)("classifies %s %s as %s", async (format, _, outcome, data) => {
  await expect(probe(data, format)).resolves.toEqual({ format, outcome });
});

describe("budgets", () => {
  it("bounds endless empty DEFLATE blocks by the encoded budget", async () => {
    const data = Buffer.concat([
      hex("78 9c"),
      Buffer.alloc(1_000_000, hex("00 00 00 ff ff")),
    ]);
    const { source, reads } = trackedSource(data);
    const remaining = budget(100_000);
    await expect(
      probeCompressedStream(source, { format: "zlib", offset: 0 }, remaining),
    ).resolves.toEqual({ format: "zlib", outcome: "encoded_budget" });
    expect(remaining.encodedBytes).toBe(0);
    expect(reads.reduce((sum, length) => sum + length, 0)).toBeLessThanOrEqual(
      100_000,
    );
  });

  it("shares the decoded budget across probes", async () => {
    const data = deflateSync(noise(41, 1000));
    const remaining = budget(1 << 20, 1000);
    await expect(probe(data, "zlib", 0, remaining)).resolves.toMatchObject({
      outcome: "complete",
    });
    expect(remaining.decodedBytes).toBe(0);
    await expect(probe(data, "zlib", 0, remaining)).resolves.toMatchObject({
      outcome: "decoded_budget",
    });
  });

  it("completes when the stream consumes the whole encoded budget", async () => {
    const stream = deflateSync(noise(42, 5000));
    const remaining = budget(stream.length);
    const data = Buffer.concat([stream, noise(43, 4096)]);
    await expect(probe(data, "zlib", 0, remaining)).resolves.toMatchObject({
      outcome: "complete",
      encodedLength: stream.length,
    });
    expect(remaining.encodedBytes).toBe(0);
  });
});

it("stops reading once cancelled between reads", async () => {
  const controller = new AbortController();
  const { source, reads } = trackedSource(
    deflateSync(noise(51, 300_000)),
    (count) => {
      if (count === 2) controller.abort();
    },
  );
  await expect(
    probeCompressedStream(
      source,
      { format: "zlib", offset: 0 },
      budget(),
      controller.signal,
    ),
  ).rejects.toMatchObject({ reason: "cancelled" });
  expect(reads).toHaveLength(2);
});

const corrupt: Record<CompressedStreamFormat, Buffer> = {
  zlib: flipped(deflateSync(text), -1),
  gzip: flipped(gzipSync(text), -1),
  zstd: flipped(checksummedFrame, -1),
};

describe.each(formats)("%s decoder release", (format) => {
  const stream = compressors[format](noise(61, 100_000));

  it.each([
    ["complete", stream, budget()],
    ["invalid", corrupt[format], budget()],
    ["truncated", stream.subarray(0, -5000), budget()],
    ["encoded_budget", stream, budget(2000)],
    ["decoded_budget", stream, budget(1 << 24, 10)],
  ] as const)("destroys the decoder when %s", async (outcome, data, limits) => {
    const result = await probe(data, format, 0, { ...limits });
    expect(result.outcome).toBe(outcome);
    expect(decoders().length).toBeGreaterThan(0);
    expectReleased();
  });

  it("destroys the decoder when cancelled", async () => {
    const controller = new AbortController();
    const { source } = trackedSource(stream, () => {
      if (decoders().length > 0) controller.abort();
    });
    await expect(
      probeCompressedStream(
        source,
        { format, offset: 0 },
        budget(),
        controller.signal,
      ),
    ).rejects.toMatchObject({ reason: "cancelled" });
    expect(decoders().length).toBeGreaterThan(0);
    expectReleased();
  });
});
