import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import {
  parseSquashfsImage,
  recognizeSquashfsImage,
  squashfsCompressorLimitation,
  squashfsDataBlocks,
  squashfsFileChunks,
  SQUASHFS_DATA_BLOCK_COUNT_LIMIT,
  SQUASHFS_INODE_COUNT_LIMIT,
  SQUASHFS_MAX_INODES,
  SQUASHFS_METADATA_BYTES_LIMIT,
  SQUASHFS_PATH_BYTES_LIMIT,
  SQUASHFS_SYMLINK_TARGET_BYTES_LIMIT,
  type SquashfsImage,
  type SquashfsParseError,
  type SquashfsParseOptions,
} from "./squashfsImage.js";
import {
  buildSquashfsImage,
  encodeLz4Block,
  sampleSquashfsTree,
  SQUASHFS_ENTRY_FIELDS,
  squashfsPlainLayout,
  squashfsSampleBinary,
  withSquashfsCompressorId,
  type SquashfsFixtureNode,
} from "./squashfsImage.fixture.js";
import type { Result } from "../result.js";

const parse = (
  bytes: Buffer,
  options?: SquashfsParseOptions,
): Promise<Result<SquashfsImage, SquashfsParseError>> =>
  parseSquashfsImage(
    bytes.length,
    (offset, length) =>
      Promise.resolve(bytes.subarray(offset, offset + length)),
    options,
  );

const image = async (bytes: Buffer): Promise<SquashfsImage> => {
  const parsed = await parse(bytes);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};

const failure = async (
  bytes: Buffer,
  options?: SquashfsParseOptions,
): Promise<SquashfsParseError> => {
  const parsed = await parse(bytes, options);
  if (parsed.ok) throw new Error("expected a parse failure");
  return parsed.error;
};

const contents = async (
  bytes: Buffer,
  parsed: SquashfsImage,
  path: string,
): Promise<Buffer> => {
  const entry = parsed.entries.find((row) => row.path === path)!;
  const chunks: Buffer[] = [];
  for await (const chunk of squashfsFileChunks(
    parsed.superblock,
    entry.content!,
    (offset, length) =>
      Promise.resolve(bytes.subarray(offset, offset + length)),
  ))
    chunks.push(chunk);
  return Buffer.concat(chunks);
};

const sha256 = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

