import { createHash } from "node:crypto";
import { readFile, truncate } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { crc32, createGzip, gzipSync, zstdCompressSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";

import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import {
  compressXz,
  replaceXzBindingForTests,
  XZ_DICTIONARY_MAX_BYTES,
} from "../compression/xzDecoder.js";
import { ArtifactReaderFailure } from "../resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { DebArtifactReader } from "./DebArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";

const arMember = (name: string, payload: Uint8Array | string): Buffer => {
  const data =
    typeof payload === "string"
      ? Buffer.from(payload, "utf8")
      : Buffer.from(payload);
  const header = Buffer.alloc(60, 0x20);
  header.write(name.padEnd(16, " ").slice(0, 16), 0, "ascii");
  header.write("0", 16, "ascii");
  header.write("0", 28, "ascii");
  header.write("0", 34, "ascii");
  header.write("100644", 40, "ascii");
  header.write(String(data.length), 48, "ascii");
  header.write("`\n", 58, "ascii");
  return data.length % 2 === 1
    ? Buffer.concat([header, data, Buffer.from("\n", "ascii")])
    : Buffer.concat([header, data]);
};

const tarHeader = (
  name: string,
  size: number,
  mode = "0000755",
  typeFlag = "0",
): Buffer => {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, "utf8");
  header.write(mode, 100, "ascii");
  header.write("0000000", 108, "ascii");
  header.write("0000000", 116, "ascii");
  header.write(size.toString(8).padStart(11, "0"), 124, "ascii");
  header.write("00000000000", 136, "ascii");
  header.fill(0x20, 148, 156);
  header.write(typeFlag, 156, "ascii");
  header.write("ustar\0", 257, "ascii");
  header.write("00", 263, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return header;
};

const buildHelloDeb = (
  binaryPayload: Buffer,
  entryName = "./usr/bin/hello",
): Buffer => {
  const padded = Buffer.alloc(Math.ceil(binaryPayload.length / 512) * 512, 0);
  binaryPayload.copy(padded);
  const tar = Buffer.concat([
    tarHeader(entryName, binaryPayload.length),
    padded,
    Buffer.alloc(1024, 0),
  ]);
  const dataTarGz = gzipSync(tar);
  const controlTarGz = gzipSync(Buffer.alloc(1024, 0));
  return Buffer.concat([
    Buffer.from("!<arch>\n", "ascii"),
    arMember("debian-binary", "2.0\n"),
    arMember("control.tar.gz", controlTarGz),
    arMember("data.tar.gz", dataTarGz),
  ]);
};

const buildMinimalXz = (lzma2DictPropByte: number): Buffer => {
  const flags = Buffer.from([0x00, 0x00]);
  const headerCrc = Buffer.alloc(4);
  headerCrc.writeUInt32LE(crc32(flags), 0);
  const streamHeader = Buffer.concat([
    Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
    flags,
    headerCrc,
  ]);

  const blockHeader12 = Buffer.alloc(12, 0);
  blockHeader12[0] = 0x02;
  blockHeader12[1] = 0x00;
  blockHeader12[2] = 0x21;
  blockHeader12[3] = 0x01;
  blockHeader12[4] = lzma2DictPropByte;
  blockHeader12.writeUInt32LE(crc32(blockHeader12.subarray(0, 8)), 8);

  const blockData = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const unpaddedSize = 12 + 1;
  const indexBody = Buffer.from([0x00, 0x01, unpaddedSize, 0x00]);
  const indexCrc = Buffer.alloc(4);
  indexCrc.writeUInt32LE(crc32(indexBody), 0);
  const index = Buffer.concat([indexBody, indexCrc]);

  const footer = Buffer.alloc(12, 0);
  footer.writeUInt32LE(index.length / 4 - 1, 4);
  flags.copy(footer, 8);
  footer.writeUInt32LE(crc32(footer.subarray(4, 10)), 0);
  footer[10] = 0x59;
  footer[11] = 0x5a;
  return Buffer.concat([streamHeader, blockHeader12, blockData, index, footer]);
};

const buildDebArchive = (dataName: string, dataPayload: Buffer): Buffer =>
  Buffer.concat([
    Buffer.from("!<arch>\n", "ascii"),
    arMember("debian-binary", "2.0\n"),
    arMember("control.tar.gz", gzipSync(Buffer.alloc(1024, 0))),
    arMember(dataName, dataPayload),
  ]);

const readDebFailure = async (
  debPath: string,
  expandedBytesLimit?: number,
): Promise<unknown> => {
  const reader = new DebArtifactReader(debPath, undefined, expandedBytesLimit);
  try {
    for await (const _ of reader.entries()) {
    }
    return undefined;
  } catch (cause: unknown) {
    return cause;
  } finally {
    await reader.close();
  }
};

afterEach(() => {
  replaceXzBindingForTests(undefined);
});

it("lists and extracts a regular file (including leading ./) from a .deb data archive", async () => {
  const payload = Buffer.from("#!/bin/sh\necho hello\n", "utf8");
  const debPath = await createTestTempFile(
    "rea-deb-",
    "hello_2.10-3_amd64.deb",
    buildHelloDeb(payload),
  );
  const outputRoot = join(
    await createTestTempDirectory("rea-deb-out-"),
    "extracted",
  );

  const reader = new DebArtifactReader(debPath);
  const listed: { path: string; sourcePath?: string }[] = [];
  for await (const entry of reader.entries())
    listed.push({
      path: entry.path,
      ...(entry.sourcePath !== undefined
        ? { sourcePath: entry.sourcePath }
        : {}),
    });
  await reader.close();
  expect(listed).toEqual([
    { path: "usr/bin/hello", sourcePath: "./usr/bin/hello" },
  ]);

  const scope = new ArtifactResourceScope();
  try {
    await extractArtifact({
      inputPath: debPath,
      inputFormat: "deb",
      outputRoot,
      environment: {},
      integrityPolicy: "fail",
      resourceScope: scope,
    });
  } finally {
    await scope.close();
  }
  const extractedBytes = await readFile(join(outputRoot, "usr/bin/hello"));
  expect(Buffer.compare(extractedBytes, payload)).toBe(0);
  expect(createHash("sha256").update(extractedBytes).digest("hex")).toBe(
    createHash("sha256").update(payload).digest("hex"),
  );
});

it.each([
  {
    extraBefore: Buffer.alloc(0),
    extraAfter: Buffer.alloc(0),
    limitation: null,
  },
  {
    extraBefore: Buffer.alloc(0),
    extraAfter: arMember("_meta", "ordinary package metadata"),
    limitation: null,
  },
  {
    extraBefore: arMember("/0", "unresolved"),
    extraAfter: Buffer.alloc(0),
    limitation: "1 ar member name(s) could not be resolved.",
  },
  {
    extraBefore: Buffer.alloc(0),
    extraAfter: arMember("data.tar", Buffer.alloc(1024)),
    limitation: "1 additional data archive member(s) were not inventoried.",
  },
  {
    extraBefore: Buffer.alloc(0),
    extraAfter: Buffer.from("unfinished ar header"),
    limitation: "Invalid or truncated ar header",
  },
  {
    extraBefore: Buffer.alloc(0),
    extraAfter: arMember("_meta", "ordinary package metadata").subarray(0, 60),
    limitation: "Truncated ar member",
  },
])(
  "reports the coverage of the ar container around data.tar",
  async ({ extraBefore, extraAfter, limitation }) => {
    const data = Buffer.concat([
      tarHeader("usr/share/doc/example.txt", 0),
      Buffer.alloc(1024),
    ]);
    const debPath = await createTestTempFile(
      "rea-deb-ar-coverage-",
      "example.deb",
      Buffer.concat([
        Buffer.from("!<arch>\n", "ascii"),
        arMember("debian-binary", "2.0\n"),
        extraBefore,
        arMember("data.tar", data),
        extraAfter,
      ]),
    );
    const reader = new DebArtifactReader(debPath);
    const entries: string[] = [];
    let coverage:
      | { readonly status: string; readonly limitations: readonly string[] }
      | undefined;
    try {
      for await (const entry of reader.entries(undefined, {
        onCoverage: (result) => {
          coverage = result;
        },
      }))
        entries.push(entry.path);
    } finally {
      await reader.close();
    }
    expect(entries).toEqual(["usr/share/doc/example.txt"]);
    expect(coverage?.status).toBe(limitation === null ? "complete" : "unknown");
    if (limitation !== null)
      expect(
        coverage?.limitations.some((text) => text.includes(limitation)),
      ).toBe(true);
  },
);

it("lists a large stored tar and reads only the selected member", async () => {
  const archiveBytes = 80 * 1024 * 1024;
  const sample = Buffer.from("sample");
  const block = Buffer.alloc(512);
  sample.copy(block);
  const archiveHeader = arMember("data.tar", Buffer.alloc(0));
  archiveHeader.write(String(archiveBytes).padEnd(10), 48, "ascii");
  const ar = Buffer.concat([
    Buffer.from("!<arch>\n", "ascii"),
    arMember("debian-binary", "2.0\n"),
    archiveHeader,
  ]);
  const path = await createTestTempFile(
    "rea-deb-large-stored-",
    "example.deb",
    Buffer.concat([
      ar,
      tarHeader("sample.txt", sample.length),
      block,
      tarHeader("unused.bin", archiveBytes - 2560),
    ]),
  );
  await truncate(path, ar.length + archiveBytes);
  const reader = new DebArtifactReader(path);
  try {
    const entries = [];
    for await (const entry of reader.entries()) entries.push(entry);
    expect(entries.map((entry) => entry.path)).toEqual([
      "sample.txt",
      "unused.bin",
    ]);
    const stream = await reader.open(entries[0]!);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.compare(Buffer.concat(chunks), sample)).toBe(0);
  } finally {
    await reader.close();
  }
});

