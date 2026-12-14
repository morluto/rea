import { javascriptSourceRangeKey } from "../../domain/javascript/javascriptSourceCoordinates.js";
import type { z } from "zod";
import type { JavaScriptApplicationGraph } from "../../domain/javascript/javascriptApplicationGraph.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { javascriptDisplayText } from "../../domain/javascript/javascriptAstValues.js";
import {
  createOwnedJavaScriptSemanticGraphNode,
  createOwnedJavaScriptSemanticGraphUnknown,
  createOwnedJavaScriptSemanticGraphRelation,
  JavaScriptSemanticEvidenceContextRegistry,
  rebindJavaScriptSemanticGraphUnknown,
  withJavaScriptSemanticNodeApplicationIds,
} from "../../domain/javascript/javascriptSemanticGraph.js";
import type {
  JavaScriptSemanticGraphNode,
  JavaScriptSemanticGraphRelation,
  JavaScriptSemanticGraphUnknown,
  JavaScriptSemanticUnknownOmission,
  javaScriptSemanticUnknownInputSchema,
} from "../../domain/javascript/javascriptSemanticGraphSchemas.js";
import type { ApplicationGraphEvidence } from "../../domain/javascript/javascriptApplicationEvidenceSchemas.js";
import type { JavaScriptSourceRange } from "../../domain/javascript/javascriptStaticAnalysisTypes.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import type { JavaScriptSemanticFileProjection } from "../../domain/javascript/javascriptSemanticFileProjection.js";
import {
  inferredSemanticEvidence,
  observedSemanticEvidence,
  unavailableSemanticRootEvidence,
} from "./JavaScriptSemanticGraphEvidence.js";

/** Mutable local projection state hidden from graph callers. */
export interface SemanticGraphProjectionState {
  readonly nodes: Map<string, JavaScriptSemanticGraphNode>;
  readonly nodesByLookupKey: Map<string, JavaScriptSemanticGraphNode>;
  readonly relations: Map<string, JavaScriptSemanticGraphRelation>;
  readonly unknowns: Map<string, JavaScriptSemanticGraphUnknown>;
  readonly unknownEmissionCounts?: Map<string, number>;
  /** Absolute retained unknown count allowed during this file; null outside admission. */
  unknownCapacity: number | null;
  readonly unknownOmissions: Map<string, JavaScriptSemanticUnknownOmission>;
  readonly evidenceContexts: JavaScriptSemanticEvidenceContextRegistry;
  readonly roots: Set<string>;
  /**
   * Remaining node budget for the file currently being projected.
   *
   * The projection emits one node per AST expression, call site, binding and
   * property slot, which is unbounded in file size: one bundled vendor library
   * measured 135,286 nodes on its own. `null` means unbounded; a number is the
   * number of nodes this file may still add. Exhausting it stops node creation
   * for that file and is reported through the graph's `coverage` fields.
   */
  fileNodeBudget?: number | null;
  /**
   * Whether the file currently being projected lost any nodes to its budget.
   *
   * A file that exactly fills its share ends with a zero budget without
   * dropping anything, so callers must consult this flag rather than the
   * remaining budget to decide whether coverage is truncated.
   */
  fileNodesDropped?: boolean;
}

/** Input for one exact artifact-version semantic node. */
export interface SemanticNodeConstructionInput {
  readonly kind: JavaScriptSemanticGraphNode["kind"];
  readonly roleKey: string;
  readonly location: JavaScriptSourceRange | null;
  readonly label: string | null;
  readonly functionNodeId: string | null;
  readonly properties?: Readonly<Record<string, JsonValue>>;
  /** Evidence for inferred semantic identities; defaults to exact syntax. */
  readonly evidence?: ApplicationGraphEvidence;
}

/** Input for one directed static semantic relationship. */
export interface SemanticRelationConstructionInput {
  readonly source: JavaScriptSemanticGraphNode | undefined | null;
  readonly target: JavaScriptSemanticGraphNode | undefined | null;
  readonly relation: JavaScriptSemanticGraphRelation["relation"];
  readonly resolution?: JavaScriptSemanticGraphRelation["resolution"];
  readonly evidence?: ApplicationGraphEvidence;
  readonly properties?: Readonly<Record<string, JsonValue>>;
}

