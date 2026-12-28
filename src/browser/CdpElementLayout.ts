import type { WebPageInspection } from "../domain/browserObservationSchemas.js";
import {
  isLayoutDocumentRoot,
  layoutProperties,
  layoutValueLimit,
  layoutValues,
  type ElementLayout,
} from "../domain/webElementLayout.js";
import type { CdpCaptureCompleteness } from "./CdpCaptureCompleteness.js";
import {
  numberValue,
  recordValue,
  type UnknownRecord,
} from "./CdpCaptureValues.js";
import { cdpSnapshotString } from "./CdpSnapshotStrings.js";

type Dom = WebPageInspection["dom"];
type Layout = NonNullable<Dom["layout"]>;

export interface LayoutSelection {
  readonly frame: WebPageInspection["frames"][number];
  readonly limit: number;
  readonly viewport: Layout["viewport"];
  readonly completeness: CdpCaptureCompleteness;
}

const boundsAt = (value: unknown): ElementLayout["bounds"] => {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [x, y, width, height] = value.map(numberValue);
  return x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined ||
    width < 0 ||
    height < 0
    ? null
    : { x, y, width, height };
};

const stylesAt = (
  value: unknown,
  strings: readonly (string | undefined)[],
): ElementLayout["styles"] => {
  const styles: ElementLayout["styles"] = {};
  if (!Array.isArray(value) || value.length !== layoutProperties.options.length)
    return styles;
  for (const [index, property] of layoutProperties.options.entries()) {
    const text = cdpSnapshotString(strings, value[index]);
    if (
      text !== undefined &&
      text.length <= layoutValueLimit &&
      layoutValues[property].safeParse(text).success
    )
      styles[property] = text;
  }
  return styles;
};

const selectElements = (
  nodes: Dom["nodes"],
  { limit, completeness }: LayoutSelection,
) => {
  const elements = new Map<number, Dom["nodes"][number]>();
  let omitted = 0;
  for (const node of nodes) {
    if (node.node_type !== 1) continue;
    if (elements.size >= limit) {
      omitted++;
      continue;
    }
    elements.set(node.index, node);
    node.layout = null;
  }
  if (omitted)
    completeness.exclude("layout", "resource_budget_exhausted", omitted);
  return elements;
};

const indexLayoutRows = (
  nodeIndex: readonly unknown[],
  documentNodes: number,
  elements: ReadonlyMap<number, Dom["nodes"][number]>,
) => {
  const rows = new Map<number, number>();
  let invalid = 0;
  for (let row = 0; row < nodeIndex.length; row++) {
    const index = numberValue(nodeIndex[row]);
    if (
      index === undefined ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= documentNodes
    ) {
      invalid++;
      continue;
    }
    if (!elements.has(index)) continue;
    if (rows.has(index)) {
      rows.set(index, -1);
      invalid++;
    } else rows.set(index, row);
  }
  return { rows, invalid };
};

const layoutColumn = (
  value: unknown,
  length: number,
): readonly unknown[] | undefined =>
  Array.isArray(value) && value.length === length ? value : undefined;

export const captureElementLayout = (
  document: UnknownRecord,
  strings: readonly (string | undefined)[],
  nodes: Dom["nodes"],
  selection: LayoutSelection & { documentNodes: number },
): Layout | null => {
  const { frame, limit, viewport, completeness, documentNodes } = selection;
  const layout = recordValue(document.layout);
  if (
    cdpSnapshotString(strings, document.frameId) !== frame.frame_id ||
    !isLayoutDocumentRoot(nodes[0]) ||
    !Array.isArray(layout?.nodeIndex)
  )
    return null;
  const elements = selectElements(nodes, selection);
  const { nodeIndex } = layout;
  const boxes = layoutColumn(layout.bounds, nodeIndex.length);
  const values = layoutColumn(layout.styles, nodeIndex.length);
  const { rows, invalid } = indexLayoutRows(nodeIndex, documentNodes, elements);
  let excluded = invalid;
  let captured = 0;
  for (const [index, row] of rows) {
    if (row < 0) continue;
    const box = boundsAt(boxes?.[row]);
    const properties = stylesAt(values?.[row], strings);
    const propertyCount = Object.keys(properties).length;
    if (!box || propertyCount !== layoutProperties.options.length) excluded++;
    if (!box && !propertyCount) continue;
    elements.get(index)!.layout = { bounds: box, styles: properties };
    captured++;
  }
  const scroll_x = numberValue(document.scrollOffsetX) ?? null;
  const scroll_y = numberValue(document.scrollOffsetY) ?? null;
  if (scroll_x === null || scroll_y === null || !captured) excluded++;
  if (excluded)
    completeness.exclude("layout", "invalid_protocol_value", excluded);
  return {
    frame_id: frame.frame_id,
    coordinate_space: "cdp-document",
    document_nodes: documentNodes,
    element_limit: limit,
    captured_elements: captured,
    scroll_x,
    scroll_y,
    viewport,
  };
};
