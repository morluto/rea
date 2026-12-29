import { z } from "zod";
import {
  analysisViewCoverageSchema,
  pageViewCoverage,
} from "./analysisView/analysisViewCoverage.js";
import { equalJsonValues } from "./jsonValue.js";
import type { WebPageInspection } from "./browserObservationSchemas.js";
import { comparisonStatusSchema } from "./comparisonStatus.js";
import {
  layoutCoordinates,
  isLayoutDocumentRoot,
  layoutProperties,
  layoutValueLimit,
  type ElementLayout,
} from "./webElementLayout.js";

const count = z.int().nonnegative();
const perSide = z.strictObject({ before: count, after: count });
export const layoutChangePageSize = 64;
const changeSchema = z.strictObject({
  change: z.enum(["modified", "added", "removed"]),
  node_name: z.string().max(128).nullable(),
  before_index: count.nullable(),
  after_index: count.nullable(),
  geometry: z
    .array(
      z.strictObject({
        property: layoutCoordinates,
        before: z.number(),
        after: z.number(),
        delta: z.number().nullable(),
      }),
    )
    .max(layoutCoordinates.options.length),
  styles: z
    .array(
      z.strictObject({
        property: layoutProperties,
        before: z.string().max(layoutValueLimit),
        after: z.string().max(layoutValueLimit),
      }),
    )
    .max(layoutProperties.options.length),
});
export const layoutDiffSchema = z.strictObject({
  status: comparisonStatusSchema,
  reason: z.string().nullable(),
  matched_elements: count,
  ambiguous_elements: perSide,
  unknown_elements: z.strictObject({
    before: count.nullable(),
    after: count.nullable(),
  }),
  total_changes: count,
  changes: z.array(changeSchema).max(layoutChangePageSize),
  coverage: analysisViewCoverageSchema,
});
type Change = z.output<typeof changeSchema>;
type Node = WebPageInspection["dom"]["nodes"][number];
type SiblingGroup = { nodes: Node[]; total: number };
type Children = Map<string, SiblingGroup>;

const mainLayout = ({ dom, frames, target }: WebPageInspection) => {
  const layout = dom.layout;
  if (!layout || !isLayoutDocumentRoot(dom.nodes[0])) return;
  const roots = frames.filter((frame) => frame.parent_frame_id === null);
  if (
    roots.length !== 1 ||
    roots[0]?.frame_id !== layout.frame_id ||
    roots[0].origin !== target.origin ||
    frames.filter((frame) => frame.frame_id === layout.frame_id).length !== 1 ||
    layout.document_nodes > dom.nodes.length ||
    (layout.document_nodes < dom.nodes.length &&
      dom.nodes[layout.document_nodes]?.node_type !== 9)
  )
    return;
  return layout;
};

const indexElements = (inspection: WebPageInspection) => {
  const layout = mainLayout(inspection);
  if (!layout) return;
  const { nodes } = inspection.dom;
  const children = new Map<number, Children>();
  const parents = new Set([0]);
  let captured = 0;
  let truncated = false;
  for (let i = 1; i < layout.document_nodes; i++) {
    const node = nodes[i]!;
    if (node.index !== i || node.node_type === 9) return;
    if (node.node_type !== 1) continue;
    const { parent_index: rawParent, node_name: name } = node;
    let parent = rawParent;
    const visited = new Set<number>();
    while (parent !== 0 && nodes[parent]?.node_type !== 1) {
      const ancestor = nodes[parent];
      if (
        visited.has(parent) ||
        !ancestor ||
        ancestor.index !== parent ||
        ancestor.parent_index < 0
      )
        return;
      visited.add(parent);
      parent = ancestor.parent_index;
    }
    const group = children.get(parent)?.get(name);
    if (parents.size > layout.element_limit) {
      if (node.layout !== undefined) return;
      truncated = true;
      if (group) group.total++;
      continue;
    }
    if (node.layout === undefined || !parents.has(parent)) return;
    parents.add(i);
    if (group) {
      group.nodes.push(node);
      group.total++;
    } else {
      const siblings = children.get(parent) ?? new Map<string, SiblingGroup>();
      siblings.set(name, { nodes: [node], total: 1 });
      children.set(parent, siblings);
    }
    if (node.layout) captured++;
  }
  if (captured !== layout.captured_elements || !captured) return;
  return { children, layout, truncated };
};

interface Pair {
  before: Node | undefined;
  after: Node | undefined;
  ambiguous: boolean;
}

function* alignElements(
  left: Map<number, Children>,
  right: Map<number, Children>,
): Generator<Pair> {
  const queue = [{ before: 0, after: 0, ambiguous: false }];
  for (const parent of queue) {
    const a = left.get(parent.before);
    const b = right.get(parent.after);
    const names = new Set(a?.keys());
    if (b) for (const name of b.keys()) names.add(name);
    for (const name of names) {
      const first = a?.get(name);
      const second = b?.get(name);
      const ambiguous =
        parent.ambiguous ||
        (first !== undefined &&
          second !== undefined &&
          first.total !== second.total);
      for (let i = 0; ; i++) {
        const before = first?.nodes[i];
        const after = second?.nodes[i];
        if (!before && !after) break;
        yield { before, after, ambiguous };
        queue.push({
          before: before?.index ?? -1,
          after: after?.index ?? -1,
          ambiguous,
        });
      }
    }
  }
}

