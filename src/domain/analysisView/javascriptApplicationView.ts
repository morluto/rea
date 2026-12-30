import { JAVASCRIPT_APPLICATION_OPERATION } from "./retainedViewOperations.js";
import { viewParentIdentity } from "./viewParentIdentity.js";
import { addToMapSet } from "../addToMapSet.js";
import { appendToMapList } from "../appendToMapList.js";
import { isImmutableJsonSnapshot } from "../immutableJson.js";
import { isJavaScriptModuleUnit } from "../javascript/javascriptModuleUnits.js";
import {
  analysisViewInputError,
  invalidAnalysisView,
} from "./analysisViewErrors.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import { jsonObjectSchema, type JsonValue } from "../jsonValue.js";
import type { JavaScriptApplicationAnalysisResult } from "../javascript/javascriptApplicationAnalysis.js";
import type { ApplicationNode } from "../javascript/javascriptApplicationGraphSchemas.js";
import { err, ok, type Result } from "../result.js";
import { z } from "zod";
import type { JavaScriptModuleReference } from "./javascriptModuleReferences.js";
import {
  javascriptFactBasis,
  javascriptModuleReferencesRequestSchema,
} from "./javascriptModuleReferences.js";
import {
  javascriptApplicationSourceCoverageSteps,
  javascriptStaticSourceCoverageSummarySteps,
  type JavaScriptApplicationSourceCoverage,
} from "./javascriptApplicationCoverage.js";
import { PLACEHOLDER_COVERAGE } from "./byteBoundedViewRows.js";
import { createRowByteBudget } from "./analysisViewPageBudget.js";
import {
  projectJavaScriptFactGroupSteps,
  projectJavaScriptFactSteps,
  javascriptFactGroupsViewRequestSchema,
  javascriptFactsViewRequestSchema,
} from "./javascriptFactsView.js";
import {
  selectViewLimitations,
  boundedViewMessages,
  completeWithinViewCoverage as completeCoverage,
  pageViewCoverage as pageCoverage,
} from "./analysisViewCoverage.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  ownedView,
  type AdmittedView,
  type ItemAnalysisView,
  type PageAnalysisView,
  type SummaryAnalysisView,
} from "./analysisViewShape.js";

function* javascriptModulePaths(
  node: ApplicationNode,
  checkpoint: () => boolean,
): Generator<undefined, readonly string[]> {
  if (node.identity.strategy === "canonical-path") return [node.identity.path];
  if (node.identity.strategy === "source-map-original")
    return [node.identity.original_source];
  const paths = new Set<string>();
  for (const observation of node.observations) {
    if (checkpoint()) yield;
    const path = observation.properties.path;
    if (typeof path === "string") {
      paths.add(path);
      continue;
    }
    const location = observation.evidence.location;
    if (location.available && location.value.kind === "artifact-path")
      paths.add(location.value.path);
    if (location.available && location.value.kind === "source-range")
      paths.add(location.value.source);
  }
  return [...paths];
}

interface ModuleEntry {
  readonly node: ApplicationNode & {
    readonly kind: JavaScriptModuleReference["kind"];
  };
  readonly path: string | null;
  readonly paths: readonly string[];
}

function* moduleEntry(
  node: ModuleEntry["node"],
  checkpoint: () => boolean,
): Generator<undefined, ModuleEntry> {
  const paths = yield* javascriptModulePaths(node, checkpoint);
  return { node, path: paths[0] ?? null, paths };
}

function* moduleEntries(
  nodes: readonly ApplicationNode[],
  cooperative: boolean,
): Generator<ModuleEntry | undefined> {
  const checkpoint = moduleScanCheckpoint(cooperative);
  for (const node of nodes) {
    if (checkpoint()) yield;
    if (isJavaScriptModuleUnit(node)) {
      const entry = yield* moduleEntry(node, checkpoint);
      yield entry;
    }
  }
}

const MODULE_SCAN_BATCH_SIZE = 128;

const moduleScanCheckpoint = (cooperative: boolean) => {
  let visited = 0;
  return () => cooperative && ++visited % MODULE_SCAN_BATCH_SIZE === 0;
};

