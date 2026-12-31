import { expect, it } from "vitest";
import { javaClassFile } from "../../fixtures/javaClassFile.js";
import {
  CPU,
  fatImage,
  machoImage,
} from "../../../src/artifacts/apple/MachoImage.fixture.js";
import { readGoBinaryImageFromHandle } from "../../../src/go/GoBinaryImage.js";
import { BinaryResourceFailure } from "../../../src/domain/binaryContainer.js";
import { readMachoImage } from "../../../src/domain/apple/machoImage.js";
import { readGoFixture } from "../../fixtures/go/readImage.js";
import {
  createGoBinaryFixture,
  createGoCrossLoadPointerFixture,
  createGoPeHeaderPointerFixture,
  createGoSplitElfFixture,
  createGoOverlappingElfFixture,
  GO_MODULE_TEXT,
  setGoElfLoadFileSize,
  setGoMachOSectionSize,
  setGoMachOSegmentFileSize,
  setGoPeVirtualSize,
} from "../../fixtures/go/image.js";

const readBuildInfo = async (bytes: Buffer) =>
  (await readGoFixture(bytes)).build_info;

const expectedBuildStringLocations = (
  fixture: ReturnType<typeof createGoBinaryFixture>,
) => ({
  version_location: { offset: fixture.versionOffset, bytes: 8 },
  module_location: {
    offset: fixture.moduleOffset,
    bytes: fixture.moduleBytes.length,
  },
});

it("skips a readable, writable Mach-O decoy with extra protection bits", async () => {
  const { bytes, headerOffset, versionOffset, moduleOffset, moduleBytes } =
    createGoBinaryFixture({ format: "macho", sectionless: true });
  const firstSegment = 32;
  const secondSegment = 104;
  const decoyOffset = 512;
  const secondBytes = BigInt(bytes.length - headerOffset);
  bytes.copy(
    bytes,
    decoyOffset,
    headerOffset,
    moduleOffset + moduleBytes.length,
  );
  bytes.write("go-decoy", decoyOffset + versionOffset - headerOffset);
  bytes.writeUInt32LE(2, 16);
  bytes.writeUInt32LE(144, 20);
  bytes.writeBigUInt64LE(BigInt(headerOffset), firstSegment + 32);
  bytes.writeBigUInt64LE(BigInt(headerOffset), firstSegment + 48);
  bytes.writeUInt32LE(3, firstSegment + 56);
  bytes.writeUInt32LE(3, firstSegment + 60);
  bytes.writeUInt32LE(0x19, secondSegment);
  bytes.writeUInt32LE(72, secondSegment + 4);
  bytes.write("__DATA2", secondSegment + 8, "ascii");
  bytes.writeBigUInt64LE(0x20000n, secondSegment + 24);
  bytes.writeBigUInt64LE(secondBytes, secondSegment + 32);
  bytes.writeBigUInt64LE(BigInt(headerOffset), secondSegment + 40);
  bytes.writeBigUInt64LE(secondBytes, secondSegment + 48);
  bytes.writeUInt32LE(3, secondSegment + 56);
  bytes.writeUInt32LE(3, secondSegment + 60);

  for (const protection of [firstSegment + 56, firstSegment + 60]) {
    bytes.writeUInt32LE(11, protection);
    expect(await readBuildInfo(bytes)).toMatchObject({
      header_offset: headerOffset,
      go_version: "go1.26.0",
    });
    bytes.writeUInt32LE(3, protection);
  }
  expect(await readBuildInfo(bytes)).toMatchObject({
    header_offset: decoyOffset,
    go_version: "go-decoy",
  });
});

it("counts overlapping ELF spans once per distinct search", async () => {
  const inspect = (max_header_search_bytes: number, duplicate = false) =>
    readGoFixture(
      createGoOverlappingElfFixture({ duplicate, count: 3, size: 64 }),
      {
        budgets: { max_header_search_bytes },
      },
    );
  expect((await inspect(192)).build_info).toBeNull();
  await expect(inspect(191)).rejects.toThrow(
    expect.objectContaining({ boundary: "search", maximum_bytes: 191 }),
  );
  expect((await inspect(64, true)).build_info).toBeNull();
});

it("keeps different virtual alignments distinct when file spans match", async () => {
  const fixture = createGoBinaryFixture({ sectionless: true });
  fixture.bytes.copy(fixture.bytes, 184, 128, 184);
  fixture.bytes.writeUInt16LE(2, 56);
  fixture.bytes.writeBigUInt64LE(0x200001n, 128 + 16);
  expect((await readBuildInfo(fixture.bytes))?.header_offset).toBe(
    fixture.headerOffset,
  );
});

it.each([
  [32, "little", "inline"],
  [32, "little", "pointer"],
  [32, "big", "inline"],
  [32, "big", "pointer"],
  [64, "little", "inline"],
  [64, "little", "pointer"],
  [64, "big", "inline"],
  [64, "big", "pointer"],
] as const)(
  "retains later-load ELF metadata without sections (%d %s %s)",
  async (bits, byteOrder, encoding) => {
    const fixture = createGoSplitElfFixture({
      bits,
      byteOrder,
      encoding,
      sectionless: true,
    });
    const { bytes } = fixture;
    const positional = await readGoBinaryImageFromHandle(
      {
        size: bytes.length,
        prefix: bytes.subarray(0, 512),
        readRange: async (offset, length) =>
          bytes.subarray(offset, offset + length),
      },
      undefined,
      async () => {},
    );
    expect(positional).toMatchObject({
      format: "elf",
      bits,
      byte_order: byteOrder,
      build_info: {
        encoding,
        header_offset: fixture.headerOffset,
        go_version: "go1.26.0",
        go_version_bytes_base64: Buffer.from("go1.26.0").toString("base64"),
        module_text: GO_MODULE_TEXT,
        module_bytes_base64: fixture.moduleBytes.toString("base64"),
        ...expectedBuildStringLocations(fixture),
      },
    });
  },
);

