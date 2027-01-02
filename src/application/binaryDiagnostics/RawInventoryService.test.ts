import { appendFile, open, stat, truncate } from "node:fs/promises";
import { deflateSync, gzipSync, zstdCompressSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  RAW_EMBEDDED_OFFSETS,
  rawDxbcContainer,
  rawElfImage,
  rawEmbeddedImages,
  rawFiller,
  rawMachoImage,
  rawPeImage,
  rawSpirvModule,
} from "../../../tests/fixtures/binaryDiagnostics/rawInventory.js";
import { writePeFixtureHeaders } from "../../../tests/fixtures/binaryDiagnostics/peFixtureHeaders.js";
import { windowedReads } from "../../../tests/fixtures/binaryDiagnostics/windowedReads.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createRootFormatClassifier } from "../../artifacts/inventory/rootFormatVerdict.js";
import { computeBlockEntropy } from "../../domain/native/byteEntropy.js";
import {
  createRawInventoryScanner,
  MAX_RAW_INVENTORY_CANDIDATES,
  MAX_RAW_INVENTORY_PENDING_PE,
  MAX_RAW_INVENTORY_ZERO_RUNS,
  RAW_INVENTORY_PE_HEADER_DISTANCE,
  rawInventorySchema,
  type RawInventory,
} from "../../domain/native/rawInventory.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { ByteEntropyService } from "./ByteEntropyService.js";
import { FileStringsService } from "./FileStringsService.js";
import { RawInventoryService } from "./RawInventoryService.js";

const file = (bytes: Buffer) =>
  createTestTempFile("rea-raw-inventory-", "bytes", bytes);

const expectPartition = (report: RawInventory) => {
  let position = report.examined.offset;
  for (const range of report.ranges) {
    expect(range.offset).toBe(position);
    expect(range.length).toBeGreaterThan(0);
    position += range.length;
  }
  expect(position).toBe(report.examined.offset + report.examined.length);
  const { candidate, zero, unexplained } = report.range_bytes;
  expect(candidate + zero + unexplained).toBe(report.examined.length);
};

const MiB = 1024 * 1024;
const PROBED = { status: "complete", next_offset: null, limit: null };

const decoded = (
  format: "zlib" | "gzip" | "zstd",
  offset: number,
  stream: Buffer,
  decodedLength: number,
): RawInventory["candidates"][number] => ({
  format,
  offset,
  length: stream.length,
  extent: "decoded",
  decoded_length: decodedLength,
});

const inspect = async (
  bytes: Buffer,
  input: {
    offset?: number;
    length?: number;
    max_pe_header_distance?: number;
    max_probe_encoded_bytes?: number;
    max_probe_decoded_bytes?: number;
  } = {},
  service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier),
  ),
): Promise<RawInventory> => {
  const result = await service.inspect({ path: await file(bytes), ...input });
  if (!result.ok) throw result.error;
  const report = rawInventorySchema.parse(result.value.normalized_result);
  expectPartition(report);
  return report;
};

it("maps embedded images at their file offsets", async () => {
  const bytes = rawEmbeddedImages();
  const reads = windowedReads(3571);
  const report = await inspect(
    bytes,
    {},
    closedAfterTest(
      new RawInventoryService(createRootFormatClassifier, reads.files),
    ),
  );
  expect(reads.hadShortRead()).toBe(true);
  expect(report.candidates).toEqual([
    {
      format: "pe",
      offset: RAW_EMBEDDED_OFFSETS.pe,
      length: rawPeImage().length,
      extent: "declared",
    },
    {
      format: "dxbc",
      offset: RAW_EMBEDDED_OFFSETS.dxbc,
      length: rawDxbcContainer().length,
      extent: "declared",
    },
    {
      format: "spir-v",
      offset: RAW_EMBEDDED_OFFSETS.spirv,
      length: null,
      extent: "not-declared",
    },
  ]);
  expect(report.identity).toEqual({ verdict: "unrecognised" });
  expect(report.leading_bytes).toBe(bytes.subarray(0, 16).toString("hex"));
  expect(report.examined.status).toBe("complete");
  expect(report.next_probes).toContainEqual(
    expect.objectContaining({
      operation: "inspect_artifact",
      requires_copy: true,
      range: { offset: RAW_EMBEDDED_OFFSETS.pe, length: rawPeImage().length },
    }),
  );
});

