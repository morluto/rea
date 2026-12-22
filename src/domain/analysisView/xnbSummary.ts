import { z } from "zod";

import { byteBoundedList } from "../boundedList.js";
import {
  xnbMetadataSchema,
  type XnbMetadata,
} from "../formatMetadata/xnbMetadata.js";
import { offset } from "../formatMetadata/primitives.js";

const SUMMARY_TYPE_READER_BYTES = 8 * 1024;

export const xnbSummaryMetadataSchema = xnbMetadataSchema.extend({
  kind: z.literal("xnb-summary"),
  type_readers: z
    .strictObject({
      items: xnbMetadataSchema.shape.type_readers.unwrap(),
      omitted: offset,
    })
    .nullable(),
});

export const summarizeXnb = (
  metadata: XnbMetadata,
): z.infer<typeof xnbSummaryMetadataSchema> => ({
  ...metadata,
  kind: "xnb-summary",
  type_readers:
    metadata.type_readers === null
      ? null
      : byteBoundedList(metadata.type_readers, SUMMARY_TYPE_READER_BYTES),
});
