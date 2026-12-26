import { describe, expect, it } from "vitest";

import { buildErofsImage } from "../../tests/fixtures/erofsImage.js";
import { buildExt4Image } from "../../tests/fixtures/ext4Image.js";
import {
  recognizeArtifactFormat,
  recognizeBoundedArtifactFormat,
} from "./artifactFormatRecognition.js";
import { buildIso9660Image } from "./iso9660/iso9660.fixture.js";
import { parseVpkHeader, vpkEntries, type VpkEntry } from "./vpk.js";
import {
  VPK_FIXTURE_ENTRIES,
  vpk,
  type VpkFixtureEntry,
} from "./vpk.fixture.js";

const parse = (image: Buffer) => {
  const header = parseVpkHeader(image.subarray(0, 28), image.length);
  const tree = image.subarray(
    header.headerBytes,
    header.headerBytes + header.treeBytes,
  );
  const entries: VpkEntry[] = [];
  let pathBytes = 0;
  let pauses = 0;
  const parsed = vpkEntries(tree, header, (bytes) => {
    pathBytes += bytes;
  });
  let next = parsed.next();
  for (; !next.done; next = parsed.next())
    if (next.value === "pause") pauses += 1;
    else entries.push(next.value);
  return { header, entries, consumed: next.value, pathBytes, pauses };
};

const recognize = (bytes: Buffer) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
  });

const recognizedFormats = (image: Buffer) => {
  const input = {
    prefix: image.subarray(0, 4096),
    fileSize: image.length,
    iso9660Descriptor: image.subarray(32768, 32775),
  };
  return [
    recognizeArtifactFormat({ ...input, espFlashLayout: false })?.format,
    recognizeBoundedArtifactFormat({ ...input, xmlPlistSignature: false }),
  ];
};

const one = (entry: Partial<VpkFixtureEntry>): Buffer =>
  vpk([{ extension: "txt", directory: "d", name: "n", ...entry }]);

const refusal = (kind: string, field: string) =>
  expect.objectContaining({
    failure: expect.objectContaining({ kind, format: "vpk", field }),
  });

