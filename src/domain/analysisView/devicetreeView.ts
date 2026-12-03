import { viewParentIdentity } from "./viewParentIdentity.js";
import { indexedRow, selectViewRows } from "./selectViewRows.js";
import type { JsonValue } from "../jsonValue.js";
import {
  PLACEHOLDER_COVERAGE,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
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
  pageViewCoverage,
  selectedViewPage,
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
  if (view.collection === "properties" && node !== undefined) {
    const page = selectByteBoundedViewRows(
      node.properties,
      view,
      { matches: undefined, project: indexedRow },
      {
        parentEvidenceId: parent.evidenceId,
        envelope: {
          ...base,
          items: [],
          coverage: PLACEHOLDER_COVERAGE,
        } as unknown as JsonValue,
        facet: "devicetree property",
      },
    );
    // Keep individually deliverable properties available even when they exceed
    // the view allowance. The adapter applies its own limit to this singleton.
    const first = node.properties[view.offset];
    const items = page.ok
      ? page.value.rows
      : first === undefined
        ? []
        : [indexedRow(first, view.offset)];
    return ok({
      ...base,
      items,
      coverage: pageViewCoverage(
        view.offset,
        items.length,
        node.properties.length,
      ),
    });
  }
  const selected =
    view.collection === "nodes"
      ? selectViewRows(
          r.nodes,
          view,
          undefined,
          ({ properties, ...node }, index) => ({
            ...indexedRow(node, index),
            property_count: properties.length,
          }),
          view.path === undefined ? undefined : new Set([nodeIndex]),
        )
      : view.collection === "reservations"
        ? selectViewRows(r.reservations, view, undefined, indexedRow)
        : selectViewRows(r.references, view, undefined, indexedRow);
  return ok({ ...base, ...selectedViewPage(view.offset, selected) });
};
