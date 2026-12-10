import { completeSummaryView } from "./analysisViewBase.js";
import { completeOrUnknownCoverageSchema } from "../coverage.js";
import { z } from "zod";
import { createMetadataReportReader } from "./metadataReportSubject.js";
import {
  rustBinarySchema,
  rustAuditableMetadataSchema,
  rustcCommitOmissionSchema,
  rustcCommitSchema,
  type RustBinary,
} from "../rust/rustBinary.js";
import { ok } from "../result.js";
import type { JsonValue } from "../jsonValue.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { rustBinaryViewRequestSchema } from "../rust/rustBinaryQuery.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import {
  artifactReportContext,
  boundedViewMessages,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import {
  ANALYSIS_VIEW_PAGE_BYTES,
  analysisViewPageTooLarge,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { viewPageBytesWithDigest } from "./analysisViewPageBudget.js";
import { filterSet, pickFields } from "./selectViewRows.js";

const count = z.number().int().nonnegative();

const RUST_BINARY_RUNTIME_UNKNOWN =
  "Embedded dependency records do not authenticate build provenance or establish complete runtime dependencies or target behavior.";

/** Unknowns owned by the Rust binary view. Other projections reuse them. */
export const rustBinaryUnknowns = (
  report: RustBinary,
): {
  readonly values: readonly string[];
  readonly required: readonly string[];
} => {
  const metadata = report.auditable_metadata;
  return {
    required: [RUST_BINARY_RUNTIME_UNKNOWN],
    values: [
      RUST_BINARY_RUNTIME_UNKNOWN,
      ...(metadata === null
        ? [
            "No cargo-auditable metadata was observed; missing metadata does not establish an empty dependency set.",
          ]
        : []),
    ],
  };
};
export const rustBinarySummarySchema = z.strictObject({
  bytes: count,
  format: rustBinarySchema.shape.format,
  architecture: rustBinarySchema.shape.architecture,
  bits: rustBinarySchema.shape.bits,
  byte_order: rustBinarySchema.shape.byte_order,
  selected_slice: rustBinarySchema.shape.selected_slice,
  auditable_metadata: rustAuditableMetadataSchema
    .omit({
      packages: true,
      dependency_edges: true,
      cyclic_dependency_indices: true,
    })
    .extend({
      counts: z.strictObject({
        packages: count,
        edges: count,
        cyclic_packages: count,
      }),
    })
    .nullable(),
  rustc_commit: rustcCommitSchema
    .omit({ hashes: true })
    .extend({ hashes_count: count })
    .nullable(),
  rustc_commit_omission: rustcCommitOmissionSchema.exactOptional(),
});
export const rustBinaryViewContextSchema = z.strictObject({
  source_coverage: z.strictObject({
    auditable_metadata_available: z.boolean(),
    embedded_records: completeOrUnknownCoverageSchema,
    runtime_dependencies: z.literal("unknown"),
  }),
});

export const readRustMetadataReport = createMetadataReportReader(
  rustBinarySchema,
  "Rust parent subject must identify the report's exact artifact.",
);

const summarize = (
  report: RustBinary,
): z.infer<typeof rustBinarySummarySchema> => {
  const {
    artifact,
    auditable_metadata: metadata,
    rustc_commit: compiler,
  } = report;
  const section =
    metadata === null
      ? null
      : {
          section_name: metadata.section_name,
          file_offset: metadata.file_offset,
          section_bytes: metadata.section_bytes,
          compressed_bytes: metadata.compressed_bytes,
          uncompressed_bytes: metadata.uncompressed_bytes,
          format_version: metadata.format_version,
          root_package_index: metadata.root_package_index,
          counts: {
            packages: metadata.packages.length,
            edges: metadata.dependency_edges.length,
            cyclic_packages: metadata.cyclic_dependency_indices.length,
          },
        };
  let compilerSummary: z.output<
    typeof rustBinarySummarySchema
  >["rustc_commit"] = null;
  if (compiler !== null) {
    const { hashes, ...facts } = compiler;
    compilerSummary = { ...facts, hashes_count: hashes.length };
  }
  return {
    format: report.format,
    architecture: report.architecture,
    bits: report.bits,
    byte_order: report.byte_order,
    ...(report.selected_slice === undefined
      ? {}
      : { selected_slice: report.selected_slice }),
    bytes: artifact.bytes,
    auditable_metadata: section,
    rustc_commit: compilerSummary,
    ...(report.rustc_commit_omission === undefined
      ? {}
      : { rustc_commit_omission: report.rustc_commit_omission }),
  };
};

/** Query owner-normalized facts without reopening a source or walking dependency paths. */
export const projectRustBinaryView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof rustBinaryViewRequestSchema>
  >(admitted, "summary", "rust");
  if (view === undefined)
    return invalidAnalysisView(
      "Rust Evidence supports summary, rust and cyclonedx views.",
    );
  const parsed = readRustMetadataReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const metadata = report.auditable_metadata;
  const unknowns = rustBinaryUnknowns(report);
  const shared = {
    ...artifactReportContext(parent, "inspect_rust_binary", report),
    source_coverage: {
      auditable_metadata_available: metadata !== null,
      embedded_records:
        metadata === null ? ("unknown" as const) : ("complete" as const),
      runtime_dependencies: "unknown" as const,
    },
    unknowns: boundedViewMessages(
      unknowns.values,
      parent.evidenceId,
      "unknowns",
      unknowns.required,
    ),
  };
  const summary = summarize(report);
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary);
  const envelope = {
    kind: "rust" as const,
    view,
    ...shared,
    rust: summary,
    page: { collection: view.collection, rows: [] },
  };
  const rustPage = <Collection extends "packages" | "edges", Row, Coverage>(
    collection: Collection,
    { items, coverage }: { items: Row[]; coverage: Coverage },
  ) => {
    // Only empty and single-row pages can bypass the selector's byte check.
    // The row may exceed the allowance, but the surrounding page must fit.
    if (
      items.length <= 1 &&
      viewPageBytesWithDigest({ ...envelope, coverage } as JsonValue) >
        ANALYSIS_VIEW_PAGE_BYTES
    )
      return analysisViewPageTooLarge(
        parent.evidenceId,
        "The Rust view exceeds the page byte allowance before adding any rows.",
        { collection },
      );
    return ok({
      ...envelope,
      page: { collection, rows: items },
      coverage,
    });
  };
  if (metadata === null)
    return rustPage(view.collection, {
      items: [],
      coverage: unavailableViewCoverage(),
    });
  const indices = filterSet(view.indices);
  const fields = filterSet<string>(view.fields);
  const projectRustPage = <
    Collection extends "packages" | "edges",
    Source,
    Row,
  >(
    collection: Collection,
    rows: readonly Source[],
    matches: ((row: Source, index: number) => boolean) | undefined,
    project: (row: Source, index: number) => Row,
  ) => {
    return rustPage(
      collection,
      selectViewPageWithSingleRowFallback<Source, Row>(
        rows,
        view,
        { matches, project, candidateIndices: indices },
        envelope,
        `Rust ${collection}`,
      ),
    );
  };
  if (view.collection === "packages") {
    const names = filterSet(view.names);
    const versions = filterSet(view.versions);
    const matchPackage =
      names === undefined && versions === undefined
        ? undefined
        : (row: (typeof metadata.packages)[number]) =>
            (names?.has(row.name) ?? true) &&
            (versions?.has(row.version) ?? true);
    const defaults = ["name", "version", "source", "kind", "root"];
    const columns =
      fields === undefined
        ? defaults
        : [...defaults, "dependencies", "features"].filter((field) =>
            fields.has(field),
          );
    return projectRustPage(
      "packages",
      metadata.packages,
      matchPackage,
      (row, index) => ({ index, ...pickFields(row, columns) }),
    );
  }
  const from = filterSet(view.from_indices);
  const to = filterSet(view.to_indices);
  const matchEdge =
    from === undefined && to === undefined
      ? undefined
      : (row: (typeof metadata.dependency_edges)[number]) =>
          (from?.has(row.from_index) ?? true) &&
          (to?.has(row.to_index) ?? true);
  const columns = ["from_index", "to_index"].filter(
    (field) => fields?.has(field) ?? true,
  );
  return projectRustPage(
    "edges",
    metadata.dependency_edges,
    matchEdge,
    (row, index) => ({ index, ...pickFields(row, columns) }),
  );
};
