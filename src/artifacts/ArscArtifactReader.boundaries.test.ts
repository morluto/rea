import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { text } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  ARSC_BASIC_TYPES,
  ARSC_BASIC_VALUES,
  buildArsc,
} from "../../tests/fixtures/arsc.js";

import type {
  ArtifactEntry,
  ArtifactTraversalOptions,
} from "../resources/ArtifactReader.js";
import { ArscArtifactReader } from "./ArscArtifactReader.js";

const writeDocument = async (bytes: Buffer): Promise<string> => {
  const path = join(
    await createTestTempDirectory("rea-arsc-boundary-"),
    "resources.arsc",
  );
  await writeFile(path, bytes);
  return path;
};

const list = async (
  reader: ArscArtifactReader,
  options?: ArtifactTraversalOptions,
): Promise<ArtifactEntry[]> => {
  const entries: ArtifactEntry[] = [];
  for await (const entry of reader.entries(undefined, options))
    entries.push(entry);
  return entries;
};

const withReader = async <T>(
  bytes: Buffer,
  use: (reader: ArscArtifactReader) => Promise<T>,
): Promise<T> => {
  const reader = new ArscArtifactReader(await writeDocument(bytes));
  try {
    return await use(reader);
  } finally {
    await reader.close();
  }
};

const xmlOf = async (reader: ArscArtifactReader): Promise<string> =>
  text(await reader.open((await list(reader))[0]!));

const basicBytes = (): Buffer =>
  buildArsc({ types: ARSC_BASIC_TYPES, values: ARSC_BASIC_VALUES });

describe("arsc per-call artifact_limits", () => {
  it("enforces a caller-selected output budget", async () => {
    const path = await writeDocument(basicBytes());
    const reader = new ArscArtifactReader(path, undefined, {
      file_bytes: 64 * 1024 * 1024,
      packages: 4096,
      strings: 0x100000,
      string_bytes: 64 * 1024 * 1024,
      entries: 0x100000,
      output_bytes: 16,
    });
    try {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "limit",
        message: expect.stringContaining("artifact_limits.arsc.output_bytes"),
        readerLimit: expect.objectContaining({
          parameter: "artifact_limits.arsc.output_bytes",
          effective_value: 16,
          unit: "bytes",
          can_increase: true,
        }),
      });
    } finally {
      await reader.close();
    }
  });
});

describe("arsc decoder limits", () => {
  it("fails closed on an over-limit global string count", async () => {
    const bytes = basicBytes();
    bytes.writeUInt32LE(0x100001, 20);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
      });
    });
  });

  it("fails closed on an over-limit declared file", async () => {
    const padded = Buffer.alloc(64 * 1024 * 1024 + 1);
    basicBytes().copy(padded, 0);
    await withReader(padded, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "limit",
      });
    });
  });

  it("fails closed on an over-limit package count", async () => {
    const bytes = basicBytes();
    bytes.writeUInt32LE(0x101, 8);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "limit",
        boundary: "capacity",
      });
    });
  });
});

