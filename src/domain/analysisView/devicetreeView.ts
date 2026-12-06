import { viewParentIdentity } from "./viewParentIdentity.js";
import { indexedRow } from "./selectViewRows.js";
import { selectViewPageWithSingleRowFallback } from "./byteBoundedViewRows.js";
import { z } from "zod";
import { devicetreeSchema } from "../firmware/devicetree.js";
import { ok } from "../result.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { invalidAnalysisView } from "./analysisViewErrors.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  boundedViewLimitations,
  completeWithinViewCoverage,
} from "./analysisViewCoverage.js";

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
/** Fixed-size page context; unbounded summary strings stay in the summary view. */
export const devicetreePageContextSchema = z.strictObject({
  artifact,
  header,
  coverage,
  ...counts,
  alias_count: z.int().nonnegative(),
});
const readReport = createAnalysisViewResultReader(devicetreeSchema);
export const projectDevicetreeView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof devicetreeViewRequestSchema>
  >(admitted, "summary", "devicetree");
  if (view === undefined)
    return invalidAnalysisView(
      "Devicetree Evidence supports summary and devicetree views.",
    );
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const r = parsed.value;
  const context = {
    artifact: r.artifact,
    header: r.header,
    coverage: r.coverage,
    reservation_count: r.reservations.length,
    reference_count: r.references.length,
    unresolved_reference_count: r.references.filter(
      (ref) => ref.target === null,
    ).length,
  };
  const shared = {
    ...viewParentIdentity(parent, "inspect_devicetree"),
    artifact: { path: r.artifact.path, sha256: r.artifact.sha256 },
    limitations: boundedViewLimitations(parent, r.limitations),
    unknowns: [
      "Binding-specific references, address translation and runtime hardware state are not established.",
    ],
  };
  if (view.kind === "summary")
    return ok({
      ...shared,
      kind: "summary" as const,
      view,
      summary: { ...context, summary: r.summary },
      coverage: completeWithinViewCoverage(r.nodes.length),
    });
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
    view.path === undefined
      ? -1
      : r.nodes.findIndex((n) => n.path === view.path);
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
    return page(rows, "devicetree node", ({ properties, ...entry }, index) => ({
      ...indexedRow(entry, view.path === undefined ? index : nodeIndex),
      property_count: properties.length,
    }));
  }
  if (view.collection === "reservations")
    return page(r.reservations, "devicetree reservation", indexedRow);
  return page(r.references, "devicetree reference", indexedRow);
};
