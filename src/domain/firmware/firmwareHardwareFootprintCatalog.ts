import { readUint32At } from "../binaryContainer.js";
import { decodeArmArVectorSlots } from "./firmwareArmArVector.js";
import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintMmioAperture,
  type FootprintRecommendedProbe,
  type FootprintSocFamilyMatch,
} from "./firmwareHardwareFootprint.js";
import { resolveRiscvTrapTableOffset } from "./firmwareHardwareFootprintRiscv.js";

const allowsArch = (
  hint: FootprintArchitecture | null,
  target: FootprintArchitecture,
): boolean => hint === null || hint === target;

const probeCortexMHeader = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
): FootprintArchitectureCandidate | null => {
  if (!allowsArch(architectureHint, "arm-thumb")) return null;
  const w0 = readUint32At(scanBytes, 0, true);
  const w1 = readUint32At(scanBytes, 4, true);
  const w2 = readUint32At(scanBytes, 8, true);
  const w3 = readUint32At(scanBytes, 12, true);
  const sramSp = w0 >= 0x1000_0000 && w0 <= 0x3fff_ffff && (w0 & 0x3) === 0;
  const thumbReset = (w1 & 1) === 1 && w1 > 0x8 && w1 < 0xffff_fffe;
  if (!sramSp || !thumbReset) return null;

  const resetCleared = BigInt((w1 & ~1) >>> 0);
  const derivedBase = baseAddressHint ?? resetCleared & 0xfff0_0000n;
  const extraHandlers = (w2 & 1) === 1 && (w3 & 1) === 1;
  const obs = [
    `Word 0 InitialSP=${formatFootprintHex(BigInt(w0))} (4-byte aligned SRAM stack top)`,
    `Word 1 Reset=${formatFootprintHex(resetCleared)} (Thumb bit 0 set)`,
  ];
  if (extraHandlers) {
    obs.push(
      "Words 2..3 (NMI, HardFault) also hold odd Thumb handler addresses",
    );
  }
  return {
    architecture: "arm-thumb",
    endianness: "little",
    candidate_base_address: formatFootprintHex(derivedBase),
    initial_stack_pointer: formatFootprintHex(BigInt(w0)),
    entry_address: formatFootprintHex(resetCleared),
    score: extraHandlers ? 96 : 86,
    basis:
      architectureHint === "arm-thumb"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: obs,
  };
};

const isA32VectorWord = (w: number): boolean =>
  w >>> 24 === 0xea ||
  (w & 0xff7f_f000) >>> 0 === 0xe51f_f000 ||
  (w & 0xfff0_f000) >>> 0 === 0xe3a0_f000;

const decodeA32ResetSlot0 = (scanBytes: Buffer, vtorAddress: number) =>
  decodeArmArVectorSlots({
    tableBytes: scanBytes,
    vectorTableOffset: 0,
    vtorAddress,
    entryCount: 1,
    anomalies: [],
  }).slots[0];

const resolveA32BaseAndEntry = (
  scanBytes: Buffer,
  baseAddressHint: bigint | null,
): {
  readonly candidateBase: string | null;
  readonly entryAddr: string | null;
} => {
  const probe0 = decodeA32ResetSlot0(scanBytes, 0);
  const isAbsEncoding =
    probe0?.encoding === "ldr_pc_literal" || probe0?.encoding === "mov_pc_imm";
  const absReset =
    isAbsEncoding && probe0.target_code_address !== null
      ? BigInt(probe0.target_code_address)
      : null;
  const baseBig =
    baseAddressHint ?? (absReset === null ? null : absReset & 0xfff0_0000n);
  if (baseBig === null) return { candidateBase: null, entryAddr: null };
  const targetHex =
    decodeA32ResetSlot0(scanBytes, Number(baseBig))?.target_code_address ??
    null;
  return {
    candidateBase: formatFootprintHex(baseBig),
    entryAddr:
      targetHex === null ? null : formatFootprintHex(BigInt(targetHex)),
  };
};

const probeArmA32Header = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
): FootprintArchitectureCandidate | null => {
  if (
    !allowsArch(architectureHint, "arm-a32") ||
    (baseAddressHint !== null && baseAddressHint > 0xffff_ffffn)
  ) {
    return null;
  }
  const w0 = readUint32At(scanBytes, 0, true);
  const w1 = readUint32At(scanBytes, 4, true);
  const w2 = readUint32At(scanBytes, 8, true);
  if (!isA32VectorWord(w0) || (!isA32VectorWord(w1) && !isA32VectorWord(w2))) {
    return null;
  }
  const { candidateBase, entryAddr } = resolveA32BaseAndEntry(
    scanBytes,
    baseAddressHint,
  );
  return {
    architecture: "arm-a32",
    endianness: "little",
    candidate_base_address: candidateBase,
    initial_stack_pointer: null,
    entry_address: entryAddr,
    score: 88,
    basis:
      architectureHint === "arm-a32"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: [
      `Offset 0x00 holds A32 exception vector instruction (${formatFootprintHex(BigInt(w0))})`,
    ],
  };
};

