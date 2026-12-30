import { describe, expect, it, vi } from "vitest";
import { deflateSync } from "node:zlib";

import {
  elfExportImage,
  elfAliasedVersionImage,
  peExportImage,
} from "../../../tests/fixtures/binaryDiagnostics/nativeExports.js";
import { elfDynamicExportsImage } from "../../../tests/fixtures/binaryDiagnostics/elfDynamicExports.js";
import * as nativeExportContracts from "./nativeExports.js";
import { BinaryFormatFailure } from "../binaryContainer.js";
import {
  DEFAULT_NATIVE_EXPORT_BUDGETS,
  parseNativeExports,
  parseNativeExportsFromHandle,
  parseNativeExportsSteps,
} from "./nativeExportParser.js";

const artifact = { path: "/fixture/lib", sha256: "a".repeat(64), bytes: 1 };
const parse = (bytes: Buffer) =>
  nativeExportContracts.nativeExportsSchema.parse(
    parseNativeExports(bytes, artifact),
  );

const inspectHandle = (
  bytes: Buffer,
  readRange: (offset: number, length: number) => Promise<Buffer> = async (
    offset,
    length,
  ) => bytes.subarray(offset, offset + length),
  budgets = DEFAULT_NATIVE_EXPORT_BUDGETS,
) =>
  parseNativeExportsFromHandle(
    { size: bytes.length, readRange },
    artifact,
    async () => {},
    budgets,
  );
const refusal = (
  bytes: Buffer,
  budgets = DEFAULT_NATIVE_EXPORT_BUDGETS,
): unknown => {
  try {
    parseNativeExports(bytes, artifact, budgets);
  } catch (cause) {
    return cause;
  }
  throw new Error("Expected the parser to refuse the image");
};

const compressExportSection = (
  bytes: Buffer,
  sectionIndex: number,
  versionStrings = false,
): Buffer => {
  const wide = bytes[4] === 2;
  const little = bytes[5] === 1;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = (at: number) =>
    Number(wide ? view.getBigUint64(at, little) : view.getUint32(at, little));
  const table = word(wide ? 40 : 32);
  const width = wide ? 64 : 40;
  const section = table + sectionIndex * width;
  const offset = word(section + (wide ? 24 : 16));
  const size = word(section + (wide ? 32 : 20));
  const header = Buffer.alloc(wide ? 24 : 12);
  const chdr = new DataView(
    header.buffer,
    header.byteOffset,
    header.byteLength,
  );
  chdr.setUint32(0, 1, little); // ELFCOMPRESS_ZLIB
  if (wide) {
    chdr.setBigUint64(8, BigInt(size), little);
    chdr.setBigUint64(16, 1n, little);
  } else {
    chdr.setUint32(4, size, little);
    chdr.setUint32(8, 1, little);
  }
  const storage = Buffer.concat([
    header,
    deflateSync(bytes.subarray(offset, offset + size)),
  ]);
  const count = view.getUint16(wide ? 60 : 48, little);
  const result = Buffer.concat([
    bytes,
    Buffer.alloc(versionStrings ? width : 0),
    storage,
  ]);
  const updated = new DataView(
    result.buffer,
    result.byteOffset,
    result.byteLength,
  );
  const setWord = (at: number, value: number) =>
    wide
      ? updated.setBigUint64(at, BigInt(value), little)
      : updated.setUint32(at, value, little);
  const target = versionStrings ? table + count * width : section;
  if (versionStrings) {
    bytes.copy(result, target, section, section + width);
    updated.setUint16(wide ? 60 : 48, count + 1, little);
    for (const index of [4, 5])
      updated.setUint32(
        table + index * width + (wide ? 40 : 24),
        count,
        little,
      );
  }
  setWord(target + 8, 0x800);
  setWord(
    target + (wide ? 24 : 16),
    bytes.length + (versionStrings ? width : 0),
  );
  setWord(target + (wide ? 32 : 20), storage.length);
  return result;
};

it.each(
  ([32, 64] as const).flatMap((bits) =>
    (
      [
        "symbols",
        "strings",
        "indices",
        "definitions",
        "requirements",
        "version-strings",
      ] as const
    ).map((kind) => ({ bits, kind })),
  ),
)(
  "keeps compressed ELF$bits $kind distinct from logical table bytes",
  ({ bits, kind }) => {
    for (const little of [false, true]) {
      const bytes = elfExportImage({
        bits,
        little,
        symbols: [
          { name: "defined", version: 2 },
          { name: "required", version: 3 },
        ],
        versionDefinitions: ["lib.so", "DEFINED"],
        versionRequirements: [{ index: 3, name: "REQUIRED" }],
      });
      expect(parse(bytes)).toMatchObject({
        coverage: { status: "complete", exports: 2 },
      });
      const index = {
        symbols: 1,
        strings: 2,
        indices: 3,
        definitions: 4,
        requirements: 5,
        "version-strings": 2,
      }[kind];
      const result = parse(
        compressExportSection(bytes, index, kind === "version-strings"),
      );
      if (kind === "symbols" || kind === "strings") {
        expect(result).toMatchObject({
          exports: [],
          coverage: {
            status: "unsupported",
            examined_entries: 0,
            reason: expect.stringContaining("SHF_COMPRESSED"),
          },
        });
      } else {
        expect(result).toMatchObject({
          coverage: { status: "partial", exports: 2 },
          exports: [
            {
              name: "defined",
              version:
                kind === "indices"
                  ? "unknown"
                  : {
                      index: 2,
                      name:
                        kind === "definitions" || kind === "version-strings"
                          ? null
                          : "DEFINED",
                    },
            },
            {
              name: "required",
              version:
                kind === "indices"
                  ? "unknown"
                  : {
                      index: 3,
                      name:
                        kind === "definitions" ||
                        kind === "requirements" ||
                        kind === "version-strings"
                          ? null
                          : "REQUIRED",
                    },
            },
          ],
        });
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            code: "version_unresolved",
            message: expect.stringContaining("SHF_COMPRESSED"),
          }),
        );
      }
    }
  },
);

it("skips an empty compressed requirement table without a version failure", () => {
  const bytes = elfExportImage({
    bits: 64,
    little: true,
    symbols: [{ name: "defined", version: 2 }],
    versionDefinitions: ["lib.so", "DEFINED"],
    versionRequirements: [{ index: 3, name: "REQUIRED" }],
  });
  const compressed = compressExportSection(bytes, 5);
  const view = new DataView(
    compressed.buffer,
    compressed.byteOffset,
    compressed.byteLength,
  );
  const table = Number(view.getBigUint64(40, true));
  view.setUint32(table + 5 * 64 + 44, 0, true);
  const result = parse(compressed);
  const defined = result.exports.find(({ name }) => name === "defined");
  if (defined === undefined || !("version" in defined))
    throw new Error("Expected the ELF definition export");
  expect(defined.version).toMatchObject({ index: 2, name: "DEFINED" });
  expect(result.coverage.status).toBe("complete");
  expect(result.issues).toEqual([]);
});

