import { getEventListeners, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { observedFileInventoryEvidence } from "../../tests/fixtures/artifactComparisonInventory.js";
import { createHash } from "node:crypto";
import { buffer } from "node:stream/consumers";
import { Readable } from "node:stream";
import { deflateSync, gzipSync, inflateSync } from "node:zlib";

import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import {
  collectEntries,
  collectEntriesWithCoverage,
} from "../../tests/fixtures/artifactEntries.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { compareArtifacts } from "../domain/artifactComparison.js";
import { macosPkgMetadataSchema } from "../domain/formatMetadata/macosPkgMetadata.js";
import {
  MACOS_PKG_MAX_CPIO_MEMBERS,
  MACOS_PKG_MAX_METADATA_RECORDS,
  MACOS_PKG_MAX_TOC_PATH_BYTES,
  MACOS_PKG_MAX_TOTAL_METADATA_XML_BYTES,
} from "../domain/macosPkgFormat.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  XML_ELEMENT_DEPTH_ALLOWANCE,
  XML_ELEMENT_DEPTH_LIMIT,
} from "../domain/xmlDocument.js";
import { translateArtifactFailure } from "../resources/index.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
} from "../resources/ArtifactReader.js";
import { MacosPkgArtifactReader } from "./MacosPkgArtifactReader.js";
import { parseXarHeader } from "./macosPkg/XarHeader.js";
import { xarHeapCoverage } from "./macosPkg/XarHeapCoverage.js";
import {
  createBoundedXarInflate,
  inflateXarMemberBytes,
} from "./macosPkg/XarInflate.js";

vi.mock("./macosPkg/XarInflate.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./macosPkg/XarInflate.js")>();
  return {
    ...actual,
    inflateXarMemberBytes: vi.fn(actual.inflateXarMemberBytes),
    createBoundedXarInflate: vi.fn(actual.createBoundedXarInflate),
  };
});
import {
  buildBadCpioPackage,
  buildBadInflatePackage,
  buildComponentPackage,
  buildDuplicatePathPackage,
  buildExpandingPayloadsProductArchive,
  buildExtractedSizeMismatchGzipPackage,
  buildGzipPackageInfo,
  buildHeapOutOfBoundsPackage,
  buildMultiComponentProductArchive,
  buildOversizeArchivedGzipPackage,
  buildOversizeArchivedUnsupportedPackage,
  buildOversizeDeclaredGzipPackage,
  buildOversizeTocPackage,
  buildPbzxPayloadPackage,
  buildProductArchive,
  buildSignedProductArchive,
  buildSpecialMemberPayloadPackage,
  buildStapledTicketTrailer,
  buildTocPastEofPackage,
  truncatedPkgHeader,
  buildCpioOdc,
  appleDoubleHardLinkMembers,
  appleDoubleResourceFork,
  gzipCpio,
  gzipEmptyCpioMembers,
  buildXar,
  assembleXar,
} from "./macosPkg/MacosPkg.fixture.js";
import {
  CPIO_ODC_HEADER_BYTES,
  detectPayloadCompression,
  inventoryCompressedArchive,
  parseCpioOdcPrefix,
} from "./macosPkg/CpioOdc.js";

const unknownCoverage = (limitations?: unknown) => [
  expect.objectContaining({
    status: "unknown",
    ...(limitations === undefined ? {} : { limitations }),
  }),
];

const writePkg = (name: string, bytes: Buffer): Promise<string> =>
  createTestTempFile("rea-macos-pkg-", name, bytes);

const entriesOf = async (
  bytes: Buffer,
  name = "fixture.pkg",
  expandedBytes?: number,
) => {
  const path = await writePkg(name, bytes);
  const reader = closedAfterTest(
    new MacosPkgArtifactReader(path, undefined, expandedBytes),
  );
  const { entries, coverage } = await collectEntriesWithCoverage(reader);
  return { reader, entries, coverage, path };
};

it("refuses cpio members past the member allowance without claiming a total", () => {
  const archive = buildCpioOdc(
    Array.from({ length: 5 }, (_, index) => ({
      name: `f${String(index)}`,
      mode: 0o100644,
      data: Buffer.from("x"),
    })),
  );
  const parsed = parseCpioOdcPrefix(archive, 2, 2);
  expect(parsed.members).toHaveLength(2);
  expect(parsed.failure).toMatchObject({
    kind: "limit",
    failure: { limit: { name: "macos_pkg_cpio_members", maximum: 2 } },
  });
  expect(parsed.failure).not.toHaveProperty("failure.limit.required");
});

it("round-trips odc cpio members including a symlink", () => {
  const archive = buildCpioOdc([
    { name: "hello.txt", mode: 0o100644, data: Buffer.from("hi") },
    { name: "link", mode: 0o120777, data: Buffer.from("hello.txt") },
  ]);
  const parsed = parseCpioOdcPrefix(archive);
  expect(parsed.failure).toBeNull();
  expect(parsed.members).toMatchObject([
    {
      name: "hello.txt",
      kind: "file",
      size: 2,
    },
    {
      name: "link",
      kind: "symlink",
      symlinkTarget: "hello.txt",
    },
  ]);
});

it("resolves single-body cpio hard-link aliases and retires completed groups", () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const parsed = parseCpioOdcPrefix(
    buildCpioOdc([
      { ...linked, name: "alias.txt" },
      { ...linked, name: "original.txt", data: Buffer.from("retained") },
      { ...linked, name: "empty.txt" },
      { ...linked, name: "empty-alias.txt" },
      { ...linked, device: 8, name: "other-device.txt" },
    ]),
  );
  expect(parsed.failure).toBeNull();
  expect(parsed.aliasBytes).toBe(8);
  expect(parsed.members.map((member) => member.contents?.toString())).toEqual([
    "retained",
    "retained",
    "",
    "",
    "",
  ]);

  const disagreeing = parseCpioOdcPrefix(
    buildCpioOdc([
      { ...linked, links: 3, name: "first.txt", data: Buffer.from("first") },
      { ...linked, links: 3, name: "second.txt", data: Buffer.from("second") },
      { ...linked, links: 3, name: "unresolved.txt" },
    ]),
  );
  expect(disagreeing.failure).toBeNull();
  expect(
    disagreeing.members.map((member) => member.contents?.toString()),
  ).toEqual(["first", "second", undefined]);
});

const cpioMemberContents = (members: Parameters<typeof buildCpioOdc>[0]) => {
  const parsed = parseCpioOdcPrefix(buildCpioOdc(members));
  expect(parsed.failure).toBeNull();
  return new Map(
    parsed.members.map((member) => [member.name, member.contents]),
  );
};

it("keeps AppleDouble bytes out of cpio data bodies when an inode is reused", () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const metadata = appleDoubleResourceFork();

  const combined = cpioMemberContents(appleDoubleHardLinkMembers(metadata));
  expect(combined.get("._ordinary")?.toString()).toBe("A");
  expect(combined.get("./base")?.toString()).toBe("C");
  expect(combined.get("._alias")?.length).toBe(0);
  expect(combined.get("._base")?.equals(metadata)).toBe(true);

  const aliasFirst = cpioMemberContents([
    { ...linked, name: "alias", data: Buffer.from("C") },
    { ...linked, name: "._alias" },
    { ...linked, name: "._base", data: metadata },
    { ...linked, name: "base" },
  ]);
  expect(aliasFirst.get("base")?.toString()).toBe("C");
  expect(aliasFirst.get("._alias")?.length).toBe(0);

  const empty = cpioMemberContents([
    { ...linked, name: "empty.txt" },
    { ...linked, name: "._empty.txt", data: metadata },
    { ...linked, name: "empty-alias.txt" },
    { ...linked, name: "._empty-alias.txt", data: metadata },
  ]);
  expect(empty.get("empty.txt")?.length).toBe(0);
  expect(empty.get("empty-alias.txt")?.length).toBe(0);
  expect(empty.get("._empty.txt")?.equals(metadata)).toBe(true);
  expect(empty.get("._empty-alias.txt")?.equals(metadata)).toBe(true);
});

it("preserves an unresolved AppleDouble sidecar at a partial cpio boundary", () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const metadata = appleDoubleResourceFork();
  const archive = buildCpioOdc([
    { ...linked, name: "._original", data: metadata },
    { ...linked, name: "original", data: Buffer.from("hello") },
    { ...linked, name: "._alias" },
  ]);
  const parsed = parseCpioOdcPrefix(
    archive.subarray(0, archive.length - CPIO_ODC_HEADER_BYTES - 11),
  );
  expect(parsed.failure).not.toBeNull();
  expect(parsed.members.at(-1)?.name).toBe("._alias");
  expect(parsed.members.at(-1)?.contents).toBeNull();
});

it("resolves a maximum-size cpio hard-link group in one bounded pass", () => {
  const members = Array.from({ length: 4096 }, (_, index) => ({
    name: `f${String(index)}`,
    mode: 0o100644,
    device: 7,
    inode: 12,
    links: 4096,
    ...(index === 0 ? { data: Buffer.from("x") } : {}),
  }));
  const parsed = parseCpioOdcPrefix(buildCpioOdc(members));
  expect(parsed.failure).toBeNull();
  expect(parsed.aliasBytes).toBe(4095);
  expect(parsed.members.at(-1)?.contents?.toString()).toBe("x");
});

it("resolves a large hard-link group with many trailing AppleDouble sidecars", () => {
  const metadata = appleDoubleResourceFork();
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2048 };
  const members = [
    ...Array.from({ length: 2048 }, (_, index) => ({
      ...linked,
      name: `f${String(index)}`,
      ...(index === 0 ? { data: Buffer.from("x") } : {}),
    })),
    ...Array.from({ length: 2048 }, (_, index) => ({
      ...linked,
      name: `._f${String(index)}`,
      data: metadata,
    })),
  ];
  const parsed = parseCpioOdcPrefix(buildCpioOdc(members));
  expect(parsed.failure).toBeNull();
  expect(parsed.aliasBytes).toBe(2047);
  expect(parsed.members[2047]?.contents?.toString()).toBe("x");
  expect(parsed.members.at(-1)?.contents?.equals(metadata)).toBe(true);
});

it("consumes a trailing AppleDouble sidecar so the next hard-link group resolves", () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const metadata = appleDoubleResourceFork();
  const contents = cpioMemberContents([
    { ...linked, name: "a1", data: Buffer.from("A") },
    { ...linked, name: "a2" },
    { ...linked, name: "._a1", data: metadata },
    { ...linked, name: "b1", data: Buffer.from("B") },
    { ...linked, name: "b2" },
    { ...linked, name: "c1", data: Buffer.from("C") },
  ]);
  expect(contents.get("a2")?.toString()).toBe("A");
  expect(contents.get("b2")?.toString()).toBe("B");
  expect(contents.get("._a1")?.equals(metadata)).toBe(true);
  expect(contents.get("c1")?.toString()).toBe("C");
});

it("preserves a completed group before an ambiguous empty ._ file on a reused inode", () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const metadata = appleDoubleResourceFork();
  const contents = cpioMemberContents([
    { ...linked, name: "a1", data: Buffer.from("A") },
    { ...linked, name: "a2" },
    { ...linked, name: "._a1", data: metadata },
    { ...linked, name: "._a2" },
    { ...linked, name: "b1", data: Buffer.from("B") },
  ]);
  expect(contents.get("a2")?.toString()).toBe("A");
  expect(contents.get("._a1")?.equals(metadata)).toBe(true);
  expect(contents.get("._a2")).toBeNull();
  expect(contents.get("b1")?.toString()).toBe("B");
});

const gzipPayload = gzipCpio([
  { name: "file", mode: 0o100644, data: Buffer.from("x") },
]);

it.each([
  ["a gzip header cut after its magic", gzipPayload.subarray(0, 2)],
  ["a gzip stream cut in its compressed data", gzipPayload.subarray(0, 20)],
  ["a gzip stream cut in its trailer", gzipPayload.subarray(0, -1)],
] as const)("reports %s as a truncated gzip payload", (_name, bytes) => {
  expect(inventoryCompressedArchive(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: { format: "macos-pkg", field: "gzip" },
    },
  });
});

it("keeps a corrupt gzip checksum malformed", () => {
  const bytes = Buffer.from(gzipPayload);
  const crcOffset = bytes.length - 8;
  bytes.writeUInt32LE((bytes.readUInt32LE(crcOffset) ^ 1) >>> 0, crcOffset);
  expect(inventoryCompressedArchive(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "malformed",
      failure: { format: "macos-pkg", field: "gzip" },
    },
  });
});

it("keeps a gzip decode limit distinct from truncation", () => {
  expect(inventoryCompressedArchive(gzipPayload, 16)).toMatchObject({
    ok: false,
    error: {
      kind: "limit",
      failure: {
        format: "macos-pkg",
        field: "gzip",
        limit: { name: "macos_pkg_cpio_archive_bytes", maximum: 16 },
      },
    },
  });
});

it("reports a Payload cut inside its odc magic as a truncated cpio header", async () => {
  const { reader, coverage } = await entriesOf(
    buildXar({
      files: [{ path: "Payload", bytes: Buffer.from("07070", "latin1") }],
    }),
    "short-odc-payload.pkg",
  );
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "cpio-malformed",
      path: "Payload",
      message: "cpio odc header is truncated",
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it("reports a Payload cut inside its gzip header as a gzip-inflate refusal", async () => {
  const { reader, coverage } = await entriesOf(
    buildXar({
      files: [{ path: "Payload", bytes: Buffer.from([0x1f, 0x8b]) }],
    }),
    "short-gzip-payload.pkg",
  );
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "gzip-inflate",
      path: "Payload",
      message: expect.stringContaining("truncated"),
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it("reports a Payload cut inside its gzip magic as a truncated gzip stream", async () => {
  const bytes = Buffer.from([0x1f]);
  expect(detectPayloadCompression(bytes)).toBe("gzip-cpio-odc");
  expect(inventoryCompressedArchive(bytes)).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: {
        kind: "truncated",
        format: "macos-pkg",
        field: "gzip",
        detail: "gzip payload is truncated before the gzip stream ends",
      },
    },
  });
  const { reader, coverage } = await entriesOf(
    buildXar({ files: [{ path: "Payload", bytes }] }),
    "cut-gzip-magic-payload.pkg",
  );
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "gzip-inflate",
      path: "Payload",
      message: "gzip payload is truncated before the gzip stream ends",
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it("keeps a longer Payload that diverges inside the gzip magic unsupported", async () => {
  const bytes = Buffer.concat([Buffer.from([0x1f, 0x00]), Buffer.alloc(32)]);
  expect(detectPayloadCompression(bytes)).toBe("unsupported");
  const { reader } = await entriesOf(
    buildXar({ files: [{ path: "Payload", bytes }] }),
    "diverged-gzip-magic-payload.pkg",
  );
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "unsupported-compression",
      path: "Payload",
    }),
  ]);
});

it("recognizes only the exact odc magic at the start of a raw payload", () => {
  const bytes = buildCpioOdc([{ name: "file", mode: 0o100644 }]);
  expect(detectPayloadCompression(bytes)).toBe("cpio-odc");
  bytes[0] = 0xb0;
  expect(detectPayloadCompression(bytes)).toBe("unsupported");
  const parsed = parseCpioOdcPrefix(bytes);
  expect(parsed.members).toEqual([]);
  expect(parsed.failure?.failure).toMatchObject({
    kind: "malformed",
    field: "cpio",
  });
});

it.each(["0", "07", "07070"] as const)(
  "reports the cut odc magic %s as a truncated cpio header",
  (magic) => {
    const bytes = Buffer.from(magic, "latin1");
    expect(detectPayloadCompression(bytes)).toBe("cpio-odc");
    expect(inventoryCompressedArchive(bytes)).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        failure: {
          format: "macos-pkg",
          field: "cpio",
          detail: "cpio odc header is truncated",
        },
      },
    });
  },
);