/** Create empty projection state; application-node links are bound at finish. */
export const createSemanticGraphProjectionState =
  (): SemanticGraphProjectionState => ({
    nodes: new Map(),
    nodesByLookupKey: new Map(),
    relations: new Map(),
    unknowns: new Map(),
    unknownCapacity: null,
    unknownOmissions: new Map(),
    evidenceContexts: new JavaScriptSemanticEvidenceContextRegistry(),
    roots: new Set(),
  });

/** Bind retained semantic identities after all application observations exist. */
export const bindSemanticGraphApplicationNodes = (
  state: SemanticGraphProjectionState,
  applicationGraph: Pick<JavaScriptApplicationGraph, "nodes">,
): void => {
  const applicationNodeIdsByLocation = indexApplicationNodes(
    applicationGraph.nodes,
  );
  for (const [identifier, node] of state.nodes) {
    const matched = applicationNodeIdsByLocation.get(
      applicationLocationKey(
        node.identity.artifact_sha256,
        node.identity.module_path,
        node.identity.source_range,
      ),
    );
    if (matched === undefined && node.application_node_ids.length === 0)
      continue;
    const updated = withJavaScriptSemanticNodeApplicationIds(
      node,
      matched ?? [],
    );
    if (updated !== node) {
      state.nodes.set(identifier, updated);
      state.nodesByLookupKey.set(
        semanticNodeIdentityLookupKey(updated),
        updated,
      );
    }
  }
};

/** Construct one canonical semantic node backed by an exact artifact file. */
export const constructSemanticGraphNode = (
  file: JavaScriptArtifactFile,
  input: SemanticNodeConstructionInput,
  state: SemanticGraphProjectionState,
): JavaScriptSemanticGraphNode =>
  createOwnedJavaScriptSemanticGraphNode(
    {
      kind: input.kind,
      identity: {
        artifact_sha256: file.sha256,
        module_path: file.path,
        source_range: input.location,
        role_key: input.roleKey,
      },
      function_node_id: input.functionNodeId,
      application_node_ids: [],
      label: input.label === null ? null : javascriptDisplayText(input.label),
      properties: input.properties ?? {},
      evidence:
        input.evidence ?? observedSemanticEvidence(file, input.location),
    },
    state.evidenceContexts,
  );

const semanticNodeLookupKey = (
  kind: JavaScriptSemanticGraphNode["kind"],
  artifactSha256: string,
  modulePath: string,
  sourceRange: JavaScriptSourceRange | null,
  roleKey: string,
): string =>
  `${kind}:${artifactSha256}:${String(modulePath.length)}:${modulePath}:${sourceRange === null ? "-" : javascriptSourceRangeKey(sourceRange)}:${roleKey}`;

export const semanticNodeIdentityLookupKey = (
  node: Pick<JavaScriptSemanticGraphNode, "kind" | "identity">,
): string =>
  semanticNodeLookupKey(
    node.kind,
    node.identity.artifact_sha256,
    node.identity.module_path,
    node.identity.source_range,
    node.identity.role_key,
  );

/** Reuse retained identities and reject exhausted budgets before allocation. */
export const retainSemanticGraphNode = (
  state: SemanticGraphProjectionState,
  file: JavaScriptArtifactFile,
  input: SemanticNodeConstructionInput,
): JavaScriptSemanticGraphNode | null => {
  const lookupKey = semanticNodeLookupKey(
    input.kind,
    file.sha256,
    file.path,
    input.location,
    input.roleKey,
  );
  const existing = state.nodesByLookupKey.get(lookupKey);
  if (existing !== undefined) return existing;
  if (typeof state.fileNodeBudget === "number" && state.fileNodeBudget <= 0) {
    state.fileNodesDropped = true;
    return null;
  }
  return addSemanticGraphNode(
    state,
    constructSemanticGraphNode(file, input, state),
    lookupKey,
  );
};

/** Index each retained operation node by its canonical role key. */
export const indexRetainedSemanticNodes = <Operation>(
  operations: readonly Operation[],
  retain: (operation: Operation) => JavaScriptSemanticGraphNode | null,
): Map<string, JavaScriptSemanticGraphNode> => {
  const nodes = new Map<string, JavaScriptSemanticGraphNode>();
  for (const operation of operations) {
    const node = retain(operation);
    if (node !== null) nodes.set(node.identity.role_key, node);
  }
  return nodes;
};