it("extracts zstd-compressed data.tar.zst archives", async () => {
  const payload = Buffer.from("zstd payload", "utf8");
  const padded = Buffer.alloc(512, 0);
  payload.copy(padded);
  const tar = Buffer.concat([
    tarHeader("usr/bin/ztool", payload.length),
    padded,
    Buffer.alloc(1024, 0),
  ]);
  const debPath = await createTestTempFile(
    "rea-deb-zst-",
    "ztool.deb",
    buildDebArchive("data.tar.zst", zstdCompressSync(tar)),
  );
  const reader = new DebArtifactReader(debPath);
  const entries = [];
  for await (const entry of reader.entries()) entries.push(entry);
  const stream = await reader.open(entries[0]!);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  await reader.close();
  expect(entries.map((e) => e.path)).toEqual(["usr/bin/ztool"]);
  expect(Buffer.concat(chunks).toString("utf8")).toBe("zstd payload");
});

it("preserves duplicate tar members with distinct keys and marks trailing non-zero bytes as unknown coverage", async () => {
  const first = Buffer.from("first", "utf8");
  const second = Buffer.from("second", "utf8");
  const blockA = Buffer.alloc(512, 0);
  first.copy(blockA);
  const blockB = Buffer.alloc(512, 0);
  second.copy(blockB);
  const tar = Buffer.concat([
    tarHeader("usr/bin/dup", first.length),
    blockA,
    tarHeader("usr/bin/dup", second.length),
    blockB,
    Buffer.alloc(1024, 0),
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]);
  const debPath = await createTestTempFile(
    "rea-deb-dup-",
    "dup.deb",
    buildDebArchive("data.tar.gz", gzipSync(tar)),
  );
  const reader = new DebArtifactReader(debPath);
  let coverage: { status: string; limitations: readonly string[] } | undefined;
  const entries = [];
  for await (const entry of reader.entries(undefined, {
    onCoverage: (c) => {
      coverage = c;
    },
  }))
    entries.push(entry);
  await reader.close();
  expect(entries.map((e) => e.path)).toEqual(["usr/bin/dup", "usr/bin/dup"]);
  expect(new Set(entries.map((e) => e.adapterKey)).size).toBe(2);
  expect(coverage?.status).toBe("unknown");
});

