import { createHash } from "node:crypto";
import {
  collectEntries as list,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import {
  buildGodotPck,
  buildGodotPck1,
  buildAliasedGodotPck,
  embedGodotPck,
  pckU32,
  pckU64,
  type GodotPckMember,
} from "../../tests/fixtures/godotPck.js";
import {
  appendFile,
  mkdir,
  writeFile,
  readFile,
  lstat,
} from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { once } from "node:events";

import { describe, expect, it, vi } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { elf } from "../domain/binaryTarget.fixture.js";
import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { renameOpenParent } from "../../tests/fixtures/renameOpenParent.js";
import { openRegularFile } from "../filesystem/RegularFile.js";

import {
  ArtifactReaderFailure,
  type ArtifactReaderTraversal,
} from "../resources/ArtifactReader.js";
import { ArtifactEmbeddedFormatProbes } from "./ArtifactEmbeddedFormatProbes.js";
import { GodotPckArtifactReader } from "./GodotPckArtifactReader.js";
import { locateGodotPck } from "./GodotPckLocation.js";
import { DEFAULT_GODOT_READER_LIMITS } from "../domain/artifactReaderLimits.js";

const writePck = async (bytes: Buffer): Promise<string> => {
  const path = join(await createTestTempDirectory("rea-godot-pck-"), "game");
  await writeFile(path, bytes);
  return path;
};

const withReader = async <T>(
  bytes: Buffer,
  use: (reader: GodotPckArtifactReader) => Promise<T>,
): Promise<T> => {
  const reader = closedAfterTest(
    new GodotPckArtifactReader(await writePck(bytes)),
  );
  return await use(reader);
};

const members: readonly GodotPckMember[] = [
  { path: "res://scenes/main.gd", data: "extends Node\n" },
  { path: "project.binary", data: "" },
  { path: "data/é.json", data: '{"session":"Session1"}' },
];

it("reports an incomplete read inside a measured PCK source", async () => {
  const source = {
    size: 12,
    readRange: async () => Buffer.from("GDP"),
  };
  await expect(locateGodotPck(source)).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});

it.each([
  { sizes: [5, 7, 13], total: 25 },
  { sizes: [13, 7, 5], total: 25 },
  { sizes: [5, 7, 0], total: 12 },
])(
  "reports the complete declared PCK size for $sizes before emitting entries",
  async ({ sizes, total }) => {
    const path = await writePck(
      buildGodotPck(4, [
        ...sizes.map((size, i) => ({
          path: String(i),
          data: Buffer.alloc(size),
        })),
        { path: "omitted", data: "", flags: 2 },
        { path: "encrypted", data: "sealed", flags: 1 },
      ]),
    );
    for (const limit of [10, total - 1, total]) {
      const reader = new GodotPckArtifactReader(
        path,
        undefined,
        undefined,
        limit,
      );
      try {
        if (limit === total) {
          expect(await list(reader)).toHaveLength(sizes.length + 1);
          continue;
        }
        await expect(
          reader.entries()[Symbol.asyncIterator]().next(),
        ).rejects.toMatchObject({
          reason: "limit",
          readerLimit: {
            parameter: "artifact_limits.expanded_bytes",
            effective_value: limit,
            required_value: total,
          },
        });
      } finally {
        await reader.close();
      }
    }
  },
);

it("rejects an invalid later PCK range before suggesting an expansion budget", async () => {
  const path = await writePck(
    buildGodotPck(4, [
      { path: "first", data: "first" },
      { path: "invalid", data: "", size: 1_000_000n },
    ]),
  );
  const reader = closedAfterTest(
    new GodotPckArtifactReader(path, undefined, undefined, 1),
  );
  await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
});

it("recovers the same PCK directory after raising encoded metadata admission", async () => {
  const bytes = buildGodotPck(4, [{ path: "a", data: "extends Node\n" }]);
  const path = await writePck(bytes);
  const refused = new GodotPckArtifactReader(path, undefined, {
    ...DEFAULT_GODOT_READER_LIMITS,
    directory_bytes: 320,
  });
  try {
    await expect(list(refused)).rejects.toMatchObject({
      reason: "limit",
      boundary: "memory",
      readerLimit: {
        parameter: "artifact_limits.godot.directory_bytes",
        effective_value: 320,
      },
    });
  } finally {
    await refused.close();
  }
  const recovered = closedAfterTest(
    new GodotPckArtifactReader(path, undefined, {
      ...DEFAULT_GODOT_READER_LIMITS,
      directory_bytes: 4096,
    }),
  );
  const entries = await list(recovered);
  expect(entries).toMatchObject([{ path: "a", declaredSize: 13 }]);
  expect(await text(await recovered.open(entries[0]!))).toBe("extends Node\n");
});

it("reads a member offset that crosses the directory read window", async () => {
  const path = "a".repeat(64 * 1024 - 12) + ".txt";
  const pack = buildGodotPck(4, [
    { path, data: "one" },
    { path: "next.txt", data: "next" },
  ]);
  await withReader(pack, async (reader) => {
    const entries = await list(reader);
    expect(entries).toMatchObject([
      { path, byteOffset: 104, declaredSize: 3 },
      { path: "next.txt", byteOffset: 107, declaredSize: 4 },
    ]);
    expect(await text(await reader.open(entries[0]!))).toBe("one");
    expect(await text(await reader.open(entries[1]!))).toBe("next");
  });
});

it("refuses a fully framed path over the remaining metadata budget", async () => {
  const path = await writePck(
    buildGodotPck(2, [
      { path: "a", data: "" },
      { path: "b".repeat(64), data: "" },
    ]),
  );
  const reader = closedAfterTest(
    new GodotPckArtifactReader(path, undefined, {
      ...DEFAULT_GODOT_READER_LIMITS,
      directory_bytes: 1400,
    }),
  );
  await expect(list(reader)).rejects.toMatchObject({
    reason: "limit",
    boundary: "memory",
    readerLimit: {
      parameter: "artifact_limits.godot.directory_bytes",
      effective_value: 1400,
    },
  });
});

it("counts partial overlaps once when the directory repeats physical extents", async () => {
  const md5 = Buffer.alloc(16);
  const pack = buildGodotPck(4, [
    { path: "whole.txt", data: "abcdefgh", md5 },
    { path: "inside.txt", data: "", offset: 2n, size: 4n, md5 },
    { path: "alias.txt", data: "", offset: 0n, size: 8n, md5 },
    { path: "prefix.txt", data: "", offset: 0n, size: 4n, md5 },
    { path: "alias-prefix.txt", data: "", offset: 0n, size: 4n, md5 },
  ]);
  await withReader(pack, async (reader) => {
    const { entries, coverage } = await collectEntriesWithCoverage(reader);
    expect(
      entries.map(({ byteOffset, declaredSize }) => [byteOffset, declaredSize]),
    ).toEqual([
      [104, 8],
      [106, 4],
      [104, 8],
      [104, 4],
      [104, 4],
    ]);
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "2 Godot PCK member extent(s) overlap another member extent; those claims were not used to establish complete coverage.",
        ],
      },
    ]);
  });
});

