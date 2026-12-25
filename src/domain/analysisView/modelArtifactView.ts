import { completeSummaryView } from "./analysisViewBase.js";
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
  pickleSchema,
  pytorchSchema,
  dcpStorageMetaSchema,
  distributedCheckpointSchema,
  type ModelArtifact,
} from "../model/modelArtifact.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { filterSet, matchingViewFields, pickFields } from "./selectViewRows.js";
import { ok, type Result } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  artifactReportContext,
  boundedViewMessages,
} from "./analysisViewCoverage.js";
import { evidenceFileTarget } from "../evidence.js";
import { boundedList } from "../boundedList.js";

const HEADLINE_TEXT_LIMIT = 512;

const pickleSummarySchema = pickleSchema
  .omit({ references: true, opcodes: true })
  .extend({ reference_count: z.number().int().nonnegative() });
const SUMMARY_RECORD_LIMIT = 16;
const pytorchSummarySchema = pytorchSchema.omit({ storages: true }).extend({
  storage_count: z.number().int().nonnegative(),
  record_count: z.number().int().nonnegative(),
  records_omitted: z.number().int().nonnegative(),
});
const dcpStorageMetaSummarySchema = dcpStorageMetaSchema
  .omit({ modules: true })
  .extend({
    modules: z.array(z.string()),
    module_count: z.number().int().nonnegative(),
    modules_omitted: z.number().int().nonnegative(),
  });
const distributedCheckpointSummarySchema = distributedCheckpointSchema
  .omit({
    bytes_entries: true,
    chunks: true,
    storages: true,
    storage_meta: true,
  })
  .extend({
    storage_meta: dcpStorageMetaSummarySchema.nullable(),
    bytes_entry_count: z.number().int().nonnegative(),
    chunk_count: z.number().int().nonnegative(),
    storage_count: z.number().int().nonnegative(),
  });