it("reports odc truncation extents for a header, member name and member body", () => {
  const header = inventoryCompressedArchive(Buffer.from("07070", "latin1"));
  expect(header).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "truncated",
        field: "cpio",
        offset: 0,
        extent: { availableBytes: 5, requiredBytes: CPIO_ODC_HEADER_BYTES },
      },
    },
  });
  const archive = buildCpioOdc([
    { name: "a", mode: 0o100644, data: Buffer.from("hello") },
  ]);
  const cutName = archive.subarray(0, CPIO_ODC_HEADER_BYTES + 1);
  expect(inventoryCompressedArchive(cutName)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "truncated",
        field: "name",
        offset: CPIO_ODC_HEADER_BYTES,
        extent: { availableBytes: 1, requiredBytes: 2 },
      },
    },
  });
  const cutBody = archive.subarray(0, CPIO_ODC_HEADER_BYTES + 2 + 3);
  expect(inventoryCompressedArchive(cutBody)).toMatchObject({
    ok: false,
    error: {
      failure: {
        kind: "truncated",
        field: "filesize",
        offset: CPIO_ODC_HEADER_BYTES + 2,
        extent: { availableBytes: 3, requiredBytes: 5 },
      },
    },
  });
});

it("keeps a short non-matching odc prefix unsupported", () => {
  expect(detectPayloadCompression(Buffer.from("0707x", "latin1"))).toBe(
    "unsupported",
  );
});

it.each([
  [0, "cpio"],
  [18, "mode"],
  [65, "filesize"],
] as const)(
  "keeps only the valid prefix before a high-bit byte at odc offset %i (%s)",
  (offset, field) => {
    const bytes = buildCpioOdc([
      { name: "first.txt", mode: 0o100644, data: Buffer.from("first") },
      { name: "second.txt", mode: 0o100644 },
    ]);
    const secondHeader = CPIO_ODC_HEADER_BYTES + "first.txt\0".length + 5;
    const index = secondHeader + offset;
    bytes[index] = bytes.readUInt8(index) | 0x80;
    const parsed = parseCpioOdcPrefix(bytes);
    expect(parsed.members.map((member) => member.name)).toEqual(["first.txt"]);
    expect(parsed.failure?.failure).toMatchObject({ kind: "malformed", field });
  },
);

it("refuses cpio files with malformed hard-link identity fields", () => {
  const archive = buildCpioOdc([
    { name: "first.txt", mode: 0o100644, data: Buffer.from("first") },
    { name: "second.txt", mode: 0o100644, device: 7, inode: 12, links: 2 },
  ]);
  const secondHeader = CPIO_ODC_HEADER_BYTES + "first.txt\0".length + 5;
  const badLinks = Buffer.from(archive);
  badLinks.write("000008", secondHeader + 36, "ascii");
  const parsed = parseCpioOdcPrefix(badLinks);
  expect(parsed.failure).not.toBeNull();
  expect(parsed.members.map((member) => member.name)).toEqual(["first.txt"]);
  const badInode = Buffer.from(archive);
  badInode.write("000009", secondHeader + 12, "ascii");
  expect(parseCpioOdcPrefix(badInode).failure?.failure).toMatchObject({
    kind: "malformed",
    field: "ino",
  });
  const badDevice = Buffer.from(archive);
  badDevice[secondHeader + 6] = 0x38;
  expect(parseCpioOdcPrefix(badDevice).failure?.failure).toMatchObject({
    kind: "malformed",
    field: "dev",
  });
});

it.each([
  ["nlink", 36, "000008"],
  ["rdev", 42, "000008"],
  ["mtime", 48, "00000000008"],
] as const)(
  "refuses a malformed %s field on a cpio odc symlink",
  (field, offset, invalid) => {
    const archive = buildCpioOdc([
      { name: "first.txt", mode: 0o100644, data: Buffer.from("first") },
      { name: "link", mode: 0o120777, data: Buffer.from("first.txt") },
    ]);
    const secondHeader = CPIO_ODC_HEADER_BYTES + "first.txt\0".length + 5;
    archive.write(invalid, secondHeader + offset, "ascii");
    const parsed = parseCpioOdcPrefix(archive);
    expect(parsed.members.map((member) => member.name)).toEqual(["first.txt"]);
    expect(parsed.failure?.failure).toMatchObject({ kind: "malformed", field });
  },
);

it("retains known files and reports ambiguous reused-inode aliases as unavailable", async () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const metadata = appleDoubleResourceFork();
  const { reader, entries, coverage } = await entriesOf(
    buildXar({
      files: [
        {
          path: "Payload",
          bytes: gzipCpio([
            { ...linked, name: "ordinary", data: Buffer.from("A") },
            { ...linked, name: "._ordinary" },
            { ...linked, name: "._base", data: metadata },
            { ...linked, name: "./base" },
            { ...linked, name: "alias", data: Buffer.from("C") },
            { ...linked, name: "._alias" },
          ]),
        },
      ],
    }),
  );
  expect(coverage).toEqual(unknownCoverage());
  for (const path of ["._ordinary", "base", "._alias"]) {
    const entry = entries.find((item) => item.path === `Payload/${path}`)!;
    expect(entry.declaredSize).toBeNull();
    await expect(reader.open(entry)).rejects.toBeInstanceOf(
      ArtifactEntryContentUnavailable,
    );
  }
  for (const [path, body] of [
    ["ordinary", Buffer.from("A")],
    ["alias", Buffer.from("C")],
    ["._base", metadata],
  ] as const) {
    const entry = entries.find((item) => item.path === `Payload/${path}`)!;
    expect(await buffer(await reader.open(entry))).toEqual(body);
  }
});

it("drops empty and dot folders inside cpio member names and their sidecars", async () => {
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const { reader, entries } = await entriesOf(
    buildXar({
      files: [
        {
          path: "Payload",
          bytes: gzipCpio([
            { ...linked, name: "./usr//bin/./tool", data: Buffer.from("T") },
            { ...linked, name: "./usr/bin/alias" },
            {
              ...linked,
              name: "./usr/bin/._tool",
              data: appleDoubleResourceFork(),
            },
          ]),
        },
      ],
    }),
  );
  try {
    for (const path of ["usr/bin/tool", "usr/bin/alias"]) {
      const entry = entries.find((item) => item.path === `Payload/${path}`)!;
      expect((await buffer(await reader.open(entry))).toString()).toBe("T");
    }
  } finally {
    await reader.close();
  }
});

it("withholds ambiguous contents for duplicate and orphan AppleDouble records", () => {
  const link = { mode: 0o100644, inode: 12, links: 2 };
  const meta = Buffer.from("0005160700020000" + "00".repeat(18), "hex");
  const duplicate = parseCpioOdcPrefix(
    buildCpioOdc([
      { ...link, name: "a" },
      { ...link, name: "._a", data: meta },
      { ...link, name: "._a" },
      { ...link, name: "b", data: Buffer.from("B") },
      { ...link, name: "._b" },
    ]),
  );
  expect(duplicate.members.map((member) => member.contents)).toEqual([
    null,
    meta,
    null,
    Buffer.from("B"),
    null,
  ]);
  const orphan = parseCpioOdcPrefix(
    buildCpioOdc([
      { ...link, name: "a", data: Buffer.from("A") },
      { ...link, name: "a-link" },
      { ...link, name: "partial" },
      { ...link, name: "._missing", data: meta },
      { ...link, name: "empty" },
      { ...link, name: "later", data: Buffer.from("B") },
      { ...link, name: "later-link" },
      { ...link, uid: 1, name: "independent", data: Buffer.from("C") },
      { ...link, uid: 1, name: "independent-link" },
    ]),
  );
  expect(orphan.members.map((member) => member.contents)).toEqual([
    Buffer.from("A"),
    Buffer.from("A"),
    null,
    meta,
    null,
    Buffer.from("B"),
    null,
    Buffer.from("C"),
    Buffer.from("C"),
  ]);
  expect(orphan.aliasBytes).toBe(2);
});

it("reports an Apple bundle's release version separately from its build version", async () => {
  const { reader } = await entriesOf(
    buildXar({
      files: [
        {
          path: "PackageInfo",
          bytes: Buffer.from(`<pkg-info identifier="org.example.installer">
  <bundle id="org.example.app" path="./App.app" CFBundleShortVersionString="1.2.3" CFBundleVersion="7"/>
  <bundle id="org.example.helper" path="./Helper.app" CFBundleVersion="14"/>
</pkg-info>`),
        },
      ],
    }),
  );
  const metadata = macosPkgMetadataSchema.parse(reader.formatMetadata());
  expect(metadata.packages[0]?.bundles).toEqual([
    {
      id: "org.example.app",
      path: "./App.app",
      cf_bundle_identifier: null,
      cf_bundle_version: "7",
      cf_bundle_short_version: "1.2.3",
    },
    {
      id: "org.example.helper",
      path: "./Helper.app",
      cf_bundle_identifier: null,
      cf_bundle_version: "14",
    },
  ]);
});

it("keeps exclusive OS version bounds in a product Distribution", async () => {
  const { reader } = await entriesOf(
    buildXar({
      files: [
        {
          path: "Distribution",
          bytes: Buffer.from(`<installer-gui-script minSpecVersion="2">
  <allowed-os-versions><os-version min="11.0" max="12.0"/></allowed-os-versions>
  <volume-check>
    <allowed-os-versions>
      <os-version min="13.0" before="14.2"/>
      <os-version min="15.0"/>
    </allowed-os-versions>
  </volume-check>
</installer-gui-script>`),
        },
      ],
    }),
  );
  const metadata = macosPkgMetadataSchema.parse(reader.formatMetadata());
  expect(metadata.distribution?.allowed_os_versions).toEqual([
    { min: "11.0", max: "12.0" },
    { min: "13.0", max: null, before: "14.2" },
    { min: "15.0", max: null },
  ]);
});

it("inventories a product archive's Distribution, scripts and payload", async () => {
  const { reader, entries, coverage } = await entriesOf(buildProductArchive());
  expect(reader.formatMetadata()).toMatchObject({
    kind: "macos-pkg",
    archive_kind: "product",
    xar: { magic: "xar!", version: 1, checksum_algorithm: "sha1" },
    signature: { present: false, verification: "not_verified" },
    distribution: {
      title: "REA Fixture",
      pkg_refs: [
        expect.objectContaining({
          id: "com.rea.fixture.component",
          version: "1.0.0",
          install_kbytes: 1,
        }),
      ],
      choices: ["default", "component"],
      allowed_os_versions: [{ min: "13.0", max: null }],
      installation_check_script_bytes: expect.any(Number),
      volume_check_script_bytes: expect.any(Number),
    },
    packages: [
      expect.objectContaining({
        identifier: "com.rea.fixture.component",
        version: "1.0.0",
        install_location: "/",
        auth: "root",
        preinstall: "./preinstall",
        postinstall: "./postinstall",
      }),
    ],
    scripts: {
      present: true,
      compression: "gzip-cpio-odc",
      preinstall: true,
      postinstall: true,
    },
    payload: { present: true, compression: "gzip-cpio-odc" },
    bom: { present: true, path: "Component.pkg/Bom" },
  });
  expect(coverage).toEqual([expect.objectContaining({ status: "complete" })]);
  const paths = entries.map((entry) => entry.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      "Distribution",
      "Component.pkg/PackageInfo",
      "Component.pkg/Bom",
      "Component.pkg/Scripts/preinstall",
      "Component.pkg/Scripts/postinstall",
      "Component.pkg/Payload/usr/local/rea/hello.txt",
      "Component.pkg/Payload/usr/local/rea/link",
    ]),
  );
  const hello = entries.find(
    (entry) => entry.path === "Component.pkg/Payload/usr/local/rea/hello.txt",
  );
  expect(hello?.formatMetadata).toMatchObject({
    kind: "macos-pkg-entry",
    role: "payload-member",
    uid: 0,
    gid: 0,
  });
  const link = entries.find(
    (entry) => entry.path === "Component.pkg/Payload/usr/local/rea/link",
  );
  expect(link).toMatchObject({
    kind: "symlink",
    formatMetadata: expect.objectContaining({ symlink_target: "hello.txt" }),
  });
  expect((await buffer(await reader.open(hello!))).toString("utf8")).toBe(
    "hello from payload\n",
  );
  for (const role of ["Scripts", "Payload"]) {
    const stored = entries.find(
      (entry) => entry.sourcePath === `Component.pkg/${role}`,
    );
    expect(stored).toMatchObject({
      path: `Component.pkg/${role}.cpio.gz`,
      kind: "file",
      byteOffset: expect.any(Number),
      formatMetadata: expect.objectContaining({
        role: "xar-file",
        archived_checksum: expect.anything(),
        extracted_checksum: expect.anything(),
      }),
    });
    const bytes = await buffer(await reader.open(stored!));
    expect(bytes.subarray(0, 2).equals(Buffer.from([0x1f, 0x8b]))).toBe(true);
  }
});

it("charges listed scripts and nested bundles to the package-wide record allowance", async () => {
  const scripts = `<postinstall file="./a"/>`.repeat(2_000);
  const nested = `<bundle path="./b"/>`.repeat(2_000);
  const path = await createTestTempFile(
    "rea-macos-pkg-records-",
    "records.pkg",
    buildXar({
      files: [
        { path: "A.pkg", type: "directory" },
        {
          path: "A.pkg/PackageInfo",
          bytes: Buffer.from(
            `<pkg-info identifier="a"><bundle path="./a">${nested}</bundle><scripts>${scripts}</scripts></pkg-info>`,
          ),
        },
        { path: "B.pkg", type: "directory" },
        {
          path: "B.pkg/PackageInfo",
          bytes: Buffer.from(
            `<pkg-info identifier="b">${"<bundle/>".repeat(MACOS_PKG_MAX_METADATA_RECORDS - 4_002)}</pkg-info>`,
          ),
        },
      ],
    }),
  );
  const reader = closedAfterTest(new MacosPkgArtifactReader(path));
  await collectEntries(reader);
  const metadata = reader.formatMetadata();
  expect(metadata?.packages.map(({ identifier }) => identifier)).toEqual(["a"]);
  expect(metadata?.refusals).toMatchObject([
    { code: "oversize", path: "B.pkg/PackageInfo" },
  ]);
});

it("inventories a component-only package", async () => {
  const { reader, entries } = await entriesOf(buildComponentPackage());
  expect(reader.formatMetadata()).toMatchObject({
    archive_kind: "component",
    distribution: null,
    packages: [
      expect.objectContaining({ identifier: "com.rea.fixture.component" }),
    ],
  });
  expect(entries.map((entry) => entry.path)).toEqual(
    expect.arrayContaining(["PackageInfo", "Payload/usr/local/rea/hello.txt"]),
  );
});

it("reports a signed TOC without claiming the signature is valid", async () => {
  const { reader } = await entriesOf(buildSignedProductArchive());
  expect(reader.formatMetadata()?.signature).toMatchObject({
    present: true,
    toc_signature: true,
    algorithm: "RSA",
    certificate_count: 1,
    certificates: [
      { subject_cn: "REA Test Packager", issuer_cn: "REA Test Packager" },
    ],
    verification: "not_verified",
  });
});

it("refuses pbzx payload expansion while keeping PackageInfo and Scripts", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildPbzxPayloadPackage(),
  );
  expect(coverage).toEqual(unknownCoverage());
  const metadata = reader.formatMetadata();
  expect(metadata?.payload).toMatchObject({
    present: true,
    compression: "pbzx",
    members: [],
  });
  expect(metadata?.refusals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "unsupported-compression" }),
    ]),
  );
  expect(metadata?.scripts.preinstall).toBe(true);
  expect(entries.map((entry) => entry.path)).toEqual(
    expect.arrayContaining(["PackageInfo", "Scripts/preinstall", "Payload"]),
  );
  expect(entries.map((entry) => entry.path)).not.toContain(
    "Payload/usr/local/rea/hello.txt",
  );
});