it("applies selected aggregate work before yielding Godot members", async () => {
  const path = await writePck(
    buildGodotPck(4, [{ path: "res://main.gd", data: "extends Node\n" }]),
  );
  const refused = new GodotPckArtifactReader(
    path,
    undefined,
    DEFAULT_GODOT_READER_LIMITS,
    12,
  );
  try {
    await expect(list(refused)).rejects.toMatchObject({
      reason: "limit",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 12,
        required_value: 13,
      },
    });
  } finally {
    await refused.close();
  }
  const recovered = closedAfterTest(
    new GodotPckArtifactReader(
      path,
      undefined,
      DEFAULT_GODOT_READER_LIMITS,
      13,
    ),
  );
  expect(await list(recovered)).toMatchObject([
    { path: "main.gd", declaredSize: 13 },
  ]);
});

const declaredEntry = (index: number) => ({
  sourcePath: members[index]?.path,
  declaredIntegrity: {
    algorithm: "md5",
    digest: createHash("md5")
      .update(members[index]?.data ?? "")
      .digest("hex"),
  },
  formatMetadata: { index, source_path: members[index]?.path, flags: 0 },
});

describe("native carriers ending in a Godot trailer", () => {
  const carrier = elf(2, 1, 62);

  it.each([
    ["another marker", Buffer.from("12345678ABCD")],
    ["an impossible length", Buffer.from("12345678GDPC")],
    [
      "bytes without a pack header",
      Buffer.concat([Buffer.from("notpack!"), pckU64(8), Buffer.from("GDPC")]),
    ],
  ])("keeps the native inventory for %s", async (_name, trailer) => {
    const inventory = await scanCanonicalArtifactInventory(
      await writePck(Buffer.concat([carrier, trailer])),
    );
    expect(inventory.manifest.root_format).toBe("elf");
    expect(inventory.occurrences).toHaveLength(1);
  });

  it("refuses an unsupported version once the trailer points at a pack", async () => {
    const pack = buildGodotPck(4, members);
    pack.writeUInt32LE(5, 4);
    await expect(
      scanCanonicalArtifactInventory(
        await writePck(
          Buffer.concat([
            carrier,
            pack,
            pckU64(pack.length),
            Buffer.from("GDPC"),
          ]),
        ),
      ),
    ).rejects.toMatchObject({
      reason: "unavailable",
      message: expect.stringContaining("Godot PCK format 5 is unsupported"),
    });
  });
});

