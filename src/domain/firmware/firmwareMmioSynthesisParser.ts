import { boundedList } from "../boundedList.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  MAX_MMIO_REPRESENTATION_BYTES,
  formatHexAddress,
  type FirmwareMmioArchitecture,
  type FirmwareMmioPeripheralGroup,
  type FirmwareMmioSynthesis,
  type FirmwareMmioSynthesisItem,
  type MmioRegionClass,
} from "./firmwareMmioSynthesis.js";
import { disassembleSplitImmediateStream } from "./firmwareMmioSynthesisDecoders.js";
import {
  hasSvdAddressMatch,
  matchSvdAddress,
  type SvdPeripheralBlock,
} from "./firmwareSvdPeripherals.js";

export const minimumMmioInstructionAlignment = (
  architecture: FirmwareMmioArchitecture,
): number => (architecture === "riscv32" || architecture === "riscv64" ? 2 : 4);

export const maxArchAddress = (
  architecture: FirmwareMmioArchitecture,
): bigint =>
  architecture === "riscv64" || architecture === "arm64"
    ? 0xffff_ffff_ffff_ffffn
    : 0xffff_ffffn;

const mipsPhysicalAddress = (
  architecture: FirmwareMmioArchitecture,
  virtualAddr: bigint,
): bigint | null => {
  if (architecture !== "mips32le" && architecture !== "mips32be") return null;
  if (virtualAddr >= 0xa000_0000n && virtualAddr <= 0xbfff_ffffn) {
    return virtualAddr - 0xa000_0000n;
  }
  if (virtualAddr >= 0x8000_0000n && virtualAddr <= 0x9fff_ffffn) {
    return virtualAddr - 0x8000_0000n;
  }
  return null;
};

const classifyAddressRegion = (
  architecture: FirmwareMmioArchitecture,
  synthesizedAddress: bigint,
  options: {
    readonly hasSvdMatch: boolean;
    readonly imageStart: bigint;
    readonly imageEnd: bigint;
  },
): MmioRegionClass => {
  if (options.hasSvdMatch) return "svd_peripheral";
  if (
    synthesizedAddress >= options.imageStart &&
    synthesizedAddress < options.imageEnd
  ) {
    return "non_mmio_or_ram_flash";
  }
  if (architecture === "mips32le" || architecture === "mips32be") {
    if (
      synthesizedAddress >= 0xa000_0000n &&
      synthesizedAddress <= 0xbfff_ffffn &&
      !(
        synthesizedAddress >= 0xbfc0_0000n && synthesizedAddress <= 0xbfff_ffffn
      )
    ) {
      return "mips_kseg1_mmio";
    }
    return "non_mmio_or_ram_flash";
  }
  if (architecture === "riscv32" || architecture === "riscv64") {
    // Narrow RISC-V platform/MCU peripheral apertures (CLINT, PLIC, SiFive/QEMU, GD32VF/CH32V APB/AHB, ESP32-C3/C6/H2 MMIO, QingKe PFIC/SysTick)
    // excluding ESP32-C3/C6 mapped flash (0x3c00_0000..0x3dff_ffff, 0x4200_0000..0x43ff_ffff) and SRAM (0x4037_c000..0x408f_ffff).
    if (
      (synthesizedAddress >= 0x0200_0000n &&
        synthesizedAddress < 0x0300_0000n) ||
      (synthesizedAddress >= 0x0c00_0000n &&
        synthesizedAddress < 0x1000_0000n) ||
      (synthesizedAddress >= 0x1000_0000n &&
        synthesizedAddress < 0x1800_0000n) ||
      (synthesizedAddress >= 0x4000_0000n &&
        synthesizedAddress < 0x4008_0000n) ||
      (synthesizedAddress >= 0x5000_0000n &&
        synthesizedAddress < 0x5008_0000n) ||
      (synthesizedAddress >= 0x6000_0000n &&
        synthesizedAddress < 0x6010_0000n) ||
      (synthesizedAddress >= 0xe000_0000n && synthesizedAddress < 0xe010_0000n)
    ) {
      return "architectural_mmio";
    }
    return "non_mmio_or_ram_flash";
  }
  if (architecture === "ppc32be") {
    // PowerPC Book-E / MPC5xxx / PowerQUICC peripheral bridge windows
    if (
      (synthesizedAddress >= 0xc3e0_0000n &&
        synthesizedAddress <= 0xc3ff_ffffn) ||
      (synthesizedAddress >= 0xe000_0000n && synthesizedAddress <= 0xffef_ffffn)
    ) {
      return "architectural_mmio";
    }
    return "non_mmio_or_ram_flash";
  }
  // arm64 bare-metal SoC MMIO windows (0x0800_0000..0x3fff_ffff GIC/UART/peripherals, high peripheral apertures)
  if (
    (synthesizedAddress >= 0x0800_0000n && synthesizedAddress < 0x4000_0000n) ||
    (synthesizedAddress >= 0xf000_0000n && synthesizedAddress < 0x1_0000_0000n)
  ) {
    return "architectural_mmio";
  }
  return "non_mmio_or_ram_flash";
};