it("continues past an empty file-backed ELF data load", async () => {
  const fixture = createGoSplitElfFixture({ sectionless: true });
  fixture.bytes.writeBigUInt64LE(0n, 128 + 32);
  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    go_version: "go1.26.0",
    module_text: GO_MODULE_TEXT,
  });
});

it.each([4, 5, 7])(
  "does not search a later non-data ELF load with flags %d",
  async (flags) => {
    const fixture = createGoSplitElfFixture({ sectionless: true });
    fixture.bytes.writeUInt32LE(flags, 184 + 4);
    expect(await readBuildInfo(fixture.bytes)).toBeNull();
  },
);

it("prefers the named ELF section to an earlier writable-load marker", async () => {
  const fixture = createGoSplitElfFixture();
  fixture.bytes.copy(
    fixture.bytes,
    512,
    fixture.headerOffset,
    fixture.headerOffset + 32,
  );
  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    go_version: "go1.26.0",
    module_text: GO_MODULE_TEXT,
  });
});

it("does not skip malformed earlier metadata to report a later valid record", async () => {
  const fixture = createGoSplitElfFixture({ sectionless: true });
  fixture.bytes.copy(
    fixture.bytes,
    512,
    fixture.headerOffset,
    fixture.headerOffset + 32,
  );
  fixture.bytes[512 + 15] = 0xff;
  await expect(readGoFixture(fixture.bytes)).rejects.toThrow(
    expect.objectContaining({
      message: expect.stringMatching(/unsupported format bit/u),
      undecodedContent: true,
    }),
  );
});

const nativeImageLayouts = [
  ["elf", 32, "little"],
  ["elf", 32, "big"],
  ["elf", 64, "little"],
  ["elf", 64, "big"],
  ["pe", 32, "little"],
  ["pe", 64, "little"],
  ["macho", 32, "little"],
  ["macho", 32, "big"],
  ["macho", 64, "little"],
  ["macho", 64, "big"],
] as const;

it.each(nativeImageLayouts)(
  "reads %s %d-bit %s inline build metadata",
  async (format, bits, byteOrder) => {
    const fixture = createGoBinaryFixture({ format, bits, byteOrder });
    expect(await readGoFixture(fixture.bytes)).toMatchObject({
      format,
      bits,
      byte_order: byteOrder,
      build_info: {
        header_offset: fixture.headerOffset,
        encoding: "inline",
        go_version: "go1.26.0",
        module_text: GO_MODULE_TEXT,
        module_bytes_base64: fixture.moduleBytes.toString("base64"),
        ...expectedBuildStringLocations(fixture),
        module: {
          path: "example.com/tool/cmd/tool",
          main: { path: "example.com/tool", version: "(devel)", sum: "" },
          dependencies: [
            {
              path: "example.com/dependency",
              version: "v1.2.3",
              replacement: { path: "../dependency", version: "", sum: "" },
            },
          ],
          complete: true,
        },
      },
    });
  },
);

it("reads inline build strings past the ELF build-info discovery section", async () => {
  const fixture = createGoBinaryFixture();
  const buildInfoSection = 256 + 64 * 2;
  fixture.bytes.writeBigUInt64LE(32n, buildInfoSection + 32);

  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    encoding: "inline",
    go_version: "go1.26.0",
    module_text: GO_MODULE_TEXT,
    ...expectedBuildStringLocations(fixture),
  });
});

it("reads inline build strings past the Mach-O build-info section but not past its segment", async () => {
  const fixture = createGoBinaryFixture({ format: "macho" });
  setGoMachOSectionSize(fixture.bytes, 32);
  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    module_text: GO_MODULE_TEXT,
    ...expectedBuildStringLocations(fixture),
  });
  setGoMachOSegmentFileSize(
    fixture.bytes,
    fixture.moduleOffset + fixture.moduleBytes.length - 1,
  );
  await expect(readBuildInfo(fixture.bytes)).rejects.toThrow(
    /range is truncated/u,
  );
});

it("does not read an inline build string past its ELF load", async () => {
  const fixture = createGoBinaryFixture();
  setGoElfLoadFileSize(
    fixture.bytes,
    fixture.moduleOffset + fixture.moduleBytes.length - 1,
  );
  await expect(readBuildInfo(fixture.bytes)).rejects.toThrow(
    /string range is not file mapped/u,
  );
});

it("reads PE32 pointer metadata from a section with zero VirtualSize", async () => {
  const fixture = createGoBinaryFixture({
    format: "pe",
    bits: 32,
    encoding: "pointer",
  });
  setGoPeVirtualSize(fixture.bytes, 0);
  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    encoding: "pointer",
    module_text: GO_MODULE_TEXT,
    ...expectedBuildStringLocations(fixture),
  });
});

it.each(["elf", "pe", "macho"] as const)(
  "follows mapped pointers in legacy %s metadata",
  async (format) => {
    const fixture = createGoBinaryFixture({
      format,
      encoding: "pointer",
      goVersion: "go1.17",
    });
    expect(await readBuildInfo(fixture.bytes)).toMatchObject({
      encoding: "pointer",
      go_version: "go1.17",
      module_text: GO_MODULE_TEXT,
      version_location: { offset: fixture.versionOffset, bytes: 6 },
    });
  },
);

