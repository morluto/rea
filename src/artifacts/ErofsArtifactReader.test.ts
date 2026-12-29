import { createRequire } from "node:module";
import { deflateRawSync, zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  buildErofsImage,
  EROFS_FEATURE,
  lz4Repeat,
  type ErofsFixture,
  type ErofsFixtureNode,
  type ErofsFixtureOptions,
  type ErofsPiece,
  type ErofsStorage,
} from "../../tests/fixtures/erofsImage.js";
import {
  expectImageContent,
  listFilesystemImage,
} from "../../tests/fixtures/filesystemImageListing.js";
import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { ErofsArtifactReader } from "./ErofsArtifactReader.js";

const listing = (
  bytes: Buffer,
  limits: Partial<FilesystemImageReaderLimits> = {},
  expandedBytes?: number,
) =>
  listFilesystemImage(
    bytes,
    (path) =>
      new ErofsArtifactReader(
        path,
        undefined,
        { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...limits },
        expandedBytes,
      ),
  );

const BLOCK = 4096;
const repeated = (unit: string, length: number): Buffer =>
  Buffer.alloc(length, unit);
const { compressFile } = createRequire(import.meta.url)("lzma-purejs") as {
  readonly compressFile: (data: Buffer) => Buffer;
};
const microLzma = (data: Buffer): Buffer => {
  const alone = compressFile(data);
  return Buffer.concat([Buffer.from([alone[0]! ^ 0xff]), alone.subarray(14)]);
};
const text = Buffer.from("ro.vendor=1\n");
const large = repeated("0123456789abcdef", 3 * BLOCK + 100);

const tree: readonly ErofsFixtureNode[] = [
  { path: "build.prop", data: text },
  { path: "bin", directory: true },
  { path: "bin/tool", data: large, mode: 0o4755, extended: true },
  { path: "bin/copy", hardLinkTo: "bin/tool" },
  { path: "bin/link", target: "d/".repeat(40) },
  { path: "bin/queue", fifo: true },
  { path: "empty" },
];

it.each([
  [[104, 127], "468"],
  [[106, 107, 120], "46a"],
  [[127], "47f"],
] as const)(
  "reports the count and first offset for EROFS reserved bytes at %j",
  async (offsets, first) => {
    const { bytes } = buildErofsImage(tree);
    for (const offset of offsets) bytes[1024 + offset] = 1;
    bytes.writeUInt32LE(0xffffffff, 1024 + 108);
    const image = await listing(bytes);
    expect(image.coverage).toEqual({
      status: "unknown",
      limitations: [
        `EROFS superblock reserved fields contain ${String(offsets.length)} nonzero byte(s), the first at offset 0x${first}. These bytes were not interpreted.`,
      ],
    });
    expectImageContent(image.contents.get("build.prop"), text);
    expect([...image.entries.keys()]).toContain("bin/tool");
  },
);

it("reports unrecognized compression declarations alongside known algorithms", async () => {
  const { bytes } = buildErofsImage(tree, {
    incompatible: EROFS_FEATURE.compressionConfigs,
    algorithms: 0x8011,
  });
  const image = await listing(bytes);
  expect(image.metadata).toMatchObject({
    compression: ["lz4", "compression-bit-4", "compression-bit-15"],
  });
  expect(image.coverage).toEqual({
    status: "unknown",
    limitations: [
      expect.stringContaining("compression-bit-4, compression-bit-15"),
    ],
  });
  expectImageContent(image.contents.get("build.prop"), text);
});

it("reports only LZ4 for a legacy maximum distance of 65535", async () => {
  const { bytes } = buildErofsImage(tree, {
    incompatible: 0,
    algorithms: 0xffff,
  });
  const image = await listing(bytes);
  expect(image.metadata).toMatchObject({ compression: ["lz4"] });
  expect(image.coverage).toEqual({ status: "complete", limitations: [] });
});

