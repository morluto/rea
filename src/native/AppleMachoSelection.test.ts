import {
  ParseFailureError,
  malformedInput,
  truncatedInput,
} from "../domain/parseFailure.js";
import { readFatContainerHeader } from "../domain/apple/machoContainer.js";
import { describe, expect, it } from "vitest";

import {
  CPU,
  LC,
  dylibCommand,
  dylibUseCommand,
  fatImage,
  fatSliceRange,
  machoImage,
  machoImageWithUnknownCommand,
  segmentCommand,
} from "../artifacts/apple/MachoImage.fixture.js";
import { readMachoImage } from "../domain/apple/machoLoadCommandReader.js";
import { readMachoImage as readMachoMetadataImage } from "../domain/apple/machoImage.js";
import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import { layoutFor, MachoSliceRefused } from "./AppleMachoSelection.fixture.js";
import {
  selectMachoSlice,
  type AdmittedMachoSlice,
} from "../domain/apple/machoSliceSelection.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";

const admittedSlice = (
  bytes: Buffer,
  architecture: string,
  slice?: AdmittedMachoSlice,
) => selectMachoSlice(bytes, { mode: "admitted", architecture, slice });
import { parsePointerFixups } from "./AppleMachoFixups.fixture.js";
import { decodeAppleDispatchMetadata } from "./AppleDispatchMetadata.fixture.js";

/** macOS 27 system binaries ship CPU_SUBTYPE_ARM64E_X1 (12) with the PAC ABI bit. */
const ARM64E_X1 = { type: 0x0100000c, subtype: 0x8000000c } as const;
const X86_64H = { type: 0x01000007, subtype: 8 } as const;

