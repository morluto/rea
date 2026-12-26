import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scheduler } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisTargetFailureError,
  AnalysisResourceConstraintError,
} from "../../domain/analysisErrorCore.js";
import { readMachoImageFromReader } from "../../domain/apple/machoImage.js";
import {
  BinaryResourceFailure,
  DEFAULT_NATIVE_STRUCTURE_BYTES,
} from "../../domain/binaryContainer.js";
import {
  MAX_DWARF_DECOMPRESSED_SECTION_BYTES,
  inspectDwarfUnitsInputSchema,
} from "../../domain/native/dwarfUnits.js";
import {
  CPU_ARM64,
  CPU_X86_64,
  universalMacho,
} from "../../../tests/fixtures/universalMacho.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { DwarfUnitsProvider } from "./DwarfUnitsProvider.js";
import {
  DwarfSectionAllowanceFailure,
  locateDwarfSectionsFromHandle,
} from "./DwarfSections.js";
import {
  compileUnitAbbrev,
  compileUnit,
  decompressionBombBody,
  elfCompressedBody,
  elfDebugImage,
  elfImage,
  frameUnit,
  gnuZdebugBody,
  macho64,
  namedUnit,
  peImage,
  strxBeforeBase,
} from "./DwarfUnits.fixture.js";
import { bufferByteSource } from "../../domain/byteSource.js";

const inspect = async (
  bytes: Buffer,
  extra: {
    readonly architecture?: "x86" | "x86_64" | "arm" | "arm64";
    readonly offset?: number;
    readonly limit?: number;
    readonly max_structure_bytes?: number;
    readonly max_decompressed_bytes?: number;
  } = {},
) => {
  const root = await createTestTempDirectory("rea-dwarf-units-");
  const path = join(root, "image");
  await writeFile(path, bytes);
  const provider = new DwarfUnitsProvider();
  try {
    return await provider.inspect(
      inspectDwarfUnitsInputSchema.parse({ path, ...extra }),
    );
  } finally {
    await provider.close();
  }
};

const manyProductiveFrames = (count: number): Buffer => {
  const frame = Buffer.from([
    0x28, 0xb5, 0x2f, 0xfd, 0x20, 0x01, 0x09, 0x00, 0x00, 0x61,
  ]);
  const bytes = Buffer.alloc(frame.length * count);
  for (let index = 0; index < count; index += 1)
    frame.copy(bytes, index * frame.length);
  return bytes;
};

it("reports a zero attribute name without decoding facts from its malformed table", async () => {
  const result = await inspect(
    elfDebugImage({
      abbrev: compileUnitAbbrev([
        { name: 0, form: 0x0b },
        { name: 0x03, form: 0x08 },
      ]),
      info: compileUnit({
        attributes: [Buffer.from([0x7f]), Buffer.from("main.c\0")],
      }),
    }),
  );
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    total_units: 1,
    coverage: { status: "complete", reason: null },
    units: [
      {
        die_complete: false,
        name: { state: "unknown", value: null },
        issues: [
          {
            code: "abbrev_malformed",
            detail: expect.any(String),
          },
        ],
      },
    ],
  });
});

it("keeps a zero form incomplete and accepts an unknown nonzero attribute", async () => {
  for (const attribute of [
    { name: 0x25, form: 0 },
    { name: 0x2001, form: 0x0b },
  ]) {
    const valid = attribute.form !== 0;
    const result = await inspect(
      elfDebugImage({
        abbrev: compileUnitAbbrev([attribute, { name: 0x03, form: 0x08 }]),
        info: compileUnit({
          attributes: [Buffer.from([0x7f]), Buffer.from("main.c\0")],
        }),
      }),
    );
    if (!result.ok) throw result.error;
    const unit = result.value.units[0]!;
    expect(unit.die_complete).toBe(valid);
    expect(unit.name).toEqual({
      state: valid ? "present" : "unknown",
      value: valid ? "main.c" : null,
    });
    expect(unit.issues.length === 0).toBe(valid);
  }
});

it("cancels a many-frame compressed DWARF section", async () => {
  const plain = Buffer.alloc(32, 0x61);
  const header = elfCompressedBody(plain, "zstd").subarray(0, 24);
  const image = elfDebugImage(
    { info: Buffer.concat([header, manyProductiveFrames(32)]) },
    { infoFlags: 0x800n },
  );
  const root = await createTestTempDirectory("rea-dwarf-zstd-cancel-");
  const path = join(root, "image");
  await writeFile(path, image);
  const reason = new Error("stop dwarf frames");
  const controller = new AbortController();
  const yieldImpl = scheduler.yield.bind(scheduler);
  let yields = 0;
  const spy = vi.spyOn(scheduler, "yield").mockImplementation(async () => {
    yields += 1;
    await yieldImpl();
    if (yields === 1) controller.abort(reason);
  });
  const provider = new DwarfUnitsProvider();
  try {
    const result = await provider.inspect(
      inspectDwarfUnitsInputSchema.parse({ path }),
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "inspect_dwarf_units",
      cause: reason,
    });
  } finally {
    spy.mockRestore();
    await provider.close();
  }
});

it("reads a little-endian ELF unit and refuses architecture on a thin file", async () => {
  const named = namedUnit({ name: "main.c", dwoName: "main.dwo" });
  const image = elfDebugImage(named);
  const read = await inspect(image);
  if (!read.ok) throw read.error;
  expect(read.value).toMatchObject({
    format: "elf",
    architecture: "x86_64",
    coverage: { status: "complete", reason: null },
    total_units: 1,
  });
  expect(read.value.units[0]).toMatchObject({
    name: { state: "present", value: "main.c" },
    dwo_name: { state: "present", value: "main.dwo" },
    file_offset: expect.any(Number),
  });
  expect(read.value.limitations[0]).toContain("Child DIEs");
  const rejected = await inspect(image, { architecture: "x86_64" });
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) {
    expect(rejected.error).toBeInstanceOf(AnalysisInputError);
    expect(rejected.error).toMatchObject({
      issues: [{ path: ["architecture"] }],
    });
  }
});

