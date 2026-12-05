import type {
  LoongArchElfMetadata,
  LoongArchFloatAbi,
} from "./binaryTargetTypes.js";

export const LOONGARCH_ABI_MODIFIER_MASK = 0x07;
export const LOONGARCH_OBJABI_V1 = 0x40;

export const LOONGARCH_DECLARED_FLAGS =
  LOONGARCH_ABI_MODIFIER_MASK | LOONGARCH_OBJABI_V1;

export const loongArchFloatAbi = (flags: number): LoongArchFloatAbi => {
  switch (flags & LOONGARCH_ABI_MODIFIER_MASK) {
    case 0:
      return "unspecified";
    case 1:
      return "soft";
    case 2:
      return "single";
    case 3:
      return "double";
    default:
      return "reserved";
  }
};

export const loongArchObjectAbiVersion = (flags: number): 0 | 1 =>
  (flags & LOONGARCH_OBJABI_V1) === 0 ? 0 : 1;

export const loongArchUndeclaredFlags = (flags: number): number =>
  (flags & ~LOONGARCH_DECLARED_FLAGS) >>> 0;

export const loongarchObjectAbiConvention = (version: 0 | 1): string =>
  version === 1 ? "new-world" : "old-world";

export const loongarchAbiDeclaration = (
  flags: number,
): Pick<
  LoongArchElfMetadata,
  "floatAbi" | "objectAbiVersion" | "undeclaredFlags"
> => ({
  floatAbi: loongArchFloatAbi(flags),
  objectAbiVersion: loongArchObjectAbiVersion(flags),
  undeclaredFlags: loongArchUndeclaredFlags(flags),
});
