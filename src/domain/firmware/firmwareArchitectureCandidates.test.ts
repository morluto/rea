import { describe, expect, it, vi } from "vitest";
import { buildUImage } from "../../../tests/fixtures/uimage.js";
import {
  FIRMWARE_DETECTOR_IDS,
  DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS,
  firmwareArchitectureCandidatesSchema,
  buildRawBinarySuggestion,
} from "./firmwareArchitectureCandidates.js";
import {
  HEADER_SCAN_WINDOW_BYTES,
  MAX_RETAINED_ELF_TALLIES,
  MAX_RETAINED_UIMAGE_HEADERS,
  MAX_RETAINED_VECTOR_TABLES,
  scanCortexMVectorTableCandidates,
  scanUImageHeaders,
} from "./firmwareArchitectureHeaderDetectors.js";
import { admitRawBinary } from "../rawBinary.js";
import { scanFirmwareArchitectureCandidates } from "./firmwareArchitectureScanner.js";

const buildMinimalElfHeader = (options: {
  readonly elfClass: 32 | 64;
  readonly littleEndian: boolean;
  readonly machine: number;
  readonly type?: number;
  readonly flags?: number;
}): Buffer => {
  const size = options.elfClass === 32 ? 52 : 64;
  const buf = Buffer.alloc(size, 0);
  buf[0] = 0x7f;
  buf[1] = 0x45;
  buf[2] = 0x4c;
  buf[3] = 0x46;
  buf[4] = options.elfClass === 32 ? 1 : 2;
  buf[5] = options.littleEndian ? 1 : 2;
  buf[6] = 1;
  const write16 = options.littleEndian
    ? (offset: number, v: number) => buf.writeUInt16LE(v, offset)
    : (offset: number, v: number) => buf.writeUInt16BE(v, offset);
  const write32 = options.littleEndian
    ? (offset: number, v: number) => buf.writeUInt32LE(v >>> 0, offset)
    : (offset: number, v: number) => buf.writeUInt32BE(v >>> 0, offset);
  write16(16, options.type ?? 2);
  write16(18, options.machine);
  write32(20, 1);
  if (options.flags !== undefined) {
    write32(options.elfClass === 32 ? 36 : 48, options.flags);
  }
  write16(options.elfClass === 32 ? 40 : 52, size);
  return buf;
};

const buildCortexMImage = (options?: {
  readonly baseAddress?: number;
  readonly headerPadBytes?: number;
  readonly reservedHandler?: boolean;
}): Buffer => {
  const base = options?.baseAddress ?? 0x08000000;
  const pad = options?.headerPadBytes ?? 0;
  const image = Buffer.alloc(pad + 512, 0);
  if (pad > 0) image.fill(0xaa, 0, pad);
  const vt = pad;
  image.writeUInt32LE(0x20020000, vt + 0);
  image.writeUInt32LE((base + vt + 0x100) | 1, vt + 4);
  image.writeUInt32LE((base + vt + 0x120) | 1, vt + 8); // NMI
  image.writeUInt32LE((base + vt + 0x124) | 1, vt + 12);
  image.writeUInt32LE((base + vt + 0x130) | 1, vt + 44);
  image.writeUInt32LE((base + vt + 0x138) | 1, vt + 56);
  image.writeUInt32LE((base + vt + 0x140) | 1, vt + 60);
  if (options?.reservedHandler === true)
    for (const slot of [7, 8, 9, 10])
      image.writeUInt32LE((base + vt + 0x144) | 1, vt + slot * 4);
  for (let i = 0; i < 6; i += 1) {
    const fnOff = vt + 0x100 + i * 8;
    image.writeUInt16LE(0xb510, fnOff);
    image.writeUInt16LE(0xbf00, fnOff + 2);
    image.writeUInt16LE(0xbd10, fnOff + 4);
    image.writeUInt16LE(0x4770, fnOff + 6);
  }
  return image;
};

const scanFixture = (path: string, digestDigit: string, prefixBytes: Buffer) =>
  scanFirmwareArchitectureCandidates({
    artifact: {
      path,
      sha256: digestDigit.repeat(64),
      bytes: prefixBytes.length,
    },
    prefixBytes,
  });

describe("scanFirmwareArchitectureCandidates", () => {
  it("parses embedded U-Boot uImage headers at non-zero offsets and qualifies payload-relative addresses", async () => {
    const prefix = Buffer.alloc(256, 0xff);
    const uimage = buildUImage({
      arch: 5,
      compression: 3,
      loadAddress: 0x80010000,
      entryPoint: 0x80010400,
      name: "OpenWrt MIPS Kernel",
      payload: Buffer.from("compressed-payload-bytes"),
    });
    const combined = Buffer.concat([prefix, uimage]);
    const report = await scanFixture("/tmp/router.bin", "a", combined);

    expect(firmwareArchitectureCandidatesSchema.safeParse(report).success).toBe(
      true,
    );
    expect(report.status).toBe("candidates_found");
    expect(report.uimage_headers.total).toBe(1);
    expect(report.uimage_headers.items[0]).toMatchObject({
      file_offset: 256,
      header_end: 320,
      raw_ih_arch: 5,
      ih_arch_name: "mips",
      raw_ih_comp: 3,
      ih_comp_name: "lzma",
      load_address: "0x80010000",
      entry_point: "0x80010400",
      image_name: "OpenWrt MIPS Kernel",
    });
    expect(report.uimage_headers.items[0]?.payload_mapping_note).toContain(
      "after the 64-byte uImage header",
    );
    expect(report.candidates[0]).toMatchObject({
      rank: 1,
      cpu_family: "mips",
      word_size: 32,
      byte_order: "unknown",
      detector: "uimage-header",
      confidence: "derived",
      raw_binary_support: {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: { asm_arch: "mips", asm_bits: 32 },
      },
    });
  });

  it("tallies embedded ELF headers and reports mixed rather than a false winner when tied", async () => {
    const mipsBe1 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8, // EM_MIPS
    });
    const mipsBe2 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8,
    });
    const armLe = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: true,
      machine: 40, // EM_ARM
    });

    const majorityBlob = Buffer.concat([
      Buffer.alloc(32, 0),
      mipsBe1,
      Buffer.alloc(64, 0),
      mipsBe2,
      Buffer.alloc(64, 0),
      armLe,
    ]);
    const majorityReport = await scanFixture(
      "/tmp/rootfs.bin",
      "b",
      majorityBlob,
    );
    expect(majorityReport.elf_census.consensus).toBe("majority");
    expect(majorityReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: 32,
      byte_order: "big",
      detector: "embedded-elf-census",
      confidence: "observed",
    });

    const tiedBlob = Buffer.concat([mipsBe1, Buffer.alloc(32, 0), armLe]);
    const tiedReport = await scanFixture("/tmp/mixed.bin", "c", tiedBlob);
    expect(tiedReport.elf_census.consensus).toBe("mixed");
    expect(
      tiedReport.candidates.some((c) => c.detector === "embedded-elf-census"),
    ).toBe(false);
    expect(
      tiedReport.limitations.some((l) => l.includes("no strict majority")),
    ).toBe(true);

    const x32Elf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: true,
      machine: 62, // EM_X86_64
    });
    const x32Report = await scanFixture("/tmp/x32.elf", "d", x32Elf);
    expect(x32Report.elf_census.tallies[0]).toMatchObject({
      machine: 62,
      cpu_family: "x86_64",
      elf_class: 32,
      byte_order: "little",
    });
    expect(x32Report.candidates[0]).toMatchObject({
      cpu_family: "x86_64",
      word_size: 64,
      byte_order: "little",
      detector: "embedded-elf-census",
      raw_binary_support: {
        admitted_today: true,
        rizin_decoder_hint: { asm_arch: "x86", asm_bits: 64 },
      },
    });
    expect(x32Report.candidates[0]?.rationale).toContain("ELFCLASS32");

    const distinctBuckets = MAX_RETAINED_ELF_TALLIES + 18;
    const manyElfParts: Buffer[] = [];
    for (let m = 1; m <= distinctBuckets; m += 1) {
      manyElfParts.push(
        buildMinimalElfHeader({
          elfClass: 32,
          littleEndian: true,
          machine: 1000 + m,
        }),
      );
    }
    const manyElfBlob = Buffer.concat(manyElfParts);
    const manyElfReport = await scanFixture(
      "/tmp/many-elf-machines.bin",
      "e",
      manyElfBlob,
    );
    expect(
      firmwareArchitectureCandidatesSchema.safeParse(manyElfReport).success,
    ).toBe(true);
    expect(manyElfReport.elf_census).toMatchObject({
      total_valid_headers: distinctBuckets,
      distinct_buckets: distinctBuckets,
      omitted_tallies: 18,
      consensus: "mixed",
    });
    expect(manyElfReport.elf_census.tallies).toHaveLength(
      MAX_RETAINED_ELF_TALLIES,
    );
    expect(manyElfReport.limitations.join("\n")).toContain("and 42 more");
  });
});

