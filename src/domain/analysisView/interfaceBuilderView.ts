import { completeSummaryView, selectedReportView } from "./analysisViewBase.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { analysisViewPageFields } from "./analysisViewPageFields.js";
import { countValues } from "../valueCounts.js";
import { sortedCountEntries } from "./analysisViewCounts.js";
import { z } from "zod";
import type { AnalysisError } from "../analysisErrorBase.js";
import {
  invalidAnalysisViewSubject,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import { uniqueSorted } from "../canonicalOrdering.js";
import {
  interfaceBuilderAnalysisSchema,
  interfaceBuilderDocumentSchema,
} from "../apple/interfaceBuilderGraph.js";
import {
  nativeInvestigationCoverageSchema,
  nativeInvestigationEdgeSchema,
  nativeInvestigationNodeSchema,
  nativeInvestigationProviderSchema,
} from "../native/nativeInvestigationGraph.js";
import { ok, type Result } from "../result.js";
import { createAnalysisViewResultReader } from "./analysisViewParent.js";
import {
  byteBoundedItemsPageOwner,
  selectByteBoundedViewRows,
} from "./byteBoundedViewRows.js";
import { selectViewRows } from "./selectViewRows.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";
import { evidenceFileTarget, evidenceSubjectDisplay } from "../evidence.js";

const page = analysisViewPageFields("interface-builder");

/** Original decoded rows; graph rows can be narrowed to one decoded document. */
export const interfaceBuilderViewRequestSchema = z.discriminatedUnion(
  "collection",
  [
    z.strictObject({
      ...page,
      collection: z.enum(["nodes", "edges"]),
      document: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Exact documents[].relative_path; selects rows whose evidence names that archive.",
        ),
    }),
    z.strictObject({
      ...page,
      collection: z.enum(["documents", "coverage"]),
    }),
  ],
);

export const interfaceBuilderViewItemsSchema = z.union([
  z.array(interfaceBuilderDocumentSchema),
  z.array(nativeInvestigationNodeSchema),
  z.array(nativeInvestigationEdgeSchema),
  z.array(nativeInvestigationCoverageSchema),
]);

/** The decoder's own truncation, independent of page exhaustion. */
export const interfaceBuilderViewContextSchema = z.strictObject({
  source_truncated: z.boolean(),
});

const countsSchema = z.record(z.string(), z.int().positive());

/** Every decoded document with graph counts; rows and evidence stay retained. */
export const interfaceBuilderSummarySchema = z.strictObject({
  target_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
  provider: nativeInvestigationProviderSchema,
  documents: interfaceBuilderDocumentSchema.array().max(64),
  available_counts: z.strictObject({
    nodes: z.int().nonnegative(),
    edges: z.int().nonnegative(),
    coverage: z.int().nonnegative(),
  }),
  node_kinds: countsSchema,
  edge_relations: countsSchema,
  coverage_statuses: countsSchema,
  truncated: z.boolean(),
  limitation_count: z.int().nonnegative(),
});

const tally = (values: readonly string[]): Record<string, number> =>
  Object.fromEntries(sortedCountEntries(countValues(values)));

type InterfaceBuilderReport = z.output<typeof interfaceBuilderAnalysisSchema>;
const readReport = createAnalysisViewResultReader(
  interfaceBuilderAnalysisSchema,
);

/** Admit a well-formed report bound to its recorded target, if one exists. */
const parseInterfaceBuilderReport = (
  parent: AnalysisViewParent,
): Result<InterfaceBuilderReport, AnalysisError> => {
  const parsed = readReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const subject = evidenceFileTarget(parent);
  if (
    report.graph.target_sha256 !== report.target_sha256 ||
    (subject !== undefined && subject.sha256 !== report.target_sha256)
  )
    return invalidAnalysisViewSubject(
      "Interface Builder parent Evidence subject and graph must identify the report's target SHA-256.",
    );
  return parsed;
};

