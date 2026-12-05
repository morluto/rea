import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";
import {
  TextReader,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipWriter,
} from "@zip.js/zip.js";

import { Budget } from "../domain/budget.js";
import {
  ZipArtifactReader,
  type ArtifactEntry,
  type ArtifactReader,
} from "../resources/index.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { minimalElfImage } from "../../tests/fixtures/nativeHeaders.js";
import { createOccurrence } from "./inventory/ArtifactGraphConstruction.js";
import type { ArtifactOccurrence } from "../domain/artifactGraph.js";
import type { NuitkaEntryMetadata } from "../domain/nuitka/nuitkaFacts.js";
import { scanReader } from "./inventory/scanReader.js";
import { ArtifactMemberEmbeddedFormatAnnotator } from "./ArtifactMemberEmbeddedFormatAnnotator.js";
import {
  openMemberStreamRangeReader,
  type MemberRangeBudgets,
} from "./ArtifactMemberRangeReader.js";
import { classifyNuitkaStructure } from "./nuitka/NuitkaStructureClassifier.js";
import { NuitkaArtifactReader } from "./nuitka/NuitkaArtifactReader.js";
import type { NuitkaAdmission } from "./nuitka/NuitkaAdmission.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import {
  corruptKayPerFilePayload,
  elfRoDataCarrier,
  kaxPayload,
  kayGlobalPayload,
  bytecodeChunkPart,
  constantValuesChunkPart,
  headerlessIncbinRegion,
  NUITKA_BYTECODE_CHUNK_NAME,
} from "./nuitka/Nuitka.fixture.js";

const DEFAULT_BUDGETS = (): MemberRangeBudgets => ({
  metadataReadBytes: new Budget(64 * 1024 * 1024),
  expandedBytes: new Budget(64 * 1024 * 1024),
});

const nuitkaElfCarrier = (): Buffer =>
  elfRoDataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
    }),
  ).bytes;

/** Minimal CArchive: one stored entry record plus a 2.1 cookie at the end. */
const pyInstallerCookie = Buffer.alloc(88);
const PYINSTALLER_COOKIE_MAGIC = Buffer.from("MEI\x0c\x0b\x0a\x0b\x0e");
const PYINSTALLER_TOC_OFFSET = 18;
const pyInstallerCookieBytes = (
  tocLength: number,
  tocOffset = PYINSTALLER_TOC_OFFSET,
): Buffer => {
  const packageLength = tocOffset + tocLength + 88;
  const cookie = Buffer.alloc(88);
  PYINSTALLER_COOKIE_MAGIC.copy(cookie, 0);
  // CArchive cookie fields are big-endian ("!8sIIii64s" network order).
  cookie.writeUInt32BE(packageLength, 8);
  cookie.writeUInt32BE(tocOffset, 12);
  cookie.writeUInt32BE(tocLength, 16);
  cookie.writeUInt32BE(313, 20);
  Buffer.from("python313.dll\0", "latin1").copy(cookie, 24);
  return cookie;
};

const pyInstallerTocEntry = (tocLength: number): Buffer => {
  const entry = Buffer.alloc(tocLength);
  entry.writeUInt32BE(tocLength, 0);
  entry.writeUInt32BE(PYINSTALLER_TOC_OFFSET, 4);
  entry.writeUInt32BE(0, 8);
  entry.writeUInt32BE(0, 12);
  entry[16] = 0;
  entry[17] = 0x62;
  Buffer.from("inner.bin\0\0\0", "latin1").copy(entry, 18);
  return entry;
};

/** A native image whose tail carries a self-consistent PyInstaller cookie.
 * The cookie names a TOC (toc_offset 256) and a package that starts inside
 * the image, so the archive claim is confirmed from bytes alone. */
const pyInstallerImage = (): Buffer => {
  const tocLength = 30;
  const tocOffset = 256;
  const base = minimalElfImage(512);
  const fileSize = base.length + 88;
  const archiveStart = fileSize - (tocOffset + tocLength + 88);
  pyInstallerTocEntry(tocLength).copy(base, archiveStart + tocOffset);
  return Buffer.concat([base, pyInstallerCookieBytes(tocLength, tocOffset)]);
};

