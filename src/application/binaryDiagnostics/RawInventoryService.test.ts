import { createHash, randomFillSync } from "node:crypto";
import { open, stat, writeFile } from "node:fs/promises";
import { deflateSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../../tests/fixtures/temporaryDirectory.js";
import { rawInventorySchema } from "../../domain/native/rawInventory.js";
import { readFileBytesSchema } from "../../domain/native/fileBytes.js";
import { RawInventoryService } from "./RawInventoryService.js";

/** The issue's synthetic archive: a 64-byte header, twelve zlib streams with zero padding, one high-entropy tail. */
const syntheticArchive = async (): Promise<{ path: string; size: number }> => {
  const root = await createTestTempDirectory("rea-raw-inventory-arc9-");
  const path = join(root, "sample.arc9");
  const out: Buffer[] = [
    Buffer.concat([Buffer.from("ARC9"), Buffer.alloc(60)]),
  ];
  let size = 64;
  for (let index = 0; index < 12; index += 1) {
    const stream = deflateSync(
      Buffer.from(`stream ${index} `.repeat(200 + index * 50)),
      { level: 9 },
    );
    out.push(stream);
    size += stream.length;
    const padding = ((16 - (size % 16)) % 16) + 16;
    out.push(Buffer.alloc(padding));
    size += padding;
  }
  const tail = Buffer.alloc(4096);
  for (let index = 0; index < tail.length; index += 1)
    tail[index] = (index * 2654435761) % 251;
  out.push(tail);
  size += tail.length;
  await writeFile(path, Buffer.concat(out));
  return { path, size };
};

const minimalPe = (): Buffer => {
  const header = Buffer.alloc(0x600);
  header[0] = 0x4d;
  header[1] = 0x5a;
  header.writeUInt32LE(0x80, 0x3c);
  header.write("PE\0\0", 0x80, "latin1");
  header.writeUInt16LE(1, 0x80 + 6); // one section
  header.writeUInt16LE(0xe0, 0x80 + 20);
  const table = 0x80 + 24 + 0xe0;
  header.write(".text", table, "latin1");
  header.writeUInt32LE(0x400, table + 16); // raw bytes
  header.writeUInt32LE(0x200, table + 20); // raw offset
  return header;
};

/** Prefix noise, a PE at 0x3000, a DXBC at 0xd000, a SPIR-V at 0xe000, like the issue's blob. */
const embeddedBlob = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-raw-inventory-blob-");
  const path = join(root, "blob.bin");
  const blob = Buffer.alloc(0x10000, 0xaa);
  minimalPe().copy(blob, 0x3000);
  blob.fill(0, 0x3600, 0xd000);
  const dxbc = Buffer.alloc(512);
  dxbc.write("DXBC", 0, "latin1");
  dxbc.writeUInt32LE(512, 24);
  dxbc.copy(blob, 0xd000);
  blob.fill(0, 0xd200, 0xe000);
  blob.writeUInt32LE(0x07230203, 0xe000);
  blob.writeUInt32LE(0x00010500, 0xe004);
  await writeFile(path, blob);
  return path;
};

it("reports the synthetic archive's twelve zlib streams with exact extents", async () => {
  const { path, size } = await syntheticArchive();
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    expect(report.verdict).toBe("unrecognised");
    expect(report.artifact.bytes).toBe(size);
    expect(report.artifact.sha256).toBe(
      createHash("sha256")
        .update(
          await import("node:fs/promises").then((fs) => fs.readFile(path)),
        )
        .digest("hex"),
    );
    expect(report.leading_bytes_hex).toMatch(/^41524339/);
    expect(report.complete).toBe(true);
    expect(report.next_offset).toBeNull();
    const streams = report.candidates.filter(
      (candidate) => candidate.kind === "zlib-stream",
    );
    expect(streams).toHaveLength(12);
    for (const stream of streams) {
      expect(stream.probe?.clean_end).toBe(true);
      expect(stream.extent).toBe(stream.probe?.encoded_extent);
      expect(stream.probe?.decoded_bytes).toBeGreaterThan(0);
    }
    // The streams, their padding and the header explain everything but the magic and the tail.
    expect(report.coverage.zero_padding.length).toBeGreaterThanOrEqual(12);
    expect(report.coverage.gaps).toHaveLength(2);
    expect(report.coverage.gaps[0]).toMatchObject({ offset: 0, length: 4 });
    const tail = report.coverage.gaps[1]!;
    expect(tail.offset + tail.length).toBe(size);
    expect(tail.length).toBeGreaterThanOrEqual(4080);
    expect(tail.length).toBeLessThanOrEqual(4096);
    expect(tail.entropy).toBeGreaterThan(7);
    expect(tail.next_probe).toMatchObject({
      operation: "read_file_bytes",
      parameters: { path, offset: tail.offset },
    });
    expect(report.next_probes).toContainEqual({
      operation: "inspect_byte_entropy",
      parameters: { path },
    });
  } finally {
    await service.close();
  }
});

