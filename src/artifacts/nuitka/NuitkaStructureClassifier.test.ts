/** Unit tests for the Nuitka structure classifier: located verdicts carry the
 * unique bounded head interpretation, budget exhaustion reports limited,
 * multiple
 * self-consistent candidates conflict instead of scoring, and a confirmed
 * carrier with no decodable head stays unsupported with its claim preserved.
 */
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import {
  bareMagicPayload,
  bytecodeChunkPart,
  carrierRegionBytes,
  elf32RoDataCarrier,
  elfRoDataCarrier,
  fixtureCrc32,
  headerlessIncbinRegion,
  kaxPayload,
  kayGlobalPayload,
  kayPerFilePayload,
  machoConstCarrier,
  fatMachoCarrier,
  MACHO_CPUTYPE_ARM64,
  MACHO_CPUTYPE_X64,
  emptyBytecodeChunkRegion,
  peRdataCarrier,
  peResource27Carrier,
  peWithoutResources,
  tocPayload,
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_CONSTANTS_ANCHOR,
  NUITKA_KAY_MAGIC,
  NUITKA_ZSTD_FRAME_MAGIC,
  type NuitkaTocFixtureEntry,
} from "./Nuitka.fixture.js";
import {
  classifyNuitkaMetadataOnly,
  classifyNuitkaStructure,
} from "./NuitkaStructureClassifier.js";

const posixMembers = [
  { name: "hello.bin", flags: 0, content: Buffer.from("bytes", "utf8") },
  { name: "lib.so", flags: 0, content: Buffer.from("so", "utf8") },
];

const classifyBytes = async (
  bytes: Buffer,
  metadataReadBytes?: number,
  expandedBytes?: number,
): Promise<Awaited<ReturnType<typeof classifyNuitkaStructure>>> => {
  const path = join(
    await createTestTempDirectory("rea-nuitka-classifier-"),
    "image",
  );
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  try {
    return await classifyNuitkaStructure(
      handle,
      (await handle.stat()).size,
      undefined,
      {
        ...(metadataReadBytes === undefined ? {} : { metadataReadBytes }),
        ...(expandedBytes === undefined ? {} : { expandedBytes }),
      },
    );
  } finally {
    await handle.close();
  }
};

/** KAY per-file stream whose declared frame fails to decompress: the carrier
 * locator accepts it structurally, the head probe must refuse it. */
const corruptFramePerFilePayload = (): Buffer => {
  const frame = Buffer.concat([
    NUITKA_ZSTD_FRAME_MAGIC,
    Buffer.from([0xde, 0xad, 0xbe, 0xef]),
  ]);
  const record = Buffer.concat([
    Buffer.from("one.bin\0", "latin1"),
    Buffer.from([0]),
    (() => {
      const size = Buffer.alloc(8);
      size.writeBigUInt64LE(4n);
      return size;
    })(),
    (() => {
      const length = Buffer.alloc(4);
      length.writeUInt32LE(frame.length);
      return length;
    })(),
    frame,
    Buffer.from([0]),
  ]);
  return Buffer.concat([NUITKA_KAY_MAGIC, record]);
};

/** Classifies bytes and narrows to a located TOC verdict; other states fail
 * the fixture instead of the assertion. */
const tocLocated = async (bytes: Buffer) => {
  const probe = await classifyBytes(bytes);
  if (probe.status !== "located" || probe.structure.layout !== "toc")
    throw new Error(`fixture unexpectedly classified ${probe.status}`);
  return probe;
};

/** Classifies bytes and narrows to the KAX/KAY stream reading; TOC verdicts
 * and non-located states fail the fixture instead of the assertion. */
const streamLocated = async (bytes: Buffer, metadataReadBytes?: number) => {
  const probe = await classifyBytes(bytes, metadataReadBytes);
  if (probe.status !== "located" || probe.structure.layout !== "kax-kay-stream")
    throw new Error(`fixture unexpectedly classified ${probe.status}`);
  return { probe, structure: probe.structure };
};

