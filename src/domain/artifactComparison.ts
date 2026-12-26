import { appendToMapList, groupByNonNullKey } from "./appendToMapList.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import { sameOrderedStrings, uniqueSorted } from "./canonicalOrdering.js";
import { jarLookup } from "./java/jarClassSelection.js";
import { isImmutableEvidence } from "./evidence.js";
import { z } from "zod";

import {
  artifactOccurrenceRelationshipCoverage,
  artifactRootOccurrence,
  type ArtifactNode,
  type ArtifactOccurrence,
} from "./artifactGraph.js";
import { AnalysisInputError } from "./analysisErrorCore.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import {
  ArtifactInventoryCarrierError,
  declaresCompleteInventory,
  hasCompleteInventoryCoverage,
  parseArtifactInventoryEvidence,
  type InventorySet,
  type ParsedInventorySet,
} from "./artifactInventoryEvidence.js";
import {
  formatMetadataDeclaration,
  type FormatMetadataDeclaration,
} from "./artifactFormatMetadata.js";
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
  evidence_links: z.array(evidenceIdSchema).min(2),
  left_executable: z.boolean().optional(),
  right_executable: z.boolean().optional(),
});

const artifactComparisonReportShape = z.object({
  status: comparisonStatusSchema,
  left_manifest_id: prefixedDigestSchema("agm"),
  right_manifest_id: prefixedDigestSchema("agm"),
  summary: z.object({
    unchanged: z.int().min(0),
    added: z.int().min(0),
    removed: z.int().min(0),
    changed: z.int().min(0),
    unknown: z.int().min(0),
    contradiction: z.int().min(0).default(0),
  }),
  changes: z.array(artifactChangeSchema),
  integrity_mismatch_evidence_ids: z.array(evidenceIdSchema).optional(),
  limitations: z.array(z.string()),
});

const validateUnchangedComparison = (
  result: Omit<z.output<typeof artifactComparisonReportShape>, "changes"> & {
    readonly changes: readonly unknown[];
  },
  context: z.RefinementCtx,
) => {
  if (
    result.status === "unchanged" &&
    (result.changes.length > 0 ||
      result.summary.added > 0 ||
      result.summary.removed > 0 ||
      result.summary.changed > 0 ||
      result.summary.unknown > 0 ||
      result.summary.contradiction > 0 ||
      // optional-fact-default: an unchanged result may not retain any mismatch IDs.
      (result.integrity_mismatch_evidence_ids?.length ?? 0) > 0)
  )
    context.addIssue({
      code: "custom",
      path: ["status"],
      message:
        "An unchanged artifact comparison cannot retain changes, non-zero change counts, or integrity mismatches.",
      params: { constraint: "unchanged-has-no-changes" },
    });
};

export const artifactComparisonResultSchema =
  artifactComparisonReportShape.superRefine(validateUnchangedComparison);

export const artifactComparisonReportHeaderSchema =
  artifactComparisonReportShape
    .extend({ changes: z.custom<readonly unknown[]>(Array.isArray) })
    .superRefine(validateUnchangedComparison);

export type ArtifactComparisonResult = z.infer<
  typeof artifactComparisonResultSchema
>;
type ArtifactChange = z.infer<typeof artifactChangeSchema>;

const FORMAT_DECLARATION_UNKNOWN_LIMITATION =
  "Format metadata declarations are missing on one side or differ in kind for matching paths; omitted metadata may be a legacy or non-container observation and leaves the complete declaration unavailable.";

const checkedComparisonInventories = new WeakMap<object, ParsedInventorySet>();

const parsedComparisonInventory = (input: unknown): ParsedInventorySet => {
  const cached =
    typeof input === "object" && input !== null
      ? checkedComparisonInventories.get(input)
      : undefined;
  if (cached !== undefined) return cached;
  const parsed = parseArtifactInventoryEvidence(input);
  const source = parsed.evidence[0];
  if (source !== undefined && source === input && isImmutableEvidence(source))
    checkedComparisonInventories.set(source, parsed);
  return parsed;
};