it("lists a whole SPIR-V file as a candidate without recognising it", async () => {
  const report = await inspect(rawSpirvModule());
  expect(report.identity).toEqual({ verdict: "unrecognised" });
  expect(report.candidates).toMatchObject([{ format: "spir-v", offset: 0 }]);
});

it.each([
  [16, 32],
  [64, 128],
])(
  "bounds rows for repeated %i-byte zero runs",
  async (zeros, minimumZeroRun) => {
    const unit = Buffer.alloc(zeros + 1);
    unit[zeros] = 0x41;
    const report = await inspect(Buffer.alloc(3 * 1024 * 1024, unit));
    expect(report.minimum_zero_run).toBe(minimumZeroRun);
    expect(report.ranges.length).toBeLessThanOrEqual(
      2 * MAX_RAW_INVENTORY_ZERO_RUNS + 1,
    );
  },
);

it("maps every zlib stream of a custom archive", async () => {
  const header = Buffer.concat([Buffer.from("ARC9"), Buffer.alloc(60)]);
  const parts = [header];
  const candidates: RawInventory["candidates"] = [];
  const ranges: object[] = [
    { kind: "unexplained", offset: 0, length: 4, entropy: expect.any(Number) },
    { kind: "zero", offset: 4, length: 60 },
  ];
  let size = header.length;
  for (let index = 0; index < 12; index++) {
    const content = `stream ${String(index)} `.repeat(200 + index * 50);
    const stream = deflateSync(content, { level: 9 });
    const padding = ((16 - (stream.length % 16)) % 16) + 16;
    candidates.push(decoded("zlib", size, stream, content.length));
    ranges.push(
      { kind: "candidate", offset: size, length: stream.length },
      { kind: "zero", offset: size + stream.length, length: padding },
    );
    parts.push(stream, Buffer.alloc(padding));
    size += stream.length + padding;
  }
  const tail = rawFiller(4096);
  expect(computeBlockEntropy(tail)).toBeGreaterThan(7.2);
  ranges.push({
    kind: "unexplained",
    offset: size,
    length: tail.length,
    entropy: computeBlockEntropy(tail),
  });
  const report = await inspect(Buffer.concat([...parts, tail]));
  expect(report.candidates).toEqual(candidates);
  expect(report.ranges).toEqual(ranges);
  expect(report.candidate_counts).toEqual([{ format: "zlib", count: 12 }]);
  expect(report.probing).toEqual(PROBED);
});

it("maps adjacent compressed streams without gaps", async () => {
  const content = Buffer.from("adjacent stream ".repeat(100));
  let size = 0;
  const streams = (
    [
      ["zlib", deflateSync(content)],
      ["gzip", gzipSync(content)],
      ["zstd", zstdCompressSync(content)],
      ["zlib", deflateSync(content)],
    ] as const
  ).map(([format, stream]) => {
    const candidate = decoded(format, size, stream, content.length);
    size += stream.length;
    return { stream, candidate };
  });
  const report = await inspect(
    Buffer.concat(streams.map(({ stream }) => stream)),
  );
  expect(report.candidates).toEqual(streams.map(({ candidate }) => candidate));
  expect(report.ranges).toEqual([
    { kind: "candidate", offset: 0, length: size },
  ]);
});

it.each([16_382, 16_383, 16_384])(
  "finds a zlib header at offset %i across the search reads",
  async (offset) => {
    const stream = deflateSync("across the read ".repeat(100));
    const report = await inspect(
      Buffer.concat([rawFiller(offset), stream, rawFiller(1000)]),
    );
    expect(report.candidates).toEqual([decoded("zlib", offset, stream, 1600)]);
  },
);

const budgetStreams = () => {
  const parts: Buffer[] = [];
  let size = 0;
  const streams = Array.from({ length: 6 }, (_, index) => {
    const content = rawFiller(20_000, index + 2);
    const format = index % 2 === 0 ? "zlib" : "gzip";
    const stream = format === "zlib" ? deflateSync(content) : gzipSync(content);
    const candidate = decoded(format, size, stream, content.length);
    parts.push(stream, Buffer.alloc(32));
    size += stream.length + 32;
    return candidate;
  });
  return { bytes: Buffer.concat(parts), streams };
};