describe("scanFirmwareArchitectureCandidates Cortex-M vector tables", () => {
  it("detects ARM M-profile vector tables and derives STM32 0x08000000 and RP2040 0x10000000+0x100 load bases", async () => {
    const stm32 = buildCortexMImage({ baseAddress: 0x08000000 });
    const stmReport = await scanFixture("/tmp/stm32.bin", "d", stm32);
    const vtCandidate = stmReport.candidates.find(
      (c) => c.detector === "cortex-m-vector-table",
    );
    expect(vtCandidate).toBeDefined();
    expect(vtCandidate?.load_base_candidates?.[0]).toMatchObject({
      table_file_offset: 0,
      base_address: "0x8000000",
      vector_table_address: "0x8000000",
      initial_sp: "0x20020000",
      reset_code_address: "0x8000100",
    });
    expect(vtCandidate?.raw_binary_support).toMatchObject({
      admitted_today: true,
      open_binary_arguments: {
        format: "raw-binary",
        architecture: "arm",
        architecture_variant_required: true,
        base_address: "0x8000000",
        entry_point_required: false,
      },
    });
    expect(
      vtCandidate?.raw_binary_support.open_binary_arguments,
    ).not.toHaveProperty("architecture_variant");

    const rp2040 = buildCortexMImage({
      baseAddress: 0x10000000,
      headerPadBytes: 0x100,
      reservedHandler: true,
    });
    const rpReport = await scanFixture("/tmp/rp2040.bin", "e", rp2040);
    const rpVt = rpReport.candidates.find(
      (c) => c.detector === "cortex-m-vector-table",
    );
    expect(rpVt?.load_base_candidates?.[0]).toMatchObject({
      table_file_offset: 0x100,
      base_address: "0x10000000",
      vector_table_address: "0x10000100",
    });
    expect(rpVt?.raw_binary_support.open_binary_arguments).toMatchObject({
      base_address: "0x10000000",
      vector_table_address: "0x10000100",
    });

    const foreign = buildCortexMImage({ baseAddress: 0x08000000 });
    foreign.writeUInt32LE(0x20000001, 32);
    const foreignReport = await scanFixture(
      "/tmp/foreign-reserved.bin",
      "f",
      foreign,
    );
    expect(
      foreignReport.candidates.some(
        (c) => c.detector === "cortex-m-vector-table",
      ),
    ).toBe(false);
  });
});

const buildLinkedImage = (options: {
  readonly base: number;
  readonly functions?: number;
  readonly functionBytes?: (index: number) => number;
}): Buffer => {
  const functions = options.functions ?? 48;
  const start = 0x200;
  const offsets: number[] = [];
  let end = start;
  for (let index = 0; index < functions; index += 1) {
    offsets.push(end);
    end += options.functionBytes?.(index) ?? 8 + ((index * index * 6) % 74);
  }
  end = Math.ceil(end / 4) * 4;
  const image = Buffer.alloc(end + functions * 4 + 16, 0);
  for (const [index, offset] of offsets.entries()) {
    image.writeUInt16LE(index % 3 === 0 ? 0xe92d : 0xb510, offset);
    if (index % 3 === 0) image.writeUInt16LE(0x41f0, offset + 2);
    image.writeUInt16LE(0x4770, offset + 6);
    image.writeUInt32LE((options.base + offset) | 1, end + index * 4);
  }
  const handler = (index: number) => (options.base + offsets[index]!) | 1;
  image.writeUInt32LE(0x2000bbe0, 0);
  for (const [slot, index] of [
    [1, 20],
    [2, 0],
    [3, 1],
    [11, 2],
    [14, 3],
    [15, 4],
  ] as const)
    image.writeUInt32LE(handler(index), slot * 4);
  return image;
};

const vectorTableCandidate = async (image: Buffer) => {
  const report = await scanFixture("/tmp/linked.bin", "8", image);
  expect(firmwareArchitectureCandidatesSchema.safeParse(report).success).toBe(
    true,
  );
  return report.candidates.find((c) => c.detector === "cortex-m-vector-table");
};

