import { writeOrderedZip } from "../../tests/fixtures/artifactEntryOrder.js";
import { zipSymlinkMetadataFixture } from "../../tests/fixtures/zipSymlinkMetadata.js";
import {
  zstandardZipFixture,
  zstandardWindowFrameFixture,
} from "../../tests/fixtures/zipZstandard.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
} from "../resources/ArtifactReader.js";
import { createDeferred } from "../../tests/fixtures/binarySession.js";
import { awaitAcknowledgement } from "../../tests/fixtures/lifecycleAcknowledgement.js";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { constants, zstdCompressSync } from "node:zlib";
import { appendFile, readFile, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { buffer } from "node:stream/consumers";
import { finished } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";

import {
  ERR_INVALID_COMPRESSED_DATA,
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { resolveArtifactReaderLimits } from "../domain/artifactReaderLimits.js";
import { zipRecordShortfall } from "../domain/zipPackageFormat.js";
import { createReader } from "./inventory/reader.js";

import { openRegularFile } from "../filesystem/RegularFile.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { hashReadable } from "./ArtifactHash.js";
import {
  translateArtifactFailure,
  ZipArtifactReader,
} from "../resources/index.js";

import { waitFor } from "../../tests/support/testWait.js";

const MINIMUM_ARTIFACT_EXPANDED_BYTES = 256 * 1024 * 1024;

const writeZipWithDeclaredSize = async (
  directory: string,
  declaredBytes: readonly number[],
): Promise<string> => {
  const path = join(directory, "fixture.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [index] of declaredBytes.entries())
    await writer.add(
      `member-${index}.bin`,
      new TextReader("real member bytes"),
    );
  await writeFile(path, await writer.close());
  const bytes = await readFile(path);
  let offset = 0;
  for (const declared of declaredBytes) {
    const centralDirectory = bytes.indexOf(
      Buffer.from([0x50, 0x4b, 0x01, 0x02]),
      offset,
    );
    if (centralDirectory < 0)
      throw new Error("Expected a ZIP central directory");
    bytes.writeUInt32LE(declared, centralDirectory + 24);
    offset = centralDirectory + 46;
  }
  await writeFile(path, bytes);
  return path;
};

const enumerate = async (reader: ZipArtifactReader): Promise<number> => {
  let files = 0;
  for await (const entry of reader.entries())
    if (entry.kind === "file") files += 1;
  return files;
};

const holdZipProducerSettlement = (failure?: Error) => {
  const reached = createDeferred<void>();
  const release = createDeferred<void>();
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory) {
          const getData = entry.getData.bind(entry);
          entry.getData = async (writer, dataOptions) => {
            const result = await getData(writer, dataOptions).finally(
              async () => {
                reached.resolve();
                await release.promise;
              },
            );
            if (failure !== undefined) throw failure;
            return result;
          };
        }
        yield entry;
      }
      return true;
    });
  return { reached: reached.promise, release: release.resolve, enumeration };
};

const admittedZip = async () => {
  const directory = await createTestTempDirectory("rea-zip-short-read-");
  const path = join(directory, "valid.zip");
  const content = "Complete ZIP member bytes, including café.";
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("member.txt", new TextReader(content));
  await writeFile(path, await writer.close());
  const { handle, initial } = await openRegularFile(path, {
    symlinks: "reject",
  });
  const positional: {
    read(
      buffer: Buffer,
      offset: number,
      length: number,
      position: number,
    ): Promise<{ bytesRead: number; buffer: Buffer }>;
  } = handle;
  return { path, content, handle, positional, initial };
};

const readFirstZstandardMember = async (archive: Buffer): Promise<Buffer> => {
  const root = await createTestTempDirectory("rea-zip-zstd-");
  const path = join(root, "method93.zip");
  await writeFile(path, archive);
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const entries = await collectEntries(reader);
  const entry = entries[0];
  if (entry === undefined) throw new Error("Missing ZIP member");
  return await buffer(await reader.open(entry));
};

it.each([
  ["ZIP local file header", [0x50, 0x4b, 0x03, 0x04], 30],
  ["ZIP EOCD record", [0x50, 0x4b, 0x05, 0x06], 22],
  ["ZIP64 EOCD record", [0x50, 0x4b, 0x06, 0x06], 56],
  ["ZIP data descriptor", [0x50, 0x4b, 0x07, 0x08], 16],
] as const)(
  "reports truncation below the %s fixed length",
  async (label, magic, requiredBytes) => {
    const prefix = Buffer.from(magic);
    const path = join(
      await createTestTempDirectory("rea-zip-short-header-"),
      "short.zip",
    );
    for (const availableBytes of [prefix.length, requiredBytes - 1]) {
      const bytes = Buffer.alloc(availableBytes);
      prefix.copy(bytes);
      await writeFile(path, bytes);
      const reader = new ZipArtifactReader(path, "zip");
      try {
        await expect(collectEntries(reader)).rejects.toMatchObject({
          reason: "truncated",
          message: `${label} needs ${String(requiredBytes)} bytes; the file holds ${String(availableBytes)}`,
          parseFailure: {
            kind: "truncated",
            format: "zip",
            offset: 0,
            field: "header",
            extent: { availableBytes, requiredBytes },
          },
        });
      } finally {
        await reader.close();
      }
    }
    await expect(
      zipRecordShortfall(requiredBytes, () => Promise.resolve(prefix)),
    ).resolves.toBeUndefined();
  },
);

it("reports a fixed record cut short inside a carrier region as truncated", async () => {
  const path = join(await createTestTempDirectory("rea-zip-region-"), "a.exe");
  const region = { offset: 64, bytes: 10 };
  const carrier = Buffer.alloc(256);
  carrier.write("PK\x03\x04", region.offset, "latin1");
  await writeFile(path, carrier);
  const reader = new ZipArtifactReader(path, "squirrel-setup", { region });
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { extent: { availableBytes: 10, requiredBytes: 30 } },
    });
  } finally {
    await reader.close();
  }
});

it("refuses a region outside its carrier and leaves the admitted file open", async () => {
  const fixture = await admittedZip();
  const reader = new ZipArtifactReader(fixture.path, "squirrel-setup", {
    admitted: fixture,
    region: { offset: 1, bytes: fixture.initial.size },
  });
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "malformed",
      parseFailure: { offset: 1 },
    });
    await reader.close();
    await expect(fixture.handle.stat()).resolves.toMatchObject({
      size: fixture.initial.size,
    });
  } finally {
    await fixture.handle.close();
  }
});

