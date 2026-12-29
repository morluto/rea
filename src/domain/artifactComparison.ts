import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import { z } from "zod";

import type {
  ArtifactInventoryResult,
  ArtifactNode,
  ArtifactOccurrence,
} from "./artifactGraph.js";
import { evidenceSchema } from "./evidence.js";
import {
  hasCompleteInventoryCoverage,
  parseArtifactInventoryEvidence,
  type InventorySet,
} from "./artifactInventoryEvidence.js";
import { prefixedDigestSchema } from "./../domain/digests.js";
import { canonicalJson } from "./comparisonSemantics.js";

const evidenceIdSchema = prefixedDigestSchema("ev");
const comparisonStatusSchema = z.enum([
  "unchanged",
  "added",
  "removed",
  "changed",
  "truncated",
  "unknown",
  "contradiction",
]);
const changeKindSchema = z.enum([
  "added",
  "removed",
  "changed",
  "unknown",
  "contradiction",
]);
const comparisonDimensionSchema = z.enum([
  "content",
  "kind",
  "format",
  "size",
  "executable",
  "relations",
  "metadata",
  "availability",
  "integrity",
]);
/** Strict Evidence-backed input for deterministic artifact comparison. */
export const artifactComparisonInputSchema = z.strictObject({
  left: evidenceSchema,
  right: evidenceSchema,
});

/** One path-classified artifact change with citations to both observations. */
const artifactChangeSchema = z.object({
  classification: changeKindSchema,
  logical_path: z.string().min(1),
  dimensions: z.array(comparisonDimensionSchema).min(1),
  left_occurrence_id: z
    .string()
    .regex(/^occ_[a-f0-9]{64}$/u)
    .nullable(),
  right_occurrence_id: z
    .string()
    .regex(/^occ_[a-f0-9]{64}$/u)
    .nullable(),
  left_artifact_id: z
    .string()
    .regex(/^art_[a-f0-9]{64}$/u)
    .nullable(),
  right_artifact_id: z
    .string()
    .regex(/^art_[a-f0-9]{64}$/u)
    .nullable(),
  left_executable: z.boolean().nullable().optional(),
  right_executable: z.boolean().nullable().optional(),
  evidence_links: z.array(evidenceIdSchema).min(2),
});

/** Deterministic artifact comparison with every change returned inline. */
export const artifactComparisonResultSchema = z.object({
  status: comparisonStatusSchema,
  left_manifest_id: prefixedDigestSchema("agm"),
  right_manifest_id: prefixedDigestSchema("agm"),
  summary: z.object({
    unchanged: z.number().int().min(0),
    added: z.number().int().min(0),
    removed: z.number().int().min(0),
    changed: z.number().int().min(0),
    unknown: z.number().int().min(0),
    contradiction: z.number().int().min(0).default(0),
  }),
  changes: z.array(artifactChangeSchema),
  limitations: z.array(z.string()),
});

export type ArtifactComparisonResult = z.infer<
  typeof artifactComparisonResultSchema
>;
type ArtifactChange = z.infer<typeof artifactChangeSchema>;

