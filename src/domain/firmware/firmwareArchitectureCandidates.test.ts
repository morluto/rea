import { describe, expect, it, vi } from "vitest";
import { buildUImage } from "../../../tests/fixtures/uimage.js";
import {
  FIRMWARE_DETECTOR_IDS,
  firmwareArchitectureCandidatesSchema,
  buildRawBinarySuggestion,
} from "./firmwareArchitectureCandidates.js";
import {
  HEADER_SCAN_WINDOW_BYTES,
  MAX_RETAINED_ELF_TALLIES,
  MAX_RETAINED_UIMAGE_HEADERS,
  MAX_RETAINED_VECTOR_TABLES,
  scanUImageHeaders,
} from "./firmwareArchitectureHeaderDetectors.js";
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
  /** Fill reserved slots 7-10 with a handler, as the Pico SDK does. */
  readonly reservedHandler?: boolean;
}): Buffer => {
  const base = options?.baseAddress ?? 0x08000000;
  const pad = options?.headerPadBytes ?? 0;
  const image = Buffer.alloc(pad + 512, 0);
  if (pad > 0) image.fill(0xaa, 0, pad);
  const vt = pad;
  image.writeUInt32LE(0x20020000, vt + 0); // Initial SP in SRAM
  image.writeUInt32LE((base + vt + 0x100) | 1, vt + 4); // Reset
  image.writeUInt32LE((base + vt + 0x120) | 1, vt + 8); // NMI
  image.writeUInt32LE((base + vt + 0x124) | 1, vt + 12); // HardFault
  image.writeUInt32LE((base + vt + 0x130) | 1, vt + 44); // SVCall
  image.writeUInt32LE((base + vt + 0x138) | 1, vt + 56); // PendSV
  image.writeUInt32LE((base + vt + 0x140) | 1, vt + 60); // SysTick
  if (options?.reservedHandler === true)
    for (const slot of [7, 8, 9, 10])
      image.writeUInt32LE((base + vt + 0x144) | 1, vt + slot * 4);
  // Emit a few Thumb functions: push {r4, lr} (0xb510), nop (0xbf00), pop {r4, pc} (0xbd10), bx lr (0x4770)
  for (let i = 0; i < 6; i += 1) {
    const fnOff = vt + 0x100 + i * 8;
    image.writeUInt16LE(0xb510, fnOff);
    image.writeUInt16LE(0xbf00, fnOff + 2);
    image.writeUInt16LE(0xbd10, fnOff + 4);
    image.writeUInt16LE(0x4770, fnOff + 6);
  }
  return image;
};

