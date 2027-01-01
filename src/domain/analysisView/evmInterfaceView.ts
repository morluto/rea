import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
import type { JsonValue } from "../jsonValue.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  analysisViewInputError,
  invalidAnalysisViewSubject,
} from "./analysisViewErrors.js";
import { z } from "zod";
import { uniqueSorted } from "../canonicalOrdering.js";
import { boundedList } from "../boundedList.js";
import {
  evmInterfaceSchema,
  inspectEvmInterfaceInputSchema,
  matchesEvmInterfaceInput,
} from "../evm/evmInterface.js";
import {
  solcArtifactSchema,
  solcSourceRangeSchema,
  type SolcArtifact,
} from "../evm/solcArtifact.js";
import { err, ok } from "../result.js";
import { createReportProjector } from "./analysisViewParent.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  pageViewCoverage,
  unknownViewCoverage,
} from "./analysisViewCoverage.js";
import {
  analysisTextPageItemSchema,
  byteBoundedTextItemView,
} from "./analysisViewText.js";
import { evidenceFileTarget } from "../evidence.js";

export const evmViewRequestSchema = z.strictObject({
  kind: z.literal("evm"),
  facet: z.enum(["functions", "bytecode_hex", "stdout", "stderr"]),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().default(64),
});

export const evmViewItemSchema = z.union([
  evmInterfaceSchema.shape.functions,
  analysisTextPageItemSchema,
]);

const DIAGNOSTIC_PREVIEW_ROWS = 16;
const REFERENCE_PREVIEW_ROWS = 16;
const SUMMARY_TEXT_CODE_UNITS = 256;

const summaryTextSchema = z.union([
  z.string().max(SUMMARY_TEXT_CODE_UNITS),
  z.strictObject({ omitted_code_units: z.number().int().positive() }),
]);

const summaryText = (value: string | null) =>
  value === null || value.length <= SUMMARY_TEXT_CODE_UNITS
    ? value
    : { omitted_code_units: value.length };

type PreviewRow = {
  json_pointer: string;
  severity: ReturnType<typeof summaryText>;
  source_range: z.output<typeof solcSourceRangeSchema>;
};

const diagnosticSummary = (
  diagnostics: NonNullable<SolcArtifact["diagnostics"]>,
) => {
  const errors: PreviewRow[] = [];
  const others: PreviewRow[] = [];
  let errorCount = 0;
  for (const { json_pointer, severity, source_range } of diagnostics) {
    const isError = severity === "error";
    if (isError) errorCount += 1;
    const kept = isError ? errors : others;
    if (kept.length < DIAGNOSTIC_PREVIEW_ROWS)
      kept.push({
        json_pointer,
        severity: summaryText(severity),
        source_range,
      });
  }
  const { items: preview } = boundedList(
    [...errors, ...others],
    DIAGNOSTIC_PREVIEW_ROWS,
  );
  return {
    total: diagnostics.length,
    error_count: errorCount,
    preview: [...preview],
    preview_omitted: diagnostics.length - preview.length,
  };
};

const boundedRowsSchema = <T extends z.ZodType>(row: T) =>
  z.strictObject({
    total: z.number().int().nonnegative(),
    preview: z.array(row).max(REFERENCE_PREVIEW_ROWS),
    preview_omitted: z.number().int().nonnegative(),
  });

const boundedRows = <T>(rows: readonly T[]) => {
  const { items, omitted } = boundedList(rows, REFERENCE_PREVIEW_ROWS);
  return { total: rows.length, preview: [...items], preview_omitted: omitted };
};

const referenceRowSchema = z.strictObject({
  ...solcArtifactSchema.shape.link_references.unwrap().element.shape,
  source_unit: summaryTextSchema.nullable(),
  library_name: summaryTextSchema.nullable(),
  immutable_id: summaryTextSchema.nullable(),
});

const boundedReferences = (
  rows: NonNullable<SolcArtifact["link_references"]>,
) => {
  const bounded = boundedRows(rows);
  return {
    ...bounded,
    preview: bounded.preview.map((row) => ({
      ...row,
      source_unit: summaryText(row.source_unit),
      library_name: summaryText(row.library_name),
      immutable_id: summaryText(row.immutable_id),
    })),
  };
};

const {
  object: _objectSchema,
  metadata: _metadataSchema,
  ...compilerFactsShape
} = solcArtifactSchema.shape;
const compilerArtifactSummarySchema = z.strictObject({
  ...compilerFactsShape,
  link_references: boundedRowsSchema(referenceRowSchema).nullable(),
  immutable_references: boundedRowsSchema(referenceRowSchema).nullable(),
  placeholders: boundedRowsSchema(
    solcArtifactSchema.shape.placeholders.element,
  ),
  diagnostics: z
    .strictObject({
      total: z.number().int().nonnegative(),
      error_count: z.number().int().nonnegative(),
      preview: z
        .array(
          z.strictObject({
            json_pointer: z.string(),
            severity: summaryTextSchema.nullable(),
            source_range: solcSourceRangeSchema,
          }),
        )
        .max(DIAGNOSTIC_PREVIEW_ROWS),
      preview_omitted: z.number().int().nonnegative(),
    })
    .nullable(),
  object_code_units: z.number().int().nonnegative().nullable(),
  metadata: solcArtifactSchema.shape.metadata
    .omit({ raw: true, settings_json: true })
    .extend({
      compiler_version: summaryTextSchema.nullable(),
      raw_code_units: z.number().int().nonnegative().nullable(),
      settings_code_units: z.number().int().nonnegative().nullable(),
    }),
});

