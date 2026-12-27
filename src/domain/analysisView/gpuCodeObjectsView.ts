import { completeSummaryView } from "./analysisViewBase.js";
import { incrementCount } from "../valueCounts.js";
import { byteBoundedAnalysisTextPage } from "./analysisViewText.js";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import { digestSchema } from "../digests.js";
import { z } from "zod";
import {
  gpuCodeObjectsSchema,
  gpuCodeObjectsObjectSchema,
  gpuCodeObjectsSelectionSchemas,
  gpuObjectSchema,
  gpuKernelSchema,
  gpuTargetSchema,
  type GpuTarget,
  type GpuCodeObjects,
  type GpuObject,
} from "../gpu/gpuCodeObjects.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import {
  filterSet,
  matchingViewFields,
  pickSourceOrderedFields,
} from "./selectViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  ANALYSIS_VIEW_PAGE_BUDGET_RECOVERY,
  ANALYSIS_VIEW_PAGE_BYTES,
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  artifactReportContext,
  pageViewCoverage,
} from "./analysisViewCoverage.js";
import { err, ok, type Result } from "../result.js";
import {
  viewPageBytesWithDigest,
  WIDEST_VIEW_PAGE_COVERAGE,
} from "./analysisViewPageBudget.js";
import { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import { evidenceFileTarget } from "../evidence.js";
import {
  itemsPageOwner,
  selectByteBoundedViewRowsWithSingleRowFallback,
} from "./byteBoundedViewRows.js";
export const gpuCodeObjectsViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    gpuCodeObjectsSelectionSchemas.objects.extend({
      kind: z.literal("gpu-code-objects"),
    }),
    gpuCodeObjectsSelectionSchemas.kernels.extend({
      kind: z.literal("gpu-code-objects"),
    }),
    gpuCodeObjectsSelectionSchemas.ptx.extend({
      kind: z.literal("gpu-code-objects"),
    }),
    gpuCodeObjectsSelectionSchemas.targets.extend({
      kind: z.literal("gpu-code-objects"),
    }),
  ],
);
export const gpuCodeObjectsSummarySchema = gpuCodeObjectsObjectSchema
  .omit({ objects: true, kernels: true, ptx_artifacts: true })
  .extend({
    counts: z.strictObject({
      objects: z.number().int().nonnegative(),
      kernels: z.number().int().nonnegative(),
      ptx_artifacts: z.number().int().nonnegative(),
      targets: z.number().int().nonnegative(),
    }),
    target_preview: z.array(z.string()),
  });