describe("GodotPckArtifactReader format 1", () => {
  it.each([false, true])(
    "reads Godot 3 format 1 directory and absolute member offsets (embedded=%s)",
    async (embedded) => {
      const carrier = embedded
        ? Buffer.from("old Godot engine")
        : Buffer.alloc(0);
      const pack = buildGodotPck1(members, { carrierBytes: carrier.length });
      const bytes = embedded
        ? Buffer.concat([
            carrier,
            pack,
            pckU64(pack.length),
            Buffer.from("GDPC"),
          ])
        : pack;
      await withReader(bytes, async (reader) => {
        const entries = await list(reader);
        expect(entries.map(({ sourcePath }) => sourcePath)).toEqual(
          members.map(({ path }) => path),
        );
        expect(entries.map(({ path }) => path)).toEqual([
          "scenes/main.gd",
          "project.binary",
          "data/é.json",
        ]);
        expect(reader.formatMetadata()).toMatchObject({
          format_version: 1,
          engine_major: 3,
          engine_minor: 5,
          embedded,
          pack_start: carrier.length,
          directory_start: carrier.length + 84,
          file_base: 0,
          pack_flags: 0,
          declared_file_count: members.length,
        });
        for (const [index, entry] of entries.entries()) {
          expect(entry.encrypted).toBe(false);
          expect(entry).toMatchObject(declaredEntry(index));
          expect(await text(await reader.open(entry))).toBe(
            members[index]?.data,
          );
        }
      });
    },
  );

  it("keeps a valid empty Godot 3 format 1 inventory complete", async () => {
    await withReader(buildGodotPck1([]), async (reader) => {
      const coverage: ArtifactReaderTraversal[] = [];
      expect(
        await list(reader, { onCoverage: (facts) => coverage.push(facts) }),
      ).toEqual([]);
      expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
      expect(reader.formatMetadata()).toMatchObject({
        format_version: 1,
        directory_status: "available",
        declared_file_count: 0,
      });
    });
  });

  it("downgrades coverage when in-pack bytes belong to no listed member", async () => {
    for (const [version, gap] of [2, 3, 4].flatMap((format) =>
      [16, 96].map((bytes) => [format as 2 | 3 | 4, bytes] as const),
    )) {
      await withReader(
        buildGodotPck(
          version,
          [{ path: "res://main.gdc", data: "extends Node\n" }],
          { dataGap: gap },
        ),
        async (reader) => {
          const coverage: ArtifactReaderTraversal[] = [];
          const entries = await list(reader, {
            onCoverage: (facts) => coverage.push(facts),
          });
          expect(entries).toHaveLength(1);
          expect(coverage).toHaveLength(1);
          expect(coverage[0]?.status).toBe("unknown");
          expect(coverage[0]?.limitations.join(" ")).toContain(
            `does not account for ${String(gap)} byte(s) in 1 range(s) inside the pack`,
          );
          expect(coverage[0]?.limitations.join(" ")).toContain(
            "members it does not list may exist there",
          );
          expect(await text(await reader.open(entries[0]!))).toBe(
            "extends Node\n",
          );
        },
      );
    }
  });

  it.each([0, 0x41])(
    "checks embedded footer padding containing byte %i",
    async (fill) => {
      const pack = buildGodotPck(3, [
        { path: "x.gd", data: "0123456789ABCDEF" },
      ]);
      const header = pack.subarray(0, 104);
      header.writeBigUInt64LE(112n, 24);
      header.writeBigUInt64LE(128n, 32);
      const aligned = Buffer.concat([
        header,
        Buffer.alloc(8),
        pack.subarray(104),
      ]);
      const tail = Buffer.alloc((aligned.length + 12) % 8, fill);
      const embedded = Buffer.concat([
        Buffer.alloc(64),
        aligned,
        tail,
        pckU64(aligned.length + tail.length),
        Buffer.from("GDPC"),
      ]);
      await withReader(embedded, async (reader) => {
        const { coverage } = await collectEntriesWithCoverage(reader);
        if (fill === 0) {
          expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
        } else {
          expect(coverage[0]?.status).toBe("unknown");
          expect(coverage[0]?.limitations[0]).toContain(
            "4 byte(s) in 1 range(s) inside the pack, first at offset 240",
          );
        }
      });
    },
  );

  it.each([
    [0x00, 0x00, 0, 0, 0],
    [0xaa, 0x00, 11, 1, 149],
    [0x00, 0xbb, 12, 1, 164],
    [0xaa, 0xbb, 23, 2, 149],
  ] as const)(
    "checks 1..15 byte alignment gap (%i) and tail (%i) contents",
    async (gapFill, tailFill, expectedBytes, expectedRanges, firstOffset) => {
      const header = Buffer.alloc(96);
      header.write("GDPC", 0, "ascii");
      header.writeUInt32LE(2, 4);
      header.writeUInt32LE(4, 8);
      const name = Buffer.from("res://ab\0", "utf8");
      const dir = Buffer.alloc(4 + 4 + name.length + 8 + 8 + 16 + 4);
      dir.writeUInt32LE(1, 0);
      dir.writeUInt32LE(name.length, 4);
      name.copy(dir, 8);
      let cursor = 8 + name.length;
      dir.writeBigUInt64LE(160n, cursor);
      cursor += 8;
      dir.writeBigUInt64LE(4n, cursor);
      const gap = Buffer.alloc(160 - (header.length + dir.length), gapFill);
      const memberData = Buffer.from("DATA", "ascii");
      const tail = Buffer.alloc(12, tailFill);
      await withReader(
        Buffer.concat([header, dir, gap, memberData, tail]),
        async (reader) => {
          const { coverage } = await collectEntriesWithCoverage(reader);
          if (expectedRanges === 0) {
            expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
          } else {
            expect(coverage[0]?.status).toBe("unknown");
            expect(coverage[0]?.limitations[0]).toContain(
              `does not account for ${String(expectedBytes)} byte(s) in ${String(expectedRanges)} range(s) inside the pack, first at offset ${String(firstOffset)}`,
            );
          }
        },
      );
    },
  );

  it("keeps complete coverage when members account for every in-pack byte", async () => {
    await withReader(
      buildGodotPck(2, [
        { path: "res://main.gdc", data: "extends Node\n" },
        { path: "res://other.gdc", data: "extends Node2\n" },
      ]),
      async (reader) => {
        const coverage: ArtifactReaderTraversal[] = [];
        await list(reader, { onCoverage: (facts) => coverage.push(facts) });
        expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
      },
    );
  });

  it.each([
    [
      "zero-offset removal",
      { path: "gone.gd", data: "", offset: 0n },
      "unavailable",
    ],
    [
      "out-of-pack data",
      { path: "bad.bin", data: "x", offset: 1n << 40n },
      "malformed",
    ],
    [
      "oversized data",
      { path: "bad.bin", data: "x", size: 1n << 40n },
      "malformed",
    ],
  ] as const)("refuses Godot 3 format 1 %s", async (_, member, reason) => {
    await withReader(buildGodotPck1([member]), async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason });
    });
  });

  it("rejects a truncated Godot 3 format 1 directory", async () => {
    const pack = buildGodotPck1([{ path: "a.gd", data: "x" }]);
    await withReader(pack.subarray(0, 110), async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });
});

