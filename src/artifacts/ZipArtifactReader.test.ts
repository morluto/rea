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
import {
  phaseGate,
  observeOutcome,
} from "../../tests/support/lifecycleHarness.js";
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
  type ZipWriterConstructorOptions,
} from "@zip.js/zip.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { resolveArtifactReaderLimits } from "../domain/artifactReaderLimits.js";
import * as zipMemberRegion from "../domain/zip/zipMemberRegion.js";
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

it("lists entries for selected reads without charging unrelated expanded bytes", async () => {
  const directory = await createTestTempDirectory("rea-zip-selection-budget-");
  const path = join(directory, "classes.jar");
  const zip = new ZipWriter(new Uint8ArrayWriter());
  await zip.add("chosen.txt", new TextReader("chosen"));
  await zip.add("unrelated.txt", new TextReader("x".repeat(256)));
  await writeFile(path, await zip.close());
  const inventory = closedAfterTest(
    new ZipArtifactReader(path, "jar", { expandedBytes: 64 }),
  );
  const selection = closedAfterTest(
    new ZipArtifactReader(path, "jar", { expandedBytes: 64 }),
  );
  await expect(enumerate(inventory)).rejects.toMatchObject({ reason: "limit" });
  const entries: ArtifactEntry[] = [];
  for await (const entry of selection.entriesForMemberSelection())
    entries.push(entry);
  expect(entries.map(({ path }) => path)).toEqual([
    "chosen.txt",
    "unrelated.txt",
  ]);
  const selectedBytes = await buffer(await selection.open(entries[0]!));
  expect(selectedBytes.equals(Buffer.from("chosen"))).toBe(true);
});

const holdZipProducerSettlement = (failure?: Error) => {
  const gate = phaseGate();
  const original = ZipReader.prototype.getEntriesGenerator;
  const enumeration = vi
    .spyOn(ZipReader.prototype, "getEntriesGenerator")
    .mockImplementation(async function* (this: ZipReader<unknown>, options) {
      for await (const entry of original.call(this, options)) {
        if (!entry.directory) {
          const getData = entry.getData.bind(entry);
          entry.getData = async (writer, dataOptions) => {
            const result = await getData(writer, dataOptions).finally(() =>
              gate.hold(),
            );
            if (failure !== undefined) throw failure;
            return result;
          };
        }
        yield entry;
      }
      return true;
    });
  return { reached: gate.reached, release: gate.release, enumeration };
};

const admittedZip = async (
  content = "Complete ZIP member bytes, including café.",
  options?: ZipWriterConstructorOptions,
) => {
  const directory = await createTestTempDirectory("rea-zip-short-read-");
  const path = join(directory, "valid.zip");
  const writer = new ZipWriter(new Uint8ArrayWriter(), options);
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

const zipSpanningReadAheadWindow = () =>
  admittedZip(randomBytes(32 * 1024).toString("hex"), {
    level: 0,
    dataDescriptor: false,
  });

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
      const content = await buffer(await reader.open(entry));
      expect(content.equals(Buffer.from(fixture.content))).toBe(true);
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
        if (position === 0 && length > 30) {
          refused = true;
          throw new Error("Optional ZIP read-ahead failed");
        }
        return nativeRead(...args);
      });
      const bytes = await buffer(await reader.open(entry));
      expect(bytes.equals(Buffer.from(fixture.content))).toBe(true);
      expect(refused).toBe(true);
      expect(reads.mock.calls[1]?.slice(2)).toEqual([30, 0]);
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
    expect(reads).toHaveBeenCalledTimes(1);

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

const trackMemberReads = async (
  fixture: Awaited<ReturnType<typeof admittedZip>>,
) => {
  const reader = new ZipArtifactReader(fixture.path, "zip", {
    admitted: fixture,
  });
  onTestFinished(async () => {
    try {
      await reader.close();
    } finally {
      await fixture.handle.close();
    }
  });
  const [entry] = await collectEntries(reader);
  if (!entry) throw new Error("Expected a ZIP member");
  const nativeRead = fixture.positional.read.bind(fixture.handle);
  const reads = vi.spyOn(fixture.positional, "read");
  onTestFinished(() => reads.mockRestore());
  return {
    reads,
    nativeRead,
    content: fixture.content,
    extract: async () => (await buffer(await reader.open(entry))).toString(),
  };
};

it("stops a short ZIP read once the required header is complete", async () => {
  const { reads, nativeRead, extract, content } = await trackMemberReads(
    await admittedZip(),
  );
  reads
    .mockImplementationOnce((bytes, offset, _length, position) =>
      nativeRead(bytes, offset, 30, position),
    )
    .mockImplementation((...args) => {
      if (args[3] === 30 || args[3] === 0)
        throw new Error("Unexpected ZIP read past a complete header");
      return nativeRead(...args);
    });
  expect(await extract()).toBe(content);
  expect(reads.mock.calls[0]?.[2]).toBeGreaterThan(30);
  expect(reads.mock.calls.slice(1).every((call) => call[3] > 30)).toBe(true);
});