it.each([
  { name: "no tail", tail: Buffer.alloc(0), nonZeroBytes: 0 },
  { name: "zero padding", tail: Buffer.alloc(4), nonZeroBytes: 0 },
  {
    name: "trailing bytes",
    tail: Buffer.from([0, 0x20, 0, 0x20]),
    nonZeroBytes: 2,
  },
])(
  "reports gzip carrier coverage for $name",
  async ({ tail, nonZeroBytes }) => {
    const tar = Buffer.concat([
      tarHeader("usr/share/doc/example.txt", 0),
      Buffer.alloc(1024),
    ]);
    const gzip = gzipSync(tar);
    const packageBytes = buildDebArchive(
      "data.tar.gz",
      Buffer.concat([gzip, tail]),
    );
    const start = packageBytes.indexOf(gzip);
    expect(start).toBeGreaterThan(0);
    const path = await createTestTempFile(
      "rea-deb-gzip-tail-",
      "example.deb",
      packageBytes,
    );
    const reader = new DebArtifactReader(path);
    let coverage:
      | { status: string; limitations: readonly string[] }
      | undefined;
    const paths: string[] = [];
    try {
      for await (const entry of reader.entries(undefined, {
        onCoverage: (result) => {
          coverage = result;
        },
      }))
        paths.push(entry.path);
    } finally {
      await reader.close();
    }
    expect(paths).toEqual(["usr/share/doc/example.txt"]);
    expect(coverage?.status).toBe(nonZeroBytes === 0 ? "complete" : "unknown");
    const tailNotes = coverage?.limitations.filter((message) =>
      message.includes("follow the gzip stream"),
    );
    expect(tailNotes).toEqual(
      nonZeroBytes === 0
        ? []
        : [
            `${String(nonZeroBytes)} non-zero byte(s) follow the gzip stream at file offset ${String(start + gzip.length)}; they were not inventoried.`,
          ],
    );
  },
);