it("keeps a truncated xar header as a typed refusal", async () => {
  const { reader, entries, coverage } = await entriesOf(
    truncatedPkgHeader(),
    "truncated.pkg",
  );
  expect(entries).toEqual([]);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "truncated-header",
      path: null,
      offset: 0,
      extent: {
        availableBytes: truncatedPkgHeader().length,
        requiredBytes: 28,
      },
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it("locates a cut extended header before measuring the TOC", async () => {
  const bytes = buildTocPastEofPackage();
  bytes.writeUInt16BE(40, 4);
  const { reader } = await entriesOf(bytes, "extended.pkg");
  expect(reader.formatMetadata()?.refusals).toMatchObject([
    {
      code: "truncated-header",
      offset: 0,
      extent: { availableBytes: 33, requiredBytes: 40 },
    },
  ]);
});

it("keeps the header when the TOC length extends past EOF", async () => {
  const { reader } = await entriesOf(buildTocPastEofPackage(), "past-eof.pkg");
  expect(reader.formatMetadata()).toMatchObject({
    xar: { header_size: 28, toc_compressed_length: 1024 },
    refusals: [
      expect.objectContaining({
        code: "toc-past-eof",
        offset: 28,
        extent: { availableBytes: 5, requiredBytes: 1024 },
      }),
    ],
  });
});

it("keeps the header when TOC inflate fails", async () => {
  const { reader } = await entriesOf(
    buildBadInflatePackage(),
    "bad-inflate.pkg",
  );
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({ code: "toc-inflate" }),
  ]);
});

it("keeps a member starting beyond EOF out of the inventory", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildHeapOutOfBoundsPackage(),
    "heap-oob.pkg",
  );
  expect(coverage).toEqual(unknownCoverage());
  expect(reader.formatMetadata()?.refusals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "heap-out-of-bounds",
        extent: expect.objectContaining({ availableBytes: 0 }),
      }),
    ]),
  );
  expect(entries.find((entry) => entry.path === "PackageInfo")).toBeUndefined();
});

it.each([0, 3])(
  "measures %i remaining XAR member bytes without losing earlier files",
  async (availableBytes) => {
    const full = buildXar({
      files: [
        { path: "kept", bytes: Buffer.from("ok") },
        { path: "cut", bytes: Buffer.from("12345") },
      ],
    });
    const offset = full.length - 5;
    const { reader, entries, coverage } = await entriesOf(
      full.subarray(0, offset + availableBytes),
      "heap-oob.pkg",
    );
    expect(coverage).toEqual(unknownCoverage());
    expect(reader.formatMetadata()?.refusals).toContainEqual(
      expect.objectContaining({
        code: "heap-out-of-bounds",
        path: "cut",
        offset,
        extent: { availableBytes, requiredBytes: 5 },
      }),
    );
    expect(entries.map((entry) => entry.path)).toEqual(["kept"]);
  },
);

it("keeps PackageInfo when Payload cpio headers are garbage", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildBadCpioPackage(),
    "bad-cpio.pkg",
  );
  expect(coverage).toEqual(unknownCoverage());
  expect(reader.formatMetadata()?.refusals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "cpio-malformed" }),
    ]),
  );
  expect(entries.map((entry) => entry.path)).toContain("PackageInfo");
});

it("keeps members read before a damaged cpio tail next to the refusal", async () => {
  const complete = buildCpioOdc([
    { name: "preinstall", mode: 0o100755, data: Buffer.from("#!/bin/sh\n") },
  ]);
  const trailerless = complete.subarray(0, complete.indexOf("070707", 1));
  const { reader, entries, coverage } = await entriesOf(
    buildXar({
      files: [
        { path: "PackageInfo", bytes: Buffer.from("<pkg-info/>") },
        { path: "Scripts", bytes: gzipSync(trailerless) },
      ],
    }),
    "damaged-tail.pkg",
  );
  const metadata = reader.formatMetadata();
  expect(metadata?.scripts).toMatchObject({
    present: true,
    compression: "gzip-cpio-odc",
    preinstall: true,
    members: [expect.objectContaining({ name: "preinstall" })],
  });
  expect(metadata?.refusals).toEqual([
    expect.objectContaining({
      path: "Scripts",
      message: expect.stringContaining("header is truncated"),
    }),
  ]);
  expect(entries.map((entry) => entry.path)).toContain("Scripts/preinstall");
  expect(coverage).toEqual(unknownCoverage());
});

it("rejects a cpio trailer that declares a member body", () => {
  const archive = buildCpioOdc([]);
  archive.write("00000000001", 65, "ascii");
  expect(parseCpioOdcPrefix(archive).failure).toMatchObject({
    message: expect.stringContaining("trailer declares a non-zero size"),
  });
});

it.each([
  { name: "stored", wrap: (bytes: Buffer) => bytes },
  { name: "gzip", wrap: gzipSync },
])(
  "keeps prior package members when a $name cpio has bytes after its trailer",
  async ({ wrap }) => {
    const archive = buildCpioOdc([
      { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
    ]);
    const padding = Buffer.alloc(512);
    const tail = buildCpioOdc([
      { name: "postinstall", mode: 0o100755, data: Buffer.from("fixture") },
    ]);
    const { reader, coverage, entries } = await entriesOf(
      buildXar({
        files: [
          { path: "Payload", bytes: wrap(Buffer.concat([archive, padding])) },
          {
            path: "Scripts",
            bytes: wrap(Buffer.concat([archive, padding, tail])),
          },
        ],
      }),
      "cpio-tail.pkg",
    );
    expect(entries.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(["Payload/preinstall", "Scripts/preinstall"]),
    );
    expect(entries.some((entry) => entry.path === "Scripts/postinstall")).toBe(
      false,
    );
    expect(reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        path: "Scripts",
        code: "cpio-malformed",
        message: expect.stringContaining(
          `non-zero data at offset ${String(archive.length + padding.length)}`,
        ),
      }),
    ]);
    expect(coverage).toEqual(unknownCoverage());
  },
);

it.each([
  { gap: "zero padding", padding: Buffer.alloc(512) },
  { gap: "no padding", padding: Buffer.alloc(0) },
])(
  "keeps package members and reports bytes after a gzip stream with $gap",
  async ({ padding }) => {
    const archive = gzipSync(
      buildCpioOdc([
        { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
      ]),
    );
    const { reader, coverage, entries } = await entriesOf(
      buildXar({
        files: [
          { path: "Payload", bytes: Buffer.concat([archive, padding]) },
          {
            path: "Scripts",
            bytes: Buffer.concat([archive, padding, Buffer.from("tail")]),
          },
        ],
      }),
      "gzip-tail.pkg",
    );
    try {
      expect(entries.map((entry) => entry.path)).toEqual(
        expect.arrayContaining(["Payload/preinstall", "Scripts/preinstall"]),
      );
      expect(reader.formatMetadata()?.refusals).toEqual([
        {
          code: "gzip-inflate",
          path: "Scripts",
          message: `gzip payload has non-zero data at offset ${String(archive.length + padding.length)} after its gzip stream; remaining bytes were not inventoried`,
        },
      ]);
      expect(coverage).toEqual(unknownCoverage());
    } finally {
      await reader.close();
    }
  },
);

it("reads a Payload split across concatenated gzip members", () => {
  const archive = buildCpioOdc([
    { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
  ]);
  const split = Buffer.concat([
    gzipSync(archive.subarray(0, 90)),
    gzipSync(archive.subarray(90)),
  ]);
  const parsed = inventoryCompressedArchive(split);
  expect(parsed.ok && parsed.value).toMatchObject({
    members: [{ name: "preinstall" }],
    decodedBytes: archive.length,
  });
});

it("names an empty gzip cpio archive by its contents", async () => {
  const { reader, coverage, entries } = await entriesOf(
    buildXar({
      files: [{ path: "Scripts", bytes: gzipSync(buildCpioOdc([])) }],
    }),
    "gzip-empty.pkg",
  );
  try {
    expect(entries.map((entry) => entry.path)).toEqual(["Scripts.cpio.gz"]);
    expect(reader.formatMetadata()?.refusals).toEqual([]);
    expect(coverage).toMatchObject([{ status: "complete" }]);
  } finally {
    await reader.close();
  }
});

it.each([
  {
    cut: "after a member",
    at: (archive: Buffer) => archive.indexOf("070707", 1),
    paths: ["Scripts.cpio.gz", "Scripts/preinstall"],
  },
  { cut: "inside the first member", at: () => 40, paths: ["Scripts"] },
])(
  "reports a damaged second gzip member with the cpio cut $cut",
  async ({ at, paths }) => {
    const archive = buildCpioOdc([
      { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
    ]);
    const first = gzipSync(archive.subarray(0, at(archive)));
    const second = gzipSync(archive.subarray(at(archive)));
    second[1] = 0x8a;
    const { reader, coverage, entries } = await entriesOf(
      buildXar({
        files: [{ path: "Scripts", bytes: Buffer.concat([first, second]) }],
      }),
      "gzip-second-member.pkg",
    );
    try {
      expect(entries.map((entry) => entry.path)).toEqual(paths);
      expect(reader.formatMetadata()?.refusals).toEqual([
        expect.objectContaining({ code: "cpio-malformed", path: "Scripts" }),
        {
          code: "gzip-inflate",
          path: "Scripts",
          message: `gzip payload has non-zero data at offset ${String(first.length)} after its gzip stream; remaining bytes were not inventoried`,
        },
      ]);
      expect(coverage).toEqual(unknownCoverage());
    } finally {
      await reader.close();
    }
  },
);

it.each([
  { name: "stored", wrap: (bytes: Buffer) => bytes },
  { name: "gzip", wrap: gzipSync },
])(
  "keeps prior members when a $name cpio hides bytes in its trailer name",
  async ({ wrap }) => {
    const archive = buildCpioOdc([
      { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
    ]);
    const nameOffset = archive.length - Buffer.byteLength("TRAILER!!!\0");
    const trailerName = Buffer.from("TRAILER!!!\0X");
    const malformed = Buffer.concat([
      archive.subarray(0, nameOffset),
      trailerName,
    ]);
    malformed.write(
      trailerName.length.toString(8).padStart(6, "0"),
      nameOffset - CPIO_ODC_HEADER_BYTES + 59,
      "ascii",
    );
    const { reader, coverage, entries } = await entriesOf(
      buildXar({
        files: [
          { path: "Payload", bytes: wrap(archive) },
          { path: "Scripts", bytes: wrap(malformed) },
        ],
      }),
      "cpio-trailer-name.pkg",
    );
    expect(entries.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(["Payload/preinstall", "Scripts/preinstall"]),
    );
    expect(reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        path: "Scripts",
        code: "cpio-malformed",
        message: expect.stringContaining(
          "trailer name is not exactly NUL-terminated",
        ),
      }),
    ]);
    expect(coverage).toEqual(unknownCoverage());
  },
);

it("keeps earlier Scripts members when a zero cpio namesize leaves no room for the terminator", async () => {
  const archive = buildCpioOdc([
    { name: "preinstall", mode: 0o100755, data: Buffer.from("fixture") },
  ]);
  const offset = archive.indexOf("070707", 1) + 59;
  archive.write("000000", offset, "ascii");
  expect(parseCpioOdcPrefix(archive).failure?.failure).toMatchObject({
    kind: "malformed",
    field: "namesize",
    offset,
  });
  const { reader, coverage, entries } = await entriesOf(
    buildXar({ files: [{ path: "Scripts", bytes: gzipSync(archive) }] }),
  );
  expect(entries.map((entry) => entry.path)).toContain("Scripts/preinstall");
  expect(reader.formatMetadata()?.refusals).toMatchObject([
    { code: "cpio-malformed", path: "Scripts" },
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it.each([
  [0, "cpio-malformed"],
  [4097, "oversize"],
] as const)(
  "distinguishes cpio namesize %i from the package expansion budget",
  async (namesize, code) => {
    const payload = buildCpioOdc([]);
    payload.write(namesize.toString(8).padStart(6, "0"), 59, "ascii");
    const { reader, coverage } = await entriesOf(
      buildXar({
        files: [
          { path: "PackageInfo", bytes: Buffer.from("<pkg-info/>") },
          { path: "Payload", bytes: payload },
        ],
      }),
      "namesize.pkg",
      4096,
    );
    expect(reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        code,
        message: expect.stringContaining(`namesize ${String(namesize)}`),
      }),
    ]);
    expect(coverage).toEqual(
      unknownCoverage(
        expect.not.arrayContaining([
          expect.stringContaining("Did not expand Scripts/Payload"),
        ]),
      ),
    );
  },
);

it("refuses an oversize TOC file count as a capacity limit", async () => {
  const path = await writePkg("oversize.pkg", buildOversizeTocPackage());
  const reader = closedAfterTest(new MacosPkgArtifactReader(path));
  await expect(async () => {
    for await (const _entry of reader.entries()) {
      /* Exhaust the iterator. */
    }
  }).rejects.toMatchObject({ reason: "limit", boundary: "capacity" });
});

it("refuses an oversize declared gzip member without inflating it", async () => {
  vi.mocked(inflateXarMemberBytes).mockClear();
  const { reader, entries } = await entriesOf(
    buildOversizeDeclaredGzipPackage(),
    "oversize-gzip.pkg",
  );
  expect(reader.formatMetadata()?.packages).toEqual([]);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "oversize",
      path: "PackageInfo",
    }),
  ]);
  expect(entries.map((entry) => entry.path)).toContain("PackageInfo");
  expect(inflateXarMemberBytes).not.toHaveBeenCalled();
});

it("refuses an oversize archived gzip range without reading or inflating it", async () => {
  vi.mocked(inflateXarMemberBytes).mockClear();
  const { reader } = await entriesOf(
    buildOversizeArchivedGzipPackage(),
    "oversize-archived-gzip.pkg",
  );
  expect(reader.formatMetadata()?.packages).toEqual([]);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({ code: "oversize", path: "PackageInfo" }),
  ]);
  expect(inflateXarMemberBytes).not.toHaveBeenCalled();
});

it("refuses an unsupported member encoding without reading its archived range", async () => {
  vi.mocked(inflateXarMemberBytes).mockClear();
  const { reader } = await entriesOf(
    buildOversizeArchivedUnsupportedPackage(),
    "oversize-archived-bzip2.pkg",
  );
  expect(reader.formatMetadata()?.packages).toEqual([]);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({ path: "PackageInfo" }),
  ]);
  expect(inflateXarMemberBytes).toHaveBeenCalledWith(
    Buffer.alloc(0),
    "application/x-bzip2",
    expect.any(Number),
    "PackageInfo",
  );
});

it("refuses a gzip member whose decoded size disagrees with the TOC", async () => {
  const { reader, entries } = await entriesOf(
    buildExtractedSizeMismatchGzipPackage(),
    "size-mismatch.pkg",
  );
  expect(reader.formatMetadata()?.packages).toEqual([]);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "extracted-size-mismatch",
      path: "PackageInfo",
    }),
  ]);
  expect(entries.map((entry) => entry.path)).toContain("PackageInfo");
  await expect(
    reader.open(entries.find((entry) => entry.path === "PackageInfo")!),
  ).rejects.toMatchObject({ reason: "unavailable" });
});

it("keeps a size-mismatched member unavailable through shared inspection", async () => {
  const path = await writePkg(
    "size-mismatch-inventory.pkg",
    buildExtractedSizeMismatchGzipPackage(),
  );
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.coverage.status).toBe("unknown");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "macos-pkg",
    refusals: [expect.objectContaining({ code: "extracted-size-mismatch" })],
  });
  expect(
    inventory.occurrences.find((row) => row.logical_path === "PackageInfo"),
  ).toMatchObject({ hash_status: "unavailable" });
});

