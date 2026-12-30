import { z } from "zod";
import {
  firmwareMmioAttributionBasisSchema,
  firmwareMmioRegionKindSchema,
  mmioAttributionBasis,
} from "../firmware/firmwareMmio.js";
import { classifySplitImmediateAddressRegion } from "../firmware/firmwareAddressRegions.js";
import {
  classifyLoadedConstant,
  EMPTY_SVD_PERIPHERAL_PROFILE,
} from "../firmware/firmwareLiteralPoolRegions.js";
import { addressCoordinate } from "./addressCoordinate.js";

export const nativeReferenceMmioSchema = z
  .strictObject({
    region_kind: firmwareMmioRegionKindSchema,
    attribution_basis: firmwareMmioAttributionBasisSchema,
    architectural_block: z.string().min(1).nullable(),
  })
  .describe(
    "Region of the reference target taken from the architecture memory map, never from a peripheral profile. Address-map attribution is a convention, not proof of what the device maps there; other means outside every known region. Omitted when the processor is unsupported, the address space is not the default one, or the target is wider than the processor's address width.",
  );

export type NativeReferenceProcessor =
  | "cortex-m"
  | "xtensa"
  | "riscv32"
  | "riscv64"
  | "mips32le"
  | "mips32be"
  | "ppc32be"
  | "arm64";

const processorAddressLimit = (processor: NativeReferenceProcessor): bigint =>
  processor === "riscv64" || processor === "arm64"
    ? 0xffff_ffff_ffff_ffffn
    : 0xffff_ffffn;

export const attributeNativeReferenceTarget = (
  processor: NativeReferenceProcessor | undefined,
  targetAddress: string,
): z.output<typeof nativeReferenceMmioSchema> | undefined => {
  if (processor === undefined) return undefined;
  const coordinate = addressCoordinate(targetAddress);
  if (
    coordinate === null ||
    coordinate.space !== null ||
    coordinate.offset > processorAddressLimit(processor)
  )
    return undefined;
  if (processor === "cortex-m" || processor === "xtensa") {
    const classification = classifyLoadedConstant({
      value: Number(coordinate.offset),
      isa: processor === "cortex-m" ? "arm-thumb" : "xtensa",
      baseAddress: 0,
      fileBytes: 0,
      svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
    });
    return {
      region_kind: classification.regionKind,
      attribution_basis: mmioAttributionBasis(classification.regionKind, false),
      architectural_block: classification.architecturalBlock,
    };
  }
  const regionKind = classifySplitImmediateAddressRegion(
    processor,
    coordinate.offset,
    { hasSvdMatch: false, imageStart: 0n, imageEnd: 0n },
  );
  return {
    region_kind: regionKind,
    attribution_basis: mmioAttributionBasis(regionKind, false),
    architectural_block: null,
  };
};