it("keeps the shared xattr prefix and build time out of the reserved bytes", async () => {
  const { bytes } = buildErofsImage(tree);
  bytes.writeUInt32LE(0x20, 1024 + 8);
  bytes[1024 + 91] = 2;
  bytes[1024 + 105] = 1;
  bytes.writeUInt32LE(0x01020304, 1024 + 108);
  const image = await listing(bytes);
  expect(image.coverage).toEqual({ status: "complete", limitations: [] });
  expectImageContent(image.contents.get("bin/tool"), large);
});

it("lists the tree with owners, links and special nodes", async () => {
  const { bytes, inodes } = buildErofsImage(tree);
  const image = await listing(bytes);
  expect(image.coverage).toEqual({ status: "complete", limitations: [] });
  expect([...image.entries.keys()]).toEqual([
    "build.prop",
    "bin",
    "empty",
    "bin/tool",
    "bin/copy",
    "bin/link",
  ]);
  expectImageContent(image.contents.get("bin/copy"), large);
  expect(image.entries.get("build.prop")?.formatMetadata).toEqual({
    kind: "erofs-entry",
    inode: inodes.get("build.prop"),
    mode: 0o644,
    uid: 1000,
    gid: 2000,
    links: 1,
    mtime: 1_230_768_000,
    layout: "contiguous",
  });
  expect(image.entries.get("bin/tool")).toMatchObject({
    executable: true,
    declaredSize: large.length,
    formatMetadata: {
      mode: 0o4755,
      uid: 100_000,
      gid: 200_000,
      mtime: 1_600_000_000,
    },
  });
  expect(image.entries.get("bin/link")?.linkTarget?.text).toBe("d/".repeat(40));
  expect(image.omissions).toEqual([{ path: "bin/queue", kind: "fifo" }]);
  expect(image.metadata).toMatchObject({
    kind: "erofs",
    uuid: "00112233-4455-6677-8899-aabbccddeeff",
    volume_name: "vendor",
    block_size: BLOCK,
    features: ["lz4_0padding"],
    compression: ["lz4"],
    directory_count: 1,
    file_count: 4,
    symlink_count: 1,
    special_node_count: 1,
  });
});

const lz4 = (unit: string, length: number): ErofsPiece => ({
  encoded: lz4Repeat(Buffer.from(unit), length),
  length,
});
const plain = (unit: string, length: number): ErofsPiece => ({
  plain: repeated(unit, length),
  length,
});

const mixed: readonly ErofsPiece[] = [
  lz4("ab", 5000),
  plain("P", 3500),
  lz4("cde", 90_000),
  lz4("f", 20_000),
  plain("Q", 4096),
  lz4("gh", 9000),
];
const mixedContent = Buffer.concat([
  repeated("ab", 5000),
  repeated("P", 3500),
  repeated("cde", 90_000),
  repeated("f", 20_000),
  repeated("Q", 4096),
  repeated("gh", 9000),
]);
const incompressible = Buffer.from(
  Array.from({ length: 9000 }, (_, index) => (index * index * 31) >>> 3),
);
const wide: ErofsPiece = {
  encoded: lz4Repeat(incompressible, 49_000),
  length: 49_000,
};
const wideContent = Buffer.alloc(49_000, incompressible);

const { zeroPadding, compressionConfigs, inlineTail, fragments } =
  EROFS_FEATURE;
const withAlgorithm = (bit: number): ErofsFixtureOptions => ({
  incompatible: zeroPadding | compressionConfigs,
  algorithms: 1 << bit,
});

