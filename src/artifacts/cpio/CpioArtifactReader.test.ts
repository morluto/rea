import { buffer } from "node:stream/consumers";
import { gzipSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  cpioHeaderRefusal,
  parseCpioHeader,
  recognizeCpioPrefix,
} from "../../domain/cpioFormat.js";
import { DEFAULT_CPIO_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
  ArtifactTraversalOmission,
} from "../../resources/index.js";
import { CpioArtifactReader } from "./CpioArtifactReader.js";
import {
  cpioArchive,
  cpioMember,
  cpioTrailer,
  DIRECTORY,
  FIFO,
  gzipCpioArchive,
  INITRAMFS_MEMBERS,
  MICROCODE_MEMBERS,
  REGULAR,
  SYMLINK,
} from "./cpio.fixture.js";

const read = async (
  bytes: Buffer,
  options: {
    readonly expanded?: number;
    readonly limits?: Partial<typeof DEFAULT_CPIO_READER_LIMITS>;
  } = {},
) => {
  const reader = new CpioArtifactReader(
    await createTestTempFile("rea-cpio-", "archive.cpio", bytes),
    undefined,
    options.expanded,
    { ...DEFAULT_CPIO_READER_LIMITS, ...options.limits },
  );
  const coverage: ArtifactReaderTraversal[] = [];
  const omissions: ArtifactTraversalOmission[] = [];
  const entries: ArtifactEntry[] = [];
  const contents = new Map<string, string>();
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
      onOmission: (value) => omissions.push(value),
    }))
      entries.push(entry);
    for (const entry of entries)
      if (entry.kind === "file")
        contents.set(
          entry.path,
          (await buffer(await reader.open(entry))).toString("utf8"),
        );
    return {
      entries,
      coverage,
      omissions,
      contents,
      metadata: reader.formatMetadata(),
    };
  } finally {
    await reader.close();
  }
};

const shape = (entries: readonly ArtifactEntry[]) =>
  entries.map(({ path, kind, executable, declaredSize, linkTarget }) => ({
    path,
    kind,
    executable,
    declaredSize,
    link: linkTarget?.text,
  }));

describe("cpio recognition", () => {
  it("claims newc, crc, odc and gzip-wrapped cpio but not plain gzip", () => {
    expect(recognizeCpioPrefix(cpioArchive(INITRAMFS_MEMBERS))).toBe("none");
    expect(recognizeCpioPrefix(cpioArchive(INITRAMFS_MEMBERS, "crc"))).toBe(
      "none",
    );
    expect(recognizeCpioPrefix(cpioArchive(INITRAMFS_MEMBERS, "odc"))).toBe(
      "none",
    );
    expect(recognizeCpioPrefix(gzipCpioArchive(INITRAMFS_MEMBERS))).toBe(
      "gzip",
    );
    expect(
      recognizeCpioPrefix(gzipSync(Buffer.alloc(2048, 7))),
    ).toBeUndefined();
  });

  it("refuses a first header with the magic but malformed fields", () => {
    const bytes = cpioArchive(INITRAMFS_MEMBERS);
    bytes.write("Z", 10, "latin1");
    expect(recognizeCpioPrefix(bytes)).toBeUndefined();
    expect(cpioHeaderRefusal(bytes)).toBe(
      "cpio first newc header field inode is not hexadecimal",
    );
  });

  it("reads odc's single dev and rdev fields into the minor numbers", () => {
    const parsed = parseCpioHeader(cpioMember("odc", { name: "a", data: "x" }));
    expect(parsed).toMatchObject({
      state: "header",
      header: { dialect: "odc", devMajor: 0, devMinor: 0o777, checksum: null },
    });
  });
});

