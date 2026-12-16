import {
  formatFootprintHex,
  type FootprintArchitecture,
  type FootprintArchitectureCandidate,
  type FootprintRecommendedProbe,
  type FootprintSocFamilyMatch,
} from "./firmwareHardwareFootprint.js";
import { FIRMWARE_MMIO_BUDGETS, MAX_MMIO_FILE_BYTES } from "./firmwareMmio.js";
import {
  DEFAULT_VECTOR_TABLE_MAX_FILE_BYTES,
  MAX_VECTOR_TABLE_FILE_BYTES,
} from "./firmwareVectorTable.js";

/**
 * Relative ranking scores for firmware architecture candidates (0..100).
 * Leading vector-table headers outrank instruction-stream heuristics when both
 * match so an explicit exception table beats incidental opcode patterns.
 */
export const FOOTPRINT_CANDIDATE_SCORES = {
  cortexMHeaderWithCoreHandlers: 96,
  cortexMHeaderBasic: 86,
  armA32VectorHeader: 88,
  m68kVectorHeader: 78,
  riscvStreamBase: 65,
  riscvPerSignalStep: 4,
  riscvWidthSpecificMaxSignals: 2,
  riscvWidthSpecificPerSignal: 2,
  riscvStreamMax: 95,
  riscvSecondaryWidthOffset: 4,
  xtensaStreamBase: 60,
  xtensaPerSignalStep: 3,
  xtensaStreamMax: 90,
  streamHeaderMargin: 5,
  streamSecondaryStep: 4,
  callerHintFloor: 50,
} as const;

export interface SocApertureRule {
  readonly familyId: FootprintSocFamilyMatch["family_id"];
  readonly displayName: string;
  readonly requiredArchs: readonly FootprintArchitecture[];
  readonly flashPrefix: bigint | null;
  readonly signaturePages: readonly bigint[];
  readonly watchdogPages: readonly bigint[];
  readonly watchdogPageSet: ReadonlySet<bigint>;
  readonly minMatchedPages: number;
}

type SocRuleTuple = readonly [
  FootprintSocFamilyMatch["family_id"],
  string,
  readonly FootprintArchitecture[],
  bigint | null,
  readonly bigint[],
  readonly bigint[],
  number,
];

const RAW_SOC_RULES: readonly SocRuleTuple[] = [
  [
    "stm32_gd32_cortex_m",
    "STMicroelectronics STM32 / GigaDevice GD32 Cortex-M family",
    ["arm-thumb"],
    0x0800_0000n,
    [
      0x4002_1000n,
      0x4002_3000n,
      0x4001_1000n,
      0x4001_3000n,
      0x4000_3000n,
      0x5802_4000n,
    ],
    [0x4000_3000n, 0x5800_4000n],
    1,
  ],
  [
    "nordic_nrf5x",
    "Nordic Semiconductor nRF51 / nRF52 / nRF53 Cortex-M family",
    ["arm-thumb"],
    0x0000_0000n,
    [
      0x1000_0000n,
      0x1000_1000n,
      0x4000_0000n,
      0x4000_2000n,
      0x4001_0000n,
      0x4001_e000n,
    ],
    [0x4001_0000n],
    2,
  ],
  [
    "raspberry_pi_rp2040_rp2350",
    "Raspberry Pi RP2040 / RP2350 Dual-Core MCU family",
    ["arm-thumb", "riscv32"],
    0x1000_0000n,
    [0xd000_0000n, 0x4000_8000n, 0x4000_c000n, 0x4001_4000n],
    [0x4005_8000n],
    1,
  ],
  [
    "espressif_esp32_family",
    "Espressif ESP32 (Xtensa LX6/LX7 or ESP32-C/H RISC-V) family",
    ["xtensa", "riscv32"],
    null,
    [
      0x3ff0_0000n,
      0x3ff4_0000n,
      0x3ff4_4000n,
      0x6000_0000n,
      0x6000_4000n,
      0x600c_0000n,
    ],
    [],
    1,
  ],
  [
    "nxp_imxrt_kinetis",
    "NXP i.MX RT / Kinetis Cortex-M crossover family",
    ["arm-thumb"],
    0x6000_0000n,
    [0x400d_8000n, 0x401f_8000n, 0x4018_4000n],
    [0x400b_8000n, 0x400b_c000n],
    1,
  ],
  [
    "riscv_clint_plic_platform",
    "RISC-V CLINT + PLIC bare-metal SoC platform (SiFive FE310 / QEMU virt / GD32VF)",
    ["riscv32", "riscv64"],
    null,
    [
      0x0200_0000n,
      0x0200_4000n,
      0x0200_b000n,
      0x0c00_0000n,
      0x0c00_2000n,
      0x0c20_0000n,
    ],
    [],
    1,
  ],
];