const AMBIGUOUS_CANDIDATE_DISPLAY_COUNT = 8;

const ambiguousSvdAnomaly = (
  address: string,
  candidates: readonly string[],
): string => {
  const shown = boundedList(candidates, AMBIGUOUS_CANDIDATE_DISPLAY_COUNT);
  const more = shown.omitted > 0 ? `, and ${String(shown.omitted)} more` : "";
  return `Synthesized address ${address} matches ${String(candidates.length)} CMSIS-SVD peripherals (${shown.items.join(", ")}${more}); peripheral_name and register_name remain null.`;
};

export interface ParseFirmwareMmioSynthesisOptions {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly architecture: FirmwareMmioArchitecture;
  readonly baseAddressHex: string;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly maxSyntheses: number;
  readonly maxWindowInstructions: number;
  readonly maxRepresentationBytes?: number;
  readonly mmioOnly: boolean;
  readonly scanBytes: Buffer;
  readonly svdSupplied: boolean;
  readonly svdPeripherals: readonly SvdPeripheralBlock[];
  readonly svdSkipped: readonly string[];
}

const buildPeripheralGroups = (
  items: readonly FirmwareMmioSynthesisItem[],
  chargeRepresentation: (delta: number) => void,
): FirmwareMmioPeripheralGroup[] => {
  const byGroup = new Map<
    string,
    {
      peripheralName: string | null;
      regionClass: MmioRegionClass;
      accessCount: number;
      loadCount: number;
      storeCount: number;
      matCount: number;
      offsets: Set<string>;
      regNames: Set<string>;
    }
  >();

  for (const item of items) {
    const addr = BigInt(item.synthesized_address);
    const groupBase = item.peripheral_base ?? formatHexAddress(addr & ~0xfffn);
    const offsetStr =
      item.register_offset ??
      formatHexAddress(
        addr -
          (item.peripheral_base !== null
            ? BigInt(item.peripheral_base)
            : addr & ~0xfffn),
      );
    let bucket = byGroup.get(groupBase);
    if (bucket === undefined) {
      bucket = {
        peripheralName: item.peripheral_name,
        regionClass: item.region_class,
        accessCount: 0,
        loadCount: 0,
        storeCount: 0,
        matCount: 0,
        offsets: new Set(),
        regNames: new Set(),
      };
      byGroup.set(groupBase, bucket);
    } else if (bucket.peripheralName !== item.peripheral_name) {
      bucket.peripheralName = null;
    }
    bucket.accessCount += 1;
    if (item.access_kind === "load") bucket.loadCount += 1;
    else if (item.access_kind === "store") bucket.storeCount += 1;
    else bucket.matCount += 1;
    bucket.offsets.add(offsetStr);
    if (item.register_name !== null) bucket.regNames.add(item.register_name);
  }

  const groups: FirmwareMmioPeripheralGroup[] = [];
  for (const [group_base_address, b] of byGroup) {
    const distinct_offsets = [...b.offsets].sort();
    const register_names = [...b.regNames].sort();
    let groupBytes =
      240 +
      (b.peripheralName !== null
        ? Buffer.byteLength(b.peripheralName, "utf8")
        : 0);
    for (const o of distinct_offsets) groupBytes += o.length + 4;
    for (const r of register_names)
      groupBytes += Buffer.byteLength(r, "utf8") + 4;
    chargeRepresentation(groupBytes);
    groups.push({
      group_base_address,
      peripheral_name: b.peripheralName,
      region_class: b.regionClass,
      access_count: b.accessCount,
      load_count: b.loadCount,
      store_count: b.storeCount,
      materialization_count: b.matCount,
      distinct_offsets,
      register_names,
    });
  }
  groups.sort((a, b) => {
    if (b.access_count !== a.access_count)
      return b.access_count - a.access_count;
    const addrA = BigInt(a.group_base_address);
    const addrB = BigInt(b.group_base_address);
    return addrA < addrB ? -1 : addrA > addrB ? 1 : 0;
  });
  return groups;
};