describe.each(["gzip", "zstd", "lz4"] as const)("a %s image", (compressor) => {
  it("inventories every path, mode, link and size", async () => {
    const bytes = buildSquashfsImage(sampleSquashfsTree(), { compressor });
    const parsed = await image(bytes);
    expect(parsed.inventory).toBe("available");
    expect(parsed.superblock).toMatchObject({
      compressor,
      blockSize: 4096,
      blockLog: 12,
      major: 4,
      minor: 0,
      inodeCount: 13,
      flagNames: ["no-xattrs"],
    });
    expect(
      parsed.entries.map(({ path, kind, mode, size, linkCount }) => ({
        path,
        kind,
        mode,
        size,
        linkCount,
      })),
    ).toEqual([
      { path: "bin", kind: "directory", mode: 0o755, size: 37, linkCount: 2 },
      {
        path: "bin/busybox",
        kind: "file",
        mode: 0o755,
        size: 12312,
        linkCount: 2,
      },
      { path: "bin/sh", kind: "symlink", mode: 0o777, size: 7, linkCount: 1 },
      { path: "dev", kind: "directory", mode: 0o755, size: 42, linkCount: 2 },
      {
        path: "dev/console",
        kind: "char-device",
        mode: 0o600,
        size: null,
        linkCount: 1,
      },
      {
        path: "dev/initctl",
        kind: "fifo",
        mode: 0o644,
        size: null,
        linkCount: 1,
      },
      {
        path: "etc",
        kind: "directory",
        mode: 0o755,
        size: expect.any(Number),
        linkCount: 3,
      },
      { path: "etc/banner", kind: "file", mode: 0o644, size: 20, linkCount: 1 },
      {
        path: "etc/config",
        kind: "directory",
        mode: 0o755,
        size: expect.any(Number),
        linkCount: 2,
      },
      {
        path: "etc/config/empty",
        kind: "file",
        mode: 0o644,
        size: 0,
        linkCount: 1,
      },
      {
        path: "etc/config/network",
        kind: "file",
        mode: 0o644,
        size: 23,
        linkCount: 1,
      },
      {
        path: "sbin",
        kind: "directory",
        mode: 0o755,
        size: expect.any(Number),
        linkCount: 2,
      },
      {
        path: "sbin/init",
        kind: "file",
        mode: 0o755,
        size: 12312,
        linkCount: 2,
      },
    ]);
    const symlink = parsed.entries.find((row) => row.path === "bin/sh")!;
    expect(symlink.symlink?.toString()).toBe("busybox");
    const console = parsed.entries.find((row) => row.path === "dev/console")!;
    expect([console.major, console.minor]).toEqual([5, 1]);
    const busybox = parsed.entries.find((row) => row.path === "bin/busybox")!;
    expect(parsed.entries.find((row) => row.path === "sbin/init")!.inode).toBe(
      busybox.inode,
    );
    expect(
      [...squashfsDataBlocks(busybox.content!, 4096)].map(
        (block) => block.sparse,
      ),
    ).toEqual([false, true, false]);
    expect(busybox.content!.sparseBlockCount).toBe(1);
    expect(busybox.content!.fragment).toMatchObject({ size: 24 });
    expect(parsed).toMatchObject({
      fileCount: 5,
      directoryCount: 5,
      symlinkCount: 1,
      specialCount: 2,
    });
  });

  it("streams file bytes from data blocks, sparse holes and fragment tails", async () => {
    const bytes = buildSquashfsImage(sampleSquashfsTree(), { compressor });
    const parsed = await image(bytes);
    expect(sha256(await contents(bytes, parsed, "bin/busybox"))).toBe(
      sha256(squashfsSampleBinary()),
    );
    expect(
      (await contents(bytes, parsed, "etc/config/network")).toString(),
    ).toBe("config interface 'lan'\n");
    expect(await contents(bytes, parsed, "etc/config/empty")).toHaveLength(0);
  });
});

it("lets timers and cancellation run while it streams a long sparse run", async () => {
  const parsed = await image(buildSquashfsImage(sampleSquashfsTree()));
  const blockSize = parsed.superblock.blockSize;
  const blocks = Math.ceil((4 * 1024 * 1024) / blockSize);
  let cancelled = false;
  const timer = setImmediate(() => {
    cancelled = true;
  });
  const cancellation = new Error("cancelled");
  let streamed = 0;
  try {
    await expect(
      (async () => {
        for await (const chunk of squashfsFileChunks(
          parsed.superblock,
          {
            start: 0,
            blockWords: new Uint32Array(blocks),
            sparseBlockCount: blocks,
            lastBlockSize: blockSize,
            fragment: null,
          },
          () => Promise.reject(new Error("a sparse block reads nothing")),
          () => {
            if (cancelled) throw cancellation;
          },
        ))
          streamed += chunk.length;
      })(),
    ).rejects.toBe(cancellation);
  } finally {
    clearImmediate(timer);
  }
  expect(streamed).toBeLessThan(blocks * blockSize);
});