it("finds sectionless Mach-O metadata in the writable data mapping", async () => {
  const fixture = createGoBinaryFixture({ format: "macho", sectionless: true });
  expect(await readBuildInfo(fixture.bytes)).toMatchObject({
    header_offset: fixture.headerOffset,
    go_version: "go1.26.0",
  });
});

it("does not treat a code/overlay decoy or unaligned marker as Go metadata", async () => {
  const absent = createGoBinaryFixture({ omitBuildInfo: true });
  const decoy = createGoBinaryFixture();
  decoy.bytes
    .subarray(decoy.headerOffset, decoy.headerOffset + 512)
    .copy(absent.bytes, 3072);
  expect(await readBuildInfo(absent.bytes)).toBeNull();
  const unaligned = createGoBinaryFixture({
    sectionless: true,
    omitBuildInfo: true,
  });
  decoy.bytes
    .subarray(decoy.headerOffset, decoy.headerOffset + 512)
    .copy(unaligned.bytes, 1025);
  expect(await readBuildInfo(unaligned.bytes)).toBeNull();
});

it("refuses an unmapped 64-bit pointer string address", async () => {
  const fixture = createGoBinaryFixture({ encoding: "pointer" });
  fixture.bytes.writeBigUInt64LE(0x20000000000001n, 1536);
  await expect(readGoFixture(fixture.bytes)).rejects.toThrow(
    expect.objectContaining({
      kind: "malformed",
      reason: "unmapped",
    }),
  );
});

it.each(["inline", "pointer"] as const)(
  "classifies impossible %s string extents before the decoding allowance",
  async (encoding) => {
    const fixture = createGoBinaryFixture({ encoding });
    if (encoding === "pointer") {
      fixture.bytes.writeBigUInt64LE(0xffffffffffffffffn, 1544);
    } else {
      const at = fixture.headerOffset + 32;
      fixture.bytes.fill(0xff, at, at + 9);
      fixture.bytes[at + 9] = 1;
    }
    await expect(
      readGoFixture(fixture.bytes, {
        budgets: { max_build_info_bytes: 1 },
      }),
    ).rejects.toThrow(expect.objectContaining({ kind: "malformed" }));
  },
);

it("validates pointer mapping before a smaller caller allowance", async () => {
  const fixture = createGoBinaryFixture({ encoding: "pointer" });
  fixture.bytes.writeBigUInt64LE(0x10fffn, 1536);
  await expect(
    readGoFixture(fixture.bytes, { budgets: { max_build_info_bytes: 1 } }),
  ).rejects.toThrowError(expect.objectContaining({ kind: "malformed" }));
});

it.each(["inline", "pointer"] as const)(
  "preserves resource refusal for physically valid %s strings",
  async (encoding) => {
    const fixture = createGoBinaryFixture({ encoding });
    await expect(
      readGoFixture(fixture.bytes, {
        budgets: { max_build_info_bytes: 1 },
      }),
    ).rejects.toThrowError(BinaryResourceFailure);
  },
);

it.each(["file bytes", "zero-fill"])(
  "refuses a header-backed PE module descriptor contradicted by %s",
  async (alias) => {
    const { bytes } = createGoPeHeaderPointerFixture(64, "descriptors");
    const section = 152 + bytes.readUInt16LE(148) + 40;
    bytes.writeUInt16LE(2, 134);
    bytes.write(".alias", section, "ascii");
    bytes.writeUInt32LE(16, section + 8);
    bytes.writeUInt32LE(528, section + 12);
    if (alias === "file bytes") {
      bytes.writeUInt32LE(16, section + 16);
      bytes.writeUInt32LE(1536, section + 20);
    }
    await expect(readGoFixture(bytes)).rejects.toThrowError(/ambiguous/i);
  },
);

it("refuses overlong or truncated varints before decoding or allocating strings", async () => {
  const fixture = createGoBinaryFixture();
  fixture.bytes.fill(
    0xff,
    fixture.headerOffset + 32,
    fixture.headerOffset + 42,
  );
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
    "Go build-info varint overflows 64 bits",
  );

  const { bytes, headerOffset } = createGoBinaryFixture();
  bytes.writeBigUInt64LE(33n, 256 + 64 * 2 + 32);
  bytes[headerOffset + 32] = 0x80;
  await expect(readGoFixture(bytes)).rejects.toThrowError(
    "Go build-info string range is truncated",
  );

  const load = Number(bytes.readBigUInt64LE(32));
  const loadOffset = bytes.readBigUInt64LE(load + 8);
  bytes.writeBigUInt64LE(BigInt(headerOffset + 33) - loadOffset, load + 32);
  await expect(readGoFixture(bytes)).rejects.toThrowError(
    "Go build-info varint is truncated",
  );
});

it("reports a build-info section cut before its 32-byte header as truncated", async () => {
  const fixture = createGoBinaryFixture();
  fixture.bytes.writeBigUInt64LE(20n, 256 + 64 * 2 + 32);
  await expect(readGoFixture(fixture.bytes)).rejects.toMatchObject({
    kind: "truncated",
    failure: {
      kind: "truncated",
      format: "native-binary",
      detail: "Go build-info header is truncated",
      offset: fixture.headerOffset,
      field: "header",
      extent: { availableBytes: 20, requiredBytes: 32 },
    },
  });
});