it("keeps requirement names when an empty compressed definition table declares no entries", () => {
  const bytes = elfExportImage({
    bits: 64,
    little: true,
    symbols: [
      { name: "defined", version: 2 },
      { name: "required", version: 3 },
    ],
    versionDefinitions: ["lib.so", "DEFINED"],
    versionRequirements: [{ index: 3, name: "REQUIRED" }],
  });
  const compressed = compressExportSection(bytes, 4);
  const view = new DataView(
    compressed.buffer,
    compressed.byteOffset,
    compressed.byteLength,
  );
  const table = Number(view.getBigUint64(40, true));
  view.setUint32(table + 4 * 64 + 44, 0, true);
  const result = parse(compressed);
  const required = result.exports.find(({ name }) => name === "required");
  if (required === undefined || !("version" in required))
    throw new Error("Expected the ELF requirement export");
  expect(required.version).toMatchObject({ index: 3, name: "REQUIRED" });
  expect(result.issues).toEqual([
    {
      code: "version_unresolved",
      location: "0x1010",
      message:
        "Version index 2, first used by symbol 1, has no unambiguous version name",
    },
  ]);
});

it.each(["requirements", "definitions"] as const)(
  "bounds aliased GNU version %s work and keeps exports with unknown versions",
  (kind) => {
    const bytes = elfAliasedVersionImage(kind, 65_535);
    const decoded = vi.spyOn(nativeExportContracts, "decodeElfExportName");
    try {
      const steps = parseNativeExportsSteps(bytes, artifact);
      let checkpoint = steps.next(),
        yields = 0;
      while (!checkpoint.done) {
        yields++;
        checkpoint = steps.next();
      }
      const result = nativeExportContracts.nativeExportsSchema.parse(
        checkpoint.value,
      );
      expect(yields).toBeGreaterThan(2);
      expect(result.coverage.status).toBe("partial");
      expect(result.exports).toMatchObject([
        { name: "versioned_export", version: { index: 2, name: null } },
      ]);
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "version_unresolved",
            message: expect.stringContaining("traversal work allowance"),
          }),
        ]),
      );
      expect(
        decoded.mock.calls.filter(([name]) => name.length === 65_535),
      ).toHaveLength(1);
    } finally {
      decoded.mockRestore();
    }
  },
);

it("ends an exhausted ELF name cache scope after one diagnostic", () => {
  const suffix = "v".repeat(65_533);
  const requirements = Array.from({ length: 43 }, (_, index) => ({
    index: index + 2,
    name: `${String(index).padStart(2, "0")}${suffix}`,
  }));
  const lastName = requirements.at(-1)!.name;
  const result = parse(
    elfExportImage({
      symbols: [{ name: "kept", version: 2 }],
      versionRequirements: [
        ...requirements,
        { index: 45, name: lastName },
        { index: 46, name: lastName },
      ],
    }),
  );
  expect(result).toMatchObject({
    exports: [{ name: "kept", version: { index: 2, name: null } }],
    coverage: { status: "partial", examined_entries: 1, exports: 1 },
    issues: [
      {
        code: "version_unresolved",
        message: expect.stringContaining(
          "16777216-byte cache allowance (max_text_bytes)",
        ),
      },
      {
        code: "version_unresolved",
        message: expect.stringContaining("Version index 2"),
      },
    ],
  });
});

const peExportNameAcrossSections = (overlapAtRva?: number): Buffer => {
  const bytes = Buffer.concat([
    peExportImage({
      functions: [{ rva: 0x2000 }],
      names: [{ name: "BoundaryName", index: 0 }],
    }),
    Buffer.alloc(overlapAtRva === undefined ? 0x400 : 0x800),
  ]);
  const pe = 128;
  const optional = pe + 24;
  const section = optional + bytes.readUInt16LE(pe + 20);
  const second = section + 40;
  bytes.writeUInt16LE(2, pe + 6);
  bytes.write(".data", second, "ascii");
  bytes.writeUInt32LE(0x400, second + 8);
  bytes.writeUInt32LE(0x1400, second + 12);
  bytes.writeUInt32LE(0x400, second + 16);
  bytes.writeUInt32LE(0x800, second + 20);
  bytes.writeUInt32LE(0x40000040, second + 36);
  bytes.writeUInt32LE(0x13fc, 0x480);
  bytes.write("BoundaryName\0", 0x7fc, "latin1");
  if (overlapAtRva !== undefined) {
    const third = second + 40;
    bytes.writeUInt16LE(3, pe + 6);
    bytes.write(".alias", third, "ascii");
    bytes.writeUInt32LE(0x100, third + 8);
    bytes.writeUInt32LE(overlapAtRva, third + 12);
    bytes.writeUInt32LE(0x100, third + 16);
    bytes.writeUInt32LE(0xc00, third + 20);
    bytes.writeUInt32LE(0x40000040, third + 36);
    bytes.fill(0x41, 0xc00, 0xd00);
  }
  return bytes;
};

const withoutRva = (rows: readonly object[]) =>
  rows.map((row) => {
    const { rva: _rva, ...rest } = row as { readonly rva?: number };
    return rest;
  });

describe("PE export name coverage", () => {
  it.each([
    ["with no conflicting mapping", undefined],
    ["with a conflicting mapping after its NUL", 0x1409],
  ] as const)(
    "reads an export name across adjacent sections %s",
    (_, conflict) => {
      expect(parse(peExportNameAcrossSections(conflict))).toMatchObject({
        exports: [
          {
            name: "BoundaryName",
            ordinal: 1,
            address: "0x180002000",
            forwarder: null,
          },
        ],
        coverage: { status: "complete", examined_entries: 1, exports: 1 },
        issues: [],
      });
    },
  );

  it("rejects conflicting mappings that overlap the export name", () => {
    const result = parse(peExportNameAcrossSections(0x1404));

    expect(result.exports).toEqual([]);
    expect(result.issues).toMatchObject([{ code: "name_unreadable" }]);
    expect(result.coverage.status).toBe("partial");
  });

  it("validates unreadable names on unused slots without retaining exports", () => {
    const result = parse(
      peExportImage({
        functions: [null, { rva: 0x3000 }],
        names: [
          { name: "Unreadable", index: 0 },
          { name: "Unused", index: 0 },
          { name: "Kept", index: 1 },
        ],
        nameRvaOverride: { position: 0, rva: 0x9000 },
      }),
    );

    expect(result.exports.map(({ name }) => name)).toEqual(["Kept"]);
    expect(result.issues).toMatchObject([
      { code: "name_unreadable", location: "0x9000" },
    ]);
    expect(result.coverage).toMatchObject({
      status: "partial",
      examined_entries: 2,
      exports: 1,
    });
  });
});

const peExportDirectorySizeOffset = (bits: 32 | 64): number =>
  152 + (bits === 64 ? 112 : 96) + 4;

it.each([32, 64] as const)(
  "bounds a PE%d forwarder by the directory even when adjacent bytes are readable",
  (bits) => {
    const bytes = peExportImage({
      bits,
      functions: [{ rva: 0x11f5 }, { rva: 0x2000 }],
      names: [{ name: "Kept", index: 1 }],
    });
    bytes.write("DLL.Target\0", 0x5f5, "latin1");
    expect(parse(bytes)).toMatchObject({
      exports: [
        { name: null, ordinal: 1, forwarder: "DLL.Target" },
        { name: "Kept", ordinal: 2 },
      ],
      coverage: { status: "complete", examined_entries: 2, exports: 2 },
      issues: [],
    });

    bytes.writeUInt32LE(0x1ff, peExportDirectorySizeOffset(bits));
    expect(parse(bytes)).toMatchObject({
      exports: [{ name: "Kept", ordinal: 2 }],
      issues: [{ code: "malformed_entry", location: "0x11f5" }],
      coverage: { status: "partial", examined_entries: 2, exports: 1 },
    });
  },
);

