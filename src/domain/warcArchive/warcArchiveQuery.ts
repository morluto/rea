import { z } from "zod";
import {
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  WARC_ARCHIVE_MAX_DECODED_BYTES,
  WARC_ARCHIVE_MAX_FILE_BYTES,
  WARC_ARCHIVE_MAX_RECORDS,
} from "./warcArchive.js";

export const WARC_FILE_BYTE_BUDGET = {
  minimum: 1,
  maximum: WARC_ARCHIVE_MAX_FILE_BYTES,
  default_value: WARC_ARCHIVE_MAX_FILE_BYTES,
  unit: "bytes",
} as const satisfies ParameterBudget;

export const inspectWarcArchiveInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to one local WARC or WARC.gz file",
  ),
  format: z.literal("warc").default("warc"),
  max_file_bytes: parameterBudgetSchema(WARC_FILE_BYTE_BUDGET).describe(
    "Maximum bytes read from the archive file (up to 64 MiB); compressed input is bounded separately by max_decoded_bytes",
  ),
  max_decoded_bytes: z
    .int()
    .positive()
    .max(WARC_ARCHIVE_MAX_DECODED_BYTES)
    .default(WARC_ARCHIVE_MAX_DECODED_BYTES)
    .describe(
      "Maximum decompressed stream bytes (up to 256 MiB); decompression stops at this bound",
    ),
  max_records: z
    .int()
    .positive()
    .max(WARC_ARCHIVE_MAX_RECORDS)
    .default(WARC_ARCHIVE_MAX_RECORDS)
    .describe(
      "Maximum records inventoried (up to 20000); a larger archive reports the limit instead of listing every record",
    ),
});
export type InspectWarcArchiveInput = z.output<
  typeof inspectWarcArchiveInputSchema
>;