/** Every decoded document with graph tallies; rows stay in the retained parent. */
const summarizeInterfaceBuilder = (
  report: InterfaceBuilderReport,
  limitationCount: number,
) => {
  const { graph } = report;
  const counts = {
    nodes: graph.nodes.length,
    edges: graph.edges.length,
    coverage: graph.coverage.length,
  };
  const total =
    report.documents.length + counts.nodes + counts.edges + counts.coverage;
  return {
    summary: interfaceBuilderSummarySchema.parse({
      target_sha256: report.target_sha256,
      provider: graph.provider,
      documents: report.documents,
      available_counts: counts,
      node_kinds: tally(graph.nodes.map((node) => node.kind)),
      edge_relations: tally(graph.edges.map((edge) => edge.relation)),
      coverage_statuses: tally(graph.coverage.map((row) => row.status)),
      truncated: graph.truncated,
      limitation_count: limitationCount,
    }),
    total,
  };
};

/** Project retained decode_interface_builder Evidence without reopening archives. */
export const projectInterfaceBuilderView = (
  parent: AnalysisViewParent,
  admitted: AdmittedView,
) => {
  const view = ownedView<
    SummaryAnalysisView | z.output<typeof interfaceBuilderViewRequestSchema>
  >(admitted, "summary", "interface-builder");
  if (view === undefined)
    return invalidAnalysisView(
      "Interface Builder decoding supports summary and interface-builder views.",
    );
  const parsed = parseInterfaceBuilderReport(parent);
  if (!parsed.ok) return parsed;
  const report = parsed.value;
  const { graph } = report;
  const limitations = uniqueSorted([
    ...parent.limitations,
    ...report.limitations,
  ]);
  const shared = {
    ...viewParentIdentity(parent, "decode_interface_builder"),
    artifact: {
      path:
        evidenceSubjectDisplay(parent)?.local_path ??
        report.resource_root?.canonical_path ??
        "",
      sha256: report.target_sha256,
    },
    ...(report.resource_root === undefined
      ? {}
      : { resource_root: report.resource_root }),
    limitations,
    unknowns: [
      "Rows describe recognized archive objects and connections only; unrecognized classes, fields and runtime-created UI remain unknown.",
      ...(graph.truncated
        ? [
            "The decoded graph is incomplete (see coverage and limitations for the cause); page exhaustion does not establish absence of undecoded objects or connections.",
          ]
        : []),
    ],
  };
  if (view.kind === "summary") {
    const { summary, total } = summarizeInterfaceBuilder(
      report,
      limitations.length,
    );
    return completeSummaryView(shared, view, summary, total);
  }
  const document =
    view.collection === "nodes" || view.collection === "edges"
      ? view.document
      : undefined;
  if (
    document !== undefined &&
    !report.documents.some((row) => row.relative_path === document)
  )
    return invalidAnalysisView(
      "Select an exact documents[].relative_path from this decoded report.",
      "document",
    );
  const matches =
    document === undefined
      ? undefined
      : (row: InterfaceBuilderReport["graph"]["nodes" | "edges"][number]) =>
          row.evidence.some((evidence) => evidence.artifact_path === document);
  const details = { source_truncated: graph.truncated };
  const pageOwner = byteBoundedItemsPageOwner(
    shared.parent_evidence_id,
    `Interface Builder ${view.collection}`,
    { ...shared, kind: view.kind, view, ...details },
  );
  const select = <Row>(rows: readonly Row[], match?: (row: Row) => boolean) => {
    const project = (row: Row) => row;
    const selected = selectByteBoundedViewRows(
      rows,
      view,
      { matches: match, project },
      pageOwner,
    );
    return selected.ok
      ? selected.value
      : selectViewRows(rows, { ...view, limit: 1 }, match, project);
  };
  const selected =
    view.collection === "nodes"
      ? select(graph.nodes, matches)
      : view.collection === "edges"
        ? select(graph.edges, matches)
        : view.collection === "documents"
          ? select(report.documents)
          : select(graph.coverage);
  return selectedReportView(shared, view, details, selected);
};