/** Compare complete inventory evidence without treating missing evidence as equality. */
export const compareArtifacts = (
  leftEvidence: unknown,
  rightEvidence: unknown,
): ArtifactComparisonResult => {
  const left = parseArtifactInventoryEvidence(leftEvidence);
  const right = parseArtifactInventoryEvidence(rightEvidence);
  const leftComplete = left.inventory.complete;
  const rightComplete = right.inventory.complete;
  const sameScope =
    left.inventory.coverage.scope === right.inventory.coverage.scope;
  const rootCoverageComplete =
    sameScope &&
    left.inventory.complete &&
    right.inventory.complete &&
    left.inventory.coverage.status === "complete" &&
    right.inventory.coverage.status === "complete";
  const entryCoverageComplete =
    rootCoverageComplete &&
    left.inventory.coverage.scope === "container-entries";
  const leftCovered =
    sameScope &&
    hasCompleteInventoryCoverage(left.inventory, left.inventory.coverage.scope);
  const rightCovered =
    sameScope &&
    hasCompleteInventoryCoverage(
      right.inventory,
      right.inventory.coverage.scope,
    );
  const fullyCovered =
    leftCovered &&
    rightCovered &&
    (entryCoverageComplete ||
      (rootCoverageComplete &&
        left.inventory.manifest.occurrence_count === 1 &&
        right.inventory.manifest.occurrence_count === 1));
  const leftOccurrencesByPath = occurrencesByPath(left.inventory.occurrences);
  const rightOccurrencesByPath = occurrencesByPath(right.inventory.occurrences);
  const comparison = compareOccurrences(
    left.inventory,
    right.inventory,
    leftOccurrencesByPath,
    rightOccurrencesByPath,
    [
      ...left.evidence.map(({ evidence_id: id }) => id),
      ...right.evidence.map(({ evidence_id: id }) => id),
    ],
    { root: rootCoverageComplete, entries: entryCoverageComplete },
  );
  const changes = comparison.changes;
  const limitations = [
    ...left.inventory.limitations.map((item) => `Left: ${item}`),
    ...right.inventory.limitations.map((item) => `Right: ${item}`),
    ...(leftComplete ? [] : ["Left artifact inventory is incomplete."]),
    ...(rightComplete ? [] : ["Right artifact inventory is incomplete."]),
    ...(sameScope ? [] : ["Artifact inventory scopes differ."]),
    ...(sameScope &&
    left.inventory.coverage.scope === "root" &&
    (left.inventory.manifest.occurrence_count > 1 ||
      right.inventory.manifest.occurrence_count > 1)
      ? ["Container entry coverage is unavailable for child paths."]
      : []),
    ...(left.inventory.coverage.status === "complete"
      ? []
      : ["Left artifact inventory traversal coverage is unknown."]),
    ...(right.inventory.coverage.status === "complete"
      ? []
      : ["Right artifact inventory traversal coverage is unknown."]),
    ...(comparison.hasAmbiguousDuplicatePaths
      ? [
          "Duplicate logical paths cannot be paired across inventories; comparisons for those paths are unknown.",
        ]
      : []),
  ];
  applyRootHashChange(left.inventory, right.inventory, changes, [
    ...left.evidence.map(({ evidence_id: id }) => id),
    ...right.evidence.map(({ evidence_id: id }) => id),
  ]);
  const summary = summarize(
    left.inventory,
    right.inventory,
    changes,
    fullyCovered,
  );
  return artifactComparisonResultSchema.parse({
    status:
      !leftComplete || !rightComplete
        ? "truncated"
        : changes.some(
              ({ classification }) => classification === "contradiction",
            )
          ? "contradiction"
          : !fullyCovered
            ? "unknown"
            : changes.some(({ classification }) => classification === "unknown")
              ? "unknown"
              : changes.length === 0
                ? "unchanged"
                : "changed",
    left_manifest_id: left.inventory.manifest.manifest_id,
    right_manifest_id: right.inventory.manifest.manifest_id,
    summary,
    changes,
    limitations: [...new Set(limitations)].sort(compareUnicodeCodePoints),
  });
};