it.each([32, 64] as const)(
  "reads the fixed PE%d export table at its RVA whatever the directory Size declares",
  (bits) => {
    const bytes = peExportImage({
      bits,
      functions: [{ rva: 0x2000 }],
      names: [{ name: "Kept", index: 0 }],
    });
    const sizeOffset = peExportDirectorySizeOffset(bits);
    bytes.writeUInt32LE(40, sizeOffset);
    expect(parse(bytes)).toMatchObject({
      export_directory: { size: 40 },
      exports: [{ name: "Kept", ordinal: 1 }],
      coverage: { status: "complete", examined_entries: 1, exports: 1 },
      header_anomalies: [],
    });

    for (const size of [39, 0]) {
      bytes.writeUInt32LE(size, sizeOffset);
      expect(parse(bytes)).toMatchObject({
        export_directory: { size },
        exports: [{ name: "Kept", ordinal: 1, forwarder: null }],
        coverage: { status: "complete", examined_entries: 1, exports: 1 },
        header_anomalies: [
          {
            code: "directory_size_below_structure",
            message: expect.stringContaining("Data directory 0 (export)"),
          },
        ],
      });
    }
  },
);

it("requires the declared section to contain the fixed PE export name ordinal table", () => {
  const bytes = peExportImage({
    functions: [{ rva: 0x2000 }],
    names: [{ name: "One", index: 0 }],
  });
  bytes.writeUInt32LE(0xc1, 152 + 240 + 8);
  expect(refusal(bytes)).toMatchObject({ reason: "unmapped" });
});

describe("PE export directories", () => {
  it.each([
    [28, "AddressOfFunctions"],
    [32, "AddressOfNames"],
    [36, "AddressOfNameOrdinals"],
  ] as const)(
    "refuses a zero RVA at directory offset %i (%s) for a nonempty export table",
    async (offset, field) => {
      for (const bits of [32, 64] as const) {
        const bytes = peExportImage({
          bits,
          functions: [{ rva: 0x2000 }],
          names: [{ name: "Named", index: 0 }],
        });
        bytes.writeUInt32LE(0, 0x400 + offset);
        const error = {
          failure: {
            kind: "malformed",
            format: "pe",
            offset: 0x400 + offset,
            field,
          },
        };
        expect(refusal(bytes)).toMatchObject(error);
        await expect(inspectHandle(bytes)).rejects.toMatchObject(error);
      }
    },
  );

  it("allows zero table RVAs when the corresponding counts are zero", async () => {
    for (const used of [false, true]) {
      const bytes = peExportImage({ functions: used ? [{ rva: 0x2000 }] : [] });
      bytes.fill(0, 0x400 + (used ? 32 : 28), 0x400 + 40);
      const result = parse(bytes);
      expect(result.coverage.status).toBe("complete");
      expect(result.exports).toMatchObject(
        used ? [{ name: null, ordinal: 1 }] : [],
      );
      expect(await inspectHandle(bytes)).toEqual(result);
    }
  });

  it.each([32, 64] as const)(
    "reports named, aliased, ordinal-only and forwarded PE%d exports",
    (bits) => {
      const result = parse(
        peExportImage({
          bits,
          ordinalBase: 5,
          functions: [
            { rva: 0x2000 },
            { rva: 0x2010 },
            null,
            { forwarder: "OTHER.Target" },
          ],
          names: [
            { name: "Alias", index: 0 },
            { name: "Forwarded", index: 3 },
            { name: "Primary", index: 0 },
          ],
        }),
      );
      const base = bits === 64 ? 0x180000000 : 0x10000000;

      expect(result).toMatchObject({
        format: "pe",
        bits,
        export_directory: {
          rva: 0x1000,
          size: 0x200,
          dll_name: "fixture.dll",
          ordinal_base: 5,
        },
        coverage: {
          status: "complete",
          examined_entries: 4,
          exports: 4,
        },
        issues: [],
      });
      expect(withoutRva(result.exports)).toEqual([
        {
          name: "Alias",
          ordinal: 5,
          address: `0x${(base + 0x2000).toString(16)}`,
          forwarder: null,
        },
        {
          name: "Primary",
          ordinal: 5,
          address: `0x${(base + 0x2000).toString(16)}`,
          forwarder: null,
        },
        {
          name: null,
          ordinal: 6,
          address: `0x${(base + 0x2010).toString(16)}`,
          forwarder: null,
        },
        {
          name: "Forwarded",
          ordinal: 8,
          address: null,
          forwarder: "OTHER.Target",
        },
      ]);
    },
  );

  it("counts unreadable and out-of-range names without inventing exports", () => {
    const result = parse(
      peExportImage({
        functions: [{ rva: 0x2000 }, { rva: 0x2010 }],
        names: [
          { name: "Unmapped", index: 0 },
          { name: "Stray", index: 9 },
          { name: "Kept", index: 1 },
        ],
        nameRvaOverride: { position: 0, rva: 0x9000 },
      }),
    );

    expect(result.exports.map(({ name }) => name)).toEqual(["Kept"]);
    expect(result.coverage).toMatchObject({ status: "partial", exports: 1 });
    expect(result.issues.map(({ code }) => code)).toEqual([
      "name_unreadable",
      "malformed_entry",
    ]);
  });

  it("reports an image without an export directory as exporting nothing", () => {
    const result = parse(peExportImage({ exportDirectory: false }));

    expect(result).toMatchObject({
      export_directory: null,
      exports: [],
      coverage: { status: "complete", examined_entries: 0 },
    });
    expect(result.limitations[0]).toContain("declares no export directory");
  });

  it("preserves biased ordinals beyond WORD and DWORD", () => {
    const cases = [
      { ordinalBase: 0x10000, index: 0, ordinal: 0x10000 },
      { ordinalBase: 0xffffffff, index: 0, ordinal: 0xffffffff },
      {
        ordinalBase: 0xffffffff,
        index: 1,
        ordinal: 0x1_0000_0000,
      },
    ];

    for (const { ordinalBase, index, ordinal } of cases) {
      const result = parse(
        peExportImage({
          ordinalBase,
          functions: Array.from({ length: index + 1 }, (_, row) =>
            row === index ? { rva: 0x2000 } : null,
          ),
          names: [{ name: "Named", index }],
        }),
      );
      expect(result.exports).toMatchObject([{ name: "Named", ordinal }]);
    }
  });

  it("ignores a trailing unused slot after the last 16-bit ordinal", () => {
    const result = parse(
      peExportImage({
        ordinalBase: 0xffff,
        functions: [{ rva: 0x2000 }, null],
        names: [{ name: "Kept", index: 0 }],
      }),
    );

    expect(result).toMatchObject({
      coverage: { status: "complete", examined_entries: 2, exports: 1 },
      issues: [],
      exports: [{ name: "Kept", ordinal: 0xffff }],
    });
  });

  it("refuses an export table above the inventory allowance as an entry count", () => {
    const cause = refusal(
      peExportImage({ functions: [], declaredFunctions: 0x40001 }),
    );
    expect(cause).toMatchObject({
      failure: {
        kind: "limit",
        limit: {
          name: "rows",
          maximum: nativeExportContracts.DEFAULT_NATIVE_EXPORT_ROWS,
        },
      },
      boundary: "structure",
      maximum_bytes: nativeExportContracts.DEFAULT_NATIVE_EXPORT_ROWS,
      message: expect.stringContaining("above max_entries (262144)"),
    });
  });
});