const u64Trailer = (length: number): Buffer => {
  const trailer = Buffer.alloc(8);
  trailer.writeBigUInt64LE(BigInt(length), 0);
  return trailer;
};

const entryFor = (bytes: Buffer, path = "member.bin"): ArtifactEntry => ({
  path,
  kind: "file",
  declaredSize: bytes.length,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: true,
  limitations: [],
  adapterKey: path,
});

const annotationOver = async (input: {
  bytes: Buffer;
  entry?: ArtifactEntry;
  budgets?: MemberRangeBudgets;
  rangeReader?: ConstructorParameters<
    typeof ArtifactMemberEmbeddedFormatAnnotator
  >[0]["rangeReader"];
  annotationWindowBytes?: number;
  chunkSize?: number;
}): Promise<{
  readonly occurrence: ArtifactOccurrence;
  readonly outcome: Awaited<
    ReturnType<ArtifactMemberEmbeddedFormatAnnotator["finish"]>
  >;
}> => {
  const entry = input.entry ?? entryFor(input.bytes);
  const occurrence = createOccurrence(entry, entry.path, null);
  const annotator = new ArtifactMemberEmbeddedFormatAnnotator({
    entry,
    occurrence,
    budgets: input.budgets ?? DEFAULT_BUDGETS(),
    ...(input.rangeReader === undefined
      ? {}
      : { rangeReader: input.rangeReader }),
    ...(input.annotationWindowBytes === undefined
      ? {}
      : { annotationWindowBytes: input.annotationWindowBytes }),
  });
  const chunkSize = input.chunkSize ?? 97;
  for (let offset = 0; offset < input.bytes.length; offset += chunkSize)
    annotator.observe(
      input.bytes.subarray(
        offset,
        Math.min(offset + chunkSize, input.bytes.length),
      ),
    );
  const outcome = await annotator.finish();
  await annotator.dispose();
  return { occurrence, outcome };
};

