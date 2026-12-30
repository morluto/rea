import {
  itemsPageOwner,
  selectByteBoundedViewRowsWithSingleRowFallback,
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
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { nameFilter, namePrefixesSchema } from "./namePrefixFilter.js";
import { createReportProjector } from "./analysisViewParent.js";
import {
  artifactReportIdentity,
  selectViewLimitations,
} from "./analysisViewCoverage.js";
import { indexedRow, filterSet, pickFields } from "./selectViewRows.js";

const peRow = pe.shape.exports.element;
const elfRow = elf.shape.exports.element;
const issue = pe.shape.issues.element;
const fieldsByFormat = { pe: peRow.keyof(), elf: elfRow.keyof() };
const sourceIndex = { source_index: z.int().nonnegative() };
const page = analysisViewPageFields("native-exports");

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
      fields: z
        .array(z.union([fieldsByFormat.pe, fieldsByFormat.elf]))
        .optional(),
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
export const nativeExportsSummarySchema = z.discriminatedUnion("format", [
  pe.omit({ exports: true, issues: true, limitations: true }).extend(counts),
  elf.omit({ exports: true, issues: true, limitations: true }).extend(counts),
]);

type ExportRow = NativeExports["exports"][number];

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
  const prefixBytes = prefixes?.flatMap((prefix) =>
    hasUnpairedSurrogate(prefix) ? [] : [Buffer.from(prefix, "utf8")],
  );
  return (row) => {
    if (!("name_utf8_decodable" in row)) return matchesTextName(row.name);
    if (!row.name_utf8_decodable) return false;
    const encoded = row.name_bytes_base64;
    if (encoded === null) return matchesTextName(row.name);
    if (encodedNames?.has(encoded) === false) return false;
    if (prefixBytes === undefined) return true;
    const bytes = Buffer.from(encoded, "base64");
    return prefixBytes.some(
      (prefix) =>
        bytes.length >= prefix.length &&
        bytes.subarray(0, prefix.length).equals(prefix),
    );
  };
};

export const projectNativeExportsView = createReportProjector(
  nativeExportsSchema,
  ["summary", "native-exports"],
  "Native export Evidence supports summary and native-exports views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof nativeExportsViewRequestSchema>,
    report,
  ) => {
    const { exports, issues, limitations, ...identity } = report;
    const selectedLimitations = selectViewLimitations(parent, [limitations]);
    const summary = {
      ...identity,
      export_count: exports.length,
      issue_count: issues.length,
      limitation_count: selectedLimitations.count,
    };
    const shared = {
      ...artifactReportIdentity(
        parent,
        "inspect_native_exports",
        report.artifact,
      ),
      limitations: selectedLimitations.messages,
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
    const candidateIndices = filterSet(view.indices);
    const owner = itemsPageOwner(
      parent.evidenceId,
      `native export ${view.collection}`,
      { ...shared, kind: view.kind, view, ...details },
    );
    const deliverPage = <Row, Item>(
      rows: readonly Row[],
      project: (row: Row, sourceIndex: number) => Item,
      matches?: (row: Row) => boolean,
    ) =>
      selectedReportView(
        shared,
        view,
        details,
        selectByteBoundedViewRowsWithSingleRowFallback(
          rows,
          view,
          { matches, project, candidateIndices },
          owner,
        ),
      );
    if (view.collection === "issues") return deliverPage(issues, indexedRow);
    const allowed: readonly string[] = fieldsByFormat[report.format].options;
    if (view.fields?.some((field) => !allowed.includes(field)))
      return invalidAnalysisView(
        `Selected export fields do not belong to ${report.format}; available fields: ${allowed.join(", ")}.`,
      );
    const columns = new Set<string>(view.fields ?? allowed);
    if (report.format === "elf" && columns.has("name")) {
      columns.add("name_bytes_base64");
      columns.add("name_utf8_decodable");
    }
    const projectRow = (row: ExportRow, sourceIndex: number) =>
      indexedRow(pickFields(row, columns), sourceIndex);
    const matchesName = exportNameMatcher(view.names, view.name_prefixes);
    return deliverPage(exports, projectRow, matchesName);
  },
);