/** Retain one canonical semantic node. */
const addSemanticGraphNode = (
  state: SemanticGraphProjectionState,
  node: JavaScriptSemanticGraphNode,
  knownLookupKey?: string,
): JavaScriptSemanticGraphNode | null => {
  const existing = state.nodes.get(node.node_id);
  if (existing !== undefined) return existing;
  const budget = state.fileNodeBudget;
  if (typeof budget === "number") {
    if (budget <= 0) {
      state.fileNodesDropped = true;
      return null;
    }
    state.fileNodeBudget = budget - 1;
  }
  state.nodes.set(node.node_id, node);
  state.nodesByLookupKey.set(
    knownLookupKey ?? semanticNodeIdentityLookupKey(node),
    node,
  );
  return node;
};

/** Retain one non-self semantic relationship. */
export const addSemanticGraphRelation = (
  state: SemanticGraphProjectionState,
  input: SemanticRelationConstructionInput,
): void => {
  if (
    input.source === undefined ||
    input.source === null ||
    input.target === undefined ||
    input.target === null ||
    input.source.node_id === input.target.node_id
  )
    return;
  const value = createOwnedJavaScriptSemanticGraphRelation(
    {
      source_node_id: input.source.node_id,
      target_node_id: input.target.node_id,
      relation: input.relation,
      resolution: input.resolution ?? "candidate",
      properties: input.properties ?? {},
      evidence:
        input.evidence ??
        inferredSemanticEvidence(
          state.evidenceContexts.resolve(input.source.evidence),
        ),
    },
    state.evidenceContexts,
  );
  if (state.relations.has(value.relation_id)) return;
  state.relations.set(value.relation_id, value);
};

/** Aggregate examined omissions without retaining unbounded discarded identities. */
export const recordSemanticUnknownOmission = (
  omissions: Map<string, JavaScriptSemanticUnknownOmission>,
  omission: JavaScriptSemanticUnknownOmission,
): void => {
  const key = `${omission.family}:${omission.reason}`;
  const occurrences =
    (omissions.get(key)?.occurrences ?? 0) + omission.occurrences;
  if (!Number.isSafeInteger(occurrences))
    throw new RangeError("Semantic unknown omission count overflow");
  omissions.set(key, { ...omission, occurrences });
};

/** Admit unknown provenance only while its independent retained capacity allows it. */
export const addSemanticGraphUnknown = (
  state: SemanticGraphProjectionState,
  input: Omit<
    z.input<typeof javaScriptSemanticUnknownInputSchema>,
    "relation_kinds" | "candidate_node_ids"
  > & {
    readonly relation_kinds: readonly JavaScriptSemanticGraphRelation["relation"][];
    readonly candidate_node_ids: readonly string[];
  },
): void => {
  if (
    state.unknownCapacity !== null &&
    state.unknowns.size >= state.unknownCapacity
  ) {
    recordSemanticUnknownOmission(state.unknownOmissions, {
      family: input.family,
      reason: input.reason,
      occurrences: 1,
    });
    return;
  }
  const unknown = createOwnedJavaScriptSemanticGraphUnknown(
    input,
    state.evidenceContexts,
  );
  if (state.unknowns.has(unknown.unknown_id)) {
    const counts = state.unknownEmissionCounts;
    if (counts !== undefined)
      counts.set(unknown.unknown_id, (counts.get(unknown.unknown_id) ?? 1) + 1);
    return;
  }
  state.unknowns.set(unknown.unknown_id, unknown);
};

