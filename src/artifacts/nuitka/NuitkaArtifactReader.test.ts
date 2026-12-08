/** Unit tests for the Nuitka artifact reader inventory: member records
 * map to file/symlink occurrences with derived directory occurrences,
 * Windows carriers keep executable/symlink facts undeclared, the root
 * metadata follows the owned schema, and a stream that cannot fully parse
 * fails typed instead of publishing a partial inventory.
 */
import { createHash } from "node:crypto";
import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../../domain/artifactReaderLimits.js";
import type { NuitkaReaderLimits } from "../../domain/artifactReaderLimits.js";
import type { StableRegularFileDescriptor } from "../../filesystem/RegularFile.js";
import type { ArtifactEntry } from "../../resources/ArtifactReader.js";
import { ArtifactReaderFailure } from "../../resources/index.js";
import type { NuitkaStreamMember } from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import { probeKaxKayStreamFirstRecord } from "../../domain/nuitka/NuitkaKaxKayStreamParser.js";
import type { NuitkaLocatedStructure } from "../../domain/nuitka/NuitkaStructureProbe.js";
import type { NuitkaAdmission } from "./NuitkaAdmission.js";
import * as constantsBlobLocator from "./NuitkaConstantsBlobLocator.js";
import {
  bytecodeChunkPart,
  constantValuesChunkPart,
  constantsStream,
  elfRoDataCarrier,
  fixtureCrc32,
  fixtureUleb128,
  headerlessIncbinRegion,
  kayGlobalPayload,
  kayPerFilePayload,
  kaxPayload,
  fatMachoCarrier,
  machoConstCarrier,
  MACHO_CPUTYPE_ARM64,
  MACHO_CPUTYPE_X64,
  NUITKA_BYTECODE_CHUNK_NAME,
  peRdataCarrier,
  peResource27Carrier,
  rawChunkPart,
  tocPayload,
} from "./Nuitka.fixture.js";
import {
  NuitkaArtifactReader,
  nuitkaMemberCrcVerifier,
  type NuitkaMemberCheck,
} from "./NuitkaArtifactReader.js";
import { classifyNuitkaStructure } from "./NuitkaStructureClassifier.js";
import { readKayGlobalFrame } from "./NuitkaMemberStream.js";
import { nuitkaConstantValueSchema } from "../../domain/nuitka/nuitkaFacts.js";
import { NUITKA_CONST_INT_MAX_DECIMAL_DIGITS } from "../../domain/nuitka/NuitkaConstantValueReader.js";

vi.mock("./NuitkaMemberStream.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./NuitkaMemberStream.js")>();
  return { ...actual, readKayGlobalFrame: vi.fn(actual.readKayGlobalFrame) };
});

const sha256Of = async (path: string): Promise<string> => {
  const { readFile } = await import("node:fs/promises");
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
};

const chunkRecord = (name: string, part: Buffer) => ({ name, part });

interface ReaderFixture {
  readonly reader: NuitkaArtifactReader;
  readonly sha256: string;
  readonly release: () => Promise<void>;
}

const readerOverBytes = async (
  bytes: Buffer,
  limits: NuitkaReaderLimits = DEFAULT_NUITKA_READER_LIMITS,
): Promise<ReaderFixture> => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-reader-"),
    "image",
  );
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  let admissionSource: StableRegularFileDescriptor | undefined;
  try {
    const probe = await classifyNuitkaStructure(handle, bytes.length);
    if (probe.status !== "located")
      throw new Error(`fixture unexpectedly classified ${probe.status}`);
    admissionSource = { handle, initial: await handle.stat() };
    const admission: NuitkaAdmission = {
      kind: "nuitka",
      structure: probe.structure,
      ...(probe.slices === undefined ? {} : { slices: probe.slices }),
      source: admissionSource,
      metadataBytesUsed: probe.structure.metadataBytesUsed,
    };
    const reader = new NuitkaArtifactReader(path, admission, limits);
    return {
      reader,
      sha256: await sha256Of(path),
      release: async () => {
        await reader.close();
        await handle.close();
      },
    };
  } catch (cause: unknown) {
    await handle.close();
    throw cause;
  }
};

interface ObservedEntry {
  readonly path: string;
  readonly kind: string;
  readonly declaredSize: number | null;
  readonly compressedSize: number | null;
  readonly executable: boolean | null;
  readonly linkTarget: ArtifactEntry["linkTarget"];
  readonly limitations: readonly string[];
  readonly metadata: Record<string, unknown> | undefined;
}

const collectEntries = async (
  reader: NuitkaArtifactReader,
): Promise<{ entries: ObservedEntry[]; coverage: unknown }> => {
  const entries: ObservedEntry[] = [];
  let coverage: unknown;
  for await (const entry of reader.entries(undefined, {
    onCoverage: (value) => {
      coverage = value;
    },
  })) {
    entries.push({
      path: entry.path,
      kind: entry.kind,
      declaredSize: entry.declaredSize,
      compressedSize: entry.compressedSize,
      executable: entry.executable,
      linkTarget: entry.linkTarget,
      limitations: entry.limitations,
      metadata: entry.formatMetadata as Record<string, unknown> | undefined,
    });
  }
  return { entries, coverage };
};

describe("nuitka artifact reader member occurrences", () => {
  it("maps POSIX KAX members to file, symlink and derived directory occurrences", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 1, content: Buffer.from("bytes") },
          { name: "lib/data.txt", flags: 0, content: Buffer.from("data") },
          { name: "link", flags: 2, linkTarget: "lib/data.txt" },
          { name: "/rooted.txt", flags: 0, content: Buffer.from("root") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries, coverage } = await collectEntries(fixture.reader);

      expect(entries.map((entry) => [entry.path, entry.kind])).toEqual([
        ["hello.bin", "file"],
        ["lib/data.txt", "file"],
        ["link", "symlink"],
        ["rooted.txt", "file"],
        ["lib", "directory"],
      ]);
      const hello = entries[0]!;
      expect(hello.executable).toBe(true);
      expect(hello.declaredSize).toBe(5);
      expect(hello.metadata).toMatchObject({
        kind: "nuitka-entry",
        entry_index: 0,
        source_name: "hello.bin",
        source_name_hex: "68656c6c6f2e62696e00",
        encoding: "utf-8",
        flags: 1,
        executable: true,
        symlink: false,
        link_target: null,
        checksum_declared: false,
        crc32: null,
        compressed_size: null,
        content_origin: "kax-stream",
      });
      expect(typeof hello.metadata?.relative_offset).toBe("number");

      const link = entries[2]!;
      expect(link.declaredSize).toBeNull();
      expect(link.compressedSize).toBeNull();
      expect(link.metadata).toMatchObject({
        symlink: true,
        link_target: "lib/data.txt",
      });
      expect(link.metadata?.relative_offset).toBeNull();

      const derived = entries[4]!;
      expect(derived.declaredSize).toBeNull();
      expect(derived.limitations).toHaveLength(1);
      expect(derived.limitations[0]).toContain("derived");

      // A symlink generates no sub-members under its target.
      expect(entries).toHaveLength(5);

      expect(coverage).toMatchObject({ status: "complete" });
      expect(
        (coverage as { limitations: readonly string[] }).limitations.some(
          (limitation) => limitation.includes("directory"),
        ),
      ).toBe(true);
      // E.3: a single-component absolute name stays a safe logical path.
      expect(entries[3]!.limitations).toEqual([]);
    } finally {
      await fixture.release();
    }
  });

  it("carries invalid symlink target bytes into link_target_hex", async () => {
    // A decoded invalid byte is escaped in the Nuitka text form; the exact
    // target bytes stay in hex so two such targets never compare equal. The
    // shared field follows the other readers: no wire terminator, and no
    // invented text for bytes that are not valid UTF-8.
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "link", flags: 2, linkTargetBytes: Buffer.from([0xff]) },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);
      const link = entries.find((entry) => entry.kind === "symlink");
      expect(link?.linkTarget).toEqual({ text: null, hex: "ff" });
      expect(link?.metadata).toMatchObject({
        link_target: "\\xff",
        link_target_hex: "ff00",
      });
    } finally {
      await fixture.release();
    }
  });

  it("shares symlink target bytes without the wire terminator", async () => {
    const target = Buffer.from("target.bin", "utf8");
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "link", flags: 2, linkTargetBytes: target }],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);
      const link = entries.find((entry) => entry.kind === "symlink");
      // The same link in a directory or another archive carries exactly these
      // bytes, so the two inventories no longer compare as changed.
      expect(link?.linkTarget).toEqual({
        text: "target.bin",
        hex: target.toString("hex"),
      });
      // The full NUL-terminated wire spelling survives in Nuitka metadata.
      expect(link?.metadata).toMatchObject({
        link_target: "target.bin",
        link_target_hex: `${target.toString("hex")}00`,
      });
    } finally {
      await fixture.release();
    }
  });

  it("keeps Windows executable and symlink facts undeclared with a limitation", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "windows",
        members: [
          { name: "hello.dll", content: Buffer.from("win") },
          { name: "data\\数据.txt", content: Buffer.from("txt") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);

      expect(entries.map((entry) => [entry.path, entry.kind])).toEqual([
        ["hello.dll", "file"],
        ["data/数据.txt", "file"],
        ["data", "directory"],
      ]);
      const first = entries[0]!;
      expect(first.executable).toBeNull();
      expect(first.metadata).toMatchObject({
        encoding: "windows-utf16le",
        flags: null,
        executable: null,
        symlink: null,
        link_target: null,
      });
      expect(
        first.limitations.some((limitation) => limitation.includes("flags")),
      ).toBe(true);
    } finally {
      await fixture.release();
    }
  });
});

