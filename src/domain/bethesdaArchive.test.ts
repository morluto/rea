import { describe, expect, it, vi } from "vitest";

import { recognizeBoundedArtifactFormat } from "./artifactFormatRecognition.js";
import {
  hasBethesdaArchiveHeader,
  parseBethesdaArchive,
} from "./bethesdaArchive.js";
import type { BethesdaArchiveLimits } from "./bethesdaArchiveLayout.js";
import { ba2Fixture, bsaFixture } from "./bethesdaArchive.fixture.js";

const TEXT = Buffer.from("plain text");
const FILES = [
  { path: "meshes\\a.nif", content: Buffer.from("mesh a") },
  { path: "meshes\\b.nif", content: Buffer.from("mesh b") },
  { path: "scripts\\c.pex", content: TEXT },
];

const parse = (bytes: Buffer, limits?: BethesdaArchiveLimits) =>
  parseBethesdaArchive(
    bytes.length,
    {
      read: (offset, length) =>
        Promise.resolve(bytes.subarray(offset, offset + length)),
      checkpoint: () => Promise.resolve(),
    },
    limits,
  );

describe("Bethesda archive recognition", () => {
  it.each([
    ["BSA 103", bsaFixture(FILES, { version: 103 })],
    ["BSA 105", bsaFixture(FILES, { version: 105 })],
    ["general BA2", ba2Fixture(FILES)],
    ["texture BA2", ba2Fixture([], { type: "DX10" })],
    ["a BSA cut after its magic", bsaFixture(FILES).subarray(0, 4)],
    ["a BA2 cut after its magic", ba2Fixture(FILES).subarray(0, 6)],
  ])("claims %s", (_name, bytes) => {
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe("bethesda-archive");
  });

  it("rejects other bytes that share a magic", () => {
    const wrongHeader = bsaFixture(FILES);
    wrongHeader.writeUInt32LE(99, 8);
    const wrongType = ba2Fixture(FILES, { type: "ABCD" });
    for (const bytes of [wrongHeader, wrongType, Buffer.from("BSAx")])
      expect(hasBethesdaArchiveHeader(bytes, bytes.length)).toBe(false);
  });
});

it("normalizes a BA2 logical path and preserves its stored name", async () => {
  const storedName = "textures/cafe\u0301.dds";
  const layout = await parse(
    ba2Fixture([{ path: storedName, content: TEXT }], { nameEncoding: "utf8" }),
  );
  expect(layout.entries).toMatchObject([
    {
      path: "textures/caf\u00e9.dds",
      sourcePath: storedName,
      metadata: { stored_name: storedName },
    },
  ]);
});

