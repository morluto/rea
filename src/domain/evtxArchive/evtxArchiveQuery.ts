import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import {
  EVTX_ARCHIVE_MAX_FILE_BYTES,
  EVTX_ARCHIVE_MAX_RECORDS,
} from "./evtxArchive.js";

/** Per-call read and record budgets shared by the input schema and refusal limits. */
export const EVTX_ARCHIVE_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: EVTX_ARCHIVE_MAX_FILE_BYTES,
    default_value: EVTX_ARCHIVE_MAX_FILE_BYTES,
    unit: "bytes",
  },
  max_records: {
    minimum: 1,
    maximum: EVTX_ARCHIVE_MAX_RECORDS,
    default_value: EVTX_ARCHIVE_MAX_RECORDS,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
export type EvtxArchiveBudget = keyof typeof EVTX_ARCHIVE_BUDGETS;

/** The per-call control that stopped an event-log inventory. */
export const evtxArchiveBudgetLimit = (
  parameter: EvtxArchiveBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    parameter,
    EVTX_ARCHIVE_BUDGETS[parameter],
    effectiveValue,
  );

export const inspectEvtxArchiveInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to one local Windows Event Log (.evtx) file",
  ),
  format: z.enum(["evtx"]).default("evtx"),
  max_file_bytes: parameterBudgetSchema(
    EVTX_ARCHIVE_BUDGETS.max_file_bytes,
  ).describe("Maximum bytes read from the log file (up to 64 MiB)"),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based file-order ordinal of the first event record to list; set it to page.next_offset for the next records, or to the larger of 0 and page.total minus max_records for the file tail",
    ),
  max_records: parameterBudgetSchema(EVTX_ARCHIVE_BUDGETS.max_records).describe(
    "Maximum event records listed in this page (up to 20000); every record is still counted in page.total",
  ),
});
export type InspectEvtxArchiveInput = z.output<
  typeof inspectEvtxArchiveInputSchema
>;