it("reads files stored without fragments and in the extended inode layout", async () => {
  const data = squashfsSampleBinary();
  const bytes = buildSquashfsImage(
    [
      { kind: "file", name: "whole", data, fragment: false },
      { kind: "file", name: "extended", data, extended: true },
    ],
    { sparse: false },
  );
  const parsed = await image(bytes);
  const whole = parsed.entries.find((row) => row.path === "whole")!;
  expect(whole.content!.fragment).toBeNull();
  expect(
    [...squashfsDataBlocks(whole.content!, 4096)].map(
      (block) => block.expectedSize,
    ),
  ).toEqual([4096, 4096, 4096, 24]);
  expect((await contents(bytes, parsed, "whole")).equals(data)).toBe(true);
  const extended = parsed.entries.find((row) => row.path === "extended")!;
  expect(extended.typeCode).toBe(9);
  expect(extended.nlink).toBe(1);
  expect((await contents(bytes, parsed, "extended")).equals(data)).toBe(true);
});

it("keeps symlink targets that are not UTF-8 as bytes", async () => {
  const parsed = await image(
    buildSquashfsImage([
      { kind: "symlink", name: "raw", target: Buffer.from([0xff, 0x2f, 0x61]) },
    ]),
  );
  expect(parsed.entries[0]!.symlink?.toString("hex")).toBe("ff2f61");
});

it("maps a Windows-absolute root directory name to a safe logical segment", async () => {
  const parsed = await image(
    buildSquashfsImage([
      {
        kind: "directory",
        name: "C:",
        children: [{ kind: "file", name: "a", data: Buffer.from("payload") }],
      },
    ]),
  );
  expect(
    parsed.entries.map(({ path, storedPathHex }) => [path, storedPathHex]),
  ).toEqual([
    ["entry-0", "433a"],
    ["entry-0/a", "433a2f61"],
  ]);
});

it("keeps names that are not UTF-8 distinct by their stored bytes", async () => {
  const parsed = await image(
    buildSquashfsImage([
      { kind: "file", name: Buffer.from([0xff]), data: Buffer.from("latin") },
      {
        kind: "file",
        name: Buffer.from([0xc3, 0xbf]),
        data: Buffer.from("utf"),
      },
      {
        kind: "directory",
        name: "d",
        children: [
          { kind: "file", name: Buffer.from([0xff]), data: Buffer.from("x") },
        ],
      },
    ]),
  );
  expect(
    parsed.entries.map(({ path, storedPathHex }) => [path, storedPathHex]),
  ).toEqual(
    expect.arrayContaining([
      ["\u00ff", "ff"],
      ["\u00ff", null],
      ["d/\u00ff", "642fff"],
    ]),
  );
  expect(parsed.entries).toHaveLength(4);
});

it("gives names that normalize to one path distinct logical segments", async () => {
  const parsed = await image(
    buildSquashfsImage([
      {
        kind: "directory",
        name: "e\u0301",
        children: [{ kind: "file", name: "a", data: Buffer.from("inner") }],
      },
      { kind: "file", name: "\u00e9", data: Buffer.from("outer") },
    ]),
  );
  expect(
    parsed.entries.map(({ kind, path, storedPathHex }) => [
      kind,
      path,
      storedPathHex,
    ]),
  ).toEqual([
    ["directory", "e\u0301", null],
    ["file", "e\u0301/a", null],
    ["file", "\u00e9-1", "c3a9"],
  ]);
});

it("separates a directory from a file that shares its Latin-1 spelling", async () => {
  const parsed = await image(
    buildSquashfsImage([
      {
        kind: "directory",
        name: "\u00ff",
        children: [{ kind: "file", name: "a", data: Buffer.from("utf") }],
      },
      { kind: "file", name: Buffer.from([0xff]), data: Buffer.from("latin") },
    ]),
  );
  expect(
    parsed.entries.map(({ path, storedPathHex }) => [path, storedPathHex]),
  ).toEqual([
    ["\u00ff", null],
    ["\u00ff/a", null],
    ["\u00ff-1", "ff"],
  ]);
});

it("refuses a repeated stored name that is not UTF-8", async () => {
  const name = Buffer.from([0xfe]);
  expect(
    await failure(
      buildSquashfsImage([
        { kind: "file", name, data: Buffer.from("a") },
        { kind: "file", name, data: Buffer.from("b") },
      ]),
    ),
  ).toMatchObject({
    kind: "malformed",
    message: expect.stringContaining("duplicate directory entry"),
  });
});