it("refuses invalid module framing and preserves BOMs without replacement decoding", async () => {
  const fixture = createGoBinaryFixture();
  fixture.bytes[fixture.moduleOffset] = 0;
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(/framing/i);
  const bom = createGoBinaryFixture({
    goVersion: "\ufeffgo1.26.0",
    moduleText: "\ufeffpath\tx\n",
  });
  expect(await readBuildInfo(bom.bytes)).toMatchObject({
    go_version: "\ufeffgo1.26.0",
    module_text: "\ufeffpath\tx\n",
    module: {
      path: null,
      unparsed_lines: ["\ufeffpath\tx"],
      unparsed_line_bytes_base64: [],
      complete: false,
    },
  });
});

it("rejects future encodings and invalid pointer widths explicitly", async () => {
  const flags = createGoBinaryFixture();
  flags.bytes[flags.headerOffset + 15] = 0x82;
  await expect(readGoFixture(flags.bytes)).rejects.toThrowError(/flags/i);
  const width = createGoBinaryFixture({ encoding: "pointer" });
  width.bytes[width.headerOffset + 14] = 16;
  await expect(readGoFixture(width.bytes)).rejects.toThrowError(/pointer/i);
});

it("preserves non-UTF8 compiler and module bytes without rejecting other observed metadata", async () => {
  const version = createGoBinaryFixture();
  version.bytes[version.versionOffset] = 0xff;
  expect(await readBuildInfo(version.bytes)).toMatchObject({
    go_version: null,
    go_version_bytes_base64: version.bytes
      .subarray(version.versionOffset, version.versionOffset + 8)
      .toString("base64"),
    module_text: GO_MODULE_TEXT,
  });
  const module = createGoBinaryFixture({ moduleText: "build\t-tags=x\n" });
  module.bytes[module.moduleOffset + 16 + Buffer.byteLength("build\t-tags=")] =
    0xff;
  expect(await readBuildInfo(module.bytes)).toMatchObject({
    go_version: "go1.26.0",
    module_text: null,
    module_bytes_base64: module.bytes
      .subarray(
        module.moduleOffset,
        module.moduleOffset + module.moduleBytes.length,
      )
      .toString("base64"),
  });
});

it.each([0, 4, 16])("ignores unused inline pointer width %s", async (width) => {
  const fixture = createGoBinaryFixture();
  fixture.bytes[fixture.headerOffset + 14] = width;
  expect((await readBuildInfo(fixture.bytes))?.go_version).toBe("go1.26.0");
});

it.each(["pe", "macho"] as const)(
  "refuses ambiguous inline %s header mappings",
  async (format) => {
    const fixture = createGoBinaryFixture({ format });
    if (format === "pe") {
      fixture.bytes.writeUInt16LE(2, 134);
      fixture.bytes.copy(fixture.bytes, 304, 264, 304);
      fixture.bytes.writeUInt32LE(512, 324);
    } else {
      fixture.bytes.writeUInt32LE(2, 16);
      fixture.bytes.writeUInt32LE(224, 20);
      fixture.bytes.writeUInt32LE(0x19, 184);
      fixture.bytes.writeUInt32LE(72, 188);
      fixture.bytes.write("__ALIAS", 192);
      fixture.bytes.writeBigUInt64LE(0x10000n, 208);
      fixture.bytes.writeBigUInt64LE(4096n, 216);
      fixture.bytes.writeBigUInt64LE(16n, 224);
      fixture.bytes.writeBigUInt64LE(4080n, 232);
    }
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /ambiguous/i,
    );
  },
);

it("refuses a contradictory mapping that overlaps only inline string bytes", async () => {
  const fixture = createGoBinaryFixture({ format: "pe" });
  fixture.bytes.writeUInt16LE(2, 134);
  fixture.bytes.copy(fixture.bytes, 304, 264, 304);
  fixture.bytes.writeUInt32LE(16, 312);
  fixture.bytes.writeUInt32LE(fixture.moduleOffset + 32, 316);
  fixture.bytes.writeUInt32LE(16, 320);
  fixture.bytes.writeUInt32LE(512, 324);
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(/ambiguous/i);
});

it("ignores the endian flag for pointer-free strings in a big-endian image", async () => {
  const fixture = createGoBinaryFixture({ byteOrder: "big" });
  fixture.bytes[fixture.headerOffset + 15] = 2;
  expect((await readBuildInfo(fixture.bytes))?.go_version).toBe("go1.26.0");
});

it("distinguishes unsupported containers from malformed recognized images", async () => {
  await expect(
    readGoFixture(Buffer.from([0xca, 0xfe, 0xba, 0xbe])),
  ).rejects.toThrowError(/universal|fat/i);
  await expect(readGoFixture(Buffer.from("\x7fELF"))).rejects.toThrowError(
    /truncated/i,
  );
  const pe = createGoBinaryFixture({ format: "pe" });
  await expect(readGoFixture(pe.bytes.subarray(0, 144))).rejects.toThrowError(
    /range|truncated/i,
  );
  pe.bytes.writeUInt32LE(0xfffffff0, 60);
  await expect(readGoFixture(pe.bytes)).rejects.toThrowError(
    /MZ Windows new-header candidate is unresolved/i,
  );
});

it("reports JVM class files as unsupported images instead of fat Mach-O containers", async () => {
  await expect(readGoFixture(javaClassFile())).rejects.toThrowError(
    /Only ELF, PE, and thin Mach-O native images are supported/,
  );
  await expect(readGoFixture(javaClassFile(4000))).rejects.toThrowError(
    /Only ELF, PE, and thin Mach-O native images are supported/,
  );
  await expect(readGoFixture(javaClassFile(4000, true))).rejects.toThrowError(
    /Only ELF, PE, and thin Mach-O native images are supported/,
  );
});