const compareOccurrences = (
  left: InventorySet,
  right: InventorySet,
  leftByPath: ReadonlyMap<string, ArtifactOccurrence[]>,
  rightByPath: ReadonlyMap<string, ArtifactOccurrence[]>,
  evidenceLinks: readonly string[],
  coverage: { readonly root: boolean; readonly entries: boolean },
): {
  readonly changes: ArtifactChange[];
  readonly hasAmbiguousDuplicatePaths: boolean;
} => {
  const leftNodes = new Map(left.nodes.map((item) => [item.artifact_id, item]));
  const rightNodes = new Map(
    right.nodes.map((item) => [item.artifact_id, item]),
  );
  const leftRelations = relationsByPath(left);
  const rightRelations = relationsByPath(right);
  const paths = [
    ...new Set([...leftByPath.keys(), ...rightByPath.keys()]),
  ].sort(compareUnicodeCodePoints);
  const output: ArtifactChange[] = [];
  let hasAmbiguousDuplicatePaths = false;
  for (const path of paths) {
    const leftMatches = leftByPath.get(path) ?? [];
    const rightMatches = rightByPath.get(path) ?? [];
    if (leftMatches.length > 1 || rightMatches.length > 1) {
      hasAmbiguousDuplicatePaths = true;
      output.push({
        logical_path: path,
        classification: "unknown",
        dimensions: ["availability"],
        left_occurrence_id: null,
        right_occurrence_id: null,
        left_artifact_id: null,
        right_artifact_id: null,
        left_executable: null,
        right_executable: null,
        evidence_links: [...evidenceLinks],
      });
      continue;
    }
    const leftOccurrence = leftMatches[0];
    const rightOccurrence = rightMatches[0];
    const change = classifyPath({
      path,
      leftOccurrence,
      rightOccurrence,
      leftNode: nodeFor(leftOccurrence, leftNodes),
      rightNode: nodeFor(rightOccurrence, rightNodes),
      leftRelations: leftRelations.get(path) ?? [],
      rightRelations: rightRelations.get(path) ?? [],
      rootCovered: coverage.root,
      entriesCovered: coverage.entries,
      evidenceLinks,
    });
    if (change !== null) output.push(change);
  }
  return { changes: output, hasAmbiguousDuplicatePaths };
};

const occurrencesByPath = (
  occurrences: readonly ArtifactOccurrence[],
): ReadonlyMap<string, ArtifactOccurrence[]> => {
  const output = new Map<string, ArtifactOccurrence[]>();
  for (const occurrence of occurrences) {
    const matches = output.get(occurrence.logical_path);
    if (matches === undefined)
      output.set(occurrence.logical_path, [occurrence]);
    else matches.push(occurrence);
  }
  return output;
};

interface ClassifyPathInput {
  readonly path: string;
  readonly leftOccurrence: ArtifactOccurrence | undefined;
  readonly rightOccurrence: ArtifactOccurrence | undefined;
  readonly leftNode: ArtifactNode | undefined;
  readonly rightNode: ArtifactNode | undefined;
  readonly leftRelations: readonly RelationProjection[];
  readonly rightRelations: readonly RelationProjection[];
  readonly rootCovered: boolean;
  readonly entriesCovered: boolean;
  readonly evidenceLinks: readonly string[];
}

const buildArtifactChangeBase = (input: ClassifyPathInput) => ({
  logical_path: input.path,
  left_occurrence_id: input.leftOccurrence?.occurrence_id ?? null,
  right_occurrence_id: input.rightOccurrence?.occurrence_id ?? null,
  left_artifact_id: input.leftOccurrence?.artifact_id ?? null,
  right_artifact_id: input.rightOccurrence?.artifact_id ?? null,
  left_executable: input.leftOccurrence?.executable ?? null,
  right_executable: input.rightOccurrence?.executable ?? null,
  evidence_links: [...input.evidenceLinks],
});

const classifyPresence = (input: ClassifyPathInput): ArtifactChange | null => {
  const covered = input.path === "." ? input.rootCovered : input.entriesCovered;
  if (input.leftOccurrence === undefined)
    return {
      ...buildArtifactChangeBase(input),
      classification: covered ? "added" : "unknown",
      dimensions: [covered ? "content" : "availability"],
    };
  if (input.rightOccurrence === undefined)
    return {
      ...buildArtifactChangeBase(input),
      classification: covered ? "removed" : "unknown",
      dimensions: [covered ? "content" : "availability"],
    };
  return null;
};

const classifyIntegrity = (
  input: ClassifyPathInput,
  base: ReturnType<typeof buildArtifactChangeBase>,
): ArtifactChange | null => {
  if (
    input.leftOccurrence?.hash_status === "mismatched" ||
    input.rightOccurrence?.hash_status === "mismatched"
  )
    return {
      ...base,
      classification: "contradiction",
      dimensions: ["integrity"],
    };
  return null;
};