it("pages units through next_offset until the last page", async () => {
  const units = ["a.c", "b.c", "c.c"].map((name) => namedUnit({ name }));
  const image = elfDebugImage({
    info: Buffer.concat(units.map(({ info }) => info)),
    abbrev: units[0]!.abbrev,
  });
  const first = await inspect(image, { limit: 2 });
  if (!first.ok) throw first.error;
  expect(first.value.total_units).toBe(3);
  expect(first.value.units.map((unit) => unit.name.value)).toEqual([
    "a.c",
    "b.c",
  ]);
  expect(first.value.page).toEqual({ offset: 0, limit: 2, next_offset: 2 });
  const next = first.value.page.next_offset;
  if (next === null) throw new Error("Expected a next page");
  const last = await inspect(image, { offset: next, limit: 2 });
  if (!last.ok) throw last.error;
  expect(last.value.units.map((unit) => unit.name.value)).toEqual(["c.c"]);
  expect(last.value.page).toEqual({ offset: 2, limit: 2, next_offset: null });
});

it("reads a big-endian ELF unit", async () => {
  const named = namedUnit({ little: false, name: "be.c" });
  const read = await inspect(
    elfDebugImage(named, { little: false, machine: 20 }),
  );
  if (!read.ok) throw read.error;
  expect(read.value).toMatchObject({
    byte_order: "big",
    architecture: "powerpc",
    units: [{ name: { state: "present", value: "be.c" } }],
  });
});

it("reports absent debug info for this file and names a present .gnu_debuglink", async () => {
  const plain = await inspect(elfImage());
  if (!plain.ok) throw plain.error;
  expect(plain.value.debug_info).toBe("absent");
  expect(plain.value.coverage).toEqual({ status: "complete", reason: null });
  expect(plain.value.limitations.join("\n")).toContain("does not establish");
  expect(plain.value.limitations.join("\n")).toContain(
    ".gnu_debuglink was not observed",
  );
  const linked = await inspect(
    elfImage({
      sections: [
        { name: ".gnu_debuglink", body: Buffer.from("other.debug\0") },
      ],
    }),
  );
  if (!linked.ok) throw linked.error;
  expect(linked.value.debug_info).toBe("absent");
  expect(linked.value.limitations.join("\n")).toContain(
    "A .gnu_debuglink section is present",
  );
});

it("refuses a decompression bomb before inflation and reads zlib, zstd, and GNU payloads", async () => {
  const named = namedUnit({ name: "compressed.c" });
  const bomb = await inspect(
    elfDebugImage(
      { info: decompressionBombBody(), abbrev: named.abbrev },
      { infoFlags: 0x800n },
    ),
  );
  expect(bomb.ok).toBe(false);
  if (!bomb.ok) {
    expect(bomb.error).toBeInstanceOf(AnalysisResourceConstraintError);
    expect(bomb.error).toMatchObject({
      resource: "memory",
      limit: {
        control_kind: "parameter",
        parameter: "max_decompressed_bytes",
        effective_value: 268435456,
        default_value: 268435456,
      },
    });
    expect(
      "limit" in bomb.error ? bomb.error.limit : undefined,
    ).not.toHaveProperty("required_value");
  }
  const compressedImage = elfDebugImage(
    { info: elfCompressedBody(named.info, "zlib"), abbrev: named.abbrev },
    { infoFlags: 0x800n },
  );
  const small = await inspect(compressedImage, { max_decompressed_bytes: 1 });
  expect(small.ok).toBe(false);
  if (!small.ok)
    expect(small.error).toMatchObject({
      limit: { parameter: "max_decompressed_bytes", effective_value: 1 },
    });
  const raised = await inspect(compressedImage, {
    max_decompressed_bytes: Math.max(
      named.info.length,
      elfCompressedBody(named.info, "zlib").length,
    ),
  });
  if (!raised.ok) throw raised.error;
  expect(raised.value.units[0]).toMatchObject({
    name: { state: "present", value: "compressed.c" },
  });
  expect(
    inspectDwarfUnitsInputSchema.safeParse({
      path: "/tmp/example.elf",
      max_decompressed_bytes: 0,
    }).success,
  ).toBe(false);
  expect(
    inspectDwarfUnitsInputSchema.safeParse({
      path: "/tmp/example.elf",
      max_decompressed_bytes: 1_073_741_825,
    }).success,
  ).toBe(false);
  for (const [compression, body] of [
    ["zlib", elfCompressedBody(named.info, "zlib")],
    ["zstd", elfCompressedBody(named.info, "zstd")],
  ] as const) {
    const read = await inspect(
      elfDebugImage(
        { info: body, abbrev: named.abbrev },
        { infoFlags: 0x800n },
      ),
    );
    expect(read.ok, compression).toBe(true);
    if (!read.ok) throw read.error;
    expect(
      read.value.sections.find((section) => section.role === ".debug_info"),
    ).toMatchObject({
      compression,
    });
    expect(read.value.units[0]).toMatchObject({
      name: { state: "present", value: "compressed.c" },
      file_offset: null,
    });
  }
  const gnu = await inspect(
    elfDebugImage(
      { info: gnuZdebugBody(named.info), abbrev: named.abbrev },
      { infoName: ".zdebug_info" },
    ),
  );
  if (!gnu.ok) throw gnu.error;
  expect(gnu.value.sections[0]).toMatchObject({
    name: ".zdebug_info",
    role: ".debug_info",
    compression: "zlib",
  });
  expect(gnu.value.units[0]?.file_offset).toBeNull();
});

it("reads PE long names and a Mach-O __debug_str_offs section", async () => {
  const sample = strxBeforeBase();
  const pe = await inspect(
    peImage([
      { name: ".debug_info", body: sample.info },
      { name: ".debug_abbrev", body: sample.abbrev },
      { name: ".debug_str", body: sample.str },
      { name: ".debug_str_offsets", body: sample.strOffsets },
    ]),
  );
  if (!pe.ok) throw pe.error;
  expect(pe.value.format).toBe("pe");
  expect(pe.value.units[0]?.name.value).toBe("hello.c");
  const macho = await inspect(
    macho64({
      cpuType: CPU_ARM64,
      sections: [
        { name: "__debug_info", body: sample.info },
        { name: "__debug_abbrev", body: sample.abbrev },
        { name: "__debug_str", body: sample.str },
        { name: "__debug_str_offsets", body: sample.strOffsets },
      ],
    }),
  );
  if (!macho.ok) throw macho.error;
  expect(macho.value).toMatchObject({
    format: "macho",
    architecture: "arm64",
  });
  expect(macho.value.sections.map((section) => section.name)).toContain(
    "__debug_str_offs",
  );
  expect(macho.value.units[0]?.name.value).toBe("hello.c");
  expect(macho.value.limitations.join("\n")).toContain(".dSYM");
});