it("keeps the thin-slice failure for confirmed universal Mach-O containers", async () => {
  const slices = [
    { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
    { cpu: CPU.arm64, bytes: machoImage({ cpu: CPU.arm64 }) },
  ];
  for (const universal of [
    fatImage(slices),
    fatImage(slices, true),
    fatImage(slices, false, true),
    fatImage(slices, true, true),
  ]) {
    await expect(readGoFixture(Buffer.from(universal))).rejects.toThrowError(
      /fat Mach-O containers require selecting a thin slice/,
    );
  }
});

it("rejects ELF header tables overlapping the native header", async () => {
  const fixture = createGoBinaryFixture({ sectionless: true });
  fixture.bytes.writeBigUInt64LE(0n, 32);
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
    /header|overlap/i,
  );
});

it("rejects contradictory aliases when a metadata address maps to different file bytes", async () => {
  const fixture = createGoBinaryFixture();
  fixture.bytes.writeUInt16LE(2, 56);
  fixture.bytes.writeUInt32LE(1, 184);
  fixture.bytes.writeUInt32LE(6, 188);
  fixture.bytes.writeBigUInt64LE(16n, 192);
  fixture.bytes.writeBigUInt64LE(0x10000n, 200);
  fixture.bytes.writeBigUInt64LE(4080n, 216);
  fixture.bytes.writeBigUInt64LE(4080n, 224);
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(/ambiguous/i);
});

it.each(["pe", "elf"] as const)(
  "ignores a marker extending past the selected %s data boundary",
  async (format) => {
    const fixture = createGoBinaryFixture({ format, omitBuildInfo: true });
    if (format === "pe") fixture.bytes.writeUInt32LE(2040, 264 + 8);
    else fixture.bytes.writeBigUInt64LE(2040n, 256 + 64 * 2 + 32);
    Buffer.from("ff20476f206275696c64696e663a", "hex").copy(
      fixture.bytes,
      3056,
    );
    expect(await readBuildInfo(fixture.bytes)).toBeNull();
  },
);

it("rejects invalid extended ELF numbering carriers", async () => {
  const sectionZero = 256;
  for (const count of [0n, 3n]) {
    const { bytes } = createGoBinaryFixture();
    bytes.writeUInt16LE(0, 60);
    bytes.writeBigUInt64LE(count, sectionZero + 32);
    await expect(readGoFixture(bytes)).rejects.toThrow(
      "invalid ELF extended section count",
    );
  }
  for (const { header, carrier, message } of [
    {
      header: 62,
      carrier: 40,
      message: "invalid ELF extended section-name index",
    },
    { header: 56, carrier: 44, message: "invalid ELF extended program count" },
  ]) {
    const { bytes } = createGoBinaryFixture();
    bytes.writeUInt16LE(0xffff, header);
    bytes.writeUInt32LE(1, sectionZero + carrier);
    await expect(readGoFixture(bytes)).rejects.toThrow(message);
  }
  const { bytes } = createGoBinaryFixture();
  bytes.writeUInt16LE(0, 60);
  bytes.writeUInt32LE(1, sectionZero + 4);
  bytes.writeBigUInt64LE(0xff00n, sectionZero + 32);
  await expect(readGoFixture(bytes)).rejects.toThrow(
    "ELF extended numbering requires an inactive SHT_NULL section zero",
  );
});

it("reads a valid 65,536-entry ELF section table with an extended name-table index", async () => {
  const bytes = extendedElfFixture();
  expect(await readBuildInfo(bytes)).toMatchObject({
    go_version: "go1.26.0",
    module_text: GO_MODULE_TEXT,
  });
});

const extendedElfFixture = (): Buffer => {
  const fixture = createGoBinaryFixture();
  const tableOffset = 4096;
  const count = 65536;
  const bytes = Buffer.alloc(tableOffset + count * 64);
  fixture.bytes.copy(bytes);
  bytes.writeBigUInt64LE(BigInt(tableOffset), 40);
  bytes.writeUInt16LE(0, 60);
  bytes.writeUInt16LE(0xffff, 62);
  bytes.writeBigUInt64LE(BigInt(count), tableOffset + 32);
  bytes.writeUInt32LE(count - 1, tableOffset + 40);
  fixture.bytes.subarray(384, 448).copy(bytes, tableOffset + 64);
  fixture.bytes.subarray(320, 384).copy(bytes, tableOffset + (count - 1) * 64);
  return bytes;
};