it("reads a region's members at their carrier positions without leaving the region", async () => {
  const fixture = await admittedZip();
  const archive = await readFile(fixture.path);
  await fixture.handle.close();
  const region = { offset: 777, bytes: archive.length };
  await writeFile(
    fixture.path,
    Buffer.concat([
      Buffer.alloc(region.offset, 0x50),
      archive,
      Buffer.alloc(4096, 0x4b),
    ]),
  );
  const admitted = await openRegularFile(fixture.path, { symlinks: "reject" });
  const reads = vi.spyOn(admitted.handle, "read");
  const reader = new ZipArtifactReader(fixture.path, "squirrel-setup", {
    admitted,
    region,
  });
  try {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    const [entry] = entries;
    if (entry === undefined) throw new Error("Expected a ZIP member");
    expect((await buffer(await reader.open(entry))).toString()).toBe(
      fixture.content,
    );
    const ranges = reads.mock.calls.map((call) => {
      const [, , length, position] = call as unknown as [
        Buffer,
        number,
        number,
        number,
      ];
      return { start: position, end: position + length };
    });
    expect(ranges.length).toBeGreaterThan(0);
    for (const { start, end } of ranges) {
      expect(start).toBeGreaterThanOrEqual(region.offset);
      expect(end).toBeLessThanOrEqual(region.offset + region.bytes);
    }
  } finally {
    await reader.close();
    await admitted.handle.close();
  }
});

it("only reads ZIP fixed record signatures for potentially short files", async () => {
  const read = vi.fn(() => Promise.resolve(Buffer.from("other format")));
  await expect(zipRecordShortfall(3, read)).resolves.toBeUndefined();
  await expect(zipRecordShortfall(56, read)).resolves.toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  await expect(zipRecordShortfall(10, read)).resolves.toBeUndefined();
  expect(read).toHaveBeenCalledExactlyOnceWith(0, 4);
});

describe("ZIP Zstandard method 93", () => {
  it("streams an empty method-93 member", async () => {
    expect(
      await readFirstZstandardMember(zstandardZipFixture(Buffer.alloc(0))),
    ).toHaveLength(0);
  });

  it.each([
    ["CRC", { crc: 0 }, "Invalid CRC32"],
    ["declared output size", { declaredSize: 1 }, "Invalid uncompressed size"],
  ] as const)(
    "retains %s validation for Zstandard entries",
    async (_label, options, message) => {
      await expect(
        readFirstZstandardMember(
          zstandardZipFixture(Buffer.from("member bytes"), options),
        ),
      ).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "malformed",
        message: expect.stringContaining(message),
      });
    },
  );

  it("keeps deprecated ZIP Zstandard method 20 unavailable", async () => {
    await expect(
      readFirstZstandardMember(
        zstandardZipFixture(Buffer.from("member bytes"), { method: 20 }),
      ),
    ).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("Compression method not supported"),
    });
  });

  it("reports a truncated Zstandard frame as an archive fault", async () => {
    const compressed = Buffer.from("28b52ffd", "hex");
    await expect(
      readFirstZstandardMember(
        zstandardZipFixture(Buffer.alloc(0), { compressed }),
      ),
    ).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "malformed",
      message: expect.stringContaining("Invalid compressed data"),
    });
  });

  it("reports a failed Zstandard frame checksum as an archive fault", async () => {
    const content = Buffer.from("checksummed member bytes");
    const compressed = zstdCompressSync(content, {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
    compressed[compressed.length - 1]! ^= 1;
    await expect(
      readFirstZstandardMember(zstandardZipFixture(content, { compressed })),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining("Invalid compressed data"),
      cause: { code: "ZSTD_error_checksum_wrong" },
    });
  });

  it("reports a required Zstandard dictionary as unavailable", async () => {
    const compressed = Buffer.from("28b52ffd210100010000", "hex");
    const failure = await readFirstZstandardMember(
      zstandardZipFixture(Buffer.alloc(0), { compressed }),
    ).catch((cause: unknown) => cause);
    expect(failure).toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "unavailable",
      message: expect.stringContaining("Zstandard dictionary"),
      cause: { code: "ZSTD_error_dictionary_wrong" },
    });
    expect(
      translateArtifactFailure(
        "extract_artifact",
        "/selected/artifact",
        failure,
      ),
    ).toMatchObject({
      reason: "unavailable",
      detail: expect.stringContaining("Zstandard dictionary"),
    });
  });

  it.each([
    [
      "reserved_frame_descriptor",
      "28b52ffddf339d0000686d656d626572206279746573200100e1995f",
    ],
    [
      "ZSTD_error_corruption_detected",
      "28b52ffd20cc9d0000686d656d626572206279746573200100e1995f",
    ],
    [
      "ZSTD_error_dictionary_corrupted",
      "28b52ffd20339d0000976d656d626572206279746573200100e1995f",
    ],
  ] as const)("keeps the %s format fault and its cause", async (code, hex) => {
    const content = Buffer.from(
      "member bytes member bytes member bytes member bytes",
    );
    await expect(
      readFirstZstandardMember(
        zstandardZipFixture(content, { compressed: Buffer.from(hex, "hex") }),
      ),
    ).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining("Invalid compressed data"),
      cause: { code },
    });
  });
});

describe("ZIP Zstandard frame completion", () => {
  const first = Buffer.from("first text frame\n");
  const second = Buffer.from("second text frame: café\n");
  const firstFrame = zstdCompressSync(first);
  const secondFrame = zstdCompressSync(second, {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  const skipped = Buffer.alloc(1024 * 1024 - firstFrame.length - 2);
  skipped.writeUInt32LE(0x184d2a5f, 0);
  skipped.writeUInt32LE(skipped.length - 8, 4);
  const content = Buffer.concat([first, second]);

  it.each([
    ["two ordinary", [firstFrame, secondFrame]],
    ["ordinary and skippable", [firstFrame, skipped, secondFrame]],
  ] as const)("streams complete %s frames in order", async (_label, frames) => {
    const compressed = Buffer.concat(frames);
    const decoded = await readFirstZstandardMember(
      zstandardZipFixture(content, { compressed }),
    );
    expect(decoded.equals(content)).toBe(true);
  });

  it.each([
    ["a partial frame magic", first, secondFrame.subarray(0, 3)],
    ["an incomplete ordinary frame", first, secondFrame.subarray(0, 5)],
    [
      "an incomplete skippable frame",
      first,
      skipped.subarray(0, skipped.length - 1),
    ],
    [
      "an incomplete checksum",
      content,
      secondFrame.subarray(0, secondFrame.length - 1),
    ],
  ] as const)(
    "refuses %s after a complete frame",
    async (_label, output, suffix) => {
      const compressed = Buffer.concat([firstFrame, suffix]);
      await expect(
        readFirstZstandardMember(zstandardZipFixture(output, { compressed })),
      ).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "malformed",
        message: expect.stringContaining("Invalid compressed data"),
      });
    },
  );
});

