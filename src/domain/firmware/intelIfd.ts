import { byteToHex } from "../../kernel/byteToHex.js";
import { readUint32At } from "../binaryContainer.js";
import { UEFI_FIRMWARE_LIMITS } from "../uefi/uefiLimits.js";
import type {
  IntelIfdMasterAccess,
  IntelIfdMasterRole,
  IntelIfdMetadata,
  IntelIfdPayloadHint,
  IntelIfdRegionSummary,
  IntelIfdRegionType,
  IntelIfdVsccEntry,
} from "../formatMetadata/intelIfdMetadata.js";
import { INTEL_IFD_REGION_TYPES } from "../formatMetadata/intelIfdMetadata.js";
import {
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";

/**
 * Intel SPI Flash Descriptor (IFD) v1 (ICH7–9-Series) and v2 (100-Series+/C620)
 * offline parser following Intel SPI Programming Guides and Coreboot `ifdtool`
 * (`util/ifdtool/ifdtool.{h,c}`). Read-only: parses the 4 KiB Flash Descriptor
 * at offset 0x0000 and exposes declared regions as carrier byte ranges without
 * modifying, executing, or decrypting any region.
 */

export const INTEL_IFD_SIGNATURE = 0x0ff0a55a;
export const INTEL_IFD_DESCRIPTOR_BYTES = 4096;
export const INTEL_IFD_MIN_HEADER_BYTES = 0x30;
export const INTEL_IFD_FLUMAP1_OFFSET = 0xefc;
export const INTEL_IFD_OEM_OFFSET = 0xf00;
export const INTEL_IFD_MAX_REGIONS = 16;
export const INTEL_IFD_MAX_VSCC_INLINE = 16;
export const INTEL_IFD_BIOS_PROBE_BYTES = UEFI_FIRMWARE_LIMITS.scanProbeBytes;
export const INTEL_IFD_ME_PROBE_BYTES = 64;

export const INTEL_IFD_INVENTORY_SCOPE =
  "Intel IFD inventory parses the 4 KiB SPI Flash Descriptor (IFD v1 and v2), decodes FLMAP/FLCOMP/FLREG/FLMSTR/FLUMAP1 tables and cross-region host/ME/GbE/EC access permissions, probes active BIOS and Intel ME regions for UEFI (_FVH), Coreboot (__FMAP__/LARCHIVE), or Intel ME ($FPT) signatures, and exposes present flash regions as raw byte slices. Regions are not decrypted, decompressed, or executed; extract regions/01_bios.bin for inspect_uefi_firmware or downstream firmware analysis.";

const REGION_PATH_NAMES: readonly string[] = [
  "regions/00_descriptor.bin",
  "regions/01_bios.bin",
  "regions/02_me.bin",
  "regions/03_gbe.bin",
  "regions/04_pdr.bin",
  "regions/05_device_exp1.bin",
  "regions/06_bios2.bin",
  "regions/07_reserved.bin",
  "regions/08_ec.bin",
  "regions/09_device_exp2.bin",
  "regions/10_ie.bin",
  "regions/11_10gbe_0.bin",
  "regions/12_10gbe_1.bin",
  "regions/13_reserved.bin",
  "regions/14_reserved.bin",
  "regions/15_ptt.bin",
];

const MASTER_ROLES: readonly IntelIfdMasterRole[] = [
  "host-bios",
  "intel-me",
  "gbe",
  "device-exp",
  "ec",
  "ie",
];

const DENSITY_BYTES_BY_CODE: Readonly<Record<number, number | null>> = {
  0: 512 * 1024,
  1: 1 * 1024 * 1024,
  2: 2 * 1024 * 1024,
  3: 4 * 1024 * 1024,
  4: 8 * 1024 * 1024,
  5: 16 * 1024 * 1024,
  6: 32 * 1024 * 1024,
  7: 64 * 1024 * 1024,
  0xf: null,
};

const readLe32 = (bytes: Uint8Array, offset: number): number =>
  readUint32At(bytes, offset, true);

const hexByte = (value: number): string => `0x${byteToHex(value & 0xff)}`;

const hexWord = (value: number): string =>
  `0x${byteToHex((value >>> 8) & 0xff)}${byteToHex(value & 0xff)}`;

const locateIfdSignatureOffset = (bytes: Uint8Array): 0 | 0x10 | undefined => {
  if (bytes.length < 0x20) return undefined;
  // ICH8+/PCH (IFD v1 & v2): 16 leading 0xFF bytes followed by 0x0FF0A55A at 0x10.
  let leadingFf = true;
  for (let i = 0; i < 0x10; i++) {
    if (bytes[i] !== 0xff) {
      leadingFf = false;
      break;
    }
  }
  if (leadingFf && readLe32(bytes, 0x10) === INTEL_IFD_SIGNATURE) {
    return 0x10;
  }
  // ICH7 / Ibex Peak A-Step: 0x0FF0A55A at offset 0x00 with plausible FLMAP0 pointers.
  if (readLe32(bytes, 0x00) === INTEL_IFD_SIGNATURE) {
    const flmap0 = readLe32(bytes, 0x04);
    const fcba = (flmap0 & 0xff) << 4;
    const frba = ((flmap0 >>> 16) & 0xff) << 4;
    if (
      fcba >= 0x10 &&
      fcba < INTEL_IFD_FLUMAP1_OFFSET &&
      frba >= 0x20 &&
      frba < INTEL_IFD_FLUMAP1_OFFSET &&
      fcba !== frba
    ) {
      return 0;
    }
  }
  return undefined;
};

/** Recognize an Intel SPI Flash Descriptor prefix (ICH7 offset 0x00 or ICH8+/PCH offset 0x10). */
export const hasIntelIfdSignature = (prefix: Uint8Array): boolean =>
  locateIfdSignatureOffset(prefix) !== undefined;

export interface ParsedIntelIfdRegion {
  readonly regionIndex: number;
  readonly regionType: IntelIfdRegionType;
  readonly logicalPath: string;
  readonly baseAddress: number;
  readonly limitAddress: number;
  readonly sizeBytes: number;
  readonly presentInFile: boolean;
  readonly truncatedInFile: boolean;
  readonly flregRaw: number;
}

export interface ParsedIntelIfd {
  readonly ifdVersion: "v1" | "v2";
  readonly signatureOffset: 0 | 0x10;
  readonly descriptorBytes: number;
  readonly declaredImageBytes: number;
  readonly componentCount: number;
  readonly componentDensitiesBytes: readonly (number | null)[];
  readonly regionSlotCount: number;
  readonly overlappingRegionPairs: number;
  readonly flmap0Raw: number;
  readonly flmap1Raw: number;
  readonly flmap2Raw: number;
  readonly flcompRaw: number;
  readonly flillRaw: number;
  readonly pchStrapCount: number;
  readonly vsccEntries: readonly IntelIfdVsccEntry[];
  readonly omittedVsccEntries: number;
  readonly masters: readonly IntelIfdMasterAccess[];
  readonly regions: readonly ParsedIntelIfdRegion[];
  readonly limitations: readonly string[];
  readonly coverageUnknown: boolean;
}

const computeRegionSlotCount = (
  fcba: number,
  frba: number,
  fmba: number,
  fpsba: number,
  psl: number,
): number => {
  const anchors = [fcba, frba, fmba, INTEL_IFD_FLUMAP1_OFFSET];
  if (
    psl > 0 &&
    fpsba > 0 &&
    fpsba < INTEL_IFD_FLUMAP1_OFFSET &&
    fpsba !== frba
  ) {
    anchors.push(fpsba);
  }
  anchors.sort((a, b) => a - b);
  const frbaIdx = anchors.indexOf(frba);
  if (frbaIdx < 0 || frbaIdx + 1 >= anchors.length) return 5;
  const nextAnchor = anchors[frbaIdx + 1]!;
  if (nextAnchor <= frba) return 5;
  return Math.max(
    1,
    Math.min(Math.floor((nextAnchor - frba) / 4), INTEL_IFD_MAX_REGIONS),
  );
};

const computeMasterSectionSlots = (
  fcba: number,
  frba: number,
  fmba: number,
  fpsba: number,
  psl: number,
  fmsba: number,
): number => {
  const anchors = [fcba, frba, fmba, INTEL_IFD_FLUMAP1_OFFSET];
  if (
    psl > 0 &&
    fpsba > 0 &&
    fpsba < INTEL_IFD_FLUMAP1_OFFSET &&
    fpsba !== fmba
  ) {
    anchors.push(fpsba);
  }
  if (fmsba > 0 && fmsba < INTEL_IFD_FLUMAP1_OFFSET && fmsba !== fmba) {
    anchors.push(fmsba);
  }
  anchors.sort((a, b) => a - b);
  const fmbaIdx = anchors.indexOf(fmba);
  if (fmbaIdx < 0 || fmbaIdx + 1 >= anchors.length) return MASTER_ROLES.length;
  const nextAnchor = anchors[fmbaIdx + 1]!;
  if (nextAnchor <= fmba) return MASTER_ROLES.length;
  return Math.max(
    3,
    Math.min(Math.floor((nextAnchor - fmba) / 4), MASTER_ROLES.length),
  );
};

const detectIfdVersion = (
  nr: number,
  psl: number,
  nc: number,
  flcomp: number,
  rawFlregs: readonly number[],
): "v1" | "v2" => {
  // Never infer v2 from table-gap distance between FRBA and FMBA: a v1
  // descriptor with FRBA=0x40 and FMBA=0x80 pads slots 5..15 with 0xFFFFFFFF
  // while using v1 8-bit FLMSTR masks and 12-bit FLREG base/limit fields.
  if (nr === 0 && psl > 21) return "v2";
  if (rawFlregs.some((v) => v === 0x00007fff)) return "v2";
  if (nc === 1 && ((flcomp >>> 4) & 0xf) === 0xf) return "v2";
  for (let i = 0; i < rawFlregs.length; i++) {
    const v = rawFlregs[i]!;
    if (v === 0xffffffff || v === 0 || v === 0x00001fff) continue;
    const base15 = v & 0x7fff;
    const limit15 = (v >>> 16) & 0x7fff;
    if (base15 <= limit15) {
      // An active region in slots 8..15 or using 15-bit high address bits [14:12]/[30:28]
      // cannot be represented in IFD v1 (8 regions, 12-bit base/limit).
      if (i >= 8 || (base15 & 0x7000) !== 0 || (limit15 & 0x7000) !== 0) {
        return "v2";
      }
    }
  }
  return "v1";
};

const decodeMasterRegions = (
  raw: number,
  version: "v1" | "v2",
): {
  readonly readRegions: readonly IntelIfdRegionType[];
  readonly writeRegions: readonly IntelIfdRegionType[];
  readonly requesterId: number | null;
} => {
  const readRegions: IntelIfdRegionType[] = [];
  const writeRegions: IntelIfdRegionType[] = [];

  if (version === "v1") {
    const rdBits = (raw >>> 16) & 0xff;
    const wrBits = (raw >>> 24) & 0xff;
    for (let i = 0; i < 8; i++) {
      if ((rdBits & (1 << i)) !== 0)
        readRegions.push(INTEL_IFD_REGION_TYPES[i]!);
      if ((wrBits & (1 << i)) !== 0)
        writeRegions.push(INTEL_IFD_REGION_TYPES[i]!);
    }
    return { readRegions, writeRegions, requesterId: raw & 0xffff };
  }

  // IFD v2: bits [19:8] read regions 0..11, bits [31:20] write regions 0..11,
  // bits [3:0] extended read regions 12..15, bits [7:4] extended write regions 12..15.
  const rdLo = (raw >>> 8) & 0xfff;
  const wrLo = (raw >>> 20) & 0xfff;
  const rdHi = raw & 0x0f;
  const wrHi = (raw >>> 4) & 0x0f;
  const rdFull = rdLo | (rdHi << 12);
  const wrFull = wrLo | (wrHi << 12);
  for (let i = 0; i < INTEL_IFD_MAX_REGIONS; i++) {
    if ((rdFull & (1 << i)) !== 0) readRegions.push(INTEL_IFD_REGION_TYPES[i]!);
    if ((wrFull & (1 << i)) !== 0)
      writeRegions.push(INTEL_IFD_REGION_TYPES[i]!);
  }
  return { readRegions, writeRegions, requesterId: null };
};

const decodeDensity = (code: number): number | null =>
  DENSITY_BYTES_BY_CODE[code] ?? null;

export type IntelIfdParseFailure =
  | ParseFailureError<"unrecognized">
  | ParseFailureError<"malformed">
  | ParseFailureError<"truncated">;

/**
 * Parse an Intel SPI Flash Descriptor (up to 4 KiB) together with the total
 * carrier image size so regions lying past EOF are retained as metadata facts
 * rather than causing a whole-file refusal.
 */
export const parseIntelIfd = (
  descriptorBytes: Uint8Array,
  carrierFileSize: number,
): Result<ParsedIntelIfd, IntelIfdParseFailure> => {
  const sigOffset = locateIfdSignatureOffset(descriptorBytes);
  if (sigOffset === undefined) {
    return err(
      unrecognizedInput(
        "intel-ifd",
        "not an Intel SPI Flash Descriptor (0x0FF0A55A)",
      ),
    );
  }
  if (descriptorBytes.length < INTEL_IFD_MIN_HEADER_BYTES) {
    return err(
      truncatedInput(
        "intel-ifd",
        "Intel Flash Descriptor header is truncated",
        {
          offset: sigOffset,
          extent: {
            availableBytes: descriptorBytes.length,
            requiredBytes: INTEL_IFD_MIN_HEADER_BYTES,
          },
        },
      ),
    );
  }

  const flmap0 = readLe32(descriptorBytes, sigOffset + 4);
  const flmap1 = readLe32(descriptorBytes, sigOffset + 8);
  const flmap2 = readLe32(descriptorBytes, sigOffset + 12);

  const fcba = (flmap0 & 0xff) << 4;
  const nc = ((flmap0 >>> 8) & 0x3) + 1;
  const frba = ((flmap0 >>> 16) & 0xff) << 4;
  const nr = (flmap0 >>> 24) & 0x7;

  const fmba = (flmap1 & 0xff) << 4;
  const nm = (flmap1 >>> 8) & 0x7;
  const fpsba = ((flmap1 >>> 16) & 0xff) << 4;
  const psl = (flmap1 >>> 24) & 0xff;
  const fmsba = (flmap2 & 0xff) << 4;

  const headerMinBase = sigOffset + 0x10;
  for (const [label, off, need] of [
    ["FCBA", fcba, 12],
    ["FRBA", frba, 20],
    ["FMBA", fmba, 12],
  ] as const) {
    if (off < headerMinBase || off + need > INTEL_IFD_DESCRIPTOR_BYTES) {
      return err(
        malformedInput(
          "intel-ifd",
          `Intel IFD ${label} offset 0x${off.toString(16)} lies outside the 4 KiB Flash Descriptor`,
          { offset: sigOffset + 4, field: label },
        ),
      );
    }
    if (off + need > descriptorBytes.length) {
      return err(
        truncatedInput(
          "intel-ifd",
          `Intel IFD ${label} table at offset 0x${off.toString(16)} requires ${String(off + need)} bytes`,
          {
            offset: off,
            field: label,
            extent: {
              availableBytes: descriptorBytes.length,
              requiredBytes: off + need,
            },
          },
        ),
      );
    }
  }

  const regionSlotCount = computeRegionSlotCount(fcba, frba, fmba, fpsba, psl);
  const frbaRequired = frba + regionSlotCount * 4;
  if (frbaRequired > descriptorBytes.length) {
    return err(
      truncatedInput(
        "intel-ifd",
        `Intel IFD FRBA region table (${String(regionSlotCount)} slots) requires ${String(frbaRequired)} bytes`,
        {
          offset: frba,
          field: "FRBA",
          extent: {
            availableBytes: descriptorBytes.length,
            requiredBytes: frbaRequired,
          },
        },
      ),
    );
  }

  const rawFlregs: number[] = [];
  for (let i = 0; i < regionSlotCount; i++) {
    rawFlregs.push(readLe32(descriptorBytes, frba + i * 4));
  }

  const flcomp = readLe32(descriptorBytes, fcba);
  const flill = readLe32(descriptorBytes, fcba + 4);
  const ifdVersion = detectIfdVersion(nr, psl, nc, flcomp, rawFlregs);

  const componentDensitiesBytes: (number | null)[] = [];
  if (ifdVersion === "v1") {
    componentDensitiesBytes.push(decodeDensity(flcomp & 0x7));
    if (nc >= 2)
      componentDensitiesBytes.push(decodeDensity((flcomp >>> 3) & 0x7));
  } else {
    componentDensitiesBytes.push(decodeDensity(flcomp & 0xf));
    if (nc >= 2)
      componentDensitiesBytes.push(decodeDensity((flcomp >>> 4) & 0xf));
  }

  const baseMask = ifdVersion === "v2" ? 0x7fff : 0x0fff;
  const regions: ParsedIntelIfdRegion[] = [];
  const limitations: string[] = [];
  let coverageUnknown = false;
  let declaredImageBytes = Math.min(
    carrierFileSize,
    INTEL_IFD_DESCRIPTOR_BYTES,
  );

  for (let i = 0; i < regionSlotCount; i++) {
    const raw = rawFlregs[i]!;
    if (raw === 0xffffffff) continue;
    const base = (raw & baseMask) << 12;
    const limit = (((raw >>> 16) & baseMask) << 12) | 0xfff;
    // Unused regions have base > limit (e.g. 0x00007fff / 0x00001fff) or all-zero for non-FD slots.
    if (base > limit) continue;
    if (i > 0 && raw === 0) continue;

    const sizeBytes = limit - base + 1;
    const regionEnd = limit + 1;
    if (regionEnd > declaredImageBytes) declaredImageBytes = regionEnd;

    const presentInFile = regionEnd <= carrierFileSize;
    const truncatedInFile = !presentInFile && base < carrierFileSize;
    if (!presentInFile) {
      coverageUnknown = true;
      limitations.push(
        `IFD region ${String(i)} (${INTEL_IFD_REGION_TYPES[i]!}, 0x${base.toString(16)}..0x${limit.toString(16)}) extends past carrier EOF (${String(carrierFileSize)} bytes) and is omitted from extracted entries.`,
      );
    }

    regions.push({
      regionIndex: i,
      regionType: INTEL_IFD_REGION_TYPES[i]!,
      logicalPath: REGION_PATH_NAMES[i]!,
      baseAddress: base,
      limitAddress: limit,
      sizeBytes,
      presentInFile,
      truncatedInFile,
      flregRaw: raw,
    });
  }

  // Detect overlapping active regions (hardware misconfiguration or malformed descriptor).
  let overlappingRegionPairs = 0;
  for (let i = 0; i < regions.length; i++) {
    for (let j = i + 1; j < regions.length; j++) {
      const a = regions[i]!;
      const b = regions[j]!;
      if (a.baseAddress <= b.limitAddress && b.baseAddress <= a.limitAddress) {
        overlappingRegionPairs += 1;
      }
    }
  }
  if (overlappingRegionPairs > 0) {
    coverageUnknown = true;
    limitations.push(
      `Intel IFD declares ${String(overlappingRegionPairs)} overlapping region pair(s).`,
    );
  }

  // Decode Flash Master access control registers (FLMSTR1..FLMSTR6).
  // Determine slot presence from the descriptor layout rather than skipping
  // 0xffffffff or 0x00000000: in IFD v2, 0xffffffff grants every read/write
  // bit (e.g. `ifdtool -u`) while 0x00000000 revokes all grants.
  const masterSectionSlots = computeMasterSectionSlots(
    fcba,
    frba,
    fmba,
    fpsba,
    psl,
    fmsba,
  );
  const activeRegionTypes = new Set<IntelIfdRegionType>(
    regions.map((r) => r.regionType),
  );
  const masters: IntelIfdMasterAccess[] = [];
  const masterLimit =
    ifdVersion === "v1"
      ? Math.min(masterSectionSlots, Math.max(3, nm + 1))
      : masterSectionSlots;
  for (let i = 0; i < masterLimit; i++) {
    const off = fmba + i * 4;
    const mandatorySlot =
      ifdVersion === "v1" ? true : i < 3 || i === 4 || (nm >= 4 && i < nm);
    if (
      off + 4 > descriptorBytes.length ||
      off + 4 > INTEL_IFD_FLUMAP1_OFFSET
    ) {
      if (mandatorySlot) {
        coverageUnknown = true;
        limitations.push(
          `Intel IFD master register FLMSTR${String(i + 1)} (${MASTER_ROLES[i]!}) at offset 0x${off.toString(16)} lies past available descriptor bytes and was not read.`,
        );
      }
      break;
    }
    const raw = readLe32(descriptorBytes, off);
    if (!mandatorySlot) {
      // Optional server/extension slots (FLMSTR4 DevExp, FLMSTR6 IE) on IFD v2
      // default to erased 0xffffffff on client PCH layouts when undeclared.
      const hasOptionalRegion =
        i === 3
          ? activeRegionTypes.has("device-exp1") ||
            activeRegionTypes.has("device-exp2")
          : i === 5 && activeRegionTypes.has("ie");
      if (raw === 0xffffffff && !hasOptionalRegion) continue;
    }
    const decoded = decodeMasterRegions(raw, ifdVersion);
    masters.push({
      master_index: i + 1,
      role: MASTER_ROLES[i]!,
      flmstr_raw: raw,
      requester_id: decoded.requesterId,
      read_regions: [...decoded.readRegions],
      write_regions: [...decoded.writeRegions],
    });
  }

  // Decode ME VSCC JEDEC Flash ID table from FLUMAP1 (offset 0xEFC).
  const vsccEntries: IntelIfdVsccEntry[] = [];
  let omittedVsccEntries = 0;
  if (descriptorBytes.length >= INTEL_IFD_OEM_OFFSET) {
    const flumap1 = readLe32(descriptorBytes, INTEL_IFD_FLUMAP1_OFFSET);
    if (flumap1 !== 0xffffffff && flumap1 !== 0) {
      const vtba = (flumap1 & 0xff) << 4;
      const vtl = (flumap1 >>> 8) & 0xff;
      const totalEntries = vtl >>> 1;
      const hasOddTrailingDword = (vtl & 1) !== 0;
      if (vtl > 0) {
        if (vtba < headerMinBase || vtba >= INTEL_IFD_FLUMAP1_OFFSET) {
          coverageUnknown = true;
          omittedVsccEntries += totalEntries;
          limitations.push(
            `FLUMAP1 declares ME VSCC table (VTL=${String(vtl)}, ${String(totalEntries)} entry(ies)) at out-of-bounds VTBA 0x${vtba.toString(16)}; entries were not read.`,
          );
        } else {
          const tableBound = Math.min(
            INTEL_IFD_FLUMAP1_OFFSET,
            descriptorBytes.length,
          );
          let unreadEntries = 0;
          for (let i = 0; i < totalEntries; i++) {
            const entryOff = vtba + i * 8;
            if (entryOff + 8 > tableBound) {
              unreadEntries = totalEntries - i;
              break;
            }
            const jid = readLe32(descriptorBytes, entryOff);
            const vscc = readLe32(descriptorBytes, entryOff + 4);
            if (jid === 0xffffffff && vscc === 0xffffffff) continue;
            if (vsccEntries.length < INTEL_IFD_MAX_VSCC_INLINE) {
              vsccEntries.push({
                jid_raw: jid,
                vscc_raw: vscc,
                vendor_id: hexByte(jid & 0xff),
                device_id: hexWord((jid >>> 8) & 0xffff),
              });
            } else {
              omittedVsccEntries += 1;
            }
          }
          if (unreadEntries > 0) {
            coverageUnknown = true;
            omittedVsccEntries += unreadEntries;
            limitations.push(
              `FLUMAP1 declares ${String(totalEntries)} ME VSCC entry(ies) at VTBA 0x${vtba.toString(16)} (VTL=${String(vtl)}), but ${String(unreadEntries)} entry(ies) extend past 0x${tableBound.toString(16)} and could not be read.`,
            );
          }
          if (hasOddTrailingDword) {
            coverageUnknown = true;
            limitations.push(
              `FLUMAP1 declares odd VTL=${String(vtl)} dwords at VTBA 0x${vtba.toString(16)}; trailing 4-byte partial VSCC dword was not decoded.`,
            );
          }
        }
      }
    }
  } else {
    coverageUnknown = true;
    limitations.push(
      `Carrier file (${String(carrierFileSize)} bytes) is shorter than a full 4 KiB Intel Flash Descriptor; FLUMAP1/VSCC and OEM bytes were not read.`,
    );
  }

  if (carrierFileSize > declaredImageBytes && declaredImageBytes > 0) {
    coverageUnknown = true;
    limitations.push(
      `${String(carrierFileSize - declaredImageBytes)} trailing byte(s) follow the highest declared IFD region limit (0x${(declaredImageBytes - 1).toString(16)}).`,
    );
  }

  return ok({
    ifdVersion,
    signatureOffset: sigOffset,
    descriptorBytes: Math.min(
      descriptorBytes.length,
      INTEL_IFD_DESCRIPTOR_BYTES,
    ),
    declaredImageBytes,
    componentCount: nc,
    componentDensitiesBytes,
    regionSlotCount,
    overlappingRegionPairs,
    flmap0Raw: flmap0,
    flmap1Raw: flmap1,
    flmap2Raw: flmap2,
    flcompRaw: flcomp,
    flillRaw: flill,
    pchStrapCount: psl,
    vsccEntries,
    omittedVsccEntries,
    masters,
    regions,
    limitations,
    coverageUnknown,
  });
};

const isAllErasedFf = (bytes: Uint8Array): boolean => {
  if (bytes.length === 0) return false;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0xff) return false;
  }
  return true;
};