it.each([
  ["max_probe_decoded_bytes", 30_000, "decoded_budget", 1],
  ["max_probe_decoded_bytes", 50_000, "decoded_budget", 2],
  ["max_probe_encoded_bytes", 100_000, "encoded_budget", null],
] as const)(
  "stops at %s %i and continues from next_offset",
  async (parameter, value, outcome, stopped) => {
    const { bytes, streams } = budgetStreams();
    const first = await inspect(bytes, { [parameter]: value });
    const next = first.probing.next_offset;
    const index = streams.findIndex(({ offset }) => offset === next);
    expect(index).toBeGreaterThan(0);
    if (stopped !== null) expect(index).toBe(stopped);
    expect(first.probing).toMatchObject({
      status: "partial",
      limit: {
        control_kind: "parameter",
        parameter,
        effective_value: value,
        default_value:
          parameter === "max_probe_encoded_bytes" ? 256 * MiB : 1024 * MiB,
        minimum: 0,
        applies_at: "next_call",
      },
    });
    expect(first.examined).toMatchObject({
      status: "complete",
      length: bytes.length,
      next_offset: null,
    });
    const unfinished = streams
      .slice(index)
      .filter(({ format }) => format === "gzip")
      .map(({ offset }) => ({
        format: "gzip",
        offset,
        length: null,
        extent: "not-declared",
        probe: offset === next ? outcome : "not_probed",
      }));
    expect(first.candidates).toEqual([
      ...streams.slice(0, index),
      ...unfinished,
    ]);
    const rest = bytes.length - next!;
    expect(first.next_probes).toContainEqual(
      expect.objectContaining({
        operation: "inspect_raw_inventory",
        range: { offset: next, length: rest },
      }),
    );
    const second = await inspect(bytes, { offset: next! });
    expect(second.probing).toEqual(PROBED);
    expect([...first.candidates.slice(0, index), ...second.candidates]).toEqual(
      streams,
    );
    expect((await inspect(bytes)).candidates).toEqual(streams);
  },
);

it("offers a way past a stream larger than the whole budget", async () => {
  const large = gzipSync(rawFiller(20_000));
  const small = deflateSync("after the large stream");
  const bytes = Buffer.concat([large, small]);
  const limits = { max_probe_decoded_bytes: 10_000 };
  const stuck = await inspect(bytes, limits);
  expect(stuck.probing.next_offset).toBe(0);
  const advice = expect.stringMatching(
    /raise max_probe_decoded_bytes, or skip that stream with offset 1\./,
  );
  expect(stuck.limitations).toContainEqual(advice);
  expect(stuck.next_probes).toContainEqual(
    expect.objectContaining({ rationale: advice }),
  );
  const skipped = await inspect(bytes, { ...limits, offset: 1 });
  expect(skipped.probing).toEqual(PROBED);
  expect(skipped.candidates).toEqual([
    decoded("zlib", large.length, small, 22),
  ]);
});

it.each([1, 100_000])(
  "charges output decoded before a zlib checksum fails to %i bytes",
  async (max_probe_decoded_bytes) => {
    const broken = deflateSync(Buffer.alloc(12_000, "A"));
    broken.writeUInt32BE(0, broken.length - 4);
    const report = await inspect(
      Buffer.concat(Array.from({ length: 100 }, () => broken)),
      { max_probe_decoded_bytes },
    );
    expect(report.probing).toMatchObject({
      status: "partial",
      limit: { parameter: "max_probe_decoded_bytes" },
    });
  },
);

it("charges rejected zlib headers to the encoded budget", async () => {
  const report = await inspect(Buffer.alloc(64 * 1024, "789c", "hex"), {
    max_probe_encoded_bytes: 100_000,
  });
  expect(report.probing).toMatchObject({
    status: "partial",
    limit: { parameter: "max_probe_encoded_bytes" },
  });
  expect(report.candidates).toEqual([]);
});

