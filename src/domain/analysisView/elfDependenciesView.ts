import { viewParentIdentity } from "./viewParentIdentity.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { z } from "zod";
import {
  elfDependenciesReportSchema,
  elfDependenciesSchema,
} from "../native/elfDependencies.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { nameFilter, namePrefixesSchema } from "./namePrefixFilter.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
  selectedViewPage,
} from "./analysisViewCoverage.js";
import { indexedRow, filterSet, pickFields } from "./selectViewRows.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";

const neededRow = elfDependenciesReportSchema.shape.needed.element;
const importRow = elfDependenciesReportSchema.shape.imports.element;
const issueRow = elfDependenciesReportSchema.shape.issues.element;
const definitionTable = elfDependenciesReportSchema.shape.version_definitions;
const definitionRow = definitionTable.shape.names.element;
const maximumRow =
  elfDependenciesReportSchema.shape.derived_version_maxima.element;
const sourceIndex = { source_index: z.int().nonnegative() };
const page = analysisViewPageFields("elf-dependencies");

const versionRowSchema = z.strictObject({
  file: z.string().min(1).nullable(),
  name: z.string().min(1).nullable(),
  hash: z.number().int().min(0).max(0xffffffff),
  flags: z.strictObject({ weak: z.boolean() }),
  index: z.number().int().min(0).max(0x7fff),
});

const namedCollection = <Collection extends string, Fields extends z.ZodEnum>(
  collection: Collection,
  fields: Fields,
  namesDescription: string,
  prefixLabel: string,
) =>
  z.strictObject({
    ...page,
    collection: z.literal(collection),
    names: z.array(z.string()).optional().describe(namesDescription),
    name_prefixes: namePrefixesSchema(prefixLabel),
    indices: z.array(z.int().nonnegative()).optional(),
    fields: z.array(fields).optional(),
  });

/** Exact names preserve duplicate DT_NEEDED rows; indices are scoped to the complete parent. */
export const elfDependenciesViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    namedCollection(
      "needed",
      neededRow.keyof(),
      "Exact DT_NEEDED names. Omitted includes all names; [] matches none.",
      "DT_NEEDED names",
    ),
    namedCollection(
      "versions",
      versionRowSchema.keyof(),
      "Exact version names. Omitted includes all names; [] matches none.",
      "version names",
    ),
    namedCollection(
      "definitions",
      definitionRow.keyof(),
      "Exact GNU version-definition names. Omitted includes all names; [] matches none.",
      "GNU version-definition names",
    ),
    namedCollection(
      "maxima",
      maximumRow.keyof(),
      "Exact version namespaces, such as GLIBC. Omitted includes all namespaces; [] matches none.",
      "version namespaces",
    ),
    namedCollection(
      "imports",
      importRow.keyof(),
      "Exact undefined-symbol names. Omitted includes all names; [] matches none.",
      "undefined-symbol names",
    ),
    z.strictObject({
      ...page,
      collection: z.literal("issues"),
      indices: z.array(z.int().nonnegative()).optional(),
    }),
  ],
);

export const elfDependenciesViewItemsSchema = z.union([
  z.array(neededRow.partial().extend(sourceIndex)),
  z.array(versionRowSchema.partial().extend(sourceIndex)),
  z.array(definitionRow.partial().extend(sourceIndex)),
  z.array(maximumRow.partial().extend(sourceIndex)),
  z.array(importRow.partial().extend(sourceIndex)),
  z.array(issueRow.extend(sourceIndex)),
]);

const counts = {
  needed_count: z.int().nonnegative(),
  version_count: z.int().nonnegative(),
  definition_count: z.int().nonnegative(),
  derived_maximum_count: z.int().nonnegative(),
  import_count: z.int().nonnegative(),
  issue_count: z.int().nonnegative(),
  limitation_count: z.int().nonnegative(),
};

/** Source coverage remains distinct from page coverage, including an empty partial page. */
export const elfDependenciesSummarySchema = elfDependenciesReportSchema
  .omit({
    needed: true,
    imports: true,
    issues: true,
    limitations: true,
    version_requirements: true,
    version_definitions: true,
    derived_version_maxima: true,
  })
  .extend({
    ...counts,
    version_definitions: definitionTable.omit({ names: true }),
  });