describe("BSA layout", () => {
  it.each([103, 104, 105])("reads version %i tables", async (version) => {
    const layout = await parse(bsaFixture(FILES, { version }));
    expect(layout.limitations).toEqual([]);
    expect(layout.metadata).toMatchObject({
      variant: "bsa",
      version,
      directory_count: 2,
      declared_file_count: 3,
      codec: version === 105 ? "lz4" : "zlib",
    });
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      "meshes/a.nif",
      "meshes/b.nif",
      "scripts/c.pex",
    ]);
    expect(layout.entries[0]?.sourcePath).toBe("meshes\\a.nif");
  });

  it("takes names from member data when the tables have none", async () => {
    const layout = await parse(bsaFixture(FILES, { flags: 0x100 }));
    expect(layout.limitations).toEqual([]);
    expect(layout.entries.map((entry) => [entry.path, entry.size])).toEqual([
      ["meshes/a.nif", 6],
      ["meshes/b.nif", 6],
      ["scripts/c.pex", 10],
    ]);
  });

  it("keeps an embedded name in the root directory", async () => {
    const layout = await parse(
      bsaFixture([{ path: "root.txt", content: TEXT }], { flags: 0x101 }),
    );
    expect(layout.limitations).toEqual([]);
    expect(layout.entries[0]?.path).toBe("root.txt");
  });

  it("reports members whose folder is not stored", async () => {
    const layout = await parse(bsaFixture(FILES, { flags: 2 }));
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      "a.nif",
      "b.nif",
      "c.pex",
    ]);
    expect(layout.limitations).toEqual([
      "BSA stores no folder names, so 3 member(s) are listed by file name alone.",
    ]);
  });

  it("searches a name table without a terminator once", async () => {
    const files = FILES.map((file) => ({ ...file, content: Buffer.alloc(0) }));
    const bytes = bsaFixture(files);
    const nameBytes = "a.nif b.nif c.pex ".length;
    bytes.fill("x", bytes.length - nameBytes);
    const search = vi.spyOn(Buffer.prototype, "indexOf");
    try {
      const layout = await parse(bytes);
      expect(search.mock.calls.filter(([value]) => value === 0)).toEqual([
        [0, 0],
        [0, nameBytes],
        [0, nameBytes],
      ]);
      expect(layout.entries.map((entry) => entry.sourcePath)).toEqual([
        undefined,
        undefined,
        undefined,
      ]);
    } finally {
      search.mockRestore();
    }
  });

  it("ignores the embedded name flag in version 103", async () => {
    const layout = await parse(
      bsaFixture(FILES, { version: 103, flags: 0x103 }),
    );
    expect(layout.entries[0]?.size).toBe(6);
  });

  it.each([
    [105, 7, "LZ4"],
    [104, 0x207, "XMem"],
  ])(
    "lists version %i members it cannot decode",
    async (version, flags, codec) => {
      const layout = await parse(bsaFixture(FILES, { version, flags }));
      expect(layout.entries).toHaveLength(3);
      expect(layout.entries[0]?.unavailable).toContain(codec);
      expect(layout.limitations.join(" ")).toContain(
        "3 Bethesda archive member(s) are listed without readable bytes",
      );
    },
  );

  it("reports bytes after the last member", async () => {
    const bytes = bsaFixture(FILES, { tail: Buffer.alloc(9) });
    const { limitations } = await parse(bytes);
    expect(limitations).toEqual([
      `9 byte(s) in 1 range(s) starting at offset ${String(bytes.length - 9)} belong to no Bethesda archive table or member.`,
    ]);
  });

  it("lists a member cut off by the end of the file", async () => {
    const bytes = bsaFixture(FILES);
    const layout = await parse(bytes.subarray(0, -1));
    expect(layout.entries[2]?.unavailable).toContain("past the end");
    expect(layout.entries[1]?.unavailable).toBeUndefined();
  });

  it.each([
    ["with its size field present", 8, 1000],
    ["inside its size field", 2, null],
  ])("lists a compressed member cut %s", async (_name, kept, size) => {
    const packed = Buffer.alloc(60, 1);
    const file = { path: "x\\a.txt", content: TEXT, compressed: true, packed };
    const bytes = bsaFixture([{ ...file, declaredSize: 1000 }]);
    const cut = bytes.subarray(0, bytes.length - packed.length - 4 + kept);
    const layout = await parse(cut);
    expect(layout.entries[0]).toMatchObject({
      size,
      storedSize: size === null ? 64 : 60,
    });
    expect(layout.entries[0]?.unavailable).toContain("past the end");
  });

  it("reports an empty member placed past the end of the file", async () => {
    const bytes = bsaFixture([{ path: "x\\a.txt", content: Buffer.alloc(0) }]);
    const record = bytes.indexOf("a.txt\0") - 16;
    bytes.writeUInt32LE(bytes.length + 1, record + 12);
    const layout = await parse(bytes);
    expect(layout.entries[0]?.offset).toBe(bytes.length + 1);
    expect(layout.entries[0]?.unavailable).toContain("past the end");
  });

  it("lists unsafe and repeated names by index", async () => {
    const layout = await parse(
      bsaFixture([
        { path: "..\\..\\evil.dll", content: TEXT },
        { path: "x\\Same.txt", content: TEXT },
        { path: "x\\same.TXT", content: TEXT },
        { path: "x\\caf\u00e9.txt", content: TEXT },
      ]),
    );
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      "unnamed/000000.bin",
      "x/Same.txt",
      "unnamed/000002.bin",
      "x/caf\u00e9.txt",
    ]);
    expect(layout.entries[0]?.metadata.stored_name).toBe("..\\..\\evil.dll");
    expect(layout.entries[3]?.metadata.stored_name_hex).toMatch(/e92e747874$/u);
    expect(layout.limitations[0]).toContain("2 Bethesda archive member(s)");
  });

  it("refuses a changed file total, cut tables and unknown versions", async () => {
    const total = bsaFixture(FILES);
    total.writeUInt32LE(1, 20);
    await expect(parse(total)).rejects.toMatchObject({
      failure: { kind: "malformed", field: "file_count" },
    });
    await expect(
      parse(bsaFixture(FILES).subarray(0, 80)),
    ).rejects.toMatchObject({ failure: { kind: "truncated" } });
    const version = bsaFixture(FILES);
    version.writeUInt32LE(200, 4);
    await expect(parse(version)).rejects.toMatchObject({
      failure: { kind: "unsupported", field: "version" },
    });
  });
});