describe("ZIP Zstandard decoder window", () => {
  it("reports a valid frame above the decoder window as a resource limit", async () => {
    const { content, compressed: largeWindow } =
      zstandardWindowFrameFixture(0x90);
    await expect(
      readFirstZstandardMember(
        zstandardZipFixture(content, { compressed: largeWindow }),
      ),
    ).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "limit",
      boundary: "memory",
      cause: { code: "ZSTD_error_frameParameter_windowTooLarge" },
    });
  });
});

describe("ZIP Zstandard member streams", () => {
  it.each(["abort", "consumer-close"] as const)(
    "settles a streaming Zstandard read after %s and allows another read",
    async (stop) => {
      const producers: { settled: boolean }[] = [];
      const decoders: Duplex[] = [];
      const toWeb = Duplex.toWeb;
      const conversions = vi
        .spyOn(Duplex, "toWeb")
        .mockImplementation((stream, options) => {
          if (stream instanceof Duplex) decoders.push(stream);
          return toWeb(stream, options);
        });
      onTestFinished(() => conversions.mockRestore());
      const enumerate = ZipReader.prototype.getEntriesGenerator;
      const enumeration = vi
        .spyOn(ZipReader.prototype, "getEntriesGenerator")
        .mockImplementation(async function* (
          this: ZipReader<unknown>,
          options,
        ) {
          for await (const entry of enumerate.call(this, options)) {
            if (!entry.directory) {
              const getData = entry.getData.bind(entry);
              vi.spyOn(entry, "getData").mockImplementation((...args) => {
                const producer = { settled: false };
                producers.push(producer);
                const result = getData(...args);
                void result.then(
                  () => {
                    producer.settled = true;
                  },
                  () => {
                    producer.settled = true;
                  },
                );
                return result;
              });
            }
            yield entry;
          }
          return true;
        });
      onTestFinished(() => enumeration.mockRestore());
      const content = randomBytes(512 * 1024);
      const root = await createTestTempDirectory("rea-zip-zstd-cancel-");
      const path = join(root, "method93.zip");
      await writeFile(path, zstandardZipFixture(content));
      const reader = new ZipArtifactReader(path, "zip");
      const controller = new AbortController();
      try {
        const entries = await collectEntries(reader);
        const entry = entries[0];
        if (entry === undefined) throw new Error("Missing ZIP member");
        const output = await reader.open(entry, controller.signal);
        const reason = { caller: "stop ZIP Zstandard read" };
        let received = 0;
        const consumed = (async () => {
          for await (const chunk of output) {
            received += Buffer.from(chunk).length;
            if (stop === "abort") controller.abort(reason);
            else break;
          }
        })();
        if (stop === "abort")
          await expect(consumed).rejects.toMatchObject({
            reason: "cancelled",
            cancellation: { reason },
          });
        else await consumed;
        if (!output.closed) await once(output, "close");
        expect(received).toBeGreaterThan(0);
        expect(received).toBeLessThan(content.length);
        expect(producers).toHaveLength(1);
        expect(decoders).toHaveLength(1);
        await waitFor(() => {
          expect(producers[0]?.settled).toBe(true);
          expect(decoders[0]?.closed).toBe(true);
          expect(decoders[0]?.destroyed).toBe(true);
        });
        expect((await buffer(await reader.open(entry))).equals(content)).toBe(
          true,
        );
        expect(producers).toHaveLength(2);
        expect(decoders).toHaveLength(2);
        await waitFor(() => {
          expect(producers.every(({ settled }) => settled)).toBe(true);
          expect(decoders.every(({ closed }) => closed)).toBe(true);
        });
      } finally {
        controller.abort();
        await reader.close();
      }
    },
  );
});

describe("ZipArtifactReader positional reads", () => {
  it("enumerates and extracts a real ZIP when each descriptor read returns a short prefix", async () => {
    const fixture = await admittedZip();
    const nativeRead = fixture.positional.read.bind(fixture.handle);
    const reads = vi
      .spyOn(fixture.positional, "read")
      .mockImplementation(async (...args) => {
        const [buffer, offset, length, position] = args;
        return nativeRead(buffer, offset, Math.min(length, 3), position);
      });
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    try {
      const entries = await collectEntries(reader);
      expect(entries.map(({ path }) => path)).toEqual(["member.txt"]);
      const entry = entries[0];
      if (entry === undefined) throw new Error("Expected a ZIP member");
      expect(
        Buffer.compare(
          await buffer(await reader.open(entry)),
          Buffer.from(fixture.content),
        ),
      ).toBe(0);
      expect(reads.mock.calls.length).toBeGreaterThan(3);
    } finally {
      reads.mockRestore();
      await reader.close();
      await fixture.handle.close();
    }
  });

  it("reports premature EOF inside the admitted extent as an integrity failure", async () => {
    const fixture = await admittedZip();
    const nativeRead = fixture.positional.read.bind(fixture.handle);
    let calls = 0;
    const reads = vi
      .spyOn(fixture.positional, "read")
      .mockImplementation(async (...args) => {
        const [buffer, offset, length, position] = args;
        if (calls++ > 0) return { buffer, bytesRead: 0 };
        return nativeRead(buffer, offset, Math.min(length, 3), position);
      });
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    try {
      await expect(enumerate(reader)).rejects.toMatchObject({
        reason: "integrity",
      });
      expect(calls).toBe(2);
    } finally {
      reads.mockRestore();
      await reader.close();
      await fixture.handle.close();
    }
  });

  it("returns the requested ZIP bytes when optional read-ahead fails", async () => {
    const fixture = await admittedZip();
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    try {
      const [entry] = await collectEntries(reader);
      if (entry === undefined) throw new Error("Expected a ZIP member");
      const nativeRead = fixture.positional.read.bind(fixture.handle);
      const reads = vi.spyOn(fixture.positional, "read");
      onTestFinished(() => reads.mockRestore());
      let refused = false;
      reads.mockImplementation(async (...args) => {
        const [, , length, position] = args;
        if (position === 30 && position + length === fixture.initial.size) {
          refused = true;
          throw new Error("Optional ZIP read-ahead failed");
        }
        return nativeRead(...args);
      });
      const bytes = await buffer(await reader.open(entry));
      expect(bytes.equals(Buffer.from(fixture.content))).toBe(true);
      expect(refused).toBe(true);
    } finally {
      await reader.close();
      await fixture.handle.close();
    }
  });

  it("keeps metadata allocation admission ahead of short reads", async () => {
    const fixture = await admittedZip();
    const reads = vi.spyOn(fixture.positional, "read");
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      maximumMetadataReadBytes: 2,
      admitted: fixture,
    });
    try {
      await expect(enumerate(reader)).rejects.toMatchObject({
        reason: "limit",
      });
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      await reader.close();
      await fixture.handle.close();
    }
  });

  it("does not publish an entry cancelled during short metadata reads", async () => {
    const fixture = await admittedZip();
    const controller = new AbortController();
    const nativeRead = fixture.positional.read.bind(fixture.handle);
    const reads = vi
      .spyOn(fixture.positional, "read")
      .mockImplementation(async (...args) => {
        const [buffer, offset, length, position] = args;
        const result = await nativeRead(
          buffer,
          offset,
          Math.min(length, 3),
          position,
        );
        controller.abort();
        return result;
      });
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    const iterator = reader.entries(controller.signal)[Symbol.asyncIterator]();
    try {
      await expect(iterator.next()).rejects.toMatchObject({
        reason: "cancelled",
      });
    } finally {
      await iterator.return?.();
      reads.mockRestore();
      await reader.close();
      await fixture.handle.close();
    }
  });

  it("rejects a changed admitted descriptor before reading ZIP bytes", async () => {
    const fixture = await admittedZip();
    await writeFile(fixture.path, Buffer.alloc(0));
    const reads = vi.spyOn(fixture.positional, "read");
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    try {
      await expect(enumerate(reader)).rejects.toMatchObject({
        reason: "integrity",
      });
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
      await reader.close();
      await fixture.handle.close();
    }
  });
});

