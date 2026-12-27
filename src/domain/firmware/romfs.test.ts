import { describe, expect, it } from "vitest";

import { expectResultValue } from "../../../tests/support/expectResultValue.js";
import {
  hasRomfsMagic,
  inventoryRomfsImage,
  ROMFS_DIRECTORY_DEPTH_LIMIT,
  ROMFS_NAME_BYTES_LIMIT,
  ROMFS_PATH_BYTES_LIMIT,
  ROMFS_SYMLINK_TARGET_BYTES_LIMIT,
  ROMFS_VISITED_ENTRIES_LIMIT,
  romfsPaddedStringBytes,
  romfsWordSum,
} from "./romfs.js";
import { buildRomfsImage, type RomfsFixtureNode } from "./romfs.fixture.js";

const parseRomfsImage = async (
  ...args: Parameters<typeof inventoryRomfsImage>
) => {
  const result = await inventoryRomfsImage(...args);
  if (result.ok) expect(result.value.stoppedBy).toBeUndefined();
  return result;
};

type Inventory = Awaited<ReturnType<typeof inventoryRomfsImage>>;

const walkStop = (result: Inventory) => {
  const image = expectResultValue(result);
  expect(image.complete).toBe(false);
  return image.stoppedBy;
};

const expectWalkLimit = (result: Inventory, name: string) => {
  expect(walkStop(result)).toMatchObject({
    kind: "limit",
    failure: { kind: "limit", limit: { name } },
  });
};

const bufferReader = (bytes: Buffer) => ({
  read: async (offset: number, length: number): Promise<Buffer> =>
    Buffer.from(bytes.subarray(offset, offset + length)),
});