const readReport = createAnalysisViewResultReader(elfDependenciesSchema);

/** Read selected dynamic-dependency facts without reopening the artifact. */
export const projectElfDependenciesView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof elfDependenciesViewRequestSchema>
  >(admitted, "summary", "elf-dependencies");
  if (view === undefined)
    return invalidAnalysisView(
      "ELF dependency Evidence supports summary and elf-dependencies views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const summary = {
    artifact: report.artifact,
    format: report.format,
    byte_order: report.byte_order,
    machine: report.machine,
    architecture: report.architecture,
    type: report.type,
    type_name: report.type_name,
    interpreter: report.interpreter,
    dynamic: report.dynamic,
    version_definitions: {
      status: report.version_definitions.status,
      location: report.version_definitions.location,
    },
    coverage: report.coverage,
    needed_count: report.needed.length,
    version_count: report.version_requirements.files.reduce(
      (count, file) => count + file.versions.length,
      0,
    ),
    definition_count: report.version_definitions.names.length,
    derived_maximum_count: report.derived_version_maxima.length,
    import_count: report.imports.length,
    issue_count: report.issues.length,
    limitation_count: report.limitations.length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_elf_dependencies"),
    artifact: { path: report.artifact.path, sha256: report.artifact.sha256 },
    limitations: boundedViewLimitations(parent, report.limitations),
    unknowns:
      report.coverage.status === "complete"
        ? []
        : [
            report.coverage.reason ??
              "Dynamic-dependency coverage is incomplete; no-match pages do not prove absence.",
          ],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary,
      coverage: completeWithinViewCoverage(report.needed.length),
    });
  const indices = filterSet(view.indices);
  const context = {
    ...shared,
    kind: "elf-dependencies" as const,
    view,
    dependencies: summary,
  };
  const boundedPage = <Row, Item>(
    rows: readonly Row[],
    project: (row: Row, index: number) => Item,
    matches?: (row: Row) => boolean,
  ) => {
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches, project, candidateIndices: indices },
      byteBoundedItemsPageOwner(
        context.parent_evidence_id,
        `ELF dependency ${view.collection}`,
        context,
      ),
    );
    if (!selected.ok) return selected;
    return ok({ ...context, ...selectedViewPage(view.offset, selected.value) });
  };
  if (view.collection === "issues")
    return boundedPage(report.issues, indexedRow);
  const fieldsOf = view.fields;
  const name = nameFilter(view.names, view.name_prefixes);
  const pageRows = <Row extends Record<string, unknown>>(
    rows: readonly Row[],
    allowed: readonly string[],
    label: string,
    nameOf: (row: Row) => string | null,
  ) => {
    const fields = fieldsOf === undefined ? allowed : [...new Set(fieldsOf)];
    if (fields.some((field) => !allowed.includes(field)))
      return invalidAnalysisView(
        `Selected ${label} fields do not belong to those rows; available fields: ${allowed.join(", ")}.`,
      );
    const columns = new Set<string>(fields);
    const projectRow = (row: Row, source_index: number) => ({
      ...pickFields(row, columns),
      source_index,
    });
    const matchesName =
      name === undefined ? undefined : (row: Row) => name(nameOf(row));
    return boundedPage(rows, projectRow, matchesName);
  };
  switch (view.collection) {
    case "needed":
      return pageRows(
        report.needed,
        neededRow.keyof().options,
        "needed",
        (row) => row.name,
      );
    case "versions":
      return pageRows(
        report.version_requirements.files.flatMap(({ file, versions }) =>
          versions.map((version) => ({ file, ...version })),
        ),
        versionRowSchema.keyof().options,
        "version",
        (row) => row.name,
      );
    case "definitions":
      return pageRows(
        report.version_definitions.names,
        definitionRow.keyof().options,
        "version-definition",
        (row) => row.name,
      );
    case "maxima":
      return pageRows(
        report.derived_version_maxima,
        maximumRow.keyof().options,
        "derived-maximum",
        (row) => row.namespace,
      );
    case "imports":
      return pageRows(
        report.imports,
        importRow.keyof().options,
        "import",
        (row) => row.name,
      );
  }
};