it("reads a fragment table that spans two metadata blocks", async () => {
  const files = Array.from({ length: 513 }, (_, index) => ({
    kind: "file" as const,
    name: `f${String(index).padStart(3, "0")}`,
    data: Buffer.alloc(3000, index % 251),
  }));
  const bytes = buildSquashfsImage(files);
  const parsed = await image(bytes);
  expect(parsed.superblock.fragmentCount).toBe(513);
  expect(
    (await contents(bytes, parsed, "f512")).equals(
      Buffer.alloc(3000, 512 % 251),
    ),
  ).toBe(true);
});

it.each([
  ["xz", 4],
  ["lzma", 2],
  ["lzo", 3],
  ["unknown (9)", 9],
])(
  "reports superblock facts and a named limitation for a %s image",
  async (name, id) => {
    const parsed = await image(
      withSquashfsCompressorId(buildSquashfsImage(sampleSquashfsTree()), id),
    );
    expect(parsed).toMatchObject({
      inventory: "unavailable",
      entries: [],
      limitations: [squashfsCompressorLimitation(name)],
      superblock: { compressorId: id, inodeCount: 13 },
    });
  },
);

describe("recognition", () => {
  const sample = buildSquashfsImage(sampleSquashfsTree());

  it("recognizes a 4.0 little-endian superblock", () => {
    expect(recognizeSquashfsImage(sample, sample.length)).toEqual({
      state: "recognized",
    });
  });

  it("refuses big-endian, older and vendor variants by name", () => {
    const bigEndian = Buffer.from(sample);
    bigEndian.write("sqsh", 0, "latin1");
    bigEndian.writeUInt16BE(4, 28);
    bigEndian.writeUInt16BE(0, 30);
    expect(recognizeSquashfsImage(bigEndian, bigEndian.length)).toEqual({
      state: "refused",
      reason:
        "SquashFS 4.0 big-endian is not supported; this reader supports SquashFS 4.0 little-endian only",
    });
    const older = Buffer.from(sample);
    older.writeUInt16LE(3, 28);
    older.writeUInt16LE(1, 30);
    expect(recognizeSquashfsImage(older, older.length)).toMatchObject({
      state: "refused",
      reason: expect.stringContaining("SquashFS 3.1 little-endian"),
    });
    const vendor = Buffer.from(sample);
    vendor.write("shsq", 0, "latin1");
    expect(recognizeSquashfsImage(vendor, vendor.length)).toMatchObject({
      state: "refused",
      reason: expect.stringContaining("Broadcom"),
    });
  });

  it("refuses a superblock the file cannot hold", () => {
    expect(recognizeSquashfsImage(sample.subarray(0, 64), 64)).toMatchObject({
      state: "refused",
      reason: expect.stringContaining("superblock is truncated"),
    });
  });

  it("leaves unrelated bytes unrecognized", () => {
    const other = Buffer.from(sample);
    other.write("hsqs", 0, "latin1");
    other.writeUInt16LE(9, 28);
    expect(recognizeSquashfsImage(other, other.length)).toBeUndefined();
    expect(
      recognizeSquashfsImage(Buffer.from("PK\x03\x04"), 4),
    ).toBeUndefined();
  });
});