const isEven24BitPtr = (w: number, minVal: number): boolean =>
  w >= minVal && w < 0x0100_0000 && (w & 1) === 0;

const probeM68kHeader = (
  scanBytes: Buffer,
  architectureHint: FootprintArchitecture | null,
  baseAddressHint: bigint | null,
  hadCortexM: boolean,
): FootprintArchitectureCandidate | null => {
  if (hadCortexM || !allowsArch(architectureHint, "m68k")) return null;
  const w0Be = readUint32At(scanBytes, 0, false);
  const w1Be = readUint32At(scanBytes, 4, false);
  if (!isEven24BitPtr(w0Be, 2) || !isEven24BitPtr(w1Be, 8)) return null;
  return {
    architecture: "m68k",
    endianness: "big",
    candidate_base_address: formatFootprintHex(
      baseAddressHint ?? BigInt(w1Be) & 0xfff0_0000n,
    ),
    initial_stack_pointer: formatFootprintHex(BigInt(w0Be)),
    entry_address: formatFootprintHex(BigInt(w1Be)),
    score: 78,
    basis:
      architectureHint === "m68k"
        ? "caller_hint"
        : "vector_header_and_instructions",
    supporting_observations: [
      `Big-endian InitialSSP=${formatFootprintHex(BigInt(w0Be))}, ResetPC=${formatFootprintHex(BigInt(w1Be))}`,
    ],
  };
};

export const probeLeadingVectorHeaders = (spec: {
  readonly scanOffset: number;
  readonly scanBytes: Buffer;
  readonly architectureHint: FootprintArchitecture | null;
  readonly baseAddressHint: bigint | null;
}): FootprintArchitectureCandidate[] => {
  if (spec.scanOffset !== 0 || spec.scanBytes.length < 16) return [];
  const found: FootprintArchitectureCandidate[] = [];
  const cm = probeCortexMHeader(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
  );
  if (cm !== null) found.push(cm);
  const a32 = probeArmA32Header(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
  );
  if (a32 !== null) found.push(a32);
  const m68k = probeM68kHeader(
    spec.scanBytes,
    spec.architectureHint,
    spec.baseAddressHint,
    cm !== null,
  );
  if (m68k !== null) found.push(m68k);
  return found;
};

export interface SocApertureRule {
  readonly familyId: FootprintSocFamilyMatch["family_id"];
  readonly displayName: string;
  readonly requiredArchs: readonly FootprintArchitecture[];
  readonly flashPrefix: bigint | null;
  readonly signaturePages: readonly bigint[];
  readonly minMatchedPages: number;
}

/** Table-driven SoC MMIO aperture signatures — every signature entry is normalized to its 4 KiB page base. */
export const SOC_APERTURE_CATALOG: readonly SocApertureRule[] = [
  {
    familyId: "stm32_gd32_cortex_m",
    displayName: "STMicroelectronics STM32 / GigaDevice GD32 Cortex-M family",
    requiredArchs: ["arm-thumb"],
    flashPrefix: 0x0800_0000n,
    signaturePages: [
      0x4002_1000n,
      0x4002_3000n,
      0x4001_1000n,
      0x4001_3000n,
      0x4000_3000n,
      0x5802_4000n,
    ],
    minMatchedPages: 1,
  },
  {
    familyId: "nordic_nrf5x",
    displayName: "Nordic Semiconductor nRF51 / nRF52 / nRF53 Cortex-M family",
    requiredArchs: ["arm-thumb"],
    flashPrefix: 0x0000_0000n,
    signaturePages: [
      0x1000_0000n,
      0x1000_1000n,
      0x4000_0000n,
      0x4000_2000n,
      0x4001_e000n,
    ],
    minMatchedPages: 2,
  },
  {
    familyId: "raspberry_pi_rp2040_rp2350",
    displayName: "Raspberry Pi RP2040 / RP2350 Dual-Core MCU family",
    requiredArchs: ["arm-thumb", "riscv32"],
    flashPrefix: 0x1000_0000n,
    signaturePages: [0xd000_0000n, 0x4000_8000n, 0x4000_c000n, 0x4001_4000n],
    minMatchedPages: 1,
  },
  {
    familyId: "espressif_esp32_family",
    displayName: "Espressif ESP32 (Xtensa LX6/LX7 or ESP32-C/H RISC-V) family",
    requiredArchs: ["xtensa", "riscv32"],
    flashPrefix: null,
    signaturePages: [
      0x3ff0_0000n,
      0x3ff4_0000n,
      0x3ff4_4000n,
      0x6000_0000n,
      0x6000_4000n,
      0x600c_0000n,
    ],
    minMatchedPages: 1,
  },
  {
    familyId: "nxp_imxrt_kinetis",
    displayName: "NXP i.MX RT / Kinetis Cortex-M crossover family",
    requiredArchs: ["arm-thumb"],
    flashPrefix: 0x6000_0000n,
    signaturePages: [0x400d_8000n, 0x401f_8000n, 0x4018_4000n],
    minMatchedPages: 1,
  },
  {
    familyId: "riscv_clint_plic_platform",
    displayName:
      "RISC-V CLINT + PLIC bare-metal SoC platform (SiFive FE310 / QEMU virt / GD32VF)",
    requiredArchs: ["riscv32", "riscv64"],
    flashPrefix: null,
    signaturePages: [
      0x0200_0000n,
      0x0200_4000n,
      0x0200_b000n,
      0x0c00_0000n,
      0x0c00_2000n,
      0x0c20_0000n,
    ],
    minMatchedPages: 1,
  },
];

