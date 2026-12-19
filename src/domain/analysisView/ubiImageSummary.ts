import { z } from "zod";

import {
  ubiImageMetadataSchema,
  type UbiImageMetadata,
} from "../formatMetadata/firmwareMetadata.js";
import { uint32 } from "../formatMetadata/primitives.js";

export const ubiImageSummaryMetadataSchema = ubiImageMetadataSchema
  .omit({ volumes: true })
  .extend({
    kind: z.literal("ubi-image-summary"),
    volume_count: uint32,
    extractable_volume_count: uint32,
  });

export const summarizeUbiImage = (
  metadata: UbiImageMetadata,
): z.infer<typeof ubiImageSummaryMetadataSchema> => {
  const { volumes, ...rest } = metadata;
  let extractableVolumeCount = 0;
  for (const volume of volumes)
    if (volume.extractable) extractableVolumeCount += 1;
  return {
    ...rest,
    kind: "ubi-image-summary",
    volume_count: volumes.length,
    extractable_volume_count: extractableVolumeCount,
  };
};