it("reads a GNU base64 COFF long section name", async () => {
  const sample = namedUnit({ name: "base64.c" });
  const image = peImage([
    { name: ".debug_info", body: sample.info },
    { name: ".debug_abbrev", body: sample.abbrev },
  ]);
  const pe = image.readUInt32LE(0x3c);
  const sections = pe + 24 + image.readUInt16LE(pe + 20);
  image.write("//AAAAAE", sections, "latin1");
  const read = await inspect(image);
  if (!read.ok) throw read.error;
  expect(read.value.units[0]?.name.value).toBe("base64.c");
});

it("decodes a shared PE long name once", async () => {
  const image = peImage([
    { name: "x".repeat(65536), body: Buffer.alloc(0) },
    ...Array.from({ length: 127 }, () => ({
      name: "/4",
      body: Buffer.alloc(0),
    })),
  ]);
  const decode = vi.spyOn(Buffer.prototype, "toString");
  try {
    const read = await inspect(image);
    if (!read.ok) throw read.error;
    expect(read.value.debug_info).toBe("absent");
    expect(
      decode.mock.calls.filter(
        ([encoding, start, end]) =>
          encoding === "latin1" &&
          typeof start === "number" &&
          typeof end === "number" &&
          end - start === 65536,
      ),
    ).toHaveLength(1);
  } finally {
    decode.mockRestore();
  }
});

it("bounds individual PE long names with max_structure_bytes before decoding", async () => {
  const longNameLength = 100_000;
  const image = peImage([
    {
      name: "x".repeat(longNameLength),
      body: Buffer.alloc(0),
    },
  ]);

  const admitted = await inspect(image);
  if (!admitted.ok) throw admitted.error;
  expect(admitted.value.debug_info).toBe("absent");

  const decode = vi.spyOn(Buffer.prototype, "toString");
  try {
    const refused = await inspect(image, { max_structure_bytes: 150_000 });
    if (refused.ok) throw new Error("Expected a max_structure_bytes refusal");
    if (!(refused.error instanceof AnalysisResourceConstraintError))
      throw refused.error;
    expect(refused.error).toMatchObject({
      reportedLimits: {
        boundary: "max_structure_bytes",
        maximum: 150_000,
      },
      limit: {
        control_kind: "parameter",
        parameter: "max_structure_bytes",
        effective_value: 150_000,
        default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
        maximum: 512 * 1024 * 1024,
        applies_at: "next_call",
      },
    });
    expect(refused.error.fixedAllowance).toBeUndefined();
    expect(
      decode.mock.calls.filter(
        ([encoding, start, end]) =>
          encoding === "latin1" &&
          typeof start === "number" &&
          typeof end === "number" &&
          end - start === longNameLength,
      ),
    ).toHaveLength(0);
  } finally {
    decode.mockRestore();
  }

  const raised = await inspect(image, { max_structure_bytes: 200_000 });
  if (!raised.ok) throw raised.error;
  expect(raised.value.debug_info).toBe("absent");
});

it("bounds aggregate PE name decoding for overlapping string-table offsets", async () => {
  const read = await inspect(
    peImage([
      { name: "x".repeat(65536), body: Buffer.alloc(0) },
      ...Array.from({ length: 299 }, (_, index) => ({
        name: `/${String(index + 5)}`,
        body: Buffer.alloc(0),
      })),
    ]),
  );
  if (read.ok) throw new Error("Expected an aggregate allowance refusal");
  expect(read.error).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(read.error).toMatchObject({
    reportedLimits: {
      boundary: "max_structure_bytes",
      maximum: DEFAULT_NATIVE_STRUCTURE_BYTES,
    },
    limit: {
      control_kind: "parameter",
      parameter: "max_structure_bytes",
      effective_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
      default_value: DEFAULT_NATIVE_STRUCTURE_BYTES,
      maximum: 512 * 1024 * 1024,
      applies_at: "next_call",
    },
  });
});

it("admits aggregate PE name decoding with a larger max_structure_bytes", async () => {
  const read = await inspect(
    peImage([
      { name: "x".repeat(65536), body: Buffer.alloc(0) },
      ...Array.from({ length: 299 }, (_, index) => ({
        name: `/${String(index + 5)}`,
        body: Buffer.alloc(0),
      })),
    ]),
    { max_structure_bytes: 64 * 1024 * 1024 },
  );
  if (!read.ok) throw read.error;
  expect(read.value.debug_info).toBe("absent");
});

it("rejects an unterminated PE long name within the decoding allowance", async () => {
  const image = peImage([{ name: ".debug_info", body: Buffer.alloc(0) }]);
  image[image.length - 1] = 120;
  const read = await inspect(image);
  expect(read.ok).toBe(false);
  if (!read.ok) {
    expect(read.error).toBeInstanceOf(AnalysisTargetFailureError);
    expect(read.error).toMatchObject({
      failure: { detail: expect.stringContaining("could not be resolved") },
    });
  }
});