export const classifyMmioPageRole = (
  page: bigint,
): FootprintMmioAperture["region_role"] | null => {
  if (page >= 0xe000_0000n && page <= 0xe00f_f000n) return "cortex_m_scs_ppb";
  if (page === 0xd000_0000n) return "rp2040_sio";
  if (page === 0x1000_0000n || page === 0x1000_1000n) return "ficr_uicr_config";
  if (isEspPeripheralPage(page)) return "esp_dport_or_periph";
  if (page >= 0x0200_0000n && page <= 0x0200_f000n) return "riscv_clint";
  if (page >= 0x0c00_0000n && page <= 0x0fff_f000n) return "riscv_plic";
  if (page >= 0x4000_0000n && page <= 0x5fff_f000n) {
    return "vendor_mmio_peripheral";
  }
  return null;
};

const isEspPeripheralPage = (page: bigint): boolean =>
  (page >= 0x3ff0_0000n && page <= 0x3ff7_f000n) ||
  (page >= 0x6000_0000n && page <= 0x600f_f000n);

const matchesRulePrefix = (
  rule: SocApertureRule,
  topCandidate: FootprintArchitectureCandidate | null,
  topBase: bigint | null,
): boolean => {
  if (
    topCandidate !== null &&
    !rule.requiredArchs.includes(topCandidate.architecture)
  ) {
    return false;
  }
  if (rule.flashPrefix === null || topBase === null) return true;
  return (topBase & 0xf000_0000n) === (rule.flashPrefix & 0xf000_0000n);
};

export const matchSocApertureRules = (
  topCandidate: FootprintArchitectureCandidate | null,
  observedPages: ReadonlySet<bigint>,
): FootprintSocFamilyMatch[] => {
  const topBase =
    topCandidate?.candidate_base_address !== null &&
    topCandidate?.candidate_base_address !== undefined
      ? BigInt(topCandidate.candidate_base_address)
      : null;
  const matches: FootprintSocFamilyMatch[] = [];
  for (const rule of SOC_APERTURE_CATALOG) {
    if (!matchesRulePrefix(rule, topCandidate, topBase)) continue;
    const matched: string[] = [];
    for (const sigPage of rule.signaturePages) {
      if (observedPages.has(sigPage)) {
        matched.push(formatFootprintHex(sigPage));
      }
    }
    if (matched.length >= rule.minMatchedPages) {
      matches.push({
        family_id: rule.familyId,
        display_name: rule.displayName,
        matched_apertures: matched,
        basis: "address_aperture_signature",
      });
    }
  }
  return matches;
};

const vectorProbeArch = (
  arch: FootprintArchitecture,
  fpuSetup: boolean,
): string | null => {
  if (arch === "arm-thumb") return fpuSetup ? "armv7e-m" : "armv7-m";
  if (arch === "arm-a32") return "arm-a-r";
  if (arch === "riscv32" || arch === "riscv64") return "riscv";
  if (arch === "m68k") return "m68k";
  return null;
};