it("keeps a decoder error separate from a measured XAR expansion refusal", async () => {
  const inflate = createBoundedXarInflate(16, "hello.txt", 8);
  const cause = Object.assign(new Error("window too small"), {
    code: "Z_DATA_ERROR",
  });
  const failed = once(inflate, "error");
  inflate.destroy(cause);
  const [failure] = await failed;
  expect(failure).toMatchObject({
    reason: "malformed",
    parseFailure: { kind: "malformed", format: "macos-pkg", field: "gzip" },
    cause,
  });
  expect(failure).not.toHaveProperty("readerLimit.parameter");
});

it("stops a streamed XAR inflate before it emits past its allowance", async () => {
  const compressed = deflateSync(Buffer.alloc(1024 * 1024));
  const inflate = createBoundedXarInflate(16, "PackageInfo", compressed.length);
  let received = 0;
  inflate.on("data", (chunk: Buffer) => {
    received += chunk.length;
  });
  const done = new Promise<void>((resolve, reject) => {
    inflate.on("end", resolve);
    inflate.on("error", reject);
  });
  Readable.from([compressed]).pipe(inflate);
  await expect(done).rejects.toMatchObject({
    reason: "limit",
    boundary: "memory",
    readerLimit: {
      parameter: "artifact_limits.expanded_bytes",
      effective_value: 16,
      lower_bound: expect.toSatisfy(
        (bound: unknown) => typeof bound === "number" && bound > 16,
      ),
    },
  });
  await expect(done).rejects.not.toHaveProperty("readerLimit.required_value");
  expect(received).toBeLessThanOrEqual(16);
});

it("refuses open() of an oversize gzip member without inflating", async () => {
  vi.mocked(createBoundedXarInflate).mockClear();
  const path = await writePkg("open-oversize.pkg", buildGzipPackageInfo());
  const reader = closedAfterTest(
    new MacosPkgArtifactReader(path, undefined, 16),
  );
  const listed = await collectEntries(reader);
  const pkgInfo = listed.find((entry) => entry.path === "PackageInfo");
  expect(pkgInfo).toBeDefined();
  await expect(reader.open(pkgInfo!)).rejects.toBeInstanceOf(
    ArtifactEntryContentUnavailable,
  );
  expect(createBoundedXarInflate).not.toHaveBeenCalled();
});

it.each(["scripts", "payload"] as const)(
  "retains compression from the first %s archive with members",
  async (role) => {
    const name = role === "scripts" ? "Scripts" : "Payload";
    const member = (name: string) => ({ name, mode: 0o100644 });
    const archives = [
      buildCpioOdc([]),
      gzipCpio([member("preinstall")]),
      buildCpioOdc([member("postinstall")]),
    ];
    const files = archives.map((bytes, i) => ({
      path: String(i) + ".pkg/" + name,
      bytes,
    }));
    const { reader } = await entriesOf(buildXar({ files }));
    const archive = reader.formatMetadata()?.[role];
    expect(archive?.compression).toBe("gzip-cpio-odc");
    const names = archive?.members.map(({ name }) => name);
    expect(names).toEqual(["preinstall", "postinstall"]);
    if (role === "scripts")
      expect(archive).toMatchObject({ preinstall: true, postinstall: true });
  },
);

it("expands Scripts and Payload for every product-archive component", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildMultiComponentProductArchive(),
    "multi.pkg",
  );
  expect(reader.formatMetadata()).toMatchObject({
    archive_kind: "product",
    distribution: { title: "REA Multi" },
    packages: [
      expect.objectContaining({ identifier: "com.rea.fixture.a" }),
      expect.objectContaining({ identifier: "com.rea.fixture.b" }),
    ],
    scripts: { present: true, preinstall: true, postinstall: true },
    payload: { present: true, compression: "gzip-cpio-odc" },
  });
  expect(coverage).toEqual([expect.objectContaining({ status: "complete" })]);
  const paths = entries.map((entry) => entry.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      "A.pkg/Scripts/preinstall",
      "A.pkg/Payload/usr/local/rea/hello.txt",
      "B.pkg/Scripts/preinstall",
      "B.pkg/Payload/usr/local/rea/hello.txt",
    ]),
  );
  const helloA = entries.find(
    (entry) => entry.path === "A.pkg/Payload/usr/local/rea/hello.txt",
  );
  const helloB = entries.find(
    (entry) => entry.path === "B.pkg/Payload/usr/local/rea/hello.txt",
  );
  expect((await buffer(await reader.open(helloA!))).toString("utf8")).toBe(
    "hello from A\n",
  );
  expect((await buffer(await reader.open(helloB!))).toString("utf8")).toBe(
    "hello from B\n",
  );
});

it("names skipped component archives when the expansion budget is exhausted", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildMultiComponentProductArchive(),
    "multi-budget.pkg",
    1,
  );
  expect(coverage).toEqual(
    unknownCoverage(
      expect.arrayContaining([
        expect.stringContaining("Did not expand Scripts/Payload for"),
      ]),
    ),
  );
  expect(coverage[0]).toMatchObject({
    limitations: expect.arrayContaining([
      expect.stringMatching(/A\.pkg\/Scripts.*B\.pkg\/Payload/s),
    ]),
  });
  const paths = entries.map((entry) => entry.path);
  expect(paths).toEqual(
    expect.arrayContaining([
      "A.pkg/Scripts",
      "A.pkg/Payload",
      "B.pkg/Scripts",
      "B.pkg/Payload",
    ]),
  );
  expect(paths).not.toContain("A.pkg/Payload/usr/local/rea/hello.txt");
  expect(paths).not.toContain("B.pkg/Payload/usr/local/rea/hello.txt");
  expect(reader.formatMetadata()?.scripts).toMatchObject({
    present: true,
    compression: "unread",
    members: [],
  });
  expect(reader.formatMetadata()?.payload).toMatchObject({
    present: true,
    compression: "unread",
    members: [],
  });
});

it("admits zlib XAR members in TOC order within one expansion allowance", async () => {
  const mib = 1024 * 1024;
  const bytes = Buffer.alloc(2 * mib, 0x61);
  const { reader, entries, coverage } = await entriesOf(
    buildXar({
      files: [
        { path: "first.bin", encoding: "application/x-gzip", bytes },
        { path: "second.bin", encoding: "application/x-gzip", bytes },
      ],
    }),
    "zlib-resources.pkg",
    3 * mib,
  );
  const first = entries.find((entry) => entry.path === "first.bin")!;
  const second = entries.find((entry) => entry.path === "second.bin")!;
  expect((await buffer(await reader.open(first))).equals(bytes)).toBe(true);
  await expect(reader.open(second)).rejects.toBeInstanceOf(
    ArtifactEntryContentUnavailable,
  );
  expect(coverage).toEqual(
    unknownCoverage([
      ABSENT_STAPLE_LIMITATION,
      expect.stringMatching(/second\.bin.*artifact_limits\.expanded_bytes/u),
    ]),
  );
});

it("charges decoded payload bytes against the shared expansion budget", async () => {
  const decoded = 256 * 1024;
  const { entries, coverage } = await entriesOf(
    buildExpandingPayloadsProductArchive(decoded),
    "expanding-payloads.pkg",
    decoded + decoded / 2,
  );
  const paths = entries.map((entry) => entry.path);
  expect(paths).toContain("A.pkg/Payload/big.bin");
  expect(paths).not.toContain("B.pkg/Payload/big.bin");
  expect(paths).toContain("B.pkg/Payload");
  expect(coverage).toEqual(
    unknownCoverage([
      ABSENT_STAPLE_LIMITATION,
      expect.stringMatching(
        /Did not expand Scripts\/Payload for B\.pkg\/Payload/u,
      ),
    ]),
  );
});

it("charges cpio hard-link aliases against the expansion budget", async () => {
  const body = Buffer.alloc(128 * 1024, 0x61);
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const pkg = buildXar({
    files: [
      {
        path: "PackageInfo",
        bytes: Buffer.from(`<pkg-info identifier="com.rea.alias"/>`),
      },
      {
        path: "Payload",
        bytes: gzipCpio([
          { name: ".", mode: 0o040755 },
          { ...linked, name: "original.bin", data: body },
          { ...linked, name: "alias.bin" },
        ]),
      },
    ],
  });
  const skipped = await entriesOf(pkg, "alias-budget.pkg", 192 * 1024);
  try {
    const paths = skipped.entries.map((entry) => entry.path);
    expect(paths).toContain("Payload");
    expect(paths).not.toContain("Payload/original.bin");
    expect(paths).not.toContain("Payload/alias.bin");
    expect(skipped.coverage).toEqual(
      unknownCoverage(
        expect.arrayContaining([
          expect.stringContaining("Did not expand Scripts/Payload for Payload"),
        ]),
      ),
    );
  } finally {
    await skipped.reader.close();
  }
  const admitted = await entriesOf(
    pkg,
    "alias-budget-admitted.pkg",
    512 * 1024,
  );
  try {
    const alias = admitted.entries.find(
      (entry) => entry.path === "Payload/alias.bin",
    )!;
    expect((await buffer(await admitted.reader.open(alias))).equals(body)).toBe(
      true,
    );
  } finally {
    await admitted.reader.close();
  }
});