const comparisonInventory = (input: unknown, side: "left" | "right") => {
  try {
    return parsedComparisonInventory(input);
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactInventoryCarrierError)) throw cause;
    throw new AnalysisInputError(
      "compare_artifacts",
      { cause, userMessage: cause.message },
      [{ path: [side], reason: "invalid_value", message: cause.message }],
    );
  }
};

export const compareArtifacts = (
  leftEvidence: unknown,
  rightEvidence: unknown,
): ArtifactComparisonResult => {
  const left = comparisonInventory(leftEvidence, "left");
  const right = comparisonInventory(rightEvidence, "right");
  const leftComplete = left.inventory.complete;
  const rightComplete = right.inventory.complete;
  const {
    sameScope,
    rootCoverageComplete,
    entryCoverageComplete,
    fullyCovered,
  } = comparisonCoverage(left.inventory, right.inventory);
  const comparison = compareOccurrences(
    left.inventory,
    right.inventory,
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
    ...(comparison.hasUnknownAsarPacking
      ? [
          "ASAR packing metadata is recorded on only one side for matching paths; omitted metadata may be a legacy observation and does not establish packed or unpacked storage.",
        ]
      : []),
    ...(comparison.hasUnknownFormatDeclaration
      ? [FORMAT_DECLARATION_UNKNOWN_LIMITATION]
      : []),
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
        : summary.contradiction > 0
          ? "contradiction"
          : !fullyCovered || summary.unknown > 0
            ? "unknown"
            : changes.length === 0
              ? "unchanged"
              : "changed",
    left_manifest_id: left.inventory.manifest.manifest_id,
    right_manifest_id: right.inventory.manifest.manifest_id,
    summary,
    changes,
    integrity_mismatch_evidence_ids: uniqueSorted(
      [left, right].flatMap((source) =>
        source.inventory.occurrences.some(
          (occurrence) => occurrence.hash_status === "mismatched",
        )
          ? source.evidence.map((record) => record.evidence_id)
          : [],
      ),
    ),
    limitations: uniqueSorted(limitations),
  });
};

const comparisonCoverage = (left: InventorySet, right: InventorySet) => {
  const sameScope = left.coverage.scope === right.coverage.scope;
  const rootCoverageComplete =
    sameScope &&
    declaresCompleteInventory(left) &&
    declaresCompleteInventory(right);
  const entryCoverageComplete =
    rootCoverageComplete && left.coverage.scope === "container-entries";
  const fullyCovered =
    rootCoverageComplete &&
    (entryCoverageComplete ||
      (left.manifest.occurrence_count === 1 &&
        right.manifest.occurrence_count === 1));
  return {
    sameScope,
    rootCoverageComplete,
    entryCoverageComplete,
    fullyCovered,
  };
};

export type UnreportedArtifactPathStatus =
  | { readonly status: "unchanged" }
  | { readonly status: "unknown"; readonly limitation: string }
  | { readonly status: "unobserved" };

export type UnreportedArtifactPathClassifier = (
  logicalPath: string,
) => UnreportedArtifactPathStatus;

export const prepareUnreportedArtifactPaths = (
  result: ArtifactComparisonResult,
  sources: { readonly left: unknown; readonly right: unknown },
): UnreportedArtifactPathClassifier => {
  const left = retainedComparisonInventory(sources.left);
  const right = retainedComparisonInventory(sources.right);
  if (
    left.manifest.manifest_id !== result.left_manifest_id ||
    right.manifest.manifest_id !== result.right_manifest_id
  )
    throw new EvidenceIntegrityError(
      "Artifact comparison source inventories disagree with its manifests",
    );
  const { fullyCovered } = comparisonCoverage(left, right);
  const leftByPath = occurrencesByPath(left.occurrences);
  const rightByPath = occurrencesByPath(right.occurrences);
  return (logicalPath) => {
    const leftMatches = leftByPath.get(logicalPath);
    const rightMatches = rightByPath.get(logicalPath);
    if (leftMatches === undefined && rightMatches === undefined)
      return fullyCovered
        ? { status: "unobserved" }
        : {
            status: "unknown",
            limitation:
              "The selected artifact path was not observed in either inventory, and the comparison does not have complete coverage; it may name a member the comparison never reached.",
          };
    if (fullyCovered && leftMatches?.length === 1 && rightMatches?.length === 1)
      return { status: "unchanged" };
    return {
      status: "unknown",
      limitation:
        "The selected artifact path matched across inventories without complete comparison coverage; it is not established as unchanged.",
    };
  };
};