it("rejects PE long section names when PointerToSymbolTable is zero", async () => {
  const named = namedUnit({ name: "spoof.c" });
  const base = peImage([
    { name: "/32", body: named.info },
    { name: ".debug_abbrev", body: named.abbrev },
  ]);
  const zeroCount = Buffer.alloc(Math.max(base.length, 0x5a4d + 4));
  base.copy(zeroCount);
  zeroCount.write(".debug_info\0", 32, "latin1");
  const pe = zeroCount.readUInt32LE(0x3c);
  zeroCount.writeUInt32LE(0, pe + 12);
  zeroCount.writeUInt32LE(0, pe + 16);
  const readZeroCount = await inspect(zeroCount);

  const nonZeroCount = Buffer.from(
    peImage([
      { name: "/4", body: named.info },
      { name: ".debug_abbrev", body: named.abbrev },
    ]),
  );
  nonZeroCount.writeUInt32LE(16, 18);
  nonZeroCount.write(".debug_info\0", 22, "latin1");
  nonZeroCount.writeUInt32LE(0, pe + 12);
  nonZeroCount.writeUInt32LE(1, pe + 16);
  const readNonZeroCount = await inspect(nonZeroCount);
  expect({
    zeroCountOk: readZeroCount.ok,
    nonZeroCountOk: readNonZeroCount.ok,
  }).toEqual({ zeroCountOk: false, nonZeroCountOk: false });
  for (const rejected of [readZeroCount, readNonZeroCount]) {
    if (rejected.ok) continue;
    expect(rejected.error).toBeInstanceOf(AnalysisTargetFailureError);
    expect(rejected.error).toMatchObject({
      failure: {
        detail: expect.stringContaining(
          "PE long section name string table is unavailable",
        ),
      },
    });
  }

  const shortOnly = await inspect(
    peImage([{ name: ".text", body: Buffer.alloc(4) }]),
  );
  if (!shortOnly.ok) throw shortOnly.error;
  expect(shortOnly.value.debug_info).toBe("absent");

  const withSymbol = peImage([
    { name: ".debug_info", body: named.info },
    { name: ".debug_abbrev", body: named.abbrev },
  ]);
  const symbolAt = withSymbol.readUInt32LE(pe + 12);
  const shifted = Buffer.concat([
    withSymbol.subarray(0, symbolAt),
    Buffer.alloc(18),
    withSymbol.subarray(symbolAt),
  ]);
  shifted.writeUInt32LE(1, pe + 16);
  const readWithSymbol = await inspect(shifted);
  if (!readWithSymbol.ok) throw readWithSymbol.error;
  expect(readWithSymbol.value.units[0]?.name).toEqual({
    state: "present",
    value: "spoof.c",
  });
});

it("selects one universal Mach-O slice", async () => {
  const named = namedUnit({ name: "arm.c" });
  const arm = macho64({
    cpuType: CPU_ARM64,
    sections: [
      { name: "__debug_info", body: named.info },
      { name: "__debug_abbrev", body: named.abbrev },
    ],
  });
  const intel = macho64({ cpuType: CPU_X86_64 });
  const fat = universalMacho([
    { bytes: intel, cpuType: CPU_X86_64, cpuSubtype: 0 },
    { bytes: arm, cpuType: CPU_ARM64, cpuSubtype: 0 },
  ]).bytes;
  const missing = await inspect(fat);
  expect(missing.ok).toBe(false);
  if (!missing.ok)
    expect(missing.error).toMatchObject({
      _tag: "AnalysisInputError",
      issues: [
        {
          path: ["architecture"],
          message: expect.stringContaining("select one architecture"),
        },
      ],
    });
  const selected = await inspect(fat, { architecture: "arm64" });
  if (!selected.ok) throw selected.error;
  expect(selected.value.selected_slice?.cpu_type).toBe(CPU_ARM64);
  expect(selected.value.units[0]?.name.value).toBe("arm.c");
  const other = await inspect(fat, { architecture: "x86_64" });
  if (!other.ok) throw other.error;
  expect(other.value.debug_info).toBe("absent");
  expect(other.value.units).toEqual([]);
});

it("does not inflate a duplicate section and caps decompressed bytes across roles", async () => {
  const named = namedUnit({ name: "kept.c" });
  const duplicate = await inspect(
    elfDebugImage(
      { info: named.info, abbrev: named.abbrev },
      {
        extra: [
          {
            name: ".debug_info",
            body: decompressionBombBody(),
            flags: 0x800n,
          },
        ],
      },
    ),
  );
  if (!duplicate.ok) throw duplicate.error;
  expect(duplicate.value.units[0]?.name.value).toBe("kept.c");
  expect(
    duplicate.value.omissions.some(
      (omission) =>
        omission.name === ".debug_info" &&
        omission.reason.startsWith("Duplicate"),
    ),
  ).toBe(true);
  const info = elfCompressedBody(named.info, "zlib");
  const abbrev = elfCompressedBody(
    named.abbrev,
    "zlib",
    64,
    true,
    MAX_DWARF_DECOMPRESSED_SECTION_BYTES,
  );
  const aggregate = await inspect(
    elfImage({
      sections: [
        { name: ".debug_info", body: info, flags: 0x800n },
        { name: ".debug_abbrev", body: abbrev, flags: 0x800n },
      ],
    }),
  );
  expect(aggregate.ok).toBe(false);
  if (!aggregate.ok)
    expect(aggregate.error).toBeInstanceOf(AnalysisResourceConstraintError);
});

it("charges failed decompression attempts against the shared allowance", async () => {
  const allowance = 1024 * 1024;
  const bytes = Buffer.alloc(allowance);
  for (const gnu of [false, true]) {
    const body = gnu ? gnuZdebugBody(bytes) : elfCompressedBody(bytes, "zlib");
    body[body.length - 1] = body[body.length - 1]! ^ 1;
    const image = elfImage({
      sections: Array.from({ length: 32 }, () => ({
        name: gnu ? ".zdebug_info" : ".debug_info",
        body,
        flags: gnu ? 0n : 0x800n,
      })),
    });
    await expect(
      locateDwarfSectionsFromHandle(bufferByteSource(image), allowance),
    ).rejects.toThrow(DwarfSectionAllowanceFailure);
  }
});

it("charges valid empty streams against the shared allowance", async () => {
  const empty = elfCompressedBody(Buffer.alloc(0), "zlib");
  const blocks = Buffer.alloc(5 * 2048);
  for (let at = 0; at < blocks.length; at += 5)
    blocks.set([0, 0, 0, 0xff, 0xff], at);
  const body = Buffer.concat([
    empty.subarray(0, 26),
    blocks,
    empty.subarray(26),
  ]);
  const payloadLength = body.length - 24;
  const image = elfImage({
    sections: Array.from({ length: 3 }, () => ({
      name: ".debug_info",
      body,
      flags: 0x800n,
    })),
  });
  await expect(
    locateDwarfSectionsFromHandle(bufferByteSource(image), payloadLength * 2),
  ).rejects.toThrow(DwarfSectionAllowanceFailure);
});