describe("scanFirmwareArchitectureCandidates load address after a bootloader", () => {
  it.each([
    ["nRF52 application after a SoftDevice", 0x1c000],
    ["SAMD21 application", 0x2000],
    ["STM32 application", 0x08008000],
    ["STM32 application at a 1 KiB page", 0x08004400],
    ["image that fits no common window", 0x0802f000],
    ["image linked at the flash start", 0x08000000],
  ])("places an %s by its function pointers", async (_name, base) => {
    const candidate = await vectorTableCandidate(buildLinkedImage({ base }));
    expect(candidate?.load_base_candidates).toEqual([
      expect.objectContaining({
        base_address: `0x${base.toString(16)}`,
        basis: "function-pointers",
        function_pointers: {
          examined: 48,
          at_function_start: 48,
          best_other_base: expect.any(Number),
        },
      }),
    ]);
    expect(candidate?.raw_binary_support).toMatchObject({
      open_binary_arguments: {
        base_address: `0x${base.toString(16)}`,
        entry_point_required: false,
      },
      note: expect.not.stringContaining("guess"),
    });
    expect(candidate?.rationale).toContain("48 of 48 possible code pointers");
  });

  it("keeps a vector table whose HardFault handler runs from RAM", async () => {
    const image = buildLinkedImage({ base: 0x10000000 });
    image.writeUInt32LE(0x200000c1, 12);
    const candidate = await vectorTableCandidate(image);
    expect(candidate?.load_base_candidates?.[0]).toMatchObject({
      base_address: "0x10000000",
      valid_exception_vectors: 5,
    });
    for (const outside of [0x080000c1, 0x40000001]) {
      image.writeUInt32LE(outside, 12);
      expect(await vectorTableCandidate(image)).toBeUndefined();
    }
  });

  it("asks for Reset as the entry when the table address cannot be a VTOR value", async () => {
    const image = buildLinkedImage({ base: 0x8020 });
    const candidate = await vectorTableCandidate(image);
    const placed = candidate?.load_base_candidates?.[0];
    expect(placed).toMatchObject({
      base_address: "0x8020",
      vector_table_address: "0x8020",
    });
    const support = candidate?.raw_binary_support;
    expect(support?.open_binary_arguments).toEqual({
      format: "raw-binary",
      architecture: "arm",
      architecture_variant_required: true,
      base_address: "0x8020",
      entry_point_required: true,
    });
    expect(support?.note).toContain(
      `Set entry_point to ${String(placed?.reset_code_address)}`,
    );
    const admitted = admitRawBinary({
      architecture: "arm",
      architectureVariant: "armv7e-m",
      baseAddress: "0x8020",
      entryPoint: placed?.reset_code_address,
      fileBytes: image.length,
    });
    expect(admitted.ok).toBe(true);
  });

  it("calls the address a guess when evenly spaced functions fit many bases", async () => {
    const candidate = await vectorTableCandidate(
      buildLinkedImage({ base: 0x1c000, functionBytes: () => 32 }),
    );
    expect(candidate).toBeUndefined();
    const flash = await vectorTableCandidate(
      buildLinkedImage({ base: 0x08000000, functionBytes: () => 32 }),
    );
    expect(flash?.load_base_candidates).toEqual([
      expect.objectContaining({
        base_address: "0x8000000",
        basis: "standard-flash-window",
        function_pointers: null,
      }),
    ]);
    expect(flash?.raw_binary_support.note).toContain("base_address is a guess");
    expect(flash?.rationale).toContain("do not confirm it");
  });

  it.each([
    [0x2000, 0x08001000, "0x7fff000"],
    [0x2020, 0x08001000, "0x7ffefe0"],
    [0x10020, 0x0800f000, "0x7ffefe0"],
  ])(
    "places a bootloader and an application at offset %i by their own handlers",
    async (at, linkedAt, applicationBase) => {
      const bootloader = buildLinkedImage({ base: 0x08000000, functions: 24 });
      const application = buildLinkedImage({
        base: linkedAt,
        functionBytes: (index) => 8 + ((index * index * 10 + index * 4) % 70),
      });
      const dump = Buffer.alloc(at + application.length, 0x5a);
      bootloader.copy(dump);
      application.copy(dump, at);
      const candidate = await vectorTableCandidate(dump);
      expect(candidate?.raw_binary_support).toMatchObject({
        admitted_today: false,
        open_binary_arguments: null,
        note: expect.stringContaining("several vector tables"),
      });
      expect(
        candidate?.load_base_candidates?.map((item) => [
          item.table_file_offset,
          item.base_address,
          item.vector_table_address,
          item.function_pointers?.at_function_start,
          item.function_pointers?.best_other_base,
        ]),
      ).toEqual([
        [0, "0x8000000", "0x8000000", 24, 48],
        [at, applicationBase, `0x${linkedAt.toString(16)}`, 48, 24],
      ]);
    },
  );

  it("keeps a table when a later record cannot belong to any program", async () => {
    const image = buildLinkedImage({ base: 0x1c000 });
    for (const [slot, word] of [0x20008000, 0x0800f001, 0x08000301].entries())
      image.writeUInt32LE(word, 0x100 + slot * 4);
    image.fill(0, 0x10c, 0x140);
    const candidate = await vectorTableCandidate(image);
    expect(candidate?.load_base_candidates).toEqual([
      expect.objectContaining({
        table_file_offset: 0,
        base_address: "0x1c000",
        basis: "function-pointers",
      }),
    ]);
  });

  it("lists a confirmed table before guesses that fill the retained list", async () => {
    const program = buildLinkedImage({ base: 0x08000400 });
    const image = Buffer.alloc(0x400 + program.length, 0x5a);
    image.fill(0, 0, 0x400);
    for (let record = 0; record < 8; record += 1)
      for (const [slot, word] of [0x20008000, 0x08000601, 0x08000601].entries())
        image.writeUInt32LE(word, record * 128 + slot * 4);
    program.copy(image, 0x400);
    const candidate = await vectorTableCandidate(image);
    expect(candidate?.load_base_candidates?.[0]).toMatchObject({
      table_file_offset: 0x400,
      base_address: "0x8000000",
      basis: "function-pointers",
    });
  });

  const revisionPair = (
    secondAt: number,
    secondSlot8?: number,
    linkedAt = 0x08000000,
  ) => {
    const revision = (functions: number): Buffer => {
      const image = Buffer.alloc(0x800, 0x5a);
      image.fill(0, 0, 0x100);
      for (const [slot, word] of [
        [0, 0x20008000],
        [1, linkedAt + 0x101],
        [2, linkedAt + 0x121],
        [3, linkedAt + 0x121],
      ] as const)
        image.writeUInt32LE(word, slot * 4);
      image.writeUInt16LE(0x4801, 0x100);
      image.writeUInt16LE(0xe7fe, 0x120);
      for (let index = 0; index < functions; index += 1) {
        image.writeUInt16LE(0xb510, 0x200 + index * 34);
        image.writeUInt32LE(
          (linkedAt + 0x200 + index * 34) | 1,
          0x600 + index * 4,
        );
      }
      return image;
    };
    const file = Buffer.alloc(secondAt + 0x800, 0x5a);
    revision(0).copy(file);
    const second = revision(12);
    if (secondSlot8 !== undefined) second.writeUInt32LE(secondSlot8, 32);
    second.copy(file, secondAt);
    return file;
  };

  const confirmedTableOffsets = async (image: Buffer) =>
    ((await vectorTableCandidate(image))?.load_base_candidates ?? [])
      .filter(({ basis }) => basis === "function-pointers")
      .map(({ table_file_offset }) => table_file_offset);

  it.each([
    [0x2020, undefined, 0x08008020],
    [0x2020, 0x12345678, 0x08008020],
    [0x2000, 0x12345678, 0x08008000],
  ])(
    "does not place a table at a later revision's address (offset %i, reserved slot %s, linked at %i)",
    async (secondAt, slot8, linkedAt) => {
      expect(
        await confirmedTableOffsets(revisionPair(secondAt, slot8, linkedAt)),
      ).not.toContain(0);
    },
  );

  it.each([
    [0x2020, undefined],
    [0x10020, undefined],
    [0x2000, undefined],
    [0x2020, 0x12345678],
  ])(
    "never ties a table to another revision of its program at offset %i",
    async (secondAt, slot8) => {
      const candidate = await vectorTableCandidate(
        revisionPair(secondAt, slot8),
      );
      const first = candidate?.load_base_candidates?.find(
        ({ table_file_offset }) => table_file_offset === 0,
      );
      expect(first).toMatchObject({
        base_address: "0x8000000",
        basis: "standard-flash-window",
        function_pointers: null,
      });
    },
  );

  it("does not tie a table to a later revision whose own table it cannot confirm", async () => {
    const file = revisionPair(0x2000);
    for (const at of [0, 0x2000])
      for (let offset = 0; offset + 4 <= 0x800; offset += 4) {
        const word = file.readUInt32LE(at + offset);
        if (word >>> 12 === 0x08000)
          file.writeUInt32LE(word + 0x8000, at + offset);
      }
    file.writeUInt32LE(0x08008141, 0x2000 + 15 * 4);
    file.writeUInt16LE(0xbf40, 0x2140);
    file.writeUInt16LE(0x4770, 0x2142);
    const candidate = await vectorTableCandidate(file);
    expect(
      candidate?.load_base_candidates?.some(
        ({ basis }) => basis === "function-pointers",
      ) ?? false,
    ).toBe(false);
  });

  it("never ties a table to a different program whose own table is not 128-byte aligned", async () => {
    const file = revisionPair(0x2020, undefined, 0x08008020);
    file.writeUInt32LE(0x08008161, 4);
    file.writeUInt16LE(0x4801, 0x2020 + 0x140);
    expect(await confirmedTableOffsets(file)).not.toContain(0);
  });

  it("does not count a later revision's pointers into an earlier one as the earlier one's evidence", async () => {
    const file = revisionPair(0x2000, undefined, 0x08008000);
    for (let index = 0; index < 12; index += 1) {
      file.writeUInt16LE(0xb510, 0x1000 + 38 * index);
      file.writeUInt32LE(0x08007001 + 38 * index, 0x2680 + 4 * index);
    }
    expect(await confirmedTableOffsets(file)).toEqual([0x2000]);
  });

  it("does not place a table past another one whose handlers it cannot read as code", async () => {
    const file = revisionPair(0x2000, undefined, 0x08008000);
    file.writeUInt32LE(0x080080ff, 0x2004);
    file.writeUInt16LE(0xb672, 0x20fe);
    file.writeUInt32LE(0x08008141, 0x2000 + 15 * 4);
    file.writeUInt16LE(0xbf40, 0x2140);
    file.writeUInt16LE(0x4770, 0x2142);
    expect(await confirmedTableOffsets(file)).not.toContain(0);
  });

  it("counts pointers that reach the compared bytes only from a nearby base", async () => {
    const file = revisionPair(0x2000, undefined, 0x08008000);
    for (let index = 0; index < 8; index += 1) {
      const own = 0x800 + 34 * index;
      const nearby = 0x1e10 + 34 * index;
      file.writeUInt16LE(0xb510, own);
      file.writeUInt16LE(0xb510, nearby);
      file.writeUInt32LE((0x08006000 + own) | 1, 0x600 + 4 * index);
      file.writeUInt32LE((0x08006200 + nearby) | 1, 0x640 + 4 * index);
    }
    expect(await confirmedTableOffsets(file)).not.toContain(0);
  });

  it("does not accept bytes that support the bases next to it just as well", async () => {
    const file = revisionPair(0x2000, undefined, 0x08008000);
    for (let index = 0; index < 24; index += 1)
      file.writeUInt16LE(0xb510, 0x800 + 32 * index);
    for (let index = 0; index < 8; index += 1)
      file.writeUInt32LE(0x08006901 + 32 * index, 0x600 + 4 * index);
    expect(await confirmedTableOffsets(file)).toEqual([0x2000]);
  });

  it("keeps a program that repeats its stack pointer and Reset outside a table", async () => {
    const image = buildLinkedImage({ base: 0x1c000 });
    image.writeUInt32LE(0x20008000, 0x100);
    image.copy(image, 0x104, 4, 8);
    expect(await confirmedTableOffsets(image)).toEqual([0]);
  });

  it("places a program whose own data looks like another vector table", async () => {
    const irregular = (factor: number) => (index: number) =>
      8 + ((Math.imul(index + 1, factor) >>> 20) % 48) * 2;
    const image = buildLinkedImage({
      base: 0x08000000,
      functions: 96,
      functionBytes: irregular(0x9e3779b1),
    });
    const target = (offset: number) => image.readUInt32LE(offset);
    const pointers = image.length - 16 - 96 * 4;
    const lookalike = Math.ceil(pointers / 256) * 128 + 32;
    const late = [90, 91, 92, 93, 94, 95].map((index) =>
      target(pointers + index * 4),
    );
    image.fill(0, lookalike, lookalike + 64);
    image.writeUInt32LE(0x2000dff4, lookalike);
    for (const [index, slot] of [1, 2, 3, 11, 14, 15].entries())
      image.writeUInt32LE(late[index]!, lookalike + slot * 4);
    image.writeUInt32LE(late[5]!, 4);
    expect(await confirmedTableOffsets(image)).toEqual([]);
    image.copy(image, 0x180, pointers, pointers + 24 * 4);
    expect(await confirmedTableOffsets(image)).toEqual([0]);

    const second = buildLinkedImage({
      base: 0x08040000,
      functions: 200,
      functionBytes: irregular(0x85ebca77),
    });
    const at = Math.ceil(image.length / 0x1000) * 0x1000;
    const dump = Buffer.alloc(at + second.length, 0x5a);
    image.copy(dump);
    second.copy(dump, at);
    expect(await confirmedTableOffsets(dump)).toEqual([0, at]);
  });

  it("keeps a placed table behind a prefix of 64 KiB or more", async () => {
    const program = buildLinkedImage({ base: 0x08018020 });
    const candidate = await vectorTableCandidate(
      Buffer.concat([Buffer.alloc(0x10020, 0x5a), program]),
    );
    expect(candidate?.load_base_candidates).toEqual([
      expect.objectContaining({
        table_file_offset: 0x10020,
        base_address: "0x8008000",
        vector_table_address: "0x8018020",
        basis: "function-pointers",
      }),
    ]);
    expect(candidate?.raw_binary_support.open_binary_arguments).toMatchObject({
      base_address: "0x8008000",
      entry_point_required: true,
    });
  });

  it("offers no address that puts Reset on blank bytes, and confirms none it did not read", async () => {
    const image = buildLinkedImage({ base: 0x08000000 });
    const reset = (image.readUInt32LE(4) & ~1) - 0x08000000;
    const blank = Buffer.from(image);
    blank.fill(0, reset, reset + 4);
    expect(await vectorTableCandidate(blank)).toBeUndefined();

    image.writeUInt32LE(0x08001201, 4);
    const file = Buffer.concat([image, Buffer.alloc(8192 - image.length)]);
    const partial = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/partial.bin",
        sha256: "6".repeat(64),
        bytes: file.length,
      },
      prefixBytes: image,
    });
    expect(
      partial.candidates.find((c) => c.detector === "cortex-m-vector-table")
        ?.load_base_candidates,
    ).toEqual([
      expect.objectContaining({
        basis: "standard-flash-window",
        function_pointers: null,
      }),
    ]);
  });

  it("does not choose between two addresses whose code both fit the handlers", async () => {
    const image = buildLinkedImage({ base: 0x08004000 });
    const copies = Buffer.concat([
      image,
      Buffer.alloc(0x1000 - image.length, 0x5a),
      image.subarray(0x200),
    ]);
    const candidate = await vectorTableCandidate(copies);
    expect(
      candidate?.load_base_candidates?.some(
        ({ basis }) => basis === "function-pointers",
      ) ?? false,
    ).toBe(false);
  });

  it("places a table behind a header that is not a multiple of 128 bytes", async () => {
    const program = buildLinkedImage({ base: 0x08020200 });
    const update = Buffer.concat([Buffer.alloc(0x240, 0x5a), program]);
    const candidate = await vectorTableCandidate(update);
    expect(candidate?.raw_binary_support.open_binary_arguments).toMatchObject({
      base_address: "0x801ffc0",
      vector_table_address: "0x8020200",
      entry_point_required: false,
    });
    const evenlySpaced = buildLinkedImage({
      base: 0x08000240,
      functionBytes: () => 32,
    });
    expect(
      await vectorTableCandidate(
        Buffer.concat([Buffer.alloc(0x240, 0x5a), evenlySpaced]),
      ),
    ).toBeUndefined();
  });

  it("places a table that follows records which cannot start a program", async () => {
    const program = buildLinkedImage({ base: 0x1c400 });
    const image = Buffer.alloc(0x400 + program.length);
    for (let record = 0; record < 8; record += 1)
      for (const [slot, word] of [0x20008000, 0x5, 0x5].entries())
        image.writeUInt32LE(word, record * 128 + slot * 4);
    program.copy(image, 0x400);
    const candidate = await vectorTableCandidate(image);
    expect(candidate?.load_base_candidates).toEqual([
      expect.objectContaining({
        table_file_offset: 0x400,
        base_address: "0x1c000",
        basis: "function-pointers",
      }),
    ]);
  });

  it("names the budget that stopped the pointer check and the value that finishes it", async () => {
    const image = buildLinkedImage({ base: 0x1c000 });
    const scan = (maxPointerComparisons: number) =>
      scanFirmwareArchitectureCandidates({
        artifact: {
          path: "/tmp/budget.bin",
          sha256: "8".repeat(64),
          bytes: image.length,
        },
        prefixBytes: image,
        maxPointerComparisons,
      });
    const stopped = await scan(1);
    const note = stopped.limitations.find((text) =>
      text.includes("max_pointer_comparisons is 1,"),
    );
    const needed = Number(
      /Raise max_pointer_comparisons to (\d+)/u.exec(note ?? "")?.[1],
    );
    expect(needed).toBeGreaterThan(48);
    expect(stopped.coverage.status).toBe("partial");
    expect(
      stopped.candidates.some((c) => c.detector === "cortex-m-vector-table"),
    ).toBe(false);
    expect((await scan(needed - 1)).coverage.status).toBe("partial");
    const finished = await scan(needed);
    expect(finished.coverage.status).toBe("complete");
    expect(finished.limitations.join(" ")).not.toContain(
      "max_pointer_comparisons",
    );
    expect(
      finished.candidates.find((c) => c.detector === "cortex-m-vector-table")
        ?.load_base_candidates?.[0],
    ).toMatchObject({ base_address: "0x1c000", basis: "function-pointers" });
  });

  it("places a program among more than a thousand records that look like tables", async () => {
    const program = buildLinkedImage({ base: 0x08020000 });
    const programAt = 2048 * 128;
    const image = Buffer.alloc(programAt + program.length, 0);
    program.copy(image, programAt);
    for (let record = 0; record < 2048; record += 1)
      for (const [slot, word] of [0x20008000, 0x00000201, 0x00000301].entries())
        image.writeUInt32LE(word, record * 128 + slot * 4);
    expect(await confirmedTableOffsets(image)).toEqual([programAt]);
  });

  it("counts the fault handlers among the table's handlers", async () => {
    const image = buildLinkedImage({ base: 0x1c000 });
    expect(
      (await vectorTableCandidate(image))?.load_base_candidates?.[0]?.basis,
    ).toBe("function-pointers");
    for (const [index, slot] of [4, 5, 6, 12].entries())
      image.writeUInt32LE((0x1c000 + 0x60 + index * 4) | 1, slot * 4);
    expect(await vectorTableCandidate(image)).toBeUndefined();
  });

  it("lets the caller cancel at each stage of the table search", async () => {
    const image = Buffer.alloc(64 * 1024);
    for (let record = 0; record < 512; record += 1)
      for (const [slot, word] of [0x20008000, 0x08010201, 0x08010201].entries())
        image.writeUInt32LE(word, record * 128 + 32 + slot * 4);
    let calls = 0;
    const scan = (checkActive: () => void) =>
      scanCortexMVectorTableCandidates(
        image,
        128 * 1024,
        DEFAULT_FIRMWARE_ARCH_POINTER_COMPARISONS,
        checkActive,
      );
    await scan(() => {
      calls += 1;
    });
    expect(calls).toBeGreaterThan(4);
    const cancelled = new Error("cancelled");
    for (let stopAt = 1; stopAt <= calls; stopAt += 1) {
      let seen = 0;
      await expect(
        scan(() => {
          seen += 1;
          if (seen === stopAt) throw cancelled;
        }),
      ).rejects.toBe(cancelled);
      expect(seen).toBe(stopAt);
    }
  });
});