it("serves adjacent stored ZIP members from the read-ahead window", async () => {
  const directory = await createTestTempDirectory("rea-zip-adjacent-");
  const path = join(directory, "adjacent.zip");
  const contents = ["first member", "second member", "third member"];
  const names = contents.map((_, index) => `member-${String(index)}.txt`);
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [index, content] of contents.entries())
    await writer.add(names[index]!, new TextReader(content), { level: 0 });
  await writeFile(path, await writer.close());

  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new ZipArtifactReader(path, "zip", { admitted });
  const reads = vi.spyOn(admitted.handle, "read");
  try {
    const entries = await collectEntries(reader);
    expect(entries.map(({ path: memberPath }) => memberPath)).toEqual(names);
    const [first, ...adjacent] = entries;
    if (first === undefined) throw new Error("Expected a first ZIP member");

    reads.mockClear();
    expect((await buffer(await reader.open(first))).toString()).toBe(
      contents[0],
    );
    expect(reads).toHaveBeenCalled();

    reads.mockClear();
    const extracted = [];
    for (const entry of adjacent)
      extracted.push((await buffer(await reader.open(entry))).toString());
    expect(extracted).toEqual(contents.slice(1));
    expect(reads).not.toHaveBeenCalled();
  } finally {
    reads.mockRestore();
    try {
      await reader.close();
    } finally {
      await admitted.handle.close();
    }
  }
});

it("reads sequential ZIP members in bulk and still checks the source for each one", async () => {
  const directory = await createTestTempDirectory("rea-zip-sequential-");
  const path = join(directory, "sequential.zip");
  const contents = Array.from({ length: 64 }, () => randomBytes(2048));
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const [index, content] of contents.entries())
    await writer.add(
      `member-${String(index).padStart(2, "0")}.bin`,
      new Uint8ArrayReader(content),
      { level: 0 },
    );
  await writeFile(path, await writer.close());

  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new ZipArtifactReader(path, "zip", { admitted });
  const reads = vi.spyOn(admitted.handle, "read");
  const checks = vi.spyOn(admitted.handle, "stat");
  try {
    const entries = await collectEntries(reader);
    expect(entries).toHaveLength(contents.length);
    reads.mockClear();
    for (const [index, entry] of entries.entries()) {
      checks.mockClear();
      const bytes = await buffer(await reader.open(entry));
      expect(bytes.equals(contents[index]!)).toBe(true);
      expect(checks.mock.calls.length).toBeGreaterThanOrEqual(2);
    }
    expect(reads.mock.calls.length).toBeLessThan(contents.length / 2);

    await appendFile(path, "changed carrier");
    await expect(
      hashReadable(await reader.open(entries.at(-1)!)),
    ).rejects.toMatchObject({ integrityCheck: "container-identity" });
  } finally {
    reads.mockRestore();
    checks.mockRestore();
    await reader.close();
    await admitted.handle.close();
  }
});

it("refuses to open ZIP symlink entries even when unixMode is absent", async () => {
  const directory = await createTestTempDirectory("rea-zip-symlink-open-");
  const path = join(directory, "symlinks.zip");
  await writeFile(path, await zipSymlinkMetadataFixture());
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const entries = await collectEntries(reader);
  for (const logicalPath of ["type-only-link", "permissions-link"]) {
    const entry = entries.find((candidate) => candidate.path === logicalPath);
    expect(entry).toMatchObject({ kind: "symlink" });
    if (entry === undefined)
      throw new Error(`Missing ZIP symlink ${logicalPath}`);
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "path",
      message: expect.stringContaining("regular file"),
    });
  }
});

it("dispatches only small deflated members to zip.js's inline path", async () => {
  const root = await createTestTempDirectory("rea-zip-small-deflate-");
  const path = join(root, "mixed.zip");
  const cutoff = 64 * 1024;
  const incompressible = createHash("shake256", { outputLength: cutoff })
    .update("REA ZIP routing fixture")
    .digest();
  const members = [
    { name: "at-cutoff", content: Buffer.alloc(cutoff, 42), level: 6 },
    { name: "compressed-over-cutoff", content: incompressible, level: 6 },
    { name: "small", content: Buffer.alloc(1024, 42), level: 6 },
    { name: "large", content: Buffer.alloc(128 * 1024, 42), level: 6 },
    { name: "stored", content: Buffer.alloc(1024, 42), level: 0 },
  ];
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const member of members)
    await writer.add(member.name, new Uint8ArrayReader(member.content), {
      level: member.level,
    });
  await writeFile(path, await writer.close());

  const selected = new Map<
    string,
    readonly [boolean | undefined, boolean | undefined]
  >();
  const original = ZipReader.prototype.getEntriesGenerator;
  const spy = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory) {
          if (entry.filename === "compressed-over-cutoff") {
            expect(entry.uncompressedSize).toBe(cutoff);
            expect(entry.compressionMethod).toBe(8);
            expect(entry.compressedSize).toBeGreaterThan(cutoff);
          }
          const getData = entry.getData.bind(entry);
          entry.getData = (sink, extractionOptions) => {
            selected.set(entry.filename, [
              extractionOptions?.useWebWorkers,
              extractionOptions?.useCompressionStream,
            ]);
            return getData(sink, extractionOptions);
          };
        }
        yield entry;
      }
      return true;
    });
  onTestFinished(() => spy.mockRestore());
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const entries = await collectEntries(reader);
  expect(entries).toHaveLength(members.length);
  for (const [index, entry] of entries.entries()) {
    expect(await buffer(await reader.open(entry))).toEqual(
      members[index]?.content,
    );
  }
  expect(selected).toEqual(
    new Map([
      ["at-cutoff", [false, false]],
      ["compressed-over-cutoff", [undefined, undefined]],
      ["small", [false, false]],
      ["large", [undefined, undefined]],
      ["stored", [undefined, undefined]],
    ]),
  );
});