export const modelArtifactSummarySchema = modelArtifactObjectSchema
  .omit({
    metadata: true,
    tensors: true,
    totals: true,
    pickle: true,
    pytorch: true,
    distributed_checkpoint: true,
  })
  .extend({
    pickle: pickleSummarySchema.optional(),
    pytorch: pytorchSummarySchema.optional(),
    distributed_checkpoint: distributedCheckpointSummarySchema.optional(),
    totals: modelArtifactObjectSchema.shape.totals.omit({ by_type: true }),
    counts: z.strictObject({
      metadata: z.number().int().nonnegative(),
      tensors: z.number().int().nonnegative(),
      types: z.number().int().nonnegative(),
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
    totals: { by_type, ...totals },
    pickle,
    pytorch,
    distributed_checkpoint: distributedCheckpoint,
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
    ...(pickle === undefined
      ? {}
      : {
          pickle: {
            streams: pickle.streams,
            callables: pickle.callables,
            reference_count: pickle.references.length,
          },
        }),
    ...(pytorch === undefined
      ? {}
      : {
          pytorch: {
            layout: pytorch.layout,
            archive_prefix: pytorch.archive_prefix,
            ...(({ items, omitted }) => ({
              records: [...items],
              records_omitted: omitted,
            }))(boundedList(pytorch.records, SUMMARY_RECORD_LIMIT)),
            record_count: pytorch.records.length,
            storage_count: pytorch.storages.length,
          },
        }),
    ...(distributedCheckpoint === undefined
      ? {}
      : {
          distributed_checkpoint: {
            root_class: distributedCheckpoint.root_class,
            version: distributedCheckpoint.version,
            storage_meta:
              distributedCheckpoint.storage_meta === null
                ? null
                : (({ items, omitted }) => ({
                    checkpoint_id:
                      distributedCheckpoint.storage_meta!.checkpoint_id,
                    save_id: distributedCheckpoint.storage_meta!.save_id,
                    load_id: distributedCheckpoint.storage_meta!.load_id,
                    modules: [...items],
                    module_count:
                      distributedCheckpoint.storage_meta!.modules.length,
                    modules_omitted: omitted,
                  }))(
                    boundedList(
                      distributedCheckpoint.storage_meta.modules,
                      SUMMARY_RECORD_LIMIT,
                    ),
                  ),
            bytes_entry_count: distributedCheckpoint.bytes_entries.length,
            chunk_count: distributedCheckpoint.chunks.length,
            storage_count: distributedCheckpoint.storages.length,
          },
        }),
    totals,
    counts: {
      tensors: tensors.length,
      metadata: metadata.length,
      types: by_type.length,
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
]);
export const modelArtifactViewContextSchema = z.strictObject({
  source: modelSourceSchema,
  model: modelContextSchema,
  source_coverage: modelArtifactObjectSchema.shape.coverage,
});

const buildChecked = (report: ModelArtifact) => {
  const summary = summarizeModel(report);
  const {
    artifact: _artifact,
    coverage: _coverage,
    limitations: _limitations,
    ...model
  } = summary;
  return { report, summary, model };
};
const buildNameIndexes = (report: ModelArtifact) => ({
  types: new Map(report.totals.by_type.map((row, index) => [row.type, index])),
  tensors: new Map(report.tensors.map((row) => [row.name, row.index])),
  metadata: new Map(report.metadata.map((row) => [row.key, row.index])),
});
const cachedNameIndexes = cachedImmutableJsonIndex(buildNameIndexes);
const checked = cachedImmutableJsonIndex(buildChecked);
const readReport = createAnalysisViewResultReader(modelArtifactSchema);
const read = (
  parent: AnalysisViewParent,
): Result<ReturnType<typeof buildChecked>, AnalysisError> => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const subject = evidenceFileTarget(parent);
  if (subject != null && subject.sha256 !== report.artifact.sha256)
    return invalidAnalysisViewSubject(
      "Model full-file subject does not match its recorded artifact",
    );
  return ok(checked(report) ?? buildChecked(report));
};

export const projectModelArtifactView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof modelArtifactViewRequestSchema>
  >(admitted, "summary", "model-artifact");
  if (view === undefined)
    return invalidAnalysisView(
      "Model Evidence supports summary and model-artifact metadata/tensor/type pages",
    );
  const parsed = read(parent);
  if (!parsed.ok) return parsed;
  const { report, summary, model } = parsed.value;
  const shared = {
    ...artifactReportContext(parent, "inspect_model_artifact", report),
    unknowns: [
      "Tensor values, runtime execution and inference quality were not inspected.",
      ...(report.artifact.sha256 === null
        ? [
            "Full-file content identity is unknown; header_sha256 commits only to declarations.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, {
      ...summary,
      limitations: boundedViewMessages(
        summary.limitations,
        parent.evidenceId,
        "limitations",
      ),
    });
  const [rows, selectedNames] =
    view.collection === "tensors"
      ? ([report.tensors, view.names] as const)
      : view.collection === "metadata"
        ? ([report.metadata, view.keys] as const)
        : ([report.totals.by_type, view.types] as const);
  const indices = filterSet(view.indices);
  const fields = filterSet<string>(view.fields);
  const projectRow = (row: (typeof rows)[number], index: number) =>
    fields === undefined
      ? { ...row, index }
      : { ...pickFields(row as Record<string, unknown>, fields), index };
  const matchesRow: ((row: (typeof rows)[number]) => boolean) | undefined =
    view.collection === "tensors"
      ? matchingViewFields<{ type: string; storage_validation?: string }>([
          ["type", view.types],
          ["storage_validation", view.storage_validation],
        ])
      : undefined;
  let candidateIndices = indices;
  if (selectedNames !== undefined) {
    const lookup = (cachedNameIndexes(report) ?? buildNameIndexes(report))[
      view.collection
    ];
    candidateIndices = new Set<number>();
    for (const name of selectedNames) {
      const index = lookup.get(name);
      if (index !== undefined && (indices === undefined || indices.has(index)))
        candidateIndices.add(index);
    }
  }
  const base = {
    kind: "model-artifact" as const,
    view,
    ...shared,
    source: report.artifact,
    model,
    source_coverage: report.coverage,
  };
  const page = selectViewPageWithSingleRowFallback(
    rows,
    view,
    {
      matches: matchesRow,
      project: projectRow,
      candidateIndices,
    },
    base,
    `model artifact ${view.collection}`,
  );
  return ok({
    ...base,
    items: modelArtifactViewItemsSchema.parse(page.items),
    coverage: page.coverage,
  });
};