describe("nuitka structure classifier", () => {
  it("locates a KAX section carrier with the unique bounded head interpretation", async () => {
    const leading = Buffer.alloc(64, 0xab);
    const { bytes, payloadOffset } = peRdataCarrier(
      kaxPayload({ dialect: "posix", members: posixMembers }),
      { before: leading },
    );

    const { probe, structure } = await streamLocated(bytes);

    expect(structure.carrier).toBe("pe-section");
    expect(structure.resourceId).toBeNull();
    expect(structure.magic).toBe("KAX");
    expect(structure.payloadOffset).toBe(payloadOffset);
    expect(structure.dialect).toBe("posix");
    // CRC presence is ambiguous at identification, never guessed.
    expect(structure.checksumLayout).toBe("unknown");
    expect(structure.firstRecord.sourceName).toBe("hello.bin");
    expect(structure.metadataBytesUsed).toBeGreaterThan(0);
    expect(probe.claim).toMatchObject({
      format: "nuitka",
      layout: "kax-kay-stream",
      offset: payloadOffset,
    });
  });

  it("resolves the dialect from the whole stream when both read the first record alike", async () => {
    // `m0.bin` has an even byte length and flags 0, so its NUL and flags
    // read as a UTF-16LE terminator and the Windows dialect reads the same
    // record; the odd-length second record separates the two readings.
    const { structure } = await streamLocated(
      peRdataCarrier(
        kaxPayload({
          dialect: "posix",
          members: [
            { name: "m0.bin", flags: 0, content: Buffer.from("bytes") },
            { name: "m.bin", flags: 0, content: Buffer.from("so") },
          ],
        }),
      ).bytes,
    );

    expect(structure.dialect).toBe("posix");
    expect(structure.firstRecord.sourceName).toBe("m0.bin");
  });

  it("locates the resource 27 KAY global carrier as a closed payload", async () => {
    const image = peResource27Carrier(
      kayGlobalPayload({
        dialect: "posix",
        members: [{ name: "hello.bin", flags: 0, content: Buffer.from("kay") }],
      }),
    );

    const { structure } = await streamLocated(image);

    expect(structure.carrier).toBe("pe-resource");
    expect(structure.resourceId).toBe(27);
    expect(structure.magic).toBe("KAY");
    expect(structure.archiveMode).toBe("single-stream");
  });

  it("keeps the Windows UTF-16 dialect as the unique head interpretation", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "windows",
        members: [{ name: "hello.bin", flags: 0, content: Buffer.from("win") }],
      }),
    );

    const { structure } = await streamLocated(bytes);

    expect(structure.dialect).toBe("windows");
    expect(structure.firstRecord.flags).toBeNull();
  });

  it("reports per-file KAY archive mode from the bounded head", async () => {
    const { bytes } = peRdataCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "one.bin", flags: 0, content: Buffer.from("payload") },
        ],
      }),
    );

    const { structure } = await streamLocated(bytes);

    expect(structure.magic).toBe("KAY");
    expect(structure.archiveMode).toBe("per-file-zstd");
  });

  it("stays absent for non-PE images, bare magic, and resource-only PEs", async () => {
    const plain = await classifyBytes(
      Buffer.from("This program was created with Nuitka version 2.5.1"),
    );
    const bare = await classifyBytes(
      peRdataCarrier(bareMagicPayload(), { before: Buffer.alloc(32, 1) }).bytes,
    );
    const noPayload = await classifyBytes(peWithoutResources());

    expect(plain).toEqual({ status: "absent" });
    expect(bare).toEqual({ status: "absent" });
    expect(noPayload).toEqual({ status: "absent" });
  });

  it("conflicts between self-consistent candidates instead of scoring", async () => {
    const first = kaxPayload({ dialect: "posix", members: posixMembers });
    const second = kaxPayload({
      dialect: "posix",
      members: [{ name: "other.bin", flags: 0, content: Buffer.from("zzz") }],
    });
    const { bytes } = peRdataCarrier(
      carrierRegionBytes(second, {
        before: Buffer.concat([first, Buffer.alloc(8, 0xcd)]),
      }),
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("conflict");
    if (probe.status !== "conflict") return;
    expect(probe.candidates).toHaveLength(2);
    for (const claim of probe.candidates) {
      expect(claim.format).toBe("nuitka");
      expect(claim.layout).toBe("kax-kay-stream");
    }
  });

  it("states that the conflict list is incomplete when admission stopped early", async () => {
    // Three independent payloads one behind another: the second already
    // decides the conflict and the third site is not examined.
    const payload = (name: string) =>
      kaxPayload({
        dialect: "posix",
        members: [{ name, flags: 0, content: Buffer.from(name) }],
      });
    const { bytes } = peRdataCarrier(
      carrierRegionBytes(payload("two.bin"), {
        before: payload("one.bin"),
        after: payload("three.bin"),
      }),
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("conflict");
    if (probe.status !== "conflict") return;
    expect(probe.candidates).toHaveLength(2);
    expect(probe.message).toMatch(/At least 2 .*not examined/);
  });

  it("reports limited when the first member frame exceeds the expanded budget", async () => {
    const payload = kayPerFilePayload({
      dialect: "posix",
      members: [{ name: "big.bin", flags: 0, content: Buffer.alloc(4096) }],
    });
    const { bytes } = peRdataCarrier(payload);

    const probe = await classifyBytes(bytes, undefined, 100);

    expect(probe.status).toBe("limited");
    if (probe.status !== "limited") return;
    expect(probe.limit).toBe("artifact_limits.nuitka.expanded_bytes");
    // Working control: the same first frame is admitted with enough budget.
    expect((await classifyBytes(bytes, undefined, 4096)).status).toBe(
      "located",
    );
  });

  it("reports limited when the dialect probes together exceed the expanded budget", async () => {
    // An even-length name with flags 0 reads alike under both dialects, so
    // both head probes inflate the same first frame; the odd-length second
    // member then leaves exactly one dialect.
    const payload = kayPerFilePayload({
      dialect: "posix",
      members: [
        { name: "ab", flags: 0, content: Buffer.alloc(4096) },
        { name: "c", flags: 0, content: Buffer.from("tail") },
      ],
    });
    const { bytes } = peRdataCarrier(payload);

    const probe = await classifyBytes(bytes, undefined, 6000);

    expect(probe.status).toBe("limited");
    if (probe.status !== "limited") return;
    expect(probe.limit).toBe("artifact_limits.nuitka.expanded_bytes");
  });

  it("reports limited when deciding the dialect exceeds the expanded budget", async () => {
    // Both dialects read the first member alike; deciding between them
    // needs the whole stream, whose second member is far too large.
    const payload = kayPerFilePayload({
      dialect: "posix",
      members: [
        { name: "ab", flags: 0, content: Buffer.alloc(1000) },
        { name: "c", flags: 0, content: Buffer.alloc(100_000) },
      ],
    });
    const { bytes } = peRdataCarrier(payload);

    const probe = await classifyBytes(bytes, undefined, 4000);

    expect(probe.status).toBe("limited");
    if (probe.status !== "limited") return;
    expect(probe.limit).toBe("artifact_limits.nuitka.expanded_bytes");
    // Working control: the same stream is decided with enough budget.
    expect((await classifyBytes(bytes, undefined, 300_000)).status).toBe(
      "located",
    );
  });

  it("reports limited with the named limit when the image exceeds the budget", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({ dialect: "posix", members: posixMembers }),
    );

    const probe = await classifyBytes(bytes, 64);

    expect(probe.status).toBe("limited");
    if (probe.status !== "limited") return;
    expect(probe.limit).toBe("artifact_limits.nuitka.metadata_read_bytes");
    expect(probe.claims).toEqual([]);
  });

  it("keeps the confirmed carrier claim when the head cannot decode", async () => {
    const { bytes } = peRdataCarrier(corruptFramePerFilePayload());

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("unsupported");
    if (probe.status !== "unsupported") return;
    expect(probe.claims).toHaveLength(1);
    expect(probe.claims[0]).toMatchObject({
      format: "nuitka",
      layout: "kax-kay-stream",
    });
  });

  it("keeps with-CRC32 fixtures decodable without deciding the layout", async () => {
    const { bytes } = peRdataCarrier(
      kaxPayload({
        dialect: "posix",
        checksums: true,
        members: [
          {
            name: "hello.bin",
            flags: 0,
            content: Buffer.from("bytes", "utf8"),
            crc32: fixtureCrc32(Buffer.from("bytes", "utf8")),
          },
          {
            name: "lib.so",
            flags: 0,
            content: Buffer.from("so", "utf8"),
            crc32: fixtureCrc32(Buffer.from("so", "utf8")),
          },
        ],
      }),
    );

    const { structure } = await streamLocated(bytes);

    expect(["with-crc32", "unknown"]).toContain(structure.checksumLayout);
  });
});