it("charges decoded tar bytes equally across compressed encodings", async () => {
  const payload = Buffer.from("package documentation", "utf8");
  const block = Buffer.alloc(512);
  payload.copy(block);
  const tar = Buffer.concat([
    tarHeader("usr/share/doc/example.txt", payload.length),
    block,
    Buffer.alloc(1024),
  ]);
  const stored = gzipSync(tar, { level: 0 });
  const compressed = gzipSync(tar);
  expect(stored.length).toBeGreaterThan(tar.length);
  expect(compressed.length).toBeLessThan(tar.length);
  const zstd = zstdCompressSync(tar);
  const metadata = Buffer.alloc(8 + tar.length);
  metadata.writeUInt32LE(0x184d2a50, 0);
  metadata.writeUInt32LE(tar.length, 4);
  const paddedZstd = Buffer.concat([metadata, zstd]);
  expect(paddedZstd.length).toBeGreaterThan(tar.length);
  const xz = compressXz(tar);
  const paddedXz = Buffer.concat([xz, Buffer.alloc(tar.length)]);
  expect(paddedXz.length).toBeGreaterThan(tar.length);
  const encodings = [
    { name: "data.tar.gz", bytes: compressed },
    { name: "data.tar.gz", bytes: stored },
    { name: "data.tar.zst", bytes: zstd },
    { name: "data.tar.zst", bytes: paddedZstd },
    { name: "data.tar.xz", bytes: xz },
    { name: "data.tar.xz", bytes: paddedXz },
  ];
  for (const [index, { name, bytes }] of encodings.entries()) {
    const packageBytes = Buffer.concat([
      buildDebArchive(name, bytes),
      arMember("metadata", "following ar member"),
    ]);
    const path = await createTestTempFile(
      "rea-deb-compressed-budget-",
      `example-${String(index)}.deb`,
      packageBytes,
    );
    const reader = new DebArtifactReader(path, undefined, tar.length);
    try {
      const entries = [];
      let coverage: string | undefined;
      for await (const entry of reader.entries(undefined, {
        onCoverage: (result) => {
          coverage = result.status;
        },
      }))
        entries.push(entry);
      expect(coverage).toBe("complete");
      expect(entries.map((entry) => entry.path)).toEqual([
        "usr/share/doc/example.txt",
      ]);
      for (let opened = 0; opened < 2; opened++) {
        const chunks: Buffer[] = [];
        for await (const chunk of await reader.open(entries[0]!))
          chunks.push(chunk as Buffer);
        expect(Buffer.compare(Buffer.concat(chunks), payload)).toBe(0);
      }
    } finally {
      await reader.close();
    }
    expect(await readDebFailure(path, tar.length - 1)).toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: tar.length - 1,
      },
    });
  }
});

