import { describe, expect, it } from "vitest";

import {
  buildExt4Image,
  type Ext4Fixture,
  type Ext4FixtureNode,
  type Ext4FixtureOptions,
} from "../../tests/fixtures/ext4Image.js";
import {
  expectImageContent,
  listFilesystemImage,
} from "../../tests/fixtures/filesystemImageListing.js";
import {
  DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS,
  type FilesystemImageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { recognizeArtifactFormat } from "../domain/artifactFormatRecognition.js";
import { Ext4ArtifactReader } from "./Ext4ArtifactReader.js";

const listing = (
  bytes: Buffer,
  limits: Partial<FilesystemImageReaderLimits> = {},
  expandedBytes?: number,
) =>
  listFilesystemImage(
    bytes,
    (path) =>
      new Ext4ArtifactReader(
        path,
        undefined,
        { ...DEFAULT_FILESYSTEM_IMAGE_READER_LIMITS, ...limits },
        expandedBytes,
      ),
  );

const text = Buffer.from("ro.vendor=1\n");
const large = Buffer.alloc(20 * 1024, "0123456789abcdef");
const tree: readonly Ext4FixtureNode[] = [
  { path: "build.prop", data: text },
  { path: "bin", directory: true },
  { path: "bin/tool", data: large, mode: 0o4755 },
  { path: "bin/copy", hardLinkTo: "bin/tool" },
  { path: "bin/short", target: "tool" },
  { path: "bin/long", target: "d/".repeat(40) },
  { path: "bin/queue", fifo: true },
  { path: "empty" },
];

const layouts: readonly (Ext4FixtureOptions & { readonly name: string })[] = [
  { name: "extents" },
  { name: "nested extents", mapping: "nested-extents" },
  { name: "ext2 block maps", mapping: "blocks" },
  { name: "4 KiB blocks", blockSize: 4096, blocks: 64 },
  { name: "64-byte group descriptors", descriptorBytes: 64 },
  { name: "1 KiB blocks counted from block 0", firstDataBlock: 0 },
];

it.each(layouts)("lists and reads files stored with $name", async (options) => {
  const { bytes, inodes } = buildExt4Image(tree, options);
  const image = await listing(bytes);
  expect(image.coverage).toEqual({ status: "complete", limitations: [] });
  expect([...image.entries.keys()]).toEqual([
    "build.prop",
    "bin",
    "empty",
    "bin/tool",
    "bin/copy",
    "bin/short",
    "bin/long",
  ]);
  expect([...image.contents.keys()]).toEqual([
    "build.prop",
    "empty",
    "bin/tool",
    "bin/copy",
  ]);
  expectImageContent(image.contents.get("build.prop"), text);
  expectImageContent(image.contents.get("empty"), Buffer.alloc(0));
  expect(image.entries.get("empty")).toMatchObject({
    byteOffset: null,
    formatMetadata: { layout: "empty" },
  });
  expectImageContent(image.contents.get("bin/tool"), large);
  expectImageContent(image.contents.get("bin/copy"), large);
  expect(image.entries.get("bin/tool")).toMatchObject({
    executable: true,
    declaredSize: large.length,
    formatMetadata: {
      inode: inodes.get("bin/tool"),
      mode: 0o4755,
      uid: 1000,
      gid: 2000,
      mtime: 1_230_768_000,
      layout: "contiguous",
    },
  });
  expect(image.entries.get("bin/short")?.linkTarget?.text).toBe("tool");
  expect(image.entries.get("bin/long")?.linkTarget?.text).toBe("d/".repeat(40));
  expect(image.omissions).toEqual([{ path: "bin/queue", kind: "fifo" }]);
  expect(image.metadata).toMatchObject({
    uuid: "00112233-4455-6677-8899-aabbccddeeff",
    volume_name: "vendor",
    last_mounted: "/vendor",
    block_size: options.blockSize ?? 1024,
    directory_count: 1,
    file_count: 4,
    symlink_count: 2,
    special_node_count: 1,
  });
});

it.each([
  { size: 24, expected: [] },
  { size: 35, expected: [] },
  { size: 36, expected: ["bin/tool"] },
])(
  "lists only complete records within a $size-byte directory",
  async ({ size, expected }) => {
    const { bytes, inodes, inodeOffset } = buildExt4Image(tree);
    bytes.writeUInt32LE(size, inodeOffset(inodes.get("bin")!) + 4);
    const image = await listing(bytes);
    expect([...image.entries.keys()]).toEqual([
      "build.prop",
      "bin",
      "empty",
      ...expected,
    ]);
    expect(image.omissions).toEqual([]);
    expect(image.coverage).toEqual({
      status: "unknown",
      limitations: [
        expect.stringMatching(
          /1 ext4 directory listing\(s\) are incomplete.*bin: /u,
        ),
      ],
    });
    expectImageContent(image.contents.get("build.prop"), text);
  },
);

it.each([
  [
    [0x177, 0x289, 0x3fb],
    "ext4 superblock reserved fields contain 3 nonzero byte(s), the first at offset 0x577. These bytes were not interpreted.",
  ],
  [
    [0x288],
    "ext4 superblock reserved fields contain 1 nonzero byte(s), the first at offset 0x688. These bytes were not interpreted.",
  ],
])(
  "reports nonzero ext4 superblock reserved bytes",
  async (offsets, limitation) => {
    const { bytes } = buildExt4Image(tree);
    for (const offset of offsets) bytes[1024 + offset] = 1;
    const image = await listing(bytes);
    expect(image.coverage).toEqual({
      status: "unknown",
      limitations: [limitation],
    });
    expectImageContent(image.contents.get("build.prop"), text);
  },
);

it("keeps neighboring ext4 superblock fields out of the reserved range", async () => {
  const { bytes } = buildExt4Image(tree);
  bytes[1024 + 0x175] = 1;
  bytes[1024 + 0x176] = 1;
  bytes.writeUInt32LE(0x11223344, 1024 + 0x270);
  bytes.writeUInt32LE(0x55667788, 1024 + 0x280);
  bytes.writeUInt16LE(1, 1024 + 0x284);
  bytes.writeUInt16LE(2, 1024 + 0x286);
  bytes.writeUInt32LE(0x99aabbcc, 1024 + 0x3fc);
  const image = await listing(bytes);
  expect(image.coverage).toEqual({ status: "complete", limitations: [] });
  expectImageContent(image.contents.get("build.prop"), text);
});

const block = (value: number) => Buffer.alloc(1024, value);

it.each([
  {
    name: "a hole before the data",
    data: { size: 3000, runs: [{ start: 2, data: block(1) }] },
    expected: Buffer.concat([Buffer.alloc(2048), block(1)]).subarray(0, 3000),
    firstStoredLength: 952,
  },
  {
    name: "blocks reserved but never written",
    data: {
      size: 3072,
      runs: [
        { start: 0, data: block(1) },
        { start: 1, unwritten: 2 },
      ],
    },
    expected: Buffer.concat([block(1), Buffer.alloc(2048)]),
    firstStoredLength: 1024,
  },
  {
    name: "only a hole",
    data: { size: 5000, runs: [] },
    expected: Buffer.alloc(5000),
    firstStoredLength: undefined,
  },
])("reads a file with $name", async ({ data, expected, firstStoredLength }) => {
  const { bytes } = buildExt4Image([{ path: "file", data }]);
  const image = await listing(bytes);
  expectImageContent(image.contents.get("file"), expected);
  const entry = image.entries.get("file");
  expect(entry?.byteOffset).toBe(
    firstStoredLength === undefined ? null : bytes.indexOf(block(1)),
  );
  expect(entry?.byteLength).toBe(firstStoredLength);
  expect(entry).toMatchObject({
    formatMetadata: { layout: "sparse" },
    limitations: [expect.stringContaining("separated extents or holes")],
  });
});

it("joins separated runs in file order", async () => {
  const data = {
    size: 14 * 1024,
    runs: [
      { start: 0, data: block(1) },
      { start: 13, data: block(2) },
    ],
  };
  const fragments = {
    size: 2048,
    runs: [
      { start: 0, data: block(3) },
      { start: 1, data: block(4) },
    ],
  };
  const { bytes, inodeOffset, inodes } = buildExt4Image(
    [
      { path: "indirect", data },
      { path: "pair", data: fragments },
    ],
    { mapping: "blocks" },
  );
  const map = inodeOffset(inodes.get("pair")!) + 0x28;
  const [first, second] = [
    bytes.readUInt32LE(map),
    bytes.readUInt32LE(map + 4),
  ];
  bytes.writeUInt32LE(second, map);
  bytes.writeUInt32LE(first, map + 4);
  const image = await listing(bytes);
  expectImageContent(
    image.contents.get("indirect"),
    Buffer.concat([block(1), Buffer.alloc(12 * 1024), block(2)]),
  );
  expectImageContent(
    image.contents.get("pair"),
    Buffer.concat([block(4), block(3)]),
  );
  expect(image.entries.get("pair")).toMatchObject({
    byteOffset: second * 1024,
    byteLength: 1024,
    formatMetadata: { layout: "fragmented" },
  });
});

it("keeps the stored bytes of a name that is not text", async () => {
  const { bytes } = buildExt4Image([
    { path: "bad", name: Buffer.from([0x61, 0xff]), data: text },
  ]);
  const { entries, contents } = await listing(bytes);
  const [path, entry] = [...entries][0]!;
  expect(path).toMatch(/^entry-\d+$/u);
  expect(entry.formatMetadata).toMatchObject({ name_hex: "61ff" });
  expectImageContent(contents.get(path), text);
});

it.each([
  { name: "one attribute block", options: {}, attributeSectors: 8 },
  {
    name: "a bigalloc cluster",
    options: { readOnlyCompatible: 0x200 },
    attributeSectors: 128,
  },
  {
    name: "attribute inodes",
    options: { incompatible: 0x400 },
    attributeSectors: 24,
  },
])(
  "reads link targets when the block count covers $name",
  async ({ options, attributeSectors }) => {
    const longTarget = "d/".repeat(40);
    const { bytes } = buildExt4Image(
      [
        { path: "plain", target: "tool" },
        { path: "tagged", target: "tool", attributeSectors },
        { path: "tagged-long", target: longTarget, attributeSectors },
      ],
      { blockSize: 4096, blocks: 64, ...options },
    );
    const image = await listing(bytes);
    expect(
      [...image.entries.values()].map(({ linkTarget }) => linkTarget?.text),
    ).toEqual(["tool", "tool", longTarget]);
    expect(image.coverage?.status).toBe("complete");
  },
);

it("reads a short link target that ext2 stored in a block", async () => {
  const { bytes, inodes, inodeOffset } = buildExt4Image(
    [{ path: "link", target: "d/".repeat(40) }],
    { mapping: "blocks" },
  );
  bytes.writeUInt32LE(6, inodeOffset(inodes.get("link")!) + 4);
  const image = await listing(bytes);
  expect(image.entries.get("link")?.linkTarget?.text).toBe("d/d/d/");
});

describe("damaged and incomplete images", () => {
  const damaged = async (
    damage: (image: Ext4Fixture) => Buffer | void,
    options: Ext4FixtureOptions = {},
  ) => {
    const image = buildExt4Image(tree, options);
    return listing(damage(image) ?? image.bytes);
  };

  it.each([
    {
      name: "an image cut inside a file",
      damage: ({ bytes, inodes, inodeOffset }: Ext4Fixture) => {
        const tool = inodeOffset(inodes.get("bin/tool")!) + 0x28;
        const moved = Buffer.concat([bytes, large.subarray(0, 1024)]);
        moved.writeUInt32LE(bytes.length / 1024, tool + 20);
        moved.writeUInt32LE(bytes.length / 1024 + 100, 1024 + 4);
        return moved;
      },
      limitations: [/only 525312 are present/u, /2 ext4 file\(s\) are listed/u],
      unreadable: ["bin/tool", "bin/copy"],
    },
    {
      name: "a file mapped outside the filesystem",
      damage: ({ bytes, inodes, inodeOffset }: Ext4Fixture) => {
        bytes.writeUInt32LE(
          9999,
          inodeOffset(inodes.get("build.prop")!) + 0x28 + 20,
        );
      },
      limitations: [/build\.prop: .*blocks 9999 to 9999, outside/u],
      unreadable: ["build.prop"],
    },
    {
      name: "content kept inside the inode",
      damage: ({ bytes, inodes, inodeOffset }: Ext4Fixture) => {
        bytes.writeUInt32LE(
          0x10000000,
          inodeOffset(inodes.get("build.prop")!) + 0x20,
        );
      },
      limitations: [/build\.prop: .*inline_data/u],
      unreadable: ["build.prop"],
    },
    {
      name: "a directory record that runs past its block",
      damage: ({ bytes, directoryOffset }: Ext4Fixture) => {
        bytes.writeUInt16LE(2048, directoryOffset.get("bin")! + 24 + 4);
      },
      limitations: [/1 ext4 directory listing\(s\) are incomplete.*bin: /u],
      unreadable: [],
    },
    {
      name: "a directory without the blocks its size declares",
      damage: ({ bytes, inodes, inodeOffset }: Ext4Fixture) => {
        bytes.writeUInt16LE(0, inodeOffset(inodes.get("bin")!) + 0x28 + 2);
      },
      limitations: [
        /1 ext4 directory listing\(s\) are incomplete.*bin: .*no blocks for 1024 of its 1024 bytes/u,
      ],
      unreadable: [],
    },
    {
      name: "a record that names no inode",
      damage: ({ bytes, directoryOffset }: Ext4Fixture) => {
        bytes.writeUInt32LE(9999, directoryOffset.get("")! + 24);
      },
      limitations: [/1 ext4 directory record\(s\) could not be followed/u],
      unreadable: [],
    },
    {
      name: "a directory linked into itself",
      damage: ({ bytes, directoryOffset }: Ext4Fixture) => {
        bytes.writeUInt32LE(2, directoryOffset.get("bin")! + 24);
      },
      limitations: [/directory inode 2 is already listed/u],
      unreadable: [],
    },
    {
      name: "an unapplied journal",
      options: { incompatible: 0x04 },
      damage: () => undefined,
      limitations: [/journal holds changes that were not applied/u],
      unreadable: [],
    },
    {
      name: "recorded filesystem errors",
      options: { state: 2 },
      damage: () => undefined,
      limitations: [/records that the filesystem had errors/u],
      unreadable: [],
    },
    {
      name: "bytes after the filesystem",
      damage: ({ bytes }: Ext4Fixture) =>
        Buffer.concat([bytes, Buffer.alloc(4096)]),
      limitations: [/4096 byte\(s\) after the ext4 filesystem/u],
      unreadable: [],
    },
  ])("reports $name and keeps the rest", async (scenario) => {
    const image = await damaged(scenario.damage, scenario.options);
    expect(image.coverage).toEqual({
      status: "unknown",
      limitations: scenario.limitations.map((pattern) =>
        expect.stringMatching(pattern),
      ),
    });
    const refused = [...image.contents].filter(
      ([, content]) => typeof content === "string",
    );
    expect(refused.map(([path]) => path)).toEqual(scenario.unreadable);
    expectImageContent(image.contents.get("empty"), Buffer.alloc(0));
  });

  it("lists encrypted files without reading them", async () => {
    const { bytes } = buildExt4Image([
      { path: "secret", data: text, flags: 0x800 },
      { path: "link", target: "secret", flags: 0x800 },
      { path: "private", directory: true, flags: 0x800 },
    ]);
    const image = await listing(bytes);
    expect(image.entries.get("secret")?.encrypted).toBe(true);
    expect(image.contents.get("secret")).toMatch(
      /Encrypted ext4 image member/u,
    );
    expect(image.entries.get("link")?.encrypted).toBe(true);
    expect(image.entries.get("link")?.linkTarget).toBeUndefined();
    expect(image.entries.get("private")?.encrypted).toBe(true);
    expect(image.coverage?.status).toBe("unknown");
  });

  it.each([
    { name: "compression", bit: 0x01, reason: "compression" },
    { name: "a journal device", bit: 0x08, reason: "journal_dev" },
    { name: "an unknown feature", bit: 0x40000000, reason: "bit-30" },
  ])("refuses $name", async ({ bit, reason }) => {
    const { bytes } = buildExt4Image(tree, { incompatible: bit });
    await expect(listing(bytes)).rejects.toMatchObject({
      reason: "unsupported",
      message: expect.stringContaining(reason),
    });
  });

  it("reports a file that ends inside the superblock", async () => {
    const { bytes } = buildExt4Image(tree);
    await expect(listing(bytes.subarray(0, 1500))).rejects.toMatchObject({
      reason: "truncated",
    });
  });
});

it.each([
  { limits: { entry_count: 3 }, parameter: "artifact_limits.ext4.entry_count" },
  {
    limits: { directory_bytes: 1024 },
    parameter: "artifact_limits.ext4.directory_bytes",
  },
  { limits: { path_bytes: 20 }, parameter: "artifact_limits.ext4.path_bytes" },
  {
    limits: { mapping_bytes: 1024 },
    parameter: "artifact_limits.ext4.mapping_bytes",
  },
  { limits: {}, expanded: 1000, parameter: "artifact_limits.expanded_bytes" },
])("stops at $parameter", async ({ limits, expanded, parameter }) => {
  const { bytes } = buildExt4Image(tree, { mapping: "nested-extents" });
  await expect(listing(bytes, limits, expanded)).rejects.toMatchObject({
    reason: "limit",
    message: expect.stringContaining(parameter),
  });
});

it("recognizes the superblock and not its two magic bytes alone", () => {
  const { bytes } = buildExt4Image(tree);
  const recognized = (prefix: Buffer) =>
    recognizeArtifactFormat({
      prefix,
      fileSize: prefix.length,
      espFlashLayout: false,
      kubernetesAuditEvent: false,
    })?.format;
  expect(recognized(bytes.subarray(0, 32 * 1024))).toBe("ext4");
  const magic = Buffer.alloc(32 * 1024);
  bytes.copy(magic, 1024 + 0x38, 1024 + 0x38, 1024 + 0x3a);
  expect(recognized(magic)).toBeUndefined();
});

it.each([32, 64] as const)(
  "distinguishes a %i-byte group descriptor outside the filesystem from a short image",
  async (descriptorBytes) => {
    const blocks = 14;
    const blockSize = 1024;
    const { bytes, directoryOffset, inodes } = buildExt4Image(
      [{ path: "x", data: text }],
      { blocks, blockSize, descriptorBytes },
    );
    const firstDescriptor = 2 * blockSize;
    const lastDescriptor = bytes.length - descriptorBytes;
    const group = (lastDescriptor - firstDescriptor) / descriptorBytes;
    const inodesPerGroup = bytes.readUInt32LE(1024 + 0x28);
    const inode = group * inodesPerGroup + inodes.get("x")!;
    bytes.writeUInt32LE(inode, 1024);
    bytes.writeUInt32LE(inode, directoryOffset.get("")! + 24);
    bytes.copy(
      bytes,
      lastDescriptor,
      firstDescriptor,
      firstDescriptor + descriptorBytes,
    );

    const exact = await listing(bytes);
    expectImageContent(exact.contents.get("x"), text);
    expect(exact.coverage?.status).toBe("complete");

    const short = await listing(bytes.subarray(0, -1));
    expect(short.entries.has("x")).toBe(false);
    expect(short.coverage?.limitations).toContainEqual(
      expect.stringMatching(
        /group descriptor .*past the .* available image bytes/u,
      ),
    );

    bytes.writeUInt32LE(blocks - 1, 1024 + 4);
    const outside = await listing(bytes);
    expect(outside.entries.has("x")).toBe(false);
    expect(outside.coverage?.limitations).toContainEqual(
      expect.stringMatching(/group descriptor .*outside the .*filesystem/u),
    );
  },
);
