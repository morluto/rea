import { sha256Hex } from "../../kernel/sha256Hex.js";
import type { ArchitectureVariant } from "../architectureVariant.js";
import { readUint16At, readUint32At } from "../binaryContainer.js";
import { err, ok, type Result } from "../result.js";
import {
  ARM_M_PROFILE_VECTOR_PREFIX_BYTES,
  VECTOR_WORD_BYTES,
  armIrq0Address,
  decodeArmMProfileHandler,
  armMProfileThumbCodeAddress,
  decodeArmMProfileVectorWords,
} from "./armMProfileVectorWords.js";
import {
  ARM_MIN_VTOR_ALIGNMENT_BYTES,
  ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
} from "./firmwareArmExceptions.js";
import type { HexRecordImage } from "./hexRecords.js";
import { thumbInstructionBytes } from "./thumbInstruction.js";

export interface IntelHexSelection {
  readonly variant: ArchitectureVariant;
  readonly vectorAddress: number;
}

interface ProgramRegion {
  readonly ordinal: number;
  readonly start: number;
  readonly length: number;
  readonly sha256: string;
  readonly firstLine: number;
  readonly lastLine: number;
  readonly recordCount: number;
}

export interface IntelHexProgram {
  readonly selection: IntelHexSelection;
  readonly vtorAlignment?: "unknown";
  readonly declaredStart: number | null;
  readonly declaredStartSegment?: {
    readonly cs: number;
    readonly ip: number;
    readonly line: number;
  };
  readonly initialStackPointer: number;
  readonly resetWord: number;
  readonly resetAddress: number;
  readonly irq0?: ReturnType<typeof inspectIrq0>;
  readonly regions: readonly ProgramRegion[];
  readonly decodedBytes: number;
  readonly trailingLine?: number;
}

export type IntelHexProgramRefusal =
  | { readonly kind: "incomplete" }
  | {
      readonly kind: "unsupported-addressing";
      readonly dataAddressing: "segmented" | "mixed" | null;
    }
  | {
      readonly kind: "conflicting-start-segment";
      readonly resetAddress: number;
      readonly cs: number;
      readonly ip: number;
      readonly line: number;
    }
  | {
      readonly kind: "invalid-table";
      readonly alignment: number;
      readonly address: number;
    }
  | { readonly kind: "missing-table"; readonly address: number }
  | {
      readonly kind:
        | "even-reset"
        | "erased-reset"
        | "reset-in-table"
        | "missing-reset";
      readonly initialStackPointer: number;
      readonly resetWord: number;
    }
  | {
      readonly kind: "conflicting-start";
      readonly resetAddress: number;
      readonly declaredStart: number;
    };

export const declaredStartRole = (
  {
    resetAddress,
    resetWord,
    selection,
  }: Pick<IntelHexProgram, "resetAddress" | "resetWord" | "selection">,
  declaredStart: number,
): "reset" | "vector-table" | undefined => {
  if (declaredStart === resetAddress || declaredStart === resetWord)
    return "reset";
  return declaredStart === selection.vectorAddress ? "vector-table" : undefined;
};

const backing = (
  regions: HexRecordImage["regions"],
  address: number,
  size: number,
) =>
  regions.find(
    (region) => region.start <= address && address + size - 1 <= region.end,
  );

const thumbWidth = (regions: HexRecordImage["regions"], address: number) => {
  const code = backing(regions, address, 2);
  if (code === undefined) return undefined;
  const first = readUint16At(code.bytes, address - code.start, true);
  const width = thumbInstructionBytes(first);
  return address + width <= code.end + 1 ? width : undefined;
};

