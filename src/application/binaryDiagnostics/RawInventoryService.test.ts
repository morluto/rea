import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { deflateSync, gzipSync } from "node:zlib";
import { join } from "node:path";
import { expect, it } from "vitest";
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