it.each(nativeImageLayouts)(
  "reads moduleless legacy %s %d-bit %s metadata with a zero-filled module header",
  async (format, bits, byteOrder) => {
    const fixture = zeroFilledModuleFixture(format, bits, byteOrder);
    expect(await readBuildInfo(fixture.bytes)).toMatchObject({
      encoding: "pointer",
      go_version: "go1.17",
      module_text: "",
      module_bytes_base64: "",
      module_location: { offset: fixture.moduleField, bytes: 0 },
      module: {
        path: null,
        main: null,
        dependencies: [],
        settings: [],
        unparsed_lines: [],
        unparsed_line_bytes_base64: [],
        complete: true,
      },
    });
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "recognizes a module header in a %s segment containing only zero-filled memory",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little", true);
    expect(await readBuildInfo(fixture.bytes)).toMatchObject({
      go_version: "go1.17",
      module_text: "",
      module_location: { offset: fixture.moduleField, bytes: 0 },
    });
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "keeps unmapped and partial zero-filled %s module headers invalid",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little");
    fixture.bytes.writeBigUInt64LE(
      fixture.moduleAddress + 8n,
      fixture.moduleField,
    );
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /mapped|range/i,
    );
    fixture.bytes.writeBigUInt64LE(0x30000n, fixture.moduleField);
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /mapped|range/i,
    );
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "keeps compiler headers in zero-filled %s memory invalid",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little");
    fixture.bytes.writeBigUInt64LE(
      fixture.moduleAddress,
      fixture.headerOffset + 16,
    );
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /mapped|range/i,
    );
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "keeps nonempty string contents in zero-filled %s memory invalid",
  async (format) => {
    const version = zeroFilledModuleFixture(format, 64, "little");
    version.bytes.writeBigUInt64LE(version.moduleAddress, 1536);
    await expect(readGoFixture(version.bytes)).rejects.toThrowError(
      /mapped|range/i,
    );
    const module = zeroFilledModuleFixture(format, 64, "little");
    module.bytes.writeBigUInt64LE(0x10000n + 1552n, module.moduleField);
    module.bytes.writeBigUInt64LE(module.moduleAddress, 1552);
    await expect(readGoFixture(module.bytes)).rejects.toThrowError(
      /mapped|range/i,
    );
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "rejects zero-filled %s extents overflowing the image address width",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little", true);
    if (format === "elf")
      fixture.bytes.writeBigUInt64LE(0xfffffffffffffff8n, 184 + 16);
    else if (format === "pe")
      fixture.bytes.writeBigUInt64LE(0xfffffffffffeffffn, 152 + 24);
    else fixture.bytes.writeBigUInt64LE(0xfffffffffffffff8n, 184 + 24);
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /overflow|addresses/i,
    );
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "ignores unused file offsets for %s memory with no file bytes",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little", true);
    if (format === "elf")
      fixture.bytes.writeBigUInt64LE(0xffffffffffffffffn, 184 + 8);
    else if (format === "pe") fixture.bytes.writeUInt32LE(0xffffffff, 304 + 20);
    else fixture.bytes.writeBigUInt64LE(0xffffffffffffffffn, 184 + 40);
    expect((await readBuildInfo(fixture.bytes))?.go_version).toBe("go1.17");
  },
);

it("does not treat Mach-O __PAGEZERO as a module string header", async () => {
  const fixture = zeroFilledModuleFixture("macho", 64, "little", true);
  fixture.bytes.fill(0, 184 + 8, 184 + 24);
  fixture.bytes.write("__PAGEZERO", 184 + 8);
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
    /mapped|range/i,
  );
});

it("rejects out-of-file bytes in an unmapped Mach-O segment", async () => {
  const fixture = createGoBinaryFixture({ format: "macho" });
  addLegacyMapping(fixture.bytes, "macho", {
    address: 0x20000n,
    fileOffset: 3072,
    fileSize: 1025,
    memorySize: 0,
    protection: 0,
  });
  await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
    /outside the file/i,
  );
});

it("reads Go metadata beside a zero-size Mach-O segment whose initial protection is set", async () => {
  const fixture = createGoBinaryFixture({ format: "macho" });
  const expected = await readBuildInfo(fixture.bytes);
  addLegacyMapping(fixture.bytes, "macho", {
    address: 0x20000n,
    fileOffset: 3072,
    fileSize: 512,
    memorySize: 0,
    protection: 3,
  });
  expect(await readBuildInfo(fixture.bytes)).toEqual(expected);
});

const unmappedBuildInfoFixture = (keepMapped: boolean) => {
  const fixture = createGoBinaryFixture({ format: "macho" });
  const command = 32 + 72 + 80;
  const size = 72;
  fixture.bytes.writeUInt32LE(2, 16);
  fixture.bytes.writeUInt32LE(304, 20);
  fixture.bytes.writeUInt32LE(0x19, command);
  fixture.bytes.writeUInt32LE(size + 80, command + 4);
  fixture.bytes.write("__DWARF", command + 8);
  fixture.bytes.writeBigUInt64LE(0x10000n, command + 24);
  fixture.bytes.writeBigUInt64LE(0n, command + 32);
  fixture.bytes.writeBigUInt64LE(3072n, command + 40);
  fixture.bytes.writeBigUInt64LE(512n, command + 48);
  fixture.bytes.writeUInt32LE(3, command + 56);
  fixture.bytes.writeUInt32LE(0, command + 60);
  fixture.bytes.writeUInt32LE(1, command + 64);
  if (!keepMapped) fixture.bytes.write("__go_buildinfx", 32 + 72);
  const section = command + size;
  fixture.bytes.write("__go_buildinfo", section);
  fixture.bytes.write("__DWARF", section + 16);
  fixture.bytes.writeBigUInt64LE(0x10000n, section + 32);
  fixture.bytes.writeBigUInt64LE(0n, section + 40);
  fixture.bytes.writeUInt32LE(3072, section + 48);
  return fixture.bytes;
};

it("rejects build-info declared inside an unmapped Mach-O segment", async () => {
  await expect(
    readGoFixture(unmappedBuildInfoFixture(false)),
  ).rejects.toThrowError(/unmapped/i);
});

it("rejects a repeated Mach-O build-info section before reading either", async () => {
  await expect(
    readGoFixture(unmappedBuildInfoFixture(true)),
  ).rejects.toThrowError("Mach-O has ambiguous build-info sections");
});