it("still verifies the ZIP source after a short read completes the header", async () => {
  const fixture = await admittedZip();
  const { reads, nativeRead, extract } = await trackMemberReads(fixture);
  reads.mockImplementationOnce(async (bytes, offset, _length, position) => {
    const result = await nativeRead(bytes, offset, 30, position);
    await appendFile(fixture.path, "changed");
    return result;
  });
  await expect(extract()).rejects.toMatchObject({
    integrityCheck: "container-identity",
  });
  expect(reads).toHaveBeenCalledTimes(1);
});

it.each(["complete", "EOF", "error"] as const)(
  "finishes only the required suffix after a short read across the ZIP window (%s)",
  async (outcome) => {
    const { reads, nativeRead, extract, content } = await trackMemberReads(
      await zipSpanningReadAheadWindow(),
    );
    reads
      .mockImplementationOnce(nativeRead)
      .mockImplementationOnce((bytes, offset, _length, position) =>
        nativeRead(bytes, offset, 3, position),
      );
    if (outcome === "EOF") {
      reads.mockImplementationOnce(async (bytes) => ({
        buffer: bytes,
        bytesRead: 0,
      }));
      await expect(extract()).rejects.toMatchObject({ reason: "integrity" });
    } else if (outcome === "error") {
      reads.mockRejectedValueOnce(new Error("Required ZIP suffix failed"));
      await expect(extract()).rejects.toThrow("Required ZIP suffix failed");
    } else expect(await extract()).toBe(content);
    expect(reads).toHaveBeenCalledTimes(3);
    const [, wide, remainder] = reads.mock.calls;
    if (!wide || !remainder) throw new Error("Expected a ZIP suffix read");
    expect(remainder[3]).toBe(wide[3] + 3);
    expect(remainder[2] + 3).toBeLessThan(wide[2]);
  },
);

it("reads only the missing suffix when a stored ZIP member crosses the window", async () => {
  const { reads, extract, content } = await trackMemberReads(
    await zipSpanningReadAheadWindow(),
  );
  expect(await extract()).toBe(content);
  expect(reads).toHaveBeenCalledTimes(2);
  const [first, second] = reads.mock.calls;
  if (!first || !second) throw new Error("Expected two ZIP reads");
  expect(second[3]).toBe(first[3] + first[2]);
});

it("propagates a required ZIP read failure when a window-crossing retry fails", async () => {
  const { reads, nativeRead, extract } = await trackMemberReads(
    await zipSpanningReadAheadWindow(),
  );
  reads
    .mockImplementationOnce(nativeRead)
    .mockRejectedValueOnce(new Error("Wider read failed"))
    .mockRejectedValueOnce(new Error("Required ZIP read failed"));
  await expect(extract()).rejects.toThrow("Required ZIP read failed");
  expect(reads).toHaveBeenCalledTimes(3);
  const [, wider, retry] = reads.mock.calls;
  if (!wider || !retry) throw new Error("Expected a ZIP read retry");
  expect(retry[3]).toBe(wider[3]);
  expect(retry[2]).toBeLessThan(wider[2]);
});

it.each(["complete", "abort", "close"] as const)(
  "keeps a cached ZIP coverage view stable during concurrent extraction and %s",
  async (outcome) => {
    const directory = await createTestTempDirectory("rea-zip-concurrent-");
    const path = join(directory, "members.zip");
    const writer = new ZipWriter(new Uint8ArrayWriter(), {
      level: 0,
      dataDescriptor: false,
    });
    const contents = Array.from({ length: 12 }, (_, i) =>
      Buffer.alloc(64 * 1024, i),
    );
    for (const [i, data] of contents.entries())
      await writer.add(`entry-${i}.bin`, new Uint8ArrayReader(data));
    await writeFile(path, await writer.close());
    const admitted = await openRegularFile(path, { symlinks: "reject" });
    const reader = new ZipArtifactReader(path, "zip", { admitted });
    const reads = vi.spyOn(admitted.handle, "read");
    const gate = phaseGate<Uint8Array>();
    const account = zipMemberRegion.accountZipMemberRegion;
    const accounting = vi
      .spyOn(zipMemberRegion, "accountZipMemberRegion")
      .mockImplementation((records, end, read) =>
        account(records, end, async (offset, length) => {
          const before = reads.mock.calls.length;
          const bytes = await read(offset, length);
          if (length === 64 * 1024 && before === reads.mock.calls.length)
            await gate.hold(bytes);
          return bytes;
        }),
      );
    const controller = new AbortController();
    const entries: ArtifactEntry[] = [];
    const onCoverage = vi.fn();
    const traversal = (async () => {
      for await (const entry of reader.entries(controller.signal, {
        onCoverage,
      }))
        entries.push(entry);
    })();
    try {
      const view = await gate.reached(traversal, "cached ZIP coverage window");
      expect(
        reads.mock.calls.some(
          ([dest]) => ArrayBuffer.isView(dest) && dest.buffer === view.buffer,
        ),
      ).toBe(true);
      const snapshot = Buffer.from(view);
      reads.mockClear();
      const extracted = await Promise.all(
        [0, contents.length - 1].map(async (index) =>
          buffer(await reader.open(entries[index]!)),
        ),
      );
      expect(extracted[0]!.equals(contents[0]!)).toBe(true);
      expect(extracted[1]!.equals(contents.at(-1)!)).toBe(true);
      expect(reads).toHaveBeenCalled();
      expect(snapshot.equals(view)).toBe(true);
      if (outcome === "abort") controller.abort();
      const closing = outcome === "close" ? reader.close() : undefined;
      gate.release();
      if (outcome === "complete") await traversal;
      else
        await expect(traversal).rejects.toMatchObject({
          reason: outcome === "abort" ? "cancelled" : "unavailable",
        });
      await closing;
      expect(onCoverage).toHaveBeenCalledTimes(outcome === "complete" ? 1 : 0);
    } finally {
      gate.release();
      await traversal.catch(() => undefined);
      accounting.mockRestore();
      reads.mockRestore();
      try {
        await reader.close();
      } finally {
        await admitted.handle.close();
      }
    }
  },
);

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
        boundary: "capacity",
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
          boundary: "capacity",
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
        await held.reached(consuming, "successful ZIP producer settlement");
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
      await held.reached(consuming, "ZIP producer error settlement");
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
      await held.reached(consuming, "ZIP source verification");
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
      await held.reached(consuming, "ZIP finalization cancellation");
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
        await held.reached(closing, "ZIP extraction retirement");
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
      await held.reached(writableFinished, "buffered ZIP producer settlement");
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