it("lets admitted cpio aliases exhaust the budget for a later component", async () => {
  const body = Buffer.alloc(128 * 1024, 0x62);
  const linked = { mode: 0o100644, device: 7, inode: 12, links: 2 };
  const pkg = buildXar({
    files: [
      {
        path: "Distribution",
        bytes: Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<installer-gui-script minSpecVersion="2">
  <title>REA Alias Budget</title>
  <pkg-ref id="com.rea.alias.a" version="1.0.0" installKBytes="1">#A.pkg</pkg-ref>
  <pkg-ref id="com.rea.alias.b" version="1.0.0" installKBytes="1">#B.pkg</pkg-ref>
</installer-gui-script>
`),
      },
      { path: "A.pkg", type: "directory" },
      {
        path: "A.pkg/PackageInfo",
        bytes: Buffer.from(`<pkg-info identifier="com.rea.alias.a"/>`),
      },
      {
        path: "A.pkg/Payload",
        bytes: gzipCpio([
          { name: ".", mode: 0o040755 },
          { ...linked, name: "original.bin", data: body },
          { ...linked, name: "alias.bin" },
        ]),
      },
      { path: "B.pkg", type: "directory" },
      {
        path: "B.pkg/PackageInfo",
        bytes: Buffer.from(`<pkg-info identifier="com.rea.alias.b"/>`),
      },
      {
        path: "B.pkg/Payload",
        bytes: gzipCpio([
          { name: ".", mode: 0o040755 },
          { name: "big.bin", mode: 0o100644, data: body },
        ]),
      },
    ],
  });
  const { entries, coverage } = await entriesOf(
    pkg,
    "alias-components.pkg",
    320 * 1024,
  );
  const paths = entries.map((entry) => entry.path);
  expect(paths).toContain("A.pkg/Payload/alias.bin");
  expect(paths).toContain("B.pkg/Payload");
  expect(paths).not.toContain("B.pkg/Payload/big.bin");
  expect(coverage).toEqual(
    unknownCoverage(
      expect.arrayContaining([
        expect.stringMatching(
          /Did not expand Scripts\/Payload for B\.pkg\/Payload/u,
        ),
      ]),
    ),
  );
});

it("keeps FIFO and device payload members as non-materializable declarations", async () => {
  const { reader, entries } = await entriesOf(
    buildSpecialMemberPayloadPackage(),
  );
  const pipe = entries.find((entry) => entry.path === "Payload/pipe");
  const device = entries.find((entry) => entry.path === "Payload/null");
  expect(pipe).toMatchObject({
    kind: "metadata",
    executable: false,
    limitations: [expect.stringContaining("FIFO")],
    formatMetadata: expect.objectContaining({ mode: 0o010644 }),
  });
  expect(device).toMatchObject({
    kind: "metadata",
    limitations: [expect.stringContaining("character device")],
  });
  expect(entries.find((entry) => entry.path === "Payload/plain")).toMatchObject(
    { kind: "file" },
  );
  expect(reader.formatMetadata()?.payload.members).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "pipe", kind: "other" }),
    ]),
  );
  await expect(reader.open(pipe!)).rejects.toMatchObject({
    reason: "unavailable",
  });
});

it("keeps every TOC record that shares a path as its own occurrence", async () => {
  const { reader, entries, path } = await entriesOf(
    buildDuplicatePathPackage(),
  );
  try {
    const duplicates = entries.filter((entry) => entry.path === "dup.txt");
    expect(duplicates).toHaveLength(2);
    const contents = await Promise.all(
      duplicates.map(async (entry) =>
        (await buffer(await reader.open(entry))).toString("utf8"),
      ),
    );
    expect(contents.sort()).toEqual(["first\n", "second\n"]);
  } finally {
    await reader.close();
  }
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(
    inventory.occurrences.filter((row) => row.logical_path === "dup.txt"),
  ).toHaveLength(2);
});

it("reads XAR TOC execute bits from owner, group and other permissions", async () => {
  const modes = {
    "owner-group.sh": "0750",
    "owner.sh": "0700",
    "group.sh": "0610",
    "other.sh": "0601",
    "plain.txt": "0644",
    "malformed.txt": "rwxr-x---",
  };
  const { entries } = await entriesOf(
    buildXar({
      files: Object.entries(modes).map(([path, mode]) => ({
        path,
        mode,
        bytes: Buffer.from(path),
      })),
    }),
  );
  const executable = Object.fromEntries(
    entries.map((entry) => [entry.path, entry.executable]),
  );
  expect(executable).toEqual({
    "owner-group.sh": true,
    "owner.sh": true,
    "group.sh": true,
    "other.sh": true,
    "plain.txt": false,
    "malformed.txt": false,
  });
});

it("keeps an out-of-range XAR TOC mode unknown instead of failing inventory", async () => {
  const { reader, entries, path } = await entriesOf(
    buildXar({
      files: [
        { path: "huge.sh", mode: "40000000000", bytes: Buffer.from("x") },
        { path: "max.sh", mode: "37777777777", bytes: Buffer.from("y") },
      ],
    }),
  );
  try {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("huge.sh")).toMatchObject({
      executable: false,
      formatMetadata: expect.objectContaining({ mode: null }),
    });
    expect(byPath.get("max.sh")).toMatchObject({
      executable: true,
      formatMetadata: expect.objectContaining({ mode: 0xffffffff }),
    });
  } finally {
    await reader.close();
  }
  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.occurrences.map((row) => row.logical_path).sort()).toEqual(
    expect.arrayContaining(["huge.sh", "max.sh"]),
  );
});

it("keeps directory and link-only symlink TOC records without heap bodies", async () => {
  const { reader, entries } = await entriesOf(
    buildXar({
      files: [
        { path: "Resources", type: "directory" },
        { path: "Resources/readme.txt", bytes: Buffer.from("readme\n") },
        { path: "Resources/current", type: "symlink", link: "readme.txt" },
        { path: "Resources/empty.txt" },
      ],
    }),
  );
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  expect(byPath.get("Resources")).toMatchObject({
    kind: "directory",
    byteOffset: null,
  });
  const link = byPath.get("Resources/current");
  expect(link).toMatchObject({
    kind: "symlink",
    declaredSize: "readme.txt".length,
    formatMetadata: expect.objectContaining({
      role: "xar-file",
      symlink_target: "readme.txt",
    }),
  });
  expect((await buffer(await reader.open(link!))).toString("utf8")).toBe(
    "readme.txt",
  );
  const empty = byPath.get("Resources/empty.txt");
  expect(empty).toMatchObject({ kind: "file", declaredSize: 0 });
  expect((await buffer(await reader.open(empty!))).length).toBe(0);
  await expect(reader.open(byPath.get("Resources")!)).rejects.toMatchObject({
    reason: "unavailable",
  });
});

const xarTocRecord = (
  id: number,
  name: string,
  type: string,
  data?: { offset: number; length: number; size: number },
  extra = "",
  typeLink?: string,
): string =>
  `<file id="${String(id)}"><name>${name}</name><type${
    typeLink === undefined ? "" : ` link="${typeLink}"`
  }>${type}</type>${extra}${
    data === undefined
      ? ""
      : `<data><offset>${String(data.offset)}</offset><size>${String(data.size)}</size><length>${String(data.length)}</length><encoding style="application/octet-stream"/></data>`
  }</file>`;

it("reports a directory record's heap extent as unexposed instead of complete", async () => {
  const limitation =
    "XAR directory record HiddenDir declares heap data at heap offset 20 (archived length 4, extracted size 4, encoding application/octet-stream) that is not exposed as file contents.";
  const { reader, entries, coverage } = await entriesOf(
    assembleXar(
      xarTocRecord(1, "HiddenDir", "directory", {
        offset: 20,
        length: 4,
        size: 4,
      }) + xarTocRecord(2, "a.txt", "file", { offset: 24, length: 4, size: 4 }),
      Buffer.from("hideaaaa"),
    ),
  );
  try {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("HiddenDir")).toMatchObject({
      kind: "directory",
      declaredSize: null,
      compressedSize: 4,
      limitations: [limitation],
      formatMetadata: expect.objectContaining({
        data_offset: 20,
        archived_length: 4,
        extracted_size: 4,
      }),
    });
    await expect(reader.open(byPath.get("HiddenDir")!)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(
      (await buffer(await reader.open(byPath.get("a.txt")!))).toString(),
    ).toBe("aaaa");
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [ABSENT_STAPLE_LIMITATION, limitation],
      },
    ]);
  } finally {
    await reader.close();
  }
  const clean = await entriesOf(
    assembleXar(
      xarTocRecord(1, "HiddenDir", "directory") +
        xarTocRecord(2, "a.txt", "file", { offset: 20, length: 4, size: 4 }),
      Buffer.from("aaaa"),
    ),
  );
  try {
    expect(clean.coverage).toEqual([
      { status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] },
    ]);
    expect(
      clean.entries.find((entry) => entry.path === "HiddenDir")?.limitations,
    ).toEqual([]);
  } finally {
    await clean.reader.close();
  }
});

it("classifies fifo and symlink records with heap data by their declared type", async () => {
  const fifoLimitation =
    "XAR fifo record pipe declares heap data at heap offset 20 (archived length 4, extracted size 4, encoding application/octet-stream) that is not exposed as file contents.";
  const linkLimitation =
    "XAR symlink record latest declares heap data at heap offset 24 (archived length 4, extracted size 4, encoding application/octet-stream) that is not exposed as file contents.";
  const { reader, entries, coverage } = await entriesOf(
    assembleXar(
      xarTocRecord(1, "pipe", "fifo", { offset: 20, length: 4, size: 4 }) +
        xarTocRecord(
          2,
          "latest",
          "symlink",
          { offset: 24, length: 4, size: 4 },
          '<link type="file">a.txt</link>',
        ) +
        xarTocRecord(3, "a.txt", "file", { offset: 28, length: 4, size: 4 }),
      Buffer.from("fifolinkaaaa"),
    ),
  );
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  expect(byPath.get("pipe")).toMatchObject({
    kind: "metadata",
    declaredSize: null,
    limitations: [
      "XAR fifo record has no file contents and is not materialized.",
      fifoLimitation,
    ],
  });
  await expect(reader.open(byPath.get("pipe")!)).rejects.toMatchObject({
    reason: "unavailable",
  });
  const link = byPath.get("latest");
  expect(link).toMatchObject({
    kind: "symlink",
    declaredSize: "a.txt".length,
    linkTarget: { text: "a.txt" },
    limitations: [linkLimitation],
    formatMetadata: expect.objectContaining({ symlink_target: "a.txt" }),
  });
  expect((await buffer(await reader.open(link!))).toString("utf8")).toBe(
    "a.txt",
  );
  expect(coverage).toEqual([
    {
      status: "unknown",
      limitations: [ABSENT_STAPLE_LIMITATION, fifoLimitation, linkLimitation],
    },
  ]);
});

it("keeps a zero-length heap extent on a directory record complete", async () => {
  const { reader, entries, coverage } = await entriesOf(
    assembleXar(
      xarTocRecord(1, "EmptyDir", "directory", {
        offset: 20,
        length: 0,
        size: 0,
      }) + xarTocRecord(2, "a.txt", "file", { offset: 20, length: 4, size: 4 }),
      Buffer.from("aaaa"),
    ),
  );
  try {
    expect(coverage).toEqual([
      { status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] },
    ]);
    expect(entries.find((entry) => entry.path === "EmptyDir")).toMatchObject({
      kind: "directory",
      compressedSize: 0,
      limitations: [],
    });
  } finally {
    await reader.close();
  }
  const claimed = await entriesOf(
    assembleXar(
      xarTocRecord(1, "EmptyDir", "directory", {
        offset: 20,
        length: 0,
        size: 3,
      }) + xarTocRecord(2, "a.txt", "file", { offset: 20, length: 4, size: 4 }),
      Buffer.from("aaaa"),
    ),
  );
  try {
    expect(claimed.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          ABSENT_STAPLE_LIMITATION,
          "XAR directory record EmptyDir declares heap data at heap offset 20 (archived length 0, extracted size 3, encoding application/octet-stream) that is not exposed as file contents.",
        ],
      },
    ]);
  } finally {
    await claimed.reader.close();
  }
});

it("exposes an original hard link's heap body and flags data on a reference", async () => {
  const limitation =
    "XAR hardlink record alias declares heap data at heap offset 24 (archived length 4, extracted size 4, encoding application/octet-stream) that is not exposed as file contents.";
  const { reader, entries, coverage } = await entriesOf(
    assembleXar(
      xarTocRecord(
        1,
        "original.txt",
        "hardlink",
        { offset: 20, length: 4, size: 4 },
        "",
        "original",
      ) +
        xarTocRecord(
          2,
          "alias",
          "hardlink",
          { offset: 24, length: 4, size: 4 },
          "",
          "1",
        ),
      Buffer.from("aaaahide"),
    ),
  );
  try {
    const byPath = new Map(entries.map((entry) => [entry.path, entry]));
    expect(byPath.get("original.txt")).toMatchObject({
      kind: "file",
      declaredSize: 4,
      limitations: [],
    });
    expect(
      (await buffer(await reader.open(byPath.get("original.txt")!))).toString(),
    ).toBe("aaaa");
    expect(byPath.get("alias")).toMatchObject({
      kind: "metadata",
      limitations: [
        "XAR hardlink record has no file contents and is not materialized.",
        limitation,
      ],
    });
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [ABSENT_STAPLE_LIMITATION, limitation],
      },
    ]);
  } finally {
    await reader.close();
  }
  const clean = await entriesOf(
    assembleXar(
      xarTocRecord(
        1,
        "original.txt",
        "hardlink",
        { offset: 20, length: 4, size: 4 },
        "",
        "original",
      ) + xarTocRecord(2, "alias", "hardlink", undefined, "", "1"),
      Buffer.from("aaaa"),
    ),
  );
  try {
    expect(clean.coverage).toEqual([
      { status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] },
    ]);
  } finally {
    await clean.reader.close();
  }
});

const expectPausedMemberCancellation = async (
  stream: Readable,
  controller: AbortController,
): Promise<void> => {
  await expect.poll(() => stream.readableLength).toBeGreaterThan(0);
  const closed = new Promise<unknown>((resolve) => {
    stream.once("close", () => resolve(stream.errored));
  });
  controller.abort(new Error("caller stopped"));
  await expect(closed).resolves.toMatchObject({ reason: "cancelled" });
  expect(stream.destroyed).toBe(true);
};

it("cancels a paused memory-backed payload member before it is read", async () => {
  const decoded = 1024 * 1024;
  const { reader, entries } = await entriesOf(
    buildExpandingPayloadsProductArchive(decoded),
    "paused-payload.pkg",
    decoded * 4,
  );
  const big = entries.find((entry) => entry.path === "A.pkg/Payload/big.bin");
  expect(big).toBeDefined();
  const controller = new AbortController();
  const stream = await reader.open(big!, controller.signal);
  await expectPausedMemberCancellation(stream, controller);
});

it("cancels a paused zlib member after its archived range is read", async () => {
  const decoded = Buffer.alloc(8 * 1024 * 1024, 0x61);
  const { reader, entries } = await entriesOf(
    buildXar({
      files: [
        { path: "paused.bin", encoding: "application/x-gzip", bytes: decoded },
      ],
    }),
    "paused-zlib.pkg",
    decoded.length * 2,
  );
  const member = entries.find((entry) => entry.path === "paused.bin");
  expect(member).toBeDefined();
  const controller = new AbortController();
  const stream = await reader.open(member!, controller.signal);
  await expectPausedMemberCancellation(stream, controller);
});

it("keeps a refusal from a cancelled preparation when another caller retries", async () => {
  const info = (id: string) =>
    Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?>\n<pkg-info identifier="${id}" version="1.0.0" install-location="/" auth="root"/>\n`,
    );
  const path = await writePkg(
    "retry-refusal.pkg",
    buildXar({
      files: [
        { path: "A.pkg", type: "directory" },
        {
          path: "A.pkg/PackageInfo",
          bytes: info("com.rea.fixture.a"),
          encoding: "application/x-gzip",
          extractedSize: 1,
        },
        { path: "B.pkg", type: "directory" },
        { path: "B.pkg/PackageInfo", bytes: info("com.rea.fixture.b") },
      ],
    }),
  );
  const reader = closedAfterTest(new MacosPkgArtifactReader(path));
  const controller = new AbortController();
  const actual = vi.mocked(inflateXarMemberBytes).getMockImplementation()!;
  vi.mocked(inflateXarMemberBytes).mockImplementationOnce((...args) => {
    const result = actual(...args);
    controller.abort();
    return result;
  });
  const drain = async (signal?: AbortSignal) => {
    const coverage: { status: string }[] = [];
    const listed = [];
    for await (const entry of reader.entries(signal, {
      onCoverage: (value) => coverage.push(value),
    }))
      listed.push(entry);
    return { coverage, listed };
  };
  const cancelled = drain(controller.signal);
  const retried = drain();
  await expect(cancelled).rejects.toMatchObject({ reason: "cancelled" });
  const { coverage, listed } = await retried;
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "extracted-size-mismatch",
      path: "A.pkg/PackageInfo",
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
  expect(
    listed.filter((entry) => entry.path === "A.pkg/PackageInfo"),
  ).toHaveLength(1);
  await expect(
    reader.open(listed.find((entry) => entry.path === "A.pkg/PackageInfo")!),
  ).rejects.toBeInstanceOf(ArtifactEntryContentUnavailable);
});

it("reports an oversize zlib XAR member as a limit rather than invalid gzip", () => {
  const archived = deflateSync(Buffer.alloc(64 * 1024, 0x61));
  const result = inflateXarMemberBytes(
    archived,
    "application/x-gzip",
    1024,
    "PackageInfo",
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error).toMatchObject({
    kind: "limit",
    failure: {
      field: "gzip",
      limit: { name: "macos_pkg_extracted_size", maximum: 1024 },
    },
  });
});

it.each(["PackageInfo", "artifact_limits.expanded_bytes.pkg/PackageInfo"])(
  "names the expansion setting when %s inflates beyond its declared size and metadata allowance",
  async (path) => {
    const overCap = Buffer.alloc(1024 * 1024 + 64, 0x20);
    const { reader, entries } = await entriesOf(
      buildXar({
        files: [
          {
            path,
            bytes: overCap,
            encoding: "application/x-gzip",
            extractedSize: 64,
          },
        ],
      }),
      "lying-declared-size.pkg",
    );
    expect(reader.formatMetadata()?.packages).toEqual([]);
    expect(reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        code: "oversize",
        message: expect.stringContaining(
          "raise artifact_limits.expanded_bytes to admit larger installer metadata",
        ),
        path,
      }),
    ]);
    expect(entries.map((entry) => entry.path)).toContain(path);
  },
);

it("refuses a TOC whose repeated directory prefix exceeds the expanded path-byte allowance", async () => {
  const dir = "d".repeat(1024 * 1024);
  const path = await writePkg(
    "long-toc-paths.pkg",
    buildXar({
      files: [
        { path: dir, type: "directory" },
        ...Array.from({ length: 5 }, (_, index) => ({
          path: `${dir}/f${String(index)}`,
          bytes: Buffer.from("x"),
        })),
      ],
    }),
  );
  const reader = closedAfterTest(new MacosPkgArtifactReader(path));
  await expect(async () => {
    for await (const _entry of reader.entries()) {
      /* Exhaust the iterator. */
    }
  }).rejects.toMatchObject({
    reason: "limit",
    boundary: "capacity",
    parserLimit: {
      name: "macos_pkg_toc_path_bytes",
      maximum: MACOS_PKG_MAX_TOC_PATH_BYTES,
    },
  });
});

it("reports a deep TOC as the XML element-depth allowance", async () => {
  const base = buildXar({ files: [] });
  const parsedHeader = parseXarHeader(base);
  if (!parsedHeader.ok) throw parsedHeader.error;
  const { headerSize, tocCompressedLength } = parsedHeader.value;
  const required = XML_ELEMENT_DEPTH_LIMIT + 1;
  const uncompressedToc = Buffer.from(
    `<?xml version="1.0"?><xar><toc>${"<e>".repeat(required)}${"</e>".repeat(required)}</toc></xar>`,
    "utf8",
  );
  const compressedToc = deflateSync(uncompressedToc);
  const checksum = createHash("sha1").update(compressedToc).digest();
  const header = Buffer.from(base.subarray(0, headerSize));
  header.writeBigUInt64BE(BigInt(compressedToc.length), 8);
  header.writeBigUInt64BE(BigInt(uncompressedToc.length), 16);
  const heapRest = base.subarray(
    headerSize + tocCompressedLength + checksum.length,
  );
  const path = await writePkg(
    "deep-toc.pkg",
    Buffer.concat([header, compressedToc, checksum, heapRest]),
  );
  const reader = new MacosPkgArtifactReader(path);
  let failure: unknown;
  try {
    for await (const _entry of reader.entries()) {
      /* Exhaust the iterator. */
    }
  } catch (cause: unknown) {
    failure = cause;
  } finally {
    await reader.close();
  }
  expect(failure).toMatchObject({
    reason: "limit",
    boundary: "capacity",
    parserLimit: {
      name: "xml-element-depth",
      maximum: XML_ELEMENT_DEPTH_LIMIT,
      required,
    },
    fixedAllowance: XML_ELEMENT_DEPTH_ALLOWANCE,
  });
  expect(
    projectAnalysisError(
      translateArtifactFailure("inspect_artifact", path, failure),
    ),
  ).toMatchObject({
    code: "resource_constraint",
    details: {
      boundary: "capacity",
      reported_limits: {
        boundary: "xml-element-depth",
        maximum: XML_ELEMENT_DEPTH_LIMIT,
        required,
      },
      refusal: {
        kind: "fixed_ceiling",
        operation: "inspect_artifact",
        allowance: XML_ELEMENT_DEPTH_ALLOWANCE.name,
        allowance_kind: "parser",
        limit: XML_ELEMENT_DEPTH_LIMIT,
        unit: "levels",
      },
    },
  });
});