describe("ArtifactMemberEmbeddedFormatAnnotator claims", () => {
  it("writes a confirmed Nuitka claim to the occurrence across chunked observations", async () => {
    const bytes = nuitkaElfCarrier();
    const { occurrence, outcome } = await annotationOver({ bytes });
    expect(outcome.status).toBe("annotated");
    expect(occurrence.artifact_format).toBe("nuitka");
    expect(occurrence.format_metadata?.kind).toBe("nuitka");
  });

  it("annotates a member whose native header arrives across several short chunks", async () => {
    // The four magic bytes are split over three chunks; the retained image
    // must still start at the member's first byte.
    const bytes = nuitkaElfCarrier();
    const entry = entryFor(bytes);
    const occurrence = createOccurrence(entry, entry.path, null);
    const annotator = new ArtifactMemberEmbeddedFormatAnnotator({
      entry,
      occurrence,
      budgets: DEFAULT_BUDGETS(),
    });
    annotator.observe(bytes.subarray(0, 1));
    annotator.observe(bytes.subarray(1, 3));
    annotator.observe(bytes.subarray(3, 4));
    for (let offset = 4; offset < bytes.length; offset += 97)
      annotator.observe(
        bytes.subarray(offset, Math.min(offset + 97, bytes.length)),
      );
    const outcome = await annotator.finish();
    await annotator.dispose();
    expect(outcome.status).toBe("annotated");
    expect(occurrence.artifact_format).toBe("nuitka");
  });

  it("writes a confirmed PyInstaller claim with CArchive metadata", async () => {
    const bytes = pyInstallerImage();
    const { occurrence, outcome } = await annotationOver({ bytes });
    expect(outcome.status).toBe("annotated");
    expect(occurrence.artifact_format).toBe("pyinstaller");
    const metadata = occurrence.format_metadata;
    if (metadata?.kind !== "pyinstaller") return;
    expect(metadata.layout_version).toBe("2.1");
    expect(metadata.entry_count).toBe(1);
    expect(metadata.python_major).toBe(3);
    expect(metadata.python_minor).toBe(13);
    expect(metadata.python_library).toBe("python313.dll");
  });

  it("keeps a member unannotated when confirmed tail claims overlap", async () => {
    const tocLength = 30;
    const tocOffset = PYINSTALLER_TOC_OFFSET;
    // The member content carries a PyInstaller TOC entry and cookie. The
    // content is opaque to the KAX stream, which stays self-consistent,
    // while the cookie names an archive that reaches back into the payload:
    // both claims are confirmed from bytes and overlap.
    const payload = kaxPayload({
      dialect: "posix",
      members: [
        {
          name: "deep",
          flags: 0,
          content: Buffer.concat([
            pyInstallerTocEntry(tocLength),
            pyInstallerCookieBytes(tocLength, tocOffset),
          ]),
        },
      ],
    });
    const base = minimalElfImage(4096);
    const bytes = Buffer.concat([
      base,
      // The trailer reveals exactly the self-consistent KAX payload.
      payload,
      u64Trailer(payload.length),
    ]);
    const entry = entryFor(bytes, "big.bin");
    const replayReader: Pick<ArtifactReader, "open"> = {
      open: async () => Readable.from([bytes]),
    };
    const { occurrence, outcome } = await annotationOver({
      bytes,
      entry,
      annotationWindowBytes: 512,
      rangeReader: openMemberStreamRangeReader(entry, replayReader, {
        metadataReadBytes: new Budget(64 * 1024 * 1024),
        expandedBytes: new Budget(64 * 1024 * 1024),
      }),
    });
    expect(outcome.status).toBe("conflict");
    expect(occurrence.artifact_format).not.toBe("nuitka");
    expect(occurrence.artifact_format).not.toBe("pyinstaller");
    expect(
      occurrence.limitations.some((limitation) =>
        limitation.includes("overlap"),
      ),
    ).toBe(true);
  });

  it("records expanded-budget exhaustion as nested-format-not-examined instead of absence", async () => {
    // The KAY carrier needs one inflation, so a zero expanded budget stops
    // the claim; the metadata budget is not spent on in-memory probes.
    const bytes = elfRoDataCarrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [{ name: "hello", flags: 1, content: Buffer.from("print") }],
      }),
    ).bytes;
    const { occurrence, outcome } = await annotationOver({
      bytes,
      budgets: {
        metadataReadBytes: new Budget(64 * 1024 * 1024),
        expandedBytes: new Budget(0),
      },
    });
    expect(outcome.status).toBe("limited");
    if (outcome.status !== "limited") return;
    expect(outcome.limitation).toContain("not fully examined");
    expect(outcome.limitation).toContain("expanded_bytes");
    expect(occurrence.artifact_format).toBe("file");
    expect(occurrence.format_metadata).toBeUndefined();
  });

  it("stops retaining bytes that do not sniff as a native image", async () => {
    const bytes = Buffer.concat([
      Buffer.from("plain text member\n"),
      pyInstallerCookieBytes(30),
    ]);
    const { occurrence, outcome } = await annotationOver({ bytes });
    expect(outcome.status).toBe("absent");
    expect(occurrence.limitations).toEqual([]);
    expect(occurrence.artifact_format).not.toBe("pyinstaller");
  });

  it("replays the tail-revealed payload once for a member above the window", async () => {
    const payload = kaxPayload({
      dialect: "posix",
      members: [{ name: "deep", flags: 0, content: Buffer.from("bytes") }],
    });
    const base = minimalElfImage(4096);
    const bytes = Buffer.concat([base, payload, u64Trailer(payload.length)]);
    const entry = entryFor(bytes, "big.bin");
    const replayReader: Pick<ArtifactReader, "open"> = {
      open: async (opened) => {
        expect(opened.path).toBe("big.bin");
        return Readable.from([bytes]);
      },
    };
    const { occurrence, outcome } = await annotationOver({
      bytes,
      entry,
      annotationWindowBytes: 512,
      rangeReader: openMemberStreamRangeReader(entry, replayReader, {
        metadataReadBytes: new Budget(64 * 1024 * 1024),
        expandedBytes: new Budget(64 * 1024 * 1024),
      }),
    });
    expect(outcome.status).toBe("annotated");
    expect(occurrence.artifact_format).toBe("nuitka");
    const metadata = occurrence.format_metadata;
    if (metadata?.kind !== "nuitka") return;
    expect(metadata.carrier).toBe("appended-tail");
    expect(metadata.payload_offset).toBe(bytes.length - 8 - payload.length);
    expect(metadata.payload_size).toBe(payload.length);
  });

  it("annotates a nested compiled module that carries a constants blob and no payload carrier", async () => {
    const bytes = elfRoDataCarrier(
      headerlessIncbinRegion([
        {
          name: NUITKA_BYTECODE_CHUNK_NAME,
          part: bytecodeChunkPart(1),
        },
        {
          name: "app.main",
          part: constantValuesChunkPart([{ kind: "text", value: "hello" }]),
        },
      ]),
      "arm64",
      { elfType: 3 },
    ).bytes;
    const { occurrence, outcome } = await annotationOver({ bytes });
    expect(outcome.status).toBe("annotated");
    expect(occurrence.artifact_format).toBe("nuitka");
    const metadata = occurrence.format_metadata;
    if (metadata?.kind !== "nuitka") return;
    expect(metadata.layout_family).toBeNull();
    expect(metadata.compile_mode).toBe("module");
    expect(metadata.evidence_source).toBe("module-metadata");
    expect(metadata.payload_size).toBeNull();
  });

  it("does not confirm a tail-revealed payload on a magic alone", async () => {
    const replay = async (
      revealed: Buffer,
    ): Promise<{
      readonly occurrence: ArtifactOccurrence;
      readonly outcome: Awaited<
        ReturnType<ArtifactMemberEmbeddedFormatAnnotator["finish"]>
      >;
    }> => {
      const base = minimalElfImage(4096);
      const bytes = Buffer.concat([
        base,
        revealed,
        u64Trailer(revealed.length),
      ]);
      const entry = entryFor(bytes, "big.bin");
      const replayReader: Pick<ArtifactReader, "open"> = {
        open: async () => Readable.from([bytes]),
      };
      return annotationOver({
        bytes,
        entry,
        annotationWindowBytes: 512,
        rangeReader: openMemberStreamRangeReader(entry, replayReader, {
          metadataReadBytes: new Budget(64 * 1024 * 1024),
          expandedBytes: new Budget(64 * 1024 * 1024),
        }),
      });
    };
    const expectUnconfirmed = (
      result: Awaited<ReturnType<typeof replay>>,
    ): void => {
      expect(result.outcome.status).not.toBe("annotated");
      expect(result.occurrence.artifact_format).not.toBe("nuitka");
      expect(result.occurrence.format_metadata).toBeUndefined();
    };

    // A bare zstd frame carries no Nuitka magic at all.
    expectUnconfirmed(
      await replay(
        Buffer.concat([
          Buffer.from([0x28, 0xb5, 0x2f, 0xfd]),
          Buffer.alloc(100, 0x00),
        ]),
      ),
    );
    // The KAX magic over bytes that are not a self-consistent member stream.
    expectUnconfirmed(
      await replay(
        Buffer.concat([Buffer.from("KAX", "latin1"), Buffer.alloc(100, 0x41)]),
      ),
    );
  });

  it("retains an oversized member's tail without recopying it per chunk", async () => {
    const chunkBytes = 256;
    const windowBytes = 4096;
    const bytes = Buffer.alloc(chunkBytes * 200, 0x2a);
    bytes.set([0x7f, 0x45, 0x4c, 0x46], 0);
    const entry = entryFor(bytes, "big.bin");
    const occurrence = createOccurrence(entry, entry.path, null);
    const annotator = new ArtifactMemberEmbeddedFormatAnnotator({
      entry,
      occurrence,
      budgets: DEFAULT_BUDGETS(),
      annotationWindowBytes: windowBytes,
    });
    const concat = vi.spyOn(Buffer, "concat");
    try {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes)
        annotator.observe(bytes.subarray(offset, offset + chunkBytes));
      const copied = concat.mock.calls.reduce(
        (total, [parts]) =>
          total + parts.reduce((sum, part) => sum + part.length, 0),
        0,
      );
      // Recopying the whole retained window for every chunk would cost
      // about chunks × window; keeping whole chunks costs one sniff here.
      expect(copied).toBeLessThanOrEqual(windowBytes);
    } finally {
      concat.mockRestore();
      await annotator.dispose();
    }
  });
});

