import { z } from "zod";
import type { JsonValue } from "../jsonValue.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { NativeCallGraph } from "../native/nativeCallGraph.js";
import type { RelationshipCoverage } from "../relationshipCoverage.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { viewPageBytesWithDigest } from "./analysisViewPageBudget.js";
import {
  nativeGraphViewItemsSchema,
  referencedRelationshipCoverageSchema,
} from "./nativeObservationSchemas.js";

type GraphItems = z.output<typeof nativeGraphViewItemsSchema>;
type Coverage = z.output<typeof referencedRelationshipCoverageSchema>;

const canonicalDepth = /^(?:0|[1-9][0-9]*)$/;

const compareGraphLevels = (left: string, right: string): number => {
  const leftNumeric = canonicalDepth.test(left);
  const rightNumeric = canonicalDepth.test(right);
  if (leftNumeric && rightNumeric) {
    if (left.length !== right.length) return left.length - right.length;
    return compareUnicodeCodePoints(left, right);
  }
  if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
  return compareUnicodeCodePoints(left, right);
};
const referenceCoverage = (
  source: RelationshipCoverage,
  intern: (message: string) => number,
): Coverage => {
  const diagnostic =
    source.diagnostics === undefined
      ? {}
      : { diagnostic_ids: source.diagnostics.map(intern) };
  const discovery =
    source.discovery === undefined ? {} : { discovery: source.discovery };
  if (source.status === "complete")
    return { status: "complete", ...diagnostic, ...discovery };
  const directions = { limited_directions: source.limited_directions };
  return source.status === "partial"
    ? {
        status: "partial",
        limitation_ids: source.limitations.map(intern),
        ...directions,
        ...diagnostic,
        ...discovery,
      }
    : {
        status: "unknown",
        reason_id: intern(source.reason),
        ...directions,
        ...diagnostic,
        ...discovery,
      };
};

/** Object levels have canonical key order; row identity is (parent, level, source_index). */
export const projectNativeGraphRows = (
  source: NativeCallGraph,
  view: { readonly offset: number; readonly limit: number },
  pageEnvelope?: JsonValue,
): { items: GraphItems; total: number } => {
  const messages: string[] = [];
  const known = new Map<string, number>();
  const intern = (message: string): number => {
    const prior = known.get(message);
    if (prior !== undefined) return prior;
    const id = messages.length;
    messages.push(message);
    known.set(message, id);
    return id;
  };
  let budgetBytes =
    pageEnvelope === undefined
      ? undefined
      : viewPageBytesWithDigest(pageEnvelope);
  let full = false;
  const rows: GraphItems["rows"] = [];
  const rollbackMessages = (savedMessages: number): void => {
    for (let index = messages.length - 1; index >= savedMessages; index -= 1) {
      known.delete(messages[index]!);
    }
    messages.length = savedMessages;
  };
  const tryAdmit = (
    candidate: GraphItems["rows"][number],
    savedMessages: number,
  ): void => {
    if (budgetBytes === undefined) {
      rows.push(candidate);
      return;
    }
    if (full) {
      rollbackMessages(savedMessages);
      return;
    }
    let delta = 0;
    for (let index = savedMessages; index < messages.length; index += 1) {
      const remaining = Math.max(
        0,
        ANALYSIS_VIEW_PAGE_BYTES - budgetBytes - delta,
      );
      delta +=
        Number(index > 0) + jsonValueByteLength(messages[index]!, remaining);
      if (budgetBytes + delta > ANALYSIS_VIEW_PAGE_BYTES) break;
    }
    if (budgetBytes + delta <= ANALYSIS_VIEW_PAGE_BYTES) {
      const remaining = Math.max(
        0,
        ANALYSIS_VIEW_PAGE_BYTES - budgetBytes - delta,
      );
      delta +=
        Number(rows.length > 0) +
        jsonValueByteLength(candidate as unknown as JsonValue, remaining);
    }
    if (budgetBytes + delta > ANALYSIS_VIEW_PAGE_BYTES) {
      full = true;
      if (rows.length === 0) {
        rows.push(candidate);
      } else {
        rollbackMessages(savedMessages);
      }
      return;
    }
    budgetBytes += delta;
    rows.push(candidate);
  };
  let total = 0;
  for (const level of Object.keys(source.graph).sort(compareGraphLevels)) {
    const nodes = source.graph[level]!;
    if (nodes.length === 0) {
      if (total >= view.offset && rows.length < view.limit && !full)
        tryAdmit(
          { level, source_index: null, status: "empty-level" },
          messages.length,
        );
      total++;
      continue;
    }
    if (
      !full &&
      rows.length < view.limit &&
      total + nodes.length > view.offset
    ) {
      const begin = Math.max(0, view.offset - total);
      const end = Math.min(
        nodes.length,
        begin + Math.max(0, view.limit - rows.length),
      );
      for (let index = begin; index < end && !full; index++) {
        const node = nodes[index]!;
        const savedMessages = messages.length;
        const candidate: GraphItems["rows"][number] =
          node.status === "error"
            ? { level, source_index: index, ...node }
            : {
                level,
                source_index: index,
                address: node.address,
                status: node.status,
                calls: node.calls,
                relationship_coverage: referenceCoverage(
                  node.relationship_coverage,
                  intern,
                ),
                ...(node.limitations === undefined
                  ? {}
                  : { limitation_ids: node.limitations.map(intern) }),
              };
        tryAdmit(candidate, savedMessages);
      }
    }
    total += nodes.length;
  }
  return { items: { type: "graph-nodes", messages, rows }, total };
};
