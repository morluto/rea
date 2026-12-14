import { once } from "node:events";
import { finished } from "node:stream/promises";
import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
} from "../resources/index.js";
import {
  buildSquashfsImage,
  sampleSquashfsTree,
  SQUASHFS_ENTRY_FIELDS,
  squashfsPlainLayout,
  type SquashfsFixtureFile,
  type SquashfsFixtureNode,
} from "../domain/firmware/squashfsImage.fixture.js";
import {
  SQUASHFS_DIRECTORY_DEPTH_LIMIT,
  SQUASHFS_MAX_DIRECTORY_DEPTH,
} from "../domain/firmware/squashfsImage.js";
import { SquashfsImageArtifactReader } from "./SquashfsImageArtifactReader.js";

const read = async (bytes: Buffer, expandedBytes?: number) => {
  const reader = new SquashfsImageArtifactReader(
    await createTestTempFile("rea-squashfs-boundary-", "rootfs.sqfs", bytes),
    undefined,
    expandedBytes,
  );
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries()) entries.push(entry);
    const contents = new Map<string, Buffer>();
    for (const entry of entries)
      if (entry.kind === "file")
        contents.set(entry.path, await buffer(await reader.open(entry)));
    return { entries, contents };
  } finally {
    await reader.close();
  }
};

/** Metadata stays uncompressed so records can be patched in place. */
const plain = (...children: SquashfsFixtureNode[]): Buffer =>
  buildSquashfsImage(children, { uncompressedMetadata: true });

const file = (name: string): SquashfsFixtureNode => ({
  kind: "file",
  name,
  data: Buffer.from(`${name} bytes`),
});

/** Root listing entry `index` of one-letter names: 12-byte header, 9 per entry. */
const rootEntry = (bytes: Buffer, index: number): number =>
  squashfsPlainLayout(bytes).directoryData + 12 + 9 * index;

const refusedAsMalformed = (detail: string) => ({
  reason: "malformed",
  parseFailure: {
    kind: "malformed",
    format: "squashfs",
    detail: expect.stringContaining(detail),
  },
});

