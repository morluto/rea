import { z } from "zod";

import { analysisParameterLimitSchema } from "./analysisSettingDefinitions.js";

export const commandRefusalSchema = z
  .strictObject({
    reason: z
      .enum([
        "unknown_command",
        "wrong_argument_count",
        "invalid_statement",
        "parse_failure",
        "open_failure",
        "invalid_pattern",
      ])
      .describe(
        "unknown_command: the named command does not exist. wrong_argument_count: the named command received the wrong number of arguments. invalid_statement: the provider could not execute a statement. parse_failure: the provider could not parse the input. open_failure: the provider could not open its target and searched nothing. invalid_pattern: the provider could not compile the requested pattern and searched nothing.",
      ),
    command: z
      .string()
      .nullable()
      .describe(
        "The command the refusal line names; null when the line names none.",
      ),
    line: z.string().describe("The provider's refusal line from stderr."),
  })
  .describe(
    "The provider refused the command after starting it; statements after the refused one did not run.",
  );
export type CommandRefusal = z.infer<typeof commandRefusalSchema>;

export interface CommandRejection {
  readonly refusal: CommandRefusal;
  readonly limitation: string;
}

export const commandObservationSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  exit_code: z.union([z.string(), z.number(), z.null()]),
  signal: z.string().nullable(),
  output_budget_bytes: z.int().positive().exactOptional(),
  output_budget_source: z.enum(["default", "request"]).exactOptional(),
  output_truncated: z.boolean(),
  output_limit: analysisParameterLimitSchema.exactOptional(),
  // lifecycle-state: whether the provider process finished the command.
  completion_status: z
    .enum(["complete", "rejected", "unknown"])
    .describe(
      "complete: the provider process completed. rejected: it completed, but the provider reported that it refused the command; refusal and limitations say what ran. unknown: the capture or process ended early.",
    ),
  refusal: commandRefusalSchema.exactOptional(),
  artifact_sha256_after: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
  artifact_changed: z.boolean().nullable(),
  path_b_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .exactOptional()
    .describe(
      "The pre-run SHA-256 of the second comparison operand (path_b); present only when the request selected one.",
    ),
  path_b_sha256_after: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable()
    .exactOptional()
    .describe(
      "The post-run SHA-256 of path_b; null when the recheck did not run or failed, which leaves path_b_changed unknown.",
    ),
  path_b_changed: z
    .boolean()
    .nullable()
    .exactOptional()
    .describe("Whether path_b changed across the call; null when unknown."),
});

export const gdbOutputLimitSchema = z.strictObject({
  kind: z.enum(["command_bytes", "command_records", "mi_line_bytes"]),
  maximum: z.int().positive(),
});
export type GdbOutputLimit = z.infer<typeof gdbOutputLimitSchema>;

const GDB_STREAM_RECORD_PREFIXES = {
  console: "~",
  target: "@",
  log: "&",
} as const;

export const isGdbStreamRecord = (
  record: string,
  stream?: keyof typeof GDB_STREAM_RECORD_PREFIXES,
): boolean =>
  stream === undefined
    ? Object.values(GDB_STREAM_RECORD_PREFIXES).some((prefix) =>
        record.startsWith(prefix),
      )
    : record.startsWith(GDB_STREAM_RECORD_PREFIXES[stream]);

export const gdbCommandResultSchema = z.strictObject({
  command: z.string(),
  mi: z
    .string()
    .describe(
      "The console command's independently framed MI result record; empty when a separate read-only query proves completion but raw stdout prevents identifying the original result class.",
    ),
  records: z.array(z.string()),
  console: z.string(),
  target: z.string(),
  log: z.string(),
  process_exit_observed: z.boolean().exactOptional(),
  process_exit_code: z.number().int().nullable().exactOptional(),
  process_exit_signal: z.string().nullable().exactOptional(),
  output_truncated: z.boolean(),
  output_limits: z.array(gdbOutputLimitSchema).min(1).exactOptional(),
  output_invalid_utf8: z.literal(true).exactOptional(),
  // lifecycle-state: whether GDB finished the command.
  completion_status: z.enum(["complete", "unknown"]),
});

export type GdbCommandResult = Readonly<
  Omit<z.infer<typeof gdbCommandResultSchema>, "records">
> & { readonly records: readonly string[] };

export const commandEvidenceDetailSchema = z
  .enum(["complete", "summary"])
  .optional()
  .describe(
    "Omit detail to let REA choose inline Evidence or a retained summary under the agent result budget. If the summary is withheld, follow details.reported_limits.agent_budget.next. complete requests full inline Evidence within the transport limit. summary returns completion facts and available_counts. For captured stream text, use inspect_analysis_view with normalized_result.parent_evidence_id and view.kind evidence-json.",
  );