describe("nuitka artifact reader stream layouts", () => {
  it("resolves the with-CRC32 layout and KAY global stream facts at load", async () => {
    const bytes = peResource27Carrier(
      kayGlobalPayload({
        dialect: "posix",
        checksums: true,
        members: [
          {
            name: "hello.bin",
            flags: 0,
            content: Buffer.from("kay-global"),
          },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);
      expect(entries[0]!.metadata).toMatchObject({
        content_origin: "kay-stream",
        checksum_declared: true,
      });
      expect(typeof entries[0]!.metadata?.crc32).toBe("number");

      const root = fixture.reader.formatMetadata();
      expect(root).toMatchObject({
        kind: "nuitka",
        layout_family: "kax-kay-stream",
        compile_mode: "onefile",
        carrier: "pe-resource",
        carrier_resource_id: 27,
        payload_compression: "zstd",
        payload_archive_mode: "single-stream",
        payload_checksum_layout: "with-crc32",
        entry_layout: "stream-with-crc32",
        payload_encrypted: false,
        evidence_source: "pe-resource",
      });
      // No constants blob exists in this carrier image: module facts stay
      // explicitly unknown instead of being inferred from members.
      const draft = await fixture.reader.nuitkaInventoryDraft();
      expect(draft?.module_listing).toMatchObject({ status: "unknown" });
      expect(draft?.modules).toEqual([]);
      expect(draft?.constants_blob).toBeNull();
    } finally {
      await fixture.release();
    }
  });

  it("decodes a carrier constants blob into module and constant draft facts", async () => {
    const blob = constantsStream([
      chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunkRecord(
        "hello",
        constantValuesChunkPart([
          { kind: "int", decimal: "42" },
          { kind: "text", value: "hi" },
        ]),
      ),
    ]);
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "m.bin", flags: 0, content: Buffer.from("x") }],
      }),
      { before: blob },
    );
    const fixture = await readerOverBytes(bytes);
    try {
      await collectEntries(fixture.reader);
      const draft = await fixture.reader.nuitkaInventoryDraft();
      expect(draft?.module_listing).toMatchObject({
        status: "complete",
        examined_count: 1,
      });
      expect(draft?.constant_decoding).toMatchObject({
        status: "complete",
        decoded_count: 2,
        partial_count: 0,
        undecoded_count: 0,
      });
      // A module is a named chunk: its evidence source is the chunk itself.
      expect(draft?.modules).toHaveLength(1);
      expect(draft?.modules[0]).toMatchObject({
        module_name: "hello",
        record_index: 0,
        module_kind: "unknown",
        evidence_source: "constants-chunk",
      });
      expect(draft?.modules[0]?.constant_blob).toMatchObject({
        chunk_name: "hello",
        chunk_count: 1,
      });
      // Module pages carry an absolute file position, like the root blob;
      // the decoder's chunk offset is relative to that blob.
      expect(typeof draft?.constants_blob?.offset).toBe("number");
      expect(draft?.modules[0]?.constant_blob?.offset).toBeGreaterThan(
        draft!.constants_blob!.offset,
      );
      expect(draft?.constants).toEqual([
        expect.objectContaining({ module_name: "hello", index: 0 }),
        expect.objectContaining({ module_name: "hello", index: 1 }),
      ]);
      expect(draft?.constants_blob).toMatchObject({
        chunk_count: 2,
        protection: "open-source",
        crc_status: "absent",
      });
      expect(draft?.unknowns.length).toBeGreaterThan(0);
    } finally {
      await fixture.release();
    }
  });

  it("reports per-file KAY members with their compressed frame sizes", async () => {
    const { bytes } = peRdataCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "one.bin", flags: 0, content: Buffer.from("payload") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);
      expect(entries[0]!.metadata).toMatchObject({
        content_origin: "kay-per-file",
      });
      expect(entries[0]!.compressedSize).toBeGreaterThan(0);
      expect(fixture.reader.formatMetadata()).toMatchObject({
        payload_archive_mode: "per-file-zstd",
        payload_compression: "zstd",
        entry_layout: "stream-without-crc32",
      });
    } finally {
      await fixture.release();
    }
  });
});

// Real 4.3.5 products carry `[u16 value count][values][end tag]` parts in
// the encoding of `constants_blob_spec.h`, name-based chunks that are not
// modules, and carrier bytes after the last chunk; the draft must project
// that shape without inventing facts.

/** The `__main__` chunk part of a real product, as the bytes carry it:
 * Nuitka 4.3.5 on CPython 3.13.18, the macOS arm64 standalone build of the
 * one-function fixture program. Eight values in 83 bytes. */
const REAL_MAIN_CHUNK_PART = Buffer.from(
  "080043c001616d61696e000354000075726561206e7569746b6120666978747572650075332e31332e313800617379730044016172657475726e004f696e7400616d61696e004b007568656c6c6f2e7079002e",
  "hex",
);

const publishedText = (value: string) => ({
  value_kind: "text" as const,
  text: value,
  text_hex: Buffer.from(value, "utf8").toString("hex"),
  text_byte_length: Buffer.byteLength(value),
});

/** The eight values of the real `__main__` chunk: the function's code
 * object, its strings, the annotations dictionary, the module code object
 * and the file name. */
const REAL_MAIN_CONSTANTS = [
  {
    value_kind: "code-object",
    code_kind: "function",
    name: "main",
    line_number: 4,
    variable_count: 0,
    argument_count: 0,
    keyword_only_count: 0,
    positional_only_count: 0,
    qualname: null,
    free_variable_count: null,
    flags: ["optimized", "newlocals"],
  },
  publishedText("rea nuitka fixture"),
  publishedText("3.13.18"),
  publishedText("sys"),
  { value_kind: "container", container_kind: "dict", element_count: 1 },
  publishedText("main"),
  {
    value_kind: "code-object",
    code_kind: "module",
    name: "<module>",
    line_number: 1,
    variable_count: null,
    argument_count: 0,
    keyword_only_count: 0,
    positional_only_count: 0,
    qualname: null,
    free_variable_count: null,
    flags: [],
  },
  publishedText("hello.py"),
].map((value, index) => ["__main__", index, "complete", false, value]);