describe("arsc malformed extents", () => {
  it("rejects a chunk extending past the declared document", async () => {
    const bytes = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
      declaredSize: 24,
    });
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects a type id with no name in the type pool", async () => {
    const bytes = basicBytes();
    const spec = bytes.indexOf(Buffer.from([0x02, 0x02, 0x10, 0x00]));
    expect(spec).toBeGreaterThan(0);
    bytes.writeUInt8(9, spec + 8);
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]), spec);
    expect(type).toBeGreaterThan(spec);
    bytes.writeUInt8(9, type + 8);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects an entry offset outside the entry block", async () => {
    const bytes = basicBytes();
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]));
    expect(type).toBeGreaterThan(0);
    const headerSize = bytes.readUInt16LE(type + 2);
    bytes.writeUInt32LE(0x7fffff00, type + headerSize);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects an unexpected chunk inside the package", async () => {
    const mystery = Buffer.alloc(8);
    mystery.writeUInt16LE(0x0300, 0);
    mystery.writeUInt16LE(8, 2);
    mystery.writeUInt32LE(8, 4);
    const bytes = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
      tailChunks: [mystery],
    });
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects a table declaring zero packages", async () => {
    const pool = basicBytes().subarray(0, 12);
    const header = Buffer.concat([
      Buffer.from([0x02, 0x00, 0x0c, 0x00]),
      Buffer.alloc(4),
      Buffer.alloc(4),
    ]);
    header.writeUInt32LE(12, 4);
    header.writeUInt32LE(0, 8);
    await withReader(
      Buffer.concat([header, pool.subarray(12)]),
      async (reader) => {
        await expect(list(reader)).rejects.toMatchObject({
          reason: "malformed",
        });
      },
    );
  });

  it("reports an incomplete table as unknown coverage, not success", async () => {
    const bytes = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
      declaredSize: 64 * 1024 * 1024,
    });
    await withReader(bytes, async (reader) => {
      let coverage:
        | { status: string; limitations: readonly string[] }
        | undefined;
      await list(reader, {
        onCoverage: (c) => {
          coverage = c;
        },
      });
      expect(coverage?.status).toBe("unknown");
    });
  });

  it("reports trailing bytes past the declared size as a limitation", async () => {
    const real = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
    });
    const padded = Buffer.concat([real, Buffer.alloc(4)]);
    await withReader(padded, async (reader) => {
      let coverage:
        | { status: string; limitations: readonly string[] }
        | undefined;
      await list(reader, {
        onCoverage: (c) => {
          coverage = c;
        },
      });
      expect(coverage?.limitations.join(" ")).toContain("trailing");
    });
  });

  it("decodes packed base-'a' language and base-'0' region triplets", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "string",
          config: { size: 28 },
          entries: [{ name: "k", typed: [0x10, 1] }],
        },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]));
    expect(type).toBeGreaterThan(0);
    bytes.writeUInt8(0xad, type + 28);
    bytes.writeUInt8(0x05, type + 29);
    bytes.writeUInt8(0xa4, type + 30);
    bytes.writeUInt8(0x24, type + 31);
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain('config="fil-r419"');
    });
  });

  it("renders orientation, night and smallest-width qualifiers", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "string",
          config: { size: 32 },
          entries: [{ name: "k", typed: [0x10, 1] }],
        },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x34, 0x00]));
    expect(type).toBeGreaterThan(0);
    bytes.writeUInt8(2, type + 20 + 12);
    bytes.writeUInt8(0x20, type + 20 + 29);
    bytes.writeUInt16LE(320, type + 20 + 30);
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain("land");
      expect(xml).toContain("night");
      expect(xml).toContain("sw320dp");
    });
  });

  it("keeps undecoded config fields explicit instead of default", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "string",
          config: { size: 40 },
          entries: [{ name: "k", typed: [0x10, 1] }],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain('config="fields40"');
      expect(xml).not.toContain('config="default"');
    });
  });

  it("decodes layout direction, screenlong, notnight, input flags, round and color mode qualifiers", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "string",
          config: { size: 52 },
          entries: [{ name: "k", typed: [0x10, 1] }],
        },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x48, 0x00]));
    expect(type).toBeGreaterThan(0);
    bytes.writeUInt8(3, type + 20 + 13);
    bytes.writeUInt8(2, type + 20 + 16);
    bytes.writeUInt8(2, type + 20 + 17);
    bytes.writeUInt8(0x09, type + 20 + 18);
    bytes.writeUInt8(0xa2, type + 20 + 28);
    bytes.writeUInt8(0x13, type + 20 + 29);
    Buffer.from("Latn", "ascii").copy(bytes, type + 20 + 36);
    bytes.writeUInt8(0x02, type + 20 + 48);
    bytes.writeUInt8(0x0a, type + 20 + 49);
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain("finger");
      expect(xml).toContain("qwerty");
      expect(xml).toContain("dpad");
      expect(xml).toContain("keysexposed");
      expect(xml).toContain("navhidden");
      expect(xml).toContain("normal");
      expect(xml).toContain("long");
      expect(xml).toContain("ldrtl");
      expect(xml).toContain("car");
      expect(xml).toContain("notnight");
      expect(xml).toContain("script-Latn");
      expect(xml).toContain("round");
      expect(xml).toContain("widecg");
      expect(xml).toContain("highdr");
    });
  });

  it("enforces output_bytes before expanding large raw config tails", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "string",
          config: { size: 2048 },
          entries: [{ name: "k", typed: [0x10, 1] }],
        },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x14, 0x08]));
    expect(type).toBeGreaterThan(0);
    bytes.fill(0xab, type + 20 + 60, type + 20 + 2048);
    const path = await writeDocument(bytes);
    const reader = new ArscArtifactReader(path, undefined, {
      file_bytes: 64 * 1024 * 1024,
      packages: 256,
      strings: 0x100000,
      string_bytes: 64 * 1024 * 1024,
      entries: 0x100000,
      output_bytes: 512,
    });
    try {
      await expect(list(reader)).rejects.toMatchObject({
        reason: "limit",
        readerLimit: expect.objectContaining({
          parameter: "artifact_limits.arsc.output_bytes",
          effective_value: 512,
          unit: "bytes",
        }),
      });
    } finally {
      await reader.close();
    }
  });
});