it.each(["max_probe_encoded_bytes", "max_probe_decoded_bytes"] as const)(
  "disables probing when %s is zero",
  async (parameter) => {
    const zlib = deflateSync("disabled ".repeat(100));
    const report = await inspect(Buffer.concat([zlib, gzipSync("disabled")]), {
      [parameter]: 0,
    });
    expect(report.probing.status).toBe("disabled");
    expect(report.candidates).toEqual([
      {
        format: "gzip",
        offset: zlib.length,
        length: null,
        extent: "not-declared",
        probe: "not_probed",
      },
    ]);
    expect(report.limitations).toContainEqual(
      expect.stringMatching(/zlib.*not searched|not searched.*zlib/i),
    );
  },
);

it("reports no zlib candidate in random bytes", async () => {
  const bytes = rawFiller(MiB);
  let headers = 0;
  for (let offset = 0; offset + 1 < bytes.length; offset++)
    if (
      (bytes[offset]! & 0x8f) === 0x08 &&
      bytes.readUInt16BE(offset) % 31 === 0
    )
      headers++;
  expect(headers).toBeGreaterThan(100);
  const report = await inspect(bytes);
  expect(report.candidates).toEqual([]);
  expect(report.probing).toEqual(PROBED);
});

it(
  "counts zlib streams toward the candidate cap",
  { tags: ["long-running"] },
  async () => {
    const zlib = deflateSync(Buffer.alloc(0));
    const gzip = gzipSync(Buffer.alloc(0));
    const offsets: number[] = [];
    let size = 0;
    const parts = Array.from(
      { length: MAX_RAW_INVENTORY_CANDIDATES + 100 },
      (_, index) => {
        const stream = index % 100 === 0 ? gzip : zlib;
        offsets.push(size);
        size += stream.length;
        return stream;
      },
    );
    const bytes = Buffer.concat(parts);
    const first = await inspect(bytes);
    const next = offsets[MAX_RAW_INVENTORY_CANDIDATES]!;
    expect(first.candidates).toHaveLength(MAX_RAW_INVENTORY_CANDIDATES);
    expect(first.examined).toMatchObject({
      status: "partial",
      next_offset: next,
    });
    expect(first.limitations).toContainEqual(
      expect.stringContaining("probing covers only the bytes before it"),
    );
    const second = await inspect(bytes, { offset: next });
    expect(second.examined.next_offset).toBeNull();
    expect(
      [...first.candidates, ...second.candidates].map(({ offset }) => offset),
    ).toEqual(offsets);
  },
);

it("stops retaining an unterminated gzip name at 1 MiB", async () => {
  const bytes = Buffer.alloc(1_100_000, 0x61);
  bytes.set([0x1f, 0x8b, 0x08, 0x08]);
  const report = await inspect(bytes);
  expect(report.candidates).toMatchObject([
    { format: "gzip", offset: 0, length: null, probe: "header_limit" },
  ]);
  expect(report.limitations).toContainEqual(
    expect.stringContaining("1,048,576"),
  );
});

it.each([
  ["zlib", deflateSync],
  ["gzip", gzipSync],
] as const)(
  "keeps the exact length of a %s stream crossing the window end",
  async (format, compress) => {
    const content = rawFiller(100_000);
    const stream = compress(content);
    const report = await inspect(
      Buffer.concat([Buffer.alloc(100, 0x41), stream]),
      { length: 5000 },
    );
    expect(report.candidates).toEqual([
      decoded(format, 100, stream, content.length),
    ]);
    expect(report.ranges.at(-1)).toEqual({
      kind: "candidate",
      offset: 100,
      length: 4900,
    });
  },
);

it("reports zero runs across chunk boundaries", () => {
  const bytes = Buffer.alloc(1000, 0x41);
  bytes.fill(0, 100, 300);
  bytes.fill(0, 900);
  for (const size of [1, 7, 64, 333]) {
    const scanner = createRawInventoryScanner({
      offset: 0,
      length: bytes.length,
      fileBytes: bytes.length,
    });
    for (let at = 0; at < bytes.length; at += size)
      scanner.push(bytes.subarray(at, at + size), at);
    expect(scanner.finish().zeroRuns).toEqual([
      { offset: 100, length: 200 },
      { offset: 900, length: 100 },
    ]);
  }
});

