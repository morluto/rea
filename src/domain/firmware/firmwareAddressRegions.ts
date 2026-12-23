import type {
  FirmwareMmioRegionKind,
  FirmwareSplitImmediateArchitecture,
} from "./firmwareMmio.js";

interface SplitImmediateAddressRegionOptions {
  readonly hasSvdMatch: boolean;
  readonly imageStart: bigint;
  readonly imageEnd: bigint;
}

export const classifySplitImmediateAddressRegion = (
  architecture: FirmwareSplitImmediateArchitecture,
  synthesizedAddress: bigint,
  options: SplitImmediateAddressRegionOptions,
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
    if (
      (synthesizedAddress >= 0xc3e0_0000n &&
        synthesizedAddress <= 0xc3ff_ffffn) ||
      (synthesizedAddress >= 0xe000_0000n && synthesizedAddress <= 0xffef_ffffn)
    ) {
      return "architectural_mmio";
    }
    return "other";
  }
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