/** A carrier holding a real-shaped 4.3.5 stream: `.bytecode`, the
 * empty-named `__constants` chunk and the real `__main__` chunk, with the
 * carrier's zero fill behind the last chunk. */
const realShapedCarrier = (): { readonly bytes: Buffer } =>
  elfRoDataCarrier(
    headerlessIncbinRegion(
      [
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
        { name: "", part: constantValuesChunkPart([{ kind: "none" }]) },
        { name: "__main__", part: REAL_MAIN_CHUNK_PART },
      ],
      { trailingCarrier: Buffer.alloc(9, 0) },
    ),
  );

describe("nuitka artifact reader real-shaped constants blob", () => {
  it("projects the stream: one module, complete decoding, no code-object count, and notes with one owner each", async () => {
    const fixture = await readerOverBytes(realShapedCarrier().bytes);
    try {
      const draft = await fixture.reader.nuitkaInventoryDraft();

      expect(draft?.constants_blob).toMatchObject({
        carrier: "headerless-incbin",
        chunk_count: 3,
        chunk_name: NUITKA_BYTECODE_CHUNK_NAME,
        bytecode_chunk: { present: true, code_object_count: null },
      });
      // Every chunk was examined and exactly one of them is a module.
      expect(draft?.module_listing).toMatchObject({
        status: "complete",
        examined_count: 1,
      });
      expect(draft?.constant_decoding).toMatchObject({
        status: "complete",
        decoded_count: 8,
        partial_count: 0,
        undecoded_count: 0,
      });
      expect(draft?.modules.map((module) => module.module_name)).toEqual([
        "__main__",
      ]);
      // Every note has one owner: the sub-objects carry only the notes
      // about their own fact, and the top level is their union.
      const grouped = [
        ...(draft?.constants_blob?.limitations ?? []),
        ...draft!.module_listing.limitations,
        ...draft!.constant_decoding.limitations,
      ];
      expect(new Set(grouped).size).toBe(grouped.length);
      expect(grouped.join("\n")).toMatch(
        /__constants chunk declares 1 value that belong to no module/,
      );
      expect(draft?.constants_blob?.limitations.join("\n")).toMatch(
        /9 bytes follow the last chunk/,
      );
      expect(new Set(draft?.limitations).size).toBe(draft?.limitations.length);
      expect(draft?.limitations).toEqual(expect.arrayContaining(grouped));
    } finally {
      await fixture.release();
    }
  });

  it("publishes the module constants of a real product as its bytes store them", async () => {
    const fixture = await readerOverBytes(realShapedCarrier().bytes);
    try {
      const draft = await fixture.reader.nuitkaInventoryDraft();

      expect(
        draft?.constants.map((constant) => [
          constant.module_name,
          constant.index,
          constant.decoded,
          constant.repeats_previous,
          constant.value,
        ]),
      ).toEqual(REAL_MAIN_CONSTANTS);
    } finally {
      await fixture.release();
    }
  });
  it("leaves a constants blob stored inside a payload member to that member, never to the root", async () => {
    const innerBlob = headerlessIncbinRegion([
      chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunkRecord(
        "app.main",
        constantValuesChunkPart([{ kind: "text", value: "hello" }]),
      ),
    ]);
    // A KAX onefile payload member that is itself a compiled binary: its
    // `.bytecode` anchor sits inside the admitted payload range.
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          {
            name: "app.bin",
            flags: 1,
            content: Buffer.concat([
              Buffer.alloc(16, 0x90),
              innerBlob,
              Buffer.alloc(16, 0x90),
            ]),
          },
          { name: "data.txt", flags: 0, content: Buffer.from("data") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      await collectEntries(fixture.reader);
      const draft = await fixture.reader.nuitkaInventoryDraft();

      expect(draft?.constants_blob).toBeNull();
      expect(draft?.modules).toEqual([]);
      expect(draft?.module_listing.status).toBe("unknown");
      expect(draft?.limitations.join("\n")).toMatch(
        /inside the admitted payload/,
      );
    } finally {
      await fixture.release();
    }
  });

  it("hands its metadata_read_bytes budget to the constants blob locator", async () => {
    const locate = vi.spyOn(constantsBlobLocator, "locateNuitkaConstantsBlob");
    const { bytes } = elfRoDataCarrier(
      headerlessIncbinRegion([
        chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
        chunkRecord(
          "app.main",
          constantValuesChunkPart([{ kind: "text", value: "hello" }]),
        ),
      ]),
    );
    const fixture = await readerOverBytes(bytes, {
      ...DEFAULT_NUITKA_READER_LIMITS,
      metadata_read_bytes: 4 * 1024 * 1024,
    });
    try {
      await collectEntries(fixture.reader);
      await fixture.reader.nuitkaInventoryDraft();

      // No reader-local default: the locator spends the caller's limit.
      expect(locate).toHaveBeenCalledWith(expect.any(Buffer), {
        metadataReadBytes: 4 * 1024 * 1024,
      });
    } finally {
      locate.mockRestore();
      await fixture.release();
    }
  });

  it("inflates a KAY global frame once per reader instead of replaying its prefix for every member", async () => {
    // An odd-length name (here 7 bytes) and non-zero content keep the POSIX
    // reading unique under the head probe: an even-length name, or zero
    // bytes behind it, reads alike as UTF-16LE.
    const members = Array.from({ length: 8 }, (_, index) => ({
      name: `x${index}y.bin`,
      flags: 1,
      content: Buffer.alloc(64 * 1024, index + 1),
    }));
    // Replaying every member from the frame start would charge about
    // 2.25 MiB of expanded bytes for this 0.5 MiB stream; one retained
    // inflate charges the frame once (load + retention) and stays inside
    // a 1.5 MiB budget.
    const fixture = await readerOverBytes(
      peRdataCarrier(kayGlobalPayload({ dialect: "posix", members })).bytes,
      { ...DEFAULT_NUITKA_READER_LIMITS, expanded_bytes: 1536 * 1024 },
    );
    try {
      const entries = (await collectAll(fixture.reader)).filter(
        (entry) => entry.kind === "file",
      );
      expect(entries).toHaveLength(8);
      for (const entry of entries)
        expect((await bufferOf(await fixture.reader.open(entry))).length).toBe(
          64 * 1024,
        );
    } finally {
      await fixture.release();
    }
  });
});

describe("nuitka artifact reader failures and identity", () => {
  it("fails typed instead of publishing a partial inventory for an unparseable stream", async () => {
    const path = join(
      await createTestTempDirectory("rea-nuitka-reader-bad-"),
      "image",
    );
    const bytes = Buffer.concat([
      Buffer.from("KAX", "latin1"),
      Buffer.from([0xff, 0xff, 0xff, 0x7f]),
    ]);
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      const firstRecord: NuitkaStreamMember = {
        entryIndex: 0,
        flags: null,
        executable: null,
        symlink: null,
        linkTarget: null,
        checksumDeclared: false,
        crc32: null,
        crcStatus: "absent",
        declaredSize: 4,
        sourceName: "a",
        sourceNameHex: "6100",
        compressedSize: null,
        contentOffset: 4,
      };
      const structure: NuitkaLocatedStructure = {
        layout: "kax-kay-stream",
        carrier: "pe-section",
        resourceId: null,
        magic: "KAX",
        sliceName: null,
        payloadOffset: 0,
        payloadLength: bytes.length,
        certificateTableOffset: null,
        machine: null,
        carrierLimitations: [],
        dialect: "posix",
        archiveMode: "none",
        checksumLayout: "unknown",
        firstRecord,
        metadataBytesUsed: bytes.length,
        expandedBytesUsed: 0,
      };
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: bytes.length,
      };
      const reader = new NuitkaArtifactReader(
        path,
        admission,
        DEFAULT_NUITKA_READER_LIMITS,
      );
      try {
        let coverageSeen = false;
        await expect(
          (async () => {
            for await (const _entry of reader.entries(undefined, {
              onCoverage: () => {
                coverageSeen = true;
              },
            })) {
              // No entry may be published before the load fails.
            }
          })(),
        ).rejects.toMatchObject({
          name: "ArtifactReaderFailure",
          reason: "truncated",
          partialObservation: {
            stopped_at: { reason: "truncated", entry_index: 0, offset: 3 },
          },
        });
        expect(coverageSeen).toBe(false);
        expect(reader.formatMetadata()).toBeUndefined();
      } finally {
        await reader.close();
      }
    } finally {
      await handle.close();
    }
  });

  it("binds the carrier identity in prepareContainer", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "hello.bin", flags: 0, content: Buffer.from("x") }],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      await expect(
        fixture.reader.prepareContainer(`0${fixture.sha256.slice(1)}`),
      ).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "integrity",
      });
      await fixture.reader.prepareContainer(fixture.sha256);
    } finally {
      await fixture.release();
    }
  });
});