it.each([
  ["pe", rawPeImage()],
  ["elf", rawElfImage()],
  ["mach-o", rawMachoImage()],
  ["dxbc", rawDxbcContainer()],
  ["spir-v", rawSpirvModule()],
  ["png", Buffer.from("89504e470d0a1a0a", "hex")],
  ["dds", Buffer.from("444453207c000000", "hex")],
  ["ogg", Buffer.from("4f6767530002", "hex")],
  ["gzip", Buffer.from("1f8b0800", "hex")],
  ["zstd", Buffer.from("28b52ffd00", "hex")],
  ["lz4", Buffer.from("04224d186040", "hex")],
])("finds a %s signature once at every chunk split", (format, signature) => {
  const at = 100;
  const bytes = Buffer.alloc(at + Math.max(signature.length, 64) + 100, 0x41);
  signature.copy(bytes, at);
  for (let split = at - 1; split < at + 128 && split < bytes.length; split++)
    for (const middle of [1, 200]) {
      const scanner = createRawInventoryScanner({
        offset: 0,
        length: bytes.length,
        fileBytes: bytes.length,
      });
      scanner.push(bytes.subarray(0, split), 0);
      scanner.push(bytes.subarray(split, split + middle), split);
      if (split + middle < bytes.length)
        scanner.push(bytes.subarray(split + middle), split + middle);
      expect(scanner.finish().candidates).toMatchObject([
        { format, offset: at },
      ]);
    }
});

it("gives a PE with only uninitialised data at least its headers", async () => {
  const bytes = Buffer.alloc(0x600, 0x11);
  bytes.fill(0, 0, 0x400);
  const { section } = writePeFixtureHeaders(bytes, true, ".bss", 0, {
    sectionRva: 0x1000,
    sectionOffset: 0,
    headerBytes: 0x400,
  });
  bytes.writeUInt32LE(0xc0000080, section + 36);
  const report = await inspect(bytes);
  expect(report.candidates).toMatchObject([
    { format: "pe", extent: "declared", length: 0x400 },
  ]);
});

it("extends a signed PE through its certificate table", async () => {
  const image = Buffer.alloc(0x500, 0x11);
  image.fill(0, 0, 0x200);
  const { directories } = writePeFixtureHeaders(image, true, ".text", 0x200, {
    sectionRva: 0x1000,
    sectionOffset: 0x200,
    headerBytes: 0x200,
  });
  image.writeUInt32LE(0x400, directories + 4 * 8);
  image.writeUInt32LE(0x100, directories + 4 * 8 + 4);
  const report = await inspect(
    Buffer.concat([rawFiller(0x1000), image, rawFiller(0x1000)]),
  );
  expect(report.candidates).toMatchObject([
    { format: "pe", offset: 0x1000, length: 0x500 },
  ]);
});

it("measures entropy over a whole gap larger than one read", async () => {
  const bytes = rawFiller(700_000);
  bytes.fill(0x41, 0, 300_000);
  const report = await inspect(bytes);
  expect(report.ranges).toEqual([
    {
      kind: "unexplained",
      offset: 0,
      length: bytes.length,
      entropy: computeBlockEntropy(bytes),
    },
  ]);
});

it.each([
  ["PE", rawPeImage(), { verdict: "recognised", format: "pe" }],
  ["ELF", rawElfImage(), { verdict: "recognised", format: "elf" }],
  ["Mach-O", rawMachoImage(), { verdict: "recognised", format: "mach-o" }],
  [
    "MCUboot v1",
    Buffer.concat([Buffer.from("3cb8f396", "hex"), Buffer.alloc(60)]),
    { verdict: "refused", format: "mcuboot" },
  ],
  ["random bytes", rawFiller(4096), { verdict: "unrecognised" }],
])("gives %s the root format verdict", async (_name, bytes, identity) => {
  expect((await inspect(bytes)).identity).toMatchObject(identity);
});

it("does not report bare MZ filler as PE", async () => {
  const report = await inspect(Buffer.alloc(8192, "MZ"));
  expect(report.candidates).toEqual([]);
});

it("judges every MZ start that points at one PE header", async () => {
  const image = rawPeImage();
  image.writeUInt32LE(64, 60);
  image.copy(image, 64, 128, 0x200);
  const outer = Buffer.alloc(512);
  outer.write("MZ");
  outer.writeUInt32LE(512 + 64, 60);
  const report = await inspect(Buffer.concat([outer, image]));
  expect(report.candidates).toContainEqual({
    format: "pe",
    offset: 512,
    length: image.length,
    extent: "declared",
  });
});