it("keeps intact PackageInfo, payload and signature when an unrelated TOC file record is damaged", async () => {
  const base = buildSignedProductArchive();
  const parsed = parseXarHeader(base);
  if (!parsed.ok) throw parsed.error;
  const { headerSize, tocCompressedLength } = parsed.value;
  const tocXml = inflateSync(
    base.subarray(headerSize, headerSize + tocCompressedLength),
  )
    .toString("utf8")
    .replace(
      "</toc>",
      '<file id="999"><name>damaged.bin</name><type>file</type><data><offset>0</offset><length>4</length></data></file></toc>',
    );
  const uncompressedToc = Buffer.from(tocXml, "utf8");
  const compressedToc = deflateSync(uncompressedToc);
  const checksum = createHash("sha1").update(compressedToc).digest();
  const header = Buffer.from(base.subarray(0, headerSize));
  header.writeBigUInt64BE(BigInt(compressedToc.length), 8);
  header.writeBigUInt64BE(BigInt(uncompressedToc.length), 16);
  const heapRest = base.subarray(
    headerSize + tocCompressedLength + checksum.length,
  );
  const damaged = Buffer.concat([header, compressedToc, checksum, heapRest]);

  const { reader, entries, coverage } = await entriesOf(
    damaged,
    "damaged-toc-record.pkg",
  );
  const metadata = reader.formatMetadata();
  expect(metadata?.signature).toMatchObject({
    present: true,
    toc_signature: true,
    certificate_count: 1,
  });
  expect(metadata?.packages).toEqual([
    expect.objectContaining({ identifier: "com.rea.fixture.component" }),
  ]);
  expect(metadata?.payload).toMatchObject({
    present: true,
    compression: "gzip-cpio-odc",
  });
  expect(metadata?.refusals).toEqual([
    expect.objectContaining({
      code: "toc-xml",
      path: "damaged.bin",
      message: expect.stringContaining("<size>"),
    }),
  ]);
  expect(entries.map((entry) => entry.path)).toEqual(
    expect.arrayContaining([
      "Distribution",
      "Component.pkg/PackageInfo",
      "Component.pkg/Payload/usr/local/rea/hello.txt",
    ]),
  );
  expect(entries.map((entry) => entry.path)).not.toContain("damaged.bin");
  expect(coverage).toEqual(
    unknownCoverage(
      expect.arrayContaining([expect.stringContaining("<size>")]),
    ),
  );
});

it("populates linkTarget for XAR and cpio symlinks, keeps raw cpio target bytes, and compares symlinks", async () => {
  const rawNonUtf8 = Buffer.from([0x66, 0x6f, 0x6f, 0xff]);
  const buildSymlinkPkg = (xarTarget: string, cpioTarget: Buffer): Buffer =>
    buildXar({
      files: [
        { path: "PackageInfo", bytes: Buffer.from("<pkg-info/>") },
        { path: "xar-link", type: "symlink", link: xarTarget },
        {
          path: "Payload",
          bytes: gzipCpio([
            { name: ".", mode: 0o040755 },
            { name: "cpio-link", mode: 0o120777, data: cpioTarget },
          ]),
        },
      ],
    });

  const leftBytes = buildSymlinkPkg("target-a", rawNonUtf8);
  const rightBytes = buildSymlinkPkg("target-b", Buffer.from("target-c"));

  const { reader, entries } = await entriesOf(leftBytes, "symlinks-left.pkg");
  try {
    const xarLink = entries.find((entry) => entry.path === "xar-link");
    const cpioLink = entries.find(
      (entry) => entry.path === "Payload/cpio-link",
    );
    expect(xarLink).toMatchObject({
      kind: "symlink",
      linkTarget: {
        text: "target-a",
        hex: Buffer.from("target-a", "utf8").toString("hex"),
      },
      formatMetadata: expect.objectContaining({ symlink_target: "target-a" }),
    });
    expect(cpioLink).toMatchObject({
      kind: "symlink",
      declaredSize: rawNonUtf8.length,
      linkTarget: {
        text: null,
        hex: rawNonUtf8.toString("hex"),
      },
      formatMetadata: expect.objectContaining({ symlink_target: null }),
    });
    expect(
      (await buffer(await reader.open(cpioLink!))).equals(rawNonUtf8),
    ).toBe(true);
  } finally {
    await reader.close();
  }

  const evidenceFor = async (name: string, bytes: Buffer) => {
    const filePath = await writePkg(name, bytes);
    const inventory = await scanCanonicalArtifactInventory(filePath);
    return observedFileInventoryEvidence(inventory, name, "pkg");
  };
  const leftEv = await evidenceFor("compare-left.pkg", leftBytes);
  const leftEvAgain = await evidenceFor("compare-left-again.pkg", leftBytes);
  const rightEv = await evidenceFor("compare-right.pkg", rightBytes);

  const same = compareArtifacts(leftEv, leftEvAgain);
  expect(same.changes).toEqual([]);

  const diff = compareArtifacts(leftEv, rightEv);
  const changedByPath = new Map(
    diff.changes.map((change) => [change.logical_path, change]),
  );
  expect(changedByPath.get("xar-link")).toMatchObject({
    classification: "changed",
    dimensions: expect.arrayContaining(["content"]),
  });
  expect(changedByPath.get("Payload/cpio-link")).toMatchObject({
    classification: "changed",
    dimensions: expect.arrayContaining(["content"]),
  });
});

it("enforces a package-wide cpio member cap across multiple Payload archives", async () => {
  const { reader, entries, coverage } = await entriesOf(
    buildXar({
      files: [
        { path: "A.pkg", type: "directory" },
        { path: "A.pkg/Payload", bytes: gzipEmptyCpioMembers("a", 2500) },
        { path: "B.pkg", type: "directory" },
        { path: "B.pkg/Payload", bytes: gzipEmptyCpioMembers("b", 2500) },
        { path: "C.pkg", type: "directory" },
        { path: "C.pkg/Payload", bytes: gzipEmptyCpioMembers("c", 10) },
      ],
    }),
    "multi-archive-cpio-cap.pkg",
  );
  const expandedPayloadEntries = entries.filter(
    (entry) =>
      entry.formatMetadata?.kind === "macos-pkg-entry" &&
      entry.formatMetadata.role === "payload-member",
  );
  expect(expandedPayloadEntries).toHaveLength(MACOS_PKG_MAX_CPIO_MEMBERS);
  expect(reader.formatMetadata()?.payload.members).toHaveLength(
    MACOS_PKG_MAX_CPIO_MEMBERS,
  );
  expect(reader.formatMetadata()?.refusals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: "oversize", path: "B.pkg/Payload" }),
      expect.objectContaining({ code: "oversize", path: "C.pkg/Payload" }),
    ]),
  );
  const paths = entries.map((entry) => entry.path);
  expect(paths).toContain("C.pkg/Payload");
  expect(paths.some((path) => path.startsWith("C.pkg/Payload/"))).toBe(false);
  expect(coverage).toEqual(unknownCoverage());
});

it("refuses non-UTF-8 cpio member names strictly without lossy replacement collisions", async () => {
  const nameFf = Buffer.from([0x66, 0x6f, 0x6f, 0xff]);
  const nameFe = Buffer.from([0x66, 0x6f, 0x6f, 0xfe]);
  const rawCpio = buildCpioOdc([
    { name: "good.txt", mode: 0o100644, data: Buffer.from("ok\n") },
    { name: "", nameBytes: nameFf, mode: 0o100644, data: Buffer.from("1") },
    { name: "", nameBytes: nameFe, mode: 0o100644, data: Buffer.from("2") },
  ]);
  const direct = parseCpioOdcPrefix(rawCpio);
  expect(direct.failure).toMatchObject({
    kind: "malformed",
    failure: { field: "name" },
  });
  expect(direct.members.map((member) => member.name)).toEqual(["good.txt"]);

  const { reader, entries, coverage } = await entriesOf(
    buildXar({
      files: [
        { path: "PackageInfo", bytes: Buffer.from("<pkg-info/>") },
        { path: "Payload", bytes: gzipSync(rawCpio) },
      ],
    }),
    "non-utf8-cpio-name.pkg",
  );
  expect(entries.map((entry) => entry.path)).toContain("Payload/good.txt");
  expect(
    entries.some(
      (entry) =>
        entry.path.includes("\ufffd") ||
        (entry.sourcePath?.includes("\ufffd") ?? false),
    ),
  ).toBe(false);
  expect(
    reader
      .formatMetadata()
      ?.payload.members.some((member) => member.name.includes("\ufffd")),
  ).toBe(false);
  expect(reader.formatMetadata()?.refusals).toEqual([
    expect.objectContaining({
      code: "cpio-malformed",
      path: "Payload",
    }),
  ]);
  expect(coverage).toEqual(unknownCoverage());
});

it("selects only the root Distribution document even when Resources/Distribution precedes it", async () => {
  const decoyDistribution = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<installer-gui-script minSpecVersion="2"><title>Decoy Resource</title></installer-gui-script>\n`,
  );
  const realDistribution = Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?>\n<installer-gui-script minSpecVersion="2"><title>Real Product</title><choices-outline><line choice="main"/></choices-outline><choice id="main"/></installer-gui-script>\n`,
  );
  const { reader } = await entriesOf(
    buildXar({
      preserveOrder: true,
      files: [
        { path: "Resources", type: "directory" },
        { path: "Resources/Distribution", bytes: decoyDistribution },
        { path: "Distribution", bytes: realDistribution },
      ],
    }),
    "nested-distribution.pkg",
  );
  try {
    expect(reader.formatMetadata()).toMatchObject({
      archive_kind: "product",
      distribution: {
        title: "Real Product",
        choices: ["main"],
      },
    });
  } finally {
    await reader.close();
  }

  const nestedOnly = await entriesOf(
    buildXar({
      preserveOrder: true,
      files: [
        { path: "Resources", type: "directory" },
        { path: "Resources/Distribution", bytes: decoyDistribution },
        {
          path: "PackageInfo",
          bytes: Buffer.from(
            `<?xml version="1.0" encoding="UTF-8"?>\n<pkg-info identifier="com.rea.component" version="1.0.0"/>\n`,
          ),
        },
      ],
    }),
    "nested-only-distribution.pkg",
  );
  try {
    expect(nestedOnly.reader.formatMetadata()).toMatchObject({
      archive_kind: "component",
      distribution: null,
    });
  } finally {
    await nestedOnly.reader.close();
  }
});

it("refuses an ordinary stored XAR member whose TOC size disagrees with its archived length", async () => {
  const pkgBytes = buildXar({
    files: [
      { path: "Resources", type: "directory" },
      {
        path: "Resources/note.txt",
        bytes: Buffer.from("abcd"),
        encoding: "application/octet-stream",
        extractedSize: 1,
      },
    ],
  });
  const { reader, entries, coverage, path } = await entriesOf(
    pkgBytes,
    "stored-size-mismatch.pkg",
  );
  try {
    expect(reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        code: "extracted-size-mismatch",
        path: "Resources/note.txt",
      }),
    ]);
    expect(coverage).toEqual(unknownCoverage());
    const note = entries.find((entry) => entry.path === "Resources/note.txt");
    expect(note).toBeDefined();
    await expect(reader.open(note!)).rejects.toBeInstanceOf(
      ArtifactEntryContentUnavailable,
    );
  } finally {
    await reader.close();
  }

  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.coverage.status).toBe("unknown");
  expect(
    inventory.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "macos-pkg",
    refusals: [
      expect.objectContaining({
        code: "extracted-size-mismatch",
        path: "Resources/note.txt",
      }),
    ],
  });
  expect(
    inventory.occurrences.find(
      (row) => row.logical_path === "Resources/note.txt",
    ),
  ).toMatchObject({ hash_status: "unavailable" });
});

const buildAliasedPackageInfos = (
  packageInfoBytes: Buffer,
  aliasCount: number,
): Buffer => {
  const checksumSize = 20;
  const offset = checksumSize;
  const sha1 = createHash("sha1").update(packageInfoBytes).digest("hex");
  const dataXml = `<data><offset>${String(offset)}</offset><size>${String(packageInfoBytes.length)}</size><length>${String(packageInfoBytes.length)}</length><encoding style="application/octet-stream"/><extracted-checksum style="sha1">${sha1}</extracted-checksum><archived-checksum style="sha1">${sha1}</archived-checksum></data>`;
  const filesXml = Array.from(
    { length: aliasCount },
    (_, index) =>
      `<file id="${String(index * 2 + 1)}"><name>P${String(index)}.pkg</name><type>directory</type><file id="${String(index * 2 + 2)}"><name>PackageInfo</name><type>file</type>${dataXml}</file></file>`,
  ).join("");
  const toc = `<?xml version="1.0" encoding="UTF-8"?><xar><toc><checksum style="sha1"><offset>0</offset><size>${String(checksumSize)}</size></checksum>${filesXml}</toc></xar>`;
  const uncompressedToc = Buffer.from(toc, "utf8");
  const compressedToc = deflateSync(uncompressedToc);
  const checksum = createHash("sha1").update(compressedToc).digest();
  const header = Buffer.alloc(28);
  header.writeUInt32BE(0x78_61_72_21, 0);
  header.writeUInt16BE(28, 4);
  header.writeUInt16BE(1, 6);
  header.writeBigUInt64BE(BigInt(compressedToc.length), 8);
  header.writeBigUInt64BE(BigInt(uncompressedToc.length), 16);
  header.writeUInt32BE(1, 24);
  return Buffer.concat([header, compressedToc, checksum, packageInfoBytes]);
};

it("bounds total installer metadata bytes when many PackageInfo TOC records alias one stored heap range", async () => {
  vi.mocked(inflateXarMemberBytes).mockClear();
  const body = `<pkg-info identifier="com.rea.aliased" version="1.0.0">${" ".repeat(512 * 1024 - 70)}</pkg-info>`;
  const docBytes = Buffer.from(body, "utf8");
  const aliasCount = 32;
  const { reader, coverage } = await entriesOf(
    buildAliasedPackageInfos(docBytes, aliasCount),
    "aliased-packageinfo-bytes.pkg",
  );
  const metadata = reader.formatMetadata();
  const expectedAdmitted = Math.floor(
    MACOS_PKG_MAX_TOTAL_METADATA_XML_BYTES / docBytes.length,
  );
  expect(metadata?.packages).toHaveLength(expectedAdmitted);
  expect(metadata?.packages[0]).toMatchObject({
    path: "P0.pkg/PackageInfo",
    identifier: "com.rea.aliased",
  });
  expect(metadata?.refusals).toHaveLength(aliasCount - expectedAdmitted);
  expect(
    metadata?.refusals.every((refusal) => refusal.code === "oversize"),
  ).toBe(true);
  expect(vi.mocked(inflateXarMemberBytes)).toHaveBeenCalledTimes(
    expectedAdmitted,
  );
  expect(coverage).toEqual(unknownCoverage());
});

it("bounds total retained bundle records across aliased PackageInfo entries and stops excessive <bundle/> documents", async () => {
  vi.mocked(inflateXarMemberBytes).mockClear();
  const bundleHeavy = Buffer.from(
    `<pkg-info identifier="com.rea.bundles">${"<bundle/>".repeat(1500)}</pkg-info>`,
    "utf8",
  );
  const { reader, coverage } = await entriesOf(
    buildAliasedPackageInfos(bundleHeavy, 10),
    "aliased-packageinfo-bundles.pkg",
  );
  try {
    const metadata = reader.formatMetadata();
    const retainedRecords = (metadata?.packages ?? []).reduce(
      (total, pkg) => total + 1 + pkg.bundles.length,
      0,
    );
    expect(metadata?.packages).toHaveLength(2);
    expect(retainedRecords).toBeLessThanOrEqual(MACOS_PKG_MAX_METADATA_RECORDS);
    expect(metadata?.refusals).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "oversize",
          path: "P2.pkg/PackageInfo",
        }),
      ]),
    );
    expect(coverage).toEqual(unknownCoverage());
  } finally {
    await reader.close();
  }

  vi.mocked(inflateXarMemberBytes).mockClear();
  const oneMibBundles = Buffer.from(
    `<pkg-info>${"<bundle/>".repeat(110_000)}</pkg-info>`,
    "utf8",
  );
  const dense = await entriesOf(
    buildAliasedPackageInfos(oneMibBundles, 1000),
    "aliased-1mib-bundles.pkg",
  );
  try {
    const metadata = dense.reader.formatMetadata();
    expect(metadata?.packages).toEqual([]);
    expect(
      metadata?.refusals.every((refusal) => refusal.code === "oversize"),
    ).toBe(true);
    expect(metadata?.refusals).toHaveLength(1000);
    expect(vi.mocked(inflateXarMemberBytes)).toHaveBeenCalledTimes(
      Math.floor(MACOS_PKG_MAX_TOTAL_METADATA_XML_BYTES / oneMibBundles.length),
    );
    expect(dense.coverage).toEqual(unknownCoverage());
  } finally {
    await dense.reader.close();
  }
});