const buildRawOpenBinaryProbe = (spec: {
  readonly artifactPath: string;
  readonly scanOffset: number;
  readonly topCandidate: FootprintArchitectureCandidate;
  readonly hasVectorTable: boolean;
  readonly fpuSetup: boolean;
}): FootprintRecommendedProbe | null => {
  const { topCandidate } = spec;
  if (topCandidate.candidate_base_address === null) return null;
  const baseVal = BigInt(topCandidate.candidate_base_address);
  if (baseVal > 0xffff_ffffn) return null;

  if (topCandidate.architecture === "arm-thumb") {
    const baseArgs = {
      path: spec.artifactPath,
      format: "raw-binary",
      architecture: "arm",
      architecture_variant: spec.fpuSetup ? "armv7e-m" : "armv7-m",
      base_address: topCandidate.candidate_base_address,
    };
    if (
      spec.scanOffset === 0 &&
      spec.hasVectorTable &&
      (baseVal & 0x7fn) === 0n
    ) {
      return {
        operation: "open_binary",
        reason:
          "Open deep static disassembly/decompilation as an ARM M-profile raw binary reading Reset from its vector table (adjust architecture_variant if the target uses armv6-m or armv8-m.main).",
        suggested_arguments: baseArgs,
      };
    }
    const entryHex = topCandidate.entry_address;
    const entryVal = entryHex === null ? null : BigInt(entryHex);
    if (
      entryHex !== null &&
      entryVal !== null &&
      entryVal <= 0xffff_ffffn &&
      (entryVal & 1n) === 0n
    ) {
      return {
        operation: "open_binary",
        reason:
          "Open deep static disassembly/decompilation as an ARM M-profile raw binary at the triaged base_address and even code entry_point.",
        suggested_arguments: { ...baseArgs, entry_point: entryHex },
      };
    }
    return null;
  }

  if (
    (topCandidate.architecture === "arm-a32" ||
      topCandidate.architecture === "m68k") &&
    spec.scanOffset === 0 &&
    topCandidate.entry_address === topCandidate.candidate_base_address
  ) {
    return {
      operation: "open_binary",
      reason:
        "Open deep static disassembly/decompilation as a raw binary mapped at entry_point.",
      suggested_arguments: {
        path: spec.artifactPath,
        format: "raw-binary",
        architecture: topCandidate.architecture === "arm-a32" ? "arm" : "m68k",
        entry_point: topCandidate.candidate_base_address,
      },
    };
  }
  return null;
};

const resolveVectorTableOffset = (spec: {
  readonly vecArch: string;
  readonly baseVal: bigint;
  readonly scanOffset: number;
  readonly artifactSizeBytes: number;
  readonly riscvMtvecAddress: bigint | null;
}): number | null => {
  if (spec.vecArch === "riscv") {
    return resolveRiscvTrapTableOffset(
      spec.riscvMtvecAddress,
      spec.baseVal,
      spec.artifactSizeBytes,
    );
  }
  if (spec.scanOffset !== 0) return null;
  const reqAlign =
    spec.vecArch === "arm-a-r" ? 0x1fn : spec.vecArch === "m68k" ? 0x3n : 0x7fn;
  const reqBytes = spec.vecArch === "arm-a-r" ? 32 : 8;
  return (spec.baseVal & reqAlign) === 0n && spec.artifactSizeBytes >= reqBytes
    ? 0
    : null;
};

export const buildRecommendedProbes = (spec: {
  readonly artifactPath: string;
  readonly artifactSizeBytes: number;
  readonly scanOffset: number;
  readonly topCandidate: FootprintArchitectureCandidate | null;
  readonly hasVectorTable: boolean;
  readonly fpuSetup: boolean;
  readonly riscvMtvecAddress: bigint | null;
}): FootprintRecommendedProbe[] => {
  const { topCandidate } = spec;
  if (topCandidate === null || topCandidate.candidate_base_address === null) {
    return [];
  }
  const baseHex = topCandidate.candidate_base_address;
  const baseVal = BigInt(baseHex);
  const probes: FootprintRecommendedProbe[] = [];

  const vecArch =
    spec.hasVectorTable && baseVal <= 0xffff_ffffn
      ? vectorProbeArch(topCandidate.architecture, spec.fpuSetup)
      : null;
  const vecOffset =
    vecArch === null
      ? null
      : resolveVectorTableOffset({
          vecArch,
          baseVal,
          scanOffset: spec.scanOffset,
          artifactSizeBytes: spec.artifactSizeBytes,
          riscvMtvecAddress: spec.riscvMtvecAddress,
        });
  if (vecArch !== null && vecOffset !== null) {
    probes.push({
      operation: "inspect_firmware_vector_table",
      reason:
        "Observed interrupt/trap vector structure; decode IRQ/trap handler targets with pre-filled architecture and base_address.",
      suggested_arguments: {
        path: spec.artifactPath,
        architecture: vecArch,
        base_address: baseHex,
        ...(vecOffset > 0 ? { vector_table_offset: vecOffset } : {}),
        detail: "summary",
      },
    });
  }

  const openProbe = buildRawOpenBinaryProbe({
    artifactPath: spec.artifactPath,
    scanOffset: spec.scanOffset,
    topCandidate,
    hasVectorTable: spec.hasVectorTable,
    fpuSetup: spec.fpuSetup,
  });
  if (openProbe !== null) {
    probes.push(openProbe);
  }
  return probes;
};