describe("scanFirmwareArchitectureCandidates", () => {
  it("parses embedded U-Boot uImage headers at non-zero offsets and qualifies payload-relative addresses", async () => {
    const prefix = Buffer.alloc(256, 0xff);
    // arch=5 (mips), compression=3 (lzma)
    const uimage = buildUImage({
      arch: 5,
      compression: 3,
      loadAddress: 0x80010000,
      entryPoint: 0x80010400,
      name: "OpenWrt MIPS Kernel",
      payload: Buffer.from("compressed-payload-bytes"),
    });
    const combined = Buffer.concat([prefix, uimage]);
    const report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/router.bin",
        sha256: "a".repeat(64),
        bytes: combined.length,
      },
      prefixBytes: combined,
    });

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
    const majorityReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/rootfs.bin",
        sha256: "b".repeat(64),
        bytes: majorityBlob.length,
      },
      prefixBytes: majorityBlob,
    });
    expect(majorityReport.elf_census.consensus).toBe("majority");
    expect(majorityReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: 32,
      byte_order: "big",
      detector: "embedded-elf-census",
      confidence: "observed",
    });

    const tiedBlob = Buffer.concat([mipsBe1, Buffer.alloc(32, 0), armLe]);
    const tiedReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mixed.bin",
        sha256: "c".repeat(64),
        bytes: tiedBlob.length,
      },
      prefixBytes: tiedBlob,
    });
    expect(tiedReport.elf_census.consensus).toBe("mixed");
    expect(
      tiedReport.candidates.some((c) => c.detector === "embedded-elf-census"),
    ).toBe(false);
    expect(
      tiedReport.limitations.some((l) => l.includes("no strict majority")),
    ).toBe(true);

    // x32 ABI (ELFCLASS32 + EM_X86_64 = 62) retains elf_class 32 in tallies while deriving 64-bit decoder hints.
    const x32Elf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: true,
      machine: 62, // EM_X86_64
    });
    const x32Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/x32.elf",
        sha256: "d".repeat(64),
        bytes: x32Elf.length,
      },
      prefixBytes: x32Elf,
    });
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

    // Distinct ELF e_machine buckets beyond MAX_RETAINED_ELF_TALLIES remain bounded inline while preserving full consensus counts.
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
    const manyElfReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/many-elf-machines.bin",
        sha256: "e".repeat(64),
        bytes: manyElfBlob.length,
      },
      prefixBytes: manyElfBlob,
    });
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
    const stmReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/stm32.bin",
        sha256: "d".repeat(64),
        bytes: stm32.length,
      },
      prefixBytes: stm32,
    });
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
      headerPadBytes: 0x100, // 256-byte boot2 stage
      reservedHandler: true,
    });
    const rpReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/rp2040.bin",
        sha256: "e".repeat(64),
        bytes: rp2040.length,
      },
      prefixBytes: rp2040,
    });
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

    // A reserved slot outside the Reset region is not an M-profile table.
    const foreign = buildCortexMImage({ baseAddress: 0x08000000 });
    foreign.writeUInt32LE(0x20000001, 32);
    const foreignReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/foreign-reserved.bin",
        sha256: "f".repeat(64),
        bytes: foreign.length,
      },
      prefixBytes: foreign,
    });
    expect(
      foreignReport.candidates.some(
        (c) => c.detector === "cortex-m-vector-table",
      ),
    ).toBe(false);
  });
});

/** An ESP-IDF image: header, one segment header and 16 bytes of data. */
const buildEspImage = (chipId: number, entry: number): Buffer => {
  const image = Buffer.alloc(24 + 8 + 16, 0);
  image[0] = 0xe9; // magic
  image[1] = 1; // segment count
  image[2] = 2; // DIO
  image[3] = 0x20; // 4 MiB, 40 MHz
  image.writeUInt32LE(entry, 4);
  image[8] = 0xee; // wp_pin
  image.writeUInt16LE(chipId, 12);
  image.writeUInt32LE(0x3fff0000, 24); // load address
  image.writeUInt32LE(16, 28); // segment length
  return image;
};

