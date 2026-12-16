import { boundedList } from "../boundedList.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  DEFAULT_MMIO_REPRESENTATION_BYTES,
  formatHexAddress,
  isMmioRegionKind,
  type FirmwareMmioAccess,
  type FirmwareMmioRegionKind,
  type FirmwareMmioReport,
  type FirmwareSplitImmediateArchitecture,
} from "./firmwareMmio.js";
import { buildMmioPeripheralGroups } from "./firmwareMmioGroups.js";
import { disassembleSplitImmediateStream } from "./firmwareMmioSynthesisDecoders.js";
import {
  matchSvdAddress,
  type SvdPeripheralBlock,
} from "./firmwareSvdPeripherals.js";

export const minimumMmioInstructionAlignment = (
  architecture: FirmwareSplitImmediateArchitecture,
): number => (architecture === "riscv32" || architecture === "riscv64" ? 2 : 4);

export const maxArchAddress = (
  architecture: FirmwareSplitImmediateArchitecture,
): bigint =>
  architecture === "riscv64" || architecture === "arm64"
    ? 0xffff_ffff_ffff_ffffn
    : 0xffff_ffffn;

const mipsPhysicalAddress = (
  architecture: FirmwareSplitImmediateArchitecture,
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

export const classifyAddressRegion = (
  architecture: FirmwareSplitImmediateArchitecture,
  synthesizedAddress: bigint,
  options: {
    readonly hasSvdMatch: boolean;
    readonly imageStart: bigint;
    readonly imageEnd: bigint;
  },
): FirmwareMmioRegionKind => {
  if (options.hasSvdMatch) return "svd_peripheral";
  if (
    synthesizedAddress >= options.imageStart &&
    synthesizedAddress < options.imageEnd
  ) {
    return "mapped_image";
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
    return "other";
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
    return "other";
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
    return "other";
  }
  // arm64 bare-metal SoC MMIO windows (0x0800_0000..0x3fff_ffff GIC/UART/peripherals, high peripheral apertures).
  // An image based in the high window usually runs from on-chip SRAM there, so
  // addresses from its base upward are its own data (.bss past the file end
  // included), not known peripherals; SVD matches still bind above.
  const imageInHighWindow =
    options.imageStart < 0x1_0000_0000n && options.imageEnd > 0xf000_0000n;
  if (
    (synthesizedAddress >= 0x0800_0000n && synthesizedAddress < 0x4000_0000n) ||
    (synthesizedAddress >= 0xf000_0000n &&
      synthesizedAddress < 0x1_0000_0000n &&
      !(imageInHighWindow && synthesizedAddress >= options.imageStart))
  ) {
    return "architectural_mmio";
  }
  return "other";
};

export interface ParseFirmwareMmioSynthesisOptions {
  readonly artifact: {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
  };
  readonly architecture: FirmwareSplitImmediateArchitecture;
  readonly baseAddressHex: string;
  readonly scanOffset: number;
  readonly maxScanBytes: number;
  readonly maxWindowInstructions: number;
  readonly maxRepresentationBytes?: number;
  readonly mmioOnly: boolean;
  readonly scanBytes: Buffer;
  readonly svdSupplied: boolean;
  readonly svdPeripherals: readonly SvdPeripheralBlock[];
  readonly svdSkipped: readonly string[];
}

const AMBIGUOUS_CANDIDATE_DISPLAY_COUNT = 8;

const ambiguousSvdAnomaly = (
  address: string,
  candidates: readonly string[],
): string => {
  const shown = boundedList(candidates, AMBIGUOUS_CANDIDATE_DISPLAY_COUNT);
  const more = shown.omitted > 0 ? `, and ${String(shown.omitted)} more` : "";
  return `Synthesized address ${address} matches ${String(candidates.length)} CMSIS-SVD peripherals (${shown.items.join(", ")}${more}); peripheral_name and register_name remain null.`;
};

const representationLimit = (
  required: number,
  maximum: number,
): ParseFailureError<"limit"> =>
  decodeLimit(
    "firmware-mmio",
    `Synthesized MMIO report representation exceeded max_representation_bytes (${String(maximum)}).`,
    { name: "max_representation_bytes", maximum, required },
  );

const validateScanSelection = (
  options: ParseFirmwareMmioSynthesisOptions,
): Result<bigint, ParseFailureError<"malformed">> => {
  const { artifact, architecture, scanOffset } = options;
  const minAlign = minimumMmioInstructionAlignment(architecture);
  const maxAddress = maxArchAddress(architecture);
  let baseAddress: bigint;
  try {
    baseAddress = BigInt(options.baseAddressHex);
  } catch {
    return err(
      malformedInput(
        "firmware-mmio",
        `Invalid hex base_address ${options.baseAddressHex}.`,
      ),
    );
  }
  if (baseAddress < 0n || baseAddress > maxAddress) {
    return err(
      malformedInput(
        "firmware-mmio",
        `base_address ${options.baseAddressHex} exceeds the ${architecture} address space.`,
      ),
    );
  }
  if (scanOffset % minAlign !== 0) {
    return err(
      malformedInput(
        "firmware-mmio",
        `scan_offset ${String(scanOffset)} must be ${String(minAlign)}-byte aligned for ${architecture}.`,
      ),
    );
  }
  if (scanOffset >= artifact.bytes || artifact.bytes - scanOffset < minAlign) {
    return err(
      malformedInput(
        "firmware-mmio",
        `scan_offset ${String(scanOffset)} leaves fewer than ${String(minAlign)} bytes in the ${String(artifact.bytes)}-byte image.`,
      ),
    );
  }
  if (baseAddress + BigInt(scanOffset) > maxAddress - BigInt(minAlign - 1)) {
    return err(
      malformedInput(
        "firmware-mmio",
        "base_address + scan_offset overflows the architectural address space.",
      ),
    );
  }
  return ok(baseAddress);
};

/** Disassemble split-immediate MMIO peripheral accesses and bind optional CMSIS-SVD registers. */
export const parseFirmwareMmioSynthesis = (
  options: ParseFirmwareMmioSynthesisOptions,
): Result<
  FirmwareMmioReport,
  ParseFailureError<"malformed"> | ParseFailureError<"limit">
> => {
  const {
    artifact,
    architecture,
    scanOffset,
    maxScanBytes,
    maxWindowInstructions,
    mmioOnly,
    scanBytes,
    svdSupplied,
    svdPeripherals,
    svdSkipped,
  } = options;
  const validated = validateScanSelection(options);
  if (!validated.ok) return validated;
  const baseAddress = validated.value;
  const minAlign = minimumMmioInstructionAlignment(architecture);
  const scanStartAddress = baseAddress + BigInt(scanOffset);

  const maxRepresentationBytes =
    options.maxRepresentationBytes ?? DEFAULT_MMIO_REPRESENTATION_BYTES;
  // not-an-allowance: running UTF-8 byte estimate bounded by max_representation_bytes
  let representationBytes = 1024 + Buffer.byteLength(artifact.path, "utf8");
  const chargeRepresentation = (delta: number): void => {
    const next = representationBytes + delta;
    if (next > maxRepresentationBytes) {
      throw representationLimit(next, maxRepresentationBytes);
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

    const accesses: FirmwareMmioAccess[] = [];
    const recordedAmbiguousSvd = new Set<bigint>();
    // not-an-allowance: tally of every synthesized address candidate
    let candidateCount = 0;
    // not-an-allowance: tally of candidates classified as MMIO
    let mmioCount = 0;
    // not-an-allowance: summary count of load accesses
    let loadCount = 0;
    // not-an-allowance: summary count of store accesses
    let storeCount = 0;
    // not-an-allowance: summary count of address materializations
    let matCount = 0;
    // not-an-allowance: summary count of SVD peripheral matches
    let svdMatched = 0;
    // not-an-allowance: summary count of exact SVD register matches
    let svdExactReg = 0;

    const imageStart = baseAddress;
    const imageEnd = baseAddress + BigInt(artifact.bytes);
    const decoded = disassembleSplitImmediateStream({
      architecture,
      bytes: boundedSlice,
      scanOffset,
      scanStartAddress,
      maxWindowInstructions,
      onCandidate: (cand) => {
        candidateCount += 1;
        const phys = mipsPhysicalAddress(architecture, cand.synthesizedAddress);
        const svdHit =
          svdPeripherals.length > 0
            ? (matchSvdAddress(svdPeripherals, cand.synthesizedAddress) ??
              (phys !== null ? matchSvdAddress(svdPeripherals, phys) : null))
            : null;
        const regionKind = classifyAddressRegion(
          architecture,
          cand.synthesizedAddress,
          { hasSvdMatch: svdHit !== null, imageStart, imageEnd },
        );
        const isMmio = isMmioRegionKind(regionKind);
        if (isMmio) mmioCount += 1;
        if (mmioOnly && !isMmio) return;
        const synthHex = formatHexAddress(cand.synthesizedAddress);
        const resolved = svdHit !== null && !svdHit.ambiguous ? svdHit : null;
        if (svdHit !== null && svdHit.ambiguous) {
          if (!recordedAmbiguousSvd.has(cand.synthesizedAddress)) {
            recordedAmbiguousSvd.add(cand.synthesizedAddress);
            const message = ambiguousSvdAnomaly(
              synthHex,
              svdHit.candidatePeripherals,
            );
            chargeRepresentation(Buffer.byteLength(message, "utf8") + 8);
            anomalies.push(message);
          }
        } else if (resolved !== null) {
          svdMatched += 1;
          if (resolved.registerName !== null) svdExactReg += 1;
        }
        const peripheralName = resolved?.peripheralName ?? null;
        const registerName = resolved?.registerName ?? null;
        chargeRepresentation(
          420 +
            cand.highMnemonic.length +
            cand.lowMnemonic.length +
            cand.pattern.length +
            Buffer.byteLength(peripheralName ?? "", "utf8") +
            Buffer.byteLength(registerName ?? "", "utf8"),
        );

        if (cand.accessKind === "load") loadCount += 1;
        else if (cand.accessKind === "store") storeCount += 1;
        else matCount += 1;

        accesses.push({
          instruction_offset: cand.lowFileOffset,
          instruction_address: formatHexAddress(cand.lowAddress),
          mnemonic: cand.lowMnemonic,
          address_register: cand.baseRegister,
          access_kind: cand.accessKind,
          access_width_bytes: cand.accessWidthBytes,
          address: synthHex,
          physical_address: phys !== null ? formatHexAddress(phys) : null,
          region_kind: regionKind,
          architectural_block: null,
          peripheral_name: peripheralName,
          peripheral_base:
            resolved === null
              ? null
              : formatHexAddress(resolved.peripheralBase),
          register_offset:
            resolved === null
              ? null
              : formatHexAddress(resolved.registerOffset),
          register_name: registerName,
          source: {
            pattern: cand.pattern,
            high_offset: cand.highFileOffset,
            high_address: formatHexAddress(cand.highAddress),
            high_mnemonic: cand.highMnemonic,
          },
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
    limitations.push(
      "Linear split-immediate disassembly tracks forward register high-half state within max_window_instructions and clears tracking at branches; embedded data pools in code sections, indirect pointer tables, and DMA descriptors are not reconstructed as control-flow graphs.",
    );
    if (!svdSupplied) {
      limitations.push(
        "No svd_xml profile was supplied; MMIO classification relies on architectural peripheral address apertures rather than vendor peripheral declarations, and peripheral_name/register_name remain null.",
      );
    }

    const peripheralGroups = buildMmioPeripheralGroups(
      accesses,
      chargeRepresentation,
    );

    return ok({
      artifact,
      architecture,
      base_address: formatHexAddress(baseAddress),
      mmio_only: mmioOnly,
      scan_range: {
        start: scanOffset,
        end: scanOffset + decoded.consumedBytes,
      },
      coverage: {
        status: coverageAcc.finalizeKnown(),
        available_from_offset_bytes: availableFromOffset,
      },
      decoder: {
        kind: "split_immediate",
        decoded_instructions: decoded.decodedInstructions,
        max_window_instructions: maxWindowInstructions,
      },
      counts: {
        candidate_accesses: candidateCount,
        mmio_accesses: mmioCount,
        loads: loadCount,
        stores: storeCount,
        address_materializations: matCount,
      },
      svd_profile: {
        supplied: svdSupplied,
        peripheral_count: svdPeripherals.length,
        matched_access_count: svdMatched,
        exact_register_match_count: svdExactReg,
      },
      accesses,
      peripheral_groups: peripheralGroups,
      anomalies,
      limitations,
    });
  } catch (cause) {
    if (cause instanceof ParseFailureError && cause.failure.kind === "limit") {
      return err(cause as ParseFailureError<"limit">);
    }
    throw cause;
  }
};