it("raises installer metadata byte, record, and XML-node allowances when artifact_limits.expanded_bytes is raised", async () => {
  const largeDoc = Buffer.from(
    `<pkg-info identifier="com.rea.large" version="1.0.0">${"<bundle/>".repeat(1500)}${" ".repeat(600 * 1024)}</pkg-info>`,
    "utf8",
  );
  const pkgBytes = buildAliasedPackageInfos(largeDoc, 8);

  const defaulted = await entriesOf(pkgBytes, "large-metadata-default.pkg");
  try {
    const metadata = defaulted.reader.formatMetadata();
    expect(metadata?.packages).toHaveLength(2);
    expect(metadata?.refusals.length).toBeGreaterThan(0);
    expect(
      metadata?.refusals.every(
        (refusal) =>
          refusal.code === "oversize" &&
          refusal.message.includes("artifact_limits.expanded_bytes"),
      ),
    ).toBe(true);
    expect(defaulted.coverage).toEqual(unknownCoverage());
  } finally {
    await defaulted.reader.close();
  }

  const raised = await entriesOf(
    pkgBytes,
    "large-metadata-raised.pkg",
    16 * 1024 * 1024,
  );
  try {
    const metadata = raised.reader.formatMetadata();
    expect(metadata?.packages).toHaveLength(8);
    expect(metadata?.refusals).toEqual([]);
    expect(raised.coverage).toEqual([
      expect.objectContaining({ status: "complete" }),
    ]);
  } finally {
    await raised.reader.close();
  }

  const singleOver1Mib = Buffer.from(
    `<pkg-info identifier="com.rea.single-large" version="1.0.0">${" ".repeat(1200 * 1024)}</pkg-info>`,
    "utf8",
  );
  const singlePkg = buildXar({
    files: [{ path: "PackageInfo", bytes: singleOver1Mib }],
  });
  const singleDefault = await entriesOf(singlePkg, "single-1mib-default.pkg");
  try {
    expect(singleDefault.reader.formatMetadata()?.packages).toEqual([]);
    expect(singleDefault.reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        code: "oversize",
        path: "PackageInfo",
        message: expect.stringContaining("artifact_limits.expanded_bytes"),
      }),
    ]);
  } finally {
    await singleDefault.reader.close();
  }
  const singleRaised = await entriesOf(
    singlePkg,
    "single-1mib-raised.pkg",
    2 * 1024 * 1024,
  );
  try {
    expect(singleRaised.reader.formatMetadata()?.packages).toEqual([
      expect.objectContaining({ identifier: "com.rea.single-large" }),
    ]);
    expect(singleRaised.reader.formatMetadata()?.refusals).toEqual([]);
    expect(singleRaised.coverage).toEqual([
      expect.objectContaining({ status: "complete" }),
    ]);
  } finally {
    await singleRaised.reader.close();
  }
});

it("charges stored PackageInfo reads against the shared artifact_limits.expanded_bytes budget before Payload expansion", async () => {
  const pkgInfo = Buffer.from(
    `<pkg-info identifier="com.rea.shared" version="1.0.0">${" ".repeat(64 * 1024)}</pkg-info>`,
    "utf8",
  );
  const payloadBytes = gzipCpio([
    { name: ".", mode: 0o040755 },
    { name: "big.bin", mode: 0o100644, data: Buffer.alloc(64 * 1024, 0x61) },
  ]);
  const pkg = buildXar({
    files: [
      { path: "PackageInfo", bytes: pkgInfo },
      { path: "Payload", bytes: payloadBytes },
    ],
  });
  const { reader, entries, coverage } = await entriesOf(
    pkg,
    "shared-metadata-payload-budget.pkg",
    96 * 1024,
  );
  expect(reader.formatMetadata()?.packages).toEqual([
    expect.objectContaining({ identifier: "com.rea.shared" }),
  ]);
  expect(entries.map((entry) => entry.path)).not.toContain("Payload/big.bin");
  expect(coverage).toEqual(
    unknownCoverage(
      expect.arrayContaining([
        expect.stringContaining("Did not expand Scripts/Payload for Payload"),
      ]),
    ),
  );
});

it("strips repeated leading ./ prefixes from cpio member names while preserving sourcePath and archive-root entries", async () => {
  const payload = gzipCpio([
    { name: "./.", mode: 0o040755 },
    { name: "././", mode: 0o040755 },
    { name: "././usr/bin/tool", mode: 0o100755, data: Buffer.from("tool\n") },
  ]);
  const pkgBytes = buildXar({
    files: [
      {
        path: "PackageInfo",
        bytes: Buffer.from(`<pkg-info identifier="com.rea.dots"/>`),
      },
      { path: "Payload", bytes: payload },
    ],
  });
  const { reader, entries, coverage, path } = await entriesOf(
    pkgBytes,
    "repeated-dot-slash-cpio.pkg",
  );
  try {
    const tool = entries.find((entry) => entry.path === "Payload/usr/bin/tool");
    expect(tool).toMatchObject({
      path: "Payload/usr/bin/tool",
      sourcePath: "././usr/bin/tool",
      kind: "file",
      executable: true,
    });
    expect(
      entries.some(
        (entry) =>
          entry.path === "Payload/." ||
          entry.path === "Payload/./" ||
          entry.path.includes("/./"),
      ),
    ).toBe(false);
    expect(coverage).toEqual([expect.objectContaining({ status: "complete" })]);
  } finally {
    await reader.close();
  }

  const inventory = await scanCanonicalArtifactInventory(path);
  expect(inventory.coverage.status).toBe("complete");
  expect(
    inventory.occurrences.find(
      (row) => row.logical_path === "Payload/usr/bin/tool",
    ),
  ).toMatchObject({
    logical_path: "Payload/usr/bin/tool",
    source_path: "././usr/bin/tool",
    hash_status: "verified",
  });
});

it("raises cpio member-count and decoded-archive-byte allowances when artifact_limits.expanded_bytes is raised", async () => {
  const manyMembersPkg = buildXar({
    files: [
      { path: "A.pkg", type: "directory" },
      { path: "A.pkg/Payload", bytes: gzipEmptyCpioMembers("a", 2500) },
      { path: "B.pkg", type: "directory" },
      { path: "B.pkg/Payload", bytes: gzipEmptyCpioMembers("b", 2500) },
    ],
  });

  const defaultedMembers = await entriesOf(
    manyMembersPkg,
    "cpio-members-default.pkg",
  );
  try {
    expect(
      defaultedMembers.reader.formatMetadata()?.payload.members,
    ).toHaveLength(MACOS_PKG_MAX_CPIO_MEMBERS);
    expect(defaultedMembers.reader.formatMetadata()?.refusals).toEqual([
      expect.objectContaining({
        code: "oversize",
        path: "B.pkg/Payload",
        message: expect.stringContaining("artifact_limits.expanded_bytes"),
      }),
    ]);
  } finally {
    await defaultedMembers.reader.close();
  }

  const raisedMembers = await entriesOf(
    manyMembersPkg,
    "cpio-members-raised.pkg",
    96 * 1024 * 1024,
  );
  try {
    expect(raisedMembers.reader.formatMetadata()?.payload.members).toHaveLength(
      5000,
    );
    expect(raisedMembers.reader.formatMetadata()?.refusals).toEqual([]);
    expect(raisedMembers.coverage).toEqual([
      expect.objectContaining({ status: "complete" }),
    ]);
  } finally {
    await raisedMembers.reader.close();
  }

  const over64MibSize = 64 * 1024 * 1024 + 4096;
  const largePayloadGz = gzipCpio([
    { name: ".", mode: 0o040755 },
    { name: "big.bin", mode: 0o100644, data: Buffer.alloc(over64MibSize) },
  ]);
  const largePayloadPkg = buildXar({
    files: [
      {
        path: "PackageInfo",
        bytes: Buffer.from(`<pkg-info identifier="com.rea.big"/>`),
      },
      { path: "Payload", bytes: largePayloadGz },
    ],
  });

  const raisedLarge = await entriesOf(
    largePayloadPkg,
    "cpio-over-64mib-raised.pkg",
    80 * 1024 * 1024,
  );
  try {
    const bigEntry = raisedLarge.entries.find(
      (entry) => entry.path === "Payload/big.bin",
    );
    expect(bigEntry).toMatchObject({
      path: "Payload/big.bin",
      declaredSize: over64MibSize,
    });
    expect(raisedLarge.reader.formatMetadata()?.refusals).toEqual([]);
    expect(raisedLarge.coverage).toEqual([
      expect.objectContaining({ status: "complete" }),
    ]);
  } finally {
    await raisedLarge.reader.close();
  }
});

const ABSENT_STAPLE_LIMITATION =
  "No stapled notarization ticket was found; an absent staple does not prove the package was not notarized.";
const STAPLED_TICKET_LIMITATION =
  "Stapled notarization ticket cryptographic validity and revocation are not checked against Apple online services.";

const sha256Hex = (bytes: Buffer): string =>
  createHash("sha256").update(bytes).digest("hex");

const stapled = buildStapledTicketTrailer;

const storedFile = (offset: number, size: number, attributes = ""): string =>
  `<file id="1"><name>a.txt</name><type>file</type>${attributes}<data><offset>${String(offset)}</offset><size>${String(size)}</size><length>${String(size)}</length><encoding style="application/octet-stream"/></data></file>`;

const extendedAttribute = (offset: string, size: number): string =>
  `<ea id="0"><name>com.example.attribute</name><offset>${offset}</offset><size>${String(size)}</size><length>${String(size)}</length><encoding style="application/octet-stream"/></ea>`;

const ticket = Buffer.from("TICKET");
const ticketSha256 = sha256Hex(ticket);
const component = buildComponentPackage();

it.each([
  {
    name: "extended attribute and file data that tile the heap",
    bytes: assembleXar(
      storedFile(23, 4, extendedAttribute("20", 3)),
      Buffer.from("eeeaaaa"),
    ),
    gap: undefined,
    stapledTicket: null,
  },
  {
    name: "a gap before the only file",
    bytes: assembleXar(storedFile(24, 4), Buffer.from("????aaaa")),
    gap: { bytes: 4, heapOffset: 20 },
    stapledTicket: null,
  },
  {
    name: "an extended attribute whose offset is unreadable",
    bytes: assembleXar(
      storedFile(23, 4, extendedAttribute("x", 3)),
      Buffer.from("eeeaaaa"),
    ),
    gap: { bytes: 3, heapOffset: 20 },
    stapledTicket: null,
  },
  {
    name: "bytes appended after the heap",
    bytes: Buffer.concat([component, Buffer.from("APPENDED")]),
    gap: { bytes: 8, fileOffset: component.length },
    stapledTicket: null,
  },
  {
    name: "a stapled notarization ticket",
    bytes: Buffer.concat([component, stapled(ticket)]),
    gap: undefined,
    stapledTicket: {
      offset: component.length + 16,
      length: ticket.length,
      sha256: ticketSha256,
      magic: "unknown",
    },
  },
  {
    name: "a ticket trailer whose length misses the terminator",
    bytes: Buffer.concat([
      component,
      stapled(ticket, { declaredLength: ticket.length + 1 }),
    ]),
    gap: { bytes: ticket.length + 32, fileOffset: component.length },
    stapledTicket: null,
  },
  {
    name: "a ticket trailer of an unsupported version",
    bytes: Buffer.concat([component, stapled(ticket, { version: 2 })]),
    gap: { bytes: ticket.length + 32, fileOffset: component.length },
    stapledTicket: null,
  },
  {
    name: "a terminator trailer of an unsupported version",
    bytes: Buffer.concat([
      component,
      stapled(ticket, { terminatorVersion: 2 }),
    ]),
    gap: { bytes: ticket.length + 32, fileOffset: component.length },
    stapledTicket: null,
  },
  {
    name: "bytes between the heap and a stapled ticket",
    bytes: Buffer.concat([component, Buffer.from("X"), stapled(ticket)]),
    gap: { bytes: 1, fileOffset: component.length },
    stapledTicket: {
      offset: component.length + 17,
      length: ticket.length,
      sha256: ticketSha256,
      magic: "unknown",
    },
  },
])(
  "accounts for every XAR heap byte with $name",
  async ({ bytes, gap, stapledTicket }) => {
    const header = parseXarHeader(bytes);
    if (!header.ok) throw header.error;
    const { reader, coverage } = await entriesOf(bytes);
    const metadata = macosPkgMetadataSchema.parse(reader.formatMetadata());
    expect(metadata.stapled_ticket).toEqual(stapledTicket);
    const stapleLimitation =
      stapledTicket === null
        ? ABSENT_STAPLE_LIMITATION
        : STAPLED_TICKET_LIMITATION;
    if (gap === undefined) {
      expect(coverage).toEqual([
        { status: "complete", limitations: [stapleLimitation] },
      ]);
      return;
    }
    const first =
      "fileOffset" in gap
        ? gap.fileOffset
        : header.value.heapOffset + gap.heapOffset;
    expect(coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          stapleLimitation,
          `${String(gap.bytes)} byte(s) in 1 range(s) of the XAR heap, the first at file offset ${String(first)}, lie outside the TOC checksum, signatures, extended attributes and every stored file and were not exposed as entries.`,
        ],
      },
    ]);
  },
);

it.each([
  {
    name: "small s8ch ticket",
    payload: Buffer.from("s8ch-synthetic-ticket-payload"),
    magic: "s8ch",
  },
  {
    name: "multi-chunk s8ch ticket over 64 KiB",
    payload: Buffer.concat([
      Buffer.from("s8ch", "latin1"),
      Buffer.alloc(131_072 + 123, 0x5a),
    ]),
    magic: "s8ch",
  },
  {
    name: "short 2-byte ticket",
    payload: Buffer.from("s8", "latin1"),
    magic: "unknown",
  },
  {
    name: "empty 0-byte ticket",
    payload: Buffer.alloc(0),
    magic: "unknown",
  },
] as const)(
  "reports streamed SHA-256, magic, and offline caveat for $name",
  async ({ payload, magic }) => {
    const bytes = Buffer.concat([component, stapled(payload)]);
    const { reader, coverage } = await entriesOf(bytes);
    const metadata = macosPkgMetadataSchema.parse(reader.formatMetadata());
    expect(metadata.stapled_ticket).toEqual({
      offset: component.length + 16,
      length: payload.length,
      sha256: sha256Hex(payload),
      magic,
    });
    expect(coverage).toEqual([
      { status: "complete", limitations: [STAPLED_TICKET_LIMITATION] },
    ]);
  },
);