it.each(["enumeration", "final member accounting"] as const)(
  "joins the %s read before closing the ZIP source",
  async (stage) => {
    const fixture = await admittedZip();
    const gate = phaseGate();
    const reader = new ZipArtifactReader(fixture.path, "zip", {
      admitted: fixture,
    });
    const traversal = reader.entries()[Symbol.asyncIterator]();
    let next: Promise<IteratorResult<ArtifactEntry>> | undefined;
    const nativeRead = fixture.positional.read.bind(fixture.positional);
    const reads = vi.spyOn(fixture.positional, "read");
    try {
      if (stage === "final member accounting")
        expect((await traversal.next()).done).toBe(false);
      reads.mockImplementation(async (...args) => {
        if (stage === "enumeration" || args[3] === 0) await gate.hold();
        return nativeRead(...args);
      });
      next = traversal.next();
      await gate.reached(next, `ZIP ${stage} read`);
      let closed = false;
      const closing = reader.close().then(() => {
        closed = true;
      });
      await setImmediate();
      expect(closed).toBe(false);
      gate.release();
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
      gate.release();
      await next?.catch(() => undefined);
      await reader.close();
      reads.mockRestore();
      await fixture.handle.close();
    }
  },
);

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
    await held.reached(
      finished(stream, { readable: false, cleanup: true }),
      "ZIP producer before mixed cleanup",
    );
    const closing = observeOutcome(reader.close());
    await Promise.resolve();
    expect(fileClose).not.toHaveBeenCalled();
    held.release();
    const outcome = await closing;
    if (outcome.ok) throw new Error("Expected ZIP enumeration cleanup failure");
    expect(outcome.cause).toBe(failure);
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

it.each(["ZIP through inventory", "ZIP64"] as const)(
  "reports the full member count over the configured limit for %s",
  async (format) => {
    const directory = await createTestTempDirectory("rea-zip-member-count-");
    const path = join(directory, "many.zip");
    const zip64 = format === "ZIP64";
    const writer = new ZipWriter(new Uint8ArrayWriter(), { zip64 });
    for (const name of ["a", "b", "c", "d", "e"])
      await writer.add(name, new TextReader(""), { level: 0 });
    const bytes = Buffer.from(await writer.close());
    if (zip64) {
      const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      expect(bytes.readUInt16LE(end + 10)).toBe(0xffff);
      const zip64End = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
      expect(bytes.readBigUInt64LE(zip64End + 32)).toBe(5n);
    }
    await writeFile(path, bytes);
    const reader = zip64
      ? new ZipArtifactReader(path, "zip", { memberCount: 2 })
      : createReader(
          path,
          "zip",
          {},
          undefined,
          undefined,
          undefined,
          resolveArtifactReaderLimits({ zip: { member_count: 2 } }),
        );
    if (reader === undefined) throw new Error("Missing ZIP reader");
    try {
      await expect(collectEntries(reader)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.zip.member_count",
          effective_value: 2,
          unit: "count",
          required_value: 5,
        },
      });
    } finally {
      await reader.close();
    }
  },
);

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
      const reader = closedAfterTest(new ZipArtifactReader(path, "zip"));
      const result = await collectEntriesWithCoverage(reader);
      expect(result.entries.map((entry) => entry.path)).toEqual([
        "a.bin",
        "b.bin",
      ]);
      expect(result.coverage).toEqual([{ status, limitations }]);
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