describe("ELF dynamic symbol exports", () => {
  const symbols = [
    { name: "plain_fn" },
    { name: "versioned_fn", version: 2 },
    { name: "old_fn", version: 0x8003 },
    { name: "weak_obj", binding: 2, type: 1 },
    { name: "ifunc_sym", type: 10 },
    { name: "protected_fn", visibility: 3 },
    { name: "hidden_fn", visibility: 2 },
    { name: "undefined_fn", section: 0 },
    { name: "local_fn", binding: 0 },
    { name: "local_version_fn", binding: 0, version: 0 },
    { name: "unversioned_fn", version: 0 },
  ];

  it("lists defined default and protected globals with their versions", () => {
    const result = parse(
      elfExportImage({
        symbols,
        versionDefinitions: ["libfixture.so", "VER_1", "VER_0"],
      }),
    );

    expect(result).toMatchObject({
      format: "elf",
      bits: 64,
      byte_order: "little",
      architecture: "amd64",
      coverage: { status: "complete", examined_entries: 11, exports: 7 },
      issues: [],
    });
    expect(
      result.format === "elf" &&
        result.exports.map(({ name, type, binding, visibility, version }) => ({
          name,
          type,
          binding,
          visibility,
          version,
        })),
    ).toEqual([
      {
        name: "plain_fn",
        type: "function",
        binding: "global",
        visibility: "default",
        version: null,
      },
      {
        name: "versioned_fn",
        type: "function",
        binding: "global",
        visibility: "default",
        version: {
          index: 2,
          name: "VER_1",
          name_bytes_base64: null,
          name_utf8_decodable: true,
          hidden: false,
        },
      },
      {
        name: "old_fn",
        type: "function",
        binding: "global",
        visibility: "default",
        version: {
          index: 3,
          name: "VER_0",
          name_bytes_base64: null,
          name_utf8_decodable: true,
          hidden: true,
        },
      },
      {
        name: "weak_obj",
        type: "object",
        binding: "weak",
        visibility: "default",
        version: null,
      },
      {
        name: "ifunc_sym",
        type: "ifunc",
        binding: "global",
        visibility: "default",
        version: null,
      },
      {
        name: "protected_fn",
        type: "function",
        binding: "global",
        visibility: "protected",
        version: null,
      },
      {
        name: "unversioned_fn",
        type: "function",
        binding: "global",
        visibility: "default",
        version: null,
      },
    ]);
  });

  it("reads a big-endian ELF32 table", () => {
    const result = parse(
      elfExportImage({
        bits: 32,
        little: false,
        machine: 20,
        symbols: [{ name: "be_fn", value: 0x10000n, size: 8n }],
      }),
    );

    expect(result).toMatchObject({
      bits: 32,
      byte_order: "big",
      architecture: "ppc",
      exports: [{ name: "be_fn", value: "0x10000", size: "8" }],
    });
  });

  it("keeps the ppc64 reader name for EM_PPC64", () => {
    const result = parse(
      elfExportImage({
        bits: 64,
        little: true,
        machine: 21,
        symbols: [{ name: "le_fn", value: 0x10000n, size: 8n }],
      }),
    );

    expect(result).toMatchObject({
      bits: 64,
      byte_order: "little",
      architecture: "ppc64",
      exports: [{ name: "le_fn", value: "0x10000", size: "8" }],
    });
  });
});

describe("ELF version index 0 unversioned exports", () => {
  it("retains defined global and weak symbols with GNU version index 0 as unversioned exports", () => {
    const bytes = elfExportImage({
      symbols: [
        { name: "global_symbol", version: 0 },
        { name: "weak_symbol", binding: 2, version: 0 },
        { name: "plain_symbol", version: 1 },
        { name: "hidden_symbol", visibility: 2, version: 0 },
        { name: "undefined_symbol", section: 0, version: 0 },
        { name: "local_symbol", binding: 0, version: 0 },
      ],
    });
    const result = parse(bytes);
    expect(result).toMatchObject({
      format: "elf",
      coverage: { status: "complete", examined_entries: 6, exports: 3 },
      issues: [],
    });
    expect(
      result.format === "elf" &&
        result.exports.map(({ name, binding, version }) => ({
          name,
          binding,
          version,
        })),
    ).toEqual([
      { name: "global_symbol", binding: "global", version: null },
      { name: "weak_symbol", binding: "weak", version: null },
      { name: "plain_symbol", binding: "global", version: null },
    ]);
  });
});

describe("ELF export evidence without visibility", () => {
  it("refuses an ELF export row without visibility", () => {
    const withoutVisibility = {
      artifact,
      format: "elf" as const,
      architecture: "amd64",
      bits: 64 as const,
      byte_order: "little" as const,
      exports: [
        {
          name: "legacy_fn",
          name_bytes_base64: null,
          name_utf8_decodable: true,
          value: "0x1000",
          size: "16",
          type: "function" as const,
          binding: "global" as const,
          version: null,
        },
      ],
      coverage: {
        status: "complete" as const,
        reason: null,
        examined_entries: 1,
        exports: 1,
      },
      issues: [],
      limitations: [],
    };
    const parsed =
      nativeExportContracts.nativeExportsSchema.safeParse(withoutVisibility);
    expect(parsed.error?.issues[0]?.path).toEqual(["exports", 0, "visibility"]);
  });
});

describe("ELF export version and name coverage", () => {
  it("marks versions unknown when the version table does not fit", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "a" }, { name: "b", version: 2 }],
        versionDefinitions: ["lib.so", "V1"],
        truncatedVersions: true,
      }),
    );

    expect(
      result.format === "elf" && result.exports.map(({ version }) => version),
    ).toEqual(["unknown", "unknown"]);
    expect(result.exports.map(({ name }) => name)).toEqual(["a", "b"]);
    expect(result.coverage).toMatchObject({
      status: "partial",
      examined_entries: 2,
      exports: 2,
      reason: expect.stringMatching(
        /1 export table issue.*reported rows or metadata/iu,
      ),
    });
    expect(result.issues).toMatchObject([{ code: "version_unresolved" }]);
  });

  it("reports one issue per undefined version index", () => {
    const result = parse(
      elfExportImage({
        symbols: [
          { name: "a", version: 7 },
          { name: "b", version: 7 },
        ],
        versionDefinitions: ["lib.so"],
      }),
    );

    expect(
      result.format === "elf" && result.exports.map(({ version }) => version),
    ).toEqual([
      {
        index: 7,
        name: null,
        name_bytes_base64: null,
        name_utf8_decodable: null,
        hidden: false,
      },
      {
        index: 7,
        name: null,
        name_bytes_base64: null,
        name_utf8_decodable: null,
        hidden: false,
      },
    ]);
    expect(result.issues).toHaveLength(1);
  });

  it("counts a symbol whose name is outside the string table", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "kept" }, { name: "lost", nameOffset: 0x7000 }],
      }),
    );

    expect(result.exports.map(({ name }) => name)).toEqual(["kept"]);
    expect(result.issues).toMatchObject([{ code: "name_unreadable" }]);
    expect(result.coverage.status).toBe("partial");
  });

  it("keeps unrelated exports when a symbol name exceeds the string scan allowance", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "kept" }, { name: "k".repeat(65_536) }],
      }),
    );
    expect(result.exports.map(({ name }) => name)).toEqual(["kept"]);
    expect(result.issues).toMatchObject([{ code: "name_unreadable" }]);
    expect(result.coverage.status).toBe("partial");
  });

  it("separates an examined empty symbol table from unavailable symbol declarations", () => {
    expect(parse(elfExportImage({ symbols: [] }))).toMatchObject({
      exports: [],
      coverage: { status: "complete" },
    });
    expect(
      parse(elfExportImage({ symbols: [], dynamicSymbols: false })),
    ).toMatchObject({ exports: [], coverage: { status: "complete" } });
    for (const bytes of [
      elfExportImage({ symbols: [], sectionHeaders: false }),
      elfExportImage({
        symbols: [],
        dynamicSymbols: false,
        dynamicSegment: true,
      }),
    ])
      expect(parse(bytes)).toMatchObject({
        exports: [],
        coverage: {
          status: "unsupported",
          reason: expect.stringContaining("dynamic segment"),
          examined_entries: 0,
        },
      });
  });
});