describe("ZipArtifactReader decompression budget", () => {
  it("refuses an archive whose entries declare more than its size can justify", async () => {
    const directory = await createTestTempDirectory("rea-zip-budget-bomb-");
    const path = await writeZipWithDeclaredSize(directory, [2_147_483_647]);
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    await expect(enumerate(reader)).rejects.toMatchObject({
      name: "ArtifactReaderFailure",
      reason: "limit",
    });
  });

  it("charges all declarations in one traversal before yielding an over-budget member", async () => {
    const directory = await createTestTempDirectory("rea-zip-budget-total-");
    const half = MINIMUM_ARTIFACT_EXPANDED_BYTES / 2;
    const path = await writeZipWithDeclaredSize(directory, [half, half + 1]);
    const reader = new ZipArtifactReader(path, "zip");
    const iterator = reader.entries()[Symbol.asyncIterator]();
    try {
      expect((await iterator.next()).value?.declaredSize).toBe(half);
      await expect(iterator.next()).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: MINIMUM_ARTIFACT_EXPANDED_BYTES,
          required_value: MINIMUM_ARTIFACT_EXPANDED_BYTES + 1,
        },
      });
    } finally {
      await iterator.return?.();
      await reader.close();
    }
  });

  it.each([
    { sizes: [5, 7, 13], yielded: [5], lower: 12 },
    { sizes: [5, 7, 0], yielded: [5], lower: 12 },
    { sizes: [13, 7, 5], yielded: [], lower: 13 },
  ])(
    "preserves the yielded prefix and reports a lower bound for $sizes",
    async ({ sizes, yielded, lower }) => {
      const path = await writeZipWithDeclaredSize(
        await createTestTempDirectory("rea-zip-prefix-"),
        sizes,
      );
      const reader = new ZipArtifactReader(path, "zip", { expandedBytes: 10 });
      const iterator = reader.entries()[Symbol.asyncIterator]();
      try {
        for (const size of yielded)
          expect((await iterator.next()).value?.declaredSize).toBe(size);
        const refused = iterator.next();
        await expect(refused).rejects.toMatchObject({
          reason: "limit",
          readerLimit: { lower_bound: lower, can_increase: true },
          message: expect.stringContaining(
            "at least " + String(lower) + " bytes",
          ),
        });
        await expect(refused).rejects.not.toHaveProperty(
          "readerLimit.required_value",
        );
      } finally {
        await iterator.return?.();
        await reader.close();
      }
    },
  );

  it("keeps repeated and interleaved metadata traversals independently charged", async () => {
    const directory = await createTestTempDirectory(
      "rea-zip-budget-iterators-",
    );
    const path = await writeZipWithDeclaredSize(directory, [
      MINIMUM_ARTIFACT_EXPANDED_BYTES / 2,
      MINIMUM_ARTIFACT_EXPANDED_BYTES / 2,
    ]);
    const reader = new ZipArtifactReader(path, "zip");
    const first = reader.entries()[Symbol.asyncIterator]();
    const second = reader.entries()[Symbol.asyncIterator]();
    try {
      expect((await first.next()).done).toBe(false);
      expect((await second.next()).done).toBe(false);
      expect((await first.next()).done).toBe(false);
      expect((await second.next()).done).toBe(false);
      expect((await first.next()).done).toBe(true);
      expect((await second.next()).done).toBe(true);
      expect(await enumerate(reader)).toBe(2);
    } finally {
      await Promise.all([first.return?.(), second.return?.()]);
      await reader.close();
    }
  });

  it("rejects under-declared member output before delivering its complete actual bytes", async () => {
    const directory = await createTestTempDirectory("rea-zip-underdeclared-");
    const path = join(directory, "underdeclared.zip");
    const content = new Uint8Array(128 * 1024);
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("member.bin", new Uint8ArrayReader(content), {
      dataDescriptor: false,
      bufferedWrite: true,
    });
    const bytes = Buffer.from(await writer.close());
    const local = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    if (local < 0 || central < 0) throw new Error("Expected ZIP entry headers");
    expect(bytes.readUInt16LE(local + 6) & 8).toBe(0);
    expect(bytes.readUInt16LE(local + 8)).toBe(8);
    expect(bytes.readUInt32LE(local + 22)).toBe(content.length);
    expect(bytes.readUInt32LE(central + 24)).toBe(content.length);
    bytes.writeUInt32LE(1, local + 22);
    bytes.writeUInt32LE(1, central + 24);
    await writeFile(path, bytes);
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    const entries = await collectEntries(reader);
    const entry = entries[0];
    if (entry === undefined) throw new Error("Expected a ZIP member");
    expect(entry.declaredSize).toBe(1);
    let deliveredBytes = 0;
    await expect(
      (async () => {
        for await (const chunk of await reader.open(entry))
          deliveredBytes += Buffer.from(chunk).length;
      })(),
    ).rejects.toThrow("Invalid uncompressed size");
    expect(deliveredBytes).toBeLessThan(content.length);
  });
});

it.each([null, { caller: "opaque ZIP interruption" }])(
  "preserves the exact ZIP cancellation reason at enumeration and open: %j",
  async (reason) => {
    const root = await createTestTempDirectory("rea-zip-cancellation-");
    const path = join(root, "fixture.zip");
    await writeOrderedZip(path, ["member.txt"]);
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    const caller = new AbortController();
    const entries = await collectEntries(reader);
    const entry = entries[0];
    if (entry === undefined) throw new Error("Expected real ZIP member");
    caller.abort(reason);
    for (const run of [
      () => reader.entries(caller.signal)[Symbol.asyncIterator]().next(),
      async () => reader.open(entry, caller.signal),
    ]) {
      const error: unknown = await run().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ArtifactReaderFailure);
      if (!(error instanceof ArtifactReaderFailure))
        throw new Error("Expected ZIP cancellation");
      expect(error.reason).toBe("cancelled");
      expect(error.cancellation?.reason).toBe(reason);
      expect(error.cause).toBe(reason);
    }
  },
);