it("reads the section table once for MZ starts that share a PE header", async () => {
  const sections = 65_535;
  const starts = 64;
  const headerAt = starts * 64;
  const image = rawPeImage();
  const optionalBytes = image.readUInt16LE(128 + 20);
  const tableAt = headerAt + 24 + optionalBytes;
  const bytes = Buffer.alloc(tableAt + sections * 40);
  image.copy(bytes, headerAt, 128, 128 + 24 + optionalBytes);
  bytes.writeUInt16LE(sections, headerAt + 6);
  for (let index = 0; index < starts; index++) {
    bytes.write("MZ", index * 64);
    bytes.writeUInt32LE(headerAt - index * 64, index * 64 + 60);
  }
  const path = await file(bytes);
  let read = 0;
  const service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier, {
      stat,
      open: async (...args) => {
        const handle = await open(...args);
        const original = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation((async (
          target: Buffer,
          at: number,
          length: number,
          position: number,
        ) => {
          const result = await original(target, at, length, position);
          read += result.bytesRead;
          return result;
        }) as unknown as typeof handle.read);
        return handle;
      },
    }),
  );
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  const report = rawInventorySchema.parse(result.value.normalized_result);
  expect(report.candidates).toEqual(
    Array.from({ length: starts }, (_, index) => ({
      format: "pe",
      offset: index * 64,
      length: 0x200,
      extent: "declared",
    })),
  );
  expect(read).toBeLessThan(4 * bytes.length);
});

it("judges the extent of each MZ start against its own remaining bytes", async () => {
  const image = rawPeImage();
  image.writeUInt32LE(0x400, 128 + 24 + 112 + 4 * 8);
  image.writeUInt32LE(0x100, 128 + 24 + 112 + 4 * 8 + 4);
  const late = Buffer.alloc(64);
  late.write("MZ");
  late.writeUInt32LE(64, 60);
  late.copy(image, 64);
  const at = (trailing: number) =>
    inspect(Buffer.concat([image, Buffer.alloc(trailing, 0x11)]));
  const extents = async (trailing: number) =>
    (await at(trailing)).candidates.map(({ offset, length, extent }) => ({
      offset,
      length,
      extent,
    }));
  expect(await extents(0)).toEqual([
    { offset: 0, length: 0x400, extent: "declared" },
    { offset: 64, length: null, extent: "exceeds-file" },
  ]);
  expect(await extents(0x100)).toEqual([
    { offset: 0, length: 0x500, extent: "declared" },
    { offset: 64, length: 0x400, extent: "declared" },
  ]);
  expect(await extents(0x140)).toEqual([
    { offset: 0, length: 0x500, extent: "declared" },
    { offset: 64, length: 0x500, extent: "declared" },
  ]);
});

it("finds a distant PE header when the caller raises the distance", async () => {
  const distance = 70_000;
  const image = rawPeImage();
  const bytes = Buffer.alloc(distance + 0x400, 0x11);
  image.copy(bytes, 0, 0, 64);
  bytes.writeUInt32LE(distance, 60);
  image.copy(bytes, distance, 128, 0x200);
  const missed = await inspect(bytes);
  expect(missed.candidates).toEqual([]);
  expect(missed.limitations).toContainEqual(
    expect.stringMatching(/65,536 bytes.*raise max_pe_header_distance/u),
  );
  const found = await inspect(bytes, { max_pe_header_distance: distance });
  expect(found.candidates).toMatchObject([{ format: "pe", offset: 0 }]);
  expect(found.limitations).toContainEqual(
    expect.stringContaining("more than 70,000 bytes"),
  );
});