describe.each([
  ["newc", (m: typeof INITRAMFS_MEMBERS) => cpioArchive(m, "newc"), "none"],
  ["crc", (m: typeof INITRAMFS_MEMBERS) => cpioArchive(m, "crc"), "none"],
  ["odc", (m: typeof INITRAMFS_MEMBERS) => cpioArchive(m, "odc"), "none"],
  ["gzip newc", (m: typeof INITRAMFS_MEMBERS) => gzipCpioArchive(m), "gzip"],
] as const)("%s cpio inventory", (_name, build, compression) => {
  it("lists members, link targets and data, omitting devices", async () => {
    const result = await read(build(INITRAMFS_MEMBERS));
    expect(shape(result.entries)).toEqual([
      {
        path: "bin",
        kind: "directory",
        executable: false,
        declaredSize: null,
        link: undefined,
      },
      {
        path: "bin/busybox",
        kind: "file",
        executable: true,
        declaredSize: 15,
        link: undefined,
      },
      {
        path: "init",
        kind: "file",
        executable: true,
        declaredSize: 23,
        link: undefined,
      },
      {
        path: "bin/sh",
        kind: "symlink",
        executable: false,
        declaredSize: null,
        link: "busybox",
      },
    ]);
    expect(result.omissions).toEqual([
      { path: "dev/console", kind: "character-device" },
    ]);
    expect(result.contents.get("init")).toBe("#!/bin/sh\nexec /bin/sh\n");
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.metadata).toMatchObject({
      kind: "cpio",
      member_count: 4,
      segments: [
        {
          offset: 0,
          compression,
          archives: 1,
          member_count: 4,
          end_state: "trailer",
        },
      ],
      trailing_nonzero_bytes: 0,
      checksum_mismatches: 0,
    });
  });
});