const retainedComparisonInventory = (input: unknown): InventorySet => {
  try {
    return parsedComparisonInventory(input).inventory;
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactInventoryCarrierError)) throw cause;
    throw new EvidenceIntegrityError(cause.message, {
      cause,
      userMessage: cause.message,
    });
  }
};

const compareOccurrences = (
  left: InventorySet,
  right: InventorySet,
  evidenceLinks: readonly string[],
  coverage: { readonly root: boolean; readonly entries: boolean },
): {
  readonly changes: ArtifactChange[];
  readonly hasAmbiguousDuplicatePaths: boolean;
  readonly hasUnknownAsarPacking: boolean;
  readonly hasUnknownFormatDeclaration: boolean;
} => {
  const leftEntriesCovered = hasCompleteInventoryCoverage(
    left,
    "container-entries",
  );
  const rightEntriesCovered = hasCompleteInventoryCoverage(
    right,
    "container-entries",
  );
  const leftNodes = new Map(left.nodes.map((item) => [item.artifact_id, item]));
  const rightNodes = new Map(
    right.nodes.map((item) => [item.artifact_id, item]),
  );
  const comparableRootDigest = hasComparableRootDigest(left, right);
  const names = {
    directory:
      left.manifest.root_format === "directory" &&
      right.manifest.root_format === "directory",
    jar:
      left.manifest.root_format === "jar" &&
      right.manifest.root_format === "jar"
        ? { left: jarLookup(left), right: jarLookup(right) }
        : undefined,
  };
  const partialRootDigest =
    hasPartialRootDigest(left) || hasPartialRootDigest(right);
  const leftRelationsFor = relationsForOccurrence(left);
  const rightRelationsFor = relationsForOccurrence(right);
  const leftRows = left.occurrences;
  const rightRows = right.occurrences;
  let leftIndex = 0;
  let rightIndex = 0;
  const output: ArtifactChange[] = [];
  let hasAmbiguousDuplicatePaths = false;
  let hasUnknownAsarPacking = false;
  let hasUnknownFormatDeclaration = false;
  while (leftIndex < leftRows.length || rightIndex < rightRows.length) {
    const leftPath = leftRows[leftIndex]?.logical_path;
    const rightPath = rightRows[rightIndex]?.logical_path;
    const path =
      leftPath === undefined ||
      (rightPath !== undefined &&
        compareUnicodeCodePoints(leftPath, rightPath) > 0)
        ? rightPath!
        : leftPath;
    const leftStart = leftIndex;
    const rightStart = rightIndex;
    while (leftRows[leftIndex]?.logical_path === path) leftIndex++;
    while (rightRows[rightIndex]?.logical_path === path) rightIndex++;
    if (leftIndex - leftStart > 1 || rightIndex - rightStart > 1) {
      hasAmbiguousDuplicatePaths = true;
      const integrityMismatch =
        hasMismatchedOccurrence(leftRows, leftStart, leftIndex) ||
        hasMismatchedOccurrence(rightRows, rightStart, rightIndex);
      output.push({
        logical_path: path,
        classification: integrityMismatch ? "contradiction" : "unknown",
        dimensions: integrityMismatch
          ? ["availability", "integrity"]
          : ["availability"],
        left_occurrence_id: null,
        right_occurrence_id: null,
        left_artifact_id: null,
        right_artifact_id: null,
        evidence_links: [...evidenceLinks],
      });
      continue;
    }
    const leftOccurrence =
      leftStart < leftIndex ? leftRows[leftStart] : undefined;
    const rightOccurrence =
      rightStart < rightIndex ? rightRows[rightStart] : undefined;
    const metadata = occurrenceMetadata(
      { leftOccurrence, rightOccurrence },
      names,
    );
    if (leftOccurrence !== undefined && rightOccurrence !== undefined) {
      if (metadata.asarPacking === "unknown") hasUnknownAsarPacking = true;
      if (metadata.formatDeclaration === "unknown")
        hasUnknownFormatDeclaration = true;
    }
    const change = classifyPath({
      metadata,
      path,
      leftOccurrence,
      rightOccurrence,
      leftNode: nodeFor(leftOccurrence, leftNodes),
      rightNode: nodeFor(rightOccurrence, rightNodes),
      relations: compareRelations(
        leftRelationsFor(leftOccurrence),
        rightRelationsFor(rightOccurrence),
      ),
      compareRootContentDigest: path !== "." || comparableRootDigest,
      rootContentIdentityUnknown:
        path === "." &&
        (partialRootDigest || (!comparableRootDigest && !coverage.entries)),
      absenceCovered:
        path === "."
          ? coverage.root
          : leftOccurrence === undefined
            ? leftEntriesCovered
            : rightEntriesCovered,
      evidenceLinks,
    });
    if (change !== null) output.push(change);
  }
  return {
    changes: output,
    hasAmbiguousDuplicatePaths,
    hasUnknownAsarPacking,
    hasUnknownFormatDeclaration,
  };
};

