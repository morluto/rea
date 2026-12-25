import { z } from "zod";

export interface VectorTableLayout {
  readonly name: string;
  readonly byteOrder: "little" | "big";
  readonly resetWord: 0 | 1;
  readonly stackPointerWord: 0 | 1;
  readonly alignment: number;
  readonly alignmentReason: string;
  readonly resetBit0: "thumb" | "even";
}

export const M_PROFILE_VECTOR_TABLE = {
  name: "M-profile",
  byteOrder: "little",
  resetWord: 1,
  stackPointerWord: 0,
  alignment: 128,
  alignmentReason: ", as VTOR requires",
  resetBit0: "thumb",
} as const satisfies VectorTableLayout;

export const SUPERH_VECTOR_TABLE = {
  name: "SuperH",
  byteOrder: "big",
  resetWord: 0,
  stackPointerWord: 1,
  alignment: 4,
  alignmentReason: ", as longword vector reads require",
  resetBit0: "even",
} as const satisfies VectorTableLayout;

const armMProfile = <Label extends string>(label: Label) =>
  ({
    architecture: "arm",
    label,
    isaMode: "thumb",
    vectorTable: M_PROFILE_VECTOR_TABLE,
  }) as const;

const superH = <Label extends string>(label: Label) =>
  ({
    architecture: "superh",
    label,
    vectorTable: SUPERH_VECTOR_TABLE,
  }) as const;

export const ARCHITECTURE_VARIANTS = {
  "armv6-m": armMProfile("ARMv6-M"),
  "armv7-m": armMProfile("ARMv7-M"),
  "armv7e-m": armMProfile("ARMv7E-M"),
  "armv8-m.base": armMProfile("ARMv8-M Baseline"),
  "armv8-m.main": armMProfile("ARMv8-M Mainline"),
  "armv8.1-m.main": armMProfile("ARMv8.1-M Mainline"),
  "sh-1": superH("SH-1"),
  "sh-2": superH("SH-2"),
  "sh-2e": superH("SH-2E"),
  "sh-2a": superH("SH-2A"),
} as const satisfies Record<
  string,
  {
    readonly architecture: "arm" | "superh";
    readonly label: string;
    readonly isaMode?: "thumb";
    readonly vectorTable: VectorTableLayout;
  }
>;

export type ArchitectureVariant = keyof typeof ARCHITECTURE_VARIANTS;

export const ARCHITECTURE_VARIANT_NAMES = Object.keys(
  ARCHITECTURE_VARIANTS,
) as [ArchitectureVariant, ...ArchitectureVariant[]];

export const architectureVariantSchema = z.enum(ARCHITECTURE_VARIANT_NAMES);

export type ArmMProfileVariant = {
  [Name in ArchitectureVariant]: (typeof ARCHITECTURE_VARIANTS)[Name]["architecture"] extends "arm"
    ? Name
    : never;
}[ArchitectureVariant];

export const ARM_M_PROFILE_VARIANT_NAMES = ARCHITECTURE_VARIANT_NAMES.filter(
  (name): name is ArmMProfileVariant =>
    ARCHITECTURE_VARIANTS[name].architecture === "arm",
) as [ArmMProfileVariant, ...ArmMProfileVariant[]];

type IsaModeOf<Row> = Row extends { readonly isaMode: infer Mode }
  ? Mode
  : never;

export type RawEntryIsaMode = IsaModeOf<
  (typeof ARCHITECTURE_VARIANTS)[ArchitectureVariant]
>;

export interface ArchitectureVariantRow {
  readonly name: ArchitectureVariant;
  readonly architecture: (typeof ARCHITECTURE_VARIANTS)[ArchitectureVariant]["architecture"];
  readonly label: string;
  readonly isaMode?: RawEntryIsaMode;
  readonly vectorTable: VectorTableLayout;
}

export const architectureVariantRow = (
  name: unknown,
): ArchitectureVariantRow | undefined => {
  const parsed = architectureVariantSchema.safeParse(name);
  return parsed.success
    ? { name: parsed.data, ...ARCHITECTURE_VARIANTS[parsed.data] }
    : undefined;
};

export const RAW_ENTRY_ISA_MODES = [
  "thumb",
] as const satisfies readonly RawEntryIsaMode[];

export const RAW_ENTRY_ROLES = ["entry", "reset"] as const;

export const RAW_ENTRY_BASES = ["caller", "vector-table"] as const;
