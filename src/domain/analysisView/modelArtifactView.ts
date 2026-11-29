import {
  modelArtifactViewRequestSchema,
  modelTypeRowSchema,
} from "../model/modelArtifactQuery.js";
import { z } from "zod";
import {
  modelArtifactSchema,
  modelArtifactObjectSchema,
  modelMetadataSchema,
  modelTensorSchema,
  modelSourceSchema,
  modelGraphValueSchema,
  modelOperatorSchema,
  type ModelArtifact,
} from "../model/modelArtifact.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import {
  analysisViewInputError,
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { filterSet, pickFields, selectViewRows } from "./selectViewRows.js";
import { err, ok, type Result } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  assertOwnedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  completeWithinViewCoverage,
  boundedViewLimitations,
  boundedViewMessages,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { evidenceFileTarget } from "../evidence.js";

const HEADLINE_TEXT_LIMIT = 512;

export const modelArtifactSummarySchema = modelArtifactObjectSchema
  .omit({
    metadata: true,
    tensors: true,
    totals: true,
    inputs: true,
    outputs: true,
    operators: true,
  })
  .extend({
    totals: modelArtifactObjectSchema.shape.totals.omit({ by_type: true }),
    counts: z.strictObject({
      metadata: z.number().int().nonnegative(),
      tensors: z.number().int().nonnegative(),
      types: z.number().int().nonnegative(),
      inputs: z.number().int().nonnegative().optional(),
      outputs: z.number().int().nonnegative().optional(),
      operators: z.number().int().nonnegative().optional(),
    }),
    headlines: z.array(
      modelMetadataSchema.omit({
        source_offset: true,
        source_length: true,
        json_pointer: true,
      }),
    ),
    chat_template_present: z.boolean(),
  });

const summarizeModel = (
  report: ModelArtifact,
): z.infer<typeof modelArtifactSummarySchema> => {
  const {
    tensors,
    metadata,
    inputs,
    outputs,
    operators,
    totals: { by_type, ...totals },
    ...identity
  } = report;
  const headlineKeys = new Set([
    "general.architecture",
    "general.name",
    "general.file_type",
    "tokenizer.ggml.model",
    "format",
  ]);
  const architecture = metadata.find(
    (row) => row.key === "general.architecture",
  )?.value;
  if (
    typeof architecture === "string" &&
    architecture.length <= HEADLINE_TEXT_LIMIT - ".context_length".length
  )
    headlineKeys.add(`${architecture}.context_length`);
  return {
    ...identity,
    totals,
    counts: {
      tensors: tensors.length,
      metadata: metadata.length,
      types: by_type.length,
      ...(inputs === undefined ? {} : { inputs: inputs.length }),
      ...(outputs === undefined ? {} : { outputs: outputs.length }),
      ...(operators === undefined ? {} : { operators: operators.length }),
    },
    headlines: metadata
      .filter(
        (row) =>
          headlineKeys.has(row.key) &&
          row.element_count === null &&
          row.element_type === null &&
          row.type.length <= HEADLINE_TEXT_LIMIT &&
          (row.value === null ||
            typeof row.value === "boolean" ||
            typeof row.value === "number" ||
            (typeof row.value === "string" &&
              row.value.length <= HEADLINE_TEXT_LIMIT)),
      )
      .map(
        ({
          source_offset: _offset,
          source_length: _length,
          json_pointer: _pointer,
          ...row
        }) => row,
      ),
    chat_template_present: metadata.some(
      (row) =>
        row.type === "STRING" &&
        typeof row.value === "string" &&
        (row.key === "tokenizer.chat_template" ||
          row.key.startsWith("tokenizer.chat_template.")),
    ),
  };
};
const modelContextSchema = modelArtifactSummarySchema.omit({
  artifact: true,
  coverage: true,
  limitations: true,
});

export const modelArtifactViewItemsSchema = z.union([
  z.array(modelTypeRowSchema.partial().required({ index: true })),
  z.array(modelTensorSchema.partial().required({ index: true })),
  z.array(modelMetadataSchema.partial().required({ index: true })),
  z.array(modelGraphValueSchema.partial().required({ index: true })),
  z.array(modelOperatorSchema.partial().required({ index: true })),
]);
export const modelArtifactViewContextSchema = z.strictObject({
  source: modelSourceSchema,
  model: modelContextSchema,
  source_coverage: modelArtifactObjectSchema.shape.coverage,
});

type Checked = {
  report: ModelArtifact;
  summary: z.infer<typeof modelArtifactSummarySchema>;
  model: z.infer<typeof modelContextSchema>;
  names: Map<string, number>;
  keys: Map<string, number>;
  inputNames: Map<string, number>;
  outputNames: Map<string, number>;
  typeRows: z.infer<typeof modelTypeRowSchema>[];
  types: Map<string, number>;
};
const checked = new WeakMap<object, Checked>();
const readReport = createAnalysisViewResultReader(modelArtifactSchema);
const read = (parent: AnalysisViewParent): Result<Checked, AnalysisError> => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const reusable = isImmutableJsonSnapshot(report);
  const cached = reusable ? checked.get(report) : undefined;
  const subject = evidenceFileTarget(parent);
  if (subject != null && subject.sha256 !== report.artifact.sha256)
    return invalidAnalysisViewSubject(
      "Model full-file subject does not match its recorded artifact",
    );
  if (cached !== undefined) return ok(cached);
  const summary = summarizeModel(report);
  const {
    artifact: _artifact,
    coverage: _coverage,
    limitations: _limitations,
    ...model
  } = summary;
  const value = {
    report,
    summary,
    model,
    typeRows: report.totals.by_type.map((row, index) => ({ index, ...row })),
    types: new Map(
      report.totals.by_type.map((row, index) => [row.type, index]),
    ),
    names: new Map(report.tensors.map((row) => [row.name, row.index])),
    keys: new Map(report.metadata.map((row) => [row.key, row.index])),
    inputNames: new Map(
      (report.inputs ?? []).map((row) => [row.name, row.index]),
    ),
    outputNames: new Map(
      (report.outputs ?? []).map((row) => [row.name, row.index]),
    ),
  };
  if (reusable) checked.set(report, value);
  return ok(value);
};

