import { z } from "zod";
import {
  commandObservationSchema,
  gdbCommandResultSchema,
  isGdbStreamRecord,
} from "../commandObservation.js";
import { digestSchema } from "../digests.js";
import { providerSchema, evidenceSubjectTarget } from "../evidence.js";
import { analysisInputErrorFromIssues } from "../inputIssueProjection.js";
import { jsonValueSchema } from "../jsonValue.js";
import { err, ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisViewInputError,
  invalidAnalysisViewOperation,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { byteBoundedTextItemView } from "./analysisViewText.js";
import { isRecord } from "../../kernel/isRecord.js";

export const commandSummaryContext = {
  source_provider: providerSchema.nullable(),
  source_analysis_profile_digest: digestSchema.nullable(),
  source_parameters: jsonValueSchema,
};

export const gdbCommandSummarySchema = gdbCommandResultSchema
  .omit({ console: true, target: true, log: true })
  .extend({
    records: z
      .array(z.string())
      .describe(
        "Ordered MI records other than console, target and log stream records.",
      ),
    available_counts: z.strictObject({
      records: z.number().int().nonnegative(),
      stream_records: z.number().int().nonnegative(),
      console_utf16_units: z.number().int().nonnegative(),
      target_utf16_units: z.number().int().nonnegative(),
      log_utf16_units: z.number().int().nonnegative(),
    }),
  });

export const objdumpOutputViewRequestSchema = z.strictObject({
  kind: z.literal("objdump-output"),
  stream: z.enum(["stdout", "stderr"]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(2_048),
});

const commandFacts = commandObservationSchema.omit({
  stdout: true,
  stderr: true,
});
const streamCounts = z.strictObject({
  stdout_utf16_units: z.int().nonnegative(),
  stderr_utf16_units: z.int().nonnegative(),
});

export const objdumpCommandSummarySchema = commandFacts.extend({
  available_counts: streamCounts,
});
export const objdumpOutputCaptureSchema = commandFacts.extend(
  streamCounts.shape,
);

const readGdbCommandResult = createAnalysisViewResultReader(
  gdbCommandResultSchema,
);
const readCommandObservation = createAnalysisViewResultReader(
  commandObservationSchema,
);

const commandViewContext = (parent: AnalysisViewParent) => {
  const parameters = jsonValueSchema.safeParse(parent.parameters ?? null);
  if (!parameters.success)
    return err(
      analysisInputErrorFromIssues(
        "inspect_analysis_view",
        parameters.error.issues.map((issue) => ({
          ...issue,
          path: ["source", "parameters", ...issue.path],
        })),
        { source: { parameters: parent.parameters } },
        { cause: parameters.error },
      ),
    );
  const subject =
    parent.subject === undefined
      ? undefined
      : evidenceSubjectTarget(parent.subject);
  const artifact =
    parent.subject === undefined
      ? (parent.artifact ?? null)
      : subject === undefined
        ? null
        : { path: subject.path, sha256: subject.sha256 };
  return ok({
    parent_evidence_id: parent.evidenceId,
    parent_digest: parent.evidenceId.slice(3),
    artifact,
    source_provider: parent.provider ?? null,
    source_analysis_profile_digest: parent.analysisProfile?.digest ?? null,
    source_parameters: parameters.data,
    limitations: boundedViewLimitations(parent),
    unknowns: boundedViewMessages(
      [
        "This retained command observation does not establish current target state or global analysis coverage.",
      ],
      parent.evidenceId,
      "unknowns",
    ),
  });
};

const gdbSummary = (
  parent: AnalysisViewParent,
  selection: z.output<typeof jsonValueSchema>,
) => {
  const parsed = readGdbCommandResult(parent);
  if (!parsed.ok) return parsed;
  if (
    isRecord(selection) &&
    typeof selection.command === "string" &&
    selection.command !== parsed.value.command
  )
    return err(
      analysisViewInputError([
        {
          path: ["source", "parameters", "command"],
          reason: "invalid_value",
          message: "The captured command conflicts with its source parameters.",
        },
      ]),
    );
  const { console, target, log, records, ...facts } = parsed.value;
  const retained = records.filter((record) => !isGdbStreamRecord(record));
  return ok({
    ...facts,
    records: retained,
    available_counts: {
      records: records.length,
      stream_records: records.length - retained.length,
      console_utf16_units: console.length,
      target_utf16_units: target.length,
      log_utf16_units: log.length,
    },
  });
};

export const projectCommandObservationView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  if (
    parent.operation !== "gdb_console" &&
    parent.operation !== "inspect_with_objdump"
  )
    return invalidAnalysisViewOperation(
      "Unsupported command-observation operation.",
    );
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof objdumpOutputViewRequestSchema>
  >(admitted, "summary", "objdump-output");
  if (
    view === undefined ||
    (view.kind === "objdump-output" &&
      parent.operation !== "inspect_with_objdump")
  )
    return invalidAnalysisView(
      parent.operation === "inspect_with_objdump"
        ? "Use summary or objdump-output with stream stdout or stderr."
        : "Use summary for GDB command observations.",
    );
  const context = commandViewContext(parent);
  if (!context.ok) return context;
  const shared = context.value;
  const summary = {
    ...shared,
    kind: "summary" as const,
    view: { kind: "summary" as const },
    coverage: completeWithinViewCoverage(1),
  };
  if (parent.operation === "gdb_console") {
    const result = gdbSummary(parent, shared.source_parameters);
    return result.ok
      ? ok({
          ...summary,
          parent_operation: "gdb_console" as const,
          summary: result.value,
        })
      : result;
  }
  const { artifact } = shared;
  const parsed = readCommandObservation(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  if (
    artifact !== null &&
    report.artifact_sha256_after !== null &&
    report.artifact_changed !== null &&
    report.artifact_changed !==
      (artifact.sha256 !== report.artifact_sha256_after)
  )
    return err(
      analysisViewInputError([
        {
          path: ["source", "normalized_result", "artifact_changed"],
          reason: "invalid_value",
          message:
            "The recorded artifact-change flag conflicts with the observed digests.",
        },
      ]),
    );
  const { stdout, stderr, ...facts } = report;
  const counts = {
    stdout_utf16_units: stdout.length,
    stderr_utf16_units: stderr.length,
  };
  if (view.kind === "objdump-output")
    return byteBoundedTextItemView(
      report[view.stream],
      {
        ...shared,
        kind: view.kind,
        parent_operation: "inspect_with_objdump" as const,
        view,
        capture: { ...facts, ...counts },
      },
      view.stream,
    );
  return ok({
    ...summary,
    parent_operation: "inspect_with_objdump" as const,
    summary: { ...facts, available_counts: counts },
  });
};