describe("nuitka structure classifier: TOC layout", () => {
  const tocEntries = ((): NuitkaTocFixtureEntry[] => {
    const content = Buffer.from("MACHO", "utf8");
    return [
      { name: "hello.bin", executable: true, content },
      { name: "lib/zlib.so", content: Buffer.from("so-bytes", "utf8") },
    ];
  })();

  it("locates a release TOC payload in the ELF .rodata carrier", async () => {
    const payload = tocPayload({ entries: tocEntries });
    const { bytes, payloadOffset } = elfRoDataCarrier(payload);

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    const structure = probe.structure;
    if (structure.layout !== "toc") return;
    expect(structure.carrier).toBe("elf-section");
    expect(structure.payloadOffset).toBe(payloadOffset);
    // Body accounting fixes the payload end exactly.
    expect(structure.payloadLength).toBe(payload.length);
    expect(structure.tocOffset).toBe(16);
    expect(structure.bodyOffset).toBe(16 + structure.tocSize);
    expect(structure.entryLayout).toBe("toc-without-crc32");
    expect(structure.compression).toBe("none");
    expect(structure.entries.map((entry) => entry.sourceName)).toEqual([
      "hello.bin",
      "lib/zlib.so",
    ]);
    expect(probe.claim).toMatchObject({
      format: "nuitka",
      layout: "toc",
      offset: payloadOffset,
    });
  });

  it("locates a debug-prefixed TOC payload in a PE section via the KAYKAY! marker", async () => {
    const payload = tocPayload({ entries: tocEntries, debugPrefix: true });
    const { bytes, payloadOffset } = peRdataCarrier(payload);

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located" || probe.structure.layout !== "toc") return;
    expect(probe.structure.payloadOffset).toBe(payloadOffset);
  });

  it("finds a valid debug TOC behind an earlier marker copy in ordinary data", async () => {
    // The earlier `KAYKAY!` copy is ordinary section data; only the later
    // copy starts a valid debug TOC. Trying just the first marker position
    // misses the payload, and the bare head at the copy is skipped as a
    // duplicate of the marker behind it, so the executable stays unrecognized.
    const marker = Buffer.from("KAYKAY!\0", "latin1");
    const ordinary = Buffer.concat([marker, Buffer.alloc(24, 0x41)]);
    const payload = tocPayload({ entries: tocEntries, debugPrefix: true });
    const { bytes, payloadOffset } = peRdataCarrier(
      Buffer.concat([ordinary, payload]),
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located" || probe.structure.layout !== "toc") return;
    expect(probe.structure.payloadOffset).toBe(payloadOffset + ordinary.length);
  });

  it("locates a zstd-body TOC and charges recognition decompression", async () => {
    const payload = tocPayload({ entries: tocEntries, compression: "zstd" });
    const { bytes } = elfRoDataCarrier(payload);

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    const structure = probe.structure;
    if (structure.layout !== "toc") return;
    expect(structure.compression).toBe("zstd");
    expect(structure.bodySize).toBeGreaterThan(0);
    expect(structure.expandedBytesUsed).toBeGreaterThan(0);
  });

  it("confines the located TOC claim to the accounted payload, not section slack", async () => {
    const payload = tocPayload({ entries: tocEntries });
    const { bytes, payloadOffset } = peRdataCarrier(payload, {
      after: Buffer.alloc(512, 0x00),
    });

    const probe = await tocLocated(bytes);
    const structure = probe.structure;
    if (structure.layout !== "toc") return;

    // The overlap decision consumes exactly this range; trailing section
    // bytes stay outside the claim so they cannot force a false conflict.
    expect(structure.payloadOffset).toBe(payloadOffset);
    expect(structure.payloadLength).toBe(payload.length);
  });

  it("conflicts when a KAX stream and a TOC payload both parse in one section", async () => {
    const kax = kaxPayload({
      dialect: "posix",
      members: [{ name: "one.bin", flags: 0, content: Buffer.from("x") }],
    });
    const toc = tocPayload({ entries: tocEntries });
    const { bytes } = peRdataCarrier(
      carrierRegionBytes(toc, {
        before: Buffer.concat([kax, Buffer.alloc(8, 0xcd)]),
      }),
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("conflict");
    if (probe.status !== "conflict") return;
    expect(
      probe.candidates.map((candidate) => candidate.layout).sort(),
    ).toEqual(["kax-kay-stream", "toc"]);
  });
});

describe("metadata-only module/accelerated recognition", () => {
  const blobRegion = () =>
    headerlessIncbinRegion([
      { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(1) },
    ]);

  it("reports a shared-library PE (.pyd shape) with a verifiable blob as module", async () => {
    const { bytes } = peRdataCarrier(
      blobRegion(),
      {},
      {
        coffCharacteristics: 0x2000,
      },
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    expect(probe.structure.layout).toBe("metadata-only");
    if (probe.structure.layout !== "metadata-only") return;
    expect(probe.structure.nativeFormat).toBe("pe");
    expect(probe.structure.moduleShape).toBe("shared-library");
    expect(probe.structure.compileMode).toBe("module");
    expect(probe.structure.constantsBlobSource).toBe("headerless-incbin");
    expect(probe.claim.layout).toBe("metadata-only");
  });

  it("reports an ELF executable with module metadata as accelerated", async () => {
    const { bytes } = elfRoDataCarrier(blobRegion());

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (
      probe.status !== "located" ||
      probe.structure.layout !== "metadata-only"
    )
      return;
    expect(probe.structure.nativeFormat).toBe("elf");
    expect(probe.structure.moduleShape).toBe("executable");
    expect(probe.structure.compileMode).toBe("accelerated");
  });

  it("reads an ELF32 PIE with PT_INTERP as an accelerated executable", async () => {
    const pie = elf32RoDataCarrier(emptyBytecodeChunkRegion(), {
      elfType: 3,
      interpreter: true,
    });

    const probe = await classifyBytes(pie.bytes);

    if (
      probe.status !== "located" ||
      probe.structure.layout !== "metadata-only"
    )
      throw new Error(`fixture unexpectedly classified ${probe.status}`);
    expect(probe.structure.moduleShape).toBe("executable");
    expect(probe.structure.compileMode).toBe("accelerated");
    expect(probe.claim.evidence).toContain(
      "ELF e_type is ET_DYN with a PT_INTERP segment",
    );

    // Control: the same ELF32 image without PT_INTERP stays a module.
    const library = await classifyBytes(
      elf32RoDataCarrier(emptyBytecodeChunkRegion(), { elfType: 3 }).bytes,
    );
    if (
      library.status !== "located" ||
      library.structure.layout !== "metadata-only"
    )
      throw new Error(`fixture unexpectedly classified ${library.status}`);
    expect(library.structure.compileMode).toBe("module");
  });

  it("reports an ELF ET_DYN image without PT_INTERP as a module shared library", async () => {
    const { bytes } = elfRoDataCarrier(blobRegion(), "arm64", { elfType: 3 });

    const probe = await classifyBytes(bytes);

    if (
      probe.status !== "located" ||
      probe.structure.layout !== "metadata-only"
    )
      return expect(probe.status).toBe("located");
    expect(probe.structure.moduleShape).toBe("shared-library");
    expect(probe.structure.compileMode).toBe("module");
  });

  it("reports a Mach-O dylib with module metadata as module", async () => {
    const { bytes } = machoConstCarrier(blobRegion(), 0x100000c, {
      filetype: 6,
    });

    const probe = await classifyBytes(bytes);

    if (
      probe.status !== "located" ||
      probe.structure.layout !== "metadata-only"
    )
      return expect(probe.status).toBe("located");
    expect(probe.structure.nativeFormat).toBe("mach-o");
    expect(probe.structure.moduleShape).toBe("shared-library");
    expect(probe.structure.compileMode).toBe("module");
  });

  it("recognizes the module-mode empty .bytecode chunk as a module blob", async () => {
    const { bytes } = elfRoDataCarrier(emptyBytecodeChunkRegion());

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("located");
    if (
      probe.status !== "located" ||
      probe.structure.layout !== "metadata-only"
    )
      return;
    expect(probe.structure.compileMode).toBe("accelerated");
    // The carrier byte after the record is reported, not absorbed.
    expect(probe.structure.limitations).toHaveLength(1);
  });

  it("stays absent when the anchor does not start a chunk record", async () => {
    const { bytes } = elfRoDataCarrier(
      Buffer.concat([
        NUITKA_CONSTANTS_ANCHOR,
        Buffer.from([0x01, 0x00, 0x00, 0x00, 0xaa, 0x00]),
      ]),
    );

    const probe = await classifyBytes(bytes);

    expect(probe.status).toBe("absent");
  });
});

describe("fat Mach-O slice admission", () => {
  it("admits every fat slice independently and names the slices", async () => {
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

    const probe = await classifyBytes(fat.bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    expect(
      probe.structure.layout === "kax-kay-stream"
        ? probe.structure.sliceName
        : null,
    ).toBe("x86_64");
    expect(
      (probe.slices ?? []).map((slice) =>
        slice.layout === "kax-kay-stream" ? slice.sliceName : null,
      ),
    ).toEqual(["x86_64", "arm64"]);
    expect(
      (probe.slices ?? []).filter((slice) => slice.layout === "kax-kay-stream"),
    ).toHaveLength(2);
  });

  it("carries a later slice's limitation on the structure callers read", async () => {
    // The first slice decides its dialect; every name of the second slice
    // has an even byte length and flags 0, so both dialects read it whole
    // and it has no unique interpretation. The uninspected slice is part of
    // the container's coverage, so its note must reach the returned
    // structure even though that structure was built before the note existed.
    const x64 = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "x64.txt", content: Buffer.from("x64", "utf8") }],
      }),
      MACHO_CPUTYPE_X64,
    );
    const ambiguous = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [
          { name: "m0.bin", content: Buffer.from("a", "utf8") },
          { name: "ab", content: Buffer.from("b", "utf8") },
        ],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: x64.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: ambiguous.bytes },
    ]);

    const probe = await classifyBytes(fat.bytes);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    // Only one slice was admitted, so the verdict carries that structure
    // alone; the uninspected slice survives as a note on it.
    expect(probe.slices).toBeUndefined();
    expect(probe.structure.layout).toBe("kax-kay-stream");
    if (probe.structure.layout !== "kax-kay-stream") return;
    expect(probe.structure.carrierLimitations.join(" ")).toMatch(
      /fat slice arm64 has no unique self-consistent bounded head interpretation/,
    );
  });

  it("admits every TOC slice of a fat Mach-O container", async () => {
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

    const probe = await classifyBytes(fat.bytes);

    if (probe.status !== "located" || probe.structure.layout !== "toc")
      throw new Error(`fixture unexpectedly classified ${probe.status}`);
    const tocs = (probe.slices ?? []).filter(
      (slice): slice is Extract<typeof slice, { layout: "toc" }> =>
        slice.layout === "toc",
    );
    expect(tocs).toHaveLength(2);
    expect(new Set(tocs.map((toc) => toc.sliceName)).size).toBe(2);
  });

  it("refuses a fat container that mixes TOC and KAX/KAY slices", async () => {
    const toc = machoConstCarrier(
      tocPayload({ entries: [{ name: "a.txt", content: Buffer.from("a") }] }),
      MACHO_CPUTYPE_X64,
    );
    const stream = machoConstCarrier(
      kayPerFilePayload({
        dialect: "posix",
        members: [{ name: "b.txt", flags: 0, content: Buffer.from("b") }],
      }),
      MACHO_CPUTYPE_ARM64,
    );
    const fat = fatMachoCarrier([
      { cpuType: MACHO_CPUTYPE_X64, image: toc.bytes },
      { cpuType: MACHO_CPUTYPE_ARM64, image: stream.bytes },
    ]);

    const probe = await classifyBytes(fat.bytes);

    expect(probe.status).toBe("unsupported");
    if (probe.status !== "unsupported") return;
    expect(probe.claims).toHaveLength(2);
  });
});