/** Historical pages never reopen weights or report a scoped header digest as full-file identity. */
export const projectModelArtifactView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  if (view.kind !== "summary" && view.kind !== "model-artifact")
    return invalidAnalysisView(
      "Model Evidence supports summary and model-artifact metadata/tensor/type/input/output/operator pages",
    );
  assertOwnedView<
    SummaryAnalysisView | z.output<typeof modelArtifactViewRequestSchema>
  >(view, "summary", "model-artifact");
  const parsed = read(parent);
  if (!parsed.ok) return parsed;
  const {
    report,
    summary,
    model,
    names,
    keys,
    inputNames,
    outputNames,
    types: typeIndices,
    typeRows,
  } = parsed.value;
  const shared = {
    parent_evidence_id: parent.evidenceId,
    parent_operation: "inspect_model_artifact" as const,
    parent_digest: parent.evidenceId.slice(3),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: [
      "Tensor values, runtime execution and inference quality were not inspected.",
      ...(report.artifact.sha256 === null
        ? [
            report.format === "ort"
              ? "The full-file Evidence subject is unset because full hashing was not requested; header_sha256 commits to the complete bounded ORT container."
              : "Full-file content identity is unknown; header_sha256 commits only to declarations.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary")
    return ok({
      kind: "summary" as const,
      view,
      ...shared,
      summary: {
        ...summary,
        limitations: boundedViewMessages(
          summary.limitations,
          parent.evidenceId,
          "limitations",
        ),
      },
      coverage: completeWithinViewCoverage(1),
    });
  if (
    (view.collection === "inputs" ||
      view.collection === "outputs" ||
      view.collection === "operators") &&
    report[view.collection] === undefined
  )
    return err(
      analysisViewInputError([
        {
          path: ["view", "collection"],
          reason: "invalid_value",
          message: `This model Evidence does not record ${view.collection}; absence of observations does not establish an empty graph collection`,
        },
      ]),
    );
  const rows =
    view.collection === "tensors"
      ? report.tensors
      : view.collection === "metadata"
        ? report.metadata
        : view.collection === "types"
          ? typeRows
          : view.collection === "inputs"
            ? (report.inputs ?? [])
            : view.collection === "outputs"
              ? (report.outputs ?? [])
              : (report.operators ?? []);
  const selectedNames =
    view.collection === "tensors" ||
    view.collection === "inputs" ||
    view.collection === "outputs"
      ? view.names
      : view.collection === "metadata"
        ? view.keys
        : view.collection === "types"
          ? view.types
          : undefined;
  const lookup =
    view.collection === "tensors"
      ? names
      : view.collection === "metadata"
        ? keys
        : view.collection === "inputs"
          ? inputNames
          : view.collection === "outputs"
            ? outputNames
            : typeIndices;
  const indices = filterSet(view.indices);
  const types =
    view.collection === "tensors" && view.types !== undefined
      ? new Set(view.types)
      : undefined;
  const storageStates =
    view.collection === "tensors" && view.storage_validation !== undefined
      ? new Set(view.storage_validation)
      : undefined;
  const opTypes =
    view.collection === "operators" ? filterSet(view.op_types) : undefined;
  const domains =
    view.collection === "operators" ? filterSet(view.domains) : undefined;
  const fields = filterSet<string>(view.fields);
  const projectRow = (row: (typeof rows)[number], index: number) =>
    fields === undefined
      ? { ...row, index }
      : { ...pickFields(row as Record<string, unknown>, fields), index };
  const matchesRow =
    types === undefined &&
    storageStates === undefined &&
    opTypes === undefined &&
    domains === undefined
      ? undefined
      : (row: (typeof rows)[number]) =>
          (types === undefined ||
            ("type" in row && row.type !== null && types.has(row.type))) &&
          (storageStates === undefined ||
            ("storage_validation" in row &&
              storageStates.has(row.storage_validation))) &&
          (opTypes === undefined ||
            ("op_type" in row &&
              row.op_type !== null &&
              opTypes.has(row.op_type))) &&
          (domains === undefined ||
            ("domain" in row &&
              row.domain !== null &&
              domains.has(row.domain)));
  let candidateIndices: ReadonlySet<number> | undefined;
  if (selectedNames !== undefined) {
    const matched = new Set<number>();
    for (const name of selectedNames) {
      const index = lookup.get(name);
      if (index !== undefined && (indices === undefined || indices.has(index)))
        matched.add(index);
    }
    candidateIndices = matched;
  } else if (indices !== undefined) {
    candidateIndices = indices;
  }
  const paged = selectViewRows(
    rows,
    view,
    matchesRow,
    projectRow,
    candidateIndices,
  );
  return ok({
    kind: "model-artifact" as const,
    view,
    ...shared,
    source: report.artifact,
    model,
    source_coverage: report.coverage,
    items: modelArtifactViewItemsSchema.parse(paged.rows),
    coverage: pageViewCoverage(view.offset, paged.rows.length, paged.total),
  });
};