const layouts: readonly {
  readonly name: string;
  readonly data: Buffer;
  readonly storage: ErofsStorage;
  readonly layout: string;
  readonly options?: ErofsFixtureOptions;
}[] = [
  {
    name: "blocks and an inline tail",
    data: large,
    storage: { kind: "flat", inline: true },
    layout: "fragmented",
  },
  {
    name: "only an inline tail",
    data: text,
    storage: { kind: "flat", inline: true },
    layout: "contiguous",
  },
  {
    name: "adjacent chunks",
    data: large,
    storage: { kind: "chunks" },
    layout: "contiguous",
  },
  {
    name: "chunks with a hole",
    data: Buffer.concat([
      repeated("a", 2 * BLOCK),
      Buffer.alloc(4 * BLOCK),
      repeated("b", 700),
    ]),
    storage: { kind: "chunks", indexed: true, bits: 1 },
    layout: "sparse",
  },
  {
    name: "a full index",
    data: mixedContent,
    storage: { kind: "compressed", index: "full", pieces: mixed },
    layout: "compressed",
  },
  {
    name: "a compact index",
    data: mixedContent,
    storage: { kind: "compressed", index: "compact", pieces: mixed },
    layout: "compressed",
  },
  {
    name: "a compact index with 2-byte entries",
    data: mixedContent,
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: mixed,
      narrow: true,
    },
    layout: "compressed",
  },
  {
    name: "16 KiB blocks",
    data: Buffer.concat([
      repeated("ab", 40_000),
      repeated("P", 12_000),
      repeated("cde", 90_000),
    ]),
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [lz4("ab", 40_000), plain("P", 12_000), lz4("cde", 90_000)],
    },
    layout: "compressed",
    options: { blockSize: 16_384 },
  },
  {
    name: "compressed runs of several blocks",
    data: Buffer.concat([wideContent, mixedContent]),
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [wide, ...mixed],
      narrow: true,
      large: true,
    },
    layout: "compressed",
  },
  {
    name: "compressed runs of several blocks in a full index",
    data: Buffer.concat([wideContent, mixedContent]),
    storage: {
      kind: "compressed",
      index: "full",
      pieces: [wide, ...mixed],
      large: true,
    },
    layout: "compressed",
  },
  {
    name: "a compressed tail beside the index",
    data: Buffer.concat([repeated("ab", 5000), repeated("tail", 6000)]),
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [lz4("ab", 5000), lz4("tail", 6000)],
      inlineTail: true,
    },
    layout: "compressed",
    options: { incompatible: zeroPadding | inlineTail },
  },
  {
    name: "a hole and a shared run in a full index",
    data: Buffer.concat([
      repeated("ab", 5000),
      Buffer.alloc(9000),
      repeated("xyz", 4500),
    ]),
    storage: {
      kind: "compressed",
      index: "full",
      pieces: [
        lz4("ab", 5000),
        { hole: true, length: 9000 },
        { partial: lz4Repeat(Buffer.from("xyz"), 20_000), length: 4500 },
      ],
    },
    layout: "compressed",
  },
  {
    name: "LZ4 blocks followed by padding",
    data: mixedContent,
    storage: { kind: "compressed", index: "full", pieces: mixed },
    layout: "compressed",
    options: { incompatible: 0, algorithms: 0xffff },
  },
  {
    name: "DEFLATE",
    data: wideContent,
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [{ encoded: deflateRawSync(wideContent), length: 49_000 }],
      algorithm: 2,
      large: true,
    },
    layout: "compressed",
    options: withAlgorithm(2),
  },
  {
    name: "Zstandard",
    data: wideContent,
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [{ encoded: zstdCompressSync(wideContent), length: 49_000 }],
      algorithm: 3,
      large: true,
    },
    layout: "compressed",
    options: withAlgorithm(3),
  },
  {
    name: "MicroLZMA",
    data: wideContent,
    storage: {
      kind: "compressed",
      index: "compact",
      pieces: [{ encoded: microLzma(wideContent), length: 49_000 }],
      algorithm: 1,
      large: true,
    },
    layout: "compressed",
    options: withAlgorithm(1),
  },
  {
    name: "a partial MicroLZMA block",
    data: repeated("m", 4500),
    storage: {
      kind: "compressed",
      index: "full",
      pieces: [{ partial: microLzma(repeated("m", 20_000)), length: 4500 }],
      algorithm: 1,
    },
    layout: "compressed",
    options: withAlgorithm(1),
  },
];