const inspectIrq0 = (
  regions: HexRecordImage["regions"],
  vectorAddress: number,
  resetAddress: number,
  resetWidth: number,
) => {
  const slot = armIrq0Address(vectorAddress);
  const overlapsTable = (address: number, width: number) =>
    address + width > vectorAddress && address < slot + VECTOR_WORD_BYTES;
  if (overlapsTable(resetAddress, resetWidth))
    return { status: "reset-overlap" } as const;
  const source = backing(regions, slot, VECTOR_WORD_BYTES);
  if (source === undefined) return undefined;
  const handler = decodeArmMProfileHandler(
    readUint32At(source.bytes, slot - source.start, true),
  );
  if (handler.status !== "active") return handler;
  const instructionBytes = thumbWidth(regions, handler.address);
  if (instructionBytes === undefined)
    return { ...handler, coverage: "incomplete" } as const;
  if (overlapsTable(handler.address, instructionBytes))
    return { ...handler, coverage: "overlaps-table" } as const;
  return { ...handler, coverage: "backed", instructionBytes } as const;
};

export const planIntelHexProgram = (
  image: HexRecordImage,
  selection: IntelHexSelection,
): Result<IntelHexProgram, IntelHexProgramRefusal> => {
  const { intel, regions } = image;
  if (!image.terminated) return err({ kind: "incomplete" });
  if (intel === null)
    return err({ kind: "unsupported-addressing", dataAddressing: null });
  const { dataAddressing, startSegment, startLinear } = intel;
  if (dataAddressing === "segmented" || dataAddressing === "mixed")
    return err({ kind: "unsupported-addressing", dataAddressing });
  const { vectorAddress, variant } = selection;
  const vtorAlignment = ARM_MIN_VTOR_ALIGNMENT_BYTES[variant];
  const alignment = ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES;
  if (
    !Number.isInteger(vectorAddress) ||
    vectorAddress < 0 ||
    vectorAddress > 0xffff_ffff ||
    vectorAddress % alignment !== 0
  )
    return err({ kind: "invalid-table", alignment, address: vectorAddress });

  const table = backing(
    regions,
    vectorAddress,
    ARM_M_PROFILE_VECTOR_PREFIX_BYTES,
  );
  if (table === undefined)
    return err({ kind: "missing-table", address: vectorAddress });
  const [initialStackPointer, resetWord] = decodeArmMProfileVectorWords(
    table.bytes,
    vectorAddress - table.start,
  );
  const observed = { initialStackPointer, resetWord };
  if (resetWord === 0xffff_ffff)
    return err({ kind: "erased-reset", ...observed });
  const resetAddress = armMProfileThumbCodeAddress(resetWord);
  if (resetAddress === null) return err({ kind: "even-reset", ...observed });
  const width = thumbWidth(regions, resetAddress);
  if (width === undefined) return err({ kind: "missing-reset", ...observed });
  if (
    resetAddress + width > vectorAddress &&
    resetAddress < vectorAddress + ARM_M_PROFILE_VECTOR_PREFIX_BYTES
  )
    return err({ kind: "reset-in-table", ...observed });

  const placement = { selection, resetAddress, resetWord };
  const segment =
    startSegment === undefined
      ? undefined
      : {
          cs: startSegment.value[0],
          ip: startSegment.value[1],
          line: startSegment.line,
        };
  if (
    segment !== undefined &&
    declaredStartRole(placement, segment.cs * 16 + segment.ip) === undefined
  )
    return err({ kind: "conflicting-start-segment", resetAddress, ...segment });
  const declaredStart = startLinear?.value ?? null;
  if (
    declaredStart !== null &&
    declaredStartRole(placement, declaredStart) === undefined
  )
    return err({ kind: "conflicting-start", declaredStart, resetAddress });

  const irq0 = inspectIrq0(regions, vectorAddress, resetAddress, width);
  return ok<IntelHexProgram>({
    ...(irq0 === undefined ? {} : { irq0 }),
    selection: { variant, vectorAddress },
    ...(vtorAlignment === null ? { vtorAlignment: "unknown" } : {}),
    declaredStart,
    ...(segment === undefined ? {} : { declaredStartSegment: segment }),
    ...observed,
    resetAddress,
    decodedBytes: image.metadata.data_bytes,
    ...(image.trailingLine === null
      ? {}
      : { trailingLine: image.trailingLine }),
    regions: regions.map((region, ordinal) => ({
      ordinal,
      start: region.start,
      length: region.bytes.length,
      sha256: sha256Hex(region.bytes),
      firstLine: region.firstLine,
      lastLine: region.lastLine,
      recordCount: region.recordCount,
    })),
  });
};
