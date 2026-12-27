import { z } from "zod";
import type { AnalysisParameterLimit } from "../analysisSettings.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  PACKETLOGGER_MAX_ATT_PAYLOAD_BYTES,
  PACKETLOGGER_MAX_FILE_BYTES,
  PACKETLOGGER_MAX_RECORDS,
} from "./packetLogger.js";

export const PACKETLOGGER_BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: PACKETLOGGER_MAX_FILE_BYTES,
    default_value: PACKETLOGGER_MAX_FILE_BYTES,
    unit: "bytes",
  },
  max_records: {
    minimum: 1,
    maximum: PACKETLOGGER_MAX_RECORDS,
    default_value: PACKETLOGGER_MAX_RECORDS,
    unit: "count",
  },
  max_att_payload_bytes: {
    minimum: 1,
    maximum: PACKETLOGGER_MAX_ATT_PAYLOAD_BYTES,
    default_value: PACKETLOGGER_MAX_ATT_PAYLOAD_BYTES,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;
export type PacketLoggerBudget = keyof typeof PACKETLOGGER_BUDGETS;

export const packetLoggerBudgetLimit = (
  parameter: PacketLoggerBudget,
  effectiveValue: number,
): AnalysisParameterLimit =>
  parameterBudgetLimit(
    parameter,
    PACKETLOGGER_BUDGETS[parameter],
    effectiveValue,
  );

export const inspectPacketLoggerInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to one saved Apple PacketLogger (.pklg) Bluetooth capture file",
  ),
  format: z.enum(["packetlogger"]).default("packetlogger"),
  max_file_bytes: parameterBudgetSchema(
    PACKETLOGGER_BUDGETS.max_file_bytes,
  ).describe("Maximum bytes read from the .pklg file (up to 64 MiB)"),
  offset: z
    .int()
    .nonnegative()
    .default(0)
    .describe(
      "Zero-based matching-record ordinal of the first record to list; set it to page.next_offset for the next records",
    ),
  max_records: parameterBudgetSchema(PACKETLOGGER_BUDGETS.max_records).describe(
    "Maximum matching records listed in this page (up to 20000); every record is still counted in summary.records and page.total",
  ),
  connection_handle: z
    .int()
    .min(0)
    .max(0x0fff)
    .optional()
    .describe(
      "Optional 12-bit ACL connection handle filter for the listed records page; capture-wide summaries remain complete",
    ),
  attribute_handle: z
    .int()
    .min(0)
    .max(0xffff)
    .optional()
    .describe(
      "Optional 16-bit BLE ATT attribute handle filter for the listed records page; capture-wide summaries remain complete",
    ),
  att_only: z
    .boolean()
    .default(false)
    .describe(
      "List only BLE ATT (L2CAP CID 0x0004) records in records; capture-wide summaries remain complete",
    ),
  max_att_payload_bytes: parameterBudgetSchema(
    PACKETLOGGER_BUDGETS.max_att_payload_bytes,
  )
    .unwrap()
    .optional()
    .describe(
      "Opt into extracting hex ATT attribute values on the listed page up to this total byte budget (up to 1 MiB). Omit to return offsets and lengths only.",
    ),
});

export type InspectPacketLoggerInput = z.output<
  typeof inspectPacketLoggerInputSchema
>;
