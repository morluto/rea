import { z } from "zod";

const armMProfile = <Label extends string>(label: Label) =>
  ({ architecture: "arm", label, isaMode: "thumb" }) as const;

export const ARCHITECTURE_VARIANTS = {
  "armv6-m": armMProfile("ARMv6-M"),
  "armv7-m": armMProfile("ARMv7-M"),
  "armv7e-m": armMProfile("ARMv7E-M"),
  "armv8-m.base": armMProfile("ARMv8-M Baseline"),
  "armv8-m.main": armMProfile("ARMv8-M Mainline"),
  "armv8.1-m.main": armMProfile("ARMv8.1-M Mainline"),
} as const satisfies Record<
  string,
  {
    readonly architecture: "arm";
    readonly label: string;
    readonly isaMode: "thumb";
  }
>;

export type ArchitectureVariant = keyof typeof ARCHITECTURE_VARIANTS;

export const ARCHITECTURE_VARIANT_NAMES = Object.keys(
  ARCHITECTURE_VARIANTS,
) as [ArchitectureVariant, ...ArchitectureVariant[]];

export const architectureVariantSchema = z.enum(ARCHITECTURE_VARIANT_NAMES);

export type RawEntryIsaMode =
  (typeof ARCHITECTURE_VARIANTS)[ArchitectureVariant]["isaMode"];

export const architectureVariantRow = (name: unknown) => {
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