it.each(["definition", "requirement", "definition auxiliary"] as const)(
  "keeps an unreadable version %s name unknown and reads the following name",
  (kind) => {
    const longName = "v".repeat(65_536);
    const prior = { index: 2, name: "PRIOR" };
    const bytes = elfExportImage({
      symbols: [
        { name: "limited", version: 2 },
        { name: "sibling", version: 3 },
      ],
      ...(kind === "requirement"
        ? {
            versionRequirements: [
              prior,
              { index: 2, name: longName },
              { index: 3, name: "KNOWN" },
            ],
          }
        : {
            versionRequirements: [prior],
            versionDefinitions: ["base", longName, "KNOWN"],
          }),
    });
    if (kind === "definition auxiliary") {
      const sections = Number(bytes.readBigUInt64LE(40));
      const definitions = Number(bytes.readBigUInt64LE(sections + 4 * 64 + 24));
      bytes.writeUInt32LE(0, definitions + 28 + 12);
    }
    const issue =
      kind === "definition auxiliary"
        ? "name entry leaves its section"
        : "65536-byte read allowance";
    expect(parse(bytes)).toMatchObject({
      exports: [
        { name: "limited", version: { index: 2, name: null } },
        { name: "sibling", version: { index: 3, name: "KNOWN" } },
      ],
      coverage: { status: "partial", examined_entries: 2, exports: 2 },
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: "version_unresolved",
          message: expect.stringContaining(issue),
        }),
      ]),
    });
  },
);

describe("ELF version requirements", () => {
  it("resolves defined copy-relocated symbols through version requirements", () => {
    const result = parse(
      elfExportImage({
        symbols: [
          { name: "stdout", type: 1, value: 0x28268n, version: 3 },
          { name: "stderr", type: 1, value: 0x282a0n, version: 0x8003 },
        ],
        versionRequirements: [{ index: 3, name: "GLIBC_2.2.5" }],
      }),
    );

    expect(result).toMatchObject({
      coverage: { status: "complete", exports: 2 },
      issues: [],
      exports: [
        {
          name: "stdout",
          value: "0x28268",
          version: { index: 3, name: "GLIBC_2.2.5", hidden: false },
        },
        {
          name: "stderr",
          value: "0x282a0",
          version: { index: 3, name: "GLIBC_2.2.5", hidden: true },
        },
      ],
    });
  });

  it("keeps a competing requirement name unknown when definitions cannot be read", () => {
    const image = (truncatedVersionDefinitions = false) =>
      elfExportImage({
        symbols: [
          { name: "ambiguous", version: 0x8002 },
          { name: "required", version: 4 },
        ],
        versionDefinitions: ["libfixture.so", "DEFINITION"],
        versionRequirements: [
          { index: 2, name: "REQUIREMENT" },
          { index: 4, name: "INDEPENDENT" },
        ],
        truncatedVersionDefinitions,
      });
    const valid = image();
    expect(parse(valid)).toMatchObject({
      exports: [
        {
          name: "ambiguous",
          version: { index: 2, name: "DEFINITION", hidden: true },
        },
        { name: "required", version: { index: 4, name: "INDEPENDENT" } },
      ],
      coverage: { status: "complete", examined_entries: 2, exports: 2 },
      issues: [],
    });

    for (const [bytes, issue] of [
      [compressExportSection(valid, 4), "SHF_COMPRESSED"],
      [image(true), "chain ends before its declared count"],
    ] as const) {
      expect(parse(bytes)).toMatchObject({
        exports: [
          {
            name: "ambiguous",
            version: {
              index: 2,
              name: null,
              name_bytes_base64: null,
              name_utf8_decodable: null,
              hidden: true,
            },
          },
          { name: "required", version: { index: 4, name: null } },
        ],
        coverage: { status: "partial", examined_entries: 2, exports: 2 },
        issues: expect.arrayContaining([
          expect.objectContaining({
            code: "version_unresolved",
            message: expect.stringContaining(issue),
          }),
        ]),
      });
    }
  });

  it("keeps an independent definition when version requirements end early", () => {
    const prefixName = "p".repeat(65_534);
    const definition = "d".repeat(1024);
    const tailIndex = 259;
    const result = parse(
      elfExportImage({
        symbols: [
          { name: "from_prefix", version: 3 },
          { name: "from_tail", version: tailIndex },
          { name: "defined", version: 2 },
        ],
        versionDefinitions: ["libfixture.so", definition],
        versionRequirements: [
          ...Array.from({ length: 256 }, (_, index) => ({
            index: index + 3,
            name: prefixName,
          })),
          { index: tailIndex, name: "TAIL" },
        ],
        truncatedVersionRequirements: true,
      }),
    );

    expect(result).toMatchObject({
      exports: [
        { name: "from_prefix", version: { index: 3, name: null } },
        { name: "from_tail", version: { index: tailIndex, name: null } },
        { name: "defined", version: { index: 2, name: definition } },
      ],
      coverage: { status: "partial", examined_entries: 3, exports: 3 },
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: "version_unresolved",
          message: expect.stringContaining(
            "auxiliary chain leaves its section",
          ),
        }),
      ]),
    });
  });
});