it("finds the embedded PE, DXBC and SPIR-V candidates with declared extents", async () => {
  const path = await embeddedBlob();
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const byKind = new Map(
      report.candidates.map((candidate) => [candidate.kind, candidate]),
    );
    expect(byKind.get("pe-image")).toMatchObject({
      offset: 0x3000,
      extent: 0x600,
    });
    expect(byKind.get("dxbc-container")).toMatchObject({
      offset: 0xd000,
      extent: 512,
    });
    expect(byKind.get("spirv-module")).toMatchObject({
      offset: 0xe000,
      extent: null,
    });
    expect(
      report.candidates.every(
        (candidate) => candidate.next_probe.operation === "read_file_bytes",
      ),
    ).toBe(true);
  } finally {
    await service.close();
  }
});

it("pages candidates and resumes at next_offset", async () => {
  const { path } = await syntheticArchive();
  const service = new RawInventoryService();
  try {
    const first = await service.inspect({ path, max_candidates: 5 });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    const page1 = rawInventorySchema.parse(first.value.normalized_result);
    expect(page1.candidates).toHaveLength(5);
    expect(page1.complete).toBe(false);
    expect(page1.next_offset).toBeGreaterThan(page1.candidates[4]!.offset);
    const second = await service.inspect({
      path,
      max_candidates: 64,
      offset: page1.next_offset!,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const page2 = rawInventorySchema.parse(second.value.normalized_result);
    expect(page2.complete).toBe(true);
    const total = [
      ...page1.candidates.map((candidate) => candidate.offset),
      ...page2.candidates.map((candidate) => candidate.offset),
    ];
    expect(new Set(total).size).toBe(12);
  } finally {
    await service.close();
  }
});

it("names the recognized root format with an inspect_artifact next probe", async () => {
  const sqlite = Buffer.alloc(512);
  sqlite.write("SQLite format 3\0", 0, "latin1");
  sqlite.writeUInt16BE(4096, 16); // page size
  sqlite[18] = 1;
  sqlite[19] = 1; // file format read/write version
  sqlite.writeUInt32BE(1, 28); // database pages
  const path = await createTestTempFile(
    "rea-raw-inventory-sqlite-",
    "bin",
    sqlite,
  );
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    expect(report.recognized_format).toBe("sqlite");
    expect(report.next_probes).toContainEqual({
      operation: "inspect_artifact",
      parameters: { path },
    });
  } finally {
    await service.close();
  }
});

it("reads a byte window with the file-wide SHA-256 and pages with next_offset", async () => {
  const bytes = Buffer.alloc(8192);
  for (let index = 0; index < bytes.length; index += 1)
    bytes[index] = index % 256;
  const path = await createTestTempFile("rea-file-bytes-", "bin", bytes);
  const service = new RawInventoryService();
  try {
    const first = await service.readFileBytes({
      path,
      offset: 100,
      length: 256,
    });
    expect(first.ok, JSON.stringify(first)).toBe(true);
    if (!first.ok) return;
    const page = readFileBytesSchema.parse(first.value.normalized_result);
    expect(page.artifact.sha256).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    expect(page.data_hex).toBe(bytes.subarray(100, 356).toString("hex"));
    expect(page.ascii).toHaveLength(256);
    expect(page.complete).toBe(false);
    expect(page.next_offset).toBe(356);
    const last = await service.readFileBytes({
      path,
      offset: 8000,
      length: 4096,
    });
    expect(last.ok, JSON.stringify(last)).toBe(true);
    if (!last.ok) return;
    const final = readFileBytesSchema.parse(last.value.normalized_result);
    expect(final.window).toEqual({ offset: 8000, length: 192 });
    expect(final.complete).toBe(true);
    expect(final.next_offset).toBeNull();
  } finally {
    await service.close();
  }
});

it("rejects a changed file through expected_sha256", async () => {
  const path = await createTestTempFile(
    "rea-file-bytes-digest-",
    "bin",
    Buffer.from("current contents"),
  );
  const service = new RawInventoryService();
  try {
    const result = await service.readFileBytes({
      path,
      offset: 0,
      length: 4,
      expected_sha256: createHash("sha256")
        .update("earlier contents")
        .digest("hex"),
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(result.error)).toContain("expected_sha256");
  } finally {
    await service.close();
  }
});

it("refuses a window that starts beyond the end of the file", async () => {
  const path = await createTestTempFile(
    "rea-file-bytes-range-",
    "bin",
    Buffer.alloc(16),
  );
  const service = new RawInventoryService();
  try {
    const result = await service.readFileBytes({ path, offset: 17, length: 1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(result.error)).toContain(
      "beyond the end of the file",
    );
  } finally {
    await service.close();
  }
});

it("honors cancellation before admission", async () => {
  const { path } = await syntheticArchive();
  const service = new RawInventoryService();
  try {
    const result = await service.inspect(
      { path },
      { signal: AbortSignal.abort() },
    );
    expect(result.ok).toBe(false);
  } finally {
    await service.close();
  }
});

/** A deflated stream whose encoded form spans several scan chunks. */
const largeZlibArchive = async (): Promise<{
  path: string;
  stream: Buffer;
  decodedBytes: number;
}> => {
  const root = await createTestTempDirectory("rea-raw-inventory-multichunk-");
  const path = join(root, "large.bin");
  // High-entropy bytes keep the encoded stream larger than one scan chunk.
  const source = randomFillSync(Buffer.alloc(256 * 1024));
  const stream = deflateSync(source, { level: 9 });
  await writeFile(path, stream);
  return { path, stream, decodedBytes: source.length };
};

it("probes a stream across many chunks and reports its exact extent", async () => {
  const { path, stream, decodedBytes } = await largeZlibArchive();
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const candidate = report.candidates.find(
      (entry) => entry.kind === "zlib-stream",
    );
    expect(candidate).toBeDefined();
    expect(candidate?.extent).toBe(stream.length);
    expect(candidate?.probe).toMatchObject({
      encoded_extent: stream.length,
      decoded_bytes: decodedBytes,
      clean_end: true,
    });
  } finally {
    await service.close();
  }
});

it("detects and probes a zlib stream with a smaller deflate window", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-window-");
  const path = join(root, "small-window.bin");
  const source = Buffer.from("narrow window ".repeat(400));
  const stream = deflateSync(source, { level: 9, windowBits: 9 });
  expect(stream[0]).toBe(0x18);
  await writeFile(path, stream);
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const candidate = report.candidates.find(
      (entry) => entry.kind === "zlib-stream",
    );
    expect(candidate?.probe).toMatchObject({
      encoded_extent: stream.length,
      decoded_bytes: source.length,
      clean_end: true,
    });
  } finally {
    await service.close();
  }
});