describe("scanFirmwareArchitectureCandidates ESP-IDF image headers", () => {
  const scan = (bytes: Buffer) =>
    scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/esp.bin",
        sha256: "a".repeat(64),
        bytes: bytes.length,
      },
      prefixBytes: bytes,
    });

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
      aarch64.writeUInt32LE(0xa9bf7bfd, base); // stp x29, x30, [sp, #-16]!
      aarch64.writeUInt32LE(0xd503233f, base + 4); // paciasp
      aarch64.writeUInt32LE(0xd65f03c0, base + 8); // ret
    }
    const arm64Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/bl31.bin",
        sha256: "1".repeat(64),
        bytes: aarch64.length,
      },
      prefixBytes: aarch64,
    });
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
      ppc.writeUInt32BE(0x9421ffe0, base); // stwu r1, -32(r1)
      ppc.writeUInt32BE(0x7c0802a6, base + 4); // mflr r0
      ppc.writeUInt32BE(0x4e800020, base + 8); // blr
    }
    const ppcReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/uboot-ppc.bin",
        sha256: "2".repeat(64),
        bytes: ppc.length,
      },
      prefixBytes: ppc,
    });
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

    // Shared PPC32/PPC64 mflr r0 + blr sequences keep word_size unknown rather than claiming 32-bit PPC.
    const ppc64Shared = Buffer.alloc(128, 0);
    for (let i = 0; i < 6; i += 1) {
      const base = i * 16;
      ppc64Shared.writeUInt32BE(0xf821ffe1, base); // stdu r1, -32(r1)
      ppc64Shared.writeUInt32BE(0x7c0802a6, base + 4); // mflr r0
      ppc64Shared.writeUInt32BE(0x4e800020, base + 8); // blr
    }
    const ppc64Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/skiboot-ppc64.bin",
        sha256: "2".repeat(64),
        bytes: ppc64Shared.length,
      },
      prefixBytes: ppc64Shared,
    });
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
      const report = await scanFirmwareArchitectureCandidates({
        artifact: {
          path: `/tmp/${label}.bin`,
          sha256: "f".repeat(64),
          bytes: buf.length,
        },
        prefixBytes: buf,
      });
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
    // 20 AArch64 `ret` words (single signature family -> unqualified)
    for (let i = 0; i < 20; i += 1) {
      blob.writeUInt32LE(0xd65f03c0, i * 4);
    }
    // 4 PowerPC prologue/return groups = 12 qualifying hits across 3 signature families
    for (let g = 0; g < 4; g += 1) {
      const base = 80 + g * 12;
      blob.writeUInt32BE(0x9421ffe0, base); // stwu r1, -32(r1)
      blob.writeUInt32BE(0x7c0802a6, base + 4); // mflr r0
      blob.writeUInt32BE(0x4e800020, base + 8); // blr
    }

    const report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/ppc-with-ret-padding.bin",
        sha256: "3".repeat(64),
        bytes: blob.length,
      },
      prefixBytes: blob,
    });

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
      thumbOnly.writeUInt16LE(0xb510, off); // push {r4, lr}
      thumbOnly.writeUInt16LE(0xbf00, off + 2); // nop
      thumbOnly.writeUInt16LE(0xbd10, off + 4); // pop {r4, pc}
      thumbOnly.writeUInt16LE(0x4770, off + 6); // bx lr
    }

    const report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/thumb-fragment.bin",
        sha256: "4".repeat(64),
        bytes: thumbOnly.length,
      },
      prefixBytes: thumbOnly,
    });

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
      rvCompressed.writeUInt16LE(0x7179, off); // c.addi16sp sp, -32 (valid in RV32C and RV64C)
      rvCompressed.writeUInt16LE(0x8082, off + 2); // c.jr ra (valid in RV32C and RV64C)
    }

    const report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/rv64-fragment.bin",
        sha256: "5".repeat(64),
        bytes: rvCompressed.length,
      },
      prefixBytes: rvCompressed,
    });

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
    const elfReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/rv64-elf.bin",
        sha256: "6".repeat(64),
        bytes: rv64Elf.length,
      },
      prefixBytes: rv64Elf,
    });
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
      arch: 2, // arm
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
    // Place 4-byte uImage magic across window 0 -> window 1 boundary (3 bytes in window 0, 1 byte in window 1)
    const straddleUImageOffset = HEADER_SCAN_WINDOW_BYTES - 3;
    uimage.copy(buf, straddleUImageOffset);
    // Place 4-byte ELF magic across window 1 -> window 2 boundary (1 byte in window 1, 3 bytes in window 2)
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

    const fullReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/straddle.bin",
        sha256: "7".repeat(64),
        bytes: buf.length,
      },
      prefixBytes: buf,
    });
    expect(fullReport.uimage_headers.total).toBe(1);
    expect(fullReport.elf_census.total_valid_headers).toBe(1);
    expect(fullReport.elf_census.tallies[0]?.sample_locations[0]?.start).toBe(
      straddleElfOffset,
    );
  });

  it("proposes CPU families declared past the 64-item uImage display sample and reports omitted vector-table locations honestly", async () => {
    const armUImage = buildUImage({
      arch: 2, // arm
      compression: 0,
      loadAddress: 0x80008000,
      entryPoint: 0x80008000,
      payload: Buffer.alloc(0),
    });
    const mipsUImage = buildUImage({
      arch: 5, // mips
      compression: 0,
      loadAddress: 0x80010000,
      entryPoint: 0x80010000,
      payload: Buffer.alloc(0),
    });

    const parts: Buffer[] = [];
    for (let i = 0; i < MAX_RETAINED_UIMAGE_HEADERS; i += 1) {
      parts.push(armUImage);
    }
    parts.push(mipsUImage); // Header #65 with a distinct CPU family
    const multiUImageBlob = Buffer.concat(parts);

    const uimageReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/65-uimages.bin",
        sha256: "8".repeat(64),
        bytes: multiUImageBlob.length,
      },
      prefixBytes: multiUImageBlob,
    });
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

    // Build 10 valid 128-byte aligned Cortex-M vector tables within a 4 KiB image
    const totalTables = MAX_RETAINED_VECTOR_TABLES + 2;
    const vtImage = Buffer.alloc(4096, 0);
    for (let t = 0; t < totalTables; t += 1) {
      const vt = t * 128;
      vtImage.writeUInt32LE(0x20020000, vt + 0); // Initial SP
      vtImage.writeUInt32LE((0x08000800 + t * 16) | 1, vt + 4); // Reset
      vtImage.writeUInt32LE((0x08000804 + t * 16) | 1, vt + 8); // NMI
      vtImage.writeUInt32LE((0x08000808 + t * 16) | 1, vt + 12); // HardFault
    }

    const vtReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/multi-vt.bin",
        sha256: "9".repeat(64),
        bytes: vtImage.length,
      },
      prefixBytes: vtImage,
    });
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

  it("recognizes x86_64 leave;ret functions, keeps uImage ppc width unknown, and preserves MIPS n32 ELF declarations", async () => {
    // 1. Headerless x86_64 functions using `push rbp; mov rbp, rsp` (55 48 89 e5) + `leave; ret` (c9 c3)
    const x64LeaveBlob = Buffer.alloc(128, 0x90);
    for (let i = 0; i < 5; i += 1) {
      const fn = i * 16;
      Buffer.from([0x55, 0x48, 0x89, 0xe5]).copy(x64LeaveBlob, fn);
      Buffer.from([0xc9, 0xc3]).copy(x64LeaveBlob, fn + 8);
    }
    const x64Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/x64-leave.bin",
        sha256: "a".repeat(64),
        bytes: x64LeaveBlob.length,
      },
      prefixBytes: x64LeaveBlob,
    });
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

    // Shared epilogues (`leave; ret` + `pop rbp/ebp; ret`) without width-specific prologues stay unknown.
    const endingsOnly = Buffer.alloc(128, 0x90);
    for (let i = 0; i < 6; i += 1) {
      Buffer.from([0xc9, 0xc3, 0x5d, 0xc3]).copy(endingsOnly, i * 8);
    }
    const endingsReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/endings-only.bin",
        sha256: "b".repeat(64),
        bytes: endingsOnly.length,
      },
      prefixBytes: endingsOnly,
    });
    expect(endingsReport.status).toBe("unknown");

    // 2. U-Boot uImage with ih_arch = 7 (ppc) preserves unknown word_size rather than guessing 32-bit PowerPC.
    const ppcUImage = buildUImage({
      arch: 7, // IH_ARCH_PPC
      compression: 0,
      loadAddress: 0x0000_0000,
      entryPoint: 0x0000_0000,
      payload: Buffer.alloc(16, 0),
    });
    const ppcUImageReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/ppc.uimage",
        sha256: "c".repeat(64),
        bytes: ppcUImage.length,
      },
      prefixBytes: ppcUImage,
    });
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

    // 3. ELFCLASS32 MIPS n32 (EF_MIPS_ARCH_64R2 | EF_MIPS_ABI2 = 0x80000020) derives 64-bit ISA width and buckets separately from o32.
    const mipsN32 = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8, // EM_MIPS
      flags: 0x8000_0020,
    });
    const n32Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mips-n32.elf",
        sha256: "d".repeat(64),
        bytes: mipsN32.length,
      },
      prefixBytes: mipsN32,
    });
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
    const mixedMipsReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mixed-mips-o32-n32.bin",
        sha256: "e".repeat(64),
        bytes: mixedMips.length,
      },
      prefixBytes: mixedMips,
    });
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

    // Contradictory ELF32 MIPS flags (EF_MIPS_ARCH_32 | EF_MIPS_ABI2) leave word_size unknown.
    const badMipsFlags = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8,
      flags: 0x5000_0020,
    });
    const badMipsReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/contradictory-mips.elf",
        sha256: "f".repeat(64),
        bytes: badMipsFlags.length,
      },
      prefixBytes: badMipsFlags,
    });
    expect(badMipsReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: "unknown",
      raw_binary_support: { rizin_decoder_hint: null },
    });
  });

  it("keeps MIPS instruction-census word_size unknown and separates ARM header ambiguity from A32 census mode", async () => {
    // 1. Shared MIPS32/MIPS64 prologue/return encodings (`addiu $sp, $sp, -32` + `jr $ra`) keep word_size unknown.
    const mipsBeCode = Buffer.alloc(128, 0);
    const mipsLeCode = Buffer.alloc(128, 0);
    for (let i = 0; i < 6; i += 1) {
      const off = i * 12;
      mipsBeCode.writeUInt32BE(0x27bdffe0, off); // addiu $sp, $sp, -32
      mipsBeCode.writeUInt32BE(0x03e00008, off + 4); // jr $ra
      mipsLeCode.writeUInt32LE(0x27bdffe0, off);
      mipsLeCode.writeUInt32LE(0x03e00008, off + 4);
    }
    const mipsBeReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mips-be-code.bin",
        sha256: "1".repeat(64),
        bytes: mipsBeCode.length,
      },
      prefixBytes: mipsBeCode,
    });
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
    const mipsLeReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mips-le-code.bin",
        sha256: "2".repeat(64),
        bytes: mipsLeCode.length,
      },
      prefixBytes: mipsLeCode,
    });
    expect(mipsLeReport.instruction_census.leader_profile_id).toBe("mips-le");
    expect(mipsLeReport.candidates[0]).toMatchObject({
      cpu_family: "mips",
      word_size: "unknown",
      byte_order: "little",
      raw_binary_support: { rizin_decoder_hint: null },
    });

    // 2. Little-endian EM_ARM ELF headers and arm uImage headers do not distinguish ARM-state vs Thumb-state.
    const armLeElf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: true,
      machine: 40, // EM_ARM
    });
    const armElfReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/cortexm-or-a32.elf",
        sha256: "3".repeat(64),
        bytes: armLeElf.length,
      },
      prefixBytes: armLeElf,
    });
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
    const armUImageReport = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/arm.uimage",
        sha256: "4".repeat(64),
        bytes: armUImage.length,
      },
      prefixBytes: armUImage,
    });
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

    // 3. Explicit 32-bit ARM-state opcode censuses (`arm-a32-le`) still propose ARM-state raw-binary admission.
    const armA32Code = Buffer.alloc(128, 0);
    for (let i = 0; i < 5; i += 1) {
      const off = i * 12;
      armA32Code.writeUInt32LE(0xe92d4010, off); // push {r4, lr}
      armA32Code.writeUInt32LE(0xe8bd8010, off + 4); // pop {r4, pc}
      armA32Code.writeUInt32LE(0xe12fff1e, off + 8); // bx lr
    }
    const armA32Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/a32.bin",
        sha256: "5".repeat(64),
        bytes: armA32Code.length,
      },
      prefixBytes: armA32Code,
    });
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

    // 4. MIPS16 ELF headers (e_flags = 0x74001000) preserve isa_encoding: "mips16", bucket separately from standard 0x70001000, and leave isa_mode unknown
    const mips16Elf = buildMinimalElfHeader({
      elfClass: 32,
      littleEndian: false,
      machine: 8, // EM_MIPS
      flags: 0x7400_1000, // EF_MIPS_ARCH_32R2 | EF_MIPS_ARCH_ASE_M16 | EF_MIPS_ABI_O32
    });
    const mips16Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mips16.elf",
        sha256: "6".repeat(64),
        bytes: mips16Elf.length,
      },
      prefixBytes: mips16Elf,
    });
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
    const mixedMips16Report = await scanFirmwareArchitectureCandidates({
      artifact: {
        path: "/tmp/mixed-mips16.bin",
        sha256: "7".repeat(64),
        bytes: mixedMips16.length,
      },
      prefixBytes: mixedMips16,
    });
    expect(mixedMips16Report.elf_census.consensus).toBe("mixed");
  });
});