describe("ArtifactMemberEmbeddedFormatAnnotator inventory integration", () => {
  it("outer zip + inner Nuitka: annotates the nested carrier member", async () => {
    const root = await createTestTempDirectory("rea-nuitka-embedded-zip-");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(
      "nuitka.bin",
      new Uint8ArrayReader(new Uint8Array(nuitkaElfCarrier())),
    );
    await writer.add("plain.txt", new TextReader("plain\n"));
    await writeFile(join(root, "outer.zip"), await writer.close());
    const reader = new ZipArtifactReader(join(root, "outer.zip"), "zip");
    try {
      const result = await scanReader(reader, [reader]);
      const nested = result.occurrences.find(
        ({ logical_path }) => logical_path === "nuitka.bin",
      );
      const plain = result.occurrences.find(
        ({ logical_path }) => logical_path === "plain.txt",
      );
      expect(nested?.artifact_format).toBe("nuitka");
      expect(nested?.format_metadata?.kind).toBe("nuitka");
      expect(plain?.artifact_format).not.toBe("nuitka");
      expect(result.nuitkaEmbedded.truncated).toBe(false);
      expect(result.nuitkaEmbedded.limitations).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("does not label a nested carrier whose per-file frame is corrupt", async () => {
    // The locator accepts the outer KAY framing; the classifier's head
    // probe refuses the corrupt frame, so the member stays unlabelled just
    // as it would under direct inspection.
    const root = await createTestTempDirectory("rea-nuitka-embedded-corrupt-");
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add(
      "nuitka.bin",
      new Uint8ArrayReader(
        new Uint8Array(elfRoDataCarrier(corruptKayPerFilePayload()).bytes),
      ),
    );
    await writer.add("plain.txt", new TextReader("plain\n"));
    await writeFile(join(root, "outer.zip"), await writer.close());
    const reader = new ZipArtifactReader(join(root, "outer.zip"), "zip");
    try {
      const result = await scanReader(reader, [reader]);
      const nested = result.occurrences.find(
        ({ logical_path }) => logical_path === "nuitka.bin",
      );
      expect(nested?.artifact_format).not.toBe("nuitka");
      expect(nested?.format_metadata?.kind).not.toBe("nuitka");
    } finally {
      await reader.close();
    }
  });

  it("outer zip + KAX executable containing PyInstaller: the Nuitka payload owns the member", async () => {
    // The KAX executable stores a PyInstaller archive as one of its member
    // files. Inside a ZIP the whole executable is one member, so both probes
    // see their ranges; the containing Nuitka payload must own the member
    // instead of being reported as a format conflict.
    const carrier = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "inner.bin", flags: 0, content: pyInstallerImage() }],
      }),
    ).bytes;
    const root = await createTestTempDirectory(
      "rea-nuitka-embedded-kax-pyinstaller-",
    );
    const writer = new ZipWriter(new Uint8ArrayWriter());
    await writer.add("nuitka.bin", new Uint8ArrayReader(carrier));
    await writeFile(join(root, "outer.zip"), await writer.close());
    const reader = new ZipArtifactReader(join(root, "outer.zip"), "zip");
    try {
      const result = await scanReader(reader, [reader]);
      const nested = result.occurrences.find(
        ({ logical_path }) => logical_path === "nuitka.bin",
      );
      expect(nested?.artifact_format).toBe("nuitka");
      expect(nested?.format_metadata?.kind).toBe("nuitka");
      expect(nested?.limitations.join(" ")).not.toMatch(/format_conflict/);
      expect(result.nuitkaEmbedded.limitations).toEqual([]);
    } finally {
      await reader.close();
    }
  });

  it("outer Nuitka onefile + inner PyInstaller: the member keeps its declaration and records the archive beside it", async () => {
    const carrier = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "inner.bin", flags: 0, content: pyInstallerImage() }],
      }),
    ).bytes;
    const root = await createTestTempDirectory("rea-nuitka-embedded-onefile-");
    const path = join(root, "image");
    await writeFile(path, carrier);
    const handle = await open(path, "r");
    let reader: NuitkaArtifactReader | undefined;
    try {
      const probe = await classifyNuitkaStructure(handle, carrier.length);
      if (probe.status !== "located")
        throw new Error(`fixture unexpectedly classified ${probe.status}`);
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure: probe.structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: probe.structure.metadataBytesUsed,
      };
      reader = new NuitkaArtifactReader(
        path,
        admission,
        DEFAULT_NUITKA_READER_LIMITS,
      );
      const result = await scanReader(reader, [reader]);
      const inner = result.occurrences.find(
        ({ logical_path }) => logical_path === "inner.bin",
      );
      // The payload's own declaration stays the member's provenance; the
      // confirmed PyInstaller archive inside it is recorded beside it.
      expect(inner?.artifact_format).toBe("nuitka");
      expect(inner?.format_metadata?.kind).toBe("nuitka-entry");
      const entry = inner?.format_metadata as NuitkaEntryMetadata;
      expect(entry.nested?.format).toBe("pyinstaller");
      expect(entry.nested?.layout).toMatch(/^carchive/);
      expect(entry.nested?.offset).toBeTypeOf("number");
      expect(entry.nested?.length).toBeGreaterThan(0);
      expect(entry.nested?.nuitka).toBeUndefined();
      expect(result.nuitkaEmbedded.truncated).toBe(false);
    } finally {
      await reader?.close();
      await handle.close();
    }
  });

  it("outer Nuitka onefile + nested Nuitka executable containing PyInstaller: the member records its own Nuitka carrier", async () => {
    // The outer payload stores a Nuitka executable, and that executable
    // stores a PyInstaller member. The stored executable's own confirmed
    // Nuitka carrier must be the nested fact; the PyInstaller archive lies
    // one level deeper and must not replace it.
    const innerNuitka = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "py.bin", flags: 0, content: pyInstallerImage() }],
      }),
    ).bytes;
    const carrier = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "inner.bin", flags: 0, content: innerNuitka }],
      }),
    ).bytes;
    const root = await createTestTempDirectory("rea-nuitka-embedded-nested-");
    const path = join(root, "image");
    await writeFile(path, carrier);
    const handle = await open(path, "r");
    let reader: NuitkaArtifactReader | undefined;
    try {
      const probe = await classifyNuitkaStructure(handle, carrier.length);
      if (probe.status !== "located")
        throw new Error(`fixture unexpectedly classified ${probe.status}`);
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure: probe.structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: probe.structure.metadataBytesUsed,
      };
      reader = new NuitkaArtifactReader(
        path,
        admission,
        DEFAULT_NUITKA_READER_LIMITS,
      );
      const result = await scanReader(reader, [reader]);
      const inner = result.occurrences.find(
        ({ logical_path }) => logical_path === "inner.bin",
      );
      expect(inner?.format_metadata?.kind).toBe("nuitka-entry");
      const entry = inner?.format_metadata as NuitkaEntryMetadata;
      expect(entry.nested?.format).toBe("nuitka");
      expect(entry.nested?.nuitka?.carrier).toBe("elf-section");
      expect(result.nuitkaEmbedded.truncated).toBe(false);
    } finally {
      await reader?.close();
      await handle.close();
    }
  });

  it("outer Nuitka onefile + inner Nuitka executable: the member keeps its declaration and gains the nested facts", async () => {
    const carrier = elfRoDataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "inner.bin", flags: 0, content: nuitkaElfCarrier() }],
      }),
    ).bytes;
    const root = await createTestTempDirectory("rea-nuitka-embedded-nuitka-");
    const path = join(root, "image");
    await writeFile(path, carrier);
    const handle = await open(path, "r");
    let reader: NuitkaArtifactReader | undefined;
    try {
      const probe = await classifyNuitkaStructure(handle, carrier.length);
      if (probe.status !== "located")
        throw new Error(`fixture unexpectedly classified ${probe.status}`);
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure: probe.structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: probe.structure.metadataBytesUsed,
      };
      reader = new NuitkaArtifactReader(
        path,
        admission,
        DEFAULT_NUITKA_READER_LIMITS,
      );
      const result = await scanReader(reader, [reader]);
      const inner = result.occurrences.find(
        ({ logical_path }) => logical_path === "inner.bin",
      );
      expect(inner?.format_metadata?.kind).toBe("nuitka-entry");
      const entry = inner?.format_metadata as NuitkaEntryMetadata;
      expect(entry.nested?.format).toBe("nuitka");
      expect(entry.nested?.nuitka?.kind).toBe("nuitka");
      expect(entry.nested?.nuitka?.carrier).toBe("elf-section");
      expect(result.nuitkaEmbedded.truncated).toBe(false);
    } finally {
      await reader?.close();
      await handle.close();
    }
  });
});