interface ModuleIndex {
  readonly moduleEntries: readonly ModuleEntry[];
  readonly byNodeId: ReadonlyMap<string, ModuleEntry | null>;
  readonly importersOf: (
    targetId: string,
    cooperative: boolean,
  ) => Generator<void, readonly ModuleEntry[]>;
  readonly nodesByPath: ReadonlyMap<string | null, readonly ModuleEntry[]>;
  readonly nodesByKind: ReadonlyMap<
    JavaScriptModuleReference["kind"],
    readonly ModuleEntry[]
  >;
}

const moduleIndexes = new WeakMap<
  JavaScriptApplicationAnalysisResult,
  ModuleIndex
>();

function* indexModuleImporters(
  edges: JavaScriptApplicationAnalysisResult["graph"]["edges"],
  entries: readonly ModuleEntry[],
  cooperative: boolean,
): Generator<void, ReadonlyMap<string, readonly ModuleEntry[]>> {
  const checkpoint = moduleScanCheckpoint(cooperative);
  const targetsBySource = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (checkpoint()) yield;
    if (edge.relation === "imports")
      addToMapSet(targetsBySource, edge.source_node_id, edge.target_node_id);
  }
  const importersByTarget = new Map<string, ModuleEntry[]>();
  // Walk module order rather than edge order, keeping each source-target pair once.
  for (const entry of entries) {
    if (checkpoint()) yield;
    const targets = targetsBySource.get(entry.node.node_id);
    if (targets === undefined) continue;
    for (const target of targets) {
      if (checkpoint()) yield;
      appendToMapList(importersByTarget, target, entry);
    }
  }
  return importersByTarget;
}

function* buildModuleIndex(
  { nodes, edges }: JavaScriptApplicationAnalysisResult["graph"],
  cooperative: boolean,
): Generator<void, ModuleIndex> {
  const checkpoint = moduleScanCheckpoint(cooperative);
  const entries: ModuleEntry[] = [];
  const byNodeId = new Map<string, ModuleEntry | null>();
  const nodesByPath = new Map<string | null, ModuleEntry[]>();
  const nodesByKind = new Map<
    JavaScriptModuleReference["kind"],
    ModuleEntry[]
  >();
  for (const entry of moduleEntries(nodes, cooperative)) {
    if (entry === undefined) {
      yield;
      continue;
    }
    entries.push(entry);
    byNodeId.set(
      entry.node.node_id,
      byNodeId.has(entry.node.node_id) ? null : entry,
    );
    if (entry.paths.length === 0) {
      appendToMapList(nodesByPath, null, entry);
    } else {
      for (const path of entry.paths) {
        if (checkpoint()) yield;
        appendToMapList(nodesByPath, path, entry);
      }
    }
    appendToMapList(nodesByKind, entry.node.kind, entry);
  }
  let importersByTarget:
    | ReadonlyMap<string, readonly ModuleEntry[]>
    | undefined;
  return {
    moduleEntries: entries,
    byNodeId,
    nodesByPath,
    nodesByKind,
    *importersOf(targetId, cooperative) {
      importersByTarget ??= yield* indexModuleImporters(
        edges,
        entries,
        cooperative,
      );
      return importersByTarget.get(targetId) ?? [];
    },
  };
}

function* getModuleIndex(
  analysis: JavaScriptApplicationAnalysisResult,
  cooperative: boolean,
): Generator<void, ModuleIndex | undefined> {
  if (!isImmutableJsonSnapshot(analysis)) return undefined;
  let index = moduleIndexes.get(analysis);
  if (index === undefined) {
    index = yield* buildModuleIndex(analysis.graph, cooperative);
    moduleIndexes.set(analysis, index);
  }
  return index;
}

type ModulePageRequest = {
  readonly offset: number;
  readonly limit: number;
  readonly where?: z.output<
    typeof javascriptModuleReferencesRequestSchema
  >["where"];
};