it("does not mark Mach-O section bytes outside their owning segment as read-only", () => {
  const fixture = createGoBinaryFixture({ format: "macho" });
  const command = 32;
  const section = command + 72;
  fixture.bytes.write("__TEXT", command + 8, "ascii");
  fixture.bytes.writeBigUInt64LE(1024n, command + 48);
  fixture.bytes.writeUInt32LE(1, command + 56);
  fixture.bytes.writeUInt32LE(1, command + 60);
  fixture.bytes.write("__debug_info", section, "ascii");
  fixture.bytes.write("__TEXT", section + 16, "ascii");
  fixture.bytes.writeBigUInt64LE(0x10c00n, section + 32);
  fixture.bytes.writeBigUInt64LE(128n, section + 40);
  fixture.bytes.writeUInt32LE(3072, section + 48);
  const image = readMachoImage(fixture.bytes);
  expect(image.sections[0]).toMatchObject({
    file_backed: false,
    read_only: false,
  });
});

it.each(["elf", "pe", "macho"] as const)(
  "refuses file aliases overlapping only part of a zero-filled %s module header",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little");
    addLegacyMapping(fixture.bytes, format, {
      address: fixture.moduleAddress + 8n,
      fileOffset: 512,
      fileSize: 8,
      memorySize: 8,
    });
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /ambiguous/i,
    );
  },
);

it.each(["elf", "pe", "macho"] as const)(
  "refuses a file alias covering a zero-filled %s module header even when file bytes are zero",
  async (format) => {
    const fixture = zeroFilledModuleFixture(format, 64, "little");
    addLegacyMapping(fixture.bytes, format, {
      address: fixture.moduleAddress,
      fileOffset: 512,
      fileSize: 16,
      memorySize: 16,
    });
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /ambiguous/i,
    );
  },
);

it("does not infer PE zero-fill from raw padding beyond a smaller virtual size", async () => {
  const fixture = createGoBinaryFixture({ format: "pe", encoding: "pointer" });
  fixture.bytes.writeUInt32LE(1024, 264 + 8);
  expect((await readBuildInfo(fixture.bytes))?.go_version).toBe("go1.26.0");
});

it.each(["inline", "pointer"] as const)(
  "refuses zero-filled aliases overlapping only %s string bytes",
  async (encoding) => {
    const fixture = createGoBinaryFixture({ format: "pe", encoding });
    addLegacyMapping(fixture.bytes, "pe", {
      address: 0x10000n + BigInt(fixture.moduleOffset + 32),
      fileOffset: 0,
      fileSize: 0,
      memorySize: 8,
    });
    await expect(readGoFixture(fixture.bytes)).rejects.toThrowError(
      /ambiguous/i,
    );
  },
);

const zeroFilledModuleFixture = (
  format: "elf" | "pe" | "macho",
  bits: 32 | 64,
  byteOrder: "little" | "big",
  separateSegment = false,
) => {
  const fixture = createGoBinaryFixture({
    format,
    bits,
    byteOrder,
    encoding: "pointer",
    goVersion: "go1.17",
  });
  const view = new DataView(
    fixture.bytes.buffer,
    fixture.bytes.byteOffset,
    fixture.bytes.byteLength,
  );
  const little = byteOrder === "little";
  const moduleAddress = separateSegment
    ? 0x20000n
    : format === "pe"
      ? 0x10c00n
      : 0x11000n;
  const moduleField = fixture.headerOffset + 16 + bits / 8;
  if (bits === 64) view.setBigUint64(moduleField, moduleAddress, little);
  else view.setUint32(moduleField, Number(moduleAddress), little);
  if (separateSegment) {
    addLegacyMapping(
      fixture.bytes,
      format,
      { address: moduleAddress, fileOffset: 0, fileSize: 0, memorySize: 16 },
      { bits, little },
    );
  } else if (format === "elf") {
    if (bits === 64) view.setBigUint64(168, 4112n, little);
    else view.setUint32(148, 4112, little);
  } else if (format === "pe") {
    view.setUint32(152 + (bits === 64 ? 112 : 96) + 8, 2064, little);
  } else if (bits === 64) {
    view.setBigUint64(32 + 32, 4112n, little);
  } else {
    view.setUint32(28 + 28, 4112, little);
  }
  return { ...fixture, moduleAddress, moduleField };
};

const addLegacyMapping = (
  bytes: Buffer,
  format: "elf" | "pe" | "macho",
  {
    address,
    fileOffset,
    fileSize,
    memorySize,
    protection = 3,
  }: {
    address: bigint;
    fileOffset: number;
    fileSize: number;
    memorySize: number;
    protection?: number;
  },
  { bits, little }: { bits: 32 | 64; little: boolean } = {
    bits: 64,
    little: true,
  },
): void => {
  const wide = bits === 64;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u32 = (offset: number, value: number) =>
    view.setUint32(offset, value, little);
  const word = (offset: number, value: bigint) => {
    if (wide) view.setBigUint64(offset, value, little);
    else u32(offset, Number(value));
  };
  if (format === "elf") {
    view.setUint16(wide ? 56 : 44, 2, little);
    const entry = 128 + (wide ? 56 : 32);
    u32(entry, 1);
    u32(entry + (wide ? 4 : 24), 6);
    word(entry + (wide ? 8 : 4), BigInt(fileOffset));
    word(entry + (wide ? 16 : 8), address);
    word(entry + (wide ? 32 : 16), BigInt(fileSize));
    word(entry + (wide ? 40 : 20), BigInt(memorySize));
  } else if (format === "pe") {
    view.setUint16(134, 2, little);
    const entry = 152 + (wide ? 112 : 96) + 40;
    u32(entry + 8, memorySize);
    u32(entry + 12, Number(address - 0x10000n));
    u32(entry + 16, fileSize);
    u32(entry + 20, fileOffset);
    u32(entry + 36, 0xc0000040);
  } else {
    const entry = wide ? 32 + 72 + 80 : 28 + 56 + 68;
    const size = wide ? 72 : 56;
    u32(16, 2);
    u32(20, entry + size - (wide ? 32 : 28));
    u32(entry, wide ? 0x19 : 1);
    u32(entry + 4, size);
    bytes.write("__EXTRA", entry + 8);
    word(entry + 24, address);
    word(entry + (wide ? 32 : 28), BigInt(memorySize));
    word(entry + (wide ? 40 : 32), BigInt(fileOffset));
    word(entry + (wide ? 48 : 36), BigInt(fileSize));
    u32(entry + (wide ? 56 : 40), protection);
    u32(entry + (wide ? 60 : 44), protection);
  }
};