it.each(layouts)(
  "reads a file stored as $name",
  async ({ data, storage, layout, options }) => {
    const { bytes } = buildErofsImage(
      [
        { path: "before", data: text },
        { path: "file", data, storage },
      ],
      options,
    );
    const image = await listing(bytes);
    expectImageContent(image.contents.get("file"), data);
    expectImageContent(image.contents.get("before"), text);
    expect(image.entries.get("file")?.formatMetadata).toMatchObject({ layout });
    expect(image.coverage?.status).toBe("complete");
  },
);

it("splits a plain block that wraps around its block boundary", async () => {
  const start = repeated("ab", 5000);
  const data = Buffer.from(incompressible.subarray(0, BLOCK));
  const within = start.length % BLOCK;
  const rotated = Buffer.concat([
    data.subarray(BLOCK - within),
    data.subarray(0, BLOCK - within),
  ]);
  const { bytes } = buildErofsImage([
    {
      path: "file",
      data: Buffer.concat([start, data]),
      storage: {
        kind: "compressed",
        index: "full",
        pieces: [lz4("ab", start.length), { plain: rotated, length: BLOCK }],
        interlaced: true,
      },
    },
  ]);
  expectImageContent(
    (await listing(bytes)).contents.get("file"),
    Buffer.concat([start, data]),
  );
});

describe("packed data shared by several files", () => {
  const packed = Buffer.concat([
    repeated("ab", 30_000),
    incompressible.subarray(0, BLOCK),
    repeated("cde", 30_000),
  ]);
  const pieces = [
    lz4("ab", 30_000),
    { plain: incompressible.subarray(0, BLOCK), length: BLOCK },
    lz4("cde", 30_000),
  ];
  const part = (path: string, offset: number, length: number) => ({
    path,
    data: packed.subarray(offset, offset + length),
    storage: { kind: "packed" as const, offset },
  });
  const files: readonly ErofsFixtureNode[] = [
    part("first", 0, 100),
    part("second", 100, 29_900),
    part("across", 29_990, BLOCK + 20),
    part("last", 40_000, packed.length - 40_000),
    part("again", 5, 10),
    {
      path: "tail",
      data: Buffer.concat([
        repeated("xy", 5000),
        packed.subarray(31_000, 38_000),
      ]),
      storage: {
        kind: "compressed",
        index: "compact",
        pieces: [lz4("xy", 5000), { packedAt: 31_000, length: 7000 }],
      },
    },
  ];
  const options = {
    incompatible: zeroPadding | fragments,
    packed: {
      data: packed,
      storage: {
        kind: "compressed" as const,
        index: "compact" as const,
        pieces,
      },
    },
  };

  it("reads each file from its part", async () => {
    const image = await listing(buildErofsImage(files, options).bytes);
    for (const { path, data } of files)
      expectImageContent(image.contents.get(path), data!);
    expect(image.coverage?.status).toBe("complete");
  });

  it("reports a part that the packed data does not have", async () => {
    const { bytes } = buildErofsImage(
      [part("first", 0, 100), { ...part("late", 0, 100), size: 90_000 }],
      options,
    );
    const image = await listing(bytes);
    expectImageContent(image.contents.get("first"), packed.subarray(0, 100));
    expect(image.contents.get("late")).toMatch(/packed bytes 0 to 89999/u);
    expect(image.coverage?.status).toBe("unknown");
  });

  it("counts the packed data's index once toward the mapping limit", async () => {
    const { bytes } = buildErofsImage(files.slice(0, 5), options);
    const indexBytes = Math.ceil(packed.length / BLOCK) * 4;
    await expect(
      listing(bytes, { mapping_bytes: 5 * 8 + 8 + indexBytes - 32 }),
    ).rejects.toMatchObject({
      reason: "limit",
      message: expect.stringContaining("artifact_limits.erofs.mapping_bytes"),
    });
    const image = await listing(bytes, {
      mapping_bytes: 5 * 8 + 8 + indexBytes + 32,
    });
    expect(image.coverage?.status).toBe("complete");
  });
});