describe("SquashFS image boundaries", () => {
  it("refuses a superblock cut short as truncated", async () => {
    await expect(
      read(buildSquashfsImage(sampleSquashfsTree()).subarray(0, 64)),
    ).rejects.toMatchObject({
      parseFailure: { kind: "truncated", format: "squashfs" },
    });
  });

  it("refuses a directory cycle", async () => {
    // Root is inode 1, d is 2 and x is 3; point x back at the root.
    const bytes = plain({
      kind: "directory",
      name: "d",
      children: [file("x")],
    });
    const { directoryData, rootOffset } = squashfsPlainLayout(bytes);
    bytes.writeUInt32LE(1, directoryData + 8);
    bytes.writeUInt16LE(
      rootOffset,
      directoryData + 12 + SQUASHFS_ENTRY_FIELDS.offset,
    );
    bytes.writeUInt16LE(1, directoryData + 12 + SQUASHFS_ENTRY_FIELDS.type);
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed("SquashFS directory cycle at d/x"),
    );
  });

  it("refuses a directory reached by two names", async () => {
    const bytes = plain(
      { kind: "directory", name: "a", children: [] },
      { kind: "directory", name: "b", children: [] },
    );
    bytes.writeUInt16LE(0, rootEntry(bytes, 1) + SQUASHFS_ENTRY_FIELDS.offset);
    bytes.writeInt16LE(
      0,
      rootEntry(bytes, 1) + SQUASHFS_ENTRY_FIELDS.inodeDelta,
    );
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed("SquashFS hard-linked directory at b"),
    );
  });

  describe("a second name that reuses an inode number", () => {
    // a and b are files 2 and 3; a's inode record is at offset 0, b's at 32.
    const reuse = (offset: number, type: number): Buffer => {
      const bytes = plain(file("a"), file("b"));
      const entry = rootEntry(bytes, 1);
      bytes.writeUInt16LE(offset, entry + SQUASHFS_ENTRY_FIELDS.offset);
      bytes.writeInt16LE(0, entry + SQUASHFS_ENTRY_FIELDS.inodeDelta);
      bytes.writeUInt16LE(type, entry + SQUASHFS_ENTRY_FIELDS.type);
      return bytes;
    };

    it("extracts the shared content when it names the same record", async () => {
      const { entries, contents } = await read(reuse(0, 2));
      expect(entries.map((entry) => entry.path)).toEqual(["a", "b"]);
      expect(contents.get("b")?.toString()).toBe("a bytes");
    });

    it("is refused instead of borrowing another record's content", async () => {
      await expect(read(reuse(32, 2))).rejects.toMatchObject(
        refusedAsMalformed(
          "directory entry b points at inode 2 in a different inode record",
        ),
      );
    });

    it("is refused when its type does not match the record", async () => {
      await expect(read(reuse(0, 3))).rejects.toMatchObject(
        refusedAsMalformed(
          "directory entry b type 3 does not match inode type 2",
        ),
      );
    });
  });

  it("refuses an entry whose inode number disagrees with its record", async () => {
    const bytes = plain(file("a"));
    bytes.writeInt16LE(
      5,
      rootEntry(bytes, 0) + SQUASHFS_ENTRY_FIELDS.inodeDelta,
    );
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed(
        "directory entry a points at inode 7 but the inode number is 2",
      ),
    );
  });

  it("refuses an id index outside the id table", async () => {
    const bytes = plain(file("a"));
    const { inodeData, rootOffset } = squashfsPlainLayout(bytes);
    bytes.writeUInt16LE(9, inodeData + rootOffset + 4);
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed("SquashFS id index 9 is outside the id table"),
    );
  });

  it("refuses a fragment index outside the fragment table", async () => {
    const bytes = plain(file("a"));
    bytes.writeUInt32LE(7, squashfsPlainLayout(bytes).inodeData + 16 + 4);
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed(
        "SquashFS fragment index 7 is outside the fragment table",
      ),
    );
  });

  it("refuses a data block whose stored size exceeds the block size", async () => {
    const bytes = plain({
      kind: "file",
      name: "a",
      data: Buffer.alloc(4096, 1),
      fragment: false,
    });
    bytes.writeUInt32LE(4097, squashfsPlainLayout(bytes).inodeData + 32);
    await expect(read(bytes)).rejects.toMatchObject(
      refusedAsMalformed(
        "SquashFS data block stored size 4097 exceeds the 4096-byte block size",
      ),
    );
  });

  it("refuses nesting past the directory depth allowance with typed facts", async () => {
    let nested: SquashfsFixtureNode = file("leaf");
    for (let depth = 0; depth <= SQUASHFS_MAX_DIRECTORY_DEPTH; depth += 1)
      nested = { kind: "directory", name: "d", children: [nested] };
    await expect(read(buildSquashfsImage([nested]))).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      parserLimit: {
        name: SQUASHFS_DIRECTORY_DEPTH_LIMIT,
        maximum: SQUASHFS_MAX_DIRECTORY_DEPTH,
      },
      fixedAllowance: {
        kind: "parser",
        name: `The ${SQUASHFS_DIRECTORY_DEPTH_LIMIT} allowance`,
        limit: SQUASHFS_MAX_DIRECTORY_DEPTH,
        unit: "directories",
      },
    });
  });

  it("keeps two names that share a Latin-1 spelling as separate entries", async () => {
    const { entries, contents } = await read(
      buildSquashfsImage([
        { kind: "file", name: Buffer.from([0xff]), data: Buffer.from("latin") },
        {
          kind: "file",
          name: Buffer.from([0xc3, 0xbf]),
          data: Buffer.from("utf"),
        },
      ]),
    );
    const named = entries.filter((entry) => entry.path === "\u00ff");
    expect(named).toHaveLength(2);
    expect(new Set(named.map((entry) => entry.adapterKey)).size).toBe(2);
    expect(named.map((entry) => entry.limitations)).toEqual(
      expect.arrayContaining([
        [],
        [expect.stringContaining("stored path bytes (hex): ff.")],
      ]),
    );
    const nonUtf8 = named.find((entry) => entry.limitations.length > 0)!;
    const utf8 = named.find((entry) => entry.limitations.length === 0)!;
    expect(nonUtf8.formatMetadata).toMatchObject({
      kind: "squashfs-entry",
      stored_path_hex: "ff",
    });
    expect(utf8.formatMetadata).toMatchObject({ kind: "squashfs-entry" });
    expect(utf8.formatMetadata).not.toHaveProperty("stored_path_hex");
    expect(contents.size).toBe(1);
  });
});

