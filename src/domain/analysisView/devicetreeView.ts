import { completeSummaryView } from "./analysisViewBase.js";
import { indexedRow } from "./selectViewRows.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { z } from "zod";
import { devicetreeSchema, type Devicetree } from "../firmware/devicetree.js";
import { cachedImmutableJsonIndex } from "../immutableJson.js";
import { ok } from "../result.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createReportProjector } from "./analysisViewParent.js";
import { artifactReportContext } from "./analysisViewCoverage.js";

export const devicetreeViewRequestSchema = z.strictObject({
  kind: z.literal("devicetree"),
  collection: z.enum(["nodes", "properties", "reservations", "references"]),
  path: z
    .string()
    .optional()
    .describe(
      "Exact node path; required for properties and optional for nodes",
    ),
  offset: z.int().nonnegative().default(0),
  limit: z.int().positive().max(256).default(32),
});
const sourceIndex = { source_index: z.int().nonnegative() };
export const devicetreeViewItemsSchema = z.union([
  z.array(
    devicetreeSchema.shape.nodes.element
      .omit({ properties: true })
      .extend({ property_count: z.int().nonnegative(), ...sourceIndex }),
  ),
  z.array(
    devicetreeSchema.shape.nodes.element.shape.properties.element.extend(
      sourceIndex,
    ),
  ),
  z.array(devicetreeSchema.shape.reservations.element.extend(sourceIndex)),
  z.array(devicetreeSchema.shape.references.element.extend(sourceIndex)),
]);
const counts = {
  reservation_count: z.int().nonnegative(),
  reference_count: z.int().nonnegative(),
  unresolved_reference_count: z.int().nonnegative(),
};
const { artifact, header, summary, coverage } = devicetreeSchema.shape;
export const devicetreeSummarySchema = z.strictObject({
  artifact,
  header,
  summary,
  coverage,
  ...counts,
});
export const devicetreePageContextSchema = z.strictObject({
  artifact,
  header,
  coverage,
  ...counts,
  alias_count: z.int().nonnegative(),
});
const countUnresolvedReferences = (
  references: Devicetree["references"],
): number => {
  let count = 0;
  for (const { target } of references) {
    if (target === null) count += 1;
  }
  return count;
};

const unresolvedReferences = cachedImmutableJsonIndex((report: Devicetree) =>
  countUnresolvedReferences(report.references),
);
const nodeIndexes = cachedImmutableJsonIndex((report: Devicetree) => {
  const indexes = new Map<string, number>();
  for (const [index, node] of report.nodes.entries())
    indexes.set(node.path, index);
  return indexes;
});

const findNodeIndex = (report: Devicetree, path: string): number => {
  const indexes = nodeIndexes(report);
  return indexes === undefined
    ? report.nodes.findIndex((node) => node.path === path)
    : (indexes.get(path) ?? -1);
};

export const projectDevicetreeView = createReportProjector(
  devicetreeSchema,
  ["summary", "devicetree"],
  "Devicetree Evidence supports summary and devicetree views.",
  (
    parent,
    view: SummaryAnalysisView | z.output<typeof devicetreeViewRequestSchema>,
    r,
  ) => {
    const context = {
      artifact: r.artifact,
      header: r.header,
      coverage: r.coverage,
      reservation_count: r.reservations.length,
      reference_count: r.references.length,
      unresolved_reference_count:
        unresolvedReferences(r) ?? countUnresolvedReferences(r.references),
    };
    const shared = {
      ...artifactReportContext(parent, "inspect_devicetree", r),
      unknowns: [
        "Binding-specific references, address translation and runtime hardware state are not established.",
      ],
    };
    if (view.kind === "summary")
      return completeSummaryView(
        shared,
        view,
        { ...context, summary: r.summary },
        r.nodes.length,
      );
    if (view.collection === "properties" && view.path === undefined)
      return invalidAnalysisView(
        "A properties page requires an exact node path.",
      );
    if (
      view.path !== undefined &&
      view.collection !== "nodes" &&
      view.collection !== "properties"
    )
      return invalidAnalysisView("path selects only nodes or properties.");
    const nodeIndex =
      view.path === undefined ? -1 : findNodeIndex(r, view.path);
    const node = r.nodes[nodeIndex];
    if (view.collection === "properties" && node === undefined)
      return invalidAnalysisView(
        "The selected node path is absent from this Evidence.",
      );
    const base = {
      ...shared,
      kind: "devicetree" as const,
      view,
      devicetree: { ...context, alias_count: r.summary.aliases.length },
    };
    const page = <Source, Row>(
      rows: readonly Source[],
      facet: string,
      project: (row: Source, index: number) => Row,
    ) =>
      ok({
        ...base,
        ...selectViewPageWithSingleRowFallback(
          rows,
          view,
          { matches: undefined, project },
          base,
          facet,
        ),
      });
    if (view.collection === "properties" && node !== undefined)
      return page(node.properties, "devicetree property", indexedRow);
    if (view.collection === "nodes") {
      const rows =
        view.path === undefined ? r.nodes : node === undefined ? [] : [node];
      return page(
        rows,
        "devicetree node",
        ({ properties, ...entry }, index) => ({
          ...indexedRow(entry, view.path === undefined ? index : nodeIndex),
          property_count: properties.length,
        }),
      );
    }
    if (view.collection === "reservations")
      return page(r.reservations, "devicetree reservation", indexedRow);
    return page(r.references, "devicetree reference", indexedRow);
  },
);