const pointerMappingCases = [
  ...([32, 64] as const).flatMap((bits) =>
    (["contents", "descriptors"] as const).map((placement) => ({
      image: `PE${bits} headers`,
      bits,
      format: "pe",
      placement,
      create: () => createGoPeHeaderPointerFixture(bits, placement),
    })),
  ),
  ...(["contents", "descriptor"] as const).map((placement) => ({
    image: "adjacent ELF loads",
    bits: 64,
    format: "elf",
    placement,
    create: () => createGoCrossLoadPointerFixture(placement),
  })),
];

it.each(pointerMappingCases)(
  "retains pointer $placement in $image with exact source ranges",
  async ({ create, bits, format }) => {
    const fixture = create();
    expect(await readGoFixture(fixture.bytes)).toMatchObject({
      format,
      bits,
      build_info: {
        encoding: "pointer",
        go_version: "go1.26.0",
        go_version_bytes_base64: Buffer.from("go1.26.0").toString("base64"),
        module_text: GO_MODULE_TEXT,
        module_bytes_base64: fixture.moduleBytes.toString("base64"),
        ...expectedBuildStringLocations(fixture),
      },
    });
  },
);

it("rejects a pointer that crosses a one-byte gap between ELF loads", async () => {
  const { bytes } = createGoCrossLoadPointerFixture("contents");
  bytes.writeBigUInt64LE(4095n, 160);
  bytes.writeBigUInt64LE(4095n, 168);
  await expect(readGoFixture(bytes)).rejects.toMatchObject({
    failure: { kind: expect.stringMatching(/^(?:malformed|truncated)$/u) },
  });
});

it("uses a retained prefix for Go build info and rejects extra bytes from an admitted read", async () => {
  const { bytes, headerOffset } = createGoSplitElfFixture({
    sectionless: true,
    encoding: "pointer",
  });
  const read = (prefix: Buffer) =>
    readGoBinaryImageFromHandle(
      {
        size: bytes.length,
        prefix,
        readRange: async (offset, length) => {
          const part = bytes.subarray(offset, offset + length);
          return offset === headerOffset
            ? Buffer.concat([part, Buffer.alloc(1)])
            : part;
        },
      },
      undefined,
      async () => {},
    );
  await expect(read(bytes)).resolves.toMatchObject({
    build_info: { header_offset: headerOffset, go_version: "go1.26.0" },
  });
  await expect(read(bytes.subarray(0, 512))).rejects.toMatchObject({
    reason: "integrity",
    integrityCheck: "read-coverage",
  });
});

it.each(["search", "header", "version", "module"] as const)(
  "rejects an incomplete Go build-info %s read as an integrity failure",
  async (part) => {
    const { bytes, headerOffset, versionOffset, moduleOffset } =
      createGoSplitElfFixture({ sectionless: true, encoding: "pointer" });
    const target = {
      search: headerOffset,
      header: headerOffset,
      version: versionOffset,
      module: moduleOffset,
    }[part];
    await expect(
      readGoBinaryImageFromHandle(
        {
          size: bytes.length,
          prefix: bytes.subarray(0, 512),
          readRange: async (offset, length) => {
            if (offset !== target)
              return bytes.subarray(offset, offset + length);
            const cut = {
              search: length > 32,
              header: length === 32,
              version: true,
              module: true,
            }[part];
            return bytes.subarray(offset, offset + length - (cut ? 1 : 0));
          },
        },
        undefined,
        async () => {},
      ),
    ).rejects.toMatchObject({
      reason: "integrity",
      integrityCheck: "read-coverage",
    });
  },
);

it.each([
  ["elf", 256 + 2 * 64 + 32, "ELF build-info section"],
  ["macho", 32 + 72 + 40, "Mach-O build-info section"],
] as const)(
  "measures the declared %s build-info section past EOF",
  async (format, sizeAt, field) => {
    const { bytes, headerOffset } = createGoBinaryFixture({ format });
    const availableBytes = bytes.length - headerOffset;
    const requiredBytes = availableBytes + 1;
    bytes.writeBigUInt64LE(BigInt(requiredBytes), sizeAt);
    await expect(readGoFixture(bytes)).rejects.toMatchObject({
      failure: {
        kind: "truncated",
        format,
        field,
        offset: headerOffset,
        extent: { availableBytes, requiredBytes },
      },
    });
  },
);

it("omits a build-info section width that would round during projection", async () => {
  const { bytes, headerOffset } = createGoBinaryFixture();
  bytes.writeBigUInt64LE((1n << 53n) + 1n, 256 + 2 * 64 + 32);
  const result = readGoFixture(bytes);
  await expect(result).rejects.toMatchObject({
    failure: {
      kind: "truncated",
      field: "ELF build-info section",
      offset: headerOffset,
    },
  });
  await expect(result).rejects.not.toHaveProperty("failure.extent");
});