/** Table-driven SoC MMIO aperture signatures — every signature entry is normalized to its 4 KiB page base. */
export const SOC_APERTURE_CATALOG: readonly SocApertureRule[] =
  RAW_SOC_RULES.map(
    ([
      familyId,
      displayName,
      requiredArchs,
      flashPrefix,
      signaturePages,
      watchdogPages,
      minMatchedPages,
    ]) => ({
      familyId,
      displayName,
      requiredArchs,
      flashPrefix,
      signaturePages,
      watchdogPages,
      watchdogPageSet: new Set(watchdogPages),
      minMatchedPages,
    }),
  );

const SOC_RULES_BY_FAMILY_ID: ReadonlyMap<
  FootprintSocFamilyMatch["family_id"],
  readonly SocApertureRule[]
> = (() => {
  const index = new Map<
    FootprintSocFamilyMatch["family_id"],
    SocApertureRule[]
  >();
  for (const rule of SOC_APERTURE_CATALOG) {
    const bucket = index.get(rule.familyId);
    if (bucket !== undefined) bucket.push(rule);
    else index.set(rule.familyId, [rule]);
  }
  return index;
})();

const isInconclusiveRamLoadBase = (
  arch: FootprintArchitecture | undefined,
  base: bigint,
): boolean => {
  if (
    arch !== "arm-thumb" &&
    arch !== "arm-a32" &&
    arch !== "riscv32" &&
    arch !== "riscv64"
  ) {
    return false;
  }
  return (
    (base >= 0x2000_0000n && base < 0x4000_0000n) ||
    (base >= 0x8000_0000n && base < 0xa000_0000n)
  );
};

const matchesRulePrefix = (
  rule: SocApertureRule,
  topCandidate: FootprintArchitectureCandidate | null,
  effectiveFlashBase: bigint | null,
): boolean => {
  if (
    topCandidate !== null &&
    !rule.requiredArchs.includes(topCandidate.architecture)
  ) {
    return false;
  }
  if (rule.flashPrefix === null || effectiveFlashBase === null) return true;
  return (
    (effectiveFlashBase & 0xf800_0000n) === (rule.flashPrefix & 0xf800_0000n)
  );
};