describe("BA2 layout", () => {
  it.each([1, 2, 3, 7, 8])("reads version %i records", async (version) => {
    const layout = await parse(ba2Fixture(FILES, { version }));
    expect(layout.limitations).toEqual([]);
    expect(layout.metadata).toMatchObject({
      variant: "ba2-general",
      version,
      directory_count: null,
      codec: "zlib",
    });
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      "meshes/a.nif",
      "meshes/b.nif",
      "scripts/c.pex",
    ]);
  });

  it("lists members by index without a name table", async () => {
    const layout = await parse(ba2Fixture(FILES, { names: false }));
    expect(layout.entries[1]).toMatchObject({
      path: "unnamed/000001.bin",
      sourcePath: undefined,
      metadata: { stored_name: null },
    });
    expect(layout.limitations[0]).toContain("are listed by index");
  });

  it("keeps a file apart from a directory of the same name", async () => {
    const layout = await parse(
      ba2Fixture([
        { path: "a", content: TEXT },
        { path: "A\\b.txt", content: TEXT },
      ]),
    );
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      "a",
      "unnamed/000001.bin",
    ]);
    expect(layout.entries[1]?.metadata.stored_name).toBe("A\\b.txt");
  });

  it("lists a deeply nested name by index", async () => {
    const layout = await parse(
      ba2Fixture([{ path: "a\\".repeat(30_000) + "b", content: TEXT }]),
    );
    expect(layout.entries[0]?.path).toBe("unnamed/000000.bin");
  });

  it.each([
    ["the same file", "unnamed\\000001.bin"],
    ["the same directory in another case", "Unnamed\\other.txt"],
    ["a file with the directory's name", "unnamed"],
  ])("avoids stored names when it lists by index: %s", async (_name, path) => {
    const layout = await parse(
      ba2Fixture([
        { path, content: TEXT },
        { path: "..\\evil.dll", content: TEXT },
      ]),
    );
    expect(layout.entries.map((entry) => entry.path)).toEqual([
      path.replaceAll("\\", "/"),
      "unnamed-2/000001.bin",
    ]);
  });

  it("keeps LZ4 members unread in version 3", async () => {
    const layout = await parse(
      ba2Fixture([{ ...FILES[0]!, compressed: true }], {
        version: 3,
        compression: 3,
      }),
    );
    expect(layout.entries[0]?.unavailable).toContain("LZ4");
  });

  it("reports a texture archive without listing it", async () => {
    const layout = await parse(ba2Fixture([], { type: "DX10" }));
    expect(layout.entries).toEqual([]);
    expect(layout.metadata.variant).toBe("ba2-textures");
    expect(layout.limitations[0]).toContain("DX10");
  });

  it("refuses a record without its end marker", async () => {
    const bytes = ba2Fixture(FILES);
    bytes.writeUInt32LE(0, 24 + 32);
    await expect(parse(bytes)).rejects.toMatchObject({
      failure: { kind: "malformed", offset: 24 },
    });
  });
});

describe("Bethesda archive allowances", () => {
  it.each([
    ["BSA", bsaFixture(FILES)],
    ["BA2", ba2Fixture(FILES)],
  ])("bounds %s tables and files", async (_name, bytes) => {
    await expect(parse(bytes, { maxFiles: 2 })).rejects.toMatchObject({
      failure: { kind: "limit", limit: { maximum: 2, required: 3 } },
    });
    await expect(parse(bytes, { maxFiles: 3 })).resolves.toBeDefined();
    await expect(parse(bytes, { maxTableBytes: 40 })).rejects.toMatchObject({
      failure: { kind: "limit", limit: { maximum: 40 } },
    });
  });

  it("bounds the BA2 records and names together", async () => {
    const bytes = ba2Fixture(FILES);
    const names = FILES.reduce((sum, { path }) => sum + 2 + path.length, 0);
    const total = 24 + FILES.length * 36 + names;
    await expect(parse(bytes, { maxTableBytes: total })).resolves.toBeDefined();
    await expect(
      parse(bytes, { maxTableBytes: total - 1 }),
    ).rejects.toMatchObject({
      failure: { kind: "limit", limit: { required: total } },
    });
  });

  it("bounds a long BA2 name", async () => {
    const long = [{ path: `a\\${"b".repeat(200)}`, content: TEXT }];
    await expect(
      parse(ba2Fixture(long), { maxTableBytes: 60 }),
    ).rejects.toMatchObject({ failure: { kind: "limit" } });
  });
});