describe("ZipArtifactReader extraction finalization", () => {
  it.each([Buffer.alloc(0), Buffer.from("ZIP finalization bytes: café")])(
    "publishes exact bytes and EOF only after producer success: %j",
    async (content) => {
      const directory = await createTestTempDirectory("rea-zip-finalization-");
      const path = join(directory, "member.zip");
      const writer = new ZipWriter(new Uint8ArrayWriter());
      await writer.add("member.bin", new Uint8ArrayReader(content));
      await writeFile(path, await writer.close());
      const held = holdZipProducerSettlement();
      const reader = new ZipArtifactReader(path, "zip");
      let consuming: Promise<Buffer> | undefined;
      try {
        const entries = await collectEntries(reader);
        const stream = await reader.open(entries[0]!);
        consuming = buffer(stream);
        let settled = false;
        void consuming.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await awaitAcknowledgement(
          held.reached,
          consuming,
          "successful ZIP producer settlement",
        );
        await setImmediate();
        expect(settled).toBe(false);
        expect(stream.readableEnded).toBe(false);
        held.release();
        await expect(consuming).resolves.toEqual(content);
        expect(stream.readableEnded).toBe(true);
      } finally {
        held.release();
        await reader.close();
        await consuming?.catch(() => undefined);
        held.enumeration.mockRestore();
      }
    },
  );

  it("reports a producer finalization failure after sink closure without success", async () => {
    const directory = await createTestTempDirectory(
      "rea-zip-finalization-error-",
    );
    const path = join(directory, "empty.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("empty.bin", new Uint8ArrayReader(new Uint8Array()));
    await writeFile(path, await writer.close());
    const failure = new Error(ERR_INVALID_COMPRESSED_DATA);
    const held = holdZipProducerSettlement(failure);
    const reader = new ZipArtifactReader(path, "zip");
    let consuming: Promise<Buffer> | undefined;
    try {
      const entries = await collectEntries(reader);
      const stream = await reader.open(entries[0]!);
      consuming = buffer(stream);
      await awaitAcknowledgement(
        held.reached,
        consuming,
        "ZIP producer error settlement",
      );
      await setImmediate();
      held.release();
      await expect(consuming).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "malformed",
        cause: failure,
      });
      expect(stream.readableEnded).toBe(false);
    } finally {
      held.release();
      await reader.close();
      await consuming?.catch(() => undefined);
      held.enumeration.mockRestore();
    }
  });
});

describe("ZipArtifactReader finalization ownership", () => {
  it("rejects source mutation during held finalization before publishing EOF", async () => {
    const directory = await createTestTempDirectory(
      "rea-zip-finalization-source-",
    );
    const path = join(directory, "member.zip");
    await writeOrderedZip(path, ["member.txt"]);
    const held = holdZipProducerSettlement();
    const reader = new ZipArtifactReader(path, "zip");
    let consuming: Promise<Buffer> | undefined;
    try {
      const entries = await collectEntries(reader);
      const stream = await reader.open(entries[0]!);
      consuming = buffer(stream);
      await awaitAcknowledgement(
        held.reached,
        consuming,
        "ZIP source verification",
      );
      await appendFile(path, "changed after sink closure");
      held.release();
      await expect(consuming).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "integrity",
      });
      expect(stream.readableEnded).toBe(false);
    } finally {
      held.release();
      await reader.close();
      await consuming?.catch(() => undefined);
      held.enumeration.mockRestore();
    }
  });

  it("preserves cancellation during held finalization and joins the producer before source close", async () => {
    const directory = await createTestTempDirectory(
      "rea-zip-finalization-cancel-",
    );
    const path = join(directory, "member.zip");
    await writeOrderedZip(path, ["member.txt"]);
    const held = holdZipProducerSettlement();
    const fileClose = vi.spyOn(OwnedFileHandle.prototype, "close");
    const reader = new ZipArtifactReader(path, "zip");
    const caller = new AbortController();
    let consuming: Promise<Buffer> | undefined;
    try {
      const entries = await collectEntries(reader);
      const stream = await reader.open(entries[0]!, caller.signal);
      consuming = buffer(stream);
      await awaitAcknowledgement(
        held.reached,
        consuming,
        "ZIP finalization cancellation",
      );
      await setImmediate();
      const reason = { caller: "cancelled during ZIP finalization" };
      caller.abort(reason);
      const error: unknown = await consuming.catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(ArtifactReaderFailure);
      if (!(error instanceof ArtifactReaderFailure))
        throw new Error("Expected ZIP finalization cancellation");
      expect(error.reason).toBe("cancelled");
      expect(error.cancellation?.reason).toBe(reason);
      expect(error.cause).toBe(reason);
      let closed = false;
      const closing = reader.close().then(() => {
        closed = true;
      });
      await setImmediate();
      expect(closed).toBe(false);
      expect(fileClose).not.toHaveBeenCalled();
      held.release();
      await closing;
      expect(fileClose).toHaveBeenCalledTimes(1);
    } finally {
      held.release();
      await reader.close();
      await consuming?.catch(() => undefined);
      held.enumeration.mockRestore();
      fileClose.mockRestore();
    }
  });
});