export const matchSocApertureRules = (
  topCandidate: FootprintArchitectureCandidate | null,
  observedPages: ReadonlySet<bigint>,
): FootprintSocFamilyMatch[] => {
  const rawBase =
    topCandidate?.candidate_base_address !== null &&
    topCandidate?.candidate_base_address !== undefined
      ? BigInt(topCandidate.candidate_base_address)
      : null;
  const effectiveFlashBase =
    rawBase !== null &&
    !isInconclusiveRamLoadBase(topCandidate?.architecture, rawBase)
      ? rawBase
      : null;
  const matches: FootprintSocFamilyMatch[] = [];
  for (const rule of SOC_APERTURE_CATALOG) {
    if (!matchesRulePrefix(rule, topCandidate, effectiveFlashBase)) continue;
    const matched: string[] = [];
    for (const sigPage of rule.signaturePages) {
      if (observedPages.has(sigPage)) {
        matched.push(formatFootprintHex(sigPage));
      }
    }
    const requiredMatches =
      rule.flashPrefix !== null && effectiveFlashBase === null
        ? Math.max(rule.minMatchedPages, 2)
        : rule.minMatchedPages;
    if (matched.length >= requiredMatches) {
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

export const hasMatchedSocWatchdog = (
  socMatches: readonly FootprintSocFamilyMatch[],
  observedPages: ReadonlySet<bigint>,
): boolean => {
  if (socMatches.length === 0) return false;
  const matchedRules: SocApertureRule[] = [];
  for (const match of socMatches) {
    const rules = SOC_RULES_BY_FAMILY_ID.get(match.family_id);
    if (rules !== undefined) matchedRules.push(...rules);
  }
  if (matchedRules.length === 0) return false;
  for (const page of observedPages) {
    if (matchedRules.every((r) => r.watchdogPageSet.has(page))) {
      return true;
    }
  }
  return false;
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

const buildCortexMRawOpenProbe = (
  baseArgs: Record<string, string>,
  spec: {
    readonly scanOffset: number;
    readonly topCandidate: FootprintArchitectureCandidate;
    readonly hasVectorTable: boolean;
    readonly baseVal: bigint;
  },
): FootprintRecommendedProbe | null => {
  if (
    spec.scanOffset === 0 &&
    spec.hasVectorTable &&
    (spec.baseVal & 0x7fn) === 0n
  ) {
    return {
      operation: "open_binary",
      reason:
        "Open deep static disassembly/decompilation as an ARM M-profile raw binary reading Reset from its vector table (adjust architecture_variant if the target uses armv6-m or armv8-m.main).",
      suggested_arguments: baseArgs,
    };
  }
  const entryHex = spec.topCandidate.entry_address;
  const entryVal = entryHex === null ? null : BigInt(entryHex);
  return entryHex !== null &&
    entryVal !== null &&
    entryVal <= 0xffff_ffffn &&
    (entryVal & 1n) === 0n
    ? {
        operation: "open_binary",
        reason:
          "Open deep static disassembly/decompilation as an ARM M-profile raw binary at the triaged base_address and even code entry_point.",
        suggested_arguments: { ...baseArgs, entry_point: entryHex },
      }
    : null;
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
    return buildCortexMRawOpenProbe(
      {
        path: spec.artifactPath,
        format: "raw-binary",
        architecture: "arm",
        architecture_variant: spec.fpuSetup ? "armv7e-m" : "armv7-m",
        base_address: topCandidate.candidate_base_address,
      },
      { ...spec, baseVal },
    );
  }
  return (topCandidate.architecture === "arm-a32" ||
    topCandidate.architecture === "m68k") &&
    spec.scanOffset === 0 &&
    topCandidate.entry_address === topCandidate.candidate_base_address
    ? {
        operation: "open_binary",
        reason:
          "Open deep static disassembly/decompilation as a raw binary mapped at entry_point.",
        suggested_arguments: {
          path: spec.artifactPath,
          format: "raw-binary",
          architecture:
            topCandidate.architecture === "arm-a32" ? "arm" : "m68k",
          entry_point: topCandidate.candidate_base_address,
        },
      }
    : null;
};

const resolveRiscvTrapTableOffset = (
  mtvec: bigint | null,
  baseVal: bigint,
  artifactSizeBytes: number,
): number | null => {
  if (mtvec === null || mtvec < baseVal || mtvec > 0xffff_ffffn) return null;
  const off = mtvec - baseVal;
  if ((off & 0x3n) !== 0n || off + 4n > BigInt(artifactSizeBytes)) return null;
  return Number(off);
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

const buildMmioFollowupProbe = (spec: {
  readonly artifactPath: string;
  readonly artifactSizeBytes: number;
  readonly scanOffset: number;
  readonly topCandidate: FootprintArchitectureCandidate;
  readonly baseHex: string;
  readonly baseVal: bigint;
  readonly mmioWindowInstructions?: number | undefined;
}): FootprintRecommendedProbe | null => {
  const { architecture } = spec.topCandidate;
  if (
    architecture === "m68k" ||
    spec.artifactSizeBytes > MAX_MMIO_FILE_BYTES ||
    spec.scanOffset > MAX_MMIO_FILE_BYTES
  ) {
    return null;
  }
  const isSplitImm = architecture === "riscv32" || architecture === "riscv64";
  if (isSplitImm) {
    const maxSpace =
      architecture === "riscv64" ? 0x1_0000_0000_0000_0000n : 0x1_0000_0000n;
    if (
      spec.artifactSizeBytes - spec.scanOffset < 2 ||
      spec.baseVal + BigInt(spec.scanOffset) + 2n > maxSpace
    ) {
      return null;
    }
  } else {
    const alignMask =
      architecture === "arm-a32" ? 3n : architecture === "arm-thumb" ? 1n : 0n;
    if (
      (spec.baseVal & alignMask) !== 0n ||
      spec.scanOffset > spec.artifactSizeBytes ||
      spec.baseVal + BigInt(spec.artifactSizeBytes) > 0x1_0000_0000n
    ) {
      return null;
    }
  }
  const defaultMmioMaxBytes =
    FIRMWARE_MMIO_BUDGETS.max_file_bytes.default_value;
  const defaultMmioWindow =
    FIRMWARE_MMIO_BUDGETS.max_window_instructions.default_value;
  const maxMmioWindow = FIRMWARE_MMIO_BUDGETS.max_window_instructions.maximum;
  return {
    operation: "inspect_firmware_mmio",
    reason:
      "Observed memory-mapped peripheral accesses; disassemble exact instruction-to-peripheral MMIO references.",
    suggested_arguments: {
      path: spec.artifactPath,
      architecture,
      base_address: spec.baseHex,
      ...(spec.scanOffset > 0 ? { scan_offset: spec.scanOffset } : {}),
      ...(isSplitImm &&
      spec.mmioWindowInstructions !== undefined &&
      spec.mmioWindowInstructions > defaultMmioWindow
        ? {
            max_window_instructions: Math.min(
              spec.mmioWindowInstructions,
              maxMmioWindow,
            ),
          }
        : {}),
      ...(spec.artifactSizeBytes > defaultMmioMaxBytes
        ? { max_file_bytes: spec.artifactSizeBytes }
        : {}),
    },
  };
};

export const buildRecommendedProbes = (spec: {
  readonly artifactPath: string;
  readonly artifactSizeBytes: number;
  readonly scanOffset: number;
  readonly topCandidate: FootprintArchitectureCandidate | null;
  readonly hasVectorTable: boolean;
  readonly hasMmioProbeTargets?: boolean;
  readonly mmioWindowInstructions?: number | undefined;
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
    spec.hasVectorTable &&
    baseVal <= 0xffff_ffffn &&
    spec.artifactSizeBytes <= MAX_VECTOR_TABLE_FILE_BYTES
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
        ...(spec.artifactSizeBytes > DEFAULT_VECTOR_TABLE_MAX_FILE_BYTES
          ? { max_file_bytes: spec.artifactSizeBytes }
          : {}),
        detail: "summary",
      },
    });
  }

  if (spec.hasMmioProbeTargets === true) {
    const mmioProbe = buildMmioFollowupProbe({
      artifactPath: spec.artifactPath,
      artifactSizeBytes: spec.artifactSizeBytes,
      scanOffset: spec.scanOffset,
      topCandidate,
      baseHex,
      baseVal,
      mmioWindowInstructions: spec.mmioWindowInstructions,
    });
    if (mmioProbe !== null) probes.push(mmioProbe);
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