describe("metadata-only container formats", () => {
  it("recognizes a metadata-only module in a FAT64 universal binary", async () => {
    const thin = machoConstCarrier(
      headerlessIncbinRegion([
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(0) },
      ]),
      MACHO_CPUTYPE_ARM64,
    );
    const fat = fatMachoCarrier(
      [{ cpuType: MACHO_CPUTYPE_ARM64, image: thin.bytes }],
      { fat64: true },
    );

    const probe = await classifyNuitkaMetadataOnly(fat.bytes, 1024 * 1024);

    // The shared container owner accepts FAT64 and the swapped fat headers;
    // a second magic table here refused the image before the constants blob
    // was ever examined, so no module fact was published.
    expect(probe.status).toBe("located");
  });
  it("reads the module shape from the slice that owns the blob", async () => {
    // Byte 12 of a fat file is the first arch record's cpuSubtype, 2 here,
    // which is also MH_EXECUTE. Reading the whole file labels this dylib
    // slice as an accelerated executable.
    const thin = machoConstCarrier(
      headerlessIncbinRegion([
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(0) },
      ]),
      MACHO_CPUTYPE_ARM64,
      { filetype: 6 }, // MH_DYLIB
    );
    const fat = fatMachoCarrier(
      [{ cpuType: MACHO_CPUTYPE_ARM64, cpuSubtype: 2, image: thin.bytes }],
      { fat64: true },
    );

    const probe = await classifyNuitkaMetadataOnly(fat.bytes, 1024 * 1024);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    if (probe.structure.layout !== "metadata-only")
      throw new Error("expected a metadata-only structure");
    expect(probe.structure.moduleShape).toBe("shared-library");
    expect(probe.structure.compileMode).toBe("module");
  });

  it("does not mistake a swapped fat table's CPU subtype for the filetype", async () => {
    // A swapped fat table stores its subtype little-endian, so a whole-file
    // u32 read at byte 12 sees 2, exactly MH_EXECUTE, for this dylib slice.
    const thin = machoConstCarrier(
      headerlessIncbinRegion([
        { name: NUITKA_BYTECODE_CHUNK_NAME, part: bytecodeChunkPart(0) },
      ]),
      MACHO_CPUTYPE_ARM64,
      { filetype: 6 }, // MH_DYLIB
    );
    const fat = fatMachoCarrier(
      [{ cpuType: MACHO_CPUTYPE_ARM64, cpuSubtype: 2, image: thin.bytes }],
      { fat64: true, swapped: true },
    );

    const probe = await classifyNuitkaMetadataOnly(fat.bytes, 1024 * 1024);

    expect(probe.status).toBe("located");
    if (probe.status !== "located") return;
    if (probe.structure.layout !== "metadata-only")
      throw new Error("expected a metadata-only structure");
    expect(probe.structure.moduleShape).toBe("shared-library");
    expect(probe.structure.compileMode).toBe("module");
  });
});