const classifyAvailability = (
  input: ClassifyPathInput,
  base: ReturnType<typeof buildArtifactChangeBase>,
): ArtifactChange | null => {
  if (
    input.leftOccurrence?.hash_status !== "verified" ||
    input.rightOccurrence?.hash_status !== "verified" ||
    input.leftNode === undefined ||
    input.rightNode === undefined
  )
    return { ...base, classification: "unknown", dimensions: ["availability"] };
  return null;
};

const classifyPath = (input: ClassifyPathInput): ArtifactChange | null => {
  const presence = classifyPresence(input);
  if (presence !== null) return presence;
  const base = buildArtifactChangeBase(input);
  const integrity = classifyIntegrity(input, base);
  if (integrity !== null) return integrity;
  const availability = classifyAvailability(input, base);
  if (availability !== null) return availability;
  const dimensions = changedDimensions(input);
  return dimensions.length === 0
    ? null
    : { ...base, classification: "changed", dimensions };
};

const changedDimensions = (input: {
  readonly leftNode: ArtifactNode | undefined;
  readonly rightNode: ArtifactNode | undefined;
  readonly leftOccurrence: ArtifactOccurrence | undefined;
  readonly rightOccurrence: ArtifactOccurrence | undefined;
  readonly leftRelations: readonly RelationProjection[];
  readonly rightRelations: readonly RelationProjection[];
}): z.infer<typeof comparisonDimensionSchema>[] => {
  const left = input.leftNode;
  const right = input.rightNode;
  if (left === undefined || right === undefined) return ["availability"];
  const checks: readonly [
    z.infer<typeof comparisonDimensionSchema>,
    boolean,
  ][] = [
    ["content", left.sha256 !== right.sha256],
    [
      "kind",
      input.leftOccurrence?.artifact_kind !==
        input.rightOccurrence?.artifact_kind,
    ],
    [
      "format",
      left.format !== right.format ||
        input.leftOccurrence?.artifact_format !==
          input.rightOccurrence?.artifact_format,
    ],
    ["size", left.size !== right.size],
    [
      "executable",
      input.leftOccurrence?.executable !== input.rightOccurrence?.executable,
    ],
    [
      "relations",
      JSON.stringify(input.leftRelations) !==
        JSON.stringify(input.rightRelations),
    ],
    ["metadata", metadataChanged(input, left, right)],
  ];
  return checks
    .filter(([, changed]) => changed)
    .map(([dimension]) => dimension);
};

const metadataChanged = (
  input: {
    readonly leftOccurrence: ArtifactOccurrence | undefined;
    readonly rightOccurrence: ArtifactOccurrence | undefined;
  },
  left: ArtifactNode,
  right: ArtifactNode,
): boolean =>
  left.media_type !== right.media_type ||
  left.architecture !== right.architecture ||
  left.content_state !== right.content_state ||
  input.leftOccurrence?.entry_kind !== input.rightOccurrence?.entry_kind ||
  input.leftOccurrence?.encrypted !== input.rightOccurrence?.encrypted ||
  JSON.stringify(left.limitations) !== JSON.stringify(right.limitations) ||
  JSON.stringify(input.leftOccurrence?.limitations) !==
    JSON.stringify(input.rightOccurrence?.limitations);

const nodeFor = (
  occurrence: ArtifactOccurrence | undefined,
  nodes: ReadonlyMap<string, ArtifactNode>,
): ArtifactNode | undefined =>
  occurrence?.artifact_id === null || occurrence?.artifact_id === undefined
    ? undefined
    : nodes.get(occurrence.artifact_id);