describe("nuitka artifact reader content streams", () => {
  it("opens a KAX member content stream with its carrier file offset", async () => {
    const { bytes, payloadOffset } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
          { name: "lib/data.txt", flags: 0, content: Buffer.from("data") },
          { name: "link", flags: 2, linkTarget: "lib/data.txt" },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries: import("../../resources/index.js").ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      const hello = entries.find((candidate) => candidate.kind === "file")!;
      const helloMetadata = hello.formatMetadata as Record<string, unknown>;
      expect(hello.byteOffset).toBe(
        payloadOffset + 3 + (helloMetadata.relative_offset as number),
      );
      expect(hello.byteOffset).toBeGreaterThan(payloadOffset + 3);
      const content = await bufferOf(await fixture.reader.open(hello));
      expect(content.toString("latin1")).toBe("bytes");

      const link = entries.find((candidate) => candidate.kind === "symlink")!;
      await expect(fixture.reader.open(link)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "path",
      });
      await expect(
        fixture.reader.open({ ...hello, adapterKey: "nuitka:unknown" }),
      ).rejects.toBeInstanceOf(ArtifactReaderFailure);
    } finally {
      await fixture.release();
    }
  });

  it("opens KAY global members by forward decompression with no file offset", async () => {
    const bytes = peResource27Carrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [
          { name: "first.bin", flags: 0, content: Buffer.from("AAAA") },
          { name: "second.bin", flags: 0, content: Buffer.from("BB") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries: import("../../resources/index.js").ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      const files = entries.filter((candidate) => candidate.kind === "file");
      expect(files[1]!.byteOffset).toBeNull();
      expect(
        (await bufferOf(await fixture.reader.open(files[0]!))).toString(
          "latin1",
        ),
      ).toBe("AAAA");
      // An earlier member after a later one restarts the global frame.
      expect(
        (await bufferOf(await fixture.reader.open(files[1]!))).toString(
          "latin1",
        ),
      ).toBe("BB");
      expect(
        (await bufferOf(await fixture.reader.open(files[0]!))).toString(
          "latin1",
        ),
      ).toBe("AAAA");
    } finally {
      await fixture.release();
    }
  });

  it("opens KAY per-file members from their independent frames", async () => {
    const { bytes, payloadOffset } = peRdataCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "one.bin", flags: 0, content: Buffer.from("payload") },
          { name: "two.bin", flags: 0, content: Buffer.from("second") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries: import("../../resources/index.js").ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      const files = entries.filter((candidate) => candidate.kind === "file");
      expect(files[1]!.byteOffset).toBeGreaterThan(payloadOffset + 3);
      expect(files[1]!.byteOffset).toBe(
        files[1]!.compressedSize === null ? 0 : files[1]!.byteOffset,
      );
      expect(
        (await bufferOf(await fixture.reader.open(files[0]!))).toString(
          "latin1",
        ),
      ).toBe("payload");
      expect(
        (await bufferOf(await fixture.reader.open(files[1]!))).toString(
          "latin1",
        ),
      ).toBe("second");
    } finally {
      await fixture.release();
    }
  });

  it("publishes the special floats, which have no JSON number, by their canonical bits", async () => {
    // The writer stores NaN, the infinities and a signed zero by their
    // special tag: the stream carries no bits, and the published bits are
    // the canonical encoding of the value the tag names.
    const bytes = elfRoDataCarrier(
      headerlessIncbinRegion([
        chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
        chunkRecord(
          "app.main",
          constantValuesChunkPart([
            { kind: "float", value: Number.NaN },
            { kind: "float-special", index: 1 },
            { kind: "float", value: Number.NEGATIVE_INFINITY },
          ]),
        ),
      ]),
    ).bytes;
    const fixture = await readerOverBytes(bytes);
    try {
      await collectEntries(fixture.reader);
      const draft = await fixture.reader.nuitkaInventoryDraft();
      const values = draft?.constants.map((constant) => constant.value);
      expect(values).toEqual([
        {
          value_kind: "float",
          float_value: null,
          float_bits_hex: "000000000000f87f",
          float_special: "positive-nan",
        },
        {
          value_kind: "float",
          float_value: -0,
          float_bits_hex: "0000000000000080",
          float_special: "negative-zero",
        },
        {
          value_kind: "float",
          float_value: null,
          float_bits_hex: "000000000000f0ff",
          float_special: "negative-infinity",
        },
      ]);
      for (const value of values ?? [])
        expect(nuitkaConstantValueSchema.safeParse(value).success).toBe(true);
    } finally {
      await fixture.release();
    }
  });

  it("cancels an open through the caller signal before reading", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [{ name: "hello.bin", flags: 0, content: Buffer.from("x") }],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries: import("../../resources/index.js").ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      const controller = new AbortController();
      controller.abort();
      await expect(
        fixture.reader.open(entries[0]!, controller.signal),
      ).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "cancelled",
      });
    } finally {
      await fixture.release();
    }
  });

  it("reuses the load-phase global frame plaintext for opens", async () => {
    const { bytes } = peRdataCarrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("hello") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      const member = entries.find((entry) => entry.path === "hello.bin");
      if (member === undefined) throw new Error("fixture omitted hello.bin");
      // The load phase inflated the frame and charged it once; opens reuse
      // that plaintext instead of reading and inflating it a second time.
      const readFrame = vi.mocked(readKayGlobalFrame);
      readFrame.mockClear();
      expect(
        (await bufferOf(await fixture.reader.open(member))).toString("utf8"),
      ).toBe("hello");
      expect(readFrame).not.toHaveBeenCalled();
    } finally {
      await fixture.release();
    }
  });
});

const consumeStream = async (
  fixture: ReaderFixture,
  entry: import("../../resources/index.js").ArtifactEntry,
): Promise<void> => {
  for await (const _chunk of await fixture.reader.open(entry)) {
    // Fully consume so the streaming CRC check completes.
  }
};

/** Admission for the unusable-zero CRC fixture, built through the
 * first-record probe (both dialect readings parse it). */
const zeroCrcAdmission = async (
  bytes: Buffer,
  payload: Buffer,
  payloadOffset: number,
  handle: FileHandle,
): Promise<NuitkaAdmission> => {
  const probe = await probeKaxKayStreamFirstRecord({
    payload: bytes.subarray(payloadOffset, payloadOffset + payload.length),
    dialect: "posix",
    closedCarrier: false,
    carrierLength: payload.length,
  });
  if (probe.status !== "located")
    throw new Error(`fixture unexpectedly probed ${probe.status}`);
  return {
    kind: "nuitka",
    structure: {
      layout: "kax-kay-stream",
      carrier: "pe-section",
      resourceId: null,
      magic: probe.magic,
      sliceName: null,
      payloadOffset,
      payloadLength: payload.length,
      certificateTableOffset: null,
      machine: null,
      carrierLimitations: [],
      dialect: "posix",
      archiveMode: probe.archiveMode,
      checksumLayout: probe.checksumLayout,
      firstRecord: probe.firstRecord,
      metadataBytesUsed: bytes.length,
      expandedBytesUsed: 0,
    },
    source: { handle, initial: await handle.stat() },
    metadataBytesUsed: bytes.length,
  };
};