const buildEspImage = (chipId: number, entry: number): Buffer => {
  const image = Buffer.alloc(24 + 8 + 16, 0);
  image[0] = 0xe9;
  image[1] = 1;
  image[2] = 2; // DIO
  image[3] = 0x20;
  image.writeUInt32LE(entry, 4);
  image[8] = 0xee;
  image.writeUInt16LE(chipId, 12);
  image.writeUInt32LE(0x3fff0000, 24);
  image.writeUInt32LE(16, 28);
  return image;
};

describe("scanFirmwareArchitectureCandidates ESP-IDF image headers", () => {
  const scan = (bytes: Buffer) => scanFixture("/tmp/esp.bin", "a", bytes);

  it.each([
    [0x0000, "esp32", "xtensa"],
    [0x0005, "esp32c3", "riscv"],
  ] as const)(
    "maps chip_id 0x%s to its ISA from the ESP-IDF chip table",
    async (chipId, target, isa) => {
      const report = await scan(buildEspImage(chipId, 0x40080000));
      expect(
        firmwareArchitectureCandidatesSchema.safeParse(report).success,
      ).toBe(true);
      expect(report.candidates[0]).toMatchObject({
        rank: 1,
        cpu_family: isa,
        byte_order: "little",
        word_size: 32,
        detector: "esp-image-header",
        confidence: "derived",
        locations: [{ start: 0, end: 24 }],
      });
      expect(report.candidates[0]?.rationale).toContain(`(${target}, ${isa}`);
      expect(
        report.detectors.find((d) => d.detector === "esp-image-header"),
      ).toMatchObject({ status: "matched" });
    },
  );

  it("finds the bootloader of an ESP32 flash dump at the ROM offset and ignores unknown chips", async () => {
    const dump = Buffer.alloc(0x2000, 0xff);
    buildEspImage(0x0000, 0x40080400).copy(dump, 0x1000);
    expect((await scan(dump)).candidates[0]).toMatchObject({
      cpu_family: "xtensa",
      detector: "esp-image-header",
      locations: [{ start: 0x1000, end: 0x1018 }],
    });
    const unknown = await scan(buildEspImage(0x7777, 0x40080000));
    expect(
      unknown.candidates.some((c) => c.detector === "esp-image-header"),
    ).toBe(false);
    expect(
      unknown.detectors.find((d) => d.detector === "esp-image-header"),
    ).toMatchObject({ status: "no_match" });
  });
});