const differences = (
  a: ElementLayout,
  b: ElementLayout,
  comparableBounds: boolean,
) => {
  const geometry: Change["geometry"] = [];
  const styles: Change["styles"] = [];
  let incomplete = !a.bounds || !b.bounds;
  if (comparableBounds && a.bounds && b.bounds)
    for (const property of layoutCoordinates.options) {
      const before = a.bounds[property];
      const after = b.bounds[property];
      if (before === after) continue;
      const delta = after - before;
      geometry.push({
        property,
        before,
        after,
        delta: Number.isFinite(delta) ? delta : null,
      });
    }
  for (const property of layoutProperties.options) {
    const before = a.styles[property];
    const after = b.styles[property];
    if (before === undefined || after === undefined) incomplete = true;
    else if (before !== after) styles.push({ property, before, after });
  }
  return { geometry, styles, incomplete };
};

type Layout = NonNullable<WebPageInspection["dom"]["layout"]>;

const boundsComparable = (a: Layout, b: Layout) =>
  a.viewport !== null &&
  b.viewport !== null &&
  a.scroll_x !== null &&
  a.scroll_y !== null &&
  a.scroll_x === b.scroll_x &&
  a.scroll_y === b.scroll_y &&
  equalJsonValues(a.viewport, b.viewport);

const classifyPair = (pair: Pair, covered: boolean, compareBounds: boolean) => {
  const first = pair.before?.layout;
  const second = pair.after?.layout;
  if (!first && !second)
    return pair.before || pair.after ? "unknown" : undefined;
  if (pair.ambiguous) return "ambiguous";
  if (first && second) return differences(first, second, compareBounds);
  if (!covered || (pair.before && pair.after)) return "unknown";
  return first ? "removed" : "added";
};

const describeChange = (
  { before, after }: Pair,
  result: "added" | "removed" | ReturnType<typeof differences>,
): Change => {
  const name = before?.node_name ?? after!.node_name;
  const membership = typeof result === "string";
  return {
    change: membership ? result : "modified",
    node_name: name.length <= 128 ? name : null,
    before_index: before?.index ?? null,
    after_index: after?.index ?? null,
    geometry: membership ? [] : result.geometry,
    styles: membership ? [] : result.styles,
  };
};

export const compareElementLayout = (
  before: WebPageInspection,
  after: WebPageInspection,
  complete: boolean,
  offset = 0,
): z.output<typeof layoutDiffSchema> => {
  const left = indexElements(before);
  const right = indexElements(after);
  if (!left || !right)
    return {
      status: "unknown",
      reason:
        "Main-document layout is unavailable or its identity is unresolved. Inspect both pages with max_layout_elements.",
      matched_elements: 0,
      ambiguous_elements: { before: 0, after: 0 },
      unknown_elements: {
        before: left?.layout.captured_elements ?? null,
        after: right?.layout.captured_elements ?? null,
      },
      total_changes: 0,
      changes: [],
      coverage: pageViewCoverage(offset, 0, 0),
    };
  const truncated = left.truncated || right.truncated;
  const covered = complete && !truncated;
  const compareBounds = boundsComparable(left.layout, right.layout);
  let reason: string | null = null;
  if (!compareBounds)
    reason =
      "Skipped geometry because viewport, scale or scroll observations differ or are unavailable.";
  else if (truncated)
    reason =
      "Layout selection ended early. Increase max_layout_elements up to 4096 or inspect a smaller page.";
  else if (!complete) reason = "Layout or document coverage is incomplete.";
  return comparePositions(
    alignElements(left.children, right.children),
    { covered, compareBounds },
    reason,
    offset,
  );
};

const comparePositions = (
  pairs: Iterable<Pair>,
  { covered, compareBounds }: { covered: boolean; compareBounds: boolean },
  reason: string | null,
  offset: number,
): z.output<typeof layoutDiffSchema> => {
  const ambiguous_elements = { before: 0, after: 0 };
  let matched_elements = 0;
  let total_changes = 0;
  const unknown_elements = { before: 0, after: 0 };
  const changes: Change[] = [];
  for (const pair of pairs) {
    const result = classifyPair(pair, covered, compareBounds);
    if (result === undefined) continue;
    if (result === "ambiguous" || result === "unknown") {
      const counts =
        result === "ambiguous" ? ambiguous_elements : unknown_elements;
      if (pair.before?.layout) counts.before++;
      if (pair.after?.layout) counts.after++;
      reason ??=
        result === "ambiguous"
          ? "Repeated sibling counts differ. Their structural correspondence is ambiguous."
          : "An element has no corresponding layout observation.";
      continue;
    }
    if (typeof result !== "string") {
      matched_elements++;
      if (result.incomplete)
        reason ??= "Some bounds or computed properties are unavailable.";
      if (result.geometry.length + result.styles.length === 0) continue;
    }
    total_changes++;
    if (total_changes > offset && changes.length < layoutChangePageSize)
      changes.push(describeChange(pair, result));
  }
  return {
    status: total_changes ? "changed" : reason ? "unknown" : "unchanged",
    reason,
    matched_elements,
    ambiguous_elements,
    unknown_elements,
    total_changes,
    changes,
    coverage: pageViewCoverage(offset, changes.length, total_changes),
  };
};