const collectRawEntries = async (
  reader: NuitkaArtifactReader,
): Promise<import("../../resources/index.js").ArtifactEntry[]> => {
  const entries: import("../../resources/index.js").ArtifactEntry[] = [];
  for await (const entry of reader.entries()) entries.push(entry);
  return entries;
};

describe("nuitka artifact reader member CRC checks", () => {
  it("reports matched for a declared CRC that matches the opened content", async () => {
    const bytes = peResource27Carrier(
      kayGlobalPayload({
        dialect: "posix",
        checksums: true,
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("kay-global") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries = await collectRawEntries(fixture.reader);
      expect(fixture.reader.nuitkaChecks()).toEqual([]);
      await consumeStream(fixture, entries[0]!);
      const declared = (entries[0]!.formatMetadata as Record<string, unknown>)
        .crc32 as number;
      expect(fixture.reader.nuitkaChecks()).toEqual([
        {
          entryIndex: 0,
          path: entries[0]!.path,
          status: "matched",
          declaredCrc32: declared,
          actualCrc32: declared,
        },
      ]);
    } finally {
      await fixture.release();
    }
  });

  it("reports not-declared when the layout carries no CRC field", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes);
    try {
      const entries = await collectRawEntries(fixture.reader);
      await consumeStream(fixture, entries[0]!);
      expect(fixture.reader.nuitkaChecks()).toEqual([
        {
          entryIndex: 0,
          path: entries[0]!.path,
          status: "not-declared",
          declaredCrc32: null,
          actualCrc32: null,
        },
      ]);
    } finally {
      await fixture.release();
    }
  });

  it("maps a CRC32 field value of 0 to not-declared with a limitation", async () => {
    // The unusable-zero CRC field makes both name dialects read a first
    // record, so recognition reports unsupported;
    // this test pins the reader stage with the POSIX reading directly.
    const payload = kaxPayload({
      dialect: "posix",
      checksums: true,
      members: [
        {
          name: "hello.bin",
          flags: 0,
          crc32: "zero",
          content: Buffer.from("zeroed"),
        },
      ],
    });
    const { bytes, payloadOffset } = peRdataCarrier(payload);
    const path = join(
      await createTestTempDirectory("rea-nuitka-reader-zero-"),
      "image",
    );
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      const admission = await zeroCrcAdmission(
        bytes,
        payload,
        payloadOffset,
        handle,
      );
      const reader = new NuitkaArtifactReader(
        path,
        admission,
        DEFAULT_NUITKA_READER_LIMITS,
      );
      try {
        const entries = await collectRawEntries(reader);
        const metadata = entries[0]!.formatMetadata as Record<string, unknown>;
        expect(metadata).toMatchObject({
          checksum_declared: true,
          crc32: null,
        });
        expect(
          entries[0]!.limitations.some((limitation) =>
            limitation.includes("CRC32 field value of 0"),
          ),
        ).toBe(true);
        await consumeStream(
          { reader, sha256: "", release: async () => undefined },
          entries[0]!,
        );
        expect(reader.nuitkaChecks()).toEqual([
          {
            entryIndex: 0,
            path: entries[0]!.path,
            status: "not-declared",
            declaredCrc32: null,
            actualCrc32: null,
          },
        ]);
      } finally {
        await reader.close();
      }
    } finally {
      await handle.close();
    }
  });

  it("matches an empty member's stored CRC 1 against its computed zero", () => {
    // The producer writes `crc32 or 1`, so an empty file computes 0 and is
    // stored as 1; the verifier compares the stored form but keeps the raw
    // computed value in the observed fact.
    const recorded: NuitkaMemberCheck[] = [];
    const verify = nuitkaMemberCrcVerifier(1, 0, "empty.bin", (check) => {
      recorded.push(check);
    });

    expect(() => verify(0)).not.toThrow();
    expect(recorded).toEqual([
      {
        entryIndex: 0,
        path: "empty.bin",
        status: "matched",
        declaredCrc32: 1,
        actualCrc32: 0,
      },
    ]);
  });

  it("records mismatched and fails typed with declared and actual CRC values", async () => {
    const recorded: NuitkaMemberCheck[] = [];
    const verify = nuitkaMemberCrcVerifier(
      0xdeadbeef,
      0,
      "hello.bin",
      (check) => {
        recorded.push(check);
      },
    );
    expect(() => verify(0x12345678)).toThrowError(
      expect.objectContaining({
        name: "ArtifactReaderFailure",
        reason: "integrity",
        integrityCheck: "declared-digest",
      }),
    );
    expect(recorded).toEqual([
      {
        entryIndex: 0,
        path: "hello.bin",
        status: "mismatched",
        declaredCrc32: 0xdeadbeef,
        actualCrc32: 0x12345678,
      },
    ]);
  });
});

describe("nuitka artifact reader extraction budgets", () => {
  it("enforces the per-open member and expanded budgets", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
          { name: "other.bin", flags: 0, content: Buffer.from("more") },
        ],
      }),
    );
    const path = join(
      await createTestTempDirectory("rea-nuitka-reader-limits-"),
      "image",
    );
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      const probe = await classifyNuitkaStructure(handle, bytes.length);
      if (probe.status !== "located")
        throw new Error(`fixture unexpectedly classified ${probe.status}`);
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure: probe.structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: probe.structure.metadataBytesUsed,
      };
      const reader = new NuitkaArtifactReader(path, admission, {
        ...DEFAULT_NUITKA_READER_LIMITS,
        member_bytes: 2,
        expanded_bytes: 1,
      });
      try {
        const entries: import("../../resources/index.js").ArtifactEntry[] = [];
        for await (const entry of reader.entries()) entries.push(entry);
        await expect(reader.open(entries[0]!)).rejects.toMatchObject({
          name: "ArtifactReaderFailure",
          reason: "limit",
          boundary: "file-size",
        });
        // KAX members decompress nothing: the expanded budget stays unused
        // and the member opens normally.
        const second = new NuitkaArtifactReader(path, admission, {
          ...DEFAULT_NUITKA_READER_LIMITS,
          member_bytes: 512,
          expanded_bytes: 2,
        });
        try {
          const secondEntries: import("../../resources/index.js").ArtifactEntry[] =
            [];
          for await (const entry of second.entries()) secondEntries.push(entry);
          const content = await bufferOf(await second.open(secondEntries[0]!));
          expect(content.toString("latin1")).toBe("bytes");
        } finally {
          await second.close();
        }
      } finally {
        await reader.close();
      }
    } finally {
      await handle.close();
    }
  });
});

const twoMembers = (): Buffer =>
  peRdataCarrier(
    kaxPayload({
      dialect: "posix",
      members: [
        { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
        { name: "lib/other.bin", flags: 0, content: Buffer.from("more") },
      ],
    }),
  ).bytes;

const expectLimitDetail = (
  failure: unknown,
  parameter: string,
  extra: Record<string, unknown> = {},
): void => {
  expect(failure).toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "limit",
    readerLimit: {
      parameter,
      applies_at: "next_operation",
      agent_editable: true,
      can_increase: true,
      update_mode: "parameter",
      pending_restart: false,
      ...extra,
    },
  });
};

const expectBoundary = (failure: unknown, boundary: string): void => {
  expect(failure).toMatchObject({ boundary });
};

