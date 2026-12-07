import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { z } from "zod";
import { espNvsReportSchema } from "../firmware/espNvs.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import { artifactReportContext } from "./analysisViewCoverage.js";
import { anomalyRow, indexedRow } from "./selectViewRows.js";

export const espNvsViewRequestSchema = z.strictObject({
  kind: z.literal("esp-nvs"),
  collection: z.enum(["entries", "pages", "namespaces", "anomalies"]),
  namespace: z
    .string()
    .optional()
    .describe(
      "Exact NVS namespace name filter; supported only for the entries collection",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(1024).default(64),
});

const sourceIndex = { source_index: z.int().nonnegative() };

export const espNvsViewItemsSchema = z.union([
  z.array(espNvsReportSchema.shape.entries.element.extend(sourceIndex)),
  z.array(espNvsReportSchema.shape.pages.element.extend(sourceIndex)),
  z.array(espNvsReportSchema.shape.namespaces.element.extend(sourceIndex)),
  z.array(
    z.strictObject({
      anomaly: z.string(),
      ...sourceIndex,
    }),
  ),
]);

const {
  artifact,
  partition_range,
  coverage,
  namespaces,
  corrupt_entry_count,
  undecoded_page_count,
} = espNvsReportSchema.shape;

export const espNvsSummarySchema = z.strictObject({
  artifact,
  partition_range,
  coverage,
  namespaces,
  page_count: z.int().nonnegative(),
  namespace_count: z.int().nonnegative(),
  entry_count: z.int().nonnegative(),
  corrupt_entry_count,
  undecoded_page_count,
  anomaly_count: z.int().nonnegative(),
});

export const espNvsPageContextSchema = espNvsSummarySchema.omit({
  namespaces: true,
});

const readReport = createAnalysisViewResultReader(espNvsReportSchema);

export const projectEspNvsView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof espNvsViewRequestSchema>
  >(admitted, "summary", "esp-nvs");
  if (view === undefined)
    return invalidAnalysisView(
      "ESP-IDF NVS Evidence supports summary and esp-nvs views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const context = {
    artifact: r.artifact,
    partition_range: r.partition_range,
    coverage: r.coverage,
    page_count: r.pages.length,
    namespace_count: r.namespaces.length,
    entry_count: r.entries.length,
    corrupt_entry_count: r.corrupt_entry_count,
    undecoded_page_count: r.undecoded_page_count,
    anomaly_count: r.anomalies.length,
  };
  const shared = {
    ...artifactReportContext(parent, "inspect_esp_nvs", r),
    unknowns: [
      "Encrypted NVS entries (XTS-AES with nvs_keys) cannot be decrypted without key material; their pages decode with every item header unreadable.",
    ],
  };
  if (view.kind === "summary")
    return completeSummaryView(
      shared,
      view,
      { ...context, namespaces: r.namespaces },
      r.entries.length,
    );

  if (view.namespace !== undefined && view.collection !== "entries")
    return invalidAnalysisView(
      "namespace filters only the entries collection.",
    );

  const details = { nvs: context };
  const owner = byteBoundedItemsPageOwner(
    parent.evidenceId,
    `ESP NVS ${view.collection}`,
    { ...shared, kind: view.kind, view, ...details },
  );
  const page = <Row, Item>(
    rows: readonly Row[],
    project: (row: Row, sourceIndex: number) => Item,
    matches?: (row: Row) => boolean,
  ) => {
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches, project },
      owner,
    );
    return selected.ok
      ? selectedReportView(shared, view, details, selected.value)
      : selected;
  };
  switch (view.collection) {
    case "entries":
      return page(
        r.entries,
        indexedRow,
        view.namespace === undefined
          ? undefined
          : (entry) => entry.namespace === view.namespace,
      );
    case "pages":
      return page(r.pages, indexedRow);
    case "namespaces":
      return page(r.namespaces, indexedRow);
    case "anomalies":
      return page(r.anomalies, anomalyRow);
  }
};