/** Disassemble split-immediate MMIO peripheral accesses and bind optional CMSIS-SVD registers. */
export const parseFirmwareMmioSynthesis = (
  options: ParseFirmwareMmioSynthesisOptions,
): Result<
  FirmwareMmioSynthesis,
  ParseFailureError<"malformed"> | ParseFailureError<"limit">
> => {
  const {
    artifact,
    architecture,
    scanOffset,
    maxScanBytes,
    maxSyntheses,
    maxWindowInstructions,
    mmioOnly,
    scanBytes,
    svdSupplied,
    svdPeripherals,
    svdSkipped,
  } = options;
  const minAlign = minimumMmioInstructionAlignment(architecture);
  const maxAddress = maxArchAddress(architecture);
  let baseAddress: bigint;
  try {
    baseAddress = BigInt(options.baseAddressHex);
  } catch {
    return err(
      malformedInput(
        "firmware-mmio-synthesis",
        `Invalid hex base_address ${options.baseAddressHex}.`,
      ),
    );
  }
  if (baseAddress < 0n || baseAddress > maxAddress) {
    return err(
      malformedInput(
        "firmware-mmio-synthesis",
        `base_address ${options.baseAddressHex} exceeds the ${architecture} address space.`,
      ),
    );
  }
  if (scanOffset % minAlign !== 0) {
    return err(
      malformedInput(
        "firmware-mmio-synthesis",
        `scan_offset ${String(scanOffset)} must be ${String(minAlign)}-byte aligned for ${architecture}.`,
      ),
    );
  }
  if (scanOffset >= artifact.bytes || artifact.bytes - scanOffset < minAlign) {
    return err(
      malformedInput(
        "firmware-mmio-synthesis",
        `scan_offset ${String(scanOffset)} leaves fewer than ${String(minAlign)} bytes in the ${String(artifact.bytes)}-byte image.`,
      ),
    );
  }
  const scanStartAddress = baseAddress + BigInt(scanOffset);
  if (scanStartAddress > maxAddress - BigInt(minAlign - 1)) {
    return err(
      malformedInput(
        "firmware-mmio-synthesis",
        "base_address + scan_offset overflows the architectural address space.",
      ),
    );
  }

  const maxRepresentationBytes =
    options.maxRepresentationBytes ?? MAX_MMIO_REPRESENTATION_BYTES;
  // not-an-allowance: running UTF-8 byte estimate bounded by max_representation_bytes
  let representationBytes = 640 + Buffer.byteLength(artifact.path, "utf8");
  const chargeRepresentation = (delta: number): void => {
    const next = representationBytes + delta;
    if (next > maxRepresentationBytes) {
      throw decodeLimit(
        "firmware-mmio-synthesis",
        `Synthesized MMIO report representation exceeded max_representation_bytes (${String(maxRepresentationBytes)}).`,
        {
          name: "max_representation_bytes",
          maximum: maxRepresentationBytes,
          required: next,
        },
      );
    }
    representationBytes = next;
  };

  try {
    const anomalies: string[] = [];
    for (const skippedMsg of svdSkipped) {
      chargeRepresentation(Buffer.byteLength(skippedMsg, "utf8") + 8);
      anomalies.push(skippedMsg);
    }
    const limitations: string[] = [];
    if ((baseAddress & BigInt(minAlign - 1)) !== 0n) {
      const alignMsg = `base_address ${formatHexAddress(baseAddress)} is not ${String(minAlign)}-byte instruction aligned for ${architecture}.`;
      chargeRepresentation(Buffer.byteLength(alignMsg, "utf8") + 8);
      anomalies.push(alignMsg);
    }

    const boundedSlice =
      scanBytes.length > maxScanBytes
        ? scanBytes.subarray(0, maxScanBytes)
        : scanBytes;

    const syntheses: FirmwareMmioSynthesisItem[] = [];
    const recordedAmbiguousSvd = new Set<bigint>();
    // not-an-allowance: summary count of load syntheses
    let loadCount = 0;
    // not-an-allowance: summary count of store syntheses
    let storeCount = 0;
    // not-an-allowance: summary count of address materializations
    let matCount = 0;
    // not-an-allowance: summary count of SVD peripheral matches
    let svdMatched = 0;
    // not-an-allowance: summary count of exact SVD register matches
    let svdExactReg = 0;
    let truncatedSyntheses = 0;

    const imageStart = baseAddress;
    const imageEnd = baseAddress + BigInt(artifact.bytes);
    const decoded = disassembleSplitImmediateStream({
      architecture,
      bytes: boundedSlice,
      scanOffset,
      scanStartAddress,
      maxWindowInstructions,
      onCandidate: (cand) => {
        const phys = mipsPhysicalAddress(architecture, cand.synthesizedAddress);
        if (syntheses.length >= maxSyntheses) {
          if (!mmioOnly) {
            truncatedSyntheses += 1;
            return;
          }
          const svdCovered =
            svdPeripherals.length > 0 &&
            (hasSvdAddressMatch(svdPeripherals, cand.synthesizedAddress) ||
              (phys !== null && hasSvdAddressMatch(svdPeripherals, phys)));
          if (
            classifyAddressRegion(architecture, cand.synthesizedAddress, {
              hasSvdMatch: svdCovered,
              imageStart,
              imageEnd,
            }) !== "non_mmio_or_ram_flash"
          ) {
            truncatedSyntheses += 1;
            return;
          }
          return;
        }
        const svdHit =
          svdPeripherals.length > 0
            ? (matchSvdAddress(svdPeripherals, cand.synthesizedAddress) ??
              (phys !== null ? matchSvdAddress(svdPeripherals, phys) : null))
            : null;
        const regionClass = classifyAddressRegion(
          architecture,
          cand.synthesizedAddress,
          {
            hasSvdMatch: svdHit !== null,
            imageStart,
            imageEnd,
          },
        );
        if (mmioOnly && regionClass === "non_mmio_or_ram_flash") {
          return;
        }
        if (syntheses.length >= maxSyntheses) {
          truncatedSyntheses += 1;
          return;
        }
        const synthHex = formatHexAddress(cand.synthesizedAddress);
        if (svdHit !== null) {
          if (svdHit.ambiguous) {
            if (!recordedAmbiguousSvd.has(cand.synthesizedAddress)) {
              recordedAmbiguousSvd.add(cand.synthesizedAddress);
              const ambMsg = ambiguousSvdAnomaly(
                synthHex,
                svdHit.candidatePeripherals,
              );
              chargeRepresentation(Buffer.byteLength(ambMsg, "utf8") + 8);
              anomalies.push(ambMsg);
            }
          } else {
            svdMatched += 1;
            if (svdHit.registerName !== null) svdExactReg += 1;
          }
        }
        const peripheralName =
          svdHit !== null && !svdHit.ambiguous ? svdHit.peripheralName : null;
        const peripheralBase =
          svdHit !== null && !svdHit.ambiguous
            ? formatHexAddress(svdHit.peripheralBase)
            : null;
        const registerOffset =
          svdHit !== null && !svdHit.ambiguous
            ? formatHexAddress(svdHit.registerOffset)
            : null;
        const registerName =
          svdHit !== null && !svdHit.ambiguous ? svdHit.registerName : null;

        const rowBytes =
          380 +
          cand.highMnemonic.length +
          cand.lowMnemonic.length +
          (peripheralName !== null
            ? Buffer.byteLength(peripheralName, "utf8")
            : 0) +
          (registerName !== null ? Buffer.byteLength(registerName, "utf8") : 0);
        chargeRepresentation(rowBytes);

        if (cand.accessKind === "load") loadCount += 1;
        else if (cand.accessKind === "store") storeCount += 1;
        else matCount += 1;

        syntheses.push({
          high_file_offset: cand.highFileOffset,
          high_instruction_address: formatHexAddress(cand.highAddress),
          high_mnemonic: cand.highMnemonic,
          low_file_offset: cand.lowFileOffset,
          low_instruction_address: formatHexAddress(cand.lowAddress),
          low_mnemonic: cand.lowMnemonic,
          base_register: cand.baseRegister,
          pattern: cand.pattern,
          access_kind: cand.accessKind,
          access_width_bytes: cand.accessWidthBytes,
          synthesized_address: synthHex,
          physical_address: phys !== null ? formatHexAddress(phys) : null,
          region_class: regionClass,
          peripheral_name: peripheralName,
          peripheral_base: peripheralBase,
          register_offset: registerOffset,
          register_name: registerName,
        });
      },
    });

    const availableFromOffset = artifact.bytes - scanOffset;
    const coverageAcc = new CoverageAccumulator().recordComplete();
    if (decoded.consumedBytes < availableFromOffset) {
      const afterOffset = scanOffset + decoded.consumedBytes;
      const reason = decoded.stoppedByAddressEnd
        ? `Scanned ${String(decoded.consumedBytes)} bytes (${String(decoded.decodedInstructions)} instructions); later bytes would cross the end of the ${architecture} address space.`
        : boundedSlice.length < availableFromOffset
          ? `Scanned ${String(decoded.consumedBytes)} bytes within max_scan_bytes (${String(maxScanBytes)}); ${String(availableFromOffset - decoded.consumedBytes)} trailing byte(s) past offset ${String(afterOffset)} were not disassembled.`
          : `Scanned ${String(decoded.consumedBytes)} bytes; ${String(availableFromOffset - decoded.consumedBytes)} trailing byte(s) at end of file past offset ${String(afterOffset)} do not form a complete instruction.`;
      coverageAcc.recordOmission(reason);
      limitations.push(reason);
    }
    if (truncatedSyntheses > 0) {
      const capMsg = `Retained ${String(maxSyntheses)} synthesized accesses up to max_syntheses; ${String(truncatedSyntheses)} additional matching split-immediate accesses in the scanned window were omitted.`;
      coverageAcc.recordOmission(capMsg);
      limitations.push(capMsg);
    }
    limitations.push(
      "Linear split-immediate disassembly tracks forward register high-half state within max_window_instructions and clears tracking at branches; embedded data pools in code sections, indirect pointer tables, and DMA descriptors are not reconstructed as control-flow graphs.",
    );
    if (!svdSupplied) {
      limitations.push(
        "No svd_xml profile was supplied; MMIO classification relies on architectural peripheral address apertures rather than vendor peripheral declarations, and peripheral_name/register_name remain null.",
      );
    }

    const peripheralGroups = buildPeripheralGroups(
      syntheses,
      chargeRepresentation,
    );

    return ok({
      artifact,
      architecture,
      base_address: formatHexAddress(baseAddress),
      scan_offset: scanOffset,
      scan_start_address: formatHexAddress(scanStartAddress),
      mmio_only: mmioOnly,
      decoded_instructions: decoded.decodedInstructions,
      scan_file_range: {
        start: scanOffset,
        end: scanOffset + decoded.consumedBytes,
      },
      coverage: {
        status: coverageAcc.finalizeKnown(),
        examined_bytes: decoded.consumedBytes,
        available_from_offset_bytes: availableFromOffset,
      },
      syntheses,
      load_synthesis_count: loadCount,
      store_synthesis_count: storeCount,
      materialization_synthesis_count: matCount,
      peripheral_groups: peripheralGroups,
      svd_peripherals: {
        supplied: svdSupplied,
        peripheral_count: svdPeripherals.length,
        matched_synthesis_count: svdMatched,
        exact_register_match_count: svdExactReg,
      },
      anomalies,
      limitations,
    });
  } catch (cause) {
    if (cause instanceof ParseFailureError && cause.failure.kind === "limit") {
      return err(cause);
    }
    throw cause;
  }
};