it("ends a gzip member cleanly before unrelated trailing bytes", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-gzip-");
  const path = join(root, "member.gz");
  const source = Buffer.from("member payload ".repeat(200));
  const member = gzipSync(source);
  const trailing = Buffer.alloc(512, 0xaa);
  await writeFile(path, Buffer.concat([member, trailing]));
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const candidate = report.candidates.find(
      (entry) => entry.kind === "gzip-stream",
    );
    expect(candidate?.offset).toBe(0);
    expect(candidate?.extent).toBe(member.length);
    expect(candidate?.probe).toMatchObject({
      encoded_extent: member.length,
      decoded_bytes: source.length,
      clean_end: true,
    });
    // The trailing bytes are an ordinary gap, not a broken second member.
    expect(report.coverage.gaps).toContainEqual({
      offset: member.length,
      length: trailing.length,
      entropy: expect.any(Number) as number,
      next_probe: expect.anything() as unknown,
    });
  } finally {
    await service.close();
  }
});

it("reports a gzip member with a bad trailer as not cleanly ended", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-badtrailer-");
  const path = join(root, "bad-trailer.gz");
  const member = Buffer.from(gzipSync(Buffer.from("payload ".repeat(100))));
  member.writeUInt32LE(
    (member.readUInt32LE(member.length - 8) ^ 0xff) >>> 0,
    member.length - 8,
  );
  await writeFile(path, member);
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const candidate = report.candidates.find(
      (entry) => entry.kind === "gzip-stream",
    );
    expect(candidate?.extent).toBeNull();
    expect(candidate?.probe?.clean_end).toBe(false);
    expect(candidate?.probe?.decoded_bytes).toBe(800);
  } finally {
    await service.close();
  }
});

