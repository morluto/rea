import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { NETTRACE_MAX_FILE_BYTES, NETTRACE_MAX_EVENTS } from "./netTrace.js";

export const NETTRACE_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: NETTRACE_MAX_FILE_BYTES,
    default_value: NETTRACE_MAX_FILE_BYTES,
    unit: "bytes",
  },
  max_exception_payload_bytes: {
    minimum: 1,
    maximum: 4 * 1024 * 1024,
    default_value: 4 * 1024 * 1024,
    unit: "bytes",
  },
  max_events: {
    minimum: 1,
    maximum: NETTRACE_MAX_EVENTS,
    default_value: NETTRACE_MAX_EVENTS,
    unit: "count",
  },
} as const satisfies Record<string, ParameterBudget>;
export type NetTraceBudget = keyof typeof NETTRACE_BUDGETS;

export const netTraceBudgetLimit = (
  parameter: NetTraceBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(parameter, NETTRACE_BUDGETS[parameter], effectiveValue);

export const inspectNetTraceInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to one local .NET EventPipe trace (.nettrace) file",
  ),
  format: z.enum(["nettrace"]).default("nettrace"),
  max_file_bytes: parameterBudgetSchema(
    NETTRACE_BUDGETS.max_file_bytes,
  ).describe("Maximum bytes read from the trace file (up to 64 MiB)"),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based file-order ordinal of the first event to list; set it to page.next_offset for the next events, or to the larger of 0 and page.total minus max_events for the file tail",
    ),
  max_events: parameterBudgetSchema(NETTRACE_BUDGETS.max_events).describe(
    "Maximum events listed in this page (up to 20000); every event is still counted in page.total",
  ),
  max_exception_payload_bytes: parameterBudgetSchema(
    NETTRACE_BUDGETS.max_exception_payload_bytes,
  )
    .unwrap()
    .optional()
    .describe(
      "Opt into decoding Microsoft-Windows-DotNETRuntime ExceptionThrown version 1 payloads on this page, using at most this many source bytes (up to 4 MiB). Omit to leave payloads opaque.",
    ),
});
export type InspectNetTraceInput = z.output<typeof inspectNetTraceInputSchema>;