function* paginateModuleEntries(
  iterable: Iterable<ModuleEntry | undefined>,
  view: ModulePageRequest,
  cooperative: boolean,
  sources?: ReadonlySet<string>,
): Generator<void, { entries: readonly ModuleEntry[]; total: number }> {
  const checkpoint = moduleScanCheckpoint(cooperative);
  const entries: ModuleEntry[] = [];
  let total = 0;
  for (const entry of iterable) {
    if (entry === undefined) {
      yield;
      continue;
    }
    if (checkpoint()) yield;
    if (sources !== undefined && !sources.has(entry.node.node_id)) continue;
    if (view.where?.kind !== undefined && entry.node.kind !== view.where.kind)
      continue;
    const selectedPath = view.where?.path;
    if (
      selectedPath !== undefined &&
      (selectedPath === null
        ? entry.path !== null
        : !entry.paths.includes(selectedPath))
    )
      continue;
    if (total >= view.offset && entries.length < view.limit)
      entries.push(
        selectedPath !== undefined && selectedPath !== null
          ? { ...entry, path: selectedPath }
          : entry,
      );
    total += 1;
  }
  return { entries, total };
}

function* modulePage(
  analysis: JavaScriptApplicationAnalysisResult,
  view: ModulePageRequest,
  cooperative: boolean,
): Generator<void, { entries: readonly ModuleEntry[]; total: number }> {
  const index = yield* getModuleIndex(analysis, cooperative);
  const target = view.where?.imports_node_id;
  if (target !== undefined) {
    if (index !== undefined) {
      const importers = yield* index.importersOf(target, cooperative);
      return yield* paginateModuleEntries(importers, view, cooperative);
    }
    // Mutable inputs need a fresh scan; retained direct edges alone count.
    const checkpoint = moduleScanCheckpoint(cooperative);
    const sources = new Set<string>();
    for (const edge of analysis.graph.edges) {
      if (checkpoint()) yield;
      if (edge.relation === "imports" && edge.target_node_id === target)
        sources.add(edge.source_node_id);
    }
    return yield* paginateModuleEntries(
      moduleEntries(analysis.graph.nodes, cooperative),
      view,
      cooperative,
      sources,
    );
  }
  if (index === undefined)
    return yield* paginateModuleEntries(
      moduleEntries(analysis.graph.nodes, cooperative),
      view,
      cooperative,
    );
  const selectedKind = view.where?.kind;
  const selectedPath = view.where?.path;
  const candidates =
    selectedPath !== undefined
      ? (index.nodesByPath.get(selectedPath) ?? [])
      : selectedKind === undefined
        ? index.moduleEntries
        : (index.nodesByKind.get(selectedKind) ?? []);
  if (selectedPath !== undefined && selectedKind !== undefined)
    return yield* paginateModuleEntries(candidates, view, cooperative);

  const entries = candidates.slice(view.offset, view.offset + view.limit);
  return {
    entries:
      selectedPath == null
        ? entries
        : entries.map((entry) => ({ ...entry, path: selectedPath })),
    total: candidates.length,
  };
}

const exportNames = (node: ApplicationNode): readonly string[] => {
  const names = new Set<string>();
  for (const observation of node.observations) {
    const value =
      observation.properties.export_names ?? observation.properties.exports;
    if (!Array.isArray(value)) continue;
    for (const entry of value) if (typeof entry === "string") names.add(entry);
  }
  return [...names];
};

const nodeHashes = (node: ApplicationNode): readonly string[] => {
  const hashes = new Set<string>();
  const { identity } = node;
  if (identity.strategy === "content-digest") hashes.add(identity.sha256);
  if (identity.strategy === "canonical-path")
    hashes.add(identity.artifact_sha256);
  if (identity.strategy === "source-map-original") {
    hashes.add(identity.source_map_sha256);
    if (identity.source_sha256 !== null) hashes.add(identity.source_sha256);
  }
  for (const observation of node.observations) {
    for (const key of [
      "sha256",
      "container_sha256",
      "entry_sha256",
      "source_sha256",
    ] as const) {
      const value = observation.properties[key];
      if (typeof value === "string" && /^[a-f0-9]{64}$/u.test(value))
        hashes.add(value);
    }
  }
  return [...hashes];
};