const hasMismatchedOccurrence = (
  rows: readonly ArtifactOccurrence[],
  start: number,
  end: number,
): boolean => {
  for (let index = start; index < end; index++) {
    if (rows[index]!.hash_status === "mismatched") return true;
  }
  return false;
};

const occurrencesByPath = (occurrences: readonly ArtifactOccurrence[]) =>
  groupByNonNullKey(occurrences, ({ logical_path }) => logical_path);

interface ClassifyPathInput {
  readonly metadata: OccurrenceMetadata;
  readonly path: string;
  readonly leftOccurrence: ArtifactOccurrence | undefined;
  readonly rightOccurrence: ArtifactOccurrence | undefined;
  readonly leftNode: ArtifactNode | undefined;
  readonly rightNode: ArtifactNode | undefined;
  readonly relations: FactComparison;
  readonly compareRootContentDigest: boolean;
  readonly rootContentIdentityUnknown: boolean;
  readonly absenceCovered: boolean;
  readonly evidenceLinks: readonly string[];
}

const buildArtifactChangeBase = (input: ClassifyPathInput) => ({
  logical_path: input.path,
  ...(input.leftOccurrence?.executable != null &&
  input.rightOccurrence?.executable != null &&
  input.leftOccurrence.executable !== input.rightOccurrence.executable
    ? {
        left_executable: input.leftOccurrence.executable,
        right_executable: input.rightOccurrence.executable,
      }
    : {}),
  left_occurrence_id: input.leftOccurrence?.occurrence_id ?? null,
  right_occurrence_id: input.rightOccurrence?.occurrence_id ?? null,
  left_artifact_id: input.leftOccurrence?.artifact_id ?? null,
  right_artifact_id: input.rightOccurrence?.artifact_id ?? null,
  evidence_links: [...input.evidenceLinks],
});