describe("GodotPckArtifactReader", () => {
  it.each([
    ["format 4 standalone", buildGodotPck(4, members), false],
    ["format 4 embedded", embedGodotPck(buildGodotPck(4, members)), true],
    ["format 3 standalone", buildGodotPck(3, members), false],
    ["format 2 standalone", buildGodotPck(2, members), false],
    ["format 3 embedded", embedGodotPck(buildGodotPck(3, members)), true],
    [
      "format 2 embedded with relative file base",
      embedGodotPck(buildGodotPck(2, members, { packFlags: 2 })),
      true,
    ],
  ])(
    "lists and reads every member of a %s pack",
    async (_, bytes, embedded) => {
      await withReader(bytes, async (reader) => {
        const entries = await list(reader);
        expect(entries.map(({ path }) => path)).toEqual([
          "scenes/main.gd",
          "project.binary",
          "data/é.json",
        ]);
        expect(entries.map(({ sourcePath }) => sourcePath)).toEqual(
          members.map(({ path }) => path),
        );
        expect(reader.formatMetadata()).toMatchObject({
          embedded,
          engine_major: 4,
          engine_minor: 6,
          engine_patch: 1,
          declared_file_count: 3,
        });
        const contents = await Promise.all(
          entries.map(async (entry) => text(await reader.open(entry))),
        );
        expect(contents).toEqual(members.map(({ data }) => data));
        expect(entries).toMatchObject(
          members.map((_member, index) => declaredEntry(index)),
        );
        expect(entries[1]?.limitations).toEqual([]);
      });
    },
  );

  it("reports encrypted members without reading them", async () => {
    const bytes = buildGodotPck(3, [
      { path: "secret.gd", data: Buffer.alloc(48), size: 1n, flags: 1 },
    ]);
    await withReader(bytes, async (reader) => {
      const {
        entries: [entry],
        coverage,
      } = await collectEntriesWithCoverage(reader);
      if (entry === undefined) throw new Error("expected one entry");
      expect(entry.encrypted).toBe(true);
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            expect.stringContaining(
              "encrypted member records do not declare their stored sizes",
            ),
          ],
        },
      ]);
      await expect(reader.open(entry)).rejects.toMatchObject({
        reason: "unavailable",
      });
    });
  });

  it("reports a changed carrier before refusing an encrypted member", async () => {
    const path = await writePck(
      buildGodotPck(3, [{ path: "secret.gd", data: "x", flags: 1 }]),
    );
    const reader = closedAfterTest(new GodotPckArtifactReader(path));
    const [entry] = await list(reader);
    if (entry === undefined) throw new Error("expected one entry");
    await appendFile(path, "changed");
    await expect(reader.open(entry)).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "container-identity",
    });
  });

  it.each([
    ["encrypted", 3],
    ["sparse-bundle", 6],
  ] as const)(
    "preserves %s header facts with unknown directory coverage",
    async (status, flags) => {
      await withReader(
        buildGodotPck(4, members, { packFlags: flags }),
        async (reader) => {
          const { entries, coverage } =
            await collectEntriesWithCoverage(reader);
          expect(entries).toEqual([]);
          expect(reader.formatMetadata()).toMatchObject({
            directory_status: status,
            declared_file_count: 3,
            format_version: 4,
          });
          expect(coverage).toEqual([
            { status: "unknown", limitations: [expect.any(String)] },
          ]);
        },
      );
      const flagged = buildGodotPck(4, members, { packFlags: flags });
      flagged[40] = 1;
      flagged[103] = 2;
      const { entries, coverage } = await withReader(
        flagged,
        collectEntriesWithCoverage,
      );
      expect(entries).toEqual([]);
      expect(coverage).toEqual([
        {
          status: "unknown",
          limitations: [
            expect.stringContaining(status),
            expect.stringContaining(
              "2 nonzero byte(s) in the reserved Godot PCK header words, the first at offset 40",
            ),
          ],
        },
      ]);
    },
  );

  it("admits a bounded virtual path independently of the host PATH_MAX", async () => {
    const path = "a".repeat(4097);
    await withReader(buildGodotPck(4, [{ path, data: "" }]), async (reader) => {
      expect((await list(reader))[0]?.path).toBe(path);
    });
  });

  it("reports an oversized path that cannot fit in the pack as truncated", async () => {
    const bytes = buildGodotPck(2, members);
    bytes.writeUInt32LE(0xffff_ffff, 100);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: { kind: "truncated", format: "godot-pck" },
        message: expect.stringContaining("Godot PCK is truncated:"),
      });
    });
  });

  it.each([2, 3, 4] as const)(
    "keeps stored files on both sides of a format %s patch removal record",
    async (version) => {
      const patch = buildGodotPck(version, [
        { path: "first.gd", data: "one" },
        { path: "gone.gd", data: "", flags: 2 },
        { path: "last.gd", data: "two" },
      ]);
      await withReader(patch, async (reader) => {
        const coverage: ArtifactReaderTraversal[] = [];
        const entries = await list(reader, {
          onCoverage: (facts) => coverage.push(facts),
        });
        expect(entries.map((entry) => entry.path)).toEqual([
          "first.gd",
          "last.gd",
        ]);
        expect(await text(await reader.open(entries[1]!))).toBe("two");
        expect(coverage).toEqual([
          {
            status: "unknown",
            limitations: [expect.stringContaining("1 Godot PCK patch removal")],
          },
        ]);
        expect(reader.formatMetadata()).toMatchObject({
          declared_file_count: 3,
        });
      });
    },
  );

  it.each([2, 3, 4] as const)(
    "lists the stored delta of a format %s patch beside its whole files",
    async (version) => {
      const delta = "GDDL stored delta";
      const patch = buildGodotPck(version, [
        { path: "whole.gd", data: "one" },
        { path: "changed.gd", data: delta, flags: 4 },
        { path: "secret.gd", data: Buffer.alloc(48), size: 1n, flags: 5 },
        { path: "unsummed.gd", data: "x", md5: Buffer.alloc(16), flags: 4 },
        { path: "gone.gd", data: "", flags: 6 },
      ]);
      await withReader(patch, async (reader) => {
        const {
          entries: [whole, changed, secret, unsummed, ...rest],
          coverage,
        } = await collectEntriesWithCoverage(reader);
        expect(rest).toEqual([]);
        expect(whole).toMatchObject({ path: "whole.gd", limitations: [] });
        expect(changed).toMatchObject({
          path: "changed.gd",
          encrypted: false,
          declaredSize: delta.length,
          declaredIntegrity: { algorithm: "md5" },
          formatMetadata: { flags: 4 },
          limitations: [expect.stringContaining("not the finished file")],
        });
        expect(await text(await reader.open(changed!))).toBe(delta);
        expect(secret).toMatchObject({
          path: "secret.gd",
          encrypted: true,
          limitations: [expect.stringContaining("not the finished file")],
        });
        expect(unsummed).toMatchObject({
          path: "unsummed.gd",
          declaredIntegrity: null,
          limitations: [
            expect.stringContaining("all-zero MD5"),
            expect.stringContaining("not the finished file"),
          ],
        });
        expect(coverage).toMatchObject([
          {
            status: "unknown",
            limitations: expect.arrayContaining([
              expect.stringContaining("1 Godot PCK patch removal"),
              expect.stringContaining("3 Godot PCK member(s) store delta"),
            ]),
          },
        ]);
      });
    },
  );

  it("keeps coverage complete when a patch only adds deltas", async () => {
    const patch = buildGodotPck(3, [
      { path: "changed.gd", data: "GDDL", flags: 4 },
    ]);
    await withReader(patch, async (reader) => {
      const { coverage } = await collectEntriesWithCoverage(reader);
      expect(coverage).toEqual([
        {
          status: "complete",
          limitations: [
            expect.stringContaining("1 Godot PCK member(s) store delta"),
          ],
        },
      ]);
    });
  });

  it.each([
    [
      "unknown member flags",
      buildGodotPck(3, [{ path: "gone.gd", data: "", flags: 8 }]),
      "unavailable",
    ],
    [
      "a member count that cannot fit",
      buildGodotPck(3, members, { fileCount: 0xffff_ffff }),
      "malformed",
    ],
    [
      "member data beyond the pack",
      buildGodotPck(3, [{ path: "big.bin", data: "x", size: 1n << 40n }]),
      "malformed",
    ],
    [
      "an unknown format 5 pack",
      Buffer.concat([Buffer.from("GDPC"), pckU32(5), Buffer.alloc(120)]),
      "unavailable",
    ],
    [
      "bytes without a pack",
      Buffer.from("not a godot pack at all"),
      "malformed",
    ],
    [
      "a trailer pointing outside the file",
      Buffer.concat([
        Buffer.from("engine"),
        pckU64(1n << 40n),
        Buffer.from("GDPC"),
      ]),
      "malformed",
    ],
  ])("refuses %s", async (_, bytes, reason) => {
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason });
    });
  });

  it.each([
    [1, 4, 84],
    [1, 7, 84],
    [1, 8, 84],
    [1, 39, 84],
    [1, 40, 84],
    [1, 83, 84],
    [2, 40, 96],
    [2, 95, 96],
    [3, 40, 104],
    [3, 103, 104],
    [4, 40, 104],
    [4, 88, 104],
    [4, 103, 104],
  ] as const)(
    "reports a format %i header cut at offset %i as truncated",
    async (version, cutAt, requiredBytes) => {
      const pack =
        version === 1
          ? buildGodotPck1([{ path: "a.gd", data: "x" }])
          : buildGodotPck(version, [{ path: "a.gd", data: "x" }]);
      const bytes = pack.subarray(0, cutAt);
      await withReader(bytes, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "truncated",
          parseFailure: {
            kind: "truncated",
            format: "godot-pck",
            offset: 0,
            field: "header",
            extent: {
              availableBytes: bytes.length,
              requiredBytes,
            },
          },
        });
      });
    },
  );

  it.each([3, 4] as const)(
    "reports a format %i pack cut before its directory as truncated",
    async (version) => {
      const pack = buildGodotPck(version, [{ path: "a.gd", data: "x" }]);
      const bytes = pack.subarray(0, 104);
      await withReader(bytes, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "truncated",
          parseFailure: {
            kind: "truncated",
            format: "godot-pck",
            offset: 0,
            field: "directory",
            extent: { availableBytes: 104, requiredBytes: 105 },
          },
        });
      });
    },
  );

  it("reports a cut before the padded data and directory of an aligned pack", async () => {
    const pack = buildGodotPck(4, [{ path: "a.gd", data: "x" }]);
    const header = pack.subarray(0, 104);
    header.writeBigUInt64LE(112n, 24);
    header.writeBigUInt64LE(128n, 32);
    await withReader(header, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "truncated",
        parseFailure: {
          kind: "truncated",
          field: "directory",
          extent: { availableBytes: 104, requiredBytes: 128 },
        },
      });
    });
  });

  it.each([
    ["invalid UTF-8", Buffer.of(0xff)],
    ["empty path", Buffer.alloc(0)],
    ["embedded NUL", Buffer.from("x\0y")],
    ["empty resource path", Buffer.from("res://./")],
  ] as const)(
    "locates a second member with %s in the carrier",
    async (_, malformed) => {
      const target = "res://xy";
      const carrier = embedGodotPck(
        buildGodotPck(4, [
          { path: "first.gd", data: "one" },
          { path: target, data: "two" },
        ]),
      );
      const offset = carrier.indexOf(target);
      expect(offset).toBeGreaterThan(0);
      const path = carrier.subarray(offset, offset + Buffer.byteLength(target));
      path.fill(0);
      expect(malformed.copy(path)).toBe(malformed.length);
      await withReader(carrier, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "malformed",
          parseFailure: {
            kind: "malformed",
            format: "godot-pck",
            field: "path",
            offset,
          },
        });
      });
    },
  );

  it.each([false, true])(
    "locates a second member offset in the carrier (embedded=%s)",
    async (embedded) => {
      const invalid = (1n << 63n) + 1n;
      const pack = buildGodotPck(4, [
        { path: "first.gd", data: "one" },
        { path: "second.gd", data: "two", offset: invalid },
      ]);
      const carrier = embedded ? embedGodotPck(pack) : pack;
      const fieldOffset = carrier.indexOf(pckU64(invalid));
      expect(fieldOffset).toBeGreaterThan(0);
      await withReader(carrier, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "malformed",
          parseFailure: {
            kind: "malformed",
            format: "godot-pck",
            field: "offset",
            offset: fieldOffset,
          },
        });
      });
    },
  );

  it("locates an absolute member offset before an embedded pack", async () => {
    const name = "res://first.file";
    const carrier = embedGodotPck(
      buildGodotPck1([{ path: name, data: "a", offset: 1n }]),
    );
    const position = carrier.indexOf(name);
    expect(position).toBeGreaterThan(0);
    const fieldOffset = position + Buffer.byteLength(name);
    expect(carrier.readBigUInt64LE(fieldOffset)).toBe(1n);
    await withReader(carrier, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "malformed",
        parseFailure: {
          kind: "malformed",
          format: "godot-pck",
          field: "offset",
          offset: fieldOffset,
          detail: expect.stringContaining("member starts before the pack"),
        },
      });
    });
  });
  it.each([false, true])(
    "locates an out-of-range file base in the carrier (embedded=%s)",
    async (embedded) => {
      const pack = buildGodotPck(4, [{ path: "name", data: "x" }]);
      const invalid = (1n << 63n) + 1n;
      pack.writeBigUInt64LE(invalid, 24);
      const carrier = embedded ? embedGodotPck(pack) : pack;
      const fieldOffset = carrier.indexOf(pckU64(invalid));
      expect(fieldOffset).toBeGreaterThan(0);
      await withReader(carrier, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "malformed",
          parseFailure: {
            kind: "malformed",
            format: "godot-pck",
            field: "file_base",
            offset: fieldOffset,
          },
        });
      });
    },
  );

  it.each([false, true])(
    "locates an oversized second member size in the carrier (embedded=%s)",
    async (embedded) => {
      const invalid = (1n << 63n) + 1n;
      const pack = buildGodotPck(4, [
        { path: "first.gd", data: "one" },
        { path: "second.gd", data: "two", size: invalid },
      ]);
      const carrier = embedded ? embedGodotPck(pack) : pack;
      const name = "second.gd";
      const position = carrier.indexOf(name);
      expect(position).toBeGreaterThan(0);
      const padded = Math.ceil(Buffer.byteLength(name) / 4) * 4;
      const fieldOffset = position + padded + 8;
      expect(carrier.readBigUInt64LE(fieldOffset)).toBe(invalid);
      await withReader(carrier, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "malformed",
          parseFailure: {
            kind: "malformed",
            format: "godot-pck",
            field: "size",
            offset: fieldOffset,
          },
        });
      });
    },
  );

  it("keeps an unrepresentable directory offset malformed", async () => {
    const pack = buildGodotPck(4, [{ path: "a.gd", data: "x" }]);
    pack.writeBigUInt64LE((1n << 63n) + 1n, 32);
    await withReader(pack, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "malformed",
        parseFailure: {
          kind: "malformed",
          format: "godot-pck",
          field: "directory",
          detail: expect.stringContaining("9223372036854775809"),
        },
      });
    });
  });

  it.each([40, 64, 103])(
    "reports an embedded pack whose header ends at %i bytes as truncated",
    async (packBytes) => {
      const pack = buildGodotPck(4, members).subarray(0, packBytes);
      const carrier = Buffer.concat([
        Buffer.from("old Godot engine"),
        pack,
        pckU64(pack.length),
        Buffer.from("GDPC"),
      ]);
      await withReader(carrier, async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "truncated",
          parseFailure: {
            kind: "truncated",
            format: "godot-pck",
            offset: 16,
            field: "header",
            extent: { availableBytes: packBytes, requiredBytes: 104 },
          },
        });
      });
    },
  );

  it("keeps an unsupported format version unavailable when its version field is present", async () => {
    const pack = Buffer.concat([
      Buffer.from("GDPC"),
      pckU32(5),
      Buffer.alloc(120),
    ]);
    await withReader(pack, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "unavailable",
      });
    });
    await withReader(pack.subarray(0, 40), async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "unavailable",
      });
    });
  });
});