describe("damaged and incomplete images", () => {
  const compressed = (
    pieces: readonly ErofsPiece[],
    options?: Partial<Extract<ErofsStorage, { kind: "compressed" }>>,
  ): ErofsFixtureNode => ({
    path: "file",
    size: pieces.reduce((total, { length }) => total + length, 0),
    storage: { kind: "compressed", index: "full", pieces, ...options },
  });

  it.each<{
    readonly name: string;
    readonly node: ErofsFixtureNode;
    readonly options?: ErofsFixtureOptions;
    readonly damage?: (image: ErofsFixture) => Buffer | void;
    readonly reason: RegExp;
    readonly stage: "listing" | "content";
  }>([
    {
      name: "compressed data that is not LZ4",
      node: compressed([{ encoded: Buffer.alloc(40, 0xff), length: 9000 }]),
      reason: /LZ4/u,
      stage: "content",
    },
    {
      name: "a compressed block of zeros",
      node: compressed([{ encoded: Buffer.alloc(BLOCK), length: 9000 }]),
      reason: /holds only zeros/u,
      stage: "content",
    },
    {
      name: "DEFLATE data of another length",
      node: compressed(
        [{ encoded: deflateRawSync(repeated("a", 9001)), length: 9000 }],
        { algorithm: 2 },
      ),
      options: withAlgorithm(2),
      reason: /decodes to 9001 bytes instead of 9000/u,
      stage: "content",
    },
    {
      name: "broken Zstandard data",
      node: compressed([{ encoded: Buffer.alloc(40, 0xff), length: 9000 }], {
        algorithm: 3,
      }),
      options: withAlgorithm(3),
      reason: /zstd data at byte \d+ cannot be decoded/u,
      stage: "content",
    },
    {
      name: "invalid MicroLZMA properties",
      node: compressed([{ encoded: Buffer.alloc(40, 1), length: 9000 }], {
        algorithm: 1,
      }),
      options: withAlgorithm(1),
      reason:
        /lzma data at byte \d+ cannot be decoded \(the stream has no valid MicroLZMA properties\)/u,
      stage: "content",
    },
    {
      name: "an unrecognized algorithm that the superblock lists",
      node: compressed([{ encoded: Buffer.alloc(40, 1), length: 9000 }]),
      options: withAlgorithm(4),
      damage: ({ bytes, inodeOffset }) => {
        const header = Math.ceil((inodeOffset.get("file")! + 32) / 8) * 8;
        bytes[header + 6] = 4;
      },
      reason: /algorithm 4, which this reader does not support/u,
      stage: "listing",
    },
    {
      name: "an algorithm that the superblock does not list",
      node: compressed([{ encoded: Buffer.alloc(40, 1), length: 9000 }], {
        algorithm: 3,
      }),
      reason: /algorithm 3, which the superblock does not list/u,
      stage: "listing",
    },
    {
      name: "fewer plain bytes than the file needs",
      node: compressed([{ plain: repeated("a", 100), length: 5000 }]),
      reason: /stores 4096 plain bytes for 5000 bytes/u,
      stage: "listing",
    },
    {
      name: "data on a separate device",
      node: {
        path: "file",
        data: large,
        storage: { kind: "chunks", indexed: true, device: 1 },
      },
      options: {
        incompatible: EROFS_FEATURE.chunks | EROFS_FEATURE.devices,
        extraDevices: 1,
      },
      reason: /extra device 1, which is a separate file/u,
      stage: "listing",
    },
    {
      name: "blocks past the end of the image",
      node: { path: "file", data: large },
      damage: ({ bytes, inodeOffset }) => {
        bytes.writeUInt32LE(9999, inodeOffset.get("file")! + 16);
      },
      reason: /outside the filesystem, which ends at byte \d+/u,
      stage: "listing",
    },
    {
      name: "data that points into the bytes after the filesystem",
      node: { path: "file", data: large },
      damage: ({ bytes, inodeOffset }) => {
        bytes.writeUInt32LE(
          bytes.length / BLOCK,
          inodeOffset.get("file")! + 16,
        );
        return Buffer.concat([bytes, Buffer.alloc(large.length + BLOCK)]);
      },
      reason: /outside the filesystem, which ends at byte \d+/u,
      stage: "listing",
    },
    {
      name: "data that the shortened image lacks",
      node: { path: "file", data: large },
      damage: ({ bytes, inodeOffset }) => {
        const blocks = bytes.length / BLOCK;
        bytes.writeUInt32LE(blocks + 100, 1024 + 36);
        bytes.writeUInt32LE(blocks + 1, inodeOffset.get("file")! + 16);
      },
      reason: /past the \d+ available image bytes/u,
      stage: "listing",
    },
    {
      name: "extent records with a high extent count",
      node: compressed([{ plain: text, length: text.length }]),
      damage: ({ bytes, inodeOffset }) => {
        const header = Math.ceil((inodeOffset.get("file")! + 32) / 8) * 8;
        bytes[header + 4]! |= 1;
        bytes[header + 7]! = 0x10;
      },
      reason: /compressed data as extent records/u,
      stage: "listing",
    },
    {
      name: "a missing packed inode with a high fragment offset",
      node: {
        path: "file",
        data: text,
        storage: { kind: "packed", offset: 0 },
      },
      options: { incompatible: zeroPadding | fragments },
      damage: ({ bytes, inodeOffset }) => {
        const header = Math.ceil((inodeOffset.get("file")! + 32) / 8) * 8;
        bytes[header + 7]! |= 0x10;
      },
      reason: /packed data that the image does not have/u,
      stage: "listing",
    },
    {
      name: "a compact index whose clusters are larger than a block",
      node: compressed([{ encoded: Buffer.alloc(40, 1), length: 9000 }], {
        index: "compact",
      }),
      damage: ({ bytes, inodeOffset }) => {
        const header = Math.ceil((inodeOffset.get("file")! + 32) / 8) * 8;
        bytes[header + 7]! |= 1;
      },
      reason: /compact index with 8192-byte clusters in 4096-byte blocks/u,
      stage: "listing",
    },
  ])(
    "reports $name and keeps the other files",
    async ({ node, options, damage, reason, stage }) => {
      const fixture = buildErofsImage(
        [{ path: "before", data: text }, node],
        options,
      );
      const image = await listing(damage?.(fixture) ?? fixture.bytes);
      expect(image.contents.get("file")).toMatch(reason);
      expectImageContent(image.contents.get("before"), text);
      expect(image.coverage?.status).toBe(
        stage === "listing" ? "unknown" : "complete",
      );
    },
  );

  it.each<{
    readonly name: string;
    readonly damage: (image: ErofsFixture) => Buffer | void;
    readonly limitation: RegExp;
  }>([
    {
      name: "a directory block whose names start inside its records",
      damage: ({ bytes, inodeOffset }) => {
        const block = bytes.readUInt32LE(inodeOffset.get("bin")! + 16);
        bytes.writeUInt16LE(7, block * BLOCK + 8);
      },
      limitation: /1 erofs directory listing\(s\) are incomplete.*bin: /u,
    },
    {
      name: "a directory linked into itself",
      damage: ({ bytes, inodeOffset, inodes }) => {
        const block = bytes.readUInt32LE(inodeOffset.get("bin")! + 16);
        bytes.writeBigUInt64LE(BigInt(inodes.get("")!), block * BLOCK + 24);
      },
      limitation: /is already listed at another path/u,
    },
    {
      name: "a record that names no inode",
      damage: ({ bytes, inodeOffset }) => {
        const block = bytes.readUInt32LE(inodeOffset.get("bin")! + 16);
        bytes.writeBigUInt64LE(1n << 60n, block * BLOCK + 24);
      },
      limitation: /1 erofs directory listing\(s\) are incomplete/u,
    },
    {
      name: "a directory entry with a nonzero reserved byte",
      damage: ({ bytes, inodeOffset }) => {
        const block = bytes.readUInt32LE(inodeOffset.get("bin")! + 16);
        bytes[block * BLOCK + 11] = 1;
      },
      limitation:
        /1 erofs directory listing\(s\) are incomplete.*bin: .*reserved/u,
    },
    {
      name: "bytes after the filesystem",
      damage: ({ bytes }) => Buffer.concat([bytes, Buffer.alloc(BLOCK)]),
      limitation: /4096 byte\(s\) after the EROFS filesystem/u,
    },
  ])("reports $name", async ({ damage, limitation }) => {
    const fixture = buildErofsImage(tree);
    const image = await listing(damage(fixture) ?? fixture.bytes);
    expect(image.coverage).toEqual({
      status: "unknown",
      limitations: [expect.stringMatching(limitation)],
    });
    expectImageContent(image.contents.get("build.prop"), text);
  });

  it("reports reserved compression cluster flags and keeps other files", async () => {
    const data = repeated("a", 9000);
    const fixture = buildErofsImage([
      { path: "before", data: text },
      {
        path: "file",
        data,
        storage: {
          kind: "compressed",
          index: "full",
          pieces: [lz4("a", data.length)],
        },
      },
    ]);
    const control = await listing(fixture.bytes);
    expect(control.coverage?.status).toBe("complete");
    const header = Math.ceil((fixture.inodeOffset.get("file")! + 32) / 8) * 8;
    fixture.bytes[header + 7]! |= 0x10;
    const image = await listing(fixture.bytes);
    expect(image.contents.get("file")).toMatch(
      /compression header sets reserved cluster flags 0x10/u,
    );
    expectImageContent(image.contents.get("before"), text);
    expect(image.coverage?.status).toBe("unknown");
  });

  it("refuses features it cannot read and names them", async () => {
    const { bytes } = buildErofsImage(tree, {
      incompatible: EROFS_FEATURE.wideAddresses | (1 << 20),
    });
    await expect(listing(bytes)).rejects.toMatchObject({
      reason: "unsupported",
      message: expect.stringContaining("48bit, incompatible-bit-20"),
    });
  });

  it("reports a file that ends inside the superblock", async () => {
    const { bytes } = buildErofsImage(tree);
    await expect(listing(bytes.subarray(0, 1100))).rejects.toMatchObject({
      reason: "truncated",
    });
  });
});