describe("export inventory review regressions", () => {
  it("reads an export directory stored in the PE headers", () => {
    const result = parse(
      peExportImage({
        inHeaders: true,
        functions: [{ rva: 0x2000 }, { forwarder: "OTHER.Target" }],
        names: [
          { name: "HeaderExport", index: 0 },
          { name: "HeaderForward", index: 1 },
        ],
      }),
    );

    expect(result).toMatchObject({
      export_directory: { rva: 0x200, dll_name: "fixture.dll" },
      coverage: { status: "complete", exports: 2 },
    });
    expect(result.exports.map(({ name }) => name)).toEqual([
      "HeaderExport",
      "HeaderForward",
    ]);
  });

  it("bounds retained name text before storing rows", () => {
    const long = "n".repeat(60000);
    const bytes = elfExportImage({
      symbols: Array.from({ length: 300 }, () => ({ name: long })),
    });

    expect(bytes.length).toBeLessThan(100_000);
    const cause = refusal(bytes);
    expect(cause).toMatchObject({
      failure: {
        kind: "limit",
        limit: { name: "retained_text", maximum: 16_777_216 },
      },
      boundary: "structure",
      maximum_bytes: 16_777_216,
      message: expect.stringContaining("exceed max_text_bytes (16777216)"),
    });
  });

  it("keeps exports when the version table lies outside the file", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "a" }, { name: "b", version: 2 }],
        versionDefinitions: ["lib.so", "V1"],
        versionsOutsideFile: true,
      }),
    );

    expect(
      result.format === "elf" && result.exports.map(({ version }) => version),
    ).toEqual(["unknown", "unknown"]);
    expect(result.coverage.status).toBe("partial");
  });

  it("reports an empty version name as unresolved", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "a", version: 2 }],
        versionDefinitions: ["lib.so", ""],
      }),
    );

    expect(
      result.format === "elf" && result.exports.map(({ version }) => version),
    ).toEqual([
      {
        index: 2,
        name: null,
        name_bytes_base64: null,
        name_utf8_decodable: null,
        hidden: false,
      },
    ]);
    expect(result.issues).toMatchObject([{ code: "version_unresolved" }]);
    expect(result.exports.map(({ name }) => name)).toEqual(["a"]);
    expect(result.coverage).toMatchObject({
      status: "partial",
      examined_entries: 1,
      exports: 1,
      reason: expect.stringMatching(
        /1 export table issue.*reported rows or metadata/iu,
      ),
    });
  });

  it("rejects a dynamic symbol table without its null entry", () => {
    expect(() =>
      parseNativeExports(
        elfExportImage({ symbols: [], emptyDynamicSymbols: true }),
        artifact,
      ),
    ).toThrow(BinaryFormatFailure);
  });
});

const NULL_SYMBOL_OFFSET = 0x100;

const writeNullSymbolName = (
  bytes: Buffer,
  nameOffset: number,
  little: boolean,
): void => {
  if (little) bytes.writeUInt32LE(nameOffset, NULL_SYMBOL_OFFSET);
  else bytes.writeUInt32BE(nameOffset, NULL_SYMBOL_OFFSET);
};

const nullSymbolNameNote = (nameOffset: number) =>
  expect.stringMatching(
    new RegExp(`symbol 0\\b.*0x100\\b.*0x${nameOffset.toString(16)}\\b`, "su"),
  );

const singleExportImage = (bits: 32 | 64, little: boolean) =>
  elfExportImage({ bits, little, symbols: [{ name: "kept_export" }] });

describe("ELF dynamic symbol null entry", () => {
  it.each([32, 64] as const)(
    "rejects an ELF%s null symbol with a nonzero field other than st_name",
    (bits) => {
      for (const little of [true, false]) {
        const width = bits === 64 ? 24 : 16;
        for (let byte = 4; byte < width; byte++) {
          const bytes = singleExportImage(bits, little);
          bytes[NULL_SYMBOL_OFFSET + byte] = 1;
          expect(() => parseNativeExports(bytes, artifact)).toThrow(
            BinaryFormatFailure,
          );
        }
        const named = singleExportImage(bits, little);
        writeNullSymbolName(named, 0x956, little);
        named[NULL_SYMBOL_OFFSET + (bits === 64 ? 4 : 12)] = 0x12;
        expect(() => parseNativeExports(named, artifact)).toThrow(
          expect.objectContaining({
            name: "BinaryFormatFailure",
            message: "ELF dynamic symbol table null entry has nonzero fields",
          }),
        );
      }
    },
  );

  it.each([32, 64] as const)(
    "records a nonzero st_name on an otherwise undefined ELF%s symbol",
    (bits) => {
      for (const little of [true, false]) {
        const clean = parse(singleExportImage(bits, little));
        expect(clean.exports.map(({ name }) => name)).toEqual(["kept_export"]);
        expect(clean.limitations.join("\n")).not.toContain("st_name");
        for (const nameOffset of [0x956, 1]) {
          const bytes = singleExportImage(bits, little);
          writeNullSymbolName(bytes, nameOffset, little);
          const result = parse(bytes);
          expect(result.exports.map(({ name }) => name)).toEqual([
            "kept_export",
          ]);
          expect(result.issues).toEqual([]);
          expect(result.coverage).toEqual({
            status: "complete",
            reason: null,
            examined_entries: 1,
            exports: 1,
          });
          expect(result.limitations).toEqual([
            ...clean.limitations,
            nullSymbolNameNote(nameOffset),
          ]);
        }
      }
    },
  );
});

describe("ELF symbol-name text", () => {
  it.each([65535, 65536])(
    "keeps the ELF export name scan bounded when its NUL follows %i bytes",
    (length) => {
      const name = "n".repeat(length);
      const result = parse(elfExportImage({ symbols: [{ name }] }));
      if (result.format !== "elf") throw new TypeError("expected ELF result");
      expect(result.exports.map((entry) => entry.name)).toEqual(
        length === 65535 ? [name] : [],
      );
      if (length === 65536) {
        expect(result.coverage.status).toBe("partial");
        expect(result.issues).toContainEqual(
          expect.objectContaining({
            code: "name_unreadable",
            message: expect.stringContaining("65536-byte read allowance"),
          }),
        );
      }
    },
  );

  it("decodes UTF-8 names and retains exact bytes", () => {
    const result = parse(elfExportImage({ symbols: [{ name: "cafÃ©" }] }));
    expect(result.format).toBe("elf");
    if (result.format !== "elf") throw new TypeError("expected ELF result");
    expect(result.exports[0]).toMatchObject({
      name: "café",
      name_bytes_base64: "Y2Fmw6k=",
      name_utf8_decodable: true,
    });
  });

  it("retains invalid UTF-8 bytes without replacement", () => {
    const result = parse(elfExportImage({ symbols: [{ name: "\u00ff" }] }));
    expect(result.format).toBe("elf");
    if (result.format !== "elf") throw new TypeError("expected ELF result");
    expect(result.exports[0]).toMatchObject({
      name: "ÿ",
      name_bytes_base64: "/w==",
      name_utf8_decodable: false,
    });
  });

  it.each([
    {
      source: "definition",
      result: () =>
        parse(
          elfExportImage({
            symbols: [{ name: "defined", version: 2 }],
            versionDefinitions: ["libfixture.so", "libcafÃ©.so"],
          }),
        ),
      versionIndex: 2,
    },
    {
      source: "requirement",
      result: () =>
        parse(
          elfExportImage({
            symbols: [{ name: "required", version: 3 }],
            versionRequirements: [{ index: 3, name: "libcafÃ©.so" }],
          }),
        ),
      versionIndex: 3,
    },
  ])(
    "decodes UTF-8 version names from the $source table",
    ({ result, versionIndex }) => {
      const parsed = result();
      expect(parsed.format).toBe("elf");
      if (parsed.format !== "elf") throw new TypeError("expected ELF result");
      expect(parsed.exports[0]?.version).toEqual({
        index: versionIndex,
        name: "libcafé.so",
        name_bytes_base64: "bGliY2Fmw6kuc28=",
        name_utf8_decodable: true,
        hidden: false,
      });
      expect(parsed.issues).toEqual([]);
      expect(parsed.coverage.status).toBe("complete");
    },
  );

  it("retains invalid UTF-8 version-name bytes with a byte-preserving display", () => {
    const result = parse(
      elfExportImage({
        symbols: [{ name: "defined", version: 2 }],
        versionDefinitions: ["libfixture.so", "\u00ff"],
      }),
    );
    expect(result.format).toBe("elf");
    if (result.format !== "elf") throw new TypeError("expected ELF result");
    expect(result.exports[0]?.version).toEqual({
      index: 2,
      name: "ÿ",
      name_bytes_base64: "/w==",
      name_utf8_decodable: false,
      hidden: false,
    });
  });
});

