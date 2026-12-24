import { z } from "zod";
import {
  firmwareMmioAttributionBasisSchema,
  firmwareMmioRegionKindSchema,
  mmioAttributionBasis,
} from "../firmware/firmwareMmio.js";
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
    "Region of the reference target taken from the architecture memory map, never from a peripheral profile. Address-map attribution is a convention, not proof of what the device maps there; other means outside every known region. Omitted when the processor is unsupported, the address space is not the default one, or the target is above 32 bits.",
  );

const MAX_TARGET_OFFSET = 0xffff_ffffn;

export const attributeNativeReferenceTarget = (
  isCortexM: boolean,
  targetAddress: string,
): z.output<typeof nativeReferenceMmioSchema> | undefined => {
  if (!isCortexM) return undefined;
  const coordinate = addressCoordinate(targetAddress);
  if (
    coordinate === null ||
    coordinate.space !== null ||
    coordinate.offset > MAX_TARGET_OFFSET
  )
    return undefined;
  const classification = classifyLoadedConstant({
    value: Number(coordinate.offset),
    isa: "arm-thumb",
    baseAddress: 0,
    fileBytes: 0,
    svdProfile: EMPTY_SVD_PERIPHERAL_PROFILE,
  });
  return {
    region_kind: classification.regionKind,
    attribution_basis: mmioAttributionBasis(classification.regionKind, false),
    architectural_block: classification.architecturalBlock,
  };
};
