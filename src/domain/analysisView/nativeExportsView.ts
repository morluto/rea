import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { z } from "zod";
import { hasUnpairedSurrogate } from "../../kernel/hasUnpairedSurrogate.js";
import {
  nativeExportsSchema,
  peNativeExportsSchema as pe,
  elfNativeExportsSchema as elf,
  type NativeExports,
} from "../native/nativeExports.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { nameFilter, namePrefixesSchema } from "./namePrefixFilter.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import { indexedRow, filterSet, pickFields } from "./selectViewRows.js";

const peRow = pe.shape.exports.element;
const elfRow = elf.shape.exports.element;
const issue = pe.shape.issues.element;
const sourceIndex = { source_index: z.int().nonnegative() };
const page = analysisViewPageFields("native-exports");

/** Exact names preserve all versions/aliases; indices are scoped to the complete parent. */
export const nativeExportsViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.literal("exports"),
      names: z
        .array(z.string())
        .optional()
        .describe(
          "Exact PE names, or UTF-8 ELF source names. ELF display fallbacks and names with unknown encoding are not identities; use indices for those rows. Omitted includes all names; [] matches none.",
        ),
      name_prefixes: namePrefixesSchema(
        "PE names or UTF-8 ELF source names; ELF names that are not valid UTF-8 never match",
      ),
      indices: z.array(z.int().nonnegative()).optional(),
      fields: z.array(z.union([peRow.keyof(), elfRow.keyof()])).optional(),
    }),
    z.strictObject({
      ...page,
      collection: z.literal("issues"),
      indices: z.array(z.int().nonnegative()).optional(),
    }),
  ],
);

export const nativeExportsViewItemsSchema = z.union([
  z.array(peRow.partial().extend(sourceIndex)),
  z.array(elfRow.partial().extend(sourceIndex)),
  z.array(issue.extend(sourceIndex)),
]);

const counts = {
  export_count: z.int().nonnegative(),
  issue_count: z.int().nonnegative(),
  limitation_count: z.int().nonnegative(),
};
/** Source coverage remains distinct from page coverage, including an empty partial page. */
export const nativeExportsSummarySchema = z.discriminatedUnion("format", [
  pe.omit({ exports: true, issues: true, limitations: true }).extend(counts),
  elf.omit({ exports: true, issues: true, limitations: true }).extend(counts),
]);

const readReport = createAnalysisViewResultReader(nativeExportsSchema);

type ExportRow = NativeExports["exports"][number];

/**
 * Match exact names and name prefixes with the identity rules of each format.
 * ELF identities are bytes: a non-ASCII name compares its exact UTF-8 bytes,
 * and a name that is not valid UTF-8 has no text to match.
 */
const exportNameMatcher = (
  selectedNames: readonly string[] | undefined,
  prefixes: readonly string[] | undefined,
): ((row: ExportRow) => boolean) | undefined => {
  const names = filterSet(selectedNames);
  const matchesTextName = nameFilter(names, prefixes);
  if (matchesTextName === undefined) return undefined;
  const encodedNames =
    names === undefined
      ? undefined
      : new Set(
          [...names].flatMap((name) =>
            hasUnpairedSurrogate(name)
              ? []
              : [Buffer.from(name, "utf8").toString("base64")],
          ),
        );
  // An unpaired surrogate has no exact UTF-8 bytes to compare.
  const prefixBytes = prefixes?.flatMap((prefix) =>
    hasUnpairedSurrogate(prefix) ? [] : [Buffer.from(prefix, "utf8")],
  );
  return (row) => {
    if ("name_utf8_decodable" in row) {
      if (!row.name_utf8_decodable) return false;
      const encoded = row.name_bytes_base64;
      if (encoded !== null) {
        if (encodedNames?.has(encoded) === false) return false;
        if (prefixBytes === undefined) return true;
        const bytes = Buffer.from(encoded, "base64");
        return prefixBytes.some(
          (prefix) =>
            bytes.length >= prefix.length &&
            bytes.subarray(0, prefix.length).equals(prefix),
        );
      }
    }
    return matchesTextName(row.name);
  };
};

/** Read selected export facts without reopening the artifact or reinterpreting its tables. */
export const projectNativeExportsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof nativeExportsViewRequestSchema>
  >(admitted, "summary", "native-exports");
  if (view === undefined)
    return invalidAnalysisView(
      "Native export Evidence supports summary and native-exports views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const { exports, issues, limitations, ...identity } = report;
  const summary = {
    ...identity,
    export_count: exports.length,
    issue_count: issues.length,
    limitation_count: limitations.length,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_native_exports", report),
    unknowns:
      report.coverage.status === "complete"
        ? []
        : [
            report.coverage.reason ??
              "Export-table coverage is incomplete; no-match pages do not prove absence.",
          ],
  };
  if (view.kind === "summary")
    return completeSummaryView(shared, view, summary, exports.length);
  const details = { exports: summary };
  const indices = filterSet(view.indices);
  const owner = byteBoundedItemsPageOwner(
    parent.evidenceId,
    `native export ${view.collection}`,
    { ...shared, kind: view.kind, view, ...details },
  );
  const deliverPage = <Row, Item>(
    rows: readonly Row[],
    project: (row: Row, sourceIndex: number) => Item,
    matches?: (row: Row) => boolean,
  ) => {
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches, project, candidateIndices: indices },
      owner,
    );
    return selected.ok
      ? selectedReportView(shared, view, details, selected.value)
      : selected;
  };
  if (view.collection === "issues") return deliverPage(issues, indexedRow);
  const allowed =
    report.format === "pe" ? peRow.keyof().options : elfRow.keyof().options;
  const fields =
    view.fields === undefined ? allowed : [...new Set(view.fields)];
  const allowedFields: readonly string[] = allowed;
  if (fields.some((field) => !allowedFields.includes(field)))
    return invalidAnalysisView(
      `Selected export fields do not belong to ${report.format}; available fields: ${allowed.join(", ")}.`,
    );
  // A projected decoded name still carries its exact bytes and encoding qualification.
  const columns = new Set<string>(fields);
  if (report.format === "elf" && columns.has("name")) {
    columns.add("name_bytes_base64");
    columns.add("name_utf8_decodable");
  }
  const rows: readonly NativeExports["exports"][number][] = exports;
  const projectRow = (
    row: NativeExports["exports"][number],
    source_index: number,
  ) => ({
    ...pickFields(row, columns),
    source_index,
  });
  const matchesName = exportNameMatcher(view.names, view.name_prefixes);
  return deliverPage(rows, projectRow, matchesName);
};