describe("romfs domain parser", () => {
  it("recognizes -rom1fs- magic independently of the 16-byte superblock", () => {
    const valid = buildRomfsImage({ entries: [] }).bytes;
    expect(hasRomfsMagic(valid, valid.length)).toBe(true);
    expect(hasRomfsMagic(valid.subarray(0, 16), valid.length)).toBe(true);
    expect(hasRomfsMagic(valid.subarray(0, 15), 15)).toBe(true);
    expect(hasRomfsMagic(valid.subarray(0, 8), 8)).toBe(true);
    expect(hasRomfsMagic(valid.subarray(0, 7), 7)).toBe(true);
    expect(hasRomfsMagic(valid.subarray(0, 7), 16)).toBe(false);
    expect(hasRomfsMagic(Buffer.alloc(0), 0)).toBe(false);
    expect(hasRomfsMagic(Buffer.from("-rom2"), 5)).toBe(false);
    expect(hasRomfsMagic(Buffer.from("-rom2fs-00000000"), 16)).toBe(false);
  });

  it("reports the measured bounds when the volume name runs to the end of the file", async () => {
    const bytes = Buffer.alloc(24);
    bytes.write("-rom1fs-", 0, "latin1");
    bytes.writeUInt32BE(24, 8);
    bytes.fill(0x61, 16);
    const result = await parseRomfsImage(bytes.length, bufferReader(bytes));
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        failure: {
          format: "romfs",
          offset: 16,
          field: "volume_name",
          extent: { availableBytes: 8, requiredBytes: 9 },
        },
      },
    });
  });

  it("pads NUL-terminated names to 16-byte boundaries", () => {
    expect(romfsPaddedStringBytes(0)).toBe(16);
    expect(romfsPaddedStringBytes(1)).toBe(16);
    expect(romfsPaddedStringBytes(15)).toBe(16);
    expect(romfsPaddedStringBytes(16)).toBe(32);
    expect(romfsPaddedStringBytes(31)).toBe(32);
    expect(romfsPaddedStringBytes(32)).toBe(48);
  });

  it.each([18, 127])(
    "reports nonzero name padding at byte %i with valid checksums",
    async (offset) => {
      const { bytes } = buildRomfsImage({
        volumeName: "v",
        entries: [{ kind: "file", name: "a", content: "abc" }],
      });
      expect(bytes[offset]).toBe(0);
      bytes[offset] = 0x41;
      if (offset === 127)
        bytes.writeUInt32BE(bytes.readUInt32BE(108) - 0x41, 108);
      else bytes.writeUInt32BE(bytes.readUInt32BE(12) - 0x4100, 12);
      const result = await parseRomfsImage(bytes.length, bufferReader(bytes));
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.entries.map((entry) => entry.path)).toEqual(["a"]);
      expect(result.value.complete).toBe(false);
      expect(result.value.limitations).toEqual([
        `Nonzero romfs name padding at file offset ${String(offset)} was not exposed as an entry.`,
      ]);
    },
  );

  it("reports nonzero spec_info on entries whose type requires it to be zero", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "a", content: "abc" },
        { kind: "socket", name: "s" },
        { kind: "symlink", name: "l", target: "a" },
        { kind: "fifo", name: "f" },
      ],
    });
    const clean = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    const setSpecInfo = (name: string, value: number) => {
      const offset = built.headerOffsets.get(name)!;
      const end = offset + 16 + romfsPaddedStringBytes(Buffer.byteLength(name));
      built.bytes.writeUInt32BE(value, offset + 4);
      built.bytes.writeUInt32BE(0, offset + 12);
      built.bytes.writeUInt32BE(
        (0 - romfsWordSum(built.bytes.subarray(offset, end))) >>> 0,
        offset + 12,
      );
      return offset + 4;
    };
    const first = setSpecInfo("a", 0x100);
    setSpecInfo("s", 1);
    setSpecInfo("l", 1);
    setSpecInfo("f", 1);
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(clean).toMatchObject({ ok: true, value: { complete: true } });
    expect(result).toMatchObject({
      ok: true,
      value: {
        complete: false,
        entries: [
          { path: "a", entryType: "file", size: 3, specInfo: 0x100 },
          { path: "l", entryType: "symlink", size: 1, specInfo: 1 },
        ],
        limitations: [
          `romfs contains 4 file headers with nonzero spec_info where the field must be zero; the first observed field is at offset 0x${first.toString(16).padStart(8, "0")} and was not interpreted.`,
        ],
      },
    });
  });

  it("reports nonzero size on entry types that do not carry data", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "a", content: "abc" },
        { kind: "directory", name: "d", children: [] },
        { kind: "hardlink", name: "h", targetPath: "a" },
        { kind: "block-device", name: "b", major: 1, minor: 3 },
        { kind: "character-device", name: "c", major: 1, minor: 5 },
        { kind: "socket", name: "s" },
        { kind: "fifo", name: "f" },
      ],
    });
    const clean = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    const setSize = (name: string, value: number) => {
      const offset = built.headerOffsets.get(name)!;
      const end = offset + 16 + romfsPaddedStringBytes(Buffer.byteLength(name));
      built.bytes.writeUInt32BE(value, offset + 8);
      built.bytes.writeUInt32BE(0, offset + 12);
      built.bytes.writeUInt32BE(
        (0 - romfsWordSum(built.bytes.subarray(offset, end))) >>> 0,
        offset + 12,
      );
      return offset + 8;
    };
    const first = setSize("d", 0x20);
    setSize("h", 0x100);
    setSize("b", 1);
    setSize("c", 1);
    setSize("s", 1);
    setSize("f", 1);
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(clean).toMatchObject({ ok: true, value: { complete: true } });
    expect(result).toMatchObject({
      ok: true,
      value: {
        complete: false,
        entries: [
          { path: "a", entryType: "file", size: 3 },
          { path: "d", entryType: "directory" },
          { path: "h", entryType: "hardlink" },
        ],
        limitations: [
          `romfs contains 6 file headers with a nonzero size where only regular files and symlinks carry data; the first observed field is at offset 0x${first.toString(16).padStart(8, "0")} and was not interpreted.`,
        ],
      },
    });
  });

  it("parses an empty romfs volume cleanly", async () => {
    const built = buildRomfsImage({
      volumeName: "empty-vol",
      entries: [],
      includeRootDotEntries: false,
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.complete).toBe(true);
    expect(result.value.limitations).toEqual([]);
    expect(result.value.entries).toEqual([]);
    expect(result.value.omissions).toEqual([]);
    expect(result.value.metadata).toEqual({
      kind: "romfs",
      volume_name: "empty-vol",
      volume_name_hex: null,
      full_size: built.fullSize,
      file_size: built.bytes.length,
      trailing_bytes: 0,
      superblock_checksum: {
        declared: built.bytes.readUInt32BE(12),
        computed_sum: 0,
        valid: true,
      },
      first_header_offset: 32,
      directory_count: 0,
      file_count: 0,
      symlink_count: 0,
      hardlink_count: 0,
      special_node_count: 0,
      invalid_header_checksum_count: 0,
    });
  });

  it.each([false, true])(
    "reads files from a detached root child chain (root hardlink: %s)",
    async (rootHardlink) => {
      const files = [
        { kind: "file", name: "first.txt", content: "first payload" },
        { kind: "file", name: "second.txt", content: "second payload" },
      ] as const;
      const root: RomfsFixtureNode = {
        kind: "directory",
        name: "root",
        includeDotEntries: false,
        children: files,
      };
      const built = buildRomfsImage({
        includeRootDotEntries: false,
        entries: rootHardlink
          ? [{ kind: "hardlink", name: ".", targetPath: "root" }, root]
          : [root],
      });
      const rootOffset = built.headerOffsets.get("root")!;
      expect(built.bytes.readUInt32BE(rootOffset) >>> 4).toBe(0);
      expect(built.bytes.readUInt32BE(rootOffset + 4)).toBe(
        built.headerOffsets.get("root/first.txt"),
      );

      const reader = bufferReader(built.bytes);
      const result = await parseRomfsImage(built.bytes.length, reader);
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.complete).toBe(true);
      expect(result.value.metadata).toMatchObject({
        directory_count: 0,
        file_count: 2,
        hardlink_count: 0,
      });
      expect(result.value.entries.map((entry) => entry.path)).toEqual(
        files.map((file) => file.name),
      );
      for (const [index, entry] of result.value.entries.entries()) {
        if (entry.dataOffset === null || entry.size === null)
          throw new Error("Expected an extractable file range");
        const extracted = await reader.read(entry.dataOffset, entry.size);
        expect(extracted.equals(Buffer.from(files[index]!.content))).toBe(true);
      }
    },
  );

  it("stops the walk on a cycle in root hardlinks", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "hardlink", name: ".", targetPath: "alias" },
        { kind: "hardlink", name: "alias", targetPath: "." },
      ],
    });
    const result = await inventoryRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(walkStop(result)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("cycle"),
    });
  });

  it("parses nested entries with a genromfs self-pointing root", async () => {
    const built = buildRomfsImage({
      volumeName: "uclinux-root",
      entries: [
        {
          kind: "directory",
          name: "bin",
          children: [
            {
              kind: "file",
              name: "init",
              content: Buffer.from("bFLT\x00\x00\x00\x04init-payload"),
              executable: true,
            },
            {
              kind: "symlink",
              name: "sh",
              target: "/bin/init",
            },
            {
              kind: "symlink",
              name: "raw-link",
              target: Uint8Array.from([0xff, 0xfe, 0x2f, 0x62]),
            },
          ],
        },
        {
          kind: "directory",
          name: "etc",
          children: [
            {
              kind: "file",
              name: "hostname",
              content: "router-01\n",
              executable: false,
            },
            {
              kind: "file",
              name: "empty.conf",
              content: "",
            },
            {
              kind: "hardlink",
              name: "hostname.bak",
              targetPath: "etc/hostname",
            },
          ],
        },
        {
          kind: "directory",
          name: "dev",
          children: [
            { kind: "block-device", name: "mtdblock0", major: 31, minor: 0 },
            { kind: "character-device", name: "console", major: 5, minor: 1 },
            { kind: "socket", name: "log" },
            { kind: "fifo", name: "initctl" },
          ],
        },
      ],
    });

    expect(built.bytes.readUInt32BE(built.firstHeaderOffset) & 7).toBe(1);
    expect(built.bytes.readUInt32BE(built.firstHeaderOffset + 4)).toBe(
      built.firstHeaderOffset,
    );
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const image = result.value;
    expect(image.complete).toBe(true);
    expect(image.limitations).toEqual([]);
    expect(image.metadata).toMatchObject({
      kind: "romfs",
      volume_name: "uclinux-root",
      volume_name_hex: null,
      full_size: built.fullSize,
      file_size: built.bytes.length,
      trailing_bytes: 0,
      superblock_checksum: { computed_sum: 0, valid: true },
      directory_count: 3,
      file_count: 3,
      symlink_count: 2,
      hardlink_count: 1,
      special_node_count: 4,
      invalid_header_checksum_count: 0,
    });

    expect(image.omissions).toEqual([
      { path: "dev/mtdblock0", kind: "block-device" },
      { path: "dev/console", kind: "character-device" },
      { path: "dev/log", kind: "socket" },
      { path: "dev/initctl", kind: "fifo" },
    ]);

    const byPath = new Map(image.entries.map((e) => [e.path, e]));
    expect(byPath.get("bin/init")).toMatchObject({
      kind: "file",
      executable: true,
      size: 20,
      truncated: false,
      metadata: {
        kind: "romfs-entry",
        entry_type: "file",
        executable: true,
        header_checksum_valid: true,
        source_name: "init",
      },
    });
    expect(byPath.get("bin/sh")).toMatchObject({
      kind: "symlink",
      linkTarget: {
        text: "/bin/init",
        hex: Buffer.from("/bin/init").toString("hex"),
      },
    });
    expect(byPath.get("bin/raw-link")).toMatchObject({
      kind: "symlink",
      linkTarget: {
        text: null,
        hex: "fffe2f62",
      },
    });
    expect(byPath.get("etc/empty.conf")).toMatchObject({
      kind: "file",
      size: 0,
      truncated: false,
    });
    expect(byPath.get("etc/hostname.bak")).toMatchObject({
      kind: "metadata",
      entryType: "hardlink",
      specInfo: built.headerOffsets.get("etc/hostname"),
      dataOffset: null,
      size: null,
    });
    expect(byPath.get("etc/hostname.bak")?.limitations[0]).toContain(
      "hardlink",
    );
    expect(byPath.get("etc/hostname.bak")?.metadata.hardlink_target).toBe(
      "etc/hostname",
    );
    expect(byPath.get("etc/hostname")?.metadata).not.toHaveProperty(
      "hardlink_target",
    );
  });

  it("leaves a hardlink target null when its header is not a listed entry", async () => {
    const fixtureFor = (targetOffset?: number) =>
      buildRomfsImage({
        entries: [
          { kind: "fifo", name: "initctl" },
          {
            kind: "hardlink",
            name: "alias",
            ...(targetOffset === undefined
              ? { targetPath: "initctl" }
              : { targetOffset }),
          },
        ],
      });
    const special = fixtureFor();
    const dotOffset = special.firstHeaderOffset;
    for (const built of [special, fixtureFor(dotOffset)]) {
      const result = await parseRomfsImage(
        built.bytes.length,
        bufferReader(built.bytes),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.complete).toBe(true);
      const alias = result.value.entries.find((e) => e.path === "alias");
      expect(alias?.metadata.hardlink_target).toBeNull();
      expect(alias?.limitations).toContainEqual(
        expect.stringMatching(
          /is not a listed entry; hardlink_target is unknown/u,
        ),
      );
    }
  });

  it.each([0, 1, 16, 0xfffffff0])(
    "retains malformed hardlink target %i with unknown coverage",
    async (targetOffset) => {
      const built = buildRomfsImage({
        entries: [
          { kind: "file", name: "target", content: "x" },
          { kind: "hardlink", name: "alias", targetOffset },
          { kind: "file", name: "later", content: "y" },
        ],
      });
      const result = await parseRomfsImage(
        built.bytes.length,
        bufferReader(built.bytes),
      );
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(result.value.complete).toBe(false);
      expect(result.value.entries.map((entry) => entry.path)).toEqual([
        "target",
        "alias",
        "later",
      ]);
      const alias = result.value.entries.find(
        (entry) => entry.path === "alias",
      );
      expect(alias?.specInfo).toBe(targetOffset);
      expect(alias?.metadata.hardlink_target).toBeNull();
      expect(
        alias?.limitations.some((line) => line.includes("spec_info pointer")),
      ).toBe(true);
      expect(
        result.value.limitations.some((line) =>
          line.includes("invalid hardlink target"),
        ),
      ).toBe(true);
    },
  );

  it("charges resolved hardlink targets to the path budget", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "aaaa", content: "x" },
        { kind: "hardlink", name: "b", targetPath: "aaaa" },
        { kind: "hardlink", name: "c", targetPath: "aaaa" },
      ],
    });
    const reader = { ...bufferReader(built.bytes), maxPathBytes: 16 };

    const partial = await inventoryRomfsImage(built.bytes.length, reader);
    expectWalkLimit(partial, ROMFS_PATH_BYTES_LIMIT);
    if (!partial.ok) throw partial.error;
    const byPath = new Map(partial.value.entries.map((e) => [e.path, e]));
    expect(byPath.get("b")?.metadata.hardlink_target).toBe("aaaa");
    expect(byPath.get("c")?.metadata.hardlink_target).toBeNull();
    expect(byPath.get("c")?.limitations).toContainEqual(
      expect.stringMatching(/path budget; hardlink_target is unknown/u),
    );

    const roomy = await parseRomfsImage(built.bytes.length, {
      ...bufferReader(built.bytes),
      maxPathBytes: 20,
    });
    expect(roomy.ok).toBe(true);
  });

  it("keeps a malformed walk stop and reports the hardlink path limit separately", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "aa", content: "x" },
        { kind: "hardlink", name: "b", targetPath: "aa" },
        { kind: "hardlink", name: "c", targetPath: "aa" },
        {
          kind: "directory",
          name: "d",
          includeDotEntries: false,
          children: [{ kind: "file", name: "child.txt", content: "x" }],
        },
      ],
    });
    const dirHeader = built.headerOffsets.get("d")!;
    const cyclicDir = Buffer.from(built.bytes);
    cyclicDir.writeUInt32BE(dirHeader, dirHeader + 4);
    const reader = { ...bufferReader(cyclicDir), maxPathBytes: 10 };

    const result = await inventoryRomfsImage(cyclicDir.length, reader);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.complete).toBe(false);
    expect(result.value.stoppedBy?.kind).toBe("malformed");
    expect(result.value.stoppedBy?.message).toContain("cycle");
    expect(result.value.targetResolutionLimit?.kind).toBe("limit");
    expect(result.value.targetResolutionLimit?.failure.limit).toMatchObject({
      name: ROMFS_PATH_BYTES_LIMIT,
      maximum: 10,
      required: 12,
    });
    const joined = result.value.limitations.join("\n");
    expect(joined).toMatch(/walk stopped early: .*cycle/u);
    expect(joined).toMatch(/hardlink target resolution stopped early/u);
    const byPath = new Map(result.value.entries.map((e) => [e.path, e]));
    expect(byPath.get("b")?.metadata.hardlink_target).toBeNull();
    expect(byPath.get("c")?.metadata.hardlink_target).toBeNull();
    expect(byPath.get("c")?.limitations).toContainEqual(
      expect.stringMatching(/path budget; hardlink_target is unknown/u),
    );
  });

  it("records superblock checksum mismatch as a limitation and drops completeness", async () => {
    const built = buildRomfsImage({
      volumeName: "bad-sb",
      corruptSuperblockChecksum: true,
      entries: [{ kind: "file", name: "a.txt", content: "hello" }],
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.complete).toBe(false);
    expect(result.value.metadata.superblock_checksum.valid).toBe(false);
    expect(result.value.metadata.superblock_checksum.computed_sum).not.toBe(0);
    expect(
      result.value.limitations.some((line) =>
        line.includes("superblock checksum mismatch"),
      ),
    ).toBe(true);
  });

  it("records per-header checksum mismatch in counts, entry limitations, and completeness", async () => {
    const built = buildRomfsImage({
      entries: [
        {
          kind: "file",
          name: "corrupt.bin",
          content: "data",
          corruptHeaderChecksum: true,
        },
      ],
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.complete).toBe(false);
    expect(result.value.metadata.invalid_header_checksum_count).toBe(1);
    expect(result.value.entries[0]?.headerChecksumValid).toBe(false);
    expect(
      result.value.entries[0]?.limitations.some((line) =>
        line.includes("header checksum"),
      ),
    ).toBe(true);
  });

  it("preserves non-UTF-8 volume names as hex and renames unsafe filenames safely", async () => {
    const built = buildRomfsImage({
      volumeName: Uint8Array.from([0x80, 0xff, 0x41]),
      entries: [
        { kind: "file", name: "bad/name", content: "one" },
        { kind: "file", name: "dup.txt", content: "two" },
        { kind: "file", name: "dup.txt", content: "three" },
      ],
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.metadata.volume_name).toBeNull();
    expect(result.value.metadata.volume_name_hex).toBe("80ff41");
    expect(result.value.entries.map((entry) => entry.path)).toEqual([
      "entry-0",
      "dup.txt",
      "dup.txt-2",
    ]);
    expect(result.value.entries[0]?.sourceName).toBe("bad/name");
  });

  it("keeps filenames whose percent escapes are ordinary name characters", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "report%2F2024.txt", content: "one" },
        { kind: "file", name: "v1%2e0.txt", content: "two" },
        { kind: "file", name: "a%5Cb", content: "three" },
        { kind: "file", name: "a\\b", content: "four" },
        { kind: "directory", name: "C:", children: [] },
      ],
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.entries.map((entry) => entry.path)).toEqual([
      "report%2F2024.txt",
      "v1%2e0.txt",
      "a%5Cb",
      "entry-3",
      "entry-4",
    ]);
    expect(
      result.value.entries.map((entry) => entry.limitations.length),
    ).toEqual([0, 0, 0, 1, 1]);
    expect(result.value.entries[3]?.sourceName).toBe("a\\b");
  });

  it("keeps non-UTF-8 filename bytes as a structured fact", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: Uint8Array.from([0xe9]), content: "one" },
        { kind: "file", name: "\u00e9", content: "one" },
      ],
    });
    const result = await parseRomfsImage(
      built.bytes.length,
      bufferReader(built.bytes),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [latin1, utf8] = result.value.entries;
    expect(latin1?.sourceName).toBe("\u00e9");
    expect(latin1?.metadata.source_name_bytes_hex).toBe("e9");
    expect(utf8?.sourceName).toBe("\u00e9");
    expect(utf8?.metadata).not.toHaveProperty("source_name_bytes_hex");
  });

  it("accepts only zero padding to the next 1024-byte image boundary", async () => {
    const compact = buildRomfsImage({
      entries: [{ kind: "file", name: "a", content: "x" }],
    });
    const padded = Buffer.concat([
      compact.bytes,
      Buffer.alloc((1024 - (compact.fullSize % 1024)) % 1024),
    ]);
    const nonzero = Buffer.from(padded);
    nonzero[nonzero.length - 1] = 1;
    const excessive = Buffer.concat([padded, Buffer.alloc(1024)]);
    for (const [bytes, complete] of [
      [compact.bytes, true],
      [padded, true],
      [nonzero, false],
      [excessive, false],
    ] as const) {
      const result = await parseRomfsImage(bytes.length, bufferReader(bytes));
      expect(result.ok).toBe(true);
      if (!result.ok) throw result.error;
      expect(result.value.complete).toBe(complete);
      expect(result.value.metadata).toMatchObject({
        full_size: compact.fullSize,
        file_size: bytes.length,
        trailing_bytes: bytes.length - compact.fullSize,
      });
      const entry = result.value.entries.find((item) => item.path === "a");
      expect(entry).toBeDefined();
      if (
        entry === undefined ||
        entry.dataOffset === null ||
        entry.size === null
      )
        throw new Error("Expected the stored file data");
      expect(
        bytes
          .subarray(entry.dataOffset, entry.dataOffset + entry.size)
          .toString(),
      ).toBe("x");
    }
  });

  it("does not accept another zero block after an already aligned image", async () => {
    const initial = buildRomfsImage({
      entries: [{ kind: "file", name: "a", content: "x" }],
    });
    const aligned = buildRomfsImage({
      entries: [
        {
          kind: "file",
          name: "a",
          content: Buffer.alloc(
            1 + ((1024 - (initial.fullSize % 1024)) % 1024),
          ),
        },
      ],
    });
    expect(aligned.fullSize % 1024).toBe(0);
    const bytes = Buffer.concat([aligned.bytes, Buffer.alloc(1024)]);
    const result = await parseRomfsImage(bytes.length, bufferReader(bytes));
    expect(result.ok).toBe(true);
    if (!result.ok) throw result.error;
    expect(result.value.complete).toBe(false);
    expect(
      result.value.limitations.some((line) => line.includes("trailing byte")),
    ).toBe(true);
  });

  it("keeps checksum failures when the carrier has valid zero padding", async () => {
    const compact = buildRomfsImage({
      entries: [{ kind: "file", name: "a", content: "x" }],
      corruptSuperblockChecksum: true,
    });
    const bytes = Buffer.concat([
      compact.bytes,
      Buffer.alloc((1024 - (compact.fullSize % 1024)) % 1024),
    ]);
    const result = await parseRomfsImage(bytes.length, bufferReader(bytes));
    expect(result.ok).toBe(true);
    if (!result.ok) throw result.error;
    expect(result.value.complete).toBe(false);
    expect(
      result.value.limitations.some((line) =>
        line.includes("checksum mismatch"),
      ),
    ).toBe(true);
  });

  it.each(["read", "checkpoint"] as const)(
    "preserves %s failures while verifying alignment padding",
    async (stage) => {
      const compact = buildRomfsImage({
        entries: [{ kind: "file", name: "a", content: "x" }],
      });
      const bytes = Buffer.concat([
        compact.bytes,
        Buffer.alloc((1024 - (compact.fullSize % 1024)) % 1024),
      ]);
      const failure = new Error("Padding verification interrupted");
      let paddingRead = false;
      await expect(
        parseRomfsImage(bytes.length, {
          read: async (offset, length) => {
            if (offset === compact.fullSize) {
              paddingRead = true;
              if (stage === "read") throw failure;
            }
            return Buffer.from(bytes.subarray(offset, offset + length));
          },
          checkpoint: async () => {
            if (stage === "checkpoint" && paddingRead) throw failure;
          },
        }),
      ).rejects.toBe(failure);
    },
  );

  it("records trailing bytes and truncated images with explicit limitations", async () => {
    const withTrail = buildRomfsImage({
      entries: [{ kind: "file", name: "ok.txt", content: "ok" }],
      trailingBytes: 24,
    });
    const trailRes = await parseRomfsImage(
      withTrail.bytes.length,
      bufferReader(withTrail.bytes),
    );
    expect(trailRes.ok).toBe(true);
    if (!trailRes.ok) return;
    expect(trailRes.value.complete).toBe(false);
    expect(trailRes.value.metadata.trailing_bytes).toBe(24);
    expect(trailRes.value.entries[0]).not.toHaveProperty("truncation");
    expect(
      trailRes.value.limitations.some((line) => line.includes("trailing byte")),
    ).toBe(true);

    const entries = [
      { kind: "file", name: "short.txt", content: "0123456789abcdef" },
    ] as const;
    const full = buildRomfsImage({ entries });
    const truncated = Buffer.from(
      full.bytes.subarray(0, full.bytes.length - 8),
    );
    const truncRes = await parseRomfsImage(
      truncated.length,
      bufferReader(truncated),
    );
    expect(truncRes.ok).toBe(true);
    if (!truncRes.ok) return;
    expect(truncRes.value.complete).toBe(false);
    expect(truncRes.value.entries[0]?.truncated).toBe(true);
    const fileTruncation = truncRes.value.entries[0]?.truncation;
    expect(fileTruncation).toEqual({
      boundary: "file_size",
      message: expect.stringContaining(
        `is truncated past file size (${String(truncated.length)}) and cannot be read.`,
      ),
    });
    expect(truncRes.value.entries[0]?.limitations).toContain(
      fileTruncation?.message,
    );
    expect(
      truncRes.value.limitations.some((line) => line.includes("truncated")),
    ).toBe(true);

    const undersized = buildRomfsImage({
      entries,
      overrideFullSize: truncated.length,
    });
    const undersizedRes = await parseRomfsImage(
      undersized.bytes.length,
      bufferReader(undersized.bytes),
    );
    if (!undersizedRes.ok) throw new Error("Expected a parsed ROMFS image");
    const entry = undersizedRes.value.entries[0];
    expect(entry?.truncated).toBe(true);
    expect(entry?.truncation).toEqual({
      boundary: "full_size",
      message: expect.stringContaining(
        `extends past declared full_size (${String(undersized.fullSize)}) and cannot be read.`,
      ),
    });
    expect(entry?.limitations).toContain(entry?.truncation?.message);
  });

  it("stops the walk on cyclic next_filehdr and spec_info pointers", async () => {
    const built = buildRomfsImage({
      entries: [
        {
          kind: "directory",
          name: "loop",
          includeDotEntries: false,
          children: [{ kind: "file", name: "child.txt", content: "x" }],
        },
      ],
    });
    const loopHeader = built.headerOffsets.get("loop")!;
    const cyclicDir = Buffer.from(built.bytes);
    cyclicDir.writeUInt32BE(loopHeader, loopHeader + 4);
    const dirRes = await inventoryRomfsImage(
      cyclicDir.length,
      bufferReader(cyclicDir),
    );
    expect(walkStop(dirRes)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("cycle"),
    });

    const cyclicSibling = Buffer.from(built.bytes);
    const origNext = cyclicSibling.readUInt32BE(loopHeader);
    cyclicSibling.writeUInt32BE(
      ((loopHeader & 0xfffffff0) | (origNext & 0x0f)) >>> 0,
      loopHeader,
    );
    const sibRes = await inventoryRomfsImage(
      cyclicSibling.length,
      bufferReader(cyclicSibling),
    );
    expect(walkStop(sibRes)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("cycle"),
    });
  });

  it("keeps entries read before a walk failure when inventorying", async () => {
    const built = buildRomfsImage({
      entries: [
        { kind: "file", name: "first.txt", content: "1" },
        {
          kind: "directory",
          name: "loop",
          includeDotEntries: false,
          children: [{ kind: "file", name: "child.txt", content: "x" }],
        },
      ],
    });
    const loopHeader = built.headerOffsets.get("loop")!;
    const cyclicDir = Buffer.from(built.bytes);
    cyclicDir.writeUInt32BE(loopHeader, loopHeader + 4);
    const res = await inventoryRomfsImage(
      cyclicDir.length,
      bufferReader(cyclicDir),
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.entries.map((entry) => entry.path)).toEqual([
      "first.txt",
      "loop",
    ]);
    expect(res.value.complete).toBe(false);
    expect(res.value.stoppedBy?.kind).toBe("malformed");
    expect(res.value.limitations.join("\n")).toMatch(
      /walk stopped early: .*cycle/,
    );
    expect(res.value.metadata.file_count).toBe(1);

    const limited = await inventoryRomfsImage(cyclicDir.length, {
      ...bufferReader(cyclicDir),
      maxVisitedEntries: 3,
    });
    expect(limited.ok).toBe(true);
    if (!limited.ok) return;
    expect(limited.value.stoppedBy?.kind).toBe("limit");
    expect(limited.value.entries.map((entry) => entry.path)).toEqual([
      "first.txt",
    ]);
  });

  it("stops the walk on out-of-range and unaligned header pointers", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [{ kind: "file", name: "a.txt", content: "hi" }],
    });
    const offset = built.headerOffsets.get("a.txt")!;
    const outOfRange = Buffer.from(built.bytes);
    outOfRange.writeUInt32BE(((built.fullSize + 64) | 0x02) >>> 0, offset);
    const rangeRes = await inventoryRomfsImage(
      outOfRange.length,
      bufferReader(outOfRange),
    );
    expect(walkStop(rangeRes)).toMatchObject({ kind: "malformed" });

    const dirBuilt = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [{ kind: "directory", name: "d", children: [] }],
    });
    const dirOffset = dirBuilt.headerOffsets.get("d")!;
    const unaligned = Buffer.from(dirBuilt.bytes);
    unaligned.writeUInt32BE(dirOffset + 4, dirOffset + 4);
    const alignRes = await inventoryRomfsImage(
      unaligned.length,
      bufferReader(unaligned),
    );
    expect(walkStop(alignRes)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining("spec_info pointer"),
    });
  });

  it("enforces directory depth, entry count, filename length, and path budget ceilings", async () => {
    const makeNested = (depth: number): RomfsFixtureNode =>
      depth === 0
        ? { kind: "file", name: "leaf.txt", content: "ok" }
        : {
            kind: "directory",
            name: `d${String(depth)}`,
            includeDotEntries: false,
            children: [makeNested(depth - 1)],
          };

    const deep = buildRomfsImage({
      entries: [makeNested(4)],
    });
    const depthRes = await inventoryRomfsImage(deep.bytes.length, {
      ...bufferReader(deep.bytes),
      maxDirectoryDepth: 3,
    });
    expectWalkLimit(depthRes, ROMFS_DIRECTORY_DEPTH_LIMIT);

    const manyEntries = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "f1", content: "1" },
        { kind: "file", name: "f2", content: "2" },
        { kind: "file", name: "f3", content: "3" },
      ],
    });
    const countRes = await inventoryRomfsImage(manyEntries.bytes.length, {
      ...bufferReader(manyEntries.bytes),
      maxVisitedEntries: 2,
    });
    expectWalkLimit(countRes, ROMFS_VISITED_ENTRIES_LIMIT);

    const longName = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [{ kind: "file", name: "x".repeat(40), content: "1" }],
    });
    const nameRes = await inventoryRomfsImage(longName.bytes.length, {
      ...bufferReader(longName.bytes),
      maxNameBytes: 16,
    });
    expectWalkLimit(nameRes, ROMFS_NAME_BYTES_LIMIT);

    const pathRes = await inventoryRomfsImage(deep.bytes.length, {
      ...bufferReader(deep.bytes),
      maxPathBytes: 24,
    });
    expectWalkLimit(pathRes, ROMFS_PATH_BYTES_LIMIT);
  });

  it("bounds aggregate retained symlink targets", async () => {
    const { bytes } = buildRomfsImage({
      entries: [
        { kind: "symlink", name: "a", target: "/bin" },
        { kind: "symlink", name: "b", target: "/etc" },
        { kind: "symlink", name: "c", target: "/lib" },
      ],
    });
    const reader = bufferReader(bytes);
    const refused = await inventoryRomfsImage(bytes.length, {
      ...reader,
      maxSymlinkTargetBytes: 11,
    });
    expect(walkStop(refused)).toMatchObject({
      kind: "limit",
      failure: {
        field: "symlink_target",
        limit: {
          name: ROMFS_SYMLINK_TARGET_BYTES_LIMIT,
          maximum: 11,
          required: 12,
        },
      },
    });

    const accepted = await parseRomfsImage(bytes.length, {
      ...reader,
      maxSymlinkTargetBytes: 13,
    });
    expect(accepted).toMatchObject({
      ok: true,
      value: { complete: true, metadata: { symlink_count: 3 } },
    });
  });

  it("computes big-endian 32-bit word sums consistently", () => {
    const buf = Buffer.from([0x00, 0x00, 0x00, 0x01, 0xff, 0xff, 0xff, 0xff]);
    expect(romfsWordSum(buf)).toBe(0);
  });

  const recomputeHeaderChecksum = (
    bytes: Buffer,
    offset: number,
    headerTotalBytes: number,
  ): void => {
    bytes.writeUInt32BE(0, offset + 12);
    const sum = romfsWordSum(bytes.subarray(offset, offset + headerTotalBytes));
    bytes.writeUInt32BE((0x1_0000_0000 - sum) >>> 0, offset + 12);
  };

  const recomputeSuperblockChecksum = (
    bytes: Buffer,
    fullSize: number,
  ): void => {
    bytes.writeUInt32BE(0, 12);
    const sum = romfsWordSum(bytes.subarray(0, Math.min(512, fullSize)));
    bytes.writeUInt32BE((0x1_0000_0000 - sum) >>> 0, 12);
  };

  it("reports unaccounted interior ranges between entries and after the last entry as unknown coverage", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "a.txt", content: "hello" },
        { kind: "file", name: "b.txt", content: "world" },
      ],
    });
    const aOffset = built.headerOffsets.get("a.txt")!;
    const bOffset = built.headerOffsets.get("b.txt")!;

    const gapped = Buffer.concat([
      built.bytes.subarray(0, bOffset),
      Buffer.alloc(64, 0x5a),
      built.bytes.subarray(bOffset),
    ]);
    gapped.writeUInt32BE((((bOffset + 64) & 0xfffffff0) | 0x02) >>> 0, aOffset);
    recomputeHeaderChecksum(gapped, aOffset, 32);
    gapped.writeUInt32BE(gapped.length >>> 0, 8);
    recomputeSuperblockChecksum(gapped, gapped.length);

    const gapResult = await parseRomfsImage(
      gapped.length,
      bufferReader(gapped),
    );
    expect(gapResult.ok).toBe(true);
    if (!gapResult.ok) return;
    expect(gapResult.value.metadata.superblock_checksum.valid).toBe(true);
    expect(gapResult.value.metadata.invalid_header_checksum_count).toBe(0);
    expect(gapResult.value.entries.map((entry) => entry.path)).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(gapResult.value.complete).toBe(false);
    expect(gapResult.value.limitations).toEqual([
      `64 byte(s) in 1 range(s), the first at offset ${String(bOffset)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);

    const tailExpanded = Buffer.concat([built.bytes, Buffer.alloc(32)]);
    tailExpanded.writeUInt32BE(tailExpanded.length >>> 0, 8);
    recomputeSuperblockChecksum(tailExpanded, tailExpanded.length);

    const tailResult = await parseRomfsImage(
      tailExpanded.length,
      bufferReader(tailExpanded),
    );
    expect(tailResult.ok).toBe(true);
    if (!tailResult.ok) return;
    expect(tailResult.value.metadata.superblock_checksum.valid).toBe(true);
    expect(tailResult.value.complete).toBe(false);
    expect(tailResult.value.limitations).toEqual([
      `32 byte(s) in 1 range(s), the first at offset ${String(built.fullSize)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);
  });

  it("reports nonzero 16-byte alignment padding for small files, symlinks and multi-kilobyte payloads", async () => {
    const small = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "a.txt", content: "hello" },
        { kind: "symlink", name: "link", target: "/bin/sh" },
      ],
    });
    const smallDataEnd = small.headerOffsets.get("a.txt")! + 32 + 5;
    const smallBad = Buffer.from(small.bytes);
    smallBad[smallDataEnd + 3] = 0x7f;
    recomputeSuperblockChecksum(smallBad, small.fullSize);

    const smallRes = await parseRomfsImage(
      smallBad.length,
      bufferReader(smallBad),
    );
    expect(smallRes.ok).toBe(true);
    if (!smallRes.ok) return;
    expect(smallRes.value.metadata.superblock_checksum.valid).toBe(true);
    expect(smallRes.value.complete).toBe(false);
    expect(smallRes.value.limitations).toEqual([
      `11 byte(s) in 1 range(s), the first at offset ${String(smallDataEnd)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);

    const linkDataEnd = small.headerOffsets.get("link")! + 32 + 7;
    const linkBad = Buffer.from(small.bytes);
    linkBad[linkDataEnd + 1] = 0x01;
    recomputeSuperblockChecksum(linkBad, small.fullSize);

    const linkRes = await parseRomfsImage(
      linkBad.length,
      bufferReader(linkBad),
    );
    expect(linkRes.ok).toBe(true);
    if (!linkRes.ok) return;
    expect(linkRes.value.complete).toBe(false);
    expect(linkRes.value.limitations).toEqual([
      `9 byte(s) in 1 range(s), the first at offset ${String(linkDataEnd)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);

    const large = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "big.bin", content: Buffer.alloc(2053, 0x41) },
      ],
    });
    const cleanLarge = await parseRomfsImage(
      large.bytes.length,
      bufferReader(large.bytes),
    );
    expect(cleanLarge).toMatchObject({
      ok: true,
      value: { complete: true, limitations: [] },
    });

    const largeDataEnd = large.headerOffsets.get("big.bin")! + 32 + 2053;
    const largeBad = Buffer.from(large.bytes);
    largeBad[largeDataEnd + 4] = 0x01;
    const largeRes = await parseRomfsImage(
      largeBad.length,
      bufferReader(largeBad),
    );
    expect(largeRes.ok).toBe(true);
    if (!largeRes.ok) return;
    expect(largeRes.value.metadata.superblock_checksum.valid).toBe(true);
    expect(largeRes.value.complete).toBe(false);
    expect(largeRes.value.limitations).toEqual([
      `11 byte(s) in 1 range(s), the first at offset ${String(largeDataEnd)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);
  });

  it("batches and flushes multi-window interior padding verification across large files", async () => {
    const multi = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "p1.bin", content: Buffer.alloc(2053, 0x41) },
        { kind: "file", name: "p2.bin", content: Buffer.alloc(2053, 0x42) },
        { kind: "file", name: "p3.bin", content: Buffer.alloc(2053, 0x43) },
      ],
    });
    const clean = await parseRomfsImage(
      multi.bytes.length,
      bufferReader(multi.bytes),
    );
    expect(clean).toMatchObject({
      ok: true,
      value: { complete: true, limitations: [] },
    });

    const p3DataEnd = multi.headerOffsets.get("p3.bin")! + 32 + 2053;
    const mutated = Buffer.from(multi.bytes);
    mutated[p3DataEnd + 2] = 0xfe;
    const dirty = await parseRomfsImage(mutated.length, bufferReader(mutated));
    expect(dirty.ok).toBe(true);
    if (!dirty.ok) return;
    expect(dirty.value.complete).toBe(false);
    expect(dirty.value.limitations).toEqual([
      `11 byte(s) in 1 range(s), the first at offset ${String(p3DataEnd)}, lie inside the declared romfs full_size outside every visited header, payload and NUL alignment padding and were not exposed as entries.`,
    ]);
  });

  it("reports overlapping visited ranges as unknown coverage and keeps out-of-order disjoint entries complete", async () => {
    const built = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        { kind: "file", name: "a.txt", content: Buffer.alloc(64, 0x41) },
      ],
    });
    const aOffset = built.headerOffsets.get("a.txt")!;
    const overlapOffset = aOffset + 32 + 32;
    const overlapped = Buffer.from(built.bytes);
    overlapped.writeUInt32BE(0x02, overlapOffset);
    overlapped.writeUInt32BE(0, overlapOffset + 4);
    overlapped.writeUInt32BE(0, overlapOffset + 8);
    overlapped.writeUInt32BE(0, overlapOffset + 12);
    overlapped.fill(0, overlapOffset + 16, overlapOffset + 32);
    overlapped.write("b.txt", overlapOffset + 16, "ascii");
    recomputeHeaderChecksum(overlapped, overlapOffset, 32);
    overlapped.writeUInt32BE(
      ((overlapOffset & 0xfffffff0) | 0x02) >>> 0,
      aOffset,
    );
    recomputeHeaderChecksum(overlapped, aOffset, 32);
    recomputeSuperblockChecksum(overlapped, built.fullSize);

    const overlapRes = await parseRomfsImage(
      overlapped.length,
      bufferReader(overlapped),
    );
    expect(overlapRes.ok).toBe(true);
    if (!overlapRes.ok) return;
    expect(overlapRes.value.metadata.superblock_checksum.valid).toBe(true);
    expect(overlapRes.value.metadata.invalid_header_checksum_count).toBe(0);
    expect(overlapRes.value.entries.map((entry) => entry.path)).toEqual([
      "a.txt",
      "b.txt",
    ]);
    expect(overlapRes.value.complete).toBe(false);
    expect(overlapRes.value.limitations).toEqual([
      `1 visited romfs header or payload range(s), the first at offset ${String(overlapOffset)}, overlap bytes already claimed by another visited header or payload.`,
    ]);

    const reorderedBase = buildRomfsImage({
      includeRootDotEntries: false,
      entries: [
        {
          kind: "directory",
          name: "root",
          includeDotEntries: false,
          children: [
            { kind: "file", name: "first.txt", content: "first" },
            { kind: "file", name: "second.txt", content: "second" },
          ],
        },
      ],
    });
    const rootOffset = reorderedBase.headerOffsets.get("root")!;
    const firstOffset = reorderedBase.headerOffsets.get("root/first.txt")!;
    const secondOffset = reorderedBase.headerOffsets.get("root/second.txt")!;
    const reordered = Buffer.from(reorderedBase.bytes);
    reordered.writeUInt32BE(secondOffset >>> 0, rootOffset + 4);
    recomputeHeaderChecksum(reordered, rootOffset, 32);
    reordered.writeUInt32BE(
      ((firstOffset & 0xfffffff0) | 0x02) >>> 0,
      secondOffset,
    );
    recomputeHeaderChecksum(reordered, secondOffset, 32);
    reordered.writeUInt32BE(0x02, firstOffset);
    recomputeHeaderChecksum(reordered, firstOffset, 32);
    recomputeSuperblockChecksum(reordered, reorderedBase.fullSize);

    const reorderedRes = await parseRomfsImage(
      reordered.length,
      bufferReader(reordered),
    );
    expect(reorderedRes.ok).toBe(true);
    if (!reorderedRes.ok) return;
    expect(reorderedRes.value.entries.map((entry) => entry.path)).toEqual([
      "second.txt",
      "first.txt",
    ]);
    expect(reorderedRes.value.complete).toBe(true);
    expect(reorderedRes.value.limitations).toEqual([]);
  });

  it.each(["read", "checkpoint"] as const)(
    "preserves %s failures while verifying interior alignment padding",
    async (stage) => {
      const large = buildRomfsImage({
        includeRootDotEntries: false,
        entries: [
          { kind: "file", name: "big.bin", content: Buffer.alloc(2053, 0x41) },
        ],
      });
      const paddingOffset = large.headerOffsets.get("big.bin")! + 32 + 2053;
      const failure = new Error("Interior padding verification interrupted");
      let paddingRead = false;
      await expect(
        parseRomfsImage(large.bytes.length, {
          read: async (offset, length) => {
            if (offset === paddingOffset) {
              paddingRead = true;
              if (stage === "read") throw failure;
            }
            return Buffer.from(large.bytes.subarray(offset, offset + length));
          },
          checkpoint: async () => {
            if (stage === "checkpoint" && paddingRead) throw failure;
          },
        }),
      ).rejects.toBe(failure);
    },
  );
});