const inspectGzipFile = async (name: string, bytes: Buffer) => {
  const root = await createTestTempDirectory("rea-raw-inventory-gzhdr-");
  const path = join(root, name);
  await writeFile(path, bytes);
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) throw new Error("inspect failed");
    return rawInventorySchema.parse(result.value.normalized_result);
  } finally {
    await service.close();
  }
};

it("does not explain a gzip member with a reserved flag bit set", async () => {
  const member = Buffer.from(gzipSync(Buffer.from("payload ".repeat(100))));
  member[3] = member[3]! | 0x20;
  const report = await inspectGzipFile("reserved.gz", member);
  const candidate = report.candidates.find(
    (entry) => entry.kind === "gzip-stream",
  );
  expect(candidate?.extent).toBeNull();
  expect(candidate?.probe?.clean_end).toBe(false);
});

it("verifies the gzip header checksum when the member declares one", async () => {
  const plain = Buffer.from(gzipSync(Buffer.from("payload ".repeat(100))));
  const withCrc = (good: boolean): Buffer => {
    const header = Buffer.from(plain.subarray(0, 10));
    header[3] = header[3]! | 0x2;
    let crc = 0xffffffff;
    for (const byte of header) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit += 1)
        crc = (crc & 1) !== 0 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    }
    const check = Buffer.alloc(2);
    check.writeUInt16LE(((crc ^ 0xffffffff) & 0xffff) ^ (good ? 0 : 1));
    return Buffer.concat([header, check, plain.subarray(10)]);
  };
  const ok = withCrc(true);
  const goodReport = await inspectGzipFile("fhcrc-ok.gz", ok);
  expect(
    goodReport.candidates.find((entry) => entry.kind === "gzip-stream")?.probe,
  ).toMatchObject({ clean_end: true, encoded_extent: ok.length });
  const badReport = await inspectGzipFile("fhcrc-bad.gz", withCrc(false));
  const bad = badReport.candidates.find(
    (entry) => entry.kind === "gzip-stream",
  );
  expect(bad?.extent).toBeNull();
  expect(bad?.probe?.clean_end).toBe(false);
});

it("probes a gzip member whose header exceeds one scan chunk", async () => {
  const plain = Buffer.from(gzipSync(Buffer.from("payload ".repeat(100))));
  const header = Buffer.from(plain.subarray(0, 10));
  header[3] = header[3]! | 0x4;
  const extra = Buffer.alloc(2 + 0xffff, 0x41);
  extra.writeUInt16LE(0xffff);
  const member = Buffer.concat([header, extra, plain.subarray(10)]);
  const report = await inspectGzipFile("long-header.gz", member);
  expect(
    report.candidates.find((entry) => entry.kind === "gzip-stream")?.probe,
  ).toMatchObject({
    clean_end: true,
    encoded_extent: member.length,
    decoded_bytes: 800,
  });
});

it("computes gap entropy over the whole gap, not its first chunk", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-gapentropy-");
  const path = join(root, "gap.bin");
  const gap = Buffer.alloc(200_000, 0x41);
  randomFillSync(gap, 65_536);
  await writeFile(path, Buffer.concat([Buffer.from("ZZZZ"), gap]));
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({
      path,
      max_gap_entropy_bytes: 1_000_000,
    });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    const whole = report.coverage.gaps.find((entry) => entry.length > 65_536);
    // A first-64-KiB sample would read as 0 (all 'A'); the whole gap is varied.
    expect(whole?.entropy).toBeGreaterThan(3);
  } finally {
    await service.close();
  }
});

it("routes a whole native image to inspect_artifact instead of unknown", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-native-");
  const pePath = join(root, "tool.exe");
  await writeFile(pePath, minimalPe());
  const elfPath = join(root, "tool.elf");
  const elf = Buffer.alloc(64);
  elf.set([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01], 0);
  await writeFile(elfPath, elf);
  const service = new RawInventoryService();
  try {
    const peResult = await service.inspect({ path: pePath });
    expect(peResult.ok, JSON.stringify(peResult)).toBe(true);
    if (peResult.ok) {
      const report = rawInventorySchema.parse(peResult.value.normalized_result);
      expect(report.recognized_format).toBe("pe");
      expect(report.next_probes).toContainEqual({
        operation: "inspect_artifact",
        parameters: { path: pePath },
      });
    }
    const elfResult = await service.inspect({ path: elfPath });
    expect(elfResult.ok, JSON.stringify(elfResult)).toBe(true);
    if (elfResult.ok) {
      const report = rawInventorySchema.parse(
        elfResult.value.normalized_result,
      );
      expect(report.recognized_format).toBe("elf");
    }
  } finally {
    await service.close();
  }
});