describe("scanFirmwareArchitectureCandidates instruction census and controls", () => {
  it("identifies AArch64 and big-endian PowerPC blobs from prologue/return censuses with runner-up margins", async () => {
    const aarch64 = Buffer.alloc(128, 0);
    for (let i = 0; i < 5; i += 1) {
      const base = i * 16;
      aarch64.writeUInt32LE(0xa9bf7bfd, base);
      aarch64.writeUInt32LE(0xd503233f, base + 4);
      aarch64.writeUInt32LE(0xd65f03c0, base + 8);
    }
    const arm64Report = await scanFixture("/tmp/bl31.bin", "1", aarch64);
    expect(arm64Report.instruction_census.leader_profile_id).toBe("arm64-le");
    expect(arm64Report.instruction_census.margin_hits).toBeGreaterThanOrEqual(
      10,
    );
    expect(arm64Report.candidates[0]).toMatchObject({
      cpu_family: "arm64",
      word_size: 64,
      byte_order: "little",
      detector: "instruction-signature-census",
      confidence: "inferred",
      raw_binary_support: {
        admitted_today: true,
        open_binary_arguments: {
          format: "raw-binary",
          architecture: "arm64",
          entry_point_required: true,
        },
      },
    });

    const ppc = Buffer.alloc(128, 0);
    for (let i = 0; i < 4; i += 1) {
      const base = i * 16;
      ppc.writeUInt32BE(0x9421ffe0, base);
      ppc.writeUInt32BE(0x7c0802a6, base + 4);
      ppc.writeUInt32BE(0x4e800020, base + 8);
    }
    const ppcReport = await scanFixture("/tmp/uboot-ppc.bin", "2", ppc);
    expect(ppcReport.instruction_census.leader_profile_id).toBe("powerpc-be");
    expect(ppcReport.candidates[0]).toMatchObject({
      cpu_family: "powerpc",
      word_size: "unknown",
      byte_order: "big",
      raw_binary_support: {
        admitted_today: false,
        rizin_decoder_hint: null,
      },
    });

    const ppc64Shared = Buffer.alloc(128, 0);
    for (let i = 0; i < 6; i += 1) {
      const base = i * 16;
      ppc64Shared.writeUInt32BE(0xf821ffe1, base);
      ppc64Shared.writeUInt32BE(0x7c0802a6, base + 4);
      ppc64Shared.writeUInt32BE(0x4e800020, base + 8);
    }
    const ppc64Report = await scanFixture(
      "/tmp/skiboot-ppc64.bin",
      "2",
      ppc64Shared,
    );
    expect(ppc64Report.candidates[0]).toMatchObject({
      cpu_family: "powerpc",
      word_size: "unknown",
      byte_order: "big",
      raw_binary_support: { rizin_decoder_hint: null },
    });
  });

  it("returns explicit unknown for deterministic PRNG, zero-filled, and 0xFF erased flash controls", async () => {
    const prng = Buffer.alloc(65536);
    let state = 0x12345678;
    for (let i = 0; i < prng.length; i += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      prng[i] = state & 0xff;
    }

    for (const [label, buf] of [
      ["prng", prng],
      ["zeros", Buffer.alloc(8192, 0x00)],
      ["erased", Buffer.alloc(8192, 0xff)],
    ] as const) {
      const report = await scanFixture(`/tmp/${label}.bin`, "f", buf);
      expect(report.status).toBe("unknown");
      expect(report.candidates).toEqual([]);
      expect(report.detectors).toHaveLength(FIRMWARE_DETECTOR_IDS.length);
      expect(report.coverage).toEqual({
        status: "complete",
        examined_bytes: buf.length,
        total_bytes: buf.length,
      });
    }
  });

  it("maps m68k big-endian to raw-binary and leaves unknown-endianness arm unconfirmed", () => {
    expect(
      buildRawBinarySuggestion({
        cpuFamily: "m68k",
        byteOrder: "big",
        wordSize: 32,
      }),
    ).toMatchObject({
      admitted_today: true,
      open_binary_arguments: {
        format: "raw-binary",
        architecture: "m68k",
        entry_point_required: true,
      },
    });
    expect(
      buildRawBinarySuggestion({
        cpuFamily: "arm",
        byteOrder: "unknown",
        wordSize: 32,
      }),
    ).toMatchObject({
      admitted_today: false,
      open_binary_arguments: null,
    });
  });

  it("keeps census margins non-negative when an unqualified single-opcode run has more raw hits than a qualified profile", async () => {
    const blob = Buffer.alloc(128, 0);
    for (let i = 0; i < 20; i += 1) {
      blob.writeUInt32LE(0xd65f03c0, i * 4);
    }
    for (let g = 0; g < 4; g += 1) {
      const base = 80 + g * 12;
      blob.writeUInt32BE(0x9421ffe0, base);
      blob.writeUInt32BE(0x7c0802a6, base + 4);
      blob.writeUInt32BE(0x4e800020, base + 8);
    }

    const report = await scanFixture(
      "/tmp/ppc-with-ret-padding.bin",
      "3",
      blob,
    );

    expect(firmwareArchitectureCandidatesSchema.safeParse(report).success).toBe(
      true,
    );
    expect(report.instruction_census.leader_profile_id).toBe("powerpc-be");
    expect(report.instruction_census.runner_up_profile_id).toBeNull();
    expect(report.instruction_census.margin_hits).toBe(12);
    const arm64Profile = report.instruction_census.profiles.find(
      (p) => p.profile_id === "arm64-le",
    );
    expect(arm64Profile).toMatchObject({
      total_hits: 20,
      distinct_signatures_matched: 1,
      meets_threshold: false,
    });
  });

  it("leaves ARM profile and load addresses unresolved for census-only Thumb code without a vector table", async () => {
    const thumbOnly = Buffer.alloc(128, 0);
    for (let i = 0; i < 8; i += 1) {
      const off = i * 8;
      thumbOnly.writeUInt16LE(0xb510, off);
      thumbOnly.writeUInt16LE(0xbf00, off + 2);
      thumbOnly.writeUInt16LE(0xbd10, off + 4);
      thumbOnly.writeUInt16LE(0x4770, off + 6);
    }

    const report = await scanFixture("/tmp/thumb-fragment.bin", "4", thumbOnly);

    expect(report.candidates).toHaveLength(1);
    expect(report.candidates[0]).toMatchObject({
      cpu_family: "arm",
      isa_mode: "thumb",
      detector: "instruction-signature-census",
      raw_binary_support: {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: { asm_arch: "arm", asm_bits: 16 },
      },
    });
  });

  it("preserves unknown word size and omits fixed-width decoder hints for shared RV32/RV64 compressed instructions", async () => {
    const rvCompressed = Buffer.alloc(128, 0);
    for (let i = 0; i < 10; i += 1) {
      const off = i * 4;
      rvCompressed.writeUInt16LE(0x7179, off);
      rvCompressed.writeUInt16LE(0x8082, off + 2);
    }

    const report = await scanFixture(
      "/tmp/rv64-fragment.bin",
      "5",
      rvCompressed,
    );

    expect(firmwareArchitectureCandidatesSchema.safeParse(report).success).toBe(
      true,
    );
    expect(report.instruction_census.leader_profile_id).toBe("riscv-le");
    expect(report.candidates[0]).toMatchObject({
      cpu_family: "riscv",
      word_size: "unknown",
      byte_order: "little",
      detector: "instruction-signature-census",
      raw_binary_support: {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: null,
      },
    });

    const rv64Elf = buildMinimalElfHeader({
      elfClass: 64,
      littleEndian: true,
      machine: 243, // EM_RISCV
    });
    const elfReport = await scanFixture("/tmp/rv64-elf.bin", "6", rv64Elf);
    expect(elfReport.candidates[0]).toMatchObject({
      cpu_family: "riscv",
      word_size: 64,
      detector: "embedded-elf-census",
      raw_binary_support: {
        rizin_decoder_hint: { asm_arch: "riscv", asm_bits: 64 },
      },
    });
  });
});