describe("nuitka artifact reader limit effect points", () => {
  it("fails with a structured payload_bytes reader_limit before reading the payload", async () => {
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      payload_bytes: 16,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // No entry may surface before admission fails.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(failure, "artifact_limits.nuitka.payload_bytes", {
          effective_value: 16,
          unit: "bytes",
        });
        expectBoundary(failure, "file-size");
        return true;
      });
      expect(fixture.reader.formatMetadata()).toBeUndefined();
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured constant_value_bytes reader_limit for one oversized constant", async () => {
    const fixture = await readerOverBytes(
      elfRoDataCarrier(
        headerlessIncbinRegion([
          chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
          chunkRecord(
            "app.main",
            constantValuesChunkPart([{ kind: "text", value: "x".repeat(64) }]),
          ),
        ]),
      ).bytes,
      { ...DEFAULT_NUITKA_READER_LIMITS, constant_value_bytes: 16 },
    );
    try {
      await expect(fixture.reader.nuitkaInventoryDraft()).rejects.toSatisfy(
        (failure: unknown) => {
          expectLimitDetail(
            failure,
            "artifact_limits.nuitka.constant_value_bytes",
            {
              effective_value: 16,
              unit: "bytes",
              required_value: 64,
            },
          );
          return true;
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("names a fixed allowance for an integer beyond the digit ceiling, which no setting raises", async () => {
    // The decimal conversion behind the representation grows with the
    // square of the digit count, so the ceiling is release-fixed: raising
    // constant_value_bytes does not admit the value.
    const limbs = 112_368;
    const body = Buffer.alloc(limbs * 3);
    for (let index = 0; index < limbs; index += 1)
      body.set([0xff, 0xff, 0x07], index * 3);
    const fixture = await readerOverBytes(
      elfRoDataCarrier(
        headerlessIncbinRegion([
          chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
          chunkRecord(
            "app.main",
            rawChunkPart(
              1,
              Buffer.concat([Buffer.from([0x67]), fixtureUleb128(limbs), body]),
            ),
          ),
        ]),
      ).bytes,
    );
    try {
      await expect(fixture.reader.nuitkaInventoryDraft()).rejects.toMatchObject(
        {
          name: "ArtifactReaderFailure",
          reason: "limit",
          boundary: "capacity",
          fixedAllowance: {
            name: "The Nuitka constant integer digit ceiling",
            limit: NUITKA_CONST_INT_MAX_DECIMAL_DIGITS,
            unit: "digits",
          },
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured representation_bytes reader_limit for the published constants", async () => {
    // The published constants share `representation_bytes` with the member
    // paths the reader retained (a repeated value is charged again), and a
    // stop there is a memory-boundary limit, never a partial inventory.
    const fixture = await readerOverBytes(
      elfRoDataCarrier(
        headerlessIncbinRegion([
          chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
          chunkRecord(
            "app.main",
            constantValuesChunkPart([{ kind: "text", value: "x".repeat(300) }]),
          ),
        ]),
      ).bytes,
      { ...DEFAULT_NUITKA_READER_LIMITS, representation_bytes: 900 },
    );
    try {
      await expect(fixture.reader.nuitkaInventoryDraft()).rejects.toSatisfy(
        (failure: unknown) => {
          expectLimitDetail(
            failure,
            "artifact_limits.nuitka.representation_bytes",
            {
              effective_value: 900,
              unit: "bytes",
              required_value: expect.any(Number),
            },
          );
          return true;
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured module_count reader_limit when constants chunks outnumber it", async () => {
    const fixture = await readerOverBytes(
      elfRoDataCarrier(
        headerlessIncbinRegion([
          // The `.bytecode` anchor opens every real blob.
          chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0)),
          chunkRecord("m.a", constantValuesChunkPart([{ kind: "none" }])),
          chunkRecord("m.b", constantValuesChunkPart([{ kind: "none" }])),
          chunkRecord("m.c", constantValuesChunkPart([{ kind: "none" }])),
        ]),
      ).bytes,
      { ...DEFAULT_NUITKA_READER_LIMITS, module_count: 2 },
    );
    try {
      await expect(fixture.reader.nuitkaInventoryDraft()).rejects.toSatisfy(
        (failure: unknown) => {
          expectLimitDetail(failure, "artifact_limits.nuitka.module_count", {
            effective_value: 2,
            unit: "count",
            required_value: 3,
          });
          return true;
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured constant_count reader_limit before the chunk is decoded", async () => {
    const fixture = await readerOverBytes(
      elfRoDataCarrier(
        headerlessIncbinRegion([
          chunkRecord(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0)),
          chunkRecord(
            "app.main",
            constantValuesChunkPart(
              Array.from({ length: 5 }, () => ({ kind: "none" as const })),
            ),
          ),
        ]),
      ).bytes,
      { ...DEFAULT_NUITKA_READER_LIMITS, constant_count: 4 },
    );
    try {
      await expect(fixture.reader.nuitkaInventoryDraft()).rejects.toSatisfy(
        (failure: unknown) => {
          expectLimitDetail(failure, "artifact_limits.nuitka.constant_count", {
            effective_value: 4,
            unit: "count",
            required_value: 5,
          });
          return true;
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured member_count reader_limit when entries exceed the budget", async () => {
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      member_count: 1,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // Admission fails before any occurrence is published.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(failure, "artifact_limits.nuitka.member_count", {
          effective_value: 1,
          unit: "count",
          required_value: 2,
        });
        expectBoundary(failure, "capacity");
        return true;
      });
    } finally {
      await fixture.release();
    }
  });

  it("fails with the same member_count reader_limit for TOC entries", async () => {
    // The TOC layout projects the entries recognition resolved; member_count
    // must bind for it exactly as it does for member streams.
    const { bytes } = elfRoDataCarrier(
      tocPayload({
        entries: [
          { name: "a", content: Buffer.from("x") },
          { name: "b", content: Buffer.from("y") },
        ],
      }),
    );
    const fixture = await readerOverBytes(bytes, {
      ...DEFAULT_NUITKA_READER_LIMITS,
      member_count: 1,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // The count is checked before any entry is projected.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(failure, "artifact_limits.nuitka.member_count", {
          effective_value: 1,
          unit: "count",
          required_value: 2,
        });
        return true;
      });
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured member_bytes reader_limit carrying the required size", async () => {
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      member_bytes: 2,
    });
    try {
      const entries = [...(await collectAll(fixture.reader))];
      await expect(fixture.reader.open(entries[0]!)).rejects.toSatisfy(
        (failure: unknown) => {
          expectLimitDetail(failure, "artifact_limits.nuitka.member_bytes", {
            effective_value: 2,
            unit: "bytes",
            required_value: 5,
          });
          expectBoundary(failure, "file-size");
          return true;
        },
      );
    } finally {
      await fixture.release();
    }
  });

  it("maps an over-budget path to an indexed safe path instead of failing", async () => {
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      path_parts: 1,
    });
    try {
      const observed = await collectEntries(fixture.reader);
      expect(observed.entries).toHaveLength(3);
      // hello.bin keeps its single-component path; lib/other.bin exceeds the
      // one-component budget and maps to an indexed safe path, with the
      // shared unsafe bucket retained as a derived directory.
      expect(observed.entries[0]!.path).toBe("hello.bin");
      expect(observed.entries[1]!.path).toMatch(
        /^__nuitka_unsafe__\/1-[0-9a-f]{8}$/,
      );
      expect(
        observed.entries[1]!.limitations.some((limitation) =>
          limitation.includes("path_parts"),
        ),
      ).toBe(true);
      expect(
        observed.entries.some((entry) => entry.path === "__nuitka_unsafe__"),
      ).toBe(true);
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured path_nodes reader_limit over the retained namespace", async () => {
    // hello.bin contributes one node; lib/other.bin contributes lib and
    // lib/other.bin — three retained namespace nodes in total.
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      path_nodes: 2,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // Namespace admission fails before publication.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(failure, "artifact_limits.nuitka.path_nodes", {
          unit: "count",
        });
        expectBoundary(failure, "memory");
        return true;
      });
    } finally {
      await fixture.release();
    }
  });

  it("fails with a structured representation_bytes reader_limit for retained member metadata", async () => {
    const fixture = await readerOverBytes(twoMembers(), {
      ...DEFAULT_NUITKA_READER_LIMITS,
      representation_bytes: 8,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // Representation admission fails before publication.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(
          failure,
          "artifact_limits.nuitka.representation_bytes",
          { effective_value: 8, unit: "bytes" },
        );
        expectBoundary(failure, "memory");
        return true;
      });
    } finally {
      await fixture.release();
    }
  });
});