describe("ZipArtifactReader producer ownership", () => {
  it.each(["unread", "abandoned", "cancelled"] as const)(
    "joins late extraction settlement for an %s stream before closing its source",
    async (mode) => {
      const directory = await createTestTempDirectory("rea-zip-producer-");
      const path = join(directory, "member.zip");
      const writer = new ZipWriter(new Uint8ArrayWriter());
      await writer.add(
        "member.bin",
        new Uint8ArrayReader(new Uint8Array(256 * 1024)),
        {
          level: 0,
        },
      );
      await writeFile(path, await writer.close());
      const held = holdZipProducerSettlement();
      const fileClose = vi.spyOn(OwnedFileHandle.prototype, "close");
      const reader = new ZipArtifactReader(path, "zip");
      const caller = new AbortController();
      try {
        const entries = await collectEntries(reader);
        const stream = await reader.open(entries[0]!, caller.signal);
        await once(stream, "readable");
        const reason = { caller: "ZIP owner cancellation" };
        if (mode === "cancelled") {
          const digest = hashReadable(stream, caller.signal);
          caller.abort(reason);
          await expect(digest).rejects.toMatchObject({
            reason: "cancelled",
            cause: reason,
          });
        } else if (mode === "abandoned") {
          for await (const _chunk of stream) break;
        }
        const closing = reader.close();
        const secondClose = reader.close();
        let secondClosed = false;
        void secondClose.then(() => {
          secondClosed = true;
        });
        await awaitAcknowledgement(
          held.reached,
          closing,
          "ZIP extraction retirement",
        );
        expect(stream.destroyed).toBe(true);
        expect(fileClose).not.toHaveBeenCalled();
        let closed = false;
        void closing.then(() => {
          closed = true;
        });
        await Promise.resolve();
        expect(closed).toBe(false);
        expect(secondClosed).toBe(false);
        held.release();
        await Promise.all([closing, secondClose]);
        expect(fileClose).toHaveBeenCalledTimes(1);
        await reader.close();
        expect(fileClose).toHaveBeenCalledTimes(1);
        expect(() => reader.open(entries[0]!)).toThrow("ZIP reader is closed");
      } finally {
        held.release();
        await reader.close();
        held.enumeration.mockRestore();
        fileClose.mockRestore();
      }
    },
  );

  it("retires completed buffered output and retries a failed descriptor close", async () => {
    const directory = await createTestTempDirectory("rea-zip-buffered-close-");
    const path = join(directory, "small.zip");
    await writeOrderedZip(path, ["member.txt"]);
    const held = holdZipProducerSettlement();
    const reader = new ZipArtifactReader(path, "zip");
    try {
      const entries = await collectEntries(reader);
      const stream = await reader.open(entries[0]!);
      const writableFinished = finished(stream, {
        readable: false,
        cleanup: true,
      });
      await awaitAcknowledgement(
        held.reached,
        writableFinished,
        "buffered ZIP producer settlement",
      );
      held.release();
      await writableFinished;
      const closeFailure = new Error("ZIP descriptor close denied");
      const close = vi
        .spyOn(OwnedFileHandle.prototype, "close")
        .mockRejectedValueOnce(closeFailure);
      try {
        await expect(reader.close()).rejects.toBe(closeFailure);
        expect(stream.destroyed).toBe(true);
        await reader.close();
        expect(close).toHaveBeenCalledTimes(2);
      } finally {
        close.mockRestore();
      }
    } finally {
      held.release();
      await reader.close();
      held.enumeration.mockRestore();
    }
  });
});

it("joins an admitted ZIP enumeration before reader close completes", async () => {
  const fixture = await admittedZip();
  const reached = createDeferred<void>();
  const release = createDeferred<void>();
  const nativeRead = fixture.positional.read.bind(fixture.positional);
  const reads = vi
    .spyOn(fixture.positional, "read")
    .mockImplementation(async (...args) => {
      reached.resolve();
      await release.promise;
      return nativeRead(...args);
    });
  const reader = new ZipArtifactReader(fixture.path, "zip", {
    admitted: fixture,
  });
  const traversal = reader.entries()[Symbol.asyncIterator]();
  const next = traversal.next();
  try {
    await awaitAcknowledgement(reached.promise, next, "ZIP enumeration read");
    let closed = false;
    const closing = reader.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await expect(next).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("closed"),
    });
    await closing;
    const completedReads = reads.mock.calls.length;
    await expect(
      reader.entries()[Symbol.asyncIterator]().next(),
    ).rejects.toThrow("ZIP reader is closed");
    expect(reads).toHaveBeenCalledTimes(completedReads);
  } finally {
    release.resolve();
    await next.catch(() => undefined);
    await reader.close();
    reads.mockRestore();
    await fixture.handle.close();
  }
});

it("joins the final member accounting read before closing its source", async () => {
  const fixture = await admittedZip();
  const reached = createDeferred<void>();
  const release = createDeferred<void>();
  const reader = new ZipArtifactReader(fixture.path, "zip", {
    admitted: fixture,
  });
  const traversal = reader.entries()[Symbol.asyncIterator]();
  let next: Promise<IteratorResult<ArtifactEntry>> | undefined;
  const nativeRead = fixture.positional.read.bind(fixture.positional);
  const reads = vi.spyOn(fixture.positional, "read");
  try {
    expect((await traversal.next()).done).toBe(false);
    reads.mockImplementation(async (...args) => {
      if (args[3] === 0) {
        reached.resolve();
        await release.promise;
      }
      return nativeRead(...args);
    });
    next = traversal.next();
    await awaitAcknowledgement(
      reached.promise,
      next,
      "ZIP member accounting read",
    );
    let closed = false;
    const closing = reader.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await expect(next).rejects.toMatchObject({ reason: "unavailable" });
    await closing;
    expect(closed).toBe(true);
  } finally {
    release.resolve();
    await next?.catch(() => undefined);
    await reader.close();
    reads.mockRestore();
    await fixture.handle.close();
  }
});

it("joins a late ZIP producer and closes the source despite an enumeration cleanup failure", async () => {
  const directory = await createTestTempDirectory("rea-zip-mixed-cleanup-");
  const path = join(directory, "mixed.zip");
  await writeOrderedZip(path, ["member.txt"]);
  const held = holdZipProducerSettlement();
  const enumerate = held.enumeration.getMockImplementation()!;
  const failure = new Error("ZIP enumeration finalization denied");
  held.enumeration.mockImplementation(function (
    this: ZipReader<unknown>,
    options,
  ) {
    const source = enumerate.call(this, options);
    const finish = source.return.bind(source);
    vi.spyOn(source, "return").mockImplementationOnce(async (value) => {
      await finish(value);
      throw failure;
    });
    return source;
  });
  const fileClose = vi.spyOn(OwnedFileHandle.prototype, "close");
  const reader = new ZipArtifactReader(path, "zip");
  const traversal = reader.entries()[Symbol.asyncIterator]();
  try {
    const first = await traversal.next();
    if (first.done) throw new Error("Expected ZIP member");
    const stream = await reader.open(first.value);
    await awaitAcknowledgement(
      held.reached,
      finished(stream, { readable: false, cleanup: true }),
      "ZIP producer before mixed cleanup",
    );
    const closing = reader.close();
    const failureCheck = expect(closing).rejects.toBe(failure);
    await Promise.resolve();
    expect(fileClose).not.toHaveBeenCalled();
    held.release();
    await failureCheck;
    expect(fileClose).toHaveBeenCalledTimes(1);
    await reader.close();
    expect(fileClose).toHaveBeenCalledTimes(1);
  } finally {
    held.release();
    await reader.close();
    await traversal.return?.();
    held.enumeration.mockRestore();
    fileClose.mockRestore();
  }
});

it.each([false, true])(
  "rejects ZIP carrier mutation after enumeration (borrowed=%s)",
  async (borrowed) => {
    const fixture = await admittedZip();
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: borrowed ? fixture : undefined,
    });
    try {
      const entries = await collectEntries(reader);
      expect(entries).toHaveLength(1);
      await appendFile(fixture.path, "changed carrier");
      await expect(
        hashReadable(await reader.open(entries[0]!)),
      ).rejects.toMatchObject({ reason: "integrity" });
    } finally {
      await reader.close();
      await fixture.handle.close();
    }
  },
);