const sourceRanges = (node: ApplicationNode): readonly JsonValue[] =>
  node.observations.flatMap((observation) => {
    const location = observation.evidence.location;
    return location.available && location.value.kind === "source-range"
      ? [location.value]
      : [];
  });

const moduleItem = (node: ApplicationNode, path: string | null): JsonValue => ({
  node_id: node.node_id,
  kind: node.kind,
  path,
  identity: node.identity,
  hashes: [...nodeHashes(node)],
  exports: [...exportNames(node)],
  source_ranges: [...sourceRanges(node)],
  observations: node.observations,
});

const moduleReference = ({
  node,
  path,
}: ModuleEntry): JavaScriptModuleReference => {
  let ranges = 0;
  for (const { evidence } of node.observations)
    if (
      evidence.location.available &&
      evidence.location.value.kind === "source-range"
    )
      ranges += 1;
  return {
    node_id: node.node_id,
    kind: node.kind,
    path,
    identity: node.identity,
    retained_source_range_count: ranges,
    basis: javascriptFactBasis(
      node.observations.map(({ evidence }) => evidence),
    ),
  };
};

const javascriptCoverageUnknowns = (
  coverage: JavaScriptApplicationSourceCoverage,
): readonly string[] => {
  const unknowns: string[] = [];
  if (coverage.application.status !== "complete")
    unknowns.push(`graph.coverage.status is ${coverage.application.status}`);
  if (coverage.semantic.status !== "complete")
    unknowns.push(
      `semantic_graph.coverage.status is ${coverage.semantic.status}`,
    );
  const applicationUnknowns = coverage.application_unknown_count;
  if (applicationUnknowns > 0)
    unknowns.push(
      `${String(applicationUnknowns)} application graph unknowns remain in the parent Evidence.`,
    );
  if (coverage.semantic_unknown_count > 0)
    unknowns.push(
      `${String(coverage.semantic_unknown_count)} semantic graph unknowns remain in the parent Evidence.`,
    );
  return unknowns;
};

const parentFields = (
  parent: AnalysisViewParent,
  analysis: JavaScriptApplicationAnalysisResult,
  sourceCoverage: JavaScriptApplicationSourceCoverage,
) => {
  const limitations = selectViewLimitations(parent, [
    analysis.limitations,
    analysis.graph.limitations,
    analysis.semantic_graph.limitations,
  ]);
  return {
    limitationCount: limitations.count,
    fields: {
      ...viewParentIdentity(parent, JAVASCRIPT_APPLICATION_OPERATION),
      artifact: {
        path: analysis.input_path,
        sha256: analysis.root_artifact_sha256,
      },
      limitations: limitations.messages,
      unknowns: boundedViewMessages(
        javascriptCoverageUnknowns(sourceCoverage),
        parent.evidenceId,
        "unknowns",
      ),
    },
  };
};

function* findSingleNodeById(
  nodes: readonly ApplicationNode[],
  nodeId: string,
  cooperative: boolean,
): Generator<void, ModuleEntry | undefined> {
  const checkpoint = moduleScanCheckpoint(cooperative);
  let matched: ModuleEntry["node"] | undefined;
  for (const node of nodes) {
    if (checkpoint()) yield;
    if (!isJavaScriptModuleUnit(node) || node.node_id !== nodeId) continue;
    if (matched !== undefined) return undefined;
    matched = node;
  }
  return matched === undefined
    ? undefined
    : yield* moduleEntry(matched, checkpoint);
}