it("charges zero-output streams with bad checksums against the shared allowance", async () => {
  const empty = elfCompressedBody(Buffer.alloc(0), "zlib");
  const blocks = Buffer.alloc(5 * 2048);
  for (let at = 0; at < blocks.length; at += 5)
    blocks.set([0, 0, 0, 0xff, 0xff], at);
  const body = Buffer.concat([
    empty.subarray(0, 26),
    blocks,
    empty.subarray(26),
  ]);
  body[body.length - 1] = body[body.length - 1]! ^ 1;
  const payloadLength = body.length - 24;
  const image = elfImage({
    sections: Array.from({ length: 3 }, () => ({
      name: ".debug_info",
      body,
      flags: 0x800n,
    })),
  });
  await expect(
    locateDwarfSectionsFromHandle(bufferByteSource(image), payloadLength * 2),
  ).rejects.toThrow(DwarfSectionAllowanceFailure);
});

it("keeps the inflate allowance after a truncated optional section header", async () => {
  const named = namedUnit({ name: "kept.c" });
  const read = await inspect(
    elfImage({
      sections: [
        { name: ".debug_line_str", body: Buffer.alloc(4), flags: 0x800n },
        {
          name: ".debug_info",
          body: elfCompressedBody(named.info, "zlib"),
          flags: 0x800n,
        },
        { name: ".debug_abbrev", body: named.abbrev },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units[0]?.name.value).toBe("kept.c");
  expect(read.value.omissions).toContainEqual(
    expect.objectContaining({
      name: ".debug_line_str",
      reason: expect.stringContaining("truncated"),
    }),
  );
});

it("keeps units after a corrupt optional compressed stream", async () => {
  const named = namedUnit({ name: "kept.c" });
  const corrupt = elfCompressedBody(Buffer.from("abc"), "zlib");
  corrupt[corrupt.length - 1] = (corrupt.at(-1) ?? 0) ^ 1;
  const read = await inspect(
    elfImage({
      sections: [
        { name: ".debug_line_str", body: corrupt, flags: 0x800n },
        {
          name: ".debug_info",
          body: elfCompressedBody(named.info, "zlib"),
          flags: 0x800n,
        },
        { name: ".debug_abbrev", body: named.abbrev },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units[0]?.name.value).toBe("kept.c");
});

it("reads a populated .debug_info that follows an empty copy", async () => {
  const named = namedUnit({ name: "second.c" });
  const read = await inspect(
    elfImage({
      sections: [
        { name: ".debug_info", body: Buffer.alloc(0), type: 1 },
        { name: ".debug_info", body: named.info },
        { name: ".debug_abbrev", body: named.abbrev },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units[0]?.name.value).toBe("second.c");
  expect(read.value.coverage.status).toBe("complete");
});

it("keeps units when an optional compressed section cannot be read", async () => {
  const named = namedUnit({ name: "kept.c" });
  const read = await inspect(
    elfDebugImage(
      { info: named.info, abbrev: named.abbrev },
      {
        extra: [
          {
            name: ".debug_line_str",
            body: Buffer.from([1, 0, 0, 0]),
            flags: 0x800n,
          },
        ],
      },
    ),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units[0]?.name.value).toBe("kept.c");
  expect(read.value.omissions).toContainEqual(
    expect.objectContaining({
      name: ".debug_line_str",
      reason: expect.stringContaining("truncated"),
    }),
  );
});

it("reports a declared .debug_info that was not decoded as partial, never absent", async () => {
  const named = namedUnit({ name: "kept.c" });
  const expectPartial = async (
    bytes: Buffer,
    section: string,
    reason: string,
  ) => {
    const read = await inspect(bytes);
    expect(read.ok, section).toBe(true);
    if (!read.ok) throw read.error;
    expect(read.value.coverage.status, section).toBe("partial");
    expect(read.value.coverage.reason, section).toContain(reason);
    expect(read.value.units, section).toEqual([]);
    const limitations = read.value.limitations.join("\n");
    expect(limitations, section).toContain(reason);
    expect(limitations, section).not.toContain("no .debug_info section");
    expect(limitations, section).not.toContain(".gnu_debuglink");
    expect(read.value.omissions, section).toContainEqual({
      name: section,
      reason: read.value.coverage.reason,
    });
  };
  const compressed = { infoFlags: 0x800n };
  await expectPartial(
    elfDebugImage(
      { info: Buffer.from([1, 0, 0, 0]), abbrev: named.abbrev },
      compressed,
    ),
    ".debug_info",
    "truncated",
  );
  const unknownCompression = Buffer.alloc(24);
  unknownCompression.writeUInt32LE(9, 0);
  await expectPartial(
    elfDebugImage(
      { info: unknownCompression, abbrev: named.abbrev },
      compressed,
    ),
    ".debug_info",
    "compression type 9 is unsupported",
  );
  await expectPartial(
    elfDebugImage(
      { info: Buffer.from("not zlib"), abbrev: named.abbrev },
      { infoName: ".zdebug_info" },
    ),
    ".zdebug_info",
    "not a GNU ZLIB compressed section",
  );
  await expectPartial(
    macho64({
      cpuType: CPU_ARM64,
      sections: [{ name: "__zdebug_info", body: Buffer.from([1, 2, 3, 4]) }],
    }),
    "__zdebug_info",
    "not a GNU ZLIB compressed section",
  );
  await expectPartial(
    peImage([{ name: ".zdebug_info", body: Buffer.from([1, 2, 3, 4]) }]),
    ".zdebug_info",
    "not a GNU ZLIB compressed section",
  );
  const truncated = elfDebugImage(named);
  truncated.writeBigUInt64LE(BigInt(truncated.length + 1), 64 + 64 + 24);
  await expectPartial(truncated, ".debug_info", "outside the file");
  await expectPartial(
    elfImage({ sections: [{ name: ".debug_info.dwo", body: named.info }] }),
    ".debug_info.dwo",
    "Split DWARF section .debug_info.dwo is not read",
  );
  await expectPartial(
    elfImage({
      sections: [{ name: ".zdebug_info.dwo", body: gnuZdebugBody(named.info) }],
    }),
    ".zdebug_info.dwo",
    "Split DWARF section .zdebug_info.dwo is not read",
  );
});

it("reports a section that stores no bytes as absent debug info for this file", async () => {
  const read = await inspect(
    elfImage({
      sections: [{ name: ".debug_info", body: Buffer.alloc(0), type: 8 }],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.debug_info).toBe("absent");
  expect(read.value.coverage).toEqual({ status: "complete", reason: null });
  expect(read.value.limitations).toContainEqual(
    expect.stringContaining("no file-backed .debug_info"),
  );
});

it("reports an empty PROGBITS .debug_info as absent debug info", async () => {
  const read = await inspect(
    elfImage({
      sections: [{ name: ".debug_info", body: Buffer.alloc(0), type: 1 }],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.debug_info).toBe("absent");
  expect(read.value.sections).toEqual([]);
  expect(read.value.omissions).toContainEqual({
    name: ".debug_info",
    reason: ".debug_info stores no bytes",
  });
});

it("reads units from an unmapped Mach-O __DWARF segment", async () => {
  const named = namedUnit({ name: "unmapped.c" });
  const bytes = macho64({
    cpuType: CPU_X86_64,
    sections: [
      { name: "__debug_info", body: named.info },
      { name: "__debug_abbrev", body: named.abbrev },
    ],
  });
  bytes.writeBigUInt64LE(0n, 32 + 32);
  bytes.writeUInt32LE(0, 32 + 56);
  bytes.writeUInt32LE(0, 32 + 60);
  const read = await inspect(bytes);
  if (!read.ok) throw read.error;
  expect(read.value.coverage.status).toBe("complete");
  expect(read.value.units[0]?.name.value).toBe("unmapped.c");
});

it("reports unread .debug_info copies as partial and groups repeated omissions", async () => {
  const first = namedUnit({ name: "first.c" });
  const second = namedUnit({ name: "second.c" });
  const repeated = { name: ".debug_info", body: second.info };
  const read = await inspect(
    elfDebugImage(first, { extra: [repeated, repeated, repeated] }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units.map((unit) => unit.name.value)).toEqual(["first.c"]);
  expect(read.value.coverage).toEqual({
    status: "partial",
    reason:
      "3 further .debug_info section(s) were not read, so total_units covers only the copy that was read.",
  });
  expect(
    read.value.omissions.filter(({ name }) => name === ".debug_info"),
  ).toEqual([
    {
      name: ".debug_info",
      reason:
        "Duplicate section; another file-backed copy was read (3 sections)",
    },
  ]);
});

it("reads the .debug_info outside a section group before grouped copies", async () => {
  const grouped = namedUnit({ name: "grouped.c" });
  const named = namedUnit({ name: "compiled.c" });
  const read = await inspect(
    elfImage({
      sections: [
        { name: ".debug_info", body: grouped.info, flags: 0x200n },
        { name: ".debug_info", body: grouped.info, flags: 0x200n },
        { name: ".debug_info", body: named.info },
        { name: ".debug_abbrev", body: named.abbrev },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units.map((unit) => unit.name.value)).toEqual([
    "compiled.c",
  ]);
  expect(read.value.coverage).toEqual({
    status: "partial",
    reason:
      "2 further .debug_info section(s) were not read, so total_units covers only the copy that was read.",
  });
});

it("keeps companion section selection for an ELF object with only grouped info", async () => {
  const grouped = namedUnit({ version: 5, name: "grouped.cpp" });
  const read = await inspect(
    elfImage({
      sections: [
        { name: ".debug_info", body: grouped.info, flags: 0x200n },
        { name: ".debug_abbrev", body: grouped.abbrev, flags: 0x200n },
        { name: ".debug_abbrev", body: compileUnitAbbrev([]) },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.units).toMatchObject([
    {
      unit_type: 1,
      name: { state: "present", value: "grouped.cpp" },
      producer: { state: "present", value: "clang" },
    },
  ]);
  expect(read.value.coverage.status).toBe("complete");
});

it("reports DWARF 4 type unit sections it does not read as partial", async () => {
  const named = namedUnit({ name: "types.c" });
  const types = frameUnit(Buffer.alloc(24, 1));
  const unread = (names: string) =>
    `Type units in ${names} were not read, so total_units does not count them.`;
  const cases: readonly [Buffer, string, string][] = [
    [
      elfDebugImage(named, { extra: [{ name: ".debug_types", body: types }] }),
      ".debug_types",
      "Type units in this section are not read",
    ],
    [
      elfDebugImage(named, {
        extra: [
          { name: ".zdebug_types", body: gnuZdebugBody(types) },
          { name: ".zdebug_types", body: gnuZdebugBody(types) },
        ],
      }),
      ".zdebug_types",
      "Type units in this section are not read (2 sections)",
    ],
    [
      peImage([
        { name: ".debug_info", body: named.info },
        { name: ".debug_abbrev", body: named.abbrev },
        { name: ".debug_types", body: types },
      ]),
      ".debug_types",
      "Type units in this section are not read",
    ],
    [
      macho64({
        cpuType: CPU_ARM64,
        sections: [
          { name: "__debug_info", body: named.info },
          { name: "__debug_abbrev", body: named.abbrev },
          { name: "__debug_types", body: types },
        ],
      }),
      "__debug_types",
      "Type units in this section are not read",
    ],
    [
      macho64({
        cpuType: CPU_ARM64,
        sections: [
          { name: "__debug_info", body: named.info },
          { name: "__debug_abbrev", body: named.abbrev },
          { name: "__zdebug_types", body: gnuZdebugBody(types) },
        ],
      }),
      "__zdebug_types",
      "Type units in this section are not read",
    ],
  ];
  for (const [image, name, reason] of cases) {
    const read = await inspect(image);
    if (!read.ok) throw read.error;
    expect(read.value.units.map((unit) => unit.name.value)).toEqual([
      "types.c",
    ]);
    expect(read.value.total_units).toBe(1);
    expect(read.value.coverage).toEqual({
      status: "partial",
      reason: unread(name),
    });
    expect(read.value.limitations).toContain(unread(name));
    expect(read.value.omissions).toContainEqual({ name, reason });
  }
});

it("reports type units beside an unread or absent .debug_info", async () => {
  const types = frameUnit(Buffer.alloc(24, 1));
  const split = await inspect(
    elfImage({
      sections: [
        { name: ".debug_info.dwo", body: namedUnit().info },
        { name: ".debug_types.dwo", body: types },
      ],
    }),
  );
  if (!split.ok) throw split.error;
  expect(split.value.coverage).toEqual({
    status: "partial",
    reason:
      "Type units in .debug_types.dwo were not read, so total_units does not count them. Split DWARF section .debug_info.dwo is not read",
  });
  const named = namedUnit();
  const copies = await inspect(
    elfDebugImage(named, {
      extra: [
        { name: ".debug_info", body: named.info },
        { name: ".debug_types", body: types },
      ],
    }),
  );
  if (!copies.ok) throw copies.error;
  expect(copies.value.coverage).toEqual({
    status: "partial",
    reason:
      "Type units in .debug_types were not read, so total_units does not count them. 1 further .debug_info section(s) were not read, so total_units covers only the copy that was read.",
  });
  const alone = await inspect(
    elfImage({ sections: [{ name: ".debug_types", body: types }] }),
  );
  if (!alone.ok) throw alone.error;
  expect(alone.value.debug_info).toBe("absent");
  expect(alone.value.coverage.status).toBe("partial");
});

it("keeps coverage complete when a type unit section stores no bytes", async () => {
  const named = namedUnit();
  const images = [
    elfDebugImage(named, {
      extra: [{ name: ".debug_types", body: Buffer.alloc(0) }],
    }),
    elfDebugImage(named, {
      extra: [{ name: ".debug_types", body: Buffer.alloc(24), type: 8 }],
    }),
    peImage([
      { name: ".debug_info", body: named.info },
      { name: ".debug_abbrev", body: named.abbrev },
      { name: ".debug_types", body: Buffer.alloc(0) },
    ]),
    ...[
      { segment: "__TEXT", body: Buffer.alloc(24) },
      { flags: 1, body: Buffer.alloc(24) },
      { body: Buffer.alloc(0) },
    ].map((types) =>
      macho64({
        cpuType: CPU_ARM64,
        sections: [
          { name: "__debug_info", body: named.info },
          { name: "__debug_abbrev", body: named.abbrev },
          { name: "__debug_types", ...types },
        ],
      }),
    ),
  ];
  for (const image of images) {
    const read = await inspect(image);
    if (!read.ok) throw read.error;
    expect(read.value.coverage).toEqual({ status: "complete", reason: null });
    expect(JSON.stringify(read.value.omissions)).not.toContain("debug_types");
  }
});

it("reads Mach-O compressed line strings under the 16-byte name and only from __DWARF", async () => {
  const lineStr = Buffer.from("line.c\0", "latin1");
  const abbrev = compileUnitAbbrev([{ name: 0x03, form: 0x1f }]);
  const info = compileUnit({
    version: 5,
    unitType: 1,
    attributes: [Buffer.alloc(4)],
  });
  const read = await inspect(
    macho64({
      cpuType: CPU_ARM64,
      sections: [
        { name: "__debug_info", body: info },
        { name: "__debug_abbrev", body: abbrev },
        { name: "__zdebug_line_str", body: gnuZdebugBody(lineStr) },
      ],
    }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.sections).toContainEqual(
    expect.objectContaining({
      name: "__zdebug_line_st",
      role: ".debug_line_str",
      compression: "zlib",
    }),
  );
  expect(read.value.units[0]?.name.value).toBe("line.c");
  const foreign = await inspect(
    macho64({
      cpuType: CPU_ARM64,
      sections: [{ name: "__debug_info", body: info, segment: "__TEXT" }],
    }),
  );
  if (!foreign.ok) throw foreign.error;
  expect(foreign.value.debug_info).toBe("absent");
  expect(foreign.value.limitations.join("\n")).not.toContain(".gnu_debuglink");
});

it("does not read .debug_* spellings across container formats", async () => {
  const named = namedUnit();
  const elf = await inspect(
    elfImage({ sections: [{ name: "__debug_info", body: named.info }] }),
  );
  if (!elf.ok) throw elf.error;
  expect(elf.value.debug_info).toBe("absent");
  const macho = await inspect(
    macho64({
      cpuType: CPU_ARM64,
      sections: [{ name: ".debug_info", body: named.info }],
    }),
  );
  if (!macho.ok) throw macho.error;
  expect(macho.value.debug_info).toBe("absent");
});

it("names a .gnu_debuglink section in a PE image", async () => {
  const read = await inspect(
    peImage([{ name: ".gnu_debuglink", body: Buffer.from("other.debug\0") }]),
  );
  if (!read.ok) throw read.error;
  expect(read.value.debug_info).toBe("absent");
  expect(read.value.limitations.join("\n")).toContain(
    "A .gnu_debuglink section is present",
  );
});

it("treats .crel debug sections as unapplied relocations and lists each name once", async () => {
  const repeated = {
    name: ".crel.debug_info",
    body: Buffer.alloc(8),
    type: 0x40000014,
    info: 1,
  };
  const read = await inspect(
    elfDebugImage(namedUnit(), { extra: [repeated, repeated] }),
  );
  if (!read.ok) throw read.error;
  expect(read.value.limitations.join("\n")).toContain(
    "debug relocations were not applied (.crel.debug_info).",
  );
});

it.each([4, 9, 20, 0x40000014])(
  "identifies renamed ELF relocation sections by type %i and target index",
  async (type) => {
    const abbrev = compileUnitAbbrev([
      { name: 0x03, form: 0x0e },
      { name: 0x1b, form: 0x0e },
    ]);
    const parts = {
      info: compileUnit({ attributes: [Buffer.alloc(4), Buffer.alloc(4)] }),
      abbrev,
      str: Buffer.from("compiler version\0"),
    };
    const read = await inspect(
      elfDebugImage(parts, {
        extra: [{ name: ".renamed", body: Buffer.alloc(24), type, info: 1 }],
      }),
    );
    if (!read.ok) throw read.error;
    expect(read.value.units[0]?.name).toEqual({
      state: "unresolved",
      value: null,
    });
    expect(read.value.units[0]?.comp_dir).toEqual({
      state: "unresolved",
      value: null,
    });
    expect(read.value.units[0]?.issues.map((issue) => issue.code)).toContain(
      "unapplied_relocation",
    );
    expect(read.value.limitations.join("\n")).toContain(
      "debug relocations were not applied (.renamed)",
    );

    const unrelated = await inspect(
      elfDebugImage(parts, {
        extra: [
          { name: ".rela.debug_info", body: Buffer.alloc(24), type, info: 0 },
        ],
      }),
    );
    if (!unrelated.ok) throw unrelated.error;
    expect(unrelated.value.units[0]?.name).toEqual({
      state: "present",
      value: "compiler version",
    });
    expect(unrelated.value.limitations.join("\n")).not.toContain(
      "debug relocations were not applied",
    );
  },
);

it("reports unapplied ET_REL debug relocations instead of a string at offset zero", async () => {
  const abbrev = compileUnitAbbrev([{ name: 0x03, form: 0x0e }]);
  const info = compileUnit({ attributes: [Buffer.alloc(4)] });
  const str = Buffer.from("wrong\0right\0", "latin1");
  const relocatable = await inspect(
    elfDebugImage(
      { info, abbrev, str },
      {
        extra: [
          {
            name: ".rela.debug_info",
            body: Buffer.alloc(24),
            type: 4,
            info: 1,
          },
        ],
      },
    ),
  );
  if (!relocatable.ok) throw relocatable.error;
  expect(relocatable.value.units[0]?.name).toEqual({
    state: "unresolved",
    value: null,
  });
  expect(relocatable.value.limitations.join("\n")).toContain(
    "debug relocations were not applied (.rela.debug_info)",
  );
  const linked = await inspect(
    elfDebugImage(
      { info, abbrev, str },
      {
        type: 2,
        extra: [
          {
            name: ".rela.debug_info",
            body: Buffer.alloc(24),
            type: 4,
            info: 1,
          },
        ],
      },
    ),
  );
  if (!linked.ok) throw linked.error;
  expect(linked.value.units[0]?.name).toEqual({
    state: "present",
    value: "wrong",
  });
  expect(linked.value.limitations.join("\n")).not.toContain(
    "debug relocations were not applied",
  );
});

it("does not report DWARF 5 strx strings from unrelocated ET_REL str offsets", async () => {
  const sample = strxBeforeBase();
  const sections = {
    info: sample.info,
    abbrev: sample.abbrev,
    str: sample.str,
    strOffsets: sample.strOffsets,
  };
  const relocation = {
    name: ".rela.debug_str_offsets",
    body: Buffer.alloc(24),
    type: 4,
    info: 4,
  };
  const relocatable = await inspect(
    elfDebugImage(sections, { extra: [relocation] }),
  );
  if (!relocatable.ok) throw relocatable.error;
  expect(relocatable.value.units[0]?.name).toEqual({
    state: "unresolved",
    value: null,
  });
  expect(
    relocatable.value.units[0]?.issues.map((issue) => issue.detail),
  ).toEqual(["Relocatable ELF debug relocations were not applied"]);
  expect(relocatable.value.limitations.join("\n")).toContain(
    "debug relocations were not applied (.rela.debug_str_offsets)",
  );
  const linked = await inspect(
    elfDebugImage(sections, { type: 2, extra: [relocation] }),
  );
  if (!linked.ok) throw linked.error;
  expect(linked.value.units[0]?.name).toEqual({
    state: "present",
    value: "hello.c",
  });
});

it("decompresses GNU zdebug sections in PE and Mach-O", async () => {
  const named = namedUnit({ name: "zdebug.c" });
  const pe = await inspect(
    peImage([
      { name: ".zdebug_info", body: gnuZdebugBody(named.info) },
      { name: ".debug_abbrev", body: named.abbrev },
    ]),
  );
  if (!pe.ok) throw pe.error;
  expect(pe.value.sections[0]).toMatchObject({
    name: ".zdebug_info",
    role: ".debug_info",
    compression: "zlib",
  });
  expect(pe.value.units[0]?.name.value).toBe("zdebug.c");
  const macho = await inspect(
    macho64({
      cpuType: CPU_ARM64,
      sections: [
        { name: "__zdebug_info", body: gnuZdebugBody(named.info) },
        { name: "__debug_abbrev", body: named.abbrev },
      ],
    }),
  );
  if (!macho.ok) throw macho.error;
  expect(macho.value.debug_info).not.toBe("absent");
  expect(macho.value.sections).toContainEqual(
    expect.objectContaining({
      name: "__zdebug_info",
      role: ".debug_info",
      compression: "zlib",
    }),
  );
  expect(macho.value.units[0]?.name.value).toBe("zdebug.c");
});

it("names PE and Mach-O architectures from their shared owners", async () => {
  for (const machine of [0x01c0, 0x01c2, 0x01c4] as const) {
    const arm = await inspect(peImage([], machine, 0x10b));
    expect(arm.ok, machine.toString(16)).toBe(true);
    if (!arm.ok) throw arm.error;
    expect(arm.value.architecture).toBe("arm");
    const disagreed = await inspect(peImage([], machine));
    if (!disagreed.ok) throw disagreed.error;
    expect(disagreed.value.architecture).toBeNull();
  }
  const wideIa32 = await inspect(peImage([], 0x014c));
  if (!wideIa32.ok) throw wideIa32.error;
  expect(wideIa32.value.architecture).toBeNull();
  const ia32 = await inspect(peImage([], 0x014c, 0x10b));
  if (!ia32.ok) throw ia32.error;
  expect(ia32.value.architecture).toBe("x86");
  const i386 = await inspect(macho64({ cpuType: 7 }));
  if (!i386.ok) throw i386.error;
  expect(i386.value.architecture).toBe("x86");
  const ppc = await inspect(macho64({ cpuType: 18 }));
  if (!ppc.ok) throw ppc.error;
  expect(ppc.value.architecture).toBe("powerpc");
  const amd64 = await inspect(macho64({ cpuType: 0x01000007 }));
  if (!amd64.ok) throw amd64.error;
  expect(amd64.value.architecture).toBe("x86_64");
});

it("admits the positional Mach-O load commands before reading their bytes", async () => {
  const commandBytes = 16 * 1024 * 1024 + 8;
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0);
  header.writeUInt32LE(CPU_ARM64, 4);
  header.writeUInt32LE(1, 12);
  header.writeUInt32LE(1, 16);
  header.writeUInt32LE(commandBytes, 20);
  const readRange = vi.fn(async () => Buffer.alloc(0));
  await expect(
    readMachoImageFromReader({
      size: header.length + commandBytes,
      prefix: header,
      readRange,
    }),
  ).rejects.toBeInstanceOf(BinaryResourceFailure);
  expect(readRange).not.toHaveBeenCalled();
});
