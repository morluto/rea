import { viewParentIdentity } from "./viewParentIdentity.js";
import {
  completeOrUnknownCoverageSchema,
  knownCoverageStatusSchema,
} from "../coverage.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { z } from "zod";
import { requireMetadataReportSubject } from "./metadataReportSubject.js";
import {
  rustBinarySchema,
  rustAuditableMetadataSchema,
  rustcCommitOmissionSchema,
  rustcCommitSchema,
  rustMaxInferredCratesSchema,
  type RustBinary,
} from "../rust/rustBinary.js";
import { ok } from "../result.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { rustBinaryViewRequestSchema } from "../rust/rustBinaryQuery.js";
import {
  boundedViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage,
  selectedViewPage,
  unavailableViewCoverage,
} from "./analysisViewCoverage.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { filterSet, pickFields, selectViewRows } from "./selectViewRows.js";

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
      ...(report.inferred_crates === undefined
        ? []
        : [
            "Path-inferred Cargo crates reflect panic and debug path strings rather than a complete lockfile dependency graph.",
            ...(report.inferred_crates.truncated ||
            report.rustc_versions?.truncated === true
              ? [
                  "Inferred Cargo crates or rustc version banners were truncated by item or scan budgets; additional candidates remain uninspected.",
                ]
              : []),
          ]),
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
  inferred_crates: z
    .strictObject({
      evidence_kind: z.literal("inferred"),
      available_count: count,
      discovered_count: count,
      registry_count: count,
      git_count: count,
      max_items: rustMaxInferredCratesSchema,
      truncated: z.boolean(),
    })
    .exactOptional(),
  rustc_versions: z
    .strictObject({
      evidence_kind: z.literal("inferred"),
      available_count: count,
      discovered_count: count,
      truncated: z.boolean(),
    })
    .exactOptional(),
  rustc_commit_omission: rustcCommitOmissionSchema.exactOptional(),
});
export const rustBinaryViewContextSchema = z.strictObject({
  source_coverage: z.strictObject({
    auditable_metadata_available: z.boolean(),
    embedded_records: completeOrUnknownCoverageSchema,
    runtime_dependencies: z.literal("unknown"),
    inferred_crates: z.enum([
      "not-requested",
      ...knownCoverageStatusSchema.options,
    ]),
  }),
});

const parseReport = createAnalysisViewResultReader(rustBinarySchema);

const summarize = (
  report: RustBinary,
): z.infer<typeof rustBinarySummarySchema> => {
  const {
    artifact,
    auditable_metadata: metadata,
    rustc_commit: compiler,
    inferred_crates: crates,
    rustc_versions: versions,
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
  let registryCount = 0;
  let gitCount = 0;
  for (const item of crates?.items ?? []) {
    if (item.source_kind === "registry") registryCount += 1;
    else gitCount += 1;
  }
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
    ...(crates === undefined
      ? {}
      : {
          inferred_crates: {
            evidence_kind: crates.evidence_kind,
            available_count: crates.items.length,
            discovered_count: crates.discovered_count,
            registry_count: registryCount,
            git_count: gitCount,
            max_items: crates.max_items,
            truncated: crates.truncated,
          },
        }),
    ...(versions === undefined
      ? {}
      : {
          rustc_versions: {
            evidence_kind: versions.evidence_kind,
            available_count: versions.items.length,
            discovered_count: versions.discovered_count,
            truncated: versions.truncated,
          },
        }),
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
  const parsed = parseReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const subject = requireMetadataReportSubject(
    parent,
    report,
    "Rust parent subject must identify the report's exact artifact.",
  );
  if (!subject.ok) return subject;
  const metadata = report.auditable_metadata;
  const inferredCrates = report.inferred_crates;
  const unknowns = rustBinaryUnknowns(report);
  const shared = {
    ...viewParentIdentity(parent, "inspect_rust_binary"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    source_coverage: {
      auditable_metadata_available: metadata !== null,
      embedded_records:
        metadata === null ? ("unknown" as const) : ("complete" as const),
      runtime_dependencies: "unknown" as const,
      inferred_crates:
        inferredCrates === undefined
          ? ("not-requested" as const)
          : knownCoverage(
              !inferredCrates.truncated,
              "Inferred Cargo crates were truncated by item or scan budgets.",
            ),
    },
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns: boundedViewMessages(
      unknowns.values,
      parent.evidenceId,
      "unknowns",
      unknowns.required,
    ),
  };
  const summary = summarize(report);
  if (view.kind === "summary")
    return ok({
      kind: "summary" as const,
      view,
      ...shared,
      summary,
      coverage: completeWithinViewCoverage(1),
    });
  const rustPage = <
    Collection extends "packages" | "edges" | "inferred_crates",
    Row,
  >(
    collection: Collection,
    selected: { rows: Row[]; total: number },
  ) => {
    const { items, coverage } = selectedViewPage(view.offset, selected);
    return ok({
      kind: "rust" as const,
      view,
      ...shared,
      rust: summary,
      page: { collection, rows: items },
      coverage,
    });
  };
  const indices = filterSet(view.indices);
  const fields = filterSet<string>(view.fields);
  if (view.collection === "inferred_crates") {
    if (inferredCrates === undefined)
      return invalidAnalysisView(
        "Parent Rust Evidence did not collect inferred_crates; re-run inspect_rust_binary with include_inferred_crates: true.",
      );
    const names = filterSet(view.names);
    const exactName = view.name;
    const needle = view.contains;
    const sourceKind = view.source_kind;
    const matchCrate =
      exactName === undefined &&
      names === undefined &&
      needle === undefined &&
      sourceKind === undefined
        ? undefined
        : (row: (typeof inferredCrates.items)[number]) =>
            (exactName === undefined || row.name === exactName) &&
            (names?.has(row.name) ?? true) &&
            (needle === undefined || row.name.includes(needle)) &&
            (sourceKind === undefined || row.source_kind === sourceKind);
    const columns = [
      "name",
      "version",
      "source_kind",
      "registry_index",
      "checkout_id",
      "revision",
      "first_file_offset",
      "reference_count",
    ].filter((field) => fields?.has(field) ?? true);
    const selected = selectViewRows(
      inferredCrates.items,
      view,
      matchCrate,
      (row, index) => ({ index, ...pickFields(row, columns) }),
      indices,
    );
    return rustPage("inferred_crates", selected);
  }
  // Inferred crates come from read-only sections, not the auditable section.
  if (metadata === null)
    return ok({
      kind: "rust" as const,
      view,
      ...shared,
      rust: summary,
      page: { collection: view.collection, rows: [] },
      coverage: unavailableViewCoverage(),
    });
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
    const selected = selectViewRows(
      metadata.packages,
      view,
      matchPackage,
      (row, index) => ({ index, ...pickFields(row, columns) }),
      indices,
    );
    return rustPage("packages", selected);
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
  const selected = selectViewRows(
    metadata.dependency_edges,
    view,
    matchEdge,
    (row, index) => ({ index, ...pickFields(row, columns) }),
    indices,
  );
  return rustPage("edges", selected);
};