it("keeps unknown magic distinct from recognized unsupported Mach-O formats", () => {
  expect(() => layoutFor(Buffer.alloc(10), "arm64")).toThrow(
    "Truncated Mach-O header",
  );

  const unknown = Buffer.alloc(32);
  let failure: unknown;
  try {
    layoutFor(unknown, "arm64");
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(ParseFailureError);
  expect(failure).toMatchObject({ kind: "unsupported" });
  expect(failure).not.toBeInstanceOf(BinaryFormatFailure);
});

it.each([
  { magic: 0xfeedface, headerSize: 28 },
  { magic: 0xcefaedfe, headerSize: 28 },
  { magic: 0xfeedfacf, headerSize: 32 },
  { magic: 0xcffaedfe, headerSize: 32 },
])(
  "reports a recognized truncated header before CPU admission ($magic)",
  ({ magic, headerSize }) => {
    const bytes = Buffer.alloc(headerSize - 1);
    bytes.writeUInt32BE(magic);
    expect(() => layoutFor(bytes, "unrecognized")).toThrow(
      truncatedInput("macho", "Truncated Mach-O header"),
    );
  },
);

it("keeps the selected slice's file offset bound for an empty segment", () => {
  const segment = Buffer.from(
    segmentCommand({ name: "__EMPTY", vmaddr: 0n, vmsize: 0n }),
  );
  const imageWithSegment = () =>
    Buffer.from(machoImage({ cpu: CPU.arm64, commands: [segment] }));
  const fileBytes = imageWithSegment().length;
  segment.writeBigUInt64LE(BigInt(fileBytes), 40);
  expect(layoutFor(imageWithSegment(), "arm64").segments).toEqual([
    { address: 0n, size: 0n, offset: fileBytes, executable: false },
  ]);
  segment.writeBigUInt64LE(BigInt(fileBytes + 1), 40);
  const outside = imageWithSegment();
  expect(() => readMachoMetadataImage(outside)).not.toThrow();
  expect(() => layoutFor(outside, "arm64")).toThrow(
    malformedInput("macho", "Segment file range exceeds target bytes"),
  );
});

it("preserves the selected layout's truncation diagnosis when a segment lacks its declared section", () => {
  const segment = Buffer.from(
    segmentCommand({ name: "__EMPTY", vmaddr: 0n, vmsize: 0n }),
  );
  segment.writeUInt32LE(1, 64);
  const image = Buffer.from(
    machoImage({ cpu: CPU.arm64, commands: [segment] }),
  );
  expect(() => layoutFor(image, "arm64")).toThrow(
    expect.objectContaining({
      kind: "truncated",
      message: "Truncated section table",
    }),
  );
  expect(() => readMachoMetadataImage(image)).toThrow(
    expect.objectContaining({
      kind: "malformed",
      message: "Mach-O section table exceeds its segment command",
    }),
  );
});

const registerThinCpuFamilyControls = (): void => {
  it.each([
    { cpu: CPU.x86_64, architecture: "arm64" },
    { cpu: CPU.arm64, architecture: "x86_64" },
    { cpu: CPU.arm64, architecture: "unrecognized" },
  ])(
    "rejects a thin image outside the requested $architecture CPU family",
    ({ cpu, architecture }) => {
      const bytes = Buffer.from(machoImage({ cpu }));
      expect(admittedSlice(bytes, architecture)).toEqual({
        ok: false,
        error: {
          kind: "architecture_not_present",
          message: `Mach-O CPU type does not match requested architecture ${architecture}`,
        },
      });
      // Admission bound the architecture to these bytes; disagreement is
      // REA's inconsistency, not a malformed target.
      expect(() =>
        decodeAppleDispatchMetadata(
          bytes,
          10,
          { path: "/thin", sha256: "fixture" },
          architecture,
        ),
      ).toThrow(ProviderAdapterError);
    },
  );

  it("accepts a thin x86_64 image for the requested CPU family", () => {
    const bytes = Buffer.from(machoImage({ cpu: CPU.x86_64 }));
    expect(layoutFor(bytes, "x86_64").selectedImage).toMatchObject({
      container: "thin",
      cpuType: CPU.x86_64.type,
      cpuSubtype: CPU.x86_64.subtype,
    });
  });
};

it.each([false, true])(
  "retains the shared FAT declaration without imposing Hopper policy (wide=%s)",
  (wide) => {
    const thin = machoImage({ cpu: CPU.arm64e });
    const fat = Buffer.from(fatImage([{ cpu: CPU.arm64e, bytes: thin }], wide));
    if (wide) fat.writeUInt32BE(0x89abcdef, 8 + 28);
    const selected = admittedSlice(fat, "arm64", fatSliceRange(fat, 0));
    if (!selected.ok) throw new Error(selected.error.message);
    expect(selected.value.selection).toEqual({
      kind: "macho-selected-image-v1",
      container: "fat",
      offset: 4096,
      byte_length: thin.byteLength,
      cpu_type: CPU.arm64e.type,
      cpu_subtype: CPU.arm64e.subtype,
      container_table_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
  },
);

it.each([
  { container: "thin", corrupt: false },
  { container: "thin", corrupt: true },
  { container: "fat", corrupt: false },
  { container: "fat", corrupt: true },
])(
  "walks the entire selected command table beyond 4096 commands ($container, corrupt=$corrupt)",
  ({ container, corrupt }) => {
    const command = Buffer.alloc(16);
    command.writeUInt32LE(0x2a); // LC_SOURCE_VERSION
    command.writeUInt32LE(16, 4);
    const thin = machoImage({
      commands: Array.from({ length: 4097 }, () => command),
    });
    if (corrupt)
      new DataView(thin.buffer).setUint32(32 + 4096 * 16 + 4, 4, true);
    const bytes = Buffer.from(
      container === "fat" ? fatImage([{ cpu: CPU.arm64, bytes: thin }]) : thin,
    );
    const decode = () =>
      decodeAppleDispatchMetadata(
        bytes,
        10,
        { path: "/many-commands", sha256: "fixture" },
        "arm64",
        undefined,
        true,
        container === "fat" ? fatSliceRange(bytes, 0) : undefined,
      );
    if (corrupt) {
      expect(decode).toThrow(/load command 4096 .*invalid cmdsize 4/u);
      return;
    }
    expect(decode()).toMatchObject({
      objc_classes: [],
      target_selection: { container, byte_length: thin.byteLength },
    });
  },
);

it.each([
  { source: "__objc_const\0\nxx", expected: "__objc_const" },
  { source: "abcdefghijklmnop", expected: "abcdefghijklmnop" },
  { source: "\0\nignored", expected: "" },
  { source: "before\nafter\0xx", expected: "before\nafter" },
])(
  "reads fixed-width section names from bytes: $source",
  ({ source, expected }) => {
    const segment = Buffer.alloc(152);
    segment.writeUInt32LE(0x19, 0);
    segment.writeUInt32LE(segment.length, 4);
    segment.writeUInt32LE(1, 64);
    Buffer.from(source, "latin1").copy(segment, 72, 0, 16);
    Buffer.from("__DATA\0\npadding", "latin1").copy(segment, 72 + 16);
    const bytes = Buffer.from(machoImage({ commands: [segment] }));

    expect(layoutFor(bytes, "arm64").sections[0]?.name).toBe(expected);
    expect(readMachoMetadataImage(bytes).sections[0]).toMatchObject({
      name: `__DATA,${expected}`,
      section_name: expected,
    });
  },
);

/** File ranges remain inside the padded source while VM ranges may alias. */
const mappingSegment = (
  address: bigint,
  fileOffset: number,
  fileSize: number,
  memorySize = fileSize,
): Buffer => {
  const command = Buffer.alloc(72);
  command.writeUInt32LE(0x19);
  command.writeUInt32LE(command.length, 4);
  command.writeBigUInt64LE(address, 24);
  command.writeBigUInt64LE(BigInt(memorySize), 32);
  command.writeBigUInt64LE(BigInt(fileOffset), 40);
  command.writeBigUInt64LE(BigInt(fileSize), 48);
  command.writeUInt32LE(1, 60);
  return command;
};

const mappingImage = (commands: readonly Buffer[]): Buffer => {
  const bytes = Buffer.alloc(512);
  Buffer.from(machoImage({ commands })).copy(bytes);
  return bytes;
};

it.each([
  { flags: 0, fileAddress: 0x1000n, zeroAddress: 0x1008n },
  { flags: 1, fileAddress: 0x1008n, zeroAddress: 0x1000n },
])(
  "maps the file-backed and zero-filled halves of a core segment ($flags)",
  ({ flags, fileAddress, zeroAddress }) => {
    const fileOffset = 104;
    const segment = mappingSegment(0x1000n, fileOffset, 8, 16);
    segment.write("__STACK", 8);
    segment.writeUInt32LE(flags, 68);
    const thin = Buffer.from(machoImage({ fileType: 4, commands: [segment] }));
    thin.write("stackbuf", fileOffset);
    const image = readMachoMetadataImage(thin);
    expect(image.mappings).toEqual([
      { address: fileAddress, offset: fileOffset, size: 8 },
    ]);
    expect(image.zero_fills).toEqual([{ address: zeroAddress, size: 8n }]);

    const fat = Buffer.from(fatImage([{ cpu: CPU.arm64, bytes: thin }]));
    const slice = fatSliceRange(fat, 0);
    const layout = layoutFor(fat, "arm64", slice);
    const offset = layout.offset(fileAddress, 8);
    expect(offset).toBe(slice.offset + fileOffset);
    expect(fat.toString("ascii", offset, offset + 8)).toBe("stackbuf");
    expect(layout.segments[0]).toMatchObject({
      address: fileAddress,
      offset,
    });
    expect(() => layout.offset(zeroAddress)).toThrow("Unmapped");
    expect(() => layout.offset(0x1007n, 2)).toThrow("Unmapped");
  },
);

it("does not apply an ordinary fixup offset to high-backed segment bytes", () => {
  const highSegment = mappingSegment(0x1000n, 0, 128, 256);
  highSegment.writeUInt32LE(1, 68);
  const dyldInfo = Buffer.alloc(48);
  dyldInfo.writeUInt32LE(LC.DYLD_INFO_ONLY);
  dyldInfo.writeUInt32LE(dyldInfo.length, 4);
  dyldInfo.writeUInt32LE(200, 8);
  dyldInfo.writeUInt32LE(1, 12);
  const bytes = mappingImage([highSegment, dyldInfo]);
  const layout = layoutFor(bytes, "arm64");
  expect(layout.offset(0x1080n)).toBe(0);
  expect(() =>
    parsePointerFixups(
      bytes,
      layout.fixups,
      layout.segments,
      layout.baseAddress,
    ),
  ).toThrow(
    "Mach-O pointer fixups with leading segment zero-fill are unsupported",
  );
});

describe("Mach-O metadata span mapping", () => {
  it.each([
    ["file size larger than VM size", mappingSegment(0x1000n, 0, 128, 64)],
    ["VM address overflow", mappingSegment((1n << 64n) - 1n, 0, 2)],
  ])("rejects %s consistently across metadata consumers", (_name, segment) => {
    const bytes = mappingImage([segment]);
    expect(() => layoutFor(bytes, "arm64")).toThrow(
      "Mach-O segment addresses or sizes are invalid",
    );
    expect(() => readMachoMetadataImage(bytes)).toThrow(
      "Mach-O segment addresses or sizes are invalid",
    );
  });

  it.each(["unmapped", "pagezero"])(
    "does not expose %s file bytes as metadata pointers",
    (kind) => {
      const segment = mappingSegment(0x1000n, 0, 128);
      if (kind === "unmapped") {
        segment.writeBigUInt64LE(0n, 32);
        segment.writeUInt32LE(0, 60);
      } else segment.write("__PAGEZERO", 8, "ascii");
      const bytes = mappingImage([segment]);
      const layout = layoutFor(bytes, "arm64");
      // Dyld fixup segment ordinals retain the original command order.
      expect(layout.segments).toHaveLength(1);
      expect(layout.baseAddress).toBe(0n);
      expect(() => layout.offset(0x1000n)).toThrow(ParseFailureError);
      expect(readMachoMetadataImage(bytes).mappings).toEqual([]);
    },
  );

  it("preserves dyld segment ordinals across PAGEZERO and unmapped segments", () => {
    const pagezero = mappingSegment(0n, 0, 0, 4096);
    pagezero.write("__PAGEZERO", 8, "ascii");
    const unmapped = mappingSegment(0x1000n, 0, 0, 0);
    unmapped.writeUInt32LE(0, 60);
    const data = mappingSegment(0x2000n, 256, 128);
    const opcodes = Buffer.from([
      0x30, // SET_DYLIB_SPECIAL_IMM self
      0x40,
      ...Buffer.from("_local\0"),
      0x51,
      0x72,
      8,
      0x90,
      0,
    ]);
    const dyldInfo = Buffer.alloc(48);
    dyldInfo.writeUInt32LE(0x80000022, 0);
    dyldInfo.writeUInt32LE(48, 4);
    dyldInfo.writeUInt32LE(400, 16);
    dyldInfo.writeUInt32LE(opcodes.length, 20);
    const bytes = mappingImage([pagezero, unmapped, data, dyldInfo]);
    opcodes.copy(bytes, 400);
    const layout = layoutFor(bytes, "arm64");
    expect(layout.offset(0x2008n, 8)).toBe(264);
    expect(() => layout.offset(8n, 8)).toThrow(ParseFailureError);
    expect(() => layout.offset(0x1000n, 8)).toThrow(ParseFailureError);
    const fixups = parsePointerFixups(
      bytes,
      layout.fixups,
      layout.segments,
      layout.baseAddress,
    );
    expect(fixups.issues).toEqual([]);
    expect(fixups.decode(0x2008n, 0n)).toMatchObject({
      kind: "bind",
      symbol: "_local",
      library_ordinal: 0,
      binding_source: "bind",
    });
  });

  it("rejects a conflicting alias covering only the end of a pointer", () => {
    const layout = layoutFor(
      mappingImage([
        mappingSegment(0x1000n, 0, 512),
        mappingSegment(0x1104n, 400, 4),
      ]),
      "arm64",
    );
    expect(layout.offset(0x1100n, 4)).toBe(256);
    expect(() => layout.offset(0x1100n, 8)).toThrow(ParseFailureError);
  });

  it("maps adjacent ranges and duplicate aliases with the same file translation", () => {
    const layout = layoutFor(
      mappingImage([
        mappingSegment(0x1000n, 0, 128),
        mappingSegment(0x1080n, 128, 128),
        mappingSegment(0x107cn, 124, 8),
      ]),
      "arm64",
    );
    expect(layout.offset(0x107cn, 8)).toBe(124);
  });

  it("rejects file aliases into another segment's zero-filled memory", () => {
    const layout = layoutFor(
      mappingImage([
        mappingSegment(0x1000n, 0, 128, 256),
        mappingSegment(0x1080n, 256, 8),
      ]),
      "arm64",
    );
    expect(() => layout.offset(0x1080n, 8)).toThrow(ParseFailureError);
  });

  it.each([-1, 0.5, Number.POSITIVE_INFINITY])(
    "rejects an invalid requested span size %s",
    (size) => {
      const layout = layoutFor(
        mappingImage([mappingSegment(0x1000n, 0, 512)]),
        "arm64",
      );
      expect(() => layout.offset(0x1000n, size)).toThrow(ParseFailureError);
    },
  );

  it("keeps dispatch coverage partial when a class-list pointer has a partial alias", () => {
    const main = Buffer.concat([
      mappingSegment(0x1000n, 0, 512),
      Buffer.alloc(80),
    ]);
    main.writeUInt32LE(main.length, 4);
    main.writeUInt32LE(1, 64);
    main.write("__objc_classlist", 72, "ascii");
    main.writeBigUInt64LE(0x1100n, 72 + 32);
    main.writeBigUInt64LE(8n, 72 + 40);
    const result = decodeAppleDispatchMetadata(
      mappingImage([main, mappingSegment(0x1104n, 400, 4)]),
      10,
      { path: "/aliased", sha256: "fixture" },
    );
    expect(result.objc_classes).toEqual([]);
    expect(result.coverage).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: "partial",
          reason: expect.stringContaining(
            "__objc_classlist at 0x1100 declares 1 records, but file bytes back only 0",
          ),
        }),
      ]),
    );
  });

  it("establishes no class-list bytes for a header that declares none", () => {
    const main = Buffer.concat([
      mappingSegment(0x1000n, 0, 512),
      Buffer.alloc(80),
    ]);
    main.writeUInt32LE(main.length, 4);
    main.writeUInt32LE(1, 64);
    main.write("__objc_classlist", 72, "ascii");
    main.writeBigUInt64LE(0x1100n, 72 + 32);
    main.writeBigUInt64LE(8n, 72 + 40);
    // Offset 0 declares no file bytes, although the segment maps 0x1100.
    const result = decodeAppleDispatchMetadata(mappingImage([main]), 10, {
      path: "/no-file-bytes",
      sha256: "fixture",
    });
    expect(
      result.coverage.find(({ facet }) => facet === "objc_class_list"),
    ).toMatchObject({
      status: "partial",
      examined: 0,
      reason: expect.stringContaining(
        "__objc_classlist at 0x1100 declares 1 records, but file bytes back only 0",
      ),
    });
  });

  it("establishes no class-list bytes that only another segment maps", () => {
    const declaring = Buffer.concat([
      mappingSegment(0x1000n, 0, 256),
      Buffer.alloc(80),
    ]);
    declaring.writeUInt32LE(declaring.length, 4);
    declaring.writeUInt32LE(1, 64);
    declaring.write("__objc_classlist", 72, "ascii");
    declaring.writeBigUInt64LE(0x1100n, 72 + 32);
    declaring.writeBigUInt64LE(8n, 72 + 40);
    // The header names the bytes the other segment maps for this address.
    declaring.writeUInt32LE(384, 72 + 48);
    const result = decodeAppleDispatchMetadata(
      mappingImage([declaring, mappingSegment(0x1100n, 384, 128)]),
      10,
      { path: "/other-segment", sha256: "fixture" },
    );
    expect(
      result.coverage.find(({ facet }) => facet === "objc_class_list"),
    ).toMatchObject({
      status: "partial",
      examined: 0,
      reason: expect.stringContaining(
        "__objc_classlist at 0x1100 lies outside the file bytes of the segment that declares it",
      ),
    });
  });

  it("establishes no class-list bytes when the section's file offset and its segment disagree", () => {
    const main = Buffer.concat([
      mappingSegment(0x1000n, 0, 512),
      Buffer.alloc(80),
    ]);
    main.writeUInt32LE(main.length, 4);
    main.writeUInt32LE(1, 64);
    main.write("__objc_classlist", 72, "ascii");
    main.writeBigUInt64LE(0x1100n, 72 + 32);
    main.writeBigUInt64LE(8n, 72 + 40);
    // The segment maps 0x1100 to file offset 0x100; the header names 0x180.
    main.writeUInt32LE(0x180, 72 + 48);
    const result = decodeAppleDispatchMetadata(mappingImage([main]), 10, {
      path: "/moved",
      sha256: "fixture",
    });
    expect(result.objc_classes).toEqual([]);
    expect(
      result.coverage.find(({ facet }) => facet === "objc_class_list"),
    ).toMatchObject({
      status: "partial",
      examined: 0,
      reason: expect.stringContaining(
        "__objc_classlist at 0x1100 declares file offset 384, but its segment maps that address to file offset 256",
      ),
    });
  });
});

