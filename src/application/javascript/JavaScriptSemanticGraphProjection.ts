import {
  compareJavaScriptSourcePoints,
  javascriptSourceRangeContains,
  javascriptSourceRangeKey,
} from "../../domain/javascript/javascriptSourceCoordinates.js";
import type { JavaScriptSemanticGraphNode } from "../../domain/javascript/javascriptSemanticGraphSchemas.js";
import { JAVASCRIPT_SEMANTIC_RELATION_FAMILIES } from "../../domain/javascript/javascriptSemanticGraphSchemas.js";
import type { JavaScriptSemanticIr } from "../../domain/javascript/javascriptSemanticIr.js";
import type { JavaScriptSourceRange } from "../../domain/javascript/javascriptStaticAnalysisTypes.js";

interface SourceInterval {
  readonly range: JavaScriptSourceRange;
  readonly order: number;
}

interface CallableInterval extends SourceInterval {
  readonly callableId: string;
  readonly computedKeyRange: JavaScriptSourceRange | null;
}

interface SourceIntervalTree<Interval extends SourceInterval> {
  readonly entry: Interval;
  readonly minimumStart: JavaScriptSourceRange["start"];
  readonly maximumStart: JavaScriptSourceRange["start"];
  readonly minimumEnd: JavaScriptSourceRange["end"];
  readonly maximumEnd: JavaScriptSourceRange["end"];
  readonly left: SourceIntervalTree<Interval> | null;
  readonly right: SourceIntervalTree<Interval> | null;
}

const createCallableTree = (ir: JavaScriptSemanticIr) => {
  const entries = ir.callables
    .map((callable, order): CallableInterval => ({
      callableId: callable.callableId,
      range: callable.location,
      computedKeyRange: callable.computedKeyLocation,
      order,
    }))
    .sort(
      (left, right) =>
        compareJavaScriptSourcePoints(left.range.start, right.range.start) ||
        right.order - left.order,
    );
  return buildSourceIntervalTree(entries, 0, entries.length);
};

export const createSemanticCallableOwnerLookup = (
  ir: JavaScriptSemanticIr,
  nodes: ReadonlyMap<string, JavaScriptSemanticGraphNode>,
): ((
  location: JavaScriptSourceRange | null,
) => JavaScriptSemanticGraphNode | undefined) => {
  let tree: SourceIntervalTree<CallableInterval> | null | undefined;
  const findOwner = (
    current: SourceIntervalTree<CallableInterval> | null,
    location: JavaScriptSourceRange,
  ): JavaScriptSemanticGraphNode | undefined => {
    if (
      current === null ||
      compareJavaScriptSourcePoints(current.minimumStart, location.start) > 0 ||
      compareJavaScriptSourcePoints(current.maximumEnd, location.end) < 0
    )
      return undefined;
    const later = findOwner(current.right, location);
    if (later !== undefined) return later;
    const candidate = current.entry;
    if (
      javascriptSourceRangeContains(candidate.range, location) &&
      (candidate.computedKeyRange === null ||
        !javascriptSourceRangeContains(candidate.computedKeyRange, location))
    ) {
      const node = nodes.get(candidate.callableId);
      if (node !== undefined) return node;
    }
    return findOwner(current.left, location);
  };
  return (location) => {
    if (location === null || nodes.size === 0) return undefined;
    if (tree === undefined) tree = createCallableTree(ir);
    return findOwner(tree, location);
  };
};

const buildSourceIntervalTree = <Interval extends SourceInterval>(
  entries: readonly Interval[],
  start: number,
  end: number,
): SourceIntervalTree<Interval> | null => {
  if (start >= end) return null;
  const middle = Math.floor((start + end) / 2);
  const entry = entries[middle];
  if (entry === undefined) return null;
  const left = buildSourceIntervalTree(entries, start, middle);
  const right = buildSourceIntervalTree(entries, middle + 1, end);
  let minimumEnd = entry.range.end;
  let maximumEnd = entry.range.end;
  for (const child of [left, right]) {
    if (
      child !== null &&
      compareJavaScriptSourcePoints(child.minimumEnd, minimumEnd) < 0
    )
      minimumEnd = child.minimumEnd;
    if (
      child !== null &&
      compareJavaScriptSourcePoints(child.maximumEnd, maximumEnd) > 0
    )
      maximumEnd = child.maximumEnd;
  }
  return {
    entry,
    minimumStart: left?.minimumStart ?? entry.range.start,
    maximumStart: right?.maximumStart ?? entry.range.start,
    minimumEnd,
    maximumEnd,
    left,
    right,
  };
};

export const createSemanticNodeRangeLookup = (
  nodes: readonly JavaScriptSemanticGraphNode[],
): ((range: JavaScriptSourceRange) => JavaScriptSemanticGraphNode[]) => {
  const entries = nodes
    .flatMap((node, order) => {
      const range = node.identity.source_range;
      return range === null ? [] : [{ node, range, order }];
    })
    .sort(
      (left, right) =>
        compareJavaScriptSourcePoints(left.range.start, right.range.start) ||
        left.order - right.order,
    );
  const tree = buildSourceIntervalTree(entries, 0, entries.length);
  return (range) => {
    if (tree === null) return [];
    const pending = [tree];
    const matches: (typeof entries)[number][] = [];
    while (pending.length > 0) {
      const current = pending.pop();
      if (
        current === undefined ||
        compareJavaScriptSourcePoints(current.maximumStart, range.start) < 0 ||
        compareJavaScriptSourcePoints(current.minimumEnd, range.end) > 0
      )
        continue;
      if (javascriptSourceRangeContains(range, current.entry.range))
        matches.push(current.entry);
      if (current.left !== null) pending.push(current.left);
      if (current.right !== null) pending.push(current.right);
    }
    return matches
      .sort((left, right) => left.order - right.order)
      .map(({ node }) => node);
  };
};

export const createSemanticCallSiteLookup = (
  ir: JavaScriptSemanticIr,
  nodes: ReadonlyMap<string, JavaScriptSemanticGraphNode>,
): ((
  range: JavaScriptSourceRange,
) => JavaScriptSemanticGraphNode | undefined) => {
  const identifiers = new Map<string, string>();
  for (const call of ir.callSites) {
    const key = javascriptSourceRangeKey(call.location);
    if (!identifiers.has(key)) identifiers.set(key, call.callSiteId);
  }
  return (range) => {
    const identifier = identifiers.get(javascriptSourceRangeKey(range));
    return identifier === undefined ? undefined : nodes.get(identifier);
  };
};

export const semanticFamilyStatus = (
  family: (typeof JAVASCRIPT_SEMANTIC_RELATION_FAMILIES)[number],
): "partial" | "unsupported" => {
  if (
    ![
      "call-flow",
      "boundary",
      "child-process",
      "closure",
      "configuration",
      "data-flow",
      "event",
      "object-flow",
      "promise-ownership",
      "request",
      "resource-lifecycle",
      "timer",
    ].includes(family)
  )
    return "unsupported";
  return "partial";
};