it.each([
  {
    limits: { entry_count: 3 },
    parameter: "artifact_limits.erofs.entry_count",
  },
  {
    limits: { directory_bytes: 64 },
    parameter: "artifact_limits.erofs.directory_bytes",
  },
  { limits: { path_bytes: 20 }, parameter: "artifact_limits.erofs.path_bytes" },
  {
    limits: { mapping_bytes: 64 },
    parameter: "artifact_limits.erofs.mapping_bytes",
  },
  { limits: {}, expanded: 1000, parameter: "artifact_limits.expanded_bytes" },
])("stops at $parameter", async ({ limits, expanded, parameter }) => {
  const { bytes } = buildErofsImage([
    ...tree,
    {
      path: "packed.bin",
      data: mixedContent,
      storage: { kind: "compressed", index: "full", pieces: mixed },
    },
  ]);
  await expect(listing(bytes, limits, expanded)).rejects.toMatchObject({
    reason: "limit",
    message: expect.stringContaining(parameter),
  });
});

it("recognizes the superblock and not a file that only has its magic", () => {
  const { bytes } = buildErofsImage(tree);
  const recognized = (prefix: Buffer) =>
    recognizeArtifactFormat({
      prefix,
      fileSize: prefix.length,
      espFlashLayout: false,
      kubernetesAuditEvent: false,
    })?.format;
  expect(recognized(bytes.subarray(0, 32 * 1024))).toBe("erofs");
  const magic = Buffer.alloc(32 * 1024);
  bytes.copy(magic, 1024, 1024, 1028);
  expect(recognized(magic)).toBeUndefined();
});