describe("VPK directory", () => {
  it.each([
    ["extensions", "x\0\0".repeat(100_000)],
    ["directories", `x\0${"d\0\0".repeat(100_000)}\0`],
  ])("pauses while it walks empty %s", (_, leadingTree) => {
    const { entries, pauses, consumed, header } = parse(
      vpk(VPK_FIXTURE_ENTRIES, { leadingTree }),
    );
    expect(pauses).toBe(4);
    expect(entries).toHaveLength(VPK_FIXTURE_ENTRIES.length);
    expect(consumed).toBe(header.treeBytes);
  });

  it.each([1, 2])(
    "lists version %i members with their stored ranges",
    (version) => {
      const image = vpk(VPK_FIXTURE_ENTRIES, { version });
      const { header, entries, consumed } = parse(image);
      expect(header.version).toBe(version);
      expect(header.sections).toEqual(
        version === 1
          ? null
          : {
              file_data_bytes: 22,
              archive_md5_bytes: 0,
              other_md5_bytes: 48,
              signature_bytes: 0,
            },
      );
      expect(consumed).toBe(header.treeBytes);
      const content = ({ ranges }: VpkEntry): string | null =>
        ranges === null
          ? null
          : ranges
              .map(({ offset, length }) =>
                image.subarray(offset, offset + length).toString("latin1"),
              )
              .join("|");
      expect(
        entries.map((entry) => [
          entry.path,
          entry.metadata.storage,
          entry.bytes,
          content(entry),
        ]),
      ).toEqual([
        ["scripts/items/readme.txt", "data-section", 13, "embedded text"],
        ["materials/wall.vmt", "tree", 18, "LightmappedGeneric"],
        ["materials/wall.vtf", "tree-and-data-section", 10, "VTF\0|pixels"],
        ["models/crate.mdl", "archive", 104, null],
        ["LICENSE", "data-section", 3, "MIT"],
      ]);
      expect(entries[0]?.metadata.declared_crc32).toBe(0x1122_3344);
      expect(entries[3]?.metadata).toMatchObject({
        archive_index: 3,
        data_offset: 0x200,
        data_bytes: 100,
        preload_bytes: 4,
      });
    },
  );

  it("reads a space as an absent file name", () => {
    const { entries } = parse(one({ extension: "gitignore", name: " " }));
    expect(entries.map(({ path }) => path)).toEqual(["d/.gitignore"]);
  });

  it("charges the UTF-8 bytes of every full path", () => {
    const { entries, pathBytes } = parse(
      vpk([
        ...VPK_FIXTURE_ENTRIES,
        { extension: "txt", directory: "sprach/größe", name: "ä" },
        { extension: "gitignore", directory: " ", name: " " },
      ]),
    );
    expect(pathBytes).toBe(
      entries.reduce((sum, { path }) => sum + Buffer.byteLength(path), 0),
    );
  });

  it("refuses an entry with neither name nor extension", () => {
    expect(() => parse(one({ extension: " ", name: " " }))).toThrow(
      refusal("malformed", "file name"),
    );
  });

  it("refuses an entry without the 0xffff terminator", () => {
    expect(() => parse(one({ terminator: 0 }))).toThrow(
      refusal("malformed", "entry-terminator"),
    );
  });

  it("refuses preload bytes that run past the tree", () => {
    const image = one({ preload: Buffer.from("abc") });
    const record = image.indexOf("n\0") + 2;
    image.writeUInt16LE(0x4000, record + 4);
    expect(() => parse(image)).toThrow(refusal("malformed", "preload"));
  });

  it("refuses a tree that ends inside a string or an entry", () => {
    const image = one({});
    const treeAt = 28;
    for (const [bytes, field] of [
      [2, "extension"],
      [12, "entry"],
    ] as const) {
      const cut = Buffer.from(image);
      cut.writeUInt32LE(bytes, 8);
      expect(() => parse(cut), `${String(treeAt)}+${String(bytes)}`).toThrow(
        refusal("malformed", field),
      );
    }
  });

  it("reports a header or tree the file ends inside as truncated", () => {
    const image = vpk();
    expect(() => parse(image.subarray(0, 20))).toThrow(
      refusal("truncated", "header"),
    );
    expect(() => parse(image.subarray(0, 60))).toThrow(
      refusal("truncated", "tree"),
    );
  });

  it("recognizes versions 1 and 2 only", () => {
    expect(recognize(vpk())).toMatchObject({
      state: "recognized",
      format: "vpk",
    });
    expect(recognize(vpk([], { version: 1 }))).toMatchObject({
      state: "recognized",
      format: "vpk",
    });
    expect(recognize(vpk([], { version: 0x0003_0002 }))).toBeUndefined();
  });

  it.each([
    ["ext4", () => buildExt4Image([]).bytes],
    ["erofs", () => buildErofsImage([]).bytes],
    ["iso9660", () => buildIso9660Image().bytes],
  ] as const)(
    "recognizes %s behind a header whose tree does not fit the file",
    (format, build) => {
      const image = build();
      expect(recognizedFormats(image)).toEqual([format, format]);
      for (const [version, headerBytes] of [
        [1, 12],
        [2, 28],
      ] as const) {
        vpk([], { version }).copy(image, 0, 0, headerBytes);
        const available = image.length - headerBytes;
        for (const treeBytes of [available + 1, 0xffff_fff0]) {
          image.writeUInt32LE(treeBytes, 8);
          expect(recognizedFormats(image)).toEqual([format, format]);
        }
        image.writeUInt32LE(available, 8);
        expect(recognizedFormats(image)).toEqual(["vpk", "vpk"]);
      }
    },
  );

  it.each([1, 2])(
    "recognizes a cut version %i package that holds no other format",
    (version) => {
      const image = vpk(VPK_FIXTURE_ENTRIES, { version });
      for (const bytes of [8, 11, 20, 60])
        expect(
          recognizedFormats(image.subarray(0, bytes)),
          String(bytes),
        ).toEqual(["vpk", "vpk"]);
    },
  );
});