function* selectModule(
  analysis: JavaScriptApplicationAnalysisResult,
  selector: ItemAnalysisView["selector"],
  cooperative: boolean,
): Generator<void, Result<ModuleEntry, AnalysisError>> {
  const index = yield* getModuleIndex(analysis, cooperative);
  if ("node_id" in selector) {
    const selected =
      index !== undefined
        ? index.byNodeId.get(selector.node_id)
        : yield* findSingleNodeById(
            analysis.graph.nodes,
            selector.node_id,
            cooperative,
          );
    if (selected !== undefined && selected !== null) return ok(selected);
    return invalidAnalysisView(
      `No module has node_id ${JSON.stringify(selector.node_id)}. Page the modules collection to inspect available identities.`,
      "selector",
      "node_id",
    );
  }
  if ("path" in selector) {
    let matches: readonly ModuleEntry[];
    if (index !== undefined) {
      matches = index.nodesByPath.get(selector.path) ?? [];
    } else {
      const matching: ModuleEntry[] = [];
      const checkpoint = moduleScanCheckpoint(cooperative);
      for (const entry of moduleEntries(analysis.graph.nodes, cooperative)) {
        if (entry === undefined) {
          yield;
          continue;
        }
        if (checkpoint()) yield;
        if (
          selector.path === null
            ? entry.path === null
            : entry.paths.includes(selector.path)
        )
          matching.push(entry);
      }
      matches = matching;
    }
    if (matches.length === 1) {
      const selected = matches[0];
      if (selected !== undefined)
        return ok({ ...selected, path: selector.path });
    }
    if (matches.length === 0)
      return invalidAnalysisView(
        `No module has path ${JSON.stringify(selector.path)}. Page the modules collection to inspect exact paths and node_id values.`,
        "selector",
        "path",
      );
    return err(
      analysisViewInputError([
        {
          path: ["view", "selector", "path"],
          reason: "invalid_value",
          message: `Multiple modules have path ${JSON.stringify(selector.path)}; select one by node_id.`,
          expected: matches.map((entry) => ({ node_id: entry.node.node_id })),
        },
      ]),
    );
  }
  return invalidAnalysisView(
    "Module items are selected by exact path or node_id.",
  );
}

const selectBoundedRows = <Source, Row>(
  entries: readonly Source[],
  project: (entry: Source) => Row,
  envelope: JsonValue,
): Row[] => {
  const budget = createRowByteBudget(envelope, "retain");
  const rows: Row[] = [];
  for (const entry of entries) {
    if (!budget.canAdmitMore()) break;
    const row = project(entry);
    if (budget.admit(row as unknown as JsonValue)) rows.push(row);
  }
  return rows;
};