describe("scanFirmwareArchitectureCandidates bounded window and sampling invariants", () => {
  it("detects headers straddling 1 MiB scan windows without scanning unbounded buffer suffixes", async () => {
    const uimage = buildUImage({
      arch: 2,
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(16, 0),
    });
    const elf = buildMinimalElfHeader({
      elfClass: 64,
      littleEndian: true,
      machine: 183, // EM_AARCH64
    });

    const buf = Buffer.alloc(2 * HEADER_SCAN_WINDOW_BYTES + 256, 0xff);
    const straddleUImageOffset = HEADER_SCAN_WINDOW_BYTES - 3;
    uimage.copy(buf, straddleUImageOffset);
    const straddleElfOffset = 2 * HEADER_SCAN_WINDOW_BYTES - 1;
    elf.copy(buf, straddleElfOffset);

    let maxSubarrayLength = 0;
    const origSubarray = buf.subarray.bind(buf);
    const spy = vi.spyOn(buf, "subarray").mockImplementation((start, end) => {
      const slice = origSubarray(start, end);
      if (slice.length > maxSubarrayLength) maxSubarrayLength = slice.length;
      return slice;
    });

    let activeChecks = 0;
    const uimageResult = await scanUImageHeaders(buf, buf.length, () => {
      activeChecks += 1;
    });
    spy.mockRestore();

    expect(uimageResult.report.total).toBe(1);
    expect(uimageResult.report.items[0]?.file_offset).toBe(
      straddleUImageOffset,
    );
    expect(maxSubarrayLength).toBeLessThanOrEqual(HEADER_SCAN_WINDOW_BYTES + 4);
    expect(activeChecks).toBeGreaterThanOrEqual(4);

    const fullReport = await scanFixture("/tmp/straddle.bin", "7", buf);
    expect(fullReport.uimage_headers.total).toBe(1);
    expect(fullReport.elf_census.total_valid_headers).toBe(1);
    expect(fullReport.elf_census.tallies[0]?.sample_locations[0]?.start).toBe(
      straddleElfOffset,
    );
  });

  it("proposes CPU families declared past the 64-item uImage display sample and reports omitted vector-table locations honestly", async () => {
    const armUImage = buildUImage({
      arch: 2,
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(0),
    });
    const mipsUImage = buildUImage({
      arch: 5,
      compression: 0,
      loadAddress: 0x80010000,
      entryPoint: 0x80010000,
      payload: Buffer.alloc(0),
    });

    const parts: Buffer[] = [];
    for (let i = 0; i < MAX_RETAINED_UIMAGE_HEADERS; i += 1) {
      parts.push(armUImage);
    }
    parts.push(mipsUImage);
    const multiUImageBlob = Buffer.concat(parts);

    const uimageReport = await scanFixture(
      "/tmp/65-uimages.bin",
      "8",
      multiUImageBlob,
    );
    expect(uimageReport.uimage_headers.total).toBe(
      MAX_RETAINED_UIMAGE_HEADERS + 1,
    );
    expect(uimageReport.uimage_headers.items).toHaveLength(
      MAX_RETAINED_UIMAGE_HEADERS,
    );
    expect(uimageReport.uimage_headers.omitted).toBe(1);
    const uimageFamilies = uimageReport.candidates
      .filter((c) => c.detector === "uimage-header")
      .map((c) => c.cpu_family);
    expect(uimageFamilies).toEqual(["arm", "mips"]);
    const armCandidate = uimageReport.candidates.find(
      (c) => c.detector === "uimage-header" && c.cpu_family === "arm",
    );
    expect(armCandidate?.omitted_locations).toBe(
      MAX_RETAINED_UIMAGE_HEADERS - 16,
    );

    const totalTables = MAX_RETAINED_VECTOR_TABLES + 2;
    const vtImage = Buffer.alloc(4096, 0);
    vtImage.fill(Buffer.from([0x00, 0xbf]), 2048);
    for (let t = 0; t < totalTables; t += 1) {
      const vt = t * 128;
      vtImage.writeUInt32LE(0x20020000, vt + 0);
      vtImage.writeUInt32LE((0x08000800 + t * 16) | 1, vt + 4);
      vtImage.writeUInt32LE((0x08000804 + t * 16) | 1, vt + 8); // NMI
      vtImage.writeUInt32LE((0x08000808 + t * 16) | 1, vt + 12);
    }

    const vtReport = await scanFixture("/tmp/multi-vt.bin", "9", vtImage);
    const vtDetector = vtReport.detectors.find(
      (d) => d.detector === "cortex-m-vector-table",
    );
    expect(vtDetector).toMatchObject({
      examined_bytes: vtImage.length,
      status: "matched",
    });
    expect(vtDetector?.detail).toContain(
      `Found ${String(totalTables)} candidate`,
    );
    const vtCandidate = vtReport.candidates.find(
      (c) => c.detector === "cortex-m-vector-table",
    );
    expect(vtCandidate?.load_base_candidates).toHaveLength(
      MAX_RETAINED_VECTOR_TABLES,
    );
    expect(vtCandidate?.locations).toHaveLength(MAX_RETAINED_VECTOR_TABLES);
    expect(vtCandidate?.omitted_locations).toBe(2);
  });

  it("ranks the uImage architecture with more CRC-verified headers ahead of one that only appears first", async () => {
    const armUImage = buildUImage({
      arch: 2,
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(0),
    });
    const mipsUImage = buildUImage({
      arch: 5,
      compression: 0,
      loadAddress: 0x80010000,
      entryPoint: 0x80010000,
      payload: Buffer.alloc(0),
    });
    const mipsFirst = Buffer.concat([
      mipsUImage,
      armUImage,
      armUImage,
      armUImage,
      armUImage,
    ]);
    const armFirst = Buffer.concat([
      armUImage,
      armUImage,
      armUImage,
      armUImage,
      mipsUImage,
    ]);
    const families = (
      report: Awaited<ReturnType<typeof scanFirmwareArchitectureCandidates>>,
    ) =>
      report.candidates
        .filter((candidate) => candidate.detector === "uimage-header")
        .map((candidate) => candidate.cpu_family);

    const mipsFirstReport = await scanFixture(
      "/tmp/mips-then-arm.bin",
      "6",
      mipsFirst,
    );
    const armFirstReport = await scanFixture(
      "/tmp/arm-then-mips.bin",
      "7",
      armFirst,
    );

    expect(mipsFirstReport.uimage_headers.total).toBe(5);
    expect(armFirstReport.uimage_headers.total).toBe(5);
    expect(mipsFirstReport.uimage_headers.items[0]?.ih_arch_name).toBe("mips");
    expect(families(mipsFirstReport)).toEqual(["arm", "mips"]);
    expect(families(armFirstReport)).toEqual(["arm", "mips"]);
    expect(
      mipsFirstReport.candidates.find(
        (candidate) =>
          candidate.detector === "uimage-header" &&
          candidate.cpu_family === "arm",
      )?.rank,
    ).toBeLessThan(
      mipsFirstReport.candidates.find(
        (candidate) =>
          candidate.detector === "uimage-header" &&
          candidate.cpu_family === "mips",
      )?.rank ?? 0,
    );
  });

  it("keeps the earlier file offset first when uImage architectures tie on verified header count", async () => {
    const armUImage = buildUImage({
      arch: 2,
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(0),
    });
    const mipsUImage = buildUImage({
      arch: 5,
      compression: 0,
      loadAddress: 0x80010000,
      entryPoint: 0x80010000,
      payload: Buffer.alloc(0),
    });
    const families = (
      report: Awaited<ReturnType<typeof scanFirmwareArchitectureCandidates>>,
    ) =>
      report.candidates
        .filter((candidate) => candidate.detector === "uimage-header")
        .map((candidate) => candidate.cpu_family);

    const mipsFirstReport = await scanFixture(
      "/tmp/tie-mips-first.bin",
      "2",
      Buffer.concat([mipsUImage, mipsUImage, armUImage, armUImage]),
    );
    const armFirstReport = await scanFixture(
      "/tmp/tie-arm-first.bin",
      "3",
      Buffer.concat([armUImage, armUImage, mipsUImage, mipsUImage]),
    );

    expect(mipsFirstReport.uimage_headers.total).toBe(4);
    expect(armFirstReport.uimage_headers.total).toBe(4);
    expect(mipsFirstReport.uimage_headers.items[0]?.ih_arch_name).toBe("mips");
    expect(armFirstReport.uimage_headers.items[0]?.ih_arch_name).toBe("arm");
    expect(families(mipsFirstReport)).toEqual(["mips", "arm"]);
    expect(families(armFirstReport)).toEqual(["arm", "mips"]);
    expect(
      mipsFirstReport.candidates
        .filter((candidate) => candidate.detector === "uimage-header")
        .map((candidate) => candidate.locations[0]?.start),
    ).toEqual([0, 128]);
    expect(
      armFirstReport.candidates
        .filter((candidate) => candidate.detector === "uimage-header")
        .map((candidate) => candidate.locations[0]?.start),
    ).toEqual([0, 128]);
  });

  it("recognizes x86_64 leave;ret functions, keeps uImage ppc width unknown, and preserves MIPS n32 ELF declarations", async () => {
    const x64LeaveBlob = Buffer.alloc(128, 0x90);
    for (let i = 0; i < 5; i += 1) {
      const fn = i * 16;
      Buffer.from([0x55, 0x48, 0x89, 0xe5]).copy(x64LeaveBlob, fn);
      Buffer.from([0xc9, 0xc3]).copy(x64LeaveBlob, fn + 8);
    }
    const x64Report = await scanFixture(
      "/tmp/x64-leave.bin",
      "a",
      x64LeaveBlob,
    );
    expect(x64Report.instruction_census.leader_profile_id).toBe("x86_64-le");
    expect(x64Report.candidates[0]).toMatchObject({
      cpu_family: "x86_64",
      word_size: 64,
      byte_order: "little",
      detector: "instruction-signature-census",
    });
    const x86Profile = x64Report.instruction_census.profiles.find(
      (p) => p.profile_id === "x86-le",
    );
    expect(x86Profile).toMatchObject({
      distinct_signatures_matched: 1,
      meets_threshold: false,
    });

    const endingsOnly = Buffer.alloc(128, 0x90);
    for (let i = 0; i < 6; i += 1) {
      Buffer.from([0xc9, 0xc3, 0x5d, 0xc3]).copy(endingsOnly, i * 8);
    }
    const endingsReport = await scanFixture(
      "/tmp/endings-only.bin",
      "b",
      endingsOnly,
    );
    expect(endingsReport.status).toBe("unknown");

    const ppcUImage = buildUImage({
      arch: 7, // IH_ARCH_PPC
      compression: 0,
      loadAddress: 0x0000_0000,
      entryPoint: 0x0000_0000,
      payload: Buffer.alloc(16, 0),
    });
    const ppcUImageReport = await scanFixture(
      "/tmp/ppc.uimage",
      "c",
      ppcUImage,
    );
    expect(ppcUImageReport.candidates[0]).toMatchObject({
      cpu_family: "powerpc",
      word_size: "unknown",
      byte_order: "big",
      detector: "uimage-header",
      raw_binary_support: {
        admitted_today: false,
        rizin_decoder_hint: null,
      },
    });

    const mipsN32 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8, // EM_MIPS
      flags: 0x8000_0020,
    });
    const n32Report = await scanFixture("/tmp/mips-n32.elf", "d", mipsN32);
    expect(n32Report.elf_census.tallies[0]).toMatchObject({
      machine: 8,
      cpu_family: "mips",
      elf_class: 32,
      byte_order: "big",
      mips_declarations: {
        arch_bits: 64,
        abi: "n32",
        mode_32bit: false,
        raw_arch_abi_flags: "0x80000020",
      },
    });
    expect(n32Report.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: 64,
      byte_order: "big",
      detector: "embedded-elf-census",
      raw_binary_support: {
        rizin_decoder_hint: { asm_arch: "mips", asm_bits: 64 },
      },
    });

    const mipsO32 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8,
      flags: 0x5000_1001, // EF_MIPS_ARCH_32 | EF_MIPS_ABI_O32 | EF_MIPS_NOREORDER
    });
    const mixedMips = Buffer.concat([mipsO32, Buffer.alloc(32, 0), mipsN32]);
    const mixedMipsReport = await scanFixture(
      "/tmp/mixed-mips-o32-n32.bin",
      "e",
      mixedMips,
    );
    expect(mixedMipsReport.elf_census).toMatchObject({
      total_valid_headers: 2,
      distinct_buckets: 2,
      consensus: "mixed",
    });
    expect(
      mixedMipsReport.candidates.some(
        (c) => c.detector === "embedded-elf-census",
      ),
    ).toBe(false);

    const badMipsFlags = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8,
      flags: 0x5000_0020,
    });
    const badMipsReport = await scanFixture(
      "/tmp/contradictory-mips.elf",
      "f",
      badMipsFlags,
    );
    expect(badMipsReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: "unknown",
      raw_binary_support: { rizin_decoder_hint: null },
    });
  });

  it("keeps MIPS instruction-census word_size unknown and separates ARM header ambiguity from A32 census mode", async () => {
    const mipsBeCode = Buffer.alloc(128, 0);
    const mipsLeCode = Buffer.alloc(128, 0);
    for (let i = 0; i < 6; i += 1) {
      const off = i * 12;
      mipsBeCode.writeUInt32BE(0x27bdffe0, off);
      mipsBeCode.writeUInt32BE(0x03e00008, off + 4);
      mipsLeCode.writeUInt32LE(0x27bdffe0, off);
      mipsLeCode.writeUInt32LE(0x03e00008, off + 4);
    }
    const mipsBeReport = await scanFixture(
      "/tmp/mips-be-code.bin",
      "1",
      mipsBeCode,
    );
    expect(mipsBeReport.instruction_census.leader_profile_id).toBe("mips-be");
    expect(mipsBeReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: "unknown",
      byte_order: "big",
      detector: "instruction-signature-census",
      raw_binary_support: {
        admitted_today: false,
        rizin_decoder_hint: null,
      },
    });
    const mipsLeReport = await scanFixture(
      "/tmp/mips-le-code.bin",
      "2",
      mipsLeCode,
    );
    expect(mipsLeReport.instruction_census.leader_profile_id).toBe("mips-le");
    expect(mipsLeReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: "unknown",
      byte_order: "little",
      raw_binary_support: { rizin_decoder_hint: null },
    });

    const armLeElf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: true,
      machine: 40, // EM_ARM
    });
    const armElfReport = await scanFixture(
      "/tmp/cortexm-or-a32.elf",
      "3",
      armLeElf,
    );
    expect(armElfReport.candidates[0]).toMatchObject({
      cpu_family: "arm",
      isa_mode: "unknown",
      word_size: 32,
      byte_order: "little",
      detector: "embedded-elf-census",
      raw_binary_support: {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: null,
      },
    });

    const armUImage = buildUImage({
      arch: 2, // IH_ARCH_ARM
      compression: 0,
      loadAddress: 0x08000000,
      entryPoint: 0x08000101,
      payload: Buffer.alloc(16, 0),
    });
    const armUImageReport = await scanFixture(
      "/tmp/arm.uimage",
      "4",
      armUImage,
    );
    expect(armUImageReport.candidates[0]).toMatchObject({
      cpu_family: "arm",
      isa_mode: "unknown",
      detector: "uimage-header",
      raw_binary_support: {
        admitted_today: false,
        open_binary_arguments: null,
        rizin_decoder_hint: null,
      },
    });

    const armA32Code = Buffer.alloc(128, 0);
    for (let i = 0; i < 5; i += 1) {
      const off = i * 12;
      armA32Code.writeUInt32LE(0xe92d4010, off);
      armA32Code.writeUInt32LE(0xe8bd8010, off + 4);
      armA32Code.writeUInt32LE(0xe12fff1e, off + 8);
    }
    const armA32Report = await scanFixture("/tmp/a32.bin", "5", armA32Code);
    expect(armA32Report.instruction_census.leader_profile_id).toBe(
      "arm-a32-le",
    );
    expect(armA32Report.candidates[0]).toMatchObject({
      cpu_family: "arm",
      isa_mode: "arm",
      word_size: 32,
      byte_order: "little",
      raw_binary_support: {
        admitted_today: true,
        open_binary_arguments: {
          format: "raw-binary",
          architecture: "arm",
          entry_point_required: true,
        },
        rizin_decoder_hint: { asm_arch: "arm", asm_bits: 32 },
      },
    });

    const mips16Elf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8, // EM_MIPS
      flags: 0x7400_1000, // EF_MIPS_ARCH_32R2 | EF_MIPS_ARCH_ASE_M16 | EF_MIPS_ABI_O32
    });
    const mips16Report = await scanFixture("/tmp/mips16.elf", "6", mips16Elf);
    expect(mips16Report.elf_census.tallies[0]).toMatchObject({
      mips_declarations: {
        arch_bits: 32,
        abi: "o32",
        isa_encoding: "mips16",
        raw_arch_abi_flags: "0x74001000",
      },
    });
    expect(mips16Report.candidates[0]).toMatchObject({
      cpu_family: "mips",
      isa_mode: "unknown",
      word_size: 32,
      raw_binary_support: {
        admitted_today: false,
        rizin_decoder_hint: null,
      },
    });
    const mipsStd32r2 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8,
      flags: 0x7000_1000, // EF_MIPS_ARCH_32R2 | EF_MIPS_ABI_O32
    });
    const mixedMips16 = Buffer.concat([
      mipsStd32r2,
      Buffer.alloc(32, 0),
      mips16Elf,
    ]);
    const mixedMips16Report = await scanFixture(
      "/tmp/mixed-mips16.bin",
      "7",
      mixedMips16,
    );
    expect(mixedMips16Report.elf_census.consensus).toBe("mixed");
  });
});