describe("GodotPckArtifactReader member streams", () => {
  it.each([8, 128 * 1024])(
    "retires an unread %i-byte member when its reader closes",
    async (size) => {
      await withReader(
        buildGodotPck(4, [{ path: "member.bin", data: Buffer.alloc(size) }]),
        async (reader) => {
          const entries = await list(reader);
          const stream = await reader.open(entries[0]!);
          const produced = size === 8 ? once(stream, "finish") : undefined;
          await once(stream, "readable");
          if (produced !== undefined) await produced;
          expect(stream.destroyed).toBe(false);
          await reader.close();
          expect(stream.destroyed).toBe(true);
          expect(stream.closed).toBe(true);
          await reader.close();
        },
      );
    },
  );

  it("types cancellation during a member read instead of crashing", async () => {
    const data = "x".repeat(256 * 1024);
    await withReader(
      buildGodotPck(3, [{ path: "big.bin", data }]),
      async (reader) => {
        const [entry] = await list(reader);
        if (entry === undefined) throw new Error("expected one entry");
        const controller = new AbortController();
        const stream = await reader.open(entry, controller.signal);
        const chunks = stream[Symbol.asyncIterator]();
        const prefix = await chunks.next();
        if (prefix.done || !Buffer.isBuffer(prefix.value))
          throw new Error("Expected member data before cancellation");
        expect(prefix.value.byteLength).toBeLessThan(data.length);
        const reason = new Error("stopped after reading a member prefix");
        controller.abort(reason);
        const failure = await chunks.next().catch((cause: unknown) => cause);
        if (!(failure instanceof ArtifactReaderFailure))
          throw new Error("Expected a typed member cancellation", {
            cause: failure,
          });
        expect(failure.reason).toBe("cancelled");
        expect(failure.cause).toBe(reason);
      },
    );
  });

  it("keeps the reader usable after a consumer abandons a member", async () => {
    const data = "x".repeat(256 * 1024);
    await withReader(
      buildGodotPck(3, [{ path: "big.bin", data }]),
      async (reader) => {
        const [entry] = await list(reader);
        if (entry === undefined) throw new Error("expected one entry");
        const abandoned = await reader.open(entry);
        const prefix = await abandoned[Symbol.asyncIterator]().next();
        if (prefix.done || !Buffer.isBuffer(prefix.value))
          throw new Error("Expected member data before abandonment");
        expect(prefix.value.byteLength).toBeLessThan(data.length);
        const closed = once(abandoned, "close");
        abandoned.destroy();
        await closed;
        expect(await text(await reader.open(entry))).toBe(data);
      },
    );
  });

  it("rejects stale located facts after the admitted carrier changes", async () => {
    const path = await writePck(buildGodotPck(3, members));
    const descriptor = await openRegularFile(path, { symlinks: "reject" });
    try {
      const location = await new ArtifactEmbeddedFormatProbes(
        path,
        descriptor,
      ).godotPck();
      if (location === undefined) throw new Error("expected a pack location");
      const reader = new GodotPckArtifactReader(path, {
        kind: "godot-pck",
        source: descriptor,
        location,
      });
      try {
        await writeFile(path, Buffer.from("replaced carrier"));
        await expect(list(reader)).rejects.toMatchObject({
          reason: "integrity",
        });
      } finally {
        await reader.close();
      }
    } finally {
      await descriptor.handle.close();
    }
  });

  it.each([false, true])(
    "reads located pack facts from the admitted descriptor after an attempted path replacement (embedded: %s)",
    async (embedded) => {
      const root = await createTestTempDirectory("rea-godot-borrowed-source-");
      const selected = join(root, "selected");
      await mkdir(selected);
      const path = join(selected, "game");
      const bytes = buildGodotPck(3, members);
      await writeFile(path, embedded ? embedGodotPck(bytes) : bytes);
      const descriptor = await openRegularFile(path, { symlinks: "reject" });
      const { handle } = descriptor;
      try {
        const location = await new ArtifactEmbeddedFormatProbes(
          path,
          descriptor,
        ).godotPck();
        if (location === undefined) throw new Error("expected a pack location");
        const swap = await renameOpenParent(selected, join(root, "original"));
        if (swap.kind === "renamed") {
          await mkdir(selected);
          await writeFile(
            path,
            buildGodotPck(3, [{ path: "other.gd", data: "" }]),
          );
        }
        const reader = new GodotPckArtifactReader(path, {
          kind: "godot-pck",
          source: descriptor,
          location,
        });
        const cancelled = new AbortController();
        cancelled.abort();
        await expect(
          reader.entries(cancelled.signal)[Symbol.asyncIterator]().next(),
        ).rejects.toMatchObject({
          reason: "cancelled",
        });
        const entries = await list(reader);
        expect(reader.formatMetadata()?.embedded).toBe(embedded);
        expect(entries.map(({ path: member }) => member)).toEqual([
          "scenes/main.gd",
          "project.binary",
          "data/é.json",
        ]);
        await reader.close();
      } finally {
        await handle.close();
      }
    },
  );
});