it("refuses formats other than PE and ELF", () => {
  const macho = Buffer.alloc(64);
  macho.writeUInt32LE(0xfeedfacf, 0);
  expect(() => parseNativeExports(macho, artifact)).toThrow(
    BinaryFormatFailure,
  );
});

it.each(
  ([32, 64] as const).flatMap((bits) =>
    [false, true].map((little) => ({ bits, little })),
  ),
)(
  "keeps definition names and complete coverage when empty requirements are compressed (ELF$bits, little $little)",
  ({ bits, little }) => {
    const bytes = elfExportImage({
      bits,
      little,
      symbols: [{ name: "versioned", version: 2 }],
      versionDefinitions: ["libfixture.so", "DEFINED"],
    });
    const expected = parse(bytes);
    expect(expected).toMatchObject({
      exports: [{ name: "versioned", version: { index: 2, name: "DEFINED" } }],
      coverage: { status: "complete" },
      issues: [],
    });
    expect(parse(compressExportSection(bytes, 5))).toEqual(expected);
  },
);

describe("ELF sections of a once-only type", () => {
  const SHT_DYNSYM = 11;
  const SHT_GNU_VERDEF = 0x6ffffffd;
  const SHT_GNU_VERNEED = 0x6ffffffe;
  const SHT_GNU_VERSYM = 0x6fffffff;
  const retype = (
    bytes: Buffer,
    from: number,
    to: number,
    link?: number,
  ): Buffer => {
    const copy = Buffer.from(bytes);
    const offset = Number(copy.readBigUInt64LE(0x28));
    const width = copy.readUInt16LE(0x3a);
    const count = copy.readUInt16LE(0x3c);
    for (let index = 0; index < count; index++) {
      const at = offset + index * width;
      if (copy.readUInt32LE(at + 4) !== from) continue;
      copy.writeUInt32LE(to, at + 4);
      if (link !== undefined) copy.writeUInt32LE(link, at + 40);
      return copy;
    }
    throw new Error(`No section of type ${String(from)}`);
  };
  const symbols = [{ name: "stdout", type: 1, value: 0x28268n, version: 3 }];
  const required = () =>
    elfExportImage({
      symbols,
      versionRequirements: [{ index: 3, name: "GLIBC_2.2.5" }],
    });

  it("refuses an image that declares two dynamic symbol tables", () => {
    expect(
      refusal(retype(required(), SHT_GNU_VERSYM, SHT_DYNSYM)),
    ).toMatchObject({
      kind: "malformed",
      message: "ELF image has more than one SHT_DYNSYM",
    });
  });

  it("keeps exports but names no requirement when two requirement tables are declared", () => {
    const result = parse(retype(required(), SHT_GNU_VERDEF, SHT_GNU_VERNEED));
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "version_unresolved",
        message:
          "Version requirements: the ELF declares 2 sections of this type, so none was read",
      }),
    );
    expect(result.exports).toHaveLength(1);
    expect(result.exports[0]).toMatchObject({ name: "stdout" });
    expect(JSON.stringify(result.exports[0])).not.toContain("GLIBC_2.2.5");
  });

  it("names no version when two definition tables are declared", () => {
    const result = parse(
      retype(
        elfExportImage({ symbols, versionDefinitions: ["lib", "V1", "V2"] }),
        SHT_GNU_VERNEED,
        SHT_GNU_VERDEF,
      ),
    );
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "version_unresolved",
        message:
          "Version definitions: the ELF declares 2 sections of this type, so none was read",
      }),
    );
    expect(result.exports).toHaveLength(1);
    expect(JSON.stringify(result.exports[0])).not.toMatch(/"V[12]"/u);
  });

  it("marks versions unknown when two version tables link to .dynsym", () => {
    const result = parse(retype(required(), SHT_GNU_VERDEF, SHT_GNU_VERSYM, 1));
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "version_unresolved",
        message: "2 symbol version tables link to the dynamic symbol table",
      }),
    );
    expect(result.exports).toEqual([
      expect.objectContaining({ name: "stdout", version: "unknown" }),
    ]);
  });
});