const compilerArtifactSummary = (artifact: SolcArtifact) => {
  const {
    object,
    metadata,
    diagnostics,
    link_references,
    immutable_references,
    placeholders,
    ...facts
  } = artifact;
  const { raw, settings_json: settings, ...metadataFacts } = metadata;
  return {
    ...facts,
    link_references:
      link_references === null ? null : boundedReferences(link_references),
    immutable_references:
      immutable_references === null
        ? null
        : boundedReferences(immutable_references),
    placeholders: boundedRows(placeholders),
    diagnostics: diagnostics === null ? null : diagnosticSummary(diagnostics),
    object_code_units: object?.length ?? null,
    metadata: {
      ...metadataFacts,
      compiler_version: summaryText(metadataFacts.compiler_version),
      raw_code_units: raw?.length ?? null,
      settings_code_units: settings?.length ?? null,
    },
  };
};

export const evmSummarySchema = z.strictObject({
  artifact: evmInterfaceSchema.shape.artifact,
  bytecode: evmInterfaceSchema.shape.bytecode.omit({ hex: true }),
  evidence_kind: evmInterfaceSchema.shape.evidence_kind,
  functions: evmInterfaceSchema.shape.functions,
  discovery_completeness: evmInterfaceSchema.shape.discovery_completeness,
  runtime_execution: evmInterfaceSchema.shape.runtime_execution,
  compiler_artifact: compilerArtifactSummarySchema.optional(),
  inference_status: evmInterfaceSchema.shape.inference_status,
  diagnostics: evmInterfaceSchema.shape.diagnostics
    .omit({ stdout: true })
    .extend({
      stdout_code_units: z.int().nonnegative(),
    }),
  limitations: evmInterfaceSchema.shape.limitations,
});

export const projectEvmInterfaceView = createReportProjector(
  evmInterfaceSchema,
  ["summary", "evm"],
  "EVM Evidence supports summary and evm views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof evmViewRequestSchema>,
    report,
  ) => {
    const subject = evidenceFileTarget(parent);
    if (
      subject == null ||
      subject.format !== "file" ||
      subject.sha256 !== report.artifact.sha256
    )
      return invalidAnalysisViewSubject(
        "EVM parent subject must identify the report's carrier format and SHA-256.",
      );
    if (report.compiler_artifact !== undefined) {
      const input = inspectEvmInterfaceInputSchema.safeParse(parent.parameters);
      if (!input.success || !matchesEvmInterfaceInput(report, input.data))
        return err(
          analysisViewInputError([
            {
              path: ["source", "parameters"],
              reason: "invalid_value",
              message:
                "EVM compiler parent parameters must identify the exact carrier, encoding and compiler selection.",
            },
          ]),
        );
    }
    const unavailable = report.inference_status === "unavailable";
    const shared = {
      ...viewParentIdentity(parent, "inspect_evm_interface"),
      artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
      limitations: uniqueSorted([...parent.limitations, ...report.limitations]),
      unknowns: [
        `Candidates remain inferred; discovery completeness, ${report.bytecode.kind === "unknown" ? "bytecode kind, " : ""}hardfork and deployment authenticity are unknown. Runtime execution was not performed.`,
        ...(unavailable
          ? [
              "Interface inference is unavailable for the selected compiler object; candidate total and exhaustion are unknown.",
            ]
          : []),
      ],
    };
    if (view.kind === "summary") {
      const { hex: _hex, ...bytecode } = report.bytecode;
      const { stdout, ...diagnostics } = report.diagnostics;
      const summary = {
        artifact: report.artifact,
        bytecode,
        evidence_kind: report.evidence_kind,
        functions: report.functions,
        discovery_completeness: report.discovery_completeness,
        runtime_execution: report.runtime_execution,
        ...(report.compiler_artifact === undefined
          ? {}
          : {
              compiler_artifact: compilerArtifactSummary(
                report.compiler_artifact,
              ),
            }),
        ...(report.inference_status === undefined
          ? {}
          : { inference_status: report.inference_status }),
        diagnostics: { ...diagnostics, stdout_code_units: stdout.length },
        limitations: report.limitations,
      };
      return unavailable
        ? ok({
            ...shared,
            kind: "summary" as const,
            view,
            summary,
            coverage: unknownViewCoverage(),
          })
        : completeSummaryView(shared, view, summary, report.functions.length);
    }
    if (view.facet === "functions") {
      const envelope = { kind: "evm" as const, view, ...shared };
      const { rows: item, total } =
        selectByteBoundedViewRowsWithSingleRowFallback(
          report.functions,
          view,
          { matches: undefined, project: (row) => row },
          {
            parentEvidenceId: parent.evidenceId,
            facet: "EVM interface functions",
            envelope: {
              ...envelope,
              item: [],
              coverage: PLACEHOLDER_COVERAGE,
            } as JsonValue,
          },
        );
      return ok({
        ...envelope,
        item,
        coverage: unavailable
          ? unknownViewCoverage()
          : pageViewCoverage(view.offset, item.length, total),
      });
    }
    const text =
      view.facet === "bytecode_hex"
        ? report.bytecode.hex
        : report.diagnostics[view.facet];
    if (text === null)
      return err(
        analysisViewInputError([
          {
            path: ["view", "facet"],
            reason: "invalid_value",
            message:
              "Decoded bytecode hex is unavailable for the selected compiler object; inspect its compiler artifact evidence.",
          },
        ]),
      );
    return byteBoundedTextItemView(
      text,
      { kind: "evm" as const, view, ...shared },
      view.facet,
    );
  },
);