describe("GodotPckArtifactReader carrier truncation", () => {
  it("reports a member that ends after the carrier recheck as an integrity failure", async () => {
    const path = await writePck(
      buildGodotPck(4, [{ path: "member.bin", data: "member bytes" }]),
    );
    const descriptor = await openRegularFile(path, { symlinks: "reject" });
    const reader = new GodotPckArtifactReader(path, descriptor);
    try {
      const [entry] = await list(reader);
      if (entry === undefined) throw new Error("expected one entry");
      const read = descriptor.handle.read.bind(descriptor.handle);
      let calls = 0;
      const truncated = vi
        .spyOn(descriptor.handle, "read")
        .mockImplementation((...args: unknown[]) => {
          calls += 1;
          if (calls > 1)
            return Promise.resolve({ bytesRead: 0, buffer: args[0] });
          args[2] = 3;
          return Reflect.apply(read, descriptor.handle, args);
        });
      try {
        await expect(text(await reader.open(entry))).rejects.toMatchObject({
          reason: "integrity",
          message: expect.stringContaining("member.bin"),
        });
        expect(calls).toBe(2);
      } finally {
        truncated.mockRestore();
      }
    } finally {
      await reader.close();
      await descriptor.handle.close();
    }
  });
});

describe("Godot PCK logical-byte admission", () => {
  it.each([2, 3, 4] as const)(
    "rejects total repeated plaintext work before yielding format %s members",
    async (version) => {
      await withReader(buildAliasedGodotPck(version, 1100), async (reader) => {
        let emitted = 0;
        let failure: unknown;
        try {
          for await (const _entry of reader.entries()) emitted++;
        } catch (cause) {
          failure = cause;
        }
        expect(failure).toMatchObject({ reason: "limit" });
        expect(emitted).toBe(0);
      });
    },
  );
  it("uses the actual pack span rather than granting budget for an embedded carrier", async () => {
    const pack = buildAliasedGodotPck(4, 1100);
    const carrier = Buffer.alloc(1024 * 1024);
    await withReader(
      Buffer.concat([carrier, pack, pckU64(pack.length), Buffer.from("GDPC")]),
      async (reader) => {
        let failure: unknown;
        try {
          await list(reader);
        } catch (cause) {
          failure = cause;
        }
        expect(failure).toMatchObject({ reason: "limit" });
      },
    );
  });
  it("allows bounded aliases and never charges encrypted content that it will not read", async () => {
    await withReader(buildAliasedGodotPck(4, 2, 4), async (reader) => {
      const entries = await list(reader);
      expect(await text(await reader.open(entries[0]!))).toBe("xxxx");
      expect(await text(await reader.open(entries[1]!))).toBe("xxxx");
    });
    await withReader(buildAliasedGodotPck(4, 2, 4), async (reader) => {
      const coverage: ArtifactReaderTraversal[] = [];
      await list(reader, { onCoverage: (facts) => coverage.push(facts) });
      expect(coverage).toEqual([{ status: "complete", limitations: [] }]);
    });
    await withReader(
      buildAliasedGodotPck(4, 1100, 256 * 1024, 1),
      async (reader) => {
        const entries = await list(reader);
        expect(entries).toHaveLength(1100);
        expect(entries.every((entry) => entry.encrypted)).toBe(true);
      },
    );
  });
});

