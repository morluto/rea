import { completeSummaryView } from "./analysisViewBase.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { ok } from "../result.js";
import { z } from "zod";
import { espNvsReportSchema } from "../firmware/espNvs.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createReportProjector } from "./analysisViewParent.js";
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

export const projectEspNvsView = createReportProjector(
  espNvsReportSchema,
  ["summary", "esp-nvs"],
  "ESP-IDF NVS Evidence supports summary and esp-nvs views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof espNvsViewRequestSchema>,
    r,
  ) => {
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
    if (view.kind === "summary") {
      const entryCount = r.entries.length + r.coverage.omitted_entries;
      return completeSummaryView(
        shared,
        view,
        { ...context, entry_count: entryCount, namespaces: r.namespaces },
        entryCount,
      );
    }

    if (view.namespace !== undefined && view.collection !== "entries")
      return invalidAnalysisView(
        "namespace filters only the entries collection.",
      );

    const envelope = { ...shared, kind: view.kind, view, nvs: context };
    const page = <Row, Item>(
      rows: readonly Row[],
      project: (row: Row, sourceIndex: number) => Item,
      matches?: (row: Row) => boolean,
    ) =>
      ok({
        ...envelope,
        ...selectViewPageWithSingleRowFallback(
          rows,
          view,
          { matches, project },
          envelope,
          `ESP NVS ${view.collection}`,
        ),
      });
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
  },
);
