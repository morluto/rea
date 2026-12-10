import { cachedImmutableJsonIndex } from "../immutableJson.js";
import { completeSummaryView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { z } from "zod";

import {
  apktoolResultSchemas,
  stringTableSchema,
  type ApktoolDecodeResult,
  type StringTable,
} from "../apktool/apktoolResourceAnalysis.js";
import { apktoolResourcesViewRequestSchema } from "../apktool/apktoolResourcesQuery.js";
import { isRecord } from "../../kernel/isRecord.js";
import { ok } from "../result.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { filterSet, selectViewRows } from "./selectViewRows.js";
import { nameFilter } from "./namePrefixFilter.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import {
  createAnalysisViewResultReader,
  type AnalysisViewParent,
} from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  byteBoundedItemsPage,
} from "./analysisViewCoverage.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import {
  analysisTextPage,
  analysisTextPageItemSchema,
} from "./analysisViewText.js";

export const DECODE_ANDROID_RESOURCES_OPERATION =
  "decode_android_resources" as const;

const decodeSchema = apktoolResultSchemas.decode_android_resources;
type ResourcesView = z.output<typeof apktoolResourcesViewRequestSchema>;

/** A decoded table's facts without its string rows, which page separately. */
export const apktoolStringTableSummarySchema = stringTableSchema
  .omit({ strings: true })
  .extend({ returned_count: z.int().nonnegative() });

/** The decode without manifest text or string rows. */
export const apktoolResourcesSummarySchema = decodeSchema
  .omit({ manifest: true, strings: true, string_tables: true })
  .extend({
    manifest: z
      .strictObject({ code_units: z.int().nonnegative() })
      .nullable()
      .describe(
        "The decoded manifest's length in UTF-16 code units, or null when it was not decoded; page it with facet manifest",
      ),
    primary_strings: z.strictObject({
      returned_count: z.int().nonnegative(),
    }),
    string_tables: z.array(apktoolStringTableSummarySchema).optional(),
  });

/** One decoded string with the table it came from. */
export const apktoolStringRowSchema = z.strictObject({
  locale: z.string().nullable(),
  name: z.string().min(1),
  value: z.string(),
});

export const apktoolManifestPageItemSchema = analysisTextPageItemSchema;

const readReport = createAnalysisViewResultReader(decodeSchema);

type StringRow = z.output<typeof apktoolStringRowSchema>;

const decodedTables = (report: ApktoolDecodeResult) =>
  report.string_tables ?? [report];

const summarizeTable = ({ strings, ...table }: StringTable) => ({
  ...table,
  returned_count: strings.length,
});

/**
 * Every decoded string with the table it came from, built once per retained
 * decode. A decode that reported string_tables owns its rows there; otherwise
 * the primary strings are the selected table's.
 */
const buildStringRows = (report: ApktoolDecodeResult): readonly StringRow[] =>
  decodedTables(report).flatMap((table) =>
    table.strings.map((row) => ({ locale: table.locale, ...row })),
  );

const cachedStringRows = cachedImmutableJsonIndex(buildStringRows);

/** The decode's own record that it read no strings, when it says so. */
const stringsUnread = (parent: AnalysisViewParent) =>
  isRecord(parent.parameters) && parent.parameters.include_strings === false;

const summarize = (
  report: ApktoolDecodeResult,
): z.output<typeof apktoolResourcesSummarySchema> => {
  const { manifest, strings, string_tables, ...facts } = report;
  return {
    ...facts,
    manifest: manifest === null ? null : { code_units: manifest.length },
    primary_strings: { returned_count: strings.length },
    ...(string_tables === undefined
      ? {}
      : {
          string_tables: string_tables.map(summarizeTable),
        }),
  };
};

/** One page of string rows across the selected decoded tables. */
const stringsPage = <Shared extends object>(
  parent: AnalysisViewParent,
  report: ApktoolDecodeResult,
  view: Extract<ResourcesView, { facet: "strings" }>,
  shared: Shared,
) => {
  if (stringsUnread(parent))
    return invalidAnalysisView(
      "This decode did not read strings (include_strings false); decode again with include_strings true to page them.",
      "facet",
    );
  const rows = cachedStringRows(report) ?? buildStringRows(report);
  const locales = filterSet(view.locales);
  if (locales !== undefined) {
    const decoded = new Set(decodedTables(report).map((table) => table.locale));
    const missing = [...locales].filter((locale) => !decoded.has(locale));
    if (missing.length > 0)
      return invalidAnalysisView(
        `This decode has no string table for ${missing.map((locale) => JSON.stringify(locale)).join(", ")}; decode those locales first. Decoded tables: ${[...decoded].map((locale) => JSON.stringify(locale)).join(", ")}.`,
        "locales",
      );
  }
  const name = nameFilter(view.names, view.name_prefixes);
  const matchesLocale = (locale: StringRow["locale"]) =>
    locales?.has(locale) ?? true;
  const matches =
    locales === undefined && name === undefined
      ? undefined
      : (row: StringRow) =>
          matchesLocale(row.locale) && (name === undefined || name(row.name));
  const context = {
    ...shared,
    kind: "android-resources" as const,
    facet: "strings" as const,
    view,
    // Each selected table's own completeness travels with every page.
    tables: (report.string_tables ?? []).flatMap((table) =>
      matchesLocale(table.locale) ? [summarizeTable(table)] : [],
    ),
    decode_coverage: report.coverage,
  };
  const project = (row: StringRow) => row;
  const page = selectByteBoundedViewRows(
    rows,
    view,
    { matches, project },
    byteBoundedItemsPageOwner(parent.evidenceId, "strings", context),
  );
  // Deliver the first retained string through the transport when it exceeds the view allowance.
  const selected = page.ok
    ? page.value
    : {
        ...selectViewRows(rows, { ...view, limit: 1 }, matches, project),
        byte_limited: true,
      };
  return ok(byteBoundedItemsPage(context, selected));
};

/** Project a retained decode's summary, one strings page or one manifest page. */
export const projectApktoolResourcesView = (
  parent: AnalysisViewParent,
  request: AdmittedView,
) => {
  const admitted = ownedView<SummaryAnalysisView | ResourcesView>(
    request,
    "summary",
    "android-resources",
  );
  if (admitted === undefined)
    return invalidAnalysisView(
      "Select an android-resources or summary view.",
      "kind",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const shared = {
    ...viewParentIdentity(parent, DECODE_ANDROID_RESOURCES_OPERATION),
    artifact: { path: report.target.path, sha256: report.target.sha256 },
    limitations: boundedViewLimitations(parent),
    unknowns: [
      "Decoded resources are static declarations; they do not establish which strings or components the app uses at runtime.",
    ],
  };
  if (admitted.kind === "summary")
    return completeSummaryView(shared, admitted, summarize(report));
  const view = admitted;
  if (view.facet === "manifest") {
    if (report.manifest === null)
      return invalidAnalysisView(
        "This decode recorded no manifest text.",
        "facet",
      );
    const page = analysisTextPage(
      report.manifest,
      view.offset,
      view.limit,
      "Manifest",
    );
    if (!page.ok) return page;
    return ok({
      ...shared,
      kind: "android-resources" as const,
      facet: "manifest" as const,
      view,
      item: page.value.item,
      coverage: page.value.coverage,
    });
  }
  return stringsPage(parent, report, view, shared);
};