const relationsByPath = (
  inventory: InventorySet,
): ReadonlyMap<string, readonly RelationProjection[]> => {
  const output = new Map<string, RelationProjection[]>();
  const occurrences = new Map(
    inventory.occurrences.map((item) => [item.occurrence_id, item]),
  );
  for (const edge of inventory.edges) {
    const occurrence = occurrences.get(edge.occurrence_id);
    // An incomplete inventory can omit the occurrence that names the child.
    if (occurrence?.artifact_id === null || occurrence === undefined) continue;
    const path = occurrence.logical_path;
    const values = output.get(path);
    const projection: RelationProjection = {
      parent_logical_path:
        occurrence.parent_occurrence_id === null
          ? null
          : (occurrences.get(occurrence.parent_occurrence_id)?.logical_path ??
            null),
      child_artifact_id: occurrence.artifact_id,
      relation: edge.relation,
      logical_path: occurrence.logical_path,
      producer: edge.producer,
    };
    if (values === undefined) output.set(path, [projection]);
    else values.push(projection);
  }
  for (const values of output.values())
    values.sort((left, right) =>
      compareUnicodeCodePoints(canonicalJson(left), canonicalJson(right)),
    );
  return output;
};

interface RelationProjection {
  /** Logical parent is stable across graph-root ID changes. */
  readonly parent_logical_path: string | null;
  readonly child_artifact_id: string;
  readonly relation: ArtifactInventoryResult["edges"][number]["relation"];
  readonly logical_path: string | null;
  /** Producer is semantic provenance; edge ordinal is presentation order. */
  readonly producer: ArtifactInventoryResult["edges"][number]["producer"];
}

const summarize = (
  left: InventorySet,
  right: InventorySet,
  changes: readonly ArtifactChange[],
  covered: boolean,
) => {
  const counts = {
    added: 0,
    removed: 0,
    changed: 0,
    unknown: 0,
    contradiction: 0,
  };
  for (const change of changes) counts[change.classification] += 1;
  // Change rows are keyed by logical path, and one unknown row for a duplicate
  // path stands for every left occurrence on it. Only occurrences on paths
  // without a left-side change are affirmatively unchanged.
  const changedPaths = new Set(
    changes
      .filter(({ classification }) => classification !== "added")
      .map(({ logical_path: path }) => path),
  );
  return {
    unchanged: covered
      ? left.occurrences.filter(
          ({ logical_path: path }) => !changedPaths.has(path),
        ).length
      : 0,
    ...counts,
    unknown: covered
      ? counts.unknown
      : Math.max(
          counts.unknown,
          Math.max(
            left.manifest.occurrence_count,
            right.manifest.occurrence_count,
          ) -
            counts.added -
            counts.removed -
            counts.changed -
            counts.contradiction,
        ),
  };
};

// Differing manifest root digests prove a root content change even when node
// details are unavailable. Fold that fact into an existing root row so one
// logical path keeps one classification.
const applyRootHashChange = (
  left: InventorySet,
  right: InventorySet,
  changes: ArtifactChange[],
  evidenceLinks: readonly string[],
): void => {
  if (left.manifest.root_sha256 === right.manifest.root_sha256) return;
  const index = changes.findIndex((change) => change.logical_path === ".");
  const existing = changes[index];
  if (existing !== undefined) {
    if (
      existing.dimensions.includes("content") ||
      (existing.classification !== "unknown" &&
        existing.classification !== "changed")
    )
      return;
    changes[index] = {
      ...existing,
      classification: "changed",
      dimensions: comparisonDimensionSchema.options.filter(
        (dimension) =>
          dimension === "content" || existing.dimensions.includes(dimension),
      ),
      evidence_links: [
        ...new Set([...existing.evidence_links, ...evidenceLinks]),
      ],
    };
    return;
  }
  const leftRoot = left.occurrences.find(
    (occurrence) => occurrence.logical_path === ".",
  );
  const rightRoot = right.occurrences.find(
    (occurrence) => occurrence.logical_path === ".",
  );
  changes.push({
    classification: "changed",
    logical_path: ".",
    dimensions: ["content"],
    left_occurrence_id: leftRoot?.occurrence_id ?? null,
    right_occurrence_id: rightRoot?.occurrence_id ?? null,
    left_artifact_id: leftRoot?.artifact_id ?? null,
    right_artifact_id: rightRoot?.artifact_id ?? null,
    left_executable: leftRoot?.executable ?? null,
    right_executable: rightRoot?.executable ?? null,
    evidence_links: [...evidenceLinks],
  });
};