const requiredFields = {
  objects: {
    id: true,
    kind: true,
    target: true,
    location: true,
    metadata_location: true,
    payload_target: true,
    target_consistency: true,
    inspection: true,
  },
  kernels: {
    id: true,
    object_id: true,
    location: true,
    sources: true,
    representation: true,
  },
  targets: {
    id: true,
    target: true,
    confidence: true,
    kernel_coverage: true,
  },
} as const;
export const gpuCodeObjectsItemsSchema = z.union([
  z.array(gpuObjectSchema.partial().required(requiredFields.objects)),
  z.array(gpuKernelSchema.partial().required(requiredFields.kernels)),
  z.array(gpuTargetSchema.partial().required(requiredFields.targets)),
]);
export const gpuCodeObjectsPtxPageSchema = z.strictObject({
  artifact_id: z.string(),
  object_id: z.string(),
  sha256: digestSchema,
  byte_length: z.number().int().nonnegative(),
  text: z.string(),
  offset: z.number().int().nonnegative(),
  offset_unit: z.literal("utf16-code-unit"),
});
type CheckedGpu = {
  report: GpuCodeObjects;
  byId: Map<string, GpuObject>;
  summary: z.infer<typeof gpuCodeObjectsSummarySchema>;
  targets: GpuTarget[];
};
const buildGpuFacts = (report: GpuCodeObjects): CheckedGpu => {
  const { objects, kernels, ptx_artifacts, ...context } = report;
  const targetNames = new Set<string>();
  const byId = new Map<string, GpuObject>();
  const groups = new Map<
    string | null,
    Omit<GpuTarget, "encoded_bytes" | "decoded_bytes"> & {
      encoded_bytes: bigint;
      decoded_bytes: bigint | null;
    }
  >();
  const kernelCounts = new Map<string, number>();
  for (const kernel of kernels) incrementCount(kernelCounts, kernel.object_id);
  for (const object of objects) {
    byId.set(object.id, object);
    if (object.target !== null) targetNames.add(object.target);
    if (
      object.kind === "cuda-fatbin" ||
      object.kind === "hip-bundle" ||
      object.kind === "native-section" ||
      object.kind === "dxbc-candidate" ||
      object.kind === "spirv-candidate" ||
      object.kind === "host"
    )
      continue;
    let group = groups.get(object.target);
    if (group === undefined) {
      group = {
        id: `target:${JSON.stringify(object.target)}`,
        target: object.target,
        confidence: "derived",
        object_count: 0,
        kernel_count: 0,
        encoded_bytes: 0n,
        decoded_bytes: 0n,
        kernel_coverage:
          report.analysis === "inventory" ? "not-requested" : "complete",
        by_kind: { ptx: 0, cubin: 0, amdgpu: 0, unknown: 0 },
      };
      groups.set(object.target, group);
    }
    group.object_count++;
    group.by_kind[object.kind]++;
    group.kernel_count += kernelCounts.get(object.id) ?? 0;
    group.encoded_bytes += BigInt(object.encoded_size);
    group.decoded_bytes =
      group.decoded_bytes === null || object.decoded_size === null
        ? null
        : group.decoded_bytes + BigInt(object.decoded_size);
    if (report.analysis === "kernels" && object.inspection !== "complete")
      group.kernel_coverage = "partial";
  }
  return {
    report,
    byId,
    targets: [...groups.values()].map((row) => ({
      ...row,
      encoded_bytes: row.encoded_bytes.toString(),
      decoded_bytes: row.decoded_bytes?.toString() ?? null,
    })),
    summary: {
      ...context,
      counts: {
        objects: objects.length,
        kernels: kernels.length,
        ptx_artifacts: ptx_artifacts.length,
        targets: targetNames.size,
      },
      target_preview: [...targetNames]
        .slice(0, 8)
        .map((target) => target.slice(0, 256)),
    },
  };
};
const cachedGpuFacts = cachedImmutableJsonIndex(buildGpuFacts);
const readReport = createAnalysisViewResultReader(gpuCodeObjectsSchema);
const readGpuFacts = (
  parent: AnalysisViewParent,
): Result<CheckedGpu, AnalysisError> => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const checked = cachedGpuFacts(report) ?? buildGpuFacts(report);
  const subject = evidenceFileTarget(parent);
  if (subject != null && subject.sha256 !== checked.report.artifact.sha256)
    return invalidAnalysisViewSubject(
      "GPU Evidence subject does not match its recorded artifact",
    );
  return ok(checked);
};
export const projectGpuCodeObjectsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof gpuCodeObjectsViewRequestSchema>
  >(admitted, "summary", "gpu-code-objects");
  if (view === undefined)
    return invalidAnalysisView(
      "GPU Evidence supports summary and gpu-code-objects pages",
    );
  const parsed = readGpuFacts(parent);
  if (!parsed.ok) return parsed;
  const { report, byId, summary, targets: targetRows } = parsed.value;
  const shared = {
    ...artifactReportContext(parent, "inspect_gpu_code_objects", report),
    unknowns: [
      "GPU execution, runtime compatibility and host launch sites were not inspected.",
      ...(report.coverage.payloads !== "complete"
        ? [
            "Kernel facts are incomplete outside successfully decoded selected payloads; consult object inspection states.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary") {
    return completeSummaryView(
      shared,
      view,
      { ...summary, limitations: shared.limitations },
      report.objects.length,
    );
  }
  if (view.collection === "ptx") {
    const artifact = report.ptx_artifacts.find(
      (row) => row.object_id === view.object_id,
    );
    if (artifact === undefined)
      return invalidAnalysisView(
        "No retained PTX artifact exists for this object; inspect a selected PTX payload with analysis kernels",
        "object_id",
      );
    const base = {
      kind: "gpu-code-objects" as const,
      view,
      ...shared,
      source_coverage: report.coverage,
      items: [],
    };
    const ptx = {
      artifact_id: artifact.id,
      object_id: artifact.object_id,
      sha256: artifact.sha256,
      byte_length: artifact.byte_length,
      offset: view.offset,
      offset_unit: "utf16-code-unit" as const,
    };
    const page = byteBoundedAnalysisTextPage(
      artifact.text,
      view,
      {
        ...base,
        ptx: { ...ptx, text: "" },
        coverage: WIDEST_VIEW_PAGE_COVERAGE,
      },
      "PTX",
    );
    if (!page.ok) return page;
    const { text } = page.value.item;
    const result = {
      ...base,
      ptx: { ...ptx, text },
      coverage: page.value.coverage,
    };
    if (
      text.length <= 2 &&
      viewPageBytesWithDigest(result) > ANALYSIS_VIEW_PAGE_BYTES
    )
      return err(
        new AnalysisResourceConstraintError(
          "inspect_analysis_view",
          "memory",
          "PTX page metadata and the minimum text page exceed the 1 MiB response budget.",
          { maximum_page_bytes: ANALYSIS_VIEW_PAGE_BYTES },
          ANALYSIS_VIEW_PAGE_BUDGET_RECOVERY,
        ),
      );
    return ok(result);
  }
  const targets = filterSet(view.targets);
  const kernels = view.collection === "kernels" ? view : undefined;
  const matchesFields = matchingViewFields<{
    id: string;
    object_id?: string;
    name?: string;
  }>([
    ["id", view.ids],
    ["object_id", kernels?.object_ids],
    ["name", kernels?.names],
  ]);
  const rows =
    view.collection === "objects"
      ? report.objects
      : view.collection === "targets"
        ? targetRows
        : report.kernels;
  const matches: ((row: (typeof rows)[number]) => boolean) | undefined =
    targets === undefined
      ? matchesFields
      : (row) => {
          if (matchesFields?.(row) === false) return false;
          const target =
            "target" in row ? row.target : byId.get(row.object_id)?.target;
          return target !== null && target !== undefined && targets.has(target);
        };
  const defaults =
    view.collection === "kernels"
      ? [
          "name",
          "parameter_count",
          "parameter_bytes",
          "registers",
          "shared_bytes",
          "private_bytes",
          "limitations",
        ]
      : undefined;
  const selection = view.fields ?? defaults;
  const fields =
    selection === undefined
      ? undefined
      : new Set<string>([
          ...Object.keys(requiredFields[view.collection]),
          ...selection,
        ]);
  const envelope = {
    kind: "gpu-code-objects" as const,
    view,
    ...shared,
    source_coverage: report.coverage,
  };
  const ptx = null;
  const project = (row: (typeof rows)[number]) =>
    pickSourceOrderedFields(row, fields);
  const page = selectByteBoundedViewRowsWithSingleRowFallback(
    rows,
    view,
    {
      matches,
      project,
    },
    itemsPageOwner(parent.evidenceId, `GPU ${view.collection}`, {
      ...envelope,
      ptx,
    }),
  );
  const { rows: items, total } = page;
  return ok({
    ...envelope,
    items: gpuCodeObjectsItemsSchema.parse(items),
    ptx,
    coverage: pageViewCoverage(view.offset, items.length, total),
  });
};