describe("cpio archive edge cases", () => {
  it("walks a stored microcode archive and the gzip archive after it", async () => {
    const bytes = Buffer.concat([
      cpioArchive(MICROCODE_MEMBERS),
      gzipCpioArchive(INITRAMFS_MEMBERS),
    ]);
    const result = await read(bytes);
    expect(result.metadata?.segments).toMatchObject([
      { offset: 0, compression: "none", member_count: 4 },
      {
        offset: cpioArchive(MICROCODE_MEMBERS).length,
        compression: "gzip",
        member_count: 4,
      },
    ]);
    expect(result.contents.get("kernel/x86/microcode/GenuineIntel.bin")).toBe(
      "microcode-not-really",
    );
    expect(result.contents.get("init")).toBe("#!/bin/sh\nexec /bin/sh\n");
    // Gzip segment offsets are positions in its decompressed stream.
    expect(
      result.entries.find((entry) => entry.path === "init")?.byteOffset,
    ).toBeNull();
    expect(
      result.entries.find(
        (entry) => entry.path === "kernel/x86/microcode/GenuineIntel.bin",
      )?.byteOffset,
    ).not.toBeNull();
  });

  it("continues into a second archive of the same stream", async () => {
    const result = await read(
      Buffer.concat([
        cpioArchive([{ name: "a", data: "1" }], "newc"),
        cpioArchive([{ name: "b", data: "2" }], "odc"),
      ]),
    );
    expect([...result.contents]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
    expect(result.metadata?.segments).toMatchObject([
      { archives: 2, dialects: ["newc", "odc"] },
    ]);
  });

  it("names a zstd segment it does not read and keeps unknown coverage", async () => {
    const zstd = Buffer.concat([
      Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
      Buffer.alloc(32, 1),
    ]);
    const microcode = cpioArchive(MICROCODE_MEMBERS);
    const result = await read(Buffer.concat([microcode, zstd]));
    expect(result.coverage[0]?.status).toBe("unknown");
    expect(result.coverage[0]?.limitations).toContainEqual(
      `A zstd-compressed segment starts at file offset ${String(microcode.length)}; REA does not decompress zstd, so its archive was not inventoried.`,
    );
  });

  it("reports data after the trailer that is not an archive", async () => {
    const result = await read(
      Buffer.concat([cpioArchive(MICROCODE_MEMBERS), Buffer.from("junk")]),
    );
    expect(result.metadata?.trailing_nonzero_bytes).toBe(4);
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("keeps a newc hard link's data with the member that stores it", async () => {
    const result = await read(
      cpioArchive([
        { name: "etc", mode: DIRECTORY | 0o755 },
        { name: "etc/hostname", inode: 9, nlink: 2 },
        { name: "etc/hostname.link", data: "hello\n", inode: 9, nlink: 2 },
        { name: "empty", inode: 10, nlink: 1 },
      ]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "etc",
      "etc/hostname.link",
      "empty",
    ]);
    expect(result.omissions).toEqual([
      { path: "etc/hostname", kind: "unsupported" },
    ]);
    expect(result.metadata?.segments[0]?.member_count).toBe(3);
  });

  it("verifies crc checksums for regular files only", async () => {
    const result = await read(
      cpioArchive(
        [
          { name: "good", data: "abc" },
          { name: "bad", data: "abc", checksum: 1 },
          { name: "link", data: "good", mode: SYMLINK | 0o777, checksum: 0 },
        ],
        "crc",
      ),
    );
    expect(result.metadata?.checksum_mismatches).toBe(1);
    const bad = result.entries.find((entry) => entry.path === "bad");
    expect(bad?.limitations).toEqual([
      'cpio crc checksum 1 declared for "bad" does not match the data\'s sum 294.',
    ]);
    expect(bad?.formatMetadata).toMatchObject({
      declared_checksum: 1,
      computed_checksum: 294,
    });
    expect(
      result.entries.find((entry) => entry.path === "link")?.formatMetadata,
    ).toMatchObject({ declared_checksum: 0, computed_checksum: null });
  });

  it("omits FIFOs and keeps a leading ./ in source_path", async () => {
    const result = await read(
      cpioArchive([
        { name: "./run", mode: DIRECTORY | 0o755 },
        { name: "./run/fifo", mode: FIFO | 0o600 },
        { name: "./run/file", data: "x", mode: REGULAR | 0o600 },
      ]),
    );
    expect(result.omissions).toEqual([{ path: "run/fifo", kind: "fifo" }]);
    expect(
      result.entries.map(({ path, sourcePath }) => ({ path, sourcePath })),
    ).toEqual([
      { path: "run", sourcePath: "./run" },
      { path: "run/file", sourcePath: "./run/file" },
    ]);
  });

  it("stops at a corrupt later header and keeps the members before it", async () => {
    const first = cpioMember("newc", { name: "a", data: "1" });
    const second = cpioMember("newc", { name: "b", data: "2" }, 2);
    second.write("Q", 20, "latin1");
    const result = await read(
      Buffer.concat([first, second, cpioTrailer("newc")]),
    );
    expect(result.entries.map((entry) => entry.path)).toEqual(["a"]);
    expect(result.metadata?.segments[0]).toMatchObject({
      end_state: "malformed",
      end_offset: first.length,
    });
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("drops a member whose data the file does not hold", async () => {
    const bytes = cpioMember("newc", { name: "big", data: "x", size: 4096 });
    const result = await read(bytes);
    expect(result.entries).toEqual([]);
    expect(result.metadata?.segments[0]?.end_state).toBe("truncated");
  });

  it("reports an archive without a trailer as eof", async () => {
    const result = await read(cpioMember("newc", { name: "a", data: "1" }));
    expect(result.entries.map((entry) => entry.path)).toEqual(["a"]);
    expect(result.metadata?.segments[0]?.end_state).toBe("eof");
    expect(result.coverage[0]?.status).toBe("unknown");
  });

  it("refuses a first header that is not cpio", async () => {
    const bytes = cpioArchive(INITRAMFS_MEMBERS);
    bytes.write("Z", 10, "latin1");
    await expect(read(bytes)).rejects.toMatchObject({
      parseFailure: { kind: "malformed", format: "cpio", offset: 0 },
    });
  });

  it("bounds a declared name by artifact_limits.cpio.name_bytes", async () => {
    await expect(
      read(cpioArchive([{ name: "a".repeat(64) }]), {
        limits: { name_bytes: 16 },
      }),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.cpio.name_bytes" },
    });
  });

  it("charges gzip expansion to artifact_limits.expanded_bytes", async () => {
    await expect(
      read(gzipCpioArchive(INITRAMFS_MEMBERS), { expanded: 64 }),
    ).rejects.toMatchObject({
      reason: "limit",
      readerLimit: { parameter: "artifact_limits.expanded_bytes" },
    });
  });
});