it("rejects ZIP carrier mutation while a directory traversal is paused", async () => {
  const fixture = await admittedZip();
  const reader = new ZipArtifactReader(fixture.path, "zip");
  const entries = reader.entries()[Symbol.asyncIterator]();
  try {
    expect((await entries.next()).done).toBe(false);
    await appendFile(fixture.path, "changed carrier");
    await expect(entries.next()).rejects.toMatchObject({ reason: "integrity" });
  } finally {
    await entries.return?.();
    await reader.close();
    await fixture.handle.close();
  }
});

it.each([
  ["grows", (path: string) => appendFile(path, "changed carrier")],
  ["shrinks", (path: string) => truncate(path, 128)],
])("rejects a ZIP that %s during member streaming", async (_change, mutate) => {
  const directory = await createTestTempDirectory("rea-zip-stream-mutation-");
  const path = join(directory, "stream.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add(
    "member.bin",
    new Uint8ArrayReader(new Uint8Array(512 * 1024)),
    { level: 0 },
  );
  await writeFile(path, await writer.close());
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const entries = await collectEntries(reader);
  const stream = await reader.open(entries[0]!);
  const consume = async () => {
    let mutated = false;
    for await (const _chunk of stream) {
      if (!mutated) {
        mutated = true;
        await mutate(path);
      }
    }
  };
  await expect(consume()).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "container-identity",
  });
});

it("refuses a ZIP whose central directory exceeds the member count", async () => {
  const directory = await createTestTempDirectory("rea-zip-member-count-");
  const path = join(directory, "many.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const name of ["a", "b", "c", "d", "e"])
    await writer.add(name, new TextReader(""), { level: 0 });
  await writeFile(path, await writer.close());
  const reader = new ZipArtifactReader(path, "zip", { memberCount: 2 });
  const failure = await collectEntries(reader).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  await reader.close();
  expect(failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.zip.member_count",
      effective_value: 2,
      unit: "count",
      required_value: 5,
    },
  });
});

it("reports a ZIP64 total as the member-count requirement", async () => {
  const directory = await createTestTempDirectory("rea-zip64-member-count-");
  const path = join(directory, "many.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter(), { zip64: true });
  for (const name of ["a", "b", "c", "d", "e"])
    await writer.add(name, new TextReader(""), { level: 0 });
  const bytes = Buffer.from(await writer.close());
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(bytes.readUInt16LE(end + 10)).toBe(0xffff);
  const zip64End = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  expect(bytes.readBigUInt64LE(zip64End + 32)).toBe(5n);
  await writeFile(path, bytes);
  const reader = new ZipArtifactReader(path, "zip", { memberCount: 2 });
  const failure = await collectEntries(reader).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  await reader.close();
  expect(failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.zip.member_count",
      effective_value: 2,
      required_value: 5,
    },
  });
});

it("applies artifact_limits.zip.member_count from the zip format reader", async () => {
  const directory = await createTestTempDirectory(
    "rea-zip-member-count-format-",
  );
  const path = join(directory, "many.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter());
  for (const name of ["a", "b", "c"])
    await writer.add(name, new TextReader(""), { level: 0 });
  await writeFile(path, await writer.close());
  const reader = createReader(
    path,
    "zip",
    {},
    undefined,
    undefined,
    undefined,
    resolveArtifactReaderLimits({ zip: { member_count: 2 } }),
  );
  if (reader === undefined) throw new Error("Missing ZIP reader");
  const failure = await collectEntries(reader).then(
    () => undefined,
    (cause: unknown) => cause,
  );
  await reader.close();
  expect(failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.zip.member_count",
      effective_value: 2,
      unit: "count",
    },
  });
});

it("cancels an unread ZIP member when another listener stops abort propagation", async () => {
  const root = await createTestTempDirectory("rea-zip-idle-");
  const path = join(root, "member.zip");
  await writeOrderedZip(path, ["member.txt"]);
  const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
  const caller = new AbortController();
  caller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const [entry] = await collectEntries(reader);
  const stream = await reader.open(entry!, caller.signal);
  await once(stream, "readable");
  const reason = new Error("stop reading");
  caller.abort(reason);
  expect(stream.destroyed).toBe(true);
  expect(stream.errored).toMatchObject({
    reason: "cancelled",
    cause: reason,
  });
});

describe("ZipArtifactReader cut archives", () => {
  const storedZip = async (directory: string, size: number) => {
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      dataDescriptor: false,
      level: 0,
    });
    await writer.add("a.bin", new TextReader("a".repeat(size)));
    await writer.add("b.bin", new TextReader("b".repeat(size)));
    const bytes = Buffer.from(await writer.close());
    const path = join(directory, "archive.zip");
    await writeFile(path, bytes);
    return { path, bytes };
  };

  it.each([
    {
      commentBytes: 100,
      status: "complete",
      limitations: [],
    },
    {
      commentBytes: 5,
      status: "unknown",
      limitations: [
        "ZIP end of central directory comment is truncated with 5 of 100 declared bytes available.",
      ],
    },
  ])(
    "retains readable entries with $commentBytes available end comment bytes",
    async ({ commentBytes, status, limitations }) => {
      const directory = await createTestTempDirectory("rea-zip-comment-");
      const { path, bytes } = await storedZip(directory, 100);
      bytes.writeUInt16LE(100, bytes.length - 2);
      await writeFile(
        path,
        Buffer.concat([bytes, Buffer.alloc(commentBytes, 0x63)]),
      );
      const reader = new ZipArtifactReader(path, "zip");
      try {
        const result = await collectEntriesWithCoverage(reader);
        expect(result.entries.map((entry) => entry.path)).toEqual([
          "a.bin",
          "b.bin",
        ]);
        expect(result.coverage).toEqual([{ status, limitations }]);
      } finally {
        await reader.close();
      }
    },
  );

  it("reports an archive cut inside a declared entry as truncated", async () => {
    const directory = await createTestTempDirectory("rea-zip-cut-");
    const { bytes } = await storedZip(directory, 100);
    const path = join(directory, "cut.zip");
    await writeFile(path, bytes.subarray(0, 80));
    const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
    });
  });

  it("searches for a data descriptor within the metadata read budget", async () => {
    const directory = await createTestTempDirectory("rea-zip-cut-");
    const budget = 256 * 1024;
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      dataDescriptor: true,
      level: 0,
    });
    await writer.add("a.bin", new TextReader("a".repeat(budget * 3)));
    const bytes = Buffer.from(await writer.close());
    const path = join(directory, "cut.zip");
    await writeFile(path, bytes.subarray(0, budget * 2));
    const reader = closedAfterTest(
      new ZipArtifactReader(path, "zip", {
        maximumMetadataReadBytes: budget,
      }),
    );
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
    });
  });
});