export const projectJavaScriptApplicationView = (
  parent: AnalysisViewParent,
  analysis: JavaScriptApplicationAnalysisResult,
  admitted: AdmittedView,
) => {
  const steps = projectJavaScriptApplicationViewSteps(
    parent,
    analysis,
    admitted,
  );
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export function* projectJavaScriptApplicationViewSteps(
  parent: AnalysisViewParent,
  analysis: JavaScriptApplicationAnalysisResult,
  admitted: AdmittedView,
  cooperative = false,
) {
  const view = ownedView<
    | SummaryAnalysisView
    | ItemAnalysisView
    | PageAnalysisView
    | z.output<typeof javascriptModuleReferencesRequestSchema>
    | z.output<typeof javascriptFactsViewRequestSchema>
    | z.output<typeof javascriptFactGroupsViewRequestSchema>
  >(
    admitted,
    "summary",
    "item",
    "page",
    "javascript",
    "javascript-facts",
    "javascript-fact-groups",
  );
  if (view === undefined)
    return invalidAnalysisView(
      "JavaScript application Evidence supports summary, module item/page, typed module references, selected JavaScript facts or JavaScript fact groups.",
    );
  const coverageCheckpoint = moduleScanCheckpoint(cooperative);
  const sourceCoverage = yield* javascriptApplicationSourceCoverageSteps(
    analysis,
    coverageCheckpoint,
  );
  const { fields: shared, limitationCount } = parentFields(
    parent,
    analysis,
    sourceCoverage,
  );
  const page = <
    View extends { readonly kind: string; readonly offset: number },
    Rows extends readonly unknown[],
  >(
    view: View,
    { rows, total }: { readonly rows: Rows; readonly total: number },
  ) =>
    ok({
      ...shared,
      kind: view.kind as View["kind"],
      view,
      rows,
      source_coverage: sourceCoverage,
      coverage: pageCoverage(view.offset, rows.length, total),
    });
  if (
    view.kind === "javascript-fact-groups" ||
    view.kind === "javascript-facts"
  ) {
    const cacheKey = isImmutableJsonSnapshot(analysis) ? analysis : undefined;
    const envelope = {
      ...shared,
      kind: view.kind,
      view,
      rows: [],
      source_coverage: sourceCoverage,
      coverage: PLACEHOLDER_COVERAGE,
    } as unknown as JsonValue;
    return view.kind === "javascript-fact-groups"
      ? page(
          view,
          yield* projectJavaScriptFactGroupSteps(
            analysis.graph.nodes,
            view,
            cacheKey,
            envelope,
            cooperative,
          ),
        )
      : page(
          view,
          yield* projectJavaScriptFactSteps(
            analysis.graph.nodes,
            view,
            cacheKey,
            envelope,
            cooperative,
          ),
        );
  }
  if (view.kind === "javascript") {
    const { entries, total } = yield* modulePage(analysis, view, cooperative);
    const envelope = {
      ...shared,
      kind: view.kind,
      view,
      rows: [],
      source_coverage: sourceCoverage,
      coverage: PLACEHOLDER_COVERAGE,
    } as unknown as JsonValue;
    return page(view, {
      rows: selectBoundedRows(entries, moduleReference, envelope),
      total,
    });
  }
  if (view.kind === "summary") {
    const cachedIndex = isImmutableJsonSnapshot(analysis)
      ? moduleIndexes.get(analysis)
      : undefined;
    const { moduleCount, staticSources } =
      yield* javascriptStaticSourceCoverageSummarySteps(
        analysis,
        cachedIndex?.moduleEntries.length,
        coverageCheckpoint,
      );
    return ok({
      kind: "summary" as const,
      view,
      summary: {
        input_path: analysis.input_path,
        format: analysis.format,
        root_artifact_sha256: analysis.root_artifact_sha256,
        ...(analysis.source_selection === undefined
          ? {}
          : {
              source_selection: analysis.source_selection,
            }),
        statistics: jsonObjectSchema.parse(analysis.statistics),
        electron: jsonObjectSchema.parse(analysis.summary),
        coverage: jsonObjectSchema.parse({
          static_sources: staticSources,
          application: analysis.graph.coverage,
          semantic: {
            ...analysis.semantic_graph.coverage,
            families: analysis.semantic_graph.coverage.families.map(
              ({ unknown_ids, ...family }) => ({
                ...family,
                unknown_count: unknown_ids.length,
              }),
            ),
          },
          application_unknowns: sourceCoverage.application_unknown_count,
          semantic_unknowns: sourceCoverage.semantic_unknown_count,
        }),
        limitation_count: limitationCount,
      },
      coverage: completeCoverage(moduleCount),
      ...shared,
    });
  }
  if (view.kind === "item") {
    if (view.collection !== "modules")
      return invalidAnalysisView(
        "Section and symbol collections apply to inspect_binary_layout Evidence.",
      );
    const selected = yield* selectModule(analysis, view.selector, cooperative);
    if (!selected.ok) return selected;
    return ok({
      kind: "item" as const,
      view,
      item: moduleItem(selected.value.node, selected.value.path),
      coverage: completeCoverage(1),
      ...shared,
    });
  }
  if (view.kind !== "page" || view.collection !== "modules")
    return invalidAnalysisView(
      "Section and symbol collections apply to inspect_binary_layout Evidence.",
    );
  const { entries, total } = yield* modulePage(analysis, view, cooperative);
  const envelope = {
    kind: "page" as const,
    view,
    items: [],
    coverage: PLACEHOLDER_COVERAGE,
    ...shared,
  } as unknown as JsonValue;
  const items = selectBoundedRows(
    entries,
    ({ node, path }) => ({
      node_id: node.node_id,
      kind: node.kind,
      path,
    }),
    envelope,
  );
  return ok({
    kind: "page" as const,
    view,
    items,
    coverage: pageCoverage(view.offset, items.length, total),
    ...shared,
  });
}