const hasAsciiAt = (
  bytes: Uint8Array,
  offset: number,
  ascii: string,
): boolean => {
  if (offset < 0 || offset + ascii.length > bytes.length) return false;
  for (let i = 0; i < ascii.length; i++) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
};

const hasCorebootMarker = (bytes: Uint8Array): boolean => {
  for (let off = 0; off + 8 <= bytes.length; off += 64) {
    if (
      hasAsciiAt(bytes, off, "__FMAP__") ||
      hasAsciiAt(bytes, off, "LARCHIVE")
    ) {
      return true;
    }
  }
  if (bytes.length >= 4) {
    for (let off = 0; off + 32 <= bytes.length; off += 4) {
      if (
        hasAsciiAt(bytes, off, "ORBC") &&
        (hasAsciiAt(bytes, off + 4, "1111") ||
          hasAsciiAt(bytes, off + 4, "1112"))
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Classify a bounded sample of the IFD BIOS region without unpacking or
 * executing it. UEFI admission is supplied by the owning UEFI format probe
 * (`admitUefiFlashImage`) so `bios_region_payload_hint === "uefi"` matches
 * what `inspect_uefi_firmware` admits.
 */
export const probeIntelIfdBiosPayloadHint = (
  sample: Uint8Array,
  options: { readonly uefiAdmitted?: boolean } = {},
): IntelIfdPayloadHint => {
  if (isAllErasedFf(sample)) return "empty-erased";
  if (hasCorebootMarker(sample)) return "coreboot-cbfs";
  if (options.uefiAdmitted === true) return "uefi";
  return "unknown";
};

/** Detect Intel ME / CSME Flash Partition Table (`$FPT`) magic at offset 0x00 or 0x10. */
export const hasIntelMeFptSignature = (sample: Uint8Array): boolean =>
  hasAsciiAt(sample, 0x00, "$FPT") || hasAsciiAt(sample, 0x10, "$FPT");

export const buildIntelIfdMetadata = (
  parsed: ParsedIntelIfd,
  biosPayloadHint: IntelIfdPayloadHint | null,
  meFptPresent: boolean | null,
): IntelIfdMetadata => {
  const hostMaster = parsed.masters.find((m) => m.role === "host-bios");
  const meMaster = parsed.masters.find((m) => m.role === "intel-me");

  const exposedCount = parsed.regions.filter((r) => r.presentInFile).length;
  const missingCount = parsed.regions.length - exposedCount;

  const regionSummaries: IntelIfdRegionSummary[] = parsed.regions.map((r) => ({
    region_index: r.regionIndex,
    region_type: r.regionType,
    logical_path: r.presentInFile ? r.logicalPath : null,
    base_address: r.baseAddress,
    limit_address: r.limitAddress,
    size_bytes: r.sizeBytes,
    present_in_file: r.presentInFile,
    truncated_in_file: r.truncatedInFile,
    flreg_raw: r.flregRaw,
  }));

  return {
    kind: "intel-ifd",
    ifd_version: parsed.ifdVersion,
    signature_offset: parsed.signatureOffset,
    descriptor_bytes: parsed.descriptorBytes,
    declared_image_bytes: parsed.declaredImageBytes,
    component_count: parsed.componentCount,
    component_densities_bytes: [...parsed.componentDensitiesBytes],
    region_slot_count: parsed.regionSlotCount,
    active_region_count: parsed.regions.length,
    exposed_region_count: exposedCount,
    missing_or_truncated_region_count: missingCount,
    overlapping_region_pairs: parsed.overlappingRegionPairs,
    flmap0_raw: parsed.flmap0Raw,
    flmap1_raw: parsed.flmap1Raw,
    flmap2_raw: parsed.flmap2Raw,
    flcomp_raw: parsed.flcompRaw,
    flill_raw: parsed.flillRaw,
    pch_strap_count: parsed.pchStrapCount,
    vscc_entries: [...parsed.vsccEntries],
    omitted_vscc_entries: parsed.omittedVsccEntries,
    security: {
      descriptor_locked:
        hostMaster !== undefined
          ? !hostMaster.write_regions.includes("flash-descriptor")
          : null,
      me_region_host_readable:
        hostMaster !== undefined
          ? hostMaster.read_regions.includes("intel-me")
          : null,
      me_region_host_writable:
        hostMaster !== undefined
          ? hostMaster.write_regions.includes("intel-me")
          : null,
      me_can_write_bios:
        meMaster !== undefined ? meMaster.write_regions.includes("bios") : null,
      bios_region_payload_hint: biosPayloadHint,
      me_fpt_signature_present: meFptPresent,
    },
    masters: [...parsed.masters],
    regions: regionSummaries,
  };
};