it("warns about the probe budget only when eligible streams went unprobed", async () => {
  const { path } = await syntheticArchive();
  const service = new RawInventoryService();
  try {
    const exact = await service.inspect({ path, max_probed_streams: 12 });
    expect(exact.ok, JSON.stringify(exact)).toBe(true);
    if (exact.ok) {
      const report = rawInventorySchema.parse(exact.value.normalized_result);
      expect(report.probed_streams).toBe(12);
      expect(
        report.limitations.some((line) => line.includes("probe budget")),
      ).toBe(false);
    }
    const tight = await service.inspect({ path, max_probed_streams: 4 });
    expect(tight.ok, JSON.stringify(tight)).toBe(true);
    if (tight.ok) {
      const report = rawInventorySchema.parse(tight.value.normalized_result);
      expect(report.probed_streams).toBe(4);
      expect(
        report.limitations.some((line) => line.includes("probe budget")),
      ).toBe(true);
    }
    const disabled = await service.inspect({ path, probe_streams: false });
    expect(disabled.ok, JSON.stringify(disabled)).toBe(true);
    if (disabled.ok) {
      const report = rawInventorySchema.parse(disabled.value.normalized_result);
      expect(report.probed_streams).toBe(0);
      expect(
        report.limitations.some((line) => line.includes("probe budget")),
      ).toBe(false);
    }
  } finally {
    await service.close();
  }
});

it("caps retained coverage ranges and reports the truncation", async () => {
  const root = await createTestTempDirectory("rea-raw-inventory-coverage-");
  const path = join(root, "speckled.bin");
  const runs = 4100;
  const out = Buffer.alloc(runs * 32);
  for (let run = 0; run < runs; run += 1) out[run * 32 + 16] = 0x41;
  await writeFile(path, out);
  const service = new RawInventoryService();
  try {
    const result = await service.inspect({ path });
    expect(result.ok, JSON.stringify(result)).toBe(true);
    if (!result.ok) return;
    const report = rawInventorySchema.parse(result.value.normalized_result);
    expect(report.coverage.truncated).toBe(true);
    expect(report.coverage.zero_padding).toHaveLength(4096);
    expect(
      report.limitations.some((line) => line.includes("Coverage tracking")),
    ).toBe(true);
  } finally {
    await service.close();
  }
});

it.each([false, true])(
  "retains completed Evidence when final close is cancelled (close fails: %s)",
  async (closeFails) => {
    const root = await createTestTempDirectory("rea-raw-inventory-close-");
    const path = join(root, "bytes.bin");
    await writeFile(path, Buffer.alloc(512, 0x41));
    const controller = new AbortController();
    const reason = new Error("cancelled during close");
    const closeFailure = new Error("injected close failure");
    let failClose = closeFails;
    let closes = 0;
    const service = new RawInventoryService({
      stat,
      open: async (...args) => {
        const file = await open(...args);
        const close = file.close.bind(file);
        vi.spyOn(file, "close").mockImplementation(async () => {
          closes += 1;
          controller.abort(reason);
          if (failClose) throw closeFailure;
          await close();
        });
        return file;
      },
    });

    const result = await service.inspect(
      { path },
      { signal: controller.signal },
    );

    if (result.ok) throw new Error("Expected cancellation during finalization");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      cleanupIncomplete: closeFails,
    });
    expect(result.error.cause).toBe(reason);
    expect(result.error.partialObservation).toMatchObject({
      operation: "inspect_raw_inventory",
      normalized_result: {
        artifact: {
          path,
          bytes: 512,
          sha256: createHash("sha256")
            .update(Buffer.alloc(512, 0x41))
            .digest("hex"),
        },
        window: { offset: 0, length: 512 },
      },
    });
    expect(closes).toBe(1);
    failClose = false;
    await service.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(closes).toBe(closeFails ? 2 : 1);
  },
);