describe("nuitka artifact reader expanded_bytes ledger", () => {
  it("charges recognition and load decompression of a KAY global frame to expanded_bytes", async () => {
    const bytes = peRdataCarrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [
          { name: "hello.bin", flags: 0, content: Buffer.from("bytes") },
          { name: "other.bin", flags: 0, content: Buffer.from("more") },
        ],
      }),
    ).bytes;
    const path = join(
      await createTestTempDirectory("rea-nuitka-reader-expanded-"),
      "image",
    );
    await writeFile(path, bytes);
    const handle = await open(path, "r");
    try {
      const probe = await classifyNuitkaStructure(handle, bytes.length);
      if (probe.status !== "located")
        throw new Error(`fixture unexpectedly classified ${probe.status}`);
      const admission: NuitkaAdmission = {
        kind: "nuitka",
        structure: probe.structure,
        source: { handle, initial: await handle.stat() },
        metadataBytesUsed: probe.structure.metadataBytesUsed,
      };
      // Recognition already spent `recognitionBytes` on the ledger (locator
      // prefix plus every dialect probe). Leaving one spare byte forces the
      // load-phase frame decompression over the structured expanded limit.
      const recognitionBytes = probe.structure.expandedBytesUsed;
      expect(recognitionBytes).toBeGreaterThan(0);
      const admissionFor = (): NuitkaAdmission => ({
        ...admission,
        structure: { ...probe.structure },
      });
      const refused = new NuitkaArtifactReader(path, admissionFor(), {
        ...DEFAULT_NUITKA_READER_LIMITS,
        expanded_bytes: recognitionBytes + 1,
      });
      try {
        await expect(async () => {
          for await (const _entry of refused.entries()) {
            // The expanded ledger fails the load before publication.
          }
        }).rejects.toSatisfy((failure: unknown) => {
          expectLimitDetail(failure, "artifact_limits.nuitka.expanded_bytes", {
            effective_value: recognitionBytes + 1,
            unit: "bytes",
          });
          expectBoundary(failure, "capacity");
          return true;
        });
      } finally {
        await refused.close();
      }
      const raised = new NuitkaArtifactReader(path, admissionFor(), {
        ...DEFAULT_NUITKA_READER_LIMITS,
        expanded_bytes: recognitionBytes * 2,
      });
      try {
        const entries = await collectAll(raised);
        expect(entries.length).toBeGreaterThan(0);
      } finally {
        await raised.close();
      }
    } finally {
      await handle.close();
    }
  });
});

const collectAll = async (
  reader: NuitkaArtifactReader,
): Promise<import("../../resources/index.js").ArtifactEntry[]> => {
  const entries: import("../../resources/index.js").ArtifactEntry[] = [];
  for await (const entry of reader.entries()) entries.push(entry);
  return entries;
};