it("uses the shared default to read an entry from a larger decoded tar", async () => {
  const payload = Buffer.from("Debian package documentation\n");
  const block = Buffer.alloc(512);
  payload.copy(block);
  const tar = Buffer.concat([
    tarHeader("usr/share/doc/example.txt", payload.length),
    block,
    Buffer.alloc(1024),
  ]);
  const padding = Buffer.alloc(1024 * 1024);
  const gzip = await pipeline(
    Readable.from([tar, ...Array<Buffer>(64).fill(padding)]),
    createGzip(),
    async (output) => {
      const chunks: Buffer[] = [];
      for await (const chunk of output) chunks.push(chunk as Buffer);
      return Buffer.concat(chunks);
    },
  );
  const path = await createTestTempFile(
    "rea-deb-larger-tar-",
    "example.deb",
    buildDebArchive("data.tar.gz", gzip),
  );
  const reader = new DebArtifactReader(path);
  try {
    let coverage: string | undefined;
    const entries = [];
    for await (const entry of reader.entries(undefined, {
      onCoverage: (result) => {
        coverage = result.status;
      },
    }))
      entries.push(entry);
    expect(coverage).toBe("complete");
    expect(entries.map((entry) => entry.path)).toEqual([
      "usr/share/doc/example.txt",
    ]);
    const chunks: Buffer[] = [];
    for await (const chunk of await reader.open(entries[0]!))
      chunks.push(chunk as Buffer);
    expect(Buffer.compare(Buffer.concat(chunks), payload)).toBe(0);
  } finally {
    await reader.close();
  }
  expect(await readDebFailure(path, 64 * 1024 * 1024)).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: 64 * 1024 * 1024,
    },
  });
});

it("extracts Debian packages using BSD #1/N inline member names", async () => {
  const payload = Buffer.from("bsd inline payload", "utf8");
  const block = Buffer.alloc(512, 0);
  payload.copy(block);
  const tar = Buffer.concat([
    tarHeader("./usr/bin/bsd", payload.length),
    block,
    Buffer.alloc(1024, 0),
  ]);
  const gz = gzipSync(tar);
  const inlineName = Buffer.from("data.tar.gz\0", "ascii");
  const debPath = await createTestTempFile(
    "rea-deb-bsd-",
    "bsd.deb",
    buildDebArchive(
      `#1/${String(inlineName.length)}`,
      Buffer.concat([inlineName, gz]),
    ),
  );
  const reader = new DebArtifactReader(debPath);
  const entries = [];
  for await (const entry of reader.entries()) entries.push(entry);
  const stream = await reader.open(entries[0]!);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  await reader.close();
  expect(entries.map((e) => e.path)).toEqual(["usr/bin/bsd"]);
  expect(Buffer.concat(chunks).toString("utf8")).toBe("bsd inline payload");
});

it("reports expanded_bytes and fixed window limits cleanly for Zstandard data.tar.zst", async () => {
  const debTooLarge = buildDebArchive(
    "data.tar.zst",
    zstdCompressSync(Buffer.alloc(1024, 0x41)),
  );
  const tooLargePath = await createTestTempFile(
    "rea-deb-zst-limit-",
    "limit.deb",
    debTooLarge,
  );
  const tooLargeError = await readDebFailure(tooLargePath, 256);
  expect(tooLargeError).toBeInstanceOf(ArtifactReaderFailure);
  expect(tooLargeError).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: 256,
    },
  });
  expect(tooLargeError).not.toHaveProperty("readerLimit.required_value");

  const zstdWindowTooLarge = Buffer.from([
    0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x90, 0x01, 0x00, 0x00,
  ]);
  const windowPath = await createTestTempFile(
    "rea-deb-zst-win-",
    "window.deb",
    buildDebArchive("data.tar.zst", zstdWindowTooLarge),
  );
  const windowError = await readDebFailure(windowPath);
  expect(windowError).toBeInstanceOf(ArtifactReaderFailure);
  expect(windowError).toMatchObject({
    reason: "limit",
    boundary: "memory",
    fixedAllowance: {
      kind: "parser",
      limit: 128 * 1024 * 1024,
      unit: "bytes",
    },
  });
});