describe("refusals", () => {
  const sample = (): Buffer => buildSquashfsImage(sampleSquashfsTree());
  const tree = (...children: SquashfsFixtureNode[]) =>
    buildSquashfsImage(children);
  const file = (name: string): SquashfsFixtureNode => ({
    kind: "file",
    name,
    data: Buffer.from(name),
  });

  it.each([
    ["a parent reference", ".."],
    ["a current-directory reference", "."],
    ["a separator", "etc/passwd"],
  ])("refuses a name with %s", async (_label, name) => {
    expect(await failure(tree(file(name)))).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("SquashFS directory entry name"),
    });
  });

  it("refuses duplicate names in one directory", async () => {
    expect(await failure(tree(file("same"), file("same")))).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("duplicate directory entry same"),
    });
  });

  it("refuses an inode count above the allowance", async () => {
    const bytes = sample();
    bytes.writeUInt32LE(SQUASHFS_MAX_INODES + 1, 4);
    expect(await failure(bytes)).toMatchObject({
      kind: "limit",
      failure: {
        limit: {
          name: SQUASHFS_INODE_COUNT_LIMIT,
          maximum: SQUASHFS_MAX_INODES,
        },
      },
    });
  });

  it.each(["sqsh", "tqsh", "qshs", "zlqs"])(
    "names the big-endian version of a %s image read directly",
    async (magic) => {
      const bytes = sample();
      bytes.write(magic, 0, "latin1");
      bytes.writeUInt16BE(4, 28);
      bytes.writeUInt16BE(0, 30);
      const refused = await failure(bytes);
      expect(refused.message).toContain("SquashFS 4.0");
      expect(refused.message).toContain("big-endian is not supported");
      expect(refused.message).not.toContain("1024");
    },
  );

  it("refuses a block size that is not a supported power of two", async () => {
    const bytes = sample();
    bytes.writeUInt32LE(3000, 12);
    expect(await failure(bytes)).toMatchObject({ kind: "malformed" });
  });

  it("refuses bytes_used past the end of the file", async () => {
    const bytes = sample();
    bytes.writeBigUInt64LE(BigInt(bytes.length + 1), 40);
    expect(await failure(bytes)).toMatchObject({ kind: "truncated" });
  });

  it("refuses a metadata block header that declares no bytes", async () => {
    const bytes = sample();
    bytes.writeUInt16LE(0, Number(bytes.readBigUInt64LE(64)));
    expect(await failure(bytes)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("declares 0 stored bytes"),
    });
  });

  it("refuses a metadata block that decompresses to no bytes", async () => {
    const bytes = buildSquashfsImage(sampleSquashfsTree(), {
      compressor: "lz4",
    });
    const inodeStart = Number(bytes.readBigUInt64LE(64));
    bytes.writeUInt16LE(1, inodeStart);
    bytes[inodeStart + 2] = 0;
    expect(await failure(bytes)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("decompresses to no bytes"),
    });
  });

  it("refuses more fragments than inodes", async () => {
    const bytes = sample();
    bytes.writeUInt32LE(1000, 16);
    expect(await failure(bytes)).toMatchObject({ kind: "malformed" });
  });

  it("refuses a corrupt data block while streaming", async () => {
    const bytes = sample();
    const parsed = await image(bytes);
    const [first] = squashfsDataBlocks(
      parsed.entries.find((row) => row.path === "bin/busybox")!.content!,
      parsed.superblock.blockSize,
    );
    bytes.fill(0xee, first!.offset, first!.offset + first!.storedSize);
    await expect(contents(bytes, parsed, "bin/busybox")).rejects.toMatchObject({
      kind: "malformed",
    });
  });

  it("bounds data-block entries summed across inodes", async () => {
    const holes = (name: string): SquashfsFixtureNode => ({
      kind: "file",
      name,
      data: Buffer.alloc(3 * 4096),
      fragment: false,
    });
    const bytes = tree(holes("a"), holes("b"));
    expect((await parse(bytes, { limits: { maxDataBlocks: 6 } })).ok).toBe(
      true,
    );
    expect(
      await failure(bytes, { limits: { maxDataBlocks: 5 } }),
    ).toMatchObject({
      kind: "limit",
      failure: {
        limit: {
          name: SQUASHFS_DATA_BLOCK_COUNT_LIMIT,
          maximum: 5,
          required: 6,
        },
      },
    });
  });

  it("bounds retained symlink targets and their spellings", async () => {
    const bytes = tree(
      { kind: "symlink", name: "a", target: "x".repeat(100) },
      { kind: "symlink", name: "b", target: "y".repeat(100) },
    );
    expect(
      (await parse(bytes, { limits: { maxSymlinkTargetBytes: 1000 } })).ok,
    ).toBe(true);
    expect(
      await failure(bytes, { limits: { maxSymlinkTargetBytes: 999 } }),
    ).toMatchObject({
      kind: "limit",
      failure: {
        limit: {
          name: SQUASHFS_SYMLINK_TARGET_BYTES_LIMIT,
          maximum: 999,
          required: 1000,
        },
      },
    });
  });

  it("bounds the bytes of every retained entry path", async () => {
    const name = "d".repeat(200);
    let nested: SquashfsFixtureNode = file("leaf");
    for (let depth = 0; depth < 8; depth += 1)
      nested = { kind: "directory", name, children: [nested] };
    const bytes = tree(nested);
    const total =
      Array.from({ length: 8 }, (_, level) => 201 * (level + 1) - 1).reduce(
        (sum, length) => sum + length,
      ) +
      201 * 8 +
      4;
    expect((await parse(bytes, { limits: { maxPathBytes: total } })).ok).toBe(
      true,
    );
    expect(
      await failure(bytes, { limits: { maxPathBytes: total - 1 } }),
    ).toMatchObject({
      kind: "limit",
      failure: {
        limit: {
          name: SQUASHFS_PATH_BYTES_LIMIT,
          maximum: total - 1,
          required: total,
        },
      },
    });
  });
});