/** Count all emissions of file-local frontiers dropped at the application ceiling. */
export const prepareFittedSemanticUnknowns = (
  nodes: { has(id: string): boolean },
  existingUnknowns: { has(id: string): boolean },
  projection: Pick<
    JavaScriptSemanticFileProjection,
    "unknowns" | "unknownEmissionCounts" | "omittedUnknownOccurrences"
  >,
  capacity: number,
): {
  readonly retained: JavaScriptSemanticGraphUnknown[];
  readonly omissions: JavaScriptSemanticUnknownOmission[];
  readonly emissionCounts: Readonly<Record<string, number>>;
  readonly dropped: boolean;
} => {
  const eligible = new Map<
    string,
    { readonly unknown: JavaScriptSemanticGraphUnknown; occurrences: number }
  >();
  for (const unknown of projection.unknowns) {
    const rebound = rebindJavaScriptSemanticGraphUnknown(unknown, nodes);
    if (existingUnknowns.has(rebound.unknown_id)) continue;
    const occurrences =
      projection.unknownEmissionCounts?.[unknown.unknown_id] ?? 1;
    const existing = eligible.get(rebound.unknown_id);
    const total = occurrences + (existing?.occurrences ?? 0);
    if (!Number.isSafeInteger(total))
      throw new RangeError("Semantic unknown occurrence count overflow");
    if (existing === undefined)
      eligible.set(rebound.unknown_id, {
        unknown: rebound,
        occurrences: total,
      });
    else existing.occurrences = total;
  }
  const retained: JavaScriptSemanticGraphUnknown[] = [];
  const omissions = new Map<string, JavaScriptSemanticUnknownOmission>();
  for (const omission of projection.omittedUnknownOccurrences ?? [])
    recordSemanticUnknownOmission(omissions, omission);
  const emissionCounts: Record<string, number> = {};
  for (const { unknown, occurrences } of eligible.values()) {
    if (retained.length < capacity) {
      retained.push(unknown);
      if (occurrences > 1) emissionCounts[unknown.unknown_id] = occurrences;
    } else {
      recordSemanticUnknownOmission(omissions, {
        family: unknown.family,
        reason: unknown.reason,
        occurrences,
      });
    }
  }
  return {
    retained,
    omissions: [...omissions.values()],
    emissionCounts,
    dropped: retained.length < eligible.size,
  };
};

/** Add a truthful root when no source file could produce semantic IR. */
export const addSemanticFallbackRoot = (
  rootArtifactSha256: string,
  state: SemanticGraphProjectionState,
): void => {
  const node = addSemanticGraphNode(
    state,
    createOwnedJavaScriptSemanticGraphNode(
      {
        kind: "module",
        identity: {
          artifact_sha256: rootArtifactSha256,
          module_path: "unknown-semantic-root",
          source_range: null,
          role_key: "artifact-root",
        },
        function_node_id: null,
        application_node_ids: [],
        label: "unavailable semantic root",
        properties: {},
        evidence: unavailableSemanticRootEvidence(rootArtifactSha256),
      },
      state.evidenceContexts,
    ),
  );
  if (node !== null) state.roots.add(node.node_id);
};

const indexApplicationNodes = (
  nodes: JavaScriptApplicationGraph["nodes"],
): ReadonlyMap<string, readonly string[]> => {
  const identifiers = new Map<string, Set<string>>();
  for (const node of nodes) {
    for (const observation of node.observations) {
      const { artifact, location } = observation.evidence;
      if (!artifact.available || !location.available) continue;
      if (location.value.kind === "artifact-path") {
        addApplicationNodeIdentifier(
          identifiers,
          applicationLocationKey(artifact.sha256, location.value.path, null),
          node.node_id,
        );
      }
      if (location.value.kind === "source-range") {
        addApplicationNodeIdentifier(
          identifiers,
          applicationLocationKey(artifact.sha256, location.value.source, {
            start: location.value.start,
            end: location.value.end,
          }),
          node.node_id,
        );
      }
    }
  }
  const indexed = new Map(
    [...identifiers].map(([key, values]) => {
      const sorted = [...values].sort();
      return [key, sorted];
    }),
  );
  return indexed;
};

const addApplicationNodeIdentifier = (
  identifiers: Map<string, Set<string>>,
  key: string,
  nodeId: string,
): void => {
  const values = identifiers.get(key) ?? new Set<string>();
  values.add(nodeId);
  identifiers.set(key, values);
};

const applicationLocationKey = (
  artifactSha256: string,
  path: string,
  range: JavaScriptSourceRange | null,
): string =>
  [
    artifactSha256,
    path,
    range === null ? "artifact-path" : javascriptSourceRangeKey(range),
  ].join("\u0000");