it("rejects a segment command of the wrong width before claiming metadata absence", () => {
  const segment = Buffer.alloc(56);
  segment.writeUInt32LE(1, 0);
  segment.writeUInt32LE(segment.length, 4);
  const bytes = Buffer.from(machoImage({ commands: [segment] }));
  expect(() => readMachoMetadataImage(bytes)).toThrow(
    "Mach-O segment command does not match the header width",
  );
  expect(() => layoutFor(bytes, "arm64")).toThrow(
    "Mach-O segment command does not match the header width",
  );
});

describe("native Mach-O slice selection", () => {
  it("rejects misaligned load commands", () => {
    expect(() =>
      layoutFor(Buffer.from(machoImageWithUnknownCommand(true, 12)), "arm64"),
    ).toThrow(/invalid cmdsize/u);
  });

  it("accepts an aligned load command", () => {
    expect(
      layoutFor(Buffer.from(machoImageWithUnknownCommand(true, 16)), "arm64")
        .segments,
    ).toEqual([]);
  });

  it("preserves high-bit section-name bytes instead of ASCII-folding metadata names", () => {
    const segment = Buffer.alloc(152);
    segment.writeUInt32LE(0x19, 0);
    segment.writeUInt32LE(segment.length, 4);
    segment.writeUInt32LE(1, 64);
    // `0xdf` becomes `_` under Buffer's ASCII decoder, falsely producing
    // the known `__objc_classlist` name from a malformed high-bit byte.
    Buffer.from("__objc_classlist", "ascii").copy(segment, 72);
    segment[72] = 0xdf;
    const layout = layoutFor(
      Buffer.from(machoImage({ commands: [segment] })),
      "arm64",
    );

    expect(layout.sections[0]?.name).toBe("ß_objc_classlist");
  });

  it("accepts a FAT slice whose table identity and embedded header agree", () => {
    const fat = fatImage([{ cpu: CPU.arm64, bytes: machoImage({}) }]);
    expect(
      layoutFor(Buffer.from(fat), "arm64", fatSliceRange(fat, 0)).segments,
    ).toEqual([]);
  });

  registerThinCpuFamilyControls();

  it("retains the selected image range and complete raw CPU identity", () => {
    const thin = Buffer.from(machoImage({ cpu: CPU.arm64e }));
    expect(layoutFor(thin, "arm64").selectedImage).toEqual({
      container: "thin",
      offset: 0,
      byteLength: thin.length,
      cpuType: CPU.arm64e.type,
      cpuSubtype: CPU.arm64e.subtype,
      containerTableSha256: null,
    });

    const fat = Buffer.from(
      fatImage([{ cpu: ARM64E_X1, bytes: machoImage({ cpu: ARM64E_X1 }) }]),
    );
    const selection = layoutFor(
      fat,
      "arm64",
      fatSliceRange(fat, 0),
    ).selectedImage;
    expect(selection).toMatchObject({
      container: "fat",
      cpuType: ARM64E_X1.type,
      cpuSubtype: ARM64E_X1.subtype,
    });
    expect(selection.offset).toBeGreaterThan(0);
    expect(selection.byteLength).toBeGreaterThan(0);
    expect(selection.containerTableSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("rejects a FAT 32-bit declaration whose embedded CPU identity disagrees", () => {
    const fat = fatImage([
      { cpu: CPU.i386, bytes: machoImage({ cpu: CPU.i386, wide: false }) },
    ]);
    const sliceOffset = new DataView(fat.buffer).getUint32(16, false);
    new DataView(fat.buffer).setUint32(sliceOffset + 4, CPU.arm64.type, true);

    expect(() =>
      layoutFor(Buffer.from(fat), "x86", fatSliceRange(fat, 0)),
    ).toThrow(
      /FAT architecture 0 CPU type\/subtype disagrees with its Mach-O header/u,
    );
  });

  it("reads only an admitted slice of the requested CPU type and rejects a 32-bit slice", () => {
    const sixtyFour = fatImage([
      { cpu: CPU.x86_64, bytes: machoImage({ cpu: CPU.x86_64 }) },
    ]);
    const admitted = fatSliceRange(sixtyFour, 0);
    expect(() => layoutFor(Buffer.from(sixtyFour), "x86", admitted)).toThrow(
      /Admitted FAT slice does not match the requested architecture/u,
    );
    expect(() => layoutFor(Buffer.from(sixtyFour), "arm", admitted)).toThrow(
      /Admitted FAT slice does not match the requested architecture/u,
    );
    const thirtyTwo = fatImage([
      {
        cpu: CPU.i386,
        bytes: machoImage({ cpu: CPU.i386, wide: false }),
      },
    ]);
    expect(() =>
      layoutFor(Buffer.from(thirtyTwo), "x86", fatSliceRange(thirtyTwo, 0)),
    ).toThrow(/Unsupported 32-bit Mach-O metadata/u);
  });

  it("rejects FAT subtype disagreement and unaligned slice offsets", () => {
    const original = fatImage([{ cpu: CPU.arm64, bytes: machoImage({}) }]);
    const mismatched = original.slice();
    new DataView(mismatched.buffer).setUint32(12, 2, false);
    expect(() =>
      layoutFor(Buffer.from(mismatched), "arm64", fatSliceRange(mismatched, 0)),
    ).toThrow(/disagrees/u);

    // One spare byte keeps the shifted slice inside the file.
    const unaligned = new Uint8Array(original.length + 1);
    unaligned.set(original);
    new DataView(unaligned.buffer).setUint32(16, 4097, false);
    expect(() =>
      layoutFor(Buffer.from(unaligned), "arm64", fatSliceRange(unaligned, 0)),
    ).toThrow(/not aligned/u);
  });
});

describe("admitted Mach-O slices", () => {
  it("refuses a universal image without the admitted slice instead of ranking", () => {
    const fat = Buffer.from(
      fatImage(
        [CPU.arm64e, ARM64E_X1, X86_64H].map((cpu) => ({
          cpu,
          bytes: machoImage({ cpu }),
        })),
      ),
    );
    expect(admittedSlice(fat, "arm64")).toEqual({
      ok: false,
      error: {
        kind: "admitted_slice_mismatch",
        message: "Universal Mach-O metadata needs the admitted slice",
      },
    });
    expect(() => layoutFor(fat, "arm64")).toThrow(MachoSliceRefused);
  });

  it("refuses an admitted range the FAT table does not declare", () => {
    const fat = Buffer.from(
      fatImage([{ cpu: CPU.arm64, bytes: machoImage({}) }]),
    );
    const { offset, size } = fatSliceRange(fat, 0);
    expect(admittedSlice(fat, "arm64", { offset, size: size + 1 })).toEqual({
      ok: false,
      error: {
        kind: "admitted_slice_mismatch",
        message: "Admitted FAT slice is not declared",
      },
    });
  });

  it.each([
    { layout: "arm64e, arm64e.x1", cpus: [CPU.arm64e, ARM64E_X1] },
    { layout: "arm64, arm64e.x1", cpus: [CPU.arm64, ARM64E_X1] },
    {
      layout: "x86_64h, x86_64",
      cpus: [X86_64H, CPU.x86_64],
      architecture: "x86_64",
    },
  ])(
    "reads whichever slice was admitted when FAT slices $layout share a CPU type",
    ({ cpus, architecture = "arm64" }) => {
      const fat = Buffer.from(
        fatImage(cpus.map((cpu) => ({ cpu, bytes: machoImage({ cpu }) }))),
      );
      for (const [index, cpu] of cpus.entries()) {
        const admitted = fatSliceRange(fat, index);
        expect(admittedSlice(fat, architecture, admitted)).toMatchObject({
          ok: true,
          value: {
            fileOffset: admitted.offset,
            selection: { cpu_subtype: cpu.subtype },
          },
        });
        expect(
          layoutFor(fat, architecture, admitted).selectedImage,
        ).toMatchObject({ offset: admitted.offset, cpuSubtype: cpu.subtype });
      }
    },
  );

  it("reads the admitted capability variant instead of ranking again", () => {
    const v1 = { type: CPU.arm64.type, subtype: 0x81000002 };
    const v0 = { type: CPU.arm64.type, subtype: 0x80000002 };
    const images = [v1, v0].map((cpu, index) =>
      machoImage({
        cpu,
        commands: [
          dylibCommand(LC.LOAD_DYLIB, `/fixture/variant-${index}.dylib`),
        ],
      }),
    );
    const fat = Buffer.from(
      fatImage([
        { cpu: v1, bytes: images[0]! },
        { cpu: v0, bytes: images[1]! },
      ]),
    );
    const admitted = fatSliceRange(fat, 1);
    expect(layoutFor(fat, "arm64", admitted)).toMatchObject({
      selectedImage: {
        container: "fat",
        offset: admitted.offset,
        byteLength: images[1]!.length,
      },
      fixups: { dylibs: ["/fixture/variant-1.dylib"] },
    });
  });
});

it.each([LC.DYLD_INFO, LC.DYLD_INFO_ONLY])(
  "resolves nonempty weak and lazy binds from Mach-O command %i in a FAT slice",
  (command) => {
    const weak = Buffer.from([
      0x40,
      ...Buffer.from("_weak_fixture\0"),
      0x51,
      0x70,
      8,
      0x90,
      0,
    ]);
    const lazy = Buffer.from([
      0x70,
      16,
      0x11,
      0x40,
      ...Buffer.from("_lazy_fixture\0"),
      0x90,
      0,
    ]);
    const weakOffset = 400;
    const lazyOffset = 448;
    const dyld = Buffer.alloc(48);
    dyld.writeUInt32LE(command);
    dyld.writeUInt32LE(dyld.length, 4);
    dyld.writeUInt32LE(weakOffset, 24);
    dyld.writeUInt32LE(weak.length, 28);
    dyld.writeUInt32LE(lazyOffset, 32);
    dyld.writeUInt32LE(lazy.length, 36);
    const library = "/fixture/lib-bindings.dylib";
    const thin = mappingImage([
      mappingSegment(0x2000n, 256, 128),
      dyld,
      Buffer.from(dylibCommand(LC.LOAD_DYLIB, library)),
    ]);
    weak.copy(thin, weakOffset);
    lazy.copy(thin, lazyOffset);
    const bytes = Buffer.from(fatImage([{ cpu: CPU.arm64, bytes: thin }]));
    const slice = fatSliceRange(bytes, 0);
    const layout = layoutFor(bytes, "arm64", slice);
    expect(layout.fixups.binds).toEqual([
      { stream: "weak", offset: slice.offset + weakOffset, size: weak.length },
      { stream: "lazy", offset: slice.offset + lazyOffset, size: lazy.length },
    ]);
    const decoded = parsePointerFixups(
      bytes,
      layout.fixups,
      layout.segments,
      layout.baseAddress,
    );
    expect(decoded.issues).toEqual([]);
    expect(decoded.decode(0x2008n, 0n)).toMatchObject({
      kind: "bind",
      symbol: "_weak_fixture",
      binding_source: "weak",
      library_ordinal: -3,
      library: null,
    });
    expect(decoded.decode(0x2010n, 0n)).toMatchObject({
      kind: "bind",
      symbol: "_lazy_fixture",
      binding_source: "lazy",
      library,
    });
  },
);

describe("native Mach-O fixup load command boundaries", () => {
  const decode = (command: Uint8Array) =>
    decodeAppleDispatchMetadata(
      Buffer.from(machoImage({ commands: [command] })),
      100,
      { path: "/fixture/malformed.macho", sha256: "a".repeat(64) },
    );

  it.each<[string, number, number]>([
    ["chained-fixups", 0x80000034, 16],
    ["dyld-info", 0x22, 48],
    ["dyld-info-only", 0x80000022, 48],
    ["dylib", LC.LOAD_DYLIB, 24],
  ])(
    "rejects truncated %s commands instead of reporting absent, complete fixups",
    (_name, kind, minimumSize) => {
      const command = Buffer.alloc(minimumSize - 8);
      command.writeUInt32LE(kind, 0);
      command.writeUInt32LE(command.length, 4);
      expect(() => decode(command)).toThrow(/Truncated/u);
    },
  );

  it.each<[string, readonly [number, number], RegExp]>([
    [
      "LC_DYLD_CHAINED_FIXUPS",
      [LC.DYLD_CHAINED_FIXUPS, LC.DYLD_CHAINED_FIXUPS],
      /more than one LC_DYLD_CHAINED_FIXUPS/u,
    ],
    [
      "LC_DYLD_INFO and LC_DYLD_INFO_ONLY",
      [LC.DYLD_INFO, LC.DYLD_INFO_ONLY],
      /more than one LC_DYLD_INFO/u,
    ],
  ])(
    "refuses repeated %s fixup tables instead of reading one by position",
    (_name, kinds, message) => {
      const commands = kinds.map((kind, index) => {
        const command = Buffer.alloc(kind === LC.DYLD_CHAINED_FIXUPS ? 16 : 48);
        command.writeUInt32LE(kind, 0);
        command.writeUInt32LE(command.length, 4);
        // Distinct empty ranges, so neither repeat is a byte-identical copy.
        command.writeUInt32LE(index * 8, 8);
        return command;
      });
      const thrown = (() => {
        try {
          layoutFor(Buffer.from(machoImage({ commands })), "arm64");
          return undefined;
        } catch (cause: unknown) {
          return cause;
        }
      })();
      expect(thrown).toBeInstanceOf(ParseFailureError);
      expect(thrown).toMatchObject({
        failure: { kind: "malformed", detail: expect.stringMatching(message) },
      });
    },
  );

  it("preserves valid library identity and rejects install names outside the command", () => {
    const original = dylibCommand(LC.LOAD_DYLIB, "/usr/lib/libobjc.A.dylib");
    const layout = layoutFor(
      Buffer.from(machoImage({ commands: [original] })),
      "arm64",
    );
    expect(layout.fixups.dylibs).toEqual(["/usr/lib/libobjc.A.dylib"]);
    for (const offset of [8, original.length]) {
      const command = Buffer.from(original);
      command.writeUInt32LE(offset, 8);
      expect(() => decode(command)).toThrow(/outside its load command/u);
    }
  });

  it("does not consume the following command's NUL as a dylib name terminator", () => {
    const unterminated = Buffer.alloc(32, 0x41);
    unterminated.writeUInt32LE(LC.LOAD_DYLIB, 0);
    unterminated.writeUInt32LE(unterminated.length, 4);
    unterminated.writeUInt32LE(24, 8);
    // machoImage includes zero padding after sizeofcmds; it is outside this command.
    expect(() => decode(unterminated)).toThrow(/Unterminated dylib/u);
  });

  it("preserves distinct opaque install-name bytes and literal Unicode names", () => {
    const commands = [0x80, 0x81].map((byte) => {
      const command = Buffer.from(dylibCommand(LC.LOAD_DYLIB, "/lib?"));
      command[28] = byte;
      return command;
    });
    commands.push(
      Buffer.from(dylibCommand(LC.LOAD_DYLIB, "/lib�")),
      Buffer.from(dylibCommand(LC.LOAD_DYLIB, "\ufeff/libé")),
    );
    const layout = layoutFor(Buffer.from(machoImage({ commands })), "arm64");
    expect(layout.fixups.dylibs).toEqual([
      {
        bytes_base64: Buffer.from([0x2f, 0x6c, 0x69, 0x62, 0x80]).toString(
          "base64",
        ),
      },
      {
        bytes_base64: Buffer.from([0x2f, 0x6c, 0x69, 0x62, 0x81]).toString(
          "base64",
        ),
      },
      "/lib�",
      "\ufeff/libé",
    ]);
  });

  it.each<[string, Uint8Array]>([
    ["load", dylibCommand(LC.LOAD_DYLIB, "/lib?")],
    ["weak", dylibCommand(LC.LOAD_WEAK_DYLIB, "/lib?")],
    ["reexport", dylibCommand(LC.REEXPORT_DYLIB, "/lib?")],
    ["lazy", dylibCommand(LC.LAZY_LOAD_DYLIB, "/lib?")],
    ["upward", dylibCommand(LC.LOAD_UPWARD_DYLIB, "/lib?")],
    ["modern use", dylibUseCommand(LC.LOAD_DYLIB, "/lib?", 0x8)],
  ])(
    "retains opaque %s install-name identity while refusing text resolution",
    async (_kind, original) => {
      const command = Buffer.from(original);
      const nameOffset = command.readUInt32LE(8);
      command[nameOffset + 4] = 0x80;
      const bytes = Buffer.from(machoImage({ commands: [command] }));
      expect(layoutFor(bytes, "arm64").fixups.dylibs).toEqual([
        {
          bytes_base64: Buffer.from([0x2f, 0x6c, 0x69, 0x62, 0x80]).toString(
            "base64",
          ),
        },
      ]);
      expect(
        await readMachoImage(
          async (offset, length) => bytes.subarray(offset, offset + length),
          bytes.length,
        ),
      ).toMatchObject({
        status: "failed",
        failure: expect.objectContaining({
          kind: "malformed",
          detail: expect.stringContaining("not UTF-8"),
        }),
      });
    },
  );
});

it.each([0, 129])(
  "admits the FAT table by the same rules as generic identity admission (count %i)",
  (count) => {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt32BE(0xcafebabe);
    bytes.writeUInt32BE(count, 4);
    expect(readFatContainerHeader(bytes, bytes.length)).toEqual(
      count === 0
        ? { state: "malformed", reason: "FAT header declares no architectures" }
        : { state: "not-fat" },
    );
    // A table generic admission rejects as not FAT is not selected from;
    // the image is then read whole and its header refused by the layout.
    expect(admittedSlice(bytes, "arm64")).toMatchObject(
      count === 0
        ? {
            ok: false,
            error: {
              kind: "target",
              message: "FAT header declares no architectures",
              failure: { kind: "malformed", format: "macho" },
            },
          }
        : { ok: true, value: { fileOffset: 0, selection: null } },
    );
  },
);
