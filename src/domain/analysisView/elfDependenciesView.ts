import { ok } from "../result.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { z } from "zod";
import {
  elfDependenciesReportSchema,
  elfDependenciesSchema,
} from "../native/elfDependencies.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { nameFilter, namePrefixesSchema } from "./namePrefixFilter.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import { indexedRow, filterSet, pickFields } from "./selectViewRows.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";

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

const fieldsByCollection = {
  needed: neededRow.keyof(),
  versions: versionRowSchema.keyof(),
  definitions: definitionRow.keyof(),
  maxima: maximumRow.keyof(),
  imports: importRow.keyof(),
};

const namedCollection = <Collection extends keyof typeof fieldsByCollection>(
  collection: Collection,
  prefixLabel: string,
  namesDescription = `Exact ${prefixLabel}. Omitted includes all names; [] matches none.`,
) =>
  z.strictObject({
    ...page,
    collection: z.literal(collection),
    names: z.array(z.string()).optional().describe(namesDescription),
    name_prefixes: namePrefixesSchema(prefixLabel),
    indices: z.array(z.int().nonnegative()).optional(),
    fields: z.array(fieldsByCollection[collection]).optional(),
  });

export const elfDependenciesViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    namedCollection("needed", "DT_NEEDED names"),
    namedCollection("versions", "version names"),
    namedCollection("definitions", "GNU version-definition names"),
    namedCollection(
      "maxima",
      "version namespaces",
      "Exact version namespaces, such as GLIBC. Omitted includes all namespaces; [] matches none.",
    ),
    namedCollection("imports", "undefined-symbol names"),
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

const readElfDependencies = createAnalysisViewResultReader(
  elfDependenciesSchema,
);
const VERSION_FILES_PER_CHECKPOINT = 128;

function* projectElfDependenciesViewSteps(
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof elfDependenciesViewRequestSchema>
  >(admitted, "summary", "elf-dependencies");
  if (view === undefined)
    return invalidAnalysisView(
      "ELF dependency Evidence supports summary and elf-dependencies views.",
    );
  const parsed = readElfDependencies(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  let versionCount = 0;
  let visited = 0;
  for (const file of report.version_requirements.files.values()) {
    versionCount += file.versions.length;
    if (++visited % VERSION_FILES_PER_CHECKPOINT === 0) yield;
  }
  if (visited % VERSION_FILES_PER_CHECKPOINT !== 0) yield;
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
    version_count: versionCount,
    definition_count: report.version_definitions.names.length,
    derived_maximum_count: report.derived_version_maxima.length,
    import_count: report.imports.length,
    issue_count: report.issues.length,
    limitation_count: report.limitations.length,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_elf_dependencies", report),
    unknowns:
      report.coverage.status === "complete"
        ? []
        : [
            report.coverage.reason ??
              "Dynamic-dependency coverage is incomplete; no-match pages do not prove absence.",
          ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary, report.needed.length);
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
  ) =>
    ok({
      ...context,
      ...selectViewPageWithSingleRowFallback(
        rows,
        view,
        { matches, project, candidateIndices: indices },
        context,
        "ELF dependency " + view.collection,
      ),
    });
  if (view.collection === "issues")
    return boundedPage(report.issues, indexedRow);
  const fieldsOf = view.fields;
  const allowed: readonly string[] =
    fieldsByCollection[view.collection].options;
  const name = nameFilter(view.names, view.name_prefixes);
  const pageRows = <Row extends Record<string, unknown>>(
    rows: readonly Row[],
    label: string,
    nameOf: (row: Row) => string | null,
  ) => {
    if (fieldsOf?.some((field) => !allowed.includes(field)))
      return invalidAnalysisView(
        `Selected ${label} fields do not belong to those rows; available fields: ${allowed.join(", ")}.`,
      );
    const columns = new Set<string>(fieldsOf ?? allowed);
    const projectRow = (row: Row, sourceIndex: number) =>
      indexedRow(pickFields(row, columns), sourceIndex);
    const matchesName =
      name === undefined ? undefined : (row: Row) => name(nameOf(row));
    return boundedPage(rows, projectRow, matchesName);
  };
  switch (view.collection) {
    case "needed":
      return pageRows(report.needed, "needed", (row) => row.name);
    case "versions":
      return pageRows(
        report.version_requirements.files.flatMap(({ file, versions }) =>
          versions.map((version) => ({ file, ...version })),
        ),
        "version",
        (row) => row.name,
      );
    case "definitions":
      return pageRows(
        report.version_definitions.names,
        "version-definition",
        (row) => row.name,
      );
    case "maxima":
      return pageRows(
        report.derived_version_maxima,
        "derived-maximum",
        (row) => row.namespace,
      );
    case "imports":
      return pageRows(report.imports, "import", (row) => row.name);
  }
}

export function* prepareElfDependenciesProjector(
  parent: AnalysisViewParent,
  view: AdmittedView,
) {
  const result = yield* projectElfDependenciesViewSteps(parent, view);
  return () => result;
}

export const projectElfDependenciesView = (
  parent: AnalysisViewParent,
  view: AdmittedView,
) => {
  const steps = projectElfDependenciesViewSteps(parent, view);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};