it("reports the exact expanded byte requirement for an uncompressed archive", async () => {
  const tar = Buffer.concat([
    tarHeader("usr/share/doc/example.txt", 0),
    Buffer.alloc(1024),
  ]);
  const path = await createTestTempFile(
    "rea-deb-raw-limit-",
    "limit.deb",
    buildDebArchive("data.tar", tar),
  );
  const failure = await readDebFailure(path, tar.length - 1);
  expect(failure).toBeInstanceOf(ArtifactReaderFailure);
  expect(failure).toMatchObject({
    reason: "limit",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: tar.length - 1,
      required_value: tar.length,
    },
  });
});

it("reports a fixed dictionary allowance and retries another caller when XZ decode is cancelled", async () => {
  const xzHugeDict = buildMinimalXz(32);
  replaceXzBindingForTests({
    status: "ready",
    api: {
      compressSync: () => Buffer.alloc(0),
      decompressStream: () => new ReadableStream(),
    },
  });
  const dictPath = await createTestTempFile(
    "rea-deb-xz-dict-",
    "dict.deb",
    buildDebArchive("data.tar.xz", xzHugeDict),
  );
  const dictError = await readDebFailure(dictPath);
  expect(dictError).toBeInstanceOf(ArtifactReaderFailure);
  expect(dictError).toMatchObject({
    reason: "limit",
    boundary: "memory",
    fixedAllowance: {
      kind: "parser",
      limit: XZ_DICTIONARY_MAX_BYTES,
      unit: "bytes",
    },
  });

  const tarPayload = Buffer.from("xz ok payload", "utf8");
  const block = Buffer.alloc(512, 0);
  tarPayload.copy(block);
  const validTar = Buffer.concat([
    tarHeader("usr/bin/xzok", tarPayload.length),
    block,
    Buffer.alloc(1024, 0),
  ]);
  let decodeAttempts = 0;
  const controller = new AbortController();
  const cancelReason = new Error("caller cancelled deb preparation");
  replaceXzBindingForTests({
    status: "ready",
    api: {
      compressSync: () => Buffer.alloc(0),
      decompressStream: () =>
        new ReadableStream<Buffer>({
          pull(ctrl) {
            decodeAttempts += 1;
            if (decodeAttempts === 1) {
              controller.abort(cancelReason);
              ctrl.error(cancelReason);
              return;
            }
            ctrl.enqueue(validTar);
            ctrl.close();
          },
        }),
    },
  });
  const xzStream = buildMinimalXz(16);
  const cancelPath = await createTestTempFile(
    "rea-deb-xz-cancel-",
    "cancel.deb",
    buildDebArchive("data.tar.xz", xzStream),
  );
  const cancelReader = new DebArtifactReader(cancelPath);
  const collect = async (sig?: AbortSignal): Promise<string[]> => {
    const paths: string[] = [];
    for await (const entry of cancelReader.entries(sig)) paths.push(entry.path);
    return paths;
  };
  const [firstResult, secondResult] = await Promise.allSettled([
    collect(controller.signal),
    collect(undefined),
  ]);
  await cancelReader.close();
  expect(firstResult.status).toBe("rejected");
  if (firstResult.status === "rejected") {
    expect(firstResult.reason).toBeInstanceOf(ArtifactReaderFailure);
    expect(firstResult.reason).toMatchObject({
      reason: "cancelled",
      cause: cancelReason,
    });
  }
  expect(secondResult).toEqual({
    status: "fulfilled",
    value: ["usr/bin/xzok"],
  });
});