it.each([
  [
    "before the embedded pack",
    embedGodotPck(
      buildGodotPck1([
        { path: "a.bin", data: "a", offset: 1n, md5: Buffer.alloc(16) },
      ]),
    ),
    "member starts before the pack",
  ],
  [
    "inside the directory",
    buildGodotPck(3, [
      { path: "a.bin", data: "a", offset: 4n, md5: Buffer.alloc(16) },
    ]),
    "member overlaps the directory",
  ],
  [
    "across the directory boundary",
    buildGodotPck(4, [
      { path: "a.bin", data: "a", offset: 2n, size: 4n, md5: Buffer.alloc(16) },
    ]),
    "member overlaps the directory",
  ],
] as const)("refuses a member %s", async (_label, bytes, message) => {
  await withReader(bytes, async (reader) => {
    await expect(list(reader)).rejects.toMatchObject({
      reason: "malformed",
      message: expect.stringContaining(message),
    });
  });
});

describe("Godot PCK resource path normalization", () => {
  const variedMembers: readonly GodotPckMember[] = [
    { path: "res:///scenes/main.gd", data: "extends Node\n" },
    { path: "res://./config.cfg", data: "[section]\nkey=1\n" },
    { path: "res://.//settings.cfg", data: "[settings]\nready=true\n" },
    { path: "res:///.//scripts/player.gd", data: "class_name Player\n" },
    { path: "res://...", data: "ellipsis file\n" },
    { path: "plain/resource.dat", data: "bytes" },
  ];
  const expectedPaths = [
    "scenes/main.gd",
    "config.cfg",
    "settings.cfg",
    "scripts/player.gd",
    "...",
    "plain/resource.dat",
  ];
  const pack = (version: 1 | 2 | 3 | 4, entries: readonly GodotPckMember[]) =>
    version === 1 ? buildGodotPck1(entries) : buildGodotPck(version, entries);

  it.each([1, 2, 3, 4] as const)(
    "preserves raw paths while normalizing format %i resource paths",
    async (version) => {
      await withReader(pack(version, variedMembers), async (reader) => {
        const entries = await list(reader);
        expect(entries.map((entry) => entry.sourcePath)).toEqual(
          variedMembers.map((entry) => entry.path),
        );
        expect(entries.map((entry) => entry.path)).toEqual(expectedPaths);
        expect(
          entries.map((entry) =>
            entry.formatMetadata?.kind === "godot-pck-entry"
              ? entry.formatMetadata.source_path
              : null,
          ),
        ).toEqual(variedMembers.map((entry) => entry.path));
      });
    },
  );

  it.each(["res://", "res:///", "res:////", "res://.", "res://.//"])(
    "refuses the root-only resource path %s",
    async (path) => {
      await withReader(
        buildGodotPck(4, [{ path, data: "" }]),
        async (reader) => {
          await expect(list(reader)).rejects.toMatchObject({
            reason: "malformed",
          });
        },
      );
    },
  );

  it("extracts normalized resource paths, including a literal ellipsis filename", async () => {
    const inputPath = await writePck(pack(4, variedMembers));
    const outputRoot = join(
      await createTestTempDirectory("rea-godot-normalized-"),
      "extracted",
    );
    const resourceScope = closedAfterTest(new ArtifactResourceScope());
    const extracted = await extractArtifact({
      inputPath,
      inputFormat: "godot-pck",
      outputRoot,
      environment: {},
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(
      extracted.artifacts.map((entry) => entry.relative_path).sort(),
    ).toEqual([...expectedPaths].sort());
    for (let i = 0; i < variedMembers.length; i++)
      expect(await readFile(join(outputRoot, expectedPaths[i]!), "utf8")).toBe(
        variedMembers[i]!.data,
      );
  });

  it.each(["/etc/config", "C:/config", "../config", "res://../config"])(
    "refuses unsafe path %s without publishing extraction",
    async (path) => {
      const inputPath = await writePck(pack(4, [{ path, data: "payload" }]));
      const outputRoot = join(
        await createTestTempDirectory("rea-godot-unsafe-"),
        "extracted",
      );
      const resourceScope = closedAfterTest(new ArtifactResourceScope());
      await expect(
        extractArtifact({
          inputPath,
          inputFormat: "godot-pck",
          outputRoot,
          environment: {},
          integrityPolicy: "fail",
          resourceScope,
        }),
      ).rejects.toMatchObject({ reason: "path" });
      await expect(lstat(outputRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );
});

describe("GodotPckArtifactReader reserved header words", () => {
  it.each([
    { version: 1, embedded: false, reservedStart: 20 },
    { version: 2, embedded: false, reservedStart: 32 },
    { version: 3, embedded: false, reservedStart: 40 },
    { version: 4, embedded: true, reservedStart: 40 },
  ] as const)(
    "reports nonzero reserved words in format $version, embedded $embedded",
    async ({ version, embedded, reservedStart }) => {
      const stored = [{ path: "main.gd", data: "extends Node\n" }];
      const pack =
        version === 1 ? buildGodotPck1(stored) : buildGodotPck(version, stored);
      const carrier = (bytes: Buffer) =>
        embedded ? embedGodotPck(bytes) : bytes;
      const clean = await withReader(carrier(pack), collectEntriesWithCoverage);
      expect(clean.coverage).toMatchObject([{ status: "complete" }]);

      const packStart = carrier(pack).indexOf(pack.subarray(0, 32));
      for (const at of [0, 63]) {
        const dirty = Buffer.from(pack);
        dirty[reservedStart + at] = 0x41;
        const result = await withReader(
          carrier(dirty),
          collectEntriesWithCoverage,
        );
        expect(result.entries).toEqual(clean.entries);
        expect(result.coverage).toEqual([
          {
            status: "unknown",
            limitations: [
              `1 nonzero byte(s) in the reserved Godot PCK header words, the first at offset ${String(packStart + reservedStart + at)}, were not interpreted or exposed as entries.`,
            ],
          },
        ]);
      }
    },
  );
});