const classifyPresence = (
  input: ClassifyPathInput,
  base: ReturnType<typeof buildArtifactChangeBase>,
): ArtifactChange | null => {
  const covered = input.absenceCovered;
  const leftMissing = input.leftOccurrence === undefined;
  if (!leftMissing && input.rightOccurrence !== undefined) return null;
  return {
    ...base,
    classification: covered ? (leftMissing ? "added" : "removed") : "unknown",
    dimensions: [covered ? "content" : "availability"],
  };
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

const classifyPath = (input: ClassifyPathInput): ArtifactChange | null => {
  const base = buildArtifactChangeBase(input);
  const integrity = classifyIntegrity(input, base);
  if (integrity !== null) return integrity;
  const presence = classifyPresence(input, base);
  if (presence !== null) return presence;
  const stored = classifyStoredRecords(input, base);
  if (stored !== undefined) return stored;
  const occurrence = occurrenceDifferences(input);
  const { leftNode: left, rightNode: right } = input;
  if (
    input.leftOccurrence?.hash_status !== "verified" ||
    input.rightOccurrence?.hash_status !== "verified" ||
    left === undefined ||
    right === undefined
  ) {
    const dimensions: ArtifactChange["dimensions"] = [];
    if (occurrence.kind === "changed") dimensions.push("kind");
    if (occurrence.format === "changed") dimensions.push("format");
    if (occurrence.executable === "changed") dimensions.push("executable");
    if (input.relations === "changed") dimensions.push("relations");
    if (occurrence.metadata || declaredDigestsDiffer(input))
      dimensions.push("metadata");
    dimensions.push("availability");
    return {
      ...base,
      classification: declarationChanged(input.metadata)
        ? "changed"
        : "unknown",
      dimensions,
    };
  }
  const dimensions = changedDimensions(left, right, occurrence, input);
  if (
    input.rootContentIdentityUnknown ||
    declarationUnknown(input.metadata) ||
    occurrence.kind === "unknown" ||
    occurrence.format === "unknown" ||
    occurrence.executable === "unknown" ||
    input.relations === "unknown" ||
    compareClassification(left.format, right.format) === "unknown" ||
    differsWithMissing(left.media_type, right.media_type) ||
    differsWithMissing(left.architecture, right.architecture)
  ) {
    if (dimensions.length === 0)
      return {
        ...base,
        classification: "unknown",
        dimensions: ["availability"],
      };
    dimensions.push("availability");
  }
  return dimensions.length === 0
    ? null
    : { ...base, classification: "changed", dimensions };
};

type OccurrencePair = Pick<
  ClassifyPathInput,
  "leftOccurrence" | "rightOccurrence"
>;

type FactComparison = "unchanged" | "changed" | "unknown";

interface OccurrenceMetadata {
  readonly asarPacking: FactComparison;
  readonly encryption: Exclude<FactComparison, "unknown">;
  readonly directorySourcePath: Exclude<FactComparison, "unknown">;
  readonly formatDeclaration: FactComparison | "absent";
  readonly formatDeclarationAvailability: Exclude<FactComparison, "changed">;
}

const declarationChanged = (metadata: OccurrenceMetadata): boolean =>
  metadata.asarPacking === "changed" ||
  metadata.directorySourcePath === "changed" ||
  metadata.formatDeclaration === "changed";

const declaredFactChanged = (metadata: OccurrenceMetadata): boolean =>
  Object.values(metadata).includes("changed");

const declarationUnknown = (metadata: OccurrenceMetadata): boolean =>
  Object.values(metadata).includes("unknown");

const compareClassification = (
  left: string | null | undefined,
  right: string | null | undefined,
): FactComparison =>
  left === right
    ? "unchanged"
    : left == null || right == null || left === "unknown" || right === "unknown"
      ? "unknown"
      : "changed";

const differsWithMissing = (
  left: string | null | undefined,
  right: string | null | undefined,
): boolean => left !== right && (left == null || right == null);

const compareExecutable = (
  left: ArtifactOccurrence | undefined,
  right: ArtifactOccurrence | undefined,
): FactComparison =>
  left?.executable == null || right?.executable == null
    ? "unknown"
    : left.executable === right.executable
      ? "unchanged"
      : "changed";

const occurrenceDifferences = ({
  metadata,
  leftOccurrence: left,
  rightOccurrence: right,
}: {
  readonly metadata: OccurrenceMetadata;
  readonly leftOccurrence: ArtifactOccurrence | undefined;
  readonly rightOccurrence: ArtifactOccurrence | undefined;
}) => ({
  kind: compareClassification(left?.artifact_kind, right?.artifact_kind),
  format: compareClassification(left?.artifact_format, right?.artifact_format),
  executable: compareExecutable(left, right),
  metadata:
    declaredFactChanged(metadata) || left?.entry_kind !== right?.entry_kind,
});

const compareAsarPacking = (
  left: boolean | undefined,
  right: boolean | undefined,
): FactComparison =>
  left === right
    ? "unchanged"
    : left === undefined || right === undefined
      ? "unknown"
      : "changed";

const compareFormatDeclarations = (
  left: FormatMetadataDeclaration | undefined,
  right: FormatMetadataDeclaration | undefined,
): Pick<
  OccurrenceMetadata,
  "formatDeclaration" | "formatDeclarationAvailability"
> => {
  if (left === undefined && right === undefined)
    return {
      formatDeclaration: "absent",
      formatDeclarationAvailability: "unchanged",
    };
  if (left === undefined || right === undefined || left.kind !== right.kind)
    return {
      formatDeclaration: "unknown",
      formatDeclarationAvailability: "unchanged",
    };
  const unreadable = new Set([...left.unreadable, ...right.unreadable]);
  const readable = (facts: FormatMetadataDeclaration["facts"]) =>
    Object.fromEntries(
      Object.entries(facts).filter(([field]) => !unreadable.has(field)),
    );
  return {
    formatDeclaration:
      canonicalJson(readable(left.facts)) ===
      canonicalJson(readable(right.facts))
        ? "unchanged"
        : "changed",
    formatDeclarationAvailability: Object.keys(left.facts).some((field) =>
      unreadable.has(field),
    )
      ? "unknown"
      : "unchanged",
  };
};

const compareDirectorySourcePath = (
  left: ArtifactOccurrence | undefined,
  right: ArtifactOccurrence | undefined,
  compareDirectorySourceNames: boolean,
): Exclude<FactComparison, "unknown"> => {
  if (
    !compareDirectorySourceNames ||
    left === undefined ||
    right === undefined ||
    left.logical_path === "." ||
    right.logical_path === "."
  )
    return "unchanged";
  return (left.source_path ?? left.logical_path) ===
    (right.source_path ?? right.logical_path)
    ? "unchanged"
    : "changed";
};

const occurrenceMetadata = (
  input: OccurrencePair,
  names: {
    readonly directory: boolean;
    readonly jar:
      | {
          readonly left: ReturnType<typeof jarLookup>;
          readonly right: ReturnType<typeof jarLookup>;
        }
      | undefined;
  },
): OccurrenceMetadata => {
  const left = input.leftOccurrence;
  const right = input.rightOccurrence;
  const bothTarLinkTargets =
    left?.entry_kind === "symlink" &&
    right?.entry_kind === "symlink" &&
    left.link_target !== undefined &&
    right.link_target !== undefined &&
    left.format_metadata?.kind === "tar-entry" &&
    right.format_metadata?.kind === "tar-entry";
  const leftName =
    left === undefined ? undefined : names.jar?.left.storedName(left);
  const rightName =
    right === undefined ? undefined : names.jar?.right.storedName(right);
  const compareJarNames =
    leftName !== rightName ||
    left?.format_metadata?.kind === "jar-entry" ||
    right?.format_metadata?.kind === "jar-entry";
  const declaration = (
    occurrence: ArtifactOccurrence | undefined,
    storedName: string | null | undefined,
  ) => {
    const metadata = occurrence?.format_metadata;
    if (compareJarNames && storedName !== undefined && metadata === undefined)
      return formatMetadataDeclaration({
        kind: "jar-entry",
        stored_name: storedName,
      });
    return formatMetadataDeclaration(
      bothTarLinkTargets && metadata?.kind === "tar-entry"
        ? { ...metadata, link_name: null }
        : metadata,
    );
  };
  return {
    asarPacking: compareAsarPacking(left?.unpacked, right?.unpacked),
    encryption: left?.encrypted === right?.encrypted ? "unchanged" : "changed",
    directorySourcePath: compareDirectorySourcePath(
      left,
      right,
      names.directory,
    ),
    ...compareFormatDeclarations(
      declaration(left, leftName),
      declaration(right, rightName),
    ),
  };
};

const classifyStoredRecords = (
  input: ClassifyPathInput,
  base: ReturnType<typeof buildArtifactChangeBase>,
): ArtifactChange | null | undefined => {
  const left = input.leftOccurrence;
  const right = input.rightOccurrence;
  const declarations =
    left?.entry_kind === "metadata" &&
    right?.entry_kind === "metadata" &&
    left.artifact_id === null &&
    right.artifact_id === null &&
    input.metadata.formatDeclaration !== "absent";
  const leftTarget =
    left?.entry_kind === "symlink" ? left.link_target : undefined;
  const rightTarget =
    right?.entry_kind === "symlink" ? right.link_target : undefined;
  const linkTargets = leftTarget !== undefined && rightTarget !== undefined;
  if (!declarations && !linkTargets) return undefined;

  const executable = compareExecutable(left, right);
  const dimensions: ArtifactChange["dimensions"] = [];
  if (linkTargets && leftTarget.hex !== rightTarget.hex)
    dimensions.push("content");
  if (executable === "changed") dimensions.push("executable");
  if (declaredFactChanged(input.metadata)) dimensions.push("metadata");
  const classification = dimensions.length === 0 ? "unknown" : "changed";
  if (declarationUnknown(input.metadata) || executable === "unknown")
    dimensions.push("availability");
  return dimensions.length === 0
    ? null
    : { ...base, classification, dimensions };
};

const declaredDigestsDiffer = (input: OccurrencePair): boolean => {
  const left = input.leftOccurrence?.declared_integrity;
  const right = input.rightOccurrence?.declared_integrity;
  if (left === undefined || right === undefined) return left !== right;
  return left.algorithm === right.algorithm && left.digest !== right.digest;
};

const changedDimensions = (
  left: ArtifactNode,
  right: ArtifactNode,
  occurrence: ReturnType<typeof occurrenceDifferences>,
  input: Pick<ClassifyPathInput, "relations" | "compareRootContentDigest">,
): ArtifactChange["dimensions"] => {
  const checks: readonly [
    z.infer<typeof comparisonDimensionSchema>,
    boolean,
  ][] = [
    ["content", input.compareRootContentDigest && left.sha256 !== right.sha256],
    ["kind", occurrence.kind === "changed"],
    [
      "format",
      compareClassification(left.format, right.format) === "changed" ||
        occurrence.format === "changed",
    ],
    ["size", left.size !== right.size],
    ["executable", occurrence.executable === "changed"],
    ["relations", input.relations === "changed"],
    ["metadata", occurrence.metadata || metadataChanged(left, right)],
  ];
  return checks
    .filter(([, changed]) => changed)
    .map(([dimension]) => dimension);
};

const metadataChanged = (left: ArtifactNode, right: ArtifactNode): boolean =>
  (left.media_type !== right.media_type &&
    !differsWithMissing(left.media_type, right.media_type)) ||
  (left.architecture !== right.architecture &&
    !differsWithMissing(left.architecture, right.architecture)) ||
  left.content_state !== right.content_state;

const nodeFor = (
  occurrence: ArtifactOccurrence | undefined,
  nodes: ReadonlyMap<string, ArtifactNode>,
): ArtifactNode | undefined =>
  occurrence?.artifact_id === null || occurrence?.artifact_id === undefined
    ? undefined
    : nodes.get(occurrence.artifact_id);

const relationsForOccurrence = (
  inventory: InventorySet,
): ((
  occurrence: ArtifactOccurrence | undefined,
) => readonly string[] | undefined) => {
  if (inventory.edges.length !== inventory.manifest.edge_count)
    return () => undefined;
  const output = new Map<string, string[]>();
  const unresolvedPaths = new Set<string>();
  const occurrences = new Map(
    inventory.occurrences.map((item) => [item.occurrence_id, item]),
  );
  for (const edge of inventory.edges) {
    const occurrence = occurrences.get(edge.occurrence_id);
    if (occurrence?.artifact_id === null || occurrence === undefined) continue;
    const path = occurrence.logical_path;
    const parent =
      occurrence.parent_occurrence_id === null
        ? null
        : occurrences.get(occurrence.parent_occurrence_id);
    if (parent === undefined) {
      unresolvedPaths.add(path);
      continue;
    }
    const parentPath = parent?.logical_path ?? null;
    const projection =
      edge.relation === "contains" && edge.producer === null
        ? JSON.stringify(parentPath)
        : JSON.stringify([
            parentPath,
            edge.relation === "maps-source" ? edge.parent_artifact_id : null,
            edge.relation === "contains" ? null : occurrence.artifact_id,
            edge.relation,
            edge.producer === null ? null : canonicalJson(edge.producer),
          ]);
    appendToMapList(output, path, projection);
  }
  for (const values of output.values())
    if (values.length > 1) values.sort(compareUnicodeCodePoints);
  return (occurrence) => {
    if (occurrence?.artifact_id == null) return undefined;
    if (artifactOccurrenceRelationshipCoverage(occurrence) === "unknown")
      return undefined;
    const path = occurrence.logical_path;
    return unresolvedPaths.has(path) ? undefined : (output.get(path) ?? []);
  };
};

const compareRelations = (
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): FactComparison => {
  if (left === undefined || right === undefined) return "unknown";
  return sameOrderedStrings(left, right) ? "unchanged" : "changed";
};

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
  const changedPaths = new Set<string>();
  for (const change of changes) {
    counts[change.classification] += 1;
    if (change.classification !== "added")
      changedPaths.add(change.logical_path);
  }
  let unchanged = 0;
  if (covered) {
    for (const { logical_path: path } of left.occurrences)
      if (!changedPaths.has(path)) unchanged += 1;
  }
  return {
    unchanged,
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

const hasPartialRootDigest = (inventory: InventorySet): boolean =>
  inventory.rootDigest?.status === "partial";

const hasComparableRootDigest = (
  left: InventorySet,
  right: InventorySet,
): boolean => {
  const leftDigest = left.rootDigest;
  const rightDigest = right.rootDigest;
  if (leftDigest === undefined && rightDigest === undefined)
    return (
      (left.manifest.root_format === "directory") ===
      (right.manifest.root_format === "directory")
    );
  return (
    leftDigest?.status === "complete" &&
    rightDigest?.status === "complete" &&
    leftDigest.algorithm === rightDigest.algorithm &&
    leftDigest.version === rightDigest.version
  );
};

const applyRootHashChange = (
  left: InventorySet,
  right: InventorySet,
  changes: ArtifactChange[],
  evidenceLinks: readonly string[],
): void => {
  if (
    !hasComparableRootDigest(left, right) ||
    left.manifest.root_sha256 === right.manifest.root_sha256
  )
    return;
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
  const leftRoot = artifactRootOccurrence(left);
  const rightRoot = artifactRootOccurrence(right);
  changes.push({
    classification: "changed",
    logical_path: ".",
    dimensions: ["content"],
    left_occurrence_id: leftRoot?.occurrence_id ?? null,
    right_occurrence_id: rightRoot?.occurrence_id ?? null,
    left_artifact_id: leftRoot?.artifact_id ?? null,
    right_artifact_id: rightRoot?.artifact_id ?? null,
    evidence_links: [...evidenceLinks],
  });
};