it("streams stapled ticket hashing in bounded 64 KiB chunks and honors AbortSignal", async () => {
  const payload = Buffer.concat([
    Buffer.from("s8ch", "latin1"),
    Buffer.alloc(131_072 + 19, 0xa5),
  ]);
  const bytes = stapled(payload);
  const readSizes: number[] = [];
  const makeHandle = (
    onRead: (length: number) => void,
  ): Parameters<typeof xarHeapCoverage>[0]["handle"] =>
    ({
      read: async (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number | null,
      ) => {
        onRead(length);
        const start = position ?? 0;
        const copied = bytes.copy(buffer, offset, start, start + length);
        return { bytesRead: copied, buffer };
      },
    }) as Parameters<typeof xarHeapCoverage>[0]["handle"];
  const coverage = await xarHeapCoverage({
    handle: makeHandle((length) => readSizes.push(length)),
    fileSize: bytes.length,
    heapOffset: 0,
    toc: { files: [], metadataRanges: [] },
    signal: undefined,
  });
  expect(coverage.stapledTicket).toEqual({
    offset: 16,
    length: payload.length,
    sha256: sha256Hex(payload),
    magic: "s8ch",
  });
  expect(readSizes.length).toBeGreaterThanOrEqual(5);
  expect(Math.max(...readSizes)).toBeLessThanOrEqual(64 * 1024);

  const controller = new AbortController();
  let calls = 0;
  await expect(
    xarHeapCoverage({
      handle: makeHandle(() => {
        calls += 1;
        if (calls === 3) controller.abort(new Error("stop-ticket-hash"));
      }),
      fileSize: bytes.length,
      heapOffset: 0,
      toc: { files: [], metadataRanges: [] },
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ reason: "cancelled" });
  expect(calls).toBe(3);
});

it("reads package metadata recorded before stapled tickets or ticket digests were recognized", async () => {
  const { reader } = await entriesOf(
    Buffer.concat([component, stapled(Buffer.from("s8ch-ticket"))]),
  );
  const current = macosPkgMetadataSchema.parse(reader.formatMetadata());
  const { stapled_ticket: _omitted, ...beforeTickets } = current;
  expect(macosPkgMetadataSchema.parse(beforeTickets)).toEqual(beforeTickets);
  const beforeDigests = {
    ...current,
    stapled_ticket: {
      offset: current.stapled_ticket!.offset,
      length: current.stapled_ticket!.length,
    },
  };
  expect(macosPkgMetadataSchema.parse(beforeDigests)).toEqual(beforeDigests);
});

it("accounts for the XAR header and TOC extents before the heap", async () => {
  const plain = buildXar({
    files: [{ path: "hello.txt", bytes: Buffer.from("hello\n") }],
  });
  const header = parseXarHeader(plain);
  if (!header.ok) throw header.error;
  const { headerSize, tocCompressedLength, tocUncompressedLength } =
    header.value;
  const tocTrailing = Buffer.concat([
    plain.subarray(0, headerSize + tocCompressedLength),
    Buffer.alloc(64, 0x41),
    plain.subarray(headerSize + tocCompressedLength),
  ]);
  tocTrailing.writeBigUInt64BE(BigInt(tocCompressedLength + 64), 8);
  const trailingHeap = headerSize + tocCompressedLength + 64;
  createHash("sha1")
    .update(tocTrailing.subarray(headerSize, trailingHeap))
    .digest()
    .copy(tocTrailing, trailingHeap);
  const uncompressedMismatch = Buffer.from(plain);
  uncompressedMismatch.writeBigUInt64BE(
    BigInt(tocUncompressedLength + 999),
    16,
  );
  const headerExtra = buildXar({
    files: [{ path: "hello.txt", bytes: Buffer.from("hello\n") }],
    headerSize: 256,
  });
  headerExtra.fill(0x42, 28, 256);
  const headerPadding = buildXar({
    files: [{ path: "hello.txt", bytes: Buffer.from("hello\n") }],
    headerSize: 256,
  });
  const headerExtraBadToc = Buffer.from(headerExtra);
  headerExtraBadToc.fill(0x03, 256, 256 + tocCompressedLength);
  const cases: readonly (readonly [Buffer, readonly string[], unknown])[] = [
    [
      tocTrailing,
      ["hello.txt"],
      [
        {
          status: "unknown",
          limitations: [
            `64 byte(s) inside the declared compressed TOC extent, the first at file offset ${String(headerSize + tocCompressedLength)}, follow the TOC zlib stream and were not exposed as entries.`,
            ABSENT_STAPLE_LIMITATION,
          ],
        },
      ],
    ],
    [
      uncompressedMismatch,
      ["hello.txt"],
      [
        {
          status: "unknown",
          limitations: [
            `XAR toc_length_uncompressed declares ${String(tocUncompressedLength + 999)} bytes but the inflated TOC is ${String(tocUncompressedLength)} bytes.`,
            ABSENT_STAPLE_LIMITATION,
          ],
        },
      ],
    ],
    [
      headerExtra,
      ["hello.txt"],
      [
        {
          status: "unknown",
          limitations: [
            "228 XAR header byte(s) past the 28-byte header contain nonzero data, the first at file offset 28, and were not interpreted or exposed as entries.",
            ABSENT_STAPLE_LIMITATION,
          ],
        },
      ],
    ],
    [
      headerPadding,
      ["hello.txt"],
      [{ status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] }],
    ],
    [
      plain,
      ["hello.txt"],
      [{ status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] }],
    ],
    [
      headerExtraBadToc,
      [],
      [
        {
          status: "unknown",
          limitations: [
            "228 XAR header byte(s) past the 28-byte header contain nonzero data, the first at file offset 28, and were not interpreted or exposed as entries.",
            expect.stringContaining("XAR TOC zlib inflate failed"),
          ],
        },
      ],
    ],
    [
      headerExtra.subarray(0, 64),
      [],
      [
        {
          status: "unknown",
          limitations: [
            "36 XAR header byte(s) past the 28-byte header contain nonzero data, the first at file offset 28, and were not interpreted or exposed as entries.",
            "XAR header declares 256 bytes but the file holds 64.",
          ],
        },
      ],
    ],
  ];
  for (const [bytes, paths, coverage] of cases) {
    const result = await entriesOf(bytes);
    try {
      expect(result.entries.map((entry) => entry.path)).toEqual(paths);
      expect(result.coverage).toEqual(coverage);
    } finally {
      await result.reader.close();
    }
  }
});

it("destroys a paused memory entry stream when another abort listener stops propagation", async () => {
  const decoded = 1024 * 1024;
  const { reader, entries } = await entriesOf(
    buildExpandingPayloadsProductArchive(decoded),
    "multi-abort.pkg",
    decoded * 4,
  );
  const controller = new AbortController();
  const waitController = new AbortController();
  const reason = { stage: "pkg-paused-member" };
  controller.signal.addEventListener(
    "abort",
    (event) => event.stopImmediatePropagation(),
    { once: true },
  );
  const target = entries.find(
    (entry) => entry.path === "A.pkg/Payload/big.bin",
  );
  expect(target).toBeDefined();
  let stream: Awaited<ReturnType<MacosPkgArtifactReader["open"]>> | undefined;
  try {
    stream = await reader.open(target!, controller.signal);
    const activeStream = stream;
    while (activeStream.readableLength === 0) {
      await once(activeStream, "readable");
    }
    const closed = new Promise<unknown>((resolve) => {
      activeStream.once("close", () => resolve(activeStream.errored));
    });
    controller.abort(reason);
    const outcome = await Promise.race([
      closed,
      delay(1000, "timed-out", { signal: waitController.signal }),
    ]);
    expect(outcome).toBeInstanceOf(ArtifactReaderFailure);
    const failure = outcome as ArtifactReaderFailure;
    expect(failure.reason).toBe("cancelled");
    expect(failure.cause).toBe(reason);
    expect(activeStream.destroyed).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toEqual([]);
  } finally {
    waitController.abort();
    stream?.destroy();
    await reader.close();
  }
});

it("refuses trailing bytes and concatenated streams in inflateXarMemberBytes while accepting exact zlib streams", () => {
  const payload = Buffer.from("exact xar payload", "utf8");
  const deflated = deflateSync(payload);
  const exact = inflateXarMemberBytes(
    deflated,
    "application/x-gzip",
    1024,
    "PackageInfo",
  );
  expect(exact.ok).toBe(true);
  if (exact.ok) expect(exact.value.equals(payload)).toBe(true);

  const emptyDeflated = deflateSync(Buffer.alloc(0));
  const emptyExact = inflateXarMemberBytes(
    emptyDeflated,
    "application/zlib",
    1024,
    "empty.bin",
  );
  expect(emptyExact.ok).toBe(true);
  if (emptyExact.ok)
    expect(emptyExact.value.equals(Buffer.alloc(0))).toBe(true);

  for (const [label, input, expectedTrailing] of [
    ["single zero byte", Buffer.concat([deflated, Buffer.from([0])]), 1],
    [
      "multi-byte garbage",
      Buffer.concat([deflated, Buffer.from("TRAILING_GARBAGE")]),
      16,
    ],
    [
      "concatenated zlib stream",
      Buffer.concat([deflated, deflated]),
      deflated.length,
    ],
  ] as const) {
    const result = inflateXarMemberBytes(
      input,
      "application/x-gzip",
      1024,
      "PackageInfo",
    );
    expect(result.ok, label).toBe(false);
    if (!result.ok)
      expect(result.error, label).toMatchObject({
        kind: "malformed",
        message: `PackageInfo zlib payload has ${String(expectedTrailing)} trailing byte(s) after the zlib stream`,
        failure: { field: "gzip" },
      });
  }

  const truncated = inflateXarMemberBytes(
    deflated.subarray(0, deflated.length - 1),
    "application/x-gzip",
    1024,
    "PackageInfo",
  );
  expect(truncated.ok).toBe(false);
  if (!truncated.ok)
    expect(truncated.error).toMatchObject({
      kind: "malformed",
      failure: { field: "gzip" },
    });

  const overLimitWithTrailing = inflateXarMemberBytes(
    Buffer.concat([
      deflateSync(Buffer.alloc(64 * 1024, 0x61)),
      Buffer.from("X"),
    ]),
    "application/x-gzip",
    1024,
    "PackageInfo",
  );
  expect(overLimitWithTrailing.ok).toBe(false);
  if (!overLimitWithTrailing.ok)
    expect(overLimitWithTrailing.error).toMatchObject({
      kind: "limit",
      failure: {
        field: "gzip",
        limit: { name: "macos_pkg_extracted_size", maximum: 1024 },
      },
    });
});

it("rejects trailing bytes and concatenated streams in createBoundedXarInflate while accepting exact chunked streams", async () => {
  const payload = Buffer.from("streamed xar payload", "utf8");
  const deflated = deflateSync(payload);
  const runStream = async (
    chunks: readonly Buffer[],
    maxOutputBytes = 1024,
  ): Promise<Buffer> => {
    const archivedBytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const inflate = createBoundedXarInflate(
      maxOutputBytes,
      "Distribution",
      archivedBytes,
    );
    const done = buffer(inflate);
    Readable.from(chunks).pipe(inflate);
    return done;
  };

  expect((await runStream([deflated])).equals(payload)).toBe(true);
  expect(
    (
      await runStream(
        Array.from({ length: deflated.length }, (_, i) =>
          deflated.subarray(i, i + 1),
        ),
      )
    ).equals(payload),
  ).toBe(true);

  for (const [label, chunks, expectedTrailing] of [
    [
      "single zero byte in same chunk",
      [Buffer.concat([deflated, Buffer.from([0])])],
      1,
    ],
    ["trailing garbage in next chunk", [deflated, Buffer.from("EXTRA")], 5],
    [
      "byte-by-byte with trailing bytes",
      Array.from({ length: deflated.length + 2 }, (_, i) =>
        Buffer.concat([deflated, Buffer.from("XY")]).subarray(i, i + 1),
      ),
      2,
    ],
    [
      "concatenated zlib streams in same chunk",
      [Buffer.concat([deflated, deflated])],
      deflated.length,
    ],
    [
      "concatenated zlib streams across chunks",
      [deflated, deflated],
      deflated.length,
    ],
  ] as const) {
    await expect(runStream(chunks), label).rejects.toMatchObject({
      reason: "malformed",
      message: `Distribution zlib payload has at least ${String(expectedTrailing)} trailing byte(s) after the zlib stream`,
      parseFailure: { field: "gzip" },
    });
  }

  await expect(
    runStream([deflated.subarray(0, deflated.length - 1)]),
  ).rejects.toMatchObject({
    reason: "malformed",
    parseFailure: { field: "gzip" },
  });

  await expect(
    runStream(
      [
        Buffer.concat([
          deflateSync(Buffer.alloc(1024 * 1024)),
          Buffer.from("X"),
        ]),
      ],
      16,
    ),
  ).rejects.toMatchObject({ reason: "limit" });
});

it("refuses zlib XAR members with trailing bytes and reports unknown coverage in MacosPkgArtifactReader", async () => {
  const distribution = Buffer.from(
    '<installer-gui-script minSpecVersion="1"><title>Trailing Test</title></installer-gui-script>',
    "utf8",
  );
  const hello = Buffer.from("hello from compressed member\n", "utf8");
  const validPkg = buildXar({
    files: [
      {
        path: "Distribution",
        bytes: distribution,
        encoding: "application/x-gzip",
      },
      {
        path: "hello.txt",
        bytes: hello,
        encoding: "application/x-gzip",
      },
    ],
  });
  const valid = await entriesOf(validPkg, "valid-zlib.pkg");
  try {
    expect(valid.coverage).toEqual([
      { status: "complete", limitations: [ABSENT_STAPLE_LIMITATION] },
    ]);
    expect(valid.reader.formatMetadata()?.distribution?.title).toBe(
      "Trailing Test",
    );
    expect(valid.reader.formatMetadata()?.refusals).toEqual([]);
    const helloEntry = valid.entries.find((e) => e.path === "hello.txt");
    expect(helloEntry).toBeDefined();
    expect(
      (await buffer(await valid.reader.open(helloEntry!))).equals(hello),
    ).toBe(true);
  } finally {
    await valid.reader.close();
  }

  const trailingPkg = buildXar({
    files: [
      {
        path: "Distribution",
        bytes: distribution,
        encoding: "application/x-gzip",
        archivedPadding: 8,
      },
      {
        path: "hello.txt",
        bytes: hello,
        encoding: "application/x-gzip",
        archivedPadding: 4,
      },
    ],
  });
  const trailing = await entriesOf(trailingPkg, "member-trailing-zlib.pkg");
  try {
    const metadata = trailing.reader.formatMetadata();
    expect(metadata?.distribution).toBeNull();
    expect(metadata?.refusals).toEqual([
      {
        code: "gzip-inflate",
        path: "Distribution",
        message:
          "Distribution zlib payload has 8 trailing byte(s) after the zlib stream",
      },
    ]);
    expect(trailing.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          ABSENT_STAPLE_LIMITATION,
          "Distribution zlib payload has 8 trailing byte(s) after the zlib stream",
        ],
      },
    ]);
    const distEntry = trailing.entries.find((e) => e.path === "Distribution");
    expect(distEntry).toBeDefined();
    await expect(trailing.reader.open(distEntry!)).rejects.toBeInstanceOf(
      ArtifactEntryContentUnavailable,
    );
    const helloEntry = trailing.entries.find((e) => e.path === "hello.txt");
    expect(helloEntry).toBeDefined();
    const helloStream = await trailing.reader.open(helloEntry!);
    await expect(buffer(helloStream)).rejects.toMatchObject({
      reason: "malformed",
      message:
        "hello.txt zlib payload has at least 4 trailing byte(s) after the zlib stream",
      parseFailure: { field: "gzip" },
    });
  } finally {
    await trailing.reader.close();
  }
});

it.each(["stored", "gzip"])(
  "stops before a malformed %s odc pathname",
  async (encoding) => {
    for (const name of ["x\0y", "xyz"]) {
      const archive = buildCpioOdc(
        ["good", name, "later"].map((name) => ({ name, mode: 0o100644 })),
      );
      if (name === "xyz") archive[archive.indexOf("xyz") + 3] = 0x21;
      const { reader, coverage, entries } = await entriesOf(
        buildXar({
          files: [
            {
              path: "Payload",
              bytes: encoding === "gzip" ? gzipSync(archive) : archive,
            },
          ],
        }),
        "bad-name.pkg",
      );
      try {
        expect(
          entries
            .map((entry) => entry.path)
            .filter((path) => path.startsWith("Payload/")),
        ).toEqual(["Payload/good"]);
        expect(reader.formatMetadata()?.refusals).toEqual([
          expect.objectContaining({
            path: "Payload",
            code: "cpio-malformed",
            message: expect.stringContaining(
              "member name is not exactly NUL-terminated",
            ),
          }),
        ]);
        expect(coverage).toEqual(unknownCoverage());
      } finally {
        await reader.close();
      }
    }
  },
);