describe("arsc entry layouts", () => {
  it("decodes sparse entry slots pairing index and offset", async () => {
    const bytes = buildArsc({
      values: ARSC_BASIC_VALUES,
      types: [
        {
          name: "string",
          layout: "sparse",
          entries: [
            { index: 2, name: "app_name", typed: [0x03, 0] },
            { index: 7, name: "theme", typed: [0x01, 0x7f0d0001] },
          ],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain(
        'id="0x7f010002" name="app_name" value="Fanqie Novel"',
      );
      expect(xml).toContain('id="0x7f010007" name="theme" value="@0x7f0d0001"');
    });
  });

  it("decodes offset16 entry slots in 4-byte units", async () => {
    const bytes = buildArsc({
      values: ARSC_BASIC_VALUES,
      types: [
        {
          name: "string",
          layout: "offset16",
          entries: [
            { name: "app_name", typed: [0x03, 0] },
            { name: "theme", typed: [0x01, 0x7f0d0001] },
          ],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain('name="app_name" value="Fanqie Novel"');
      expect(xml).toContain('id="0x7f010001" name="theme"');
    });
  });

  it("decodes compact entries without a trailing Res_value", async () => {
    const bytes = buildArsc({
      values: ARSC_BASIC_VALUES,
      types: [
        {
          name: "string",
          layout: "compact",
          entries: [
            { name: "app_name", typed: [0x03, 0] },
            { name: "theme", typed: [0x01, 0x7f0d0001] },
          ],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain('name="app_name" value="Fanqie Novel"');
      expect(xml).toContain('id="0x7f010001" name="theme"');
    });
  });

  it("decodes sparse and offset16 types mixing compact simple entries and full bags", async () => {
    const bytes = buildArsc({
      values: ARSC_BASIC_VALUES,
      types: [
        {
          name: "string",
          layout: "sparse",
          entries: [
            { index: 3, name: "app_name", compact: true, typed: [0x03, 0] },
            {
              index: 9,
              name: "gravityBag",
              parent: 0x7f010001,
              items: [[0x01010000, 0x10, 0x11]],
            },
          ],
        },
        {
          name: "attr",
          layout: "offset16",
          entries: [
            { name: "versionCode", compact: true, typed: [0x10, 7] },
            { name: "theme", typed: [0x01, 0x7f0d0001] },
          ],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain(
        'id="0x7f010003" name="app_name" value="Fanqie Novel"',
      );
      expect(xml).toContain(
        'id="0x7f010009" name="gravityBag" parent="0x7f010001"',
      );
      expect(xml).toContain('id="0x7f020000" name="versionCode" value="7"');
      expect(xml).toContain('id="0x7f020001" name="theme" value="@0x7f0d0001"');
    });
  });

  it("rejects an entry combining compact and complex flags", async () => {
    const bytes = buildArsc({
      values: ARSC_BASIC_VALUES,
      types: [
        {
          name: "string",
          layout: "compact",
          entries: [{ name: "app_name", typed: [0x03, 0] }],
        },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]));
    expect(type).toBeGreaterThan(0);
    const entriesStart = bytes.readUInt32LE(type + 16);
    bytes.writeUInt8(0x09, type + entriesStart + 2);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects conflicting sparse+offset16 layout flags", async () => {
    const bytes = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]));
    expect(type).toBeGreaterThan(0);
    bytes.writeUInt8(0x03, type + 9);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects a simple entry with an invalid Res_value header", async () => {
    const bytes = buildArsc({
      types: [
        { name: "attr", entries: [{ name: "versionCode", typed: [0x10, 3] }] },
      ],
    });
    const type = bytes.indexOf(Buffer.from([0x01, 0x02, 0x30, 0x00]));
    expect(type).toBeGreaterThan(0);
    const entriesStart = bytes.readUInt32LE(type + 16);
    const entryBase = type + entriesStart;
    bytes.writeUInt16LE(4, entryBase + 8);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("rejects a type-spec flag count above the entry bound", async () => {
    const bytes = buildArsc({
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
    });
    const spec = bytes.indexOf(Buffer.from([0x02, 0x02, 0x10, 0x00]));
    expect(spec).toBeGreaterThan(0);
    bytes.writeUInt32LE(0x100001, spec + 12);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "limit" });
    });
  });

  it("fails closed on pool strings XML cannot represent", async () => {
    const bytes = buildArsc({
      types: [
        {
          name: "attr",
          entries: [{ name: "badname", typed: [0x10, 1] }],
        },
      ],
    });
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("fails closed on package names XML cannot represent", async () => {
    const bytes = buildArsc({
      packageName: "com.example.app",
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
    });
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });

  it("accepts a 284-byte package header without typeIdOffset", async () => {
    const bytes = buildArsc({
      packageHeaderSize: 284,
      types: ARSC_BASIC_TYPES,
      values: ARSC_BASIC_VALUES,
    });
    await withReader(bytes, async (reader) => {
      const xml = await xmlOf(reader);
      expect(xml).toContain('<package id="0x0000007f"');
      expect(xml).toContain('name="app_name"');
    });
  });

  it("marks trailing carrier bytes as unknown coverage", async () => {
    const bytes = Buffer.concat([basicBytes(), Buffer.from([1, 2, 3, 4])]);
    await withReader(bytes, async (reader) => {
      let coverage:
        | { status: string; limitations: readonly string[] }
        | undefined;
      await list(reader, {
        onCoverage: (c) => {
          coverage = c;
        },
      });
      expect(coverage?.status).toBe("unknown");
      expect(coverage?.limitations.join(" ")).toContain("trailing bytes");
    });
  });

  it("rejects package string-pool offsets pointing inside the package header", async () => {
    const bytes = basicBytes();
    const pkg = bytes.indexOf(Buffer.from([0x00, 0x02, 0x20, 0x01]));
    expect(pkg).toBeGreaterThan(0);
    bytes.writeUInt32LE(16, pkg + 268);
    await withReader(bytes, async (reader) => {
      await expect(list(reader)).rejects.toMatchObject({ reason: "malformed" });
    });
  });
});