describe("table and listing refusals", () => {
  const plain = (...children: SquashfsFixtureNode[]): Buffer =>
    buildSquashfsImage(children, { uncompressedMetadata: true });
  const inodeData = (bytes: Buffer): number =>
    squashfsPlainLayout(bytes).inodeData;
  const directoryData = (bytes: Buffer): number =>
    squashfsPlainLayout(bytes).directoryData;
  const rootOffset = (bytes: Buffer): number =>
    squashfsPlainLayout(bytes).rootOffset;
  const small = (name: string): SquashfsFixtureNode => ({
    kind: "file",
    name,
    data: Buffer.from(name),
  });
  const emptyDirectory = (name: string): SquashfsFixtureNode => ({
    kind: "directory",
    name,
    children: [],
  });
  const {
    offset: ENTRY_OFFSET,
    inodeDelta: ENTRY_DELTA,
    type: ENTRY_TYPE,
  } = SQUASHFS_ENTRY_FIELDS;
  const second = (bytes: Buffer): number => directoryData(bytes) + 12 + 9;
  const malformed = async (bytes: Buffer, detail: string): Promise<void> => {
    expect(await failure(bytes)).toMatchObject({
      kind: "malformed",
      failure: { format: "squashfs" },
      message: expect.stringContaining(detail),
    });
  };

  it("refuses a directory cycle", async () => {
    const bytes = plain({
      kind: "directory",
      name: "d",
      children: [small("x")],
    });
    const listing = directoryData(bytes);
    bytes.writeUInt32LE(1, listing + 8);
    bytes.writeUInt16LE(rootOffset(bytes), listing + 12 + ENTRY_OFFSET);
    bytes.writeUInt16LE(1, listing + 12 + ENTRY_TYPE);
    await malformed(bytes, "SquashFS directory cycle at d/x");
  });

  it("refuses a directory reached by two names", async () => {
    const bytes = plain(emptyDirectory("a"), emptyDirectory("b"));
    bytes.writeUInt16LE(0, second(bytes) + ENTRY_OFFSET);
    bytes.writeInt16LE(0, second(bytes) + ENTRY_DELTA);
    await malformed(bytes, "SquashFS hard-linked directory at b");
  });

  it("refuses an entry whose inode number disagrees with its record", async () => {
    const bytes = plain(small("a"));
    bytes.writeInt16LE(5, directoryData(bytes) + 12 + ENTRY_DELTA);
    await malformed(
      bytes,
      "directory entry a points at inode 7 but the inode number is 2",
    );
  });

  it("refuses an entry whose type disagrees with its record", async () => {
    const bytes = plain(small("a"));
    bytes.writeUInt16LE(3, directoryData(bytes) + 12 + ENTRY_TYPE);
    await malformed(
      bytes,
      "directory entry a type 3 does not match inode type 2",
    );
  });

  describe("a second name for an inode already read", () => {
    const renamed = (offset: number, type: number): Buffer => {
      const bytes = plain(small("a"), small("b"));
      bytes.writeUInt16LE(offset, second(bytes) + ENTRY_OFFSET);
      bytes.writeInt16LE(0, second(bytes) + ENTRY_DELTA);
      bytes.writeUInt16LE(type, second(bytes) + ENTRY_TYPE);
      return bytes;
    };

    it("is a hard link when it names the same record and type", async () => {
      const parsed = await image(renamed(0, 2));
      expect(
        parsed.entries.map(({ path, inode, linkCount }) => ({
          path,
          inode,
          linkCount,
        })),
      ).toEqual([
        { path: "a", inode: 2, linkCount: 2 },
        { path: "b", inode: 2, linkCount: 2 },
      ]);
    });

    it("is refused when it points at another record", async () => {
      await malformed(
        renamed(32, 2),
        "directory entry b points at inode 2 in a different inode record",
      );
    });

    it("is refused when its type differs", async () => {
      await malformed(
        renamed(0, 3),
        "directory entry b type 3 does not match inode type 2",
      );
    });
  });

  it("refuses an id index outside the id table", async () => {
    const bytes = plain(small("a"));
    bytes.writeUInt16LE(9, inodeData(bytes) + rootOffset(bytes) + 4);
    await malformed(bytes, "SquashFS id index 9 is outside the id table");
  });

  it("refuses a fragment index outside the fragment table", async () => {
    const bytes = plain(small("a"));
    bytes.writeUInt32LE(7, inodeData(bytes) + 16 + 4);
    await malformed(
      bytes,
      "SquashFS fragment index 7 is outside the fragment table",
    );
  });

  it("refuses a data block whose stored size exceeds the block size", async () => {
    const bytes = plain({
      kind: "file",
      name: "a",
      data: Buffer.alloc(4096, 1),
      fragment: false,
    });
    bytes.writeUInt32LE(4097, inodeData(bytes) + 16 + 16);
    await malformed(
      bytes,
      "SquashFS data block stored size 4097 exceeds the 4096-byte block size",
    );
  });

  describe("the metadata allowance", () => {
    const link = (name: string): SquashfsFixtureNode => ({
      kind: "symlink",
      name,
      target: name,
    });
    const bytes = plain(
      { kind: "directory", name: "a", children: [link("x")] },
      { kind: "directory", name: "b", children: [link("y")] },
    );
    const inodeStart = Number(bytes.readBigUInt64LE(64));
    const directoryStart = Number(bytes.readBigUInt64LE(72));
    const idIndex = Number(bytes.readBigUInt64LE(48));
    const total =
      directoryStart -
      inodeStart -
      2 +
      (idIndex - (2 + 4) - directoryStart - 2) +
      4 +
      3 * 64;

    it("does not charge a listing again for blocks already loaded", async () => {
      expect(
        (await parse(bytes, { limits: { maxMetadataBytes: total } })).ok,
      ).toBe(true);
      expect(
        await failure(bytes, { limits: { maxMetadataBytes: total - 1 } }),
      ).toMatchObject({
        kind: "limit",
        failure: {
          limit: { name: SQUASHFS_METADATA_BYTES_LIMIT, maximum: total - 1 },
        },
      });
    });

    it("refuses a listing that cannot fit before reading it", async () => {
      const oversized = Buffer.from(bytes);
      oversized.writeUInt16LE(
        0xffff,
        inodeData(oversized) + rootOffset(oversized) + 16 + 8,
      );
      expect(
        await failure(oversized, { limits: { maxMetadataBytes: total } }),
      ).toMatchObject({
        kind: "limit",
        message: expect.stringContaining(
          "SquashFS directory listing of 65532 bytes",
        ),
        failure: { limit: { name: SQUASHFS_METADATA_BYTES_LIMIT } },
      });
    });
  });
});