it("bounds MZ starts waiting for distant PE headers and continues past them", async () => {
  const distance = RAW_INVENTORY_PE_HEADER_DISTANCE.maximum;
  const fillerStart = 1024;
  const fillerEnd = fillerStart + 4 * (2 * MAX_RAW_INVENTORY_PENDING_PE + 100);
  const image = rawPeImage();
  const bytes = Buffer.alloc(distance + fillerEnd + 4096);
  image.copy(bytes, 0, 0, 128);
  bytes.writeUInt32LE(distance, 60);
  image.copy(bytes, distance, 128, 0x200);
  bytes.fill(Buffer.from("4d5aff00", "hex"), fillerStart, fillerEnd);
  image.copy(bytes, fillerEnd + 1024);

  const first = await inspect(bytes, { max_pe_header_distance: distance });
  expect(first.candidates).toMatchObject([{ format: "pe", offset: 0 }]);
  expect(first.examined.status).toBe("partial");
  const next = first.examined.next_offset!;
  expect(next).toBeGreaterThan(fillerStart);
  expect(next).toBeLessThan(fillerEnd);
  expect(first.limitations).toContainEqual(
    expect.stringMatching(
      new RegExp(
        `offset ${String(next)} because .*waiting for a distant PE header.*offset ${String(next)}`,
        "u",
      ),
    ),
  );
  expect(first.limitations.join()).not.toContain("candidates, at offset");

  const second = await inspect(bytes, {
    offset: next,
    max_pe_header_distance: distance,
  });
  expect(second.examined.next_offset).toBeNull();
  expect(second.candidates).toMatchObject([
    { format: "pe", offset: fillerEnd + 1024 },
  ]);
});

it("does not stop at dense MZ starts within the default distance", async () => {
  const bytes = Buffer.alloc(1024 * 1024, Buffer.from("4d5a0000", "hex"));
  const report = await inspect(bytes);
  expect(report.examined.status).toBe("complete");
});

it("records only the parameters the caller selected", async () => {
  const path = await file(rawPeImage());
  const service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier),
  );
  for (const input of [
    { path },
    { path, offset: 0, length: 128, max_pe_header_distance: 65_536 },
    { path, max_probe_encoded_bytes: 256 * MiB },
    { path, max_probe_decoded_bytes: 0 },
  ]) {
    const result = await service.inspect(input);
    if (!result.ok) throw result.error;
    expect(result.value.parameters).toEqual(input);
  }
});

it("suggests a strings window that inspect_file_strings admits", async () => {
  const path = await file(Buffer.alloc(5 * 40_000, "abcd\n"));
  const service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier),
  );
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  const probe = rawInventorySchema
    .parse(result.value.normalized_result)
    .next_probes.find(({ operation }) => operation === "inspect_file_strings");
  const strings = closedAfterTest(new FileStringsService());
  expect((await strings.inspect({ path })).ok).toBe(false);
  expect(probe?.range).toEqual({ offset: 0, length: 5 * 32_768 });
  expect((await strings.inspect({ path, ...probe?.range })).ok).toBe(true);
});

it("suggests an entropy window that inspect_byte_entropy admits", async () => {
  const path = await file(Buffer.alloc(0));
  await truncate(path, 129 * 1024 * 1024);
  const filler = rawFiller(65_536);
  const service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier, {
      stat,
      open: async (...args) => {
        const handle = await open(...args);
        vi.spyOn(handle, "read").mockImplementation((async (
          target: Buffer,
          at: number,
          length: number,
        ) => {
          target.fill(filler, at, at + length);
          return { bytesRead: length, buffer: target };
        }) as unknown as typeof handle.read);
        return handle;
      },
    }),
  );
  const result = await service.inspect({ path });
  if (!result.ok) throw result.error;
  const { next_probes } = rawInventorySchema.parse(
    result.value.normalized_result,
  );
  const probe = next_probes.find(
    ({ operation }) => operation === "inspect_byte_entropy",
  );
  expect(probe?.range).toEqual({ offset: 0, length: 128 * 1024 * 1024 });
  expect(
    (
      await closedAfterTest(new ByteEntropyService()).inspect({
        path,
        ...probe?.range,
      })
    ).ok,
  ).toBe(true);
});

it("names the root checks behind an unrecognised verdict", async () => {
  const unknown = await inspect(rawFiller(4096));
  expect(unknown.limitations).toContainEqual(
    expect.stringContaining("UEFI firmware volumes"),
  );
  expect(unknown.next_probes).toContainEqual(
    expect.objectContaining({
      operation: "inspect_artifact",
      range: null,
      requires_copy: false,
    }),
  );
  expect(unknown.next_probes).toContainEqual(
    expect.objectContaining({
      operation: "read_file_bytes",
      range: { offset: 0, length: 256 },
    }),
  );
  expect((await inspect(rawElfImage())).limitations).not.toContainEqual(
    expect.stringContaining("UEFI firmware volumes"),
  );
});