describe("SquashFS image expansion budget", () => {
  it("refuses declared file sizes beyond the budget before any entry", async () => {
    // Three all-zero blocks are stored sparse: no data bytes, 12 KiB declared.
    const entries: ArtifactEntry[] = [];
    const reader = new SquashfsImageArtifactReader(
      await createTestTempFile(
        "rea-squashfs-boundary-",
        "rootfs.sqfs",
        buildSquashfsImage([
          {
            kind: "file",
            name: "sparse",
            data: Buffer.alloc(3 * 4096),
            fragment: false,
          },
        ]),
      ),
      undefined,
      4096,
    );
    try {
      await expect(
        (async () => {
          for await (const entry of reader.entries()) entries.push(entry);
        })(),
      ).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: 4096,
          unit: "bytes",
          required_value: 12288,
        },
      });
      expect(entries).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("counts a hard-linked file once per name against the budget", async () => {
    const shared: SquashfsFixtureFile = {
      kind: "file",
      name: "a",
      data: Buffer.alloc(2 * 4096),
      fragment: false,
    };
    const bytes = buildSquashfsImage([
      shared,
      { kind: "hardlink", name: "b", file: shared },
    ]);
    // The two names declare 16 KiB together; 8 KiB admits only one of them.
    await expect(read(bytes, 8192)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        required_value: 16384,
      },
    });
    const { entries } = await read(bytes, 16384);
    expect(entries.map((entry) => entry.path)).toEqual(["a", "b"]);
  });

  it("counts the first fragment's unused decoded bytes", async () => {
    const bytes = plain({
      kind: "file",
      name: "a",
      data: Buffer.alloc(4000, 65),
    });
    // Basic file inode: common header, then start/fragment/offset/file_size.
    bytes.writeUInt32LE(1, squashfsPlainLayout(bytes).inodeData + 16 + 12);
    await expect(read(bytes, 3999)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        required_value: 4000,
      },
    });
    expect(
      (await read(bytes, 4000)).contents.get("a")?.equals(Buffer.from("A")),
    ).toBe(true);
    expect(
      (
        await read(
          plain({ kind: "file", name: "a", data: Buffer.from("A") }),
          1,
        )
      ).contents
        .get("a")
        ?.equals(Buffer.from("A")),
    ).toBe(true);
  });

  it("reserves hard-linked fragment bytes once while charging each name", async () => {
    const shared: SquashfsFixtureFile = {
      kind: "file",
      name: "a",
      data: Buffer.alloc(4000, 65),
    };
    const bytes = plain(shared, { kind: "hardlink", name: "b", file: shared });
    // Extended file inode: common header, start block, then file size.
    bytes.writeBigUInt64LE(1n, squashfsPlainLayout(bytes).inodeData + 24);
    // Two declared bytes plus 3,999 unreferenced physical bytes.
    await expect(read(bytes, 4000)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        required_value: 4001,
      },
    });
    const { contents } = await read(bytes, 4001);
    expect(contents.get("a")?.equals(Buffer.from("A"))).toBe(true);
    expect(contents.get("b")?.equals(Buffer.from("A"))).toBe(true);
  });

  it.each([
    { offset: 0, required: 6000 },
    { offset: 1000, required: 5000 },
    { offset: 2000, required: 4000 },
  ])(
    "counts a shared fragment union with offset $offset",
    async ({ offset, required }) => {
      const bytes = plain(
        { kind: "file", name: "a", data: Buffer.alloc(2000, 65) },
        { kind: "file", name: "b", data: Buffer.alloc(2000, 66) },
      );
      // The second basic inode follows the first 32-byte inode. Change its
      // tail offset to cover identical, partially overlapping and disjoint ranges.
      bytes.writeUInt32LE(
        offset,
        squashfsPlainLayout(bytes).inodeData + 32 + 24,
      );
      await expect(read(bytes, required - 1)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          required_value: required,
        },
      });
      const { contents } = await read(bytes, required);
      expect(contents.get("a")?.equals(Buffer.alloc(2000, 65))).toBe(true);
      expect(
        contents
          .get("b")
          ?.equals(
            Buffer.concat([
              Buffer.alloc(2000 - offset, 65),
              Buffer.alloc(offset, 66),
            ]),
          ),
      ).toBe(true);
    },
  );

  it("does not credit fragment extents beyond the actual decoded block", async () => {
    const bytes = buildSquashfsImage(
      [
        { kind: "file", name: "a", data: Buffer.alloc(3000, 65) },
        { kind: "file", name: "b", data: Buffer.alloc(1000, 66) },
      ],
      { uncompressedMetadata: true, blockSize: 8192 },
    );
    const { inodeData } = squashfsPlainLayout(bytes);
    bytes.writeUInt32LE(1, inodeData + 28);
    bytes.writeUInt32LE(5000, inodeData + 32 + 24);
    await expect(read(bytes, 4999)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        required_value: 5000,
      },
    });
    const reader = new SquashfsImageArtifactReader(
      await createTestTempFile(
        "rea-squashfs-tail-range-",
        "rootfs.sqfs",
        bytes,
      ),
      undefined,
      5000,
    );
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of reader.entries()) entries.push(entry);
      expect(
        (await buffer(await reader.open(entries[0]!))).equals(Buffer.from("A")),
      ).toBe(true);
      await expect(
        buffer(await reader.open(entries[1]!)),
      ).rejects.toMatchObject({
        reason: "malformed",
      });
    } finally {
      await reader.close();
    }
  });

  it.each([false, true])(
    "reuses fragment reservations and cache hits (hard link: %s)",
    async (hardLink) => {
      const first: SquashfsFixtureFile = {
        kind: "file",
        name: "a",
        data: Buffer.alloc(1000, 65),
      };
      const second: SquashfsFixtureNode = hardLink
        ? { kind: "hardlink", name: "b", file: first }
        : { kind: "file", name: "b", data: Buffer.alloc(1000, 66) };
      const path = await createTestTempFile(
        "rea-squashfs-reservation-",
        "rootfs.sqfs",
        plain(first, second),
      );
      const reader = new SquashfsImageArtifactReader(path, undefined, 2000);
      try {
        const entries: ArtifactEntry[] = [];
        for await (const entry of reader.entries())
          if (entry.kind === "file") entries.push(entry);
        for (const entry of [...entries, ...entries]) {
          const expected = entry.path === "a" || hardLink ? 65 : 66;
          expect(
            (await buffer(await reader.open(entry))).equals(
              Buffer.alloc(1000, expected),
            ),
          ).toBe(true);
        }
      } finally {
        await reader.close();
      }
    },
  );

  it("charges a shared fragment block decoded again against the budget", async () => {
    // 18 fragment blocks of four 1000-byte tails each: more than the reader
    // keeps decoded, so visiting one file per block twice decodes every block
    // a second time.
    const files: SquashfsFixtureNode[] = Array.from(
      { length: 72 },
      (_, index) => ({
        kind: "file",
        name: `f${String(index).padStart(2, "0")}`,
        data: Buffer.alloc(1000, index),
      }),
    );
    const declared = 72 * 1000;
    const budget = declared + 4096;
    const path = await createTestTempFile(
      "rea-squashfs-boundary-",
      "rootfs.sqfs",
      buildSquashfsImage(files),
    );
    const openAll = async (
      order: (entries: ArtifactEntry[]) => ArtifactEntry[],
    ) => {
      const reader = new SquashfsImageArtifactReader(path, undefined, budget);
      try {
        const entries: ArtifactEntry[] = [];
        for await (const entry of reader.entries())
          if (entry.kind === "file") entries.push(entry);
        for (const entry of order(entries))
          expect(
            (await buffer(await reader.open(entry))).equals(
              Buffer.alloc(1000, Number(entry.path.slice(1))),
            ),
          ).toBe(true);
      } finally {
        await reader.close();
      }
    };
    // In image order each block decodes once, then serves its other tails.
    await openAll((entries) => [...entries, ...entries.slice(0, 4)]);
    const strided = (entries: ArtifactEntry[]) =>
      [0, 1].flatMap((round) =>
        entries.filter((_, index) => index % 4 === round),
      );
    await expect(openAll(strided)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: budget,
      },
    });
  });
});