describe("LZ4 blocks", () => {
  it("decode through the shared decoder, including overlapping matches", async () => {
    const data = Buffer.from("ab".repeat(4096));
    const encoded = encodeLz4Block(data);
    expect(encoded.length).toBeLessThan(64);
    const bytes = buildSquashfsImage(
      [{ kind: "file", name: "runs", data, fragment: false }],
      { compressor: "lz4" },
    );
    const parsed = await image(bytes);
    expect((await contents(bytes, parsed, "runs")).equals(data)).toBe(true);
  });

  it("let a cancelled reader stop decoding instead of reporting malformed data", async () => {
    const bytes = buildSquashfsImage(sampleSquashfsTree(), {
      compressor: "lz4",
    });
    const parsed = await image(bytes);
    const entry = parsed.entries.find((row) => row.path === "bin/busybox")!;
    const cancelled = new Error("reader closed");
    const chunks = squashfsFileChunks(
      parsed.superblock,
      entry.content!,
      (offset, length) =>
        Promise.resolve(bytes.subarray(offset, offset + length)),
      () => {
        throw cancelled;
      },
    );
    await expect(chunks.next()).rejects.toBe(cancelled);
  });
});

it("bounds a short regular LZ4 block before allocating its output", async () => {
  const parsed = await image(
    buildSquashfsImage(
      [{ kind: "file", name: "tiny", data: Buffer.from("A"), fragment: false }],
      { compressor: "lz4", blockSize: 1024 * 1024 },
    ),
  );
  const original = parsed.entries[0]!.content!;
  const encoded = encodeLz4Block(Buffer.from("A"));
  const content = {
    ...original,
    blockWords: new Uint32Array([encoded.length]),
  };
  const allocation = vi.spyOn(Buffer, "alloc");
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of squashfsFileChunks(
      parsed.superblock,
      content,
      () => Promise.resolve(encoded),
    ))
      chunks.push(chunk);
    const sizes = allocation.mock.calls.map(([size]) => size);
    expect(Buffer.concat(chunks).equals(Buffer.from("A"))).toBe(true);
    expect(sizes).toContain(1);
    expect(sizes).not.toContain(parsed.superblock.blockSize);
  } finally {
    allocation.mockRestore();
  }
});

it("refuses regular data expanding beyond its declared file share", async () => {
  const parsed = await image(
    buildSquashfsImage(
      [{ kind: "file", name: "tiny", data: Buffer.from("A"), fragment: false }],
      { compressor: "lz4", blockSize: 1024 * 1024 },
    ),
  );
  const encoded = encodeLz4Block(Buffer.from("AB"));
  const content = {
    ...parsed.entries[0]!.content!,
    blockWords: new Uint32Array([encoded.length]),
  };
  await expect(
    (async () => {
      for await (const _chunk of squashfsFileChunks(
        parsed.superblock,
        content,
        () => Promise.resolve(encoded),
      )) {
      }
    })(),
  ).rejects.toMatchObject({ kind: "malformed" });
});

it("retains full blocks and a short final regular LZ4 block", async () => {
  const data = Buffer.from("x".repeat(4096) + "y".repeat(23));
  const bytes = buildSquashfsImage(
    [{ kind: "file", name: "two", data, fragment: false }],
    { compressor: "lz4", blockSize: 4096 },
  );
  const parsed = await image(bytes);
  expect((await contents(bytes, parsed, "two")).equals(data)).toBe(true);
});