it("continues past the candidate cap without loss or duplicates", async () => {
  const count = MAX_RAW_INVENTORY_CANDIDATES + 100;
  const bytes = Buffer.alloc(4 * count, Buffer.from("1f8b0800", "hex"));
  const first = await inspect(bytes);
  const next = 4 * MAX_RAW_INVENTORY_CANDIDATES;
  expect(first.examined).toMatchObject({
    status: "partial",
    length: next,
    next_offset: next,
  });
  expect(first.next_probes).toContainEqual(
    expect.objectContaining({
      operation: "inspect_raw_inventory",
      range: { offset: next, length: bytes.length - next },
    }),
  );
  const second = await inspect(bytes, { offset: next });
  expect(second.examined.next_offset).toBeNull();
  expect(
    [...first.candidates, ...second.candidates].map(({ offset }) => offset),
  ).toEqual(Array.from({ length: count }, (_, index) => 4 * index));
});

it.each([
  ["PE", rawPeImage().subarray(0, 0x300), "pe"],
  ["DXBC", rawDxbcContainer().subarray(0, 0x80), "dxbc"],
])("marks a truncated %s as exceeding the file", async (_n, bytes, format) => {
  expect((await inspect(bytes)).candidates).toEqual([
    { format, offset: 0, length: null, extent: "exceeds-file" },
  ]);
});

it.each([
  "during candidate reads",
  "during probing",
  "during final close",
] as const)(
  "honors cancellation %s and closes any admitted descriptor",
  async (stage) => {
    const path = await file(
      stage === "during probing" ? deflateSync(rawFiller(4000)) : rawPeImage(),
    );
    const controller = new AbortController();
    const reason = new Error("cancelled");
    let reads = 0;
    let closes = 0;
    const service = closedAfterTest(
      new RawInventoryService(createRootFormatClassifier, {
        stat,
        open: async (...args) => {
          const handle = await open(...args);
          const read = handle.read.bind(handle);
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
            reads += 1;
            if (stage !== "during final close" && reads === 2)
              controller.abort(reason);
            return read(...readArgs);
          });
          vi.spyOn(handle, "close").mockImplementation(async () => {
            closes += 1;
            if (stage === "during final close") controller.abort(reason);
            await close();
          });
          return handle;
        },
      }),
    );
    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error.cause).toBe(reason);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cancelled",
    });
    expect(closes).toBe(1);
    expect(result.error.partialObservation === undefined).toBe(
      stage !== "during final close",
    );
    if (stage === "during probing") expect(reads).toBe(2);
  },
);

it("retries a failed close before the next inspection", async () => {
  const path = await file(rawPeImage());
  let failClose = true;
  let opens = 0;
  const service = new RawInventoryService(createRootFormatClassifier, {
    stat,
    open: async (...args) => {
      opens += 1;
      const handle = await open(...args);
      const close = handle.close.bind(handle);
      vi.spyOn(handle, "close").mockImplementation(async () => {
        if (failClose) throw new Error("injected close failure");
        await close();
      });
      return handle;
    },
  });
  onTestFinished(async () => {
    failClose = false;
    await service.close();
  });
  expect(await service.inspect({ path })).toMatchObject({
    ok: false,
    error: { cleanupIncomplete: true },
  });
  expect(await service.inspect({ path })).toMatchObject({ ok: false });
  expect(opens).toBe(1);
  failClose = false;
  expect((await service.inspect({ path })).ok).toBe(true);
  expect(opens).toBe(2);
});

it("reports a file changed during candidate reads", async () => {
  const path = await file(rawPeImage());
  let reads = 0;
  const service = closedAfterTest(
    new RawInventoryService(createRootFormatClassifier, {
      stat,
      open: async (...args) => {
        const handle = await open(...args);
        const read = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation(async (...readArgs) => {
          reads += 1;
          if (reads === 2) await appendFile(path, "changed");
          return read(...readArgs);
        });
        return handle;
      },
    }),
  );
  expect(await service.inspect({ path })).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisArtifactChangedError" },
  });
});