describe("positional native export parser", () => {
  it("reads the shared ELF symbol and version string table once", async () => {
    const bytes = elfExportImage({
      symbols: [
        { name: "defined", version: 2 },
        { name: "copied", version: 3 },
      ],
      versionDefinitions: ["BASE", "LOCAL_1"],
      versionRequirements: [{ index: 3, name: "EXTERNAL_1" }],
    });
    const dynstr = Number(bytes.readBigUInt64LE(40)) + 2 * 64;
    const offset = Number(bytes.readBigUInt64LE(dynstr + 24));
    const length = Number(bytes.readBigUInt64LE(dynstr + 32));
    const readRange = vi.fn(async (start: number, size: number) =>
      Buffer.from(bytes.subarray(start, start + size)),
    );
    const result = await inspectHandle(bytes, readRange);
    expect(result).toEqual(parse(bytes));
    expect(result.exports).toMatchObject([
      { name: "defined", version: { name: "LOCAL_1" } },
      { name: "copied", version: { name: "EXTERNAL_1" } },
    ]);
    expect(
      readRange.mock.calls.filter(
        ([start, size]) => start === offset && size === length,
      ),
    ).toHaveLength(1);
  });

  it("keeps equal-sized ELF version string tables distinct", async () => {
    const original = elfExportImage({
      symbols: [
        { name: "defined", version: 2 },
        { name: "copied", version: 3 },
      ],
      versionDefinitions: ["BASE", "ORIGINAL"],
      versionRequirements: [{ index: 3, name: "ORIGINAL" }],
    });
    const table = Number(original.readBigUInt64LE(40));
    const count = original.readUInt16LE(60);
    const dynstr = table + 2 * 64;
    const offset = Number(original.readBigUInt64LE(dynstr + 24));
    const length = Number(original.readBigUInt64LE(dynstr + 32));
    const copies = Buffer.alloc(length);
    original.copy(copies, 0, offset, offset + length);
    copies.write("DISTINCT", copies.indexOf("ORIGINAL"), "latin1");
    const bytes = Buffer.concat([
      original,
      original.subarray(dynstr, dynstr + 64),
      copies,
    ]);
    bytes.writeUInt16LE(count + 1, 60);
    bytes.writeUInt32LE(count, table + 4 * 64 + 40);
    bytes.writeBigUInt64LE(
      BigInt(original.length + 64),
      table + count * 64 + 24,
    );
    const result = await inspectHandle(bytes, async (start, size) => {
      const destination = Buffer.alloc(size);
      bytes.copy(destination, 0, start, start + size);
      return destination;
    });
    expect(result.exports).toMatchObject([
      { name: "defined", version: { name: "DISTINCT" } },
      { name: "copied", version: { name: "ORIGINAL" } },
    ]);
    expect(result.issues).toEqual([]);
  });

  it.each([
    { bits: 32, little: false },
    { bits: 64, little: true },
  ] as const)(
    "reports remaining bytes in short ELF$bits export records",
    async ({ bits, little }) => {
      const bytes = elfDynamicExportsImage({ bits, little, hash: "sysv" });
      const complete = await inspectHandle(bytes);
      expect(complete.coverage).toMatchObject({
        status: "complete",
        exports: 2,
      });
      const symbolBytes = bits === 64 ? 24 : 16;
      const dynamicBytes = bits === 64 ? 16 : 8;
      for (const [table, skip, requiredBytes] of [
        [0x400, dynamicBytes, dynamicBytes],
        [0x200, 0, symbolBytes],
        [0x200, symbolBytes, symbolBytes],
      ] as const) {
        const availableBytes = requiredBytes - 1;
        await expect(
          inspectHandle(bytes, async (offset, length) => {
            const size =
              offset === table
                ? Math.min(length, skip + availableBytes)
                : length;
            return bytes.subarray(offset, offset + size);
          }),
        ).rejects.toMatchObject({
          failure: {
            kind: "truncated",
            extent: { availableBytes, requiredBytes },
          },
        });
      }
    },
  );

  it.each([
    ["sysv", 0x300, 8],
    ["gnu", 0x340, 16],
  ] as const)(
    "preserves a physical %s header read failure",
    async (hash, header, headerBytes) => {
      const bytes = elfDynamicExportsImage({ hash });
      const failure = Object.assign(new Error("read failed"), { code: "EIO" });
      await expect(
        inspectHandle(bytes, async (start, size) => {
          if (start === header && size === headerBytes) throw failure;
          return bytes.subarray(start, start + size);
        }),
      ).rejects.toBe(failure);
    },
  );

  it("serves nearby short PE names from a bounded window", async () => {
    const image = peExportImage({
      functions: [{ rva: 0x3000 }, { rva: 0x3100 }],
      names: [
        { name: "first", index: 0 },
        { name: "second", index: 1 },
      ],
    });
    const bytes = Buffer.concat([image, Buffer.alloc(8192)]);
    const sectionHeader = 152 + 240;
    const rawStart = bytes.readUInt32LE(sectionHeader + 20);
    bytes.writeUInt32LE(bytes.length - rawStart, sectionHeader + 8);
    bytes.writeUInt32LE(bytes.length - rawStart, sectionHeader + 16);
    const readRange = vi.fn(async (start: number, size: number) =>
      bytes.subarray(start, start + size),
    );
    expect(await inspectHandle(bytes, readRange)).toEqual(parse(bytes));
    expect(
      readRange.mock.calls
        .filter(([, size]) => size >= 4096)
        .map(([, size]) => size),
    ).toEqual([4096]);
  });
});

it("reports each PE export's stored RVA, including a forwarder's string RVA", () => {
  const result = parseNativeExports(
    peExportImage({
      ordinalBase: 5,
      functions: [
        { rva: 0x2000 },
        { rva: 0x2010 },
        null,
        { forwarder: "OTHER.Target" },
      ],
      names: [
        { name: "Primary", index: 0 },
        { name: "Forwarded", index: 3 },
      ],
    }),
    artifact,
  );
  if (result.format !== "pe") throw new Error("Expected PE exports");
  expect(result.exports.map(({ name, rva }) => [name, rva])).toEqual([
    ["Primary", 0x2000],
    [null, 0x2010],
    ["Forwarded", 0x1100],
  ]);
});

it.each([32, 64] as const)(
  "reports a zero PE%d export DLL name RVA instead of reading the image headers",
  (bits) => {
    const bytes = peExportImage({
      bits,
      functions: [{ rva: 0x2000 }],
      names: [{ name: "Kept", index: 0 }],
    });
    bytes[2] = 0x90;
    bytes.writeUInt32LE(0, 0x400 + 12);
    const result = parse(bytes);
    if (result.format !== "pe") throw new Error("Expected PE exports");
    expect(result.export_directory?.dll_name).toBeNull();
    expect(result.exports).toMatchObject([{ name: "Kept", ordinal: 1 }]);
    expect(result.issues).toEqual([
      {
        code: "malformed_entry",
        location: "0x1000",
        message:
          "Export directory DLL name RVA is zero; the DLL name is unknown",
      },
    ]);
    expect(result.coverage.status).toBe("partial");
  },
);

it.each([32, 64] as const)(
  "keeps aliases without reading zero PE%d name pointers as header strings",
  async (bits) => {
    const bytes = peExportImage({
      bits,
      inHeaders: true,
      functions: [{ rva: 0x2000 }, { rva: 0x2400 }],
      names: [
        { name: "Alias", index: 0 },
        { name: "Missing", index: 0 },
      ],
      nameRvaOverride: { position: 1, rva: 0 },
    });
    const result = parse(bytes);
    expect(result.exports).toMatchObject([
      { name: "Alias", ordinal: 1 },
      { name: null, ordinal: 2 },
    ]);
    expect(result.issues).toMatchObject([
      { code: "malformed_entry", location: "0x284" },
    ]);
    expect(result.coverage.status).toBe("partial");
    const file = await inspectHandle(bytes);
    expect(file).toEqual(result);
  },
);

it("distinguishes a PE export text limit from an unreadable name", async () => {
  const bytes = peExportImage({
    bits: 64,
    functions: [{ rva: 0x2000 }],
    names: [{ name: "Valid", index: 0 }],
  });
  const budgets = { ...DEFAULT_NATIVE_EXPORT_BUDGETS, textBytes: 4 };
  const failure = {
    failure: { kind: "limit", limit: { name: "retained_text", maximum: 4 } },
  };
  expect(refusal(bytes, budgets)).toMatchObject(failure);
  await expect(inspectHandle(bytes, undefined, budgets)).rejects.toMatchObject(
    failure,
  );
  expect(
    parseNativeExports(bytes, artifact, { ...budgets, textBytes: 5 }).exports,
  ).toMatchObject([{ name: "Valid" }]);
});

it.each([24n, 24n << 50n])(
  "keeps exact bounds for a dynamic symbol table declaring %s bytes",
  async (size) => {
    const bytes = elfExportImage({ symbols: [{ name: "exported" }] });
    const section = Number(bytes.readBigUInt64LE(40)) + 64;
    const offset = bytes.length - 16;
    bytes.writeBigUInt64LE(BigInt(offset), section + 24);
    bytes.writeBigUInt64LE(size, section + 32);
    const failure = {
      kind: "truncated",
      format: "elf",
      field: "ELF dynamic symbols",
      offset,
      detail: "ELF dynamic symbols range is outside the file",
      ...(size === 24n
        ? { extent: { availableBytes: 16, requiredBytes: 24 } }
        : {}),
    };
    expect(refusal(bytes)).toEqual(expect.objectContaining({ failure }));
    await expect(inspectHandle(bytes)).rejects.toEqual(
      expect.objectContaining({ failure }),
    );
  },
);