it.for([{ action: "close" as const }, { action: "abort" as const }])(
  "retires a paused file read on $action",
  async ({ action }) => {
    // Several blocks of varied bytes, more than the stream buffers hold.
    const data = Buffer.alloc(512 * 1024);
    for (let index = 0; index < data.length; index += 1)
      data[index] = (index * 7919) % 251;
    const reader = new SquashfsImageArtifactReader(
      await createTestTempFile(
        "rea-squashfs-boundary-",
        "rootfs.sqfs",
        buildSquashfsImage([{ kind: "file", name: "big", data }]),
      ),
    );
    let closed = false;
    try {
      let big: ArtifactEntry | undefined;
      for await (const entry of reader.entries())
        if (entry.path === "big") big = entry;
      const controller = new AbortController();
      const stream = await reader.open(big!, controller.signal);
      const settled = finished(stream).catch((cause: unknown) => cause);
      await once(stream, "readable");
      expect(stream.readableLength).toBeGreaterThan(0);
      if (action === "close") {
        await reader.close();
        closed = true;
        const failure = await settled;
        expect(failure).toBeInstanceOf(ArtifactReaderFailure);
        expect(failure).toMatchObject({ reason: "unavailable" });
      } else {
        const reason = new Error("caller stopped reading");
        controller.abort(reason);
        const failure = await settled;
        expect(failure).toBeInstanceOf(ArtifactReaderFailure);
        expect(failure).toMatchObject({ reason: "cancelled", cause: reason });
        await reader.close();
        closed = true;
      }
      expect(stream.destroyed).toBe(true);
    } finally {
      if (!closed) await reader.close();
    }
  },
);