const bufferOf = async (
  stream: import("node:stream").Readable,
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

describe("nuitka artifact reader TOC layout", () => {
  it("projects TOC entries with body ranges, per-entry CRC and symlink facts", async () => {
    const content = Buffer.from("MACHO", "utf8");
    const payload = tocPayload({
      entryLayout: "with-crc32",
      entries: [
        {
          name: "hello.bin",
          executable: true,
          content,
          crc32: fixtureCrc32(content),
        },
        { name: "lib/data.txt", content: Buffer.from("data", "utf8") },
        { name: "link", linkTarget: "lib/data.txt" },
      ],
    });
    const { bytes, payloadOffset } = elfRoDataCarrier(payload);
    const fixture = await readerOverBytes(bytes);
    try {
      const { entries } = await collectEntries(fixture.reader);
      expect(entries.map((entry) => [entry.path, entry.kind])).toEqual([
        ["hello.bin", "file"],
        ["lib/data.txt", "file"],
        ["link", "symlink"],
        ["lib", "directory"],
      ]);
      const hello = entries[0]!;
      expect(hello.metadata).toMatchObject({
        kind: "nuitka-entry",
        content_origin: "toc-body",
        flags: 1,
        executable: true,
        symlink: false,
        checksum_declared: true,
        crc32: fixtureCrc32(content),
        // Body compression is whole-body; no per-member compressed size.
        compressed_size: null,
      });
      expect(typeof hello.metadata?.relative_offset).toBe("number");
      const link = entries[2]!;
      expect(link.declaredSize).toBeNull();
      expect(link.compressedSize).toBeNull();
      expect(link.metadata?.relative_offset).toBeNull();

      const root = fixture.reader.formatMetadata();
      expect(root).toMatchObject({
        kind: "nuitka",
        layout_family: "toc",
        payload_compression: "none",
        payload_archive_mode: "none",
        payload_checksum_layout: "with-crc32",
        entry_layout: "toc-with-crc32",
      });
      expect(root?.toc_offset).toBe(16);
      expect(root?.body_offset).toBe(16 + root!.toc_size!);
      expect(root?.body_size).toBe(content.length + 4);
      expect(root?.payload_end).toBe(payloadOffset + payload.length);

      const all = await collectAll(fixture.reader);
      const helloEntry = all.find(
        (candidate) => candidate.path === "hello.bin",
      )!;
      // An uncompressed body member addresses its file range directly.
      expect(helloEntry.byteOffset).toBe(
        payloadOffset +
          root!.body_offset! +
          (hello.metadata!.relative_offset as number),
      );
      const opened = await bufferOf(await fixture.reader.open(helloEntry));
      expect(opened.toString("latin1")).toBe("MACHO");
      expect(fixture.reader.nuitkaChecks()).toMatchObject([
        {
          path: "hello.bin",
          status: "matched",
          declaredCrc32: fixtureCrc32(content),
          actualCrc32: fixtureCrc32(content),
        },
      ]);

      const linkEntry = all.find((candidate) => candidate.path === "link")!;
      await expect(fixture.reader.open(linkEntry)).rejects.toMatchObject({
        name: "ArtifactReaderFailure",
        reason: "path",
      });
    } finally {
      await fixture.release();
    }
  });

  it("decompresses a zstd body per member with no file offset", async () => {
    const payload = tocPayload({
      entries: [
        { name: "first.bin", content: Buffer.from("AAAA", "utf8") },
        { name: "second.bin", content: Buffer.from("BB", "utf8") },
      ],
      compression: "zstd",
    });
    const { bytes } = elfRoDataCarrier(payload);
    const fixture = await readerOverBytes(bytes);
    try {
      const all = await collectAll(fixture.reader);
      const first = all.find((candidate) => candidate.path === "first.bin")!;
      expect(first.byteOffset).toBeNull();
      expect(first.compressedSize).toBeNull();
      expect(fixture.reader.formatMetadata()).toMatchObject({
        payload_compression: "zstd",
        payload_archive_mode: "single-stream",
        entry_layout: "toc-without-crc32",
      });
      expect(
        (await bufferOf(await fixture.reader.open(first))).toString("latin1"),
      ).toBe("AAAA");
      const second = all.find((candidate) => candidate.path === "second.bin")!;
      expect(
        (await bufferOf(await fixture.reader.open(second))).toString("latin1"),
      ).toBe("BB");
    } finally {
      await fixture.release();
    }
  });

  it("reports a TOC CRC field value of 0 as not declared", async () => {
    const payload = tocPayload({
      entryLayout: "with-crc32",
      entries: [
        { name: "a", content: Buffer.from("x", "utf8"), crc32: "zero" },
      ],
    });
    const { bytes } = elfRoDataCarrier(payload);
    const fixture = await readerOverBytes(bytes);
    try {
      const all = await collectAll(fixture.reader);
      const entry = all[0]!;
      expect(entry.formatMetadata).toMatchObject({
        checksum_declared: false,
        crc32: 0,
      });
      expect(
        entry.limitations.some((limitation) => limitation.includes("CRC")),
      ).toBe(true);
      await bufferOf(await fixture.reader.open(entry));
      expect(fixture.reader.nuitkaChecks()).toMatchObject([
        { status: "not-declared", declaredCrc32: null, actualCrc32: null },
      ]);
    } finally {
      await fixture.release();
    }
  });
});

describe("fat Mach-O slice inventory", () => {
  it("keeps each slice as its own occurrence with its own members", async () => {
    const arm = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "arm.txt", content: Buffer.from("arm", "utf8") }],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const x64 = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "x64.txt", content: Buffer.from("x64", "utf8") }],
      }),
      MACHO_CPUTYPE_X64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const fixture = await readerOverBytes(fat.bytes);
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      expect(
        entries
          .filter(
            (entry) =>
              entry.kind === "directory" && entry.path.startsWith("slices/"),
          )
          .map((entry) => entry.path),
      ).toEqual(["slices/x86_64", "slices/arm64"]);
      const armMember = entries.find(
        (entry) => entry.path === "slices/arm64/arm.txt",
      );
      const x64Member = entries.find(
        (entry) => entry.path === "slices/x86_64/x64.txt",
      );
      expect(armMember?.kind).toBe("file");
      expect(x64Member?.kind).toBe("file");
      expect(
        (await bufferOf(await fixture.reader.open(armMember!))).toString(
          "utf8",
        ),
      ).toBe("arm");
      expect(
        (await bufferOf(await fixture.reader.open(x64Member!))).toString(
          "utf8",
        ),
      ).toBe("x64");
      expect(fixture.reader.nuitkaChecks().map((check) => check.path)).toEqual([
        "slices/arm64/arm.txt",
        "slices/x86_64/x64.txt",
      ]);
    } finally {
      await fixture.release();
    }
  });

  it("preserves repeated stored member paths across fat slices", async () => {
    const arm = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "café.bin", content: Buffer.from("arm-a", "utf8") },
          { name: "cafe\u0301.bin", content: Buffer.from("arm-b", "utf8") },
        ],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const x64 = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "café.bin", content: Buffer.from("x64-a", "utf8") },
          { name: "cafe\u0301.bin", content: Buffer.from("x64-b", "utf8") },
        ],
      }),
      MACHO_CPUTYPE_X64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const fixture = await readerOverBytes(fat.bytes);
    try {
      const all = await collectAll(fixture.reader);
      expect(
        all.filter(
          (entry) => entry.kind === "file" && entry.path.endsWith("/café.bin"),
        ),
      ).toHaveLength(4);
    } finally {
      await fixture.release();
    }
  });

  it("shares path_nodes across fat slices", async () => {
    const arm = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "arm.txt", content: Buffer.from("arm", "utf8") }],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const x64 = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "x64.txt", content: Buffer.from("x64", "utf8") }],
      }),
      MACHO_CPUTYPE_X64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const fixture = await readerOverBytes(fat.bytes, {
      ...DEFAULT_NUITKA_READER_LIMITS,
      path_nodes: 4,
    });
    try {
      // The final namespace has `slices`, two slice directories and two
      // members: five nodes, even though each slice alone has three.
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // The shared path budget fails before publication.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(failure, "artifact_limits.nuitka.path_nodes", {
          unit: "count",
        });
        expectBoundary(failure, "memory");
        return true;
      });
    } finally {
      await fixture.release();
    }
  });

  it("shares representation_bytes across fat slices", async () => {
    const arm = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "arm.txt", content: Buffer.from("arm", "utf8") }],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const x64 = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "x64.txt", content: Buffer.from("x64", "utf8") }],
      }),
      MACHO_CPUTYPE_X64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const fixture = await readerOverBytes(fat.bytes, {
      ...DEFAULT_NUITKA_READER_LIMITS,
      representation_bytes: 100,
    });
    try {
      await expect(async () => {
        for await (const _entry of fixture.reader.entries()) {
          // The shared representation budget fails before publication.
        }
      }).rejects.toSatisfy((failure: unknown) => {
        expectLimitDetail(
          failure,
          "artifact_limits.nuitka.representation_bytes",
          { effective_value: 100, unit: "bytes" },
        );
        expectBoundary(failure, "memory");
        return true;
      });
    } finally {
      await fixture.release();
    }
  });

  it("inflates each KAY global frame of a fat container exactly once", async () => {
    // The load phase inflates and charges both frames. Seeding only the
    // first slice's frame in the reader cache made the first open() of a
    // later slice read and inflate its frame a second time.
    // An odd-length member name keeps the dialect unique for each slice.
    const payload = () =>
      kayGlobalPayload({
        dialect: "posix",
        members: [
          {
            name: "payload.bin",
            flags: 0,
            content: Buffer.alloc(4096, 0x61),
          },
        ],
      });
    const x64 = machoConstCarrier(payload(), MACHO_CPUTYPE_X64);
    const arm = machoConstCarrier(payload(), MACHO_CPUTYPE_ARM64);
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const readFrame = vi.mocked(readKayGlobalFrame);
    readFrame.mockClear();
    const fixture = await readerOverBytes(fat.bytes);
    try {
      const entries = await collectAll(fixture.reader);
      for (const entry of entries.filter(
        (candidate) => candidate.kind === "file",
      ))
        await bufferOf(await fixture.reader.open(entry));
      // The load phase inflates each slice's frame inside the stream parser
      // and seeds the cache with it: no member read inflates a frame again.
      // Before the cache was keyed per slice, the first member of the second
      // slice read and inflated its frame a second time.
      expect(readFrame).not.toHaveBeenCalled();
    } finally {
      await fixture.release();
    }
  });

  it("inventories every TOC slice and opens each member from its own body", async () => {
    const arm = machoConstCarrier(
      tocPayload({
        entries: [{ name: "arm.txt", content: Buffer.from("arm") }],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const x64 = machoConstCarrier(
      tocPayload({
        entries: [{ name: "x64.txt", content: Buffer.from("x64") }],
      }),
      MACHO_CPUTYPE_X64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: arm.bytes },
    ]);
    const fixture = await readerOverBytes(fat.bytes);
    try {
      const entries: ArtifactEntry[] = [];
      for await (const entry of fixture.reader.entries()) entries.push(entry);
      expect(
        entries
          .filter(
            (entry) =>
              entry.kind === "directory" && entry.path.startsWith("slices/"),
          )
          .map((entry) => entry.path),
      ).toEqual(["slices/x86_64", "slices/arm64"]);
      const armMember = entries.find(
        (entry) => entry.path === "slices/arm64/arm.txt",
      );
      const x64Member = entries.find(
        (entry) => entry.path === "slices/x86_64/x64.txt",
      );
      expect(armMember?.kind).toBe("file");
      expect(x64Member?.kind).toBe("file");
      // Each slice's TOC addresses its own body, so a member must be read
      // through the structure of the slice that declares it.
      expect(
        (await bufferOf(await fixture.reader.open(armMember!))).toString(
          "utf8",
        ),
      ).toBe("arm");
      expect(
        (await bufferOf(await fixture.reader.open(x64Member!))).toString(
          "utf8",
        ),
      ).toBe("x64");
    } finally {
      await fixture.release();
    }
  });
});
