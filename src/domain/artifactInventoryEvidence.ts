import { isRecord } from "../kernel/isRecord.js";
import { sortByStringKey, uniqueSorted } from "./canonicalOrdering.js";
import {
  canBorrowParsedJsonSnapshot,
  isImmutableJsonSnapshot,
  freezeJsonSnapshot,
  immutableJsonSnapshotMember,
} from "./immutableJson.js";
import {
  artifactInventoryResultSchema,
  artifactRootOccurrence,
  type ArtifactInventoryCoverage,
  type ArtifactInventoryResult,
  type ArtifactNode,
  type ArtifactOccurrence,
  type IntegrityContradiction,
} from "./artifactGraph.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import { canonicalJson } from "./comparisonSemantics.js";
import {
  artifactContradictionId,
  artifactEdgeId,
  artifactGraphDigest,
  artifactIdForContent,
  artifactIdForNode,
  artifactManifestId,
  occurrenceIdForLocation,
} from "./artifactIdentity.js";
import {
  createEvidence,
  evidenceFileTarget,
  evidenceTargetIdentity,
  type Evidence,
  type EvidenceSubjectTarget,
} from "./evidence.js";
import { ARTIFACT_GRAPH_PROVIDER } from "./investigationProviders.js";
import type { JsonValue } from "./jsonValue.js";
import { unknownTarget, type UnknownTargetIdentity } from "./targetIdentity.js";
import { z } from "zod";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import { readEvidence, safeParseEvidence } from "./evidenceValidation.js";
import { isUnsupportedEvidenceFormat } from "./evidenceFormat.js";
import {
  parseArtifactInspectionResult,
  type ArtifactInspectionResult,
} from "./artifactInspection.js";

export interface InventorySet {
  readonly effectiveLimits?: ArtifactInventoryResult["effective_limits"];
  readonly manifest: ArtifactInventoryResult["manifest"];
  readonly rootDigest?: ArtifactInventoryResult["root_digest"];
  readonly nodes: readonly ArtifactNode[];
  readonly occurrences: readonly ArtifactOccurrence[];
  readonly edges: readonly ArtifactInventoryResult["edges"][number][];
  readonly integrityContradictions: readonly IntegrityContradiction[];
  readonly nuitka?: ArtifactInventoryResult["nuitka"];
  readonly limitations: readonly string[];
  readonly complete: boolean;
  readonly coverage: ArtifactInventoryCoverage;
}

export const declaresCompleteInventory = (inventory: InventorySet): boolean =>
  inventory.complete && inventory.coverage.status === "complete";

export const hasCompleteInventoryCoverage = (
  inventory: InventorySet,
  requiredScope: ArtifactInventoryCoverage["scope"],
): boolean =>
  declaresCompleteInventory(inventory) &&
  inventory.coverage.scope === requiredScope;

export interface ParsedInventorySet {
  readonly evidence: readonly Evidence[];
  readonly inventory: InventorySet;
}

export class ArtifactInventoryValidationError extends TypeError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArtifactInventoryValidationError";
  }
}

class ArtifactInventoryCompositionError extends ArtifactInventoryValidationError {}

export class ArtifactInventoryCarrierError extends Error {
  constructor(
    message: string,
    readonly index: number | undefined = undefined,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ArtifactInventoryCarrierError";
  }
}

interface ParsedArtifactInspectionInventory {
  readonly inspection: ArtifactInspectionResult;
  readonly inventory: InventorySet;
  readonly evidenceIds: readonly string[];
}

export interface ArtifactInventoryAllocation {
  readonly nodeEntries: bigint;
  readonly records: bigint;
}

const physicalInventoryAllocation = (
  carriers: readonly unknown[],
): ArtifactInventoryAllocation => {
  let nodeEntries = 0n;
  let records = BigInt(carriers.length);
  const page = (value: unknown) => {
    if (!isRecord(value)) return;
    records += 1n;
    for (const key of [
      "nodes",
      "occurrences",
      "edges",
      "provenance",
      "integrity_contradictions",
      "limitations",
    ]) {
      const rows = value[key];
      if (!Array.isArray(rows)) continue;
      records += BigInt(rows.length);
      if (key === "nodes") nodeEntries += BigInt(rows.length);
    }
  };
  for (const carrier of carriers) {
    if (!isRecord(carrier)) continue;
    if (carrier.operation === "inventory_artifact")
      page(carrier.normalized_result);
    else if (
      carrier.operation === "inspect_artifact" &&
      isRecord(carrier.normalized_result)
    ) {
      const steps = carrier.normalized_result.substeps;
      if (!Array.isArray(steps)) continue;
      records += BigInt(steps.length);
      for (const key of [
        "observations",
        "hypotheses",
        "contradictions",
        "unexplored_branches",
        "next_probes",
        "limitations",
      ]) {
        const rows = carrier.normalized_result[key];
        if (Array.isArray(rows)) records += BigInt(rows.length);
      }
      for (const step of steps) {
        if (isRecord(step) && isRecord(step.evidence))
          page(step.evidence.normalized_result);
      }
    }
  }
  return { nodeEntries, records };
};

interface InventoryParseOptions {
  readonly admitPhysicalInventory?: (
    allocation: ArtifactInventoryAllocation,
  ) => void;
}

type InventoryCheckpoint = () => boolean;

const INVENTORY_CHECKPOINT_ROWS = 1_024;

const inventoryCheckpoint = (): InventoryCheckpoint => {
  let rows = 0;
  return () => ++rows % INVENTORY_CHECKPOINT_ROWS === 0;
};

const finishInventorySteps = <Value>(steps: Generator<void, Value>): Value => {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

export const parseArtifactInventoryEvidence = (
  input: unknown,
  options: InventoryParseOptions = {},
): ParsedInventorySet =>
  finishInventorySteps(parseArtifactInventoryEvidenceSteps(input, options));

export function* parseArtifactInventoryEvidenceSteps(
  input: unknown,
  options: InventoryParseOptions = {},
): Generator<void, ParsedInventorySet> {
  const carriers = Array.isArray(input) ? input : [input];
  if (carriers.length === 0)
    throw new ArtifactInventoryCarrierError(
      "Artifact inventory requires at least one Evidence carrier",
    );
  options.admitPhysicalInventory?.(physicalInventoryAllocation(carriers));
  const checkpoint = inventoryCheckpoint();
  const evidence: Evidence[] = [];
  for (const carrier of carriers) {
    const parsed = readEvidence(carrier);
    if (!parsed.ok) throw parsed.error;
    evidence.push(parsed.value);
    if (checkpoint()) yield;
  }
  try {
    const pageGroups: (readonly ArtifactInventoryResult[])[] = [];
    for (const [index, carrier] of evidence.entries()) {
      if (carrier.operation === "inventory_artifact") {
        pageGroups.push([
          yield* parseInventoryEvidencePage(carrier, checkpoint),
        ]);
      } else {
        if (carrier.operation !== "inspect_artifact")
          throw new ArtifactInventoryCarrierError(
            "Artifact inventory requires inventory_artifact or inspect_artifact Evidence",
            index,
          );
        const { normalized_result, subject } = carrier;
        immutableJsonSnapshotMember(carrier, "normalized_result");
        const parsed = yield* parseInspectionInventoryPayload(
          normalized_result,
          subject,
          checkpoint,
        );
        pageGroups.push(parsed.pages);
      }
    }
    if (pageGroups.length === 1)
      return {
        evidence,
        inventory: yield* assembleInventoryResults(pageGroups[0]!, checkpoint),
      };
    for (const pages of pageGroups)
      if (pages.length > 1) yield* assembleInventoryResults(pages, checkpoint);
    try {
      return {
        evidence,
        inventory: yield* assembleInventoryResults(
          pageGroups.flat(),
          checkpoint,
        ),
      };
    } catch (cause: unknown) {
      if (!(cause instanceof ArtifactInventoryCompositionError)) throw cause;
      throw new ArtifactInventoryCarrierError(cause.message, undefined, {
        cause,
      });
    }
  } catch (cause: unknown) {
    if (cause instanceof ArtifactInventoryCarrierError) throw cause;
    const validation =
      cause instanceof z.ZodError
        ? new ArtifactInventoryValidationError(cause.message, { cause })
        : cause;
    if (!(validation instanceof ArtifactInventoryValidationError))
      throw validation;
    throw new EvidenceIntegrityError(validation.message, {
      cause: validation,
      userMessage: validation.message,
    });
  }
}

export const parseArtifactInspectionInventoryResult = (
  input: unknown,
  subject: Evidence["subject"] | undefined,
): ParsedArtifactInspectionInventory =>
  finishInventorySteps(
    parseArtifactInspectionInventoryResultSteps(input, subject),
  );

export function* parseArtifactInspectionInventoryResultSteps(
  input: unknown,
  subject: Evidence["subject"] | undefined,
): Generator<void, ParsedArtifactInspectionInventory> {
  const checkpoint = inventoryCheckpoint();
  const parsed = yield* parseInspectionInventoryPayload(
    input,
    subject,
    checkpoint,
  );
  return {
    inspection: parsed.inspection,
    inventory: yield* assembleInventoryResults(parsed.pages, checkpoint),
    evidenceIds: parsed.evidenceIds,
  };
}

function* parseInspectionInventoryPayload(
  input: unknown,
  subject: Evidence["subject"] | undefined,
  checkpoint: InventoryCheckpoint,
): Generator<
  void,
  {
    readonly inspection: ArtifactInspectionResult;
    readonly pages: readonly ArtifactInventoryResult[];
    readonly evidenceIds: readonly string[];
  }
> {
  const parsedInspection = parseArtifactInspectionResult(input);
  const inspection =
    parsedInspection !== input && isImmutableJsonSnapshot(input)
      ? freezeJsonSnapshot(parsedInspection)
      : parsedInspection;
  const sealedSubsteps = immutableJsonSnapshotMember(inspection, "substeps");
  if (inspection.coverage.substeps_completed !== inspection.substeps.length)
    throw new ArtifactInventoryValidationError(
      "Artifact inspection substep count does not match its coverage declaration",
    );
  const pages: ArtifactInventoryResult[] = [];
  const evidenceIds: string[] = [];
  for (const [index, step] of inspection.substeps.entries()) {
    const sealedStep = immutableJsonSnapshotMember(
      sealedSubsteps,
      String(index),
    );
    const sourceEvidence =
      immutableJsonSnapshotMember(sealedStep, "evidence") ?? step.evidence;
    immutableJsonSnapshotMember(sourceEvidence, "normalized_result");
    const parsedEvidence = safeParseEvidence(sourceEvidence);
    if (!parsedEvidence.ok) {
      if (isUnsupportedEvidenceFormat(parsedEvidence.error))
        throw parsedEvidence.error;
      throw Object.assign(
        new z.ZodError(
          parsedEvidence.error.issues.map((issue) => ({
            ...issue,
            path: ["substeps", index, "evidence", ...issue.path],
          })),
        ),
        { cause: parsedEvidence.error },
      );
    }
    const evidence = parsedEvidence.value;
    if (step.evidence_id !== evidence.evidence_id)
      throw new ArtifactInventoryValidationError(
        "Artifact inspection substep evidence ID does not match nested Evidence",
      );
    pages.push(
      yield* parseInventoryEvidencePage(
        evidence,
        checkpoint,
        step.evidence.normalized_result,
      ),
    );
    evidenceIds.push(evidence.evidence_id);
    if (checkpoint()) yield;
  }
  const firstPage = pages[0];
  if (firstPage === undefined)
    throw new ArtifactInventoryValidationError(
      "Artifact inspection requires inventory substeps",
    );
  validateInspectionSubject(subject, inspection, firstPage);
  return { inspection, pages, evidenceIds };
}

const validateInspectionSubject = (
  subject: Evidence["subject"] | undefined,
  inspection: ArtifactInspectionResult,
  inventory: InventoryRoot,
): void => {
  const { manifest } = inventory;
  if (
    inspection.subject.manifest_id !== manifest.manifest_id ||
    inspection.subject.root_artifact_id !== manifest.root_artifact_id ||
    inspection.subject.root_sha256 !== manifest.root_sha256 ||
    inspection.subject.root_format !== manifest.root_format
  )
    throw new ArtifactInventoryValidationError(
      "Artifact inspection subject does not match its inventory manifest",
    );
  if (!subjectMatchesInventoryRoot(subject, inventory))
    throw new ArtifactInventoryValidationError(
      "Artifact inspection Evidence subject does not match its root manifest",
    );
};

export function* parseArtifactInventoryResultSteps(
  input: unknown,
  subject: Evidence["subject"] | undefined,
): Generator<void, InventorySet> {
  const checkpoint = inventoryCheckpoint();
  const page = yield* parseInventoryPage(input, subject, checkpoint);
  return yield* assembleInventoryResults([page], checkpoint);
}

function* parseInventoryPage(
  input: unknown,
  subject: Evidence["subject"] | undefined,
  checkpoint: InventoryCheckpoint,
): Generator<void, ArtifactInventoryResult> {
  const parsed = artifactInventoryResultSchema.parse(input);
  const inventory = canBorrowParsedJsonSnapshot(input, parsed)
    ? input
    : isImmutableJsonSnapshot(input)
      ? freezeJsonSnapshot(parsed)
      : parsed;
  return yield* validateInventoryPage(inventory, subject, checkpoint);
}

function* parseInventoryEvidencePage(
  evidence: Evidence,
  checkpoint: InventoryCheckpoint,
  inspectionPage?: ArtifactInventoryResult,
): Generator<void, ArtifactInventoryResult> {
  if (evidence.operation !== "inventory_artifact")
    throw new ArtifactInventoryValidationError(
      "Artifact inventory page must be inventory_artifact Evidence",
    );
  try {
    return yield* inspectionPage !== undefined &&
    evidence.normalized_result === inspectionPage
      ? validateInventoryPage(inspectionPage, evidence.subject, checkpoint)
      : parseInventoryPage(
          evidence.normalized_result,
          evidence.subject,
          checkpoint,
        );
  } catch (cause: unknown) {
    if (!(cause instanceof z.ZodError)) throw cause;
    throw new ArtifactInventoryValidationError(cause.message, { cause });
  }
}

export type ArtifactInventorySubject =
  | EvidenceSubjectTarget
  | UnknownTargetIdentity;

export const artifactInventorySubject = (
  path: string,
  inventory: InventoryRoot,
): ArtifactInventorySubject => {
  const { manifest, root_digest: tree } = inventory;
  if (tree === undefined)
    return {
      path,
      sha256: manifest.root_sha256,
      format: manifest.root_format,
    };
  return tree.status === "complete"
    ? {
        path,
        sha256: tree.sha256,
        format: "directory",
        tree: { algorithm: tree.algorithm, version: tree.version },
      }
    : unknownTarget("not-observed");
};

export const createArtifactInventoryEvidence = (
  subject: ArtifactInventorySubject,
  parameters: Readonly<Record<string, JsonValue>>,
  inventory: ArtifactInventoryResult,
): Evidence =>
  createEvidence(
    subject,
    ARTIFACT_GRAPH_PROVIDER,
    {
      operation: "inventory_artifact",
      parameters,
      result: freezeJsonSnapshot(inventory),
      rawResult: null,
      limitations: inventory.limitations,
      locations: [],
    },
    { immutable: true },
  );

const subjectMatchesInventoryRoot = (
  subject: Evidence["subject"] | undefined,
  inventory: InventoryRoot,
): boolean => {
  const { manifest, root_digest: tree } = inventory;
  if (tree !== undefined) {
    const identity = evidenceTargetIdentity({ subject });
    if (manifest.root_format !== "directory") return false;
    if (tree.status === "partial")
      return identity?.kind === "unknown" && identity.reason === "not-observed";
    return (
      identity?.kind === "directory" &&
      identity.algorithm === tree.algorithm &&
      identity.version === tree.version &&
      identity.sha256 === tree.sha256 &&
      tree.sha256 === manifest.root_sha256
    );
  }
  const target = evidenceFileTarget({ subject });
  return (
    target !== undefined &&
    target.sha256 === manifest.root_sha256 &&
    target.format === manifest.root_format
  );
};

export interface InventoryRoot {
  readonly manifest: ArtifactInventoryResult["manifest"];
  readonly root_digest?: ArtifactInventoryResult["root_digest"] | undefined;
}

export const validateArtifactInventorySubject = (
  subject: Evidence["subject"] | undefined,
  inventory: InventoryRoot,
): void => {
  if (!subjectMatchesInventoryRoot(subject, inventory))
    throw new ArtifactInventoryValidationError(
      "Artifact inventory Evidence subject does not match its root digest",
    );
};

function* validateInventoryPage(
  inventory: ArtifactInventoryResult,
  subject: Evidence["subject"] | undefined,
  checkpoint: InventoryCheckpoint,
): Generator<void, ArtifactInventoryResult> {
  validateArtifactInventorySubject(subject, inventory);
  const manifest = inventory.manifest;
  if (manifest.root_artifact_id !== artifactIdForContent(manifest.root_sha256))
    throw new ArtifactInventoryValidationError(
      "Artifact root identity does not match its manifest digest",
    );
  if (
    manifest.manifest_id !==
    artifactManifestId(manifest.root_artifact_id, manifest.graph_sha256)
  )
    throw new ArtifactInventoryValidationError(
      "Artifact manifest ID does not match its commitment",
    );
  for (const occurrence of inventory.occurrences) {
    if (checkpoint()) yield;
    if (occurrence.logical_path !== ".") continue;
    if (
      occurrence.artifact_id !== manifest.root_artifact_id ||
      occurrence.artifact_format !== manifest.root_format ||
      occurrence.parent_occurrence_id !== null ||
      occurrence.entry_kind !==
        (manifest.root_format === "directory" ? "directory" : "file")
    )
      throw new ArtifactInventoryValidationError(
        "Artifact root occurrence does not match its manifest representation",
      );
    if (
      occurrence.occurrence_id !==
      occurrenceIdForLocation({
        rootArtifactId: manifest.root_artifact_id,
        logicalPath: ".",
        entryKind: occurrence.entry_kind,
      })
    )
      throw new ArtifactInventoryValidationError(
        "Artifact occurrence ID does not match its identity",
      );
  }
  yield* assertUnique(inventory.nodes, "artifact_id", "node ID", checkpoint);
  yield* assertUnique(
    inventory.occurrences,
    "occurrence_id",
    "occurrence ID",
    checkpoint,
  );
  yield* assertUnique(inventory.edges, "edge_id", "edge ID", checkpoint);
  for (const node of inventory.nodes) {
    if (checkpoint()) yield;
    if (
      node.artifact_id !== artifactIdForNode(node) &&
      !(
        node.content_state === "virtual" &&
        node.artifact_id === artifactIdForContent(node.sha256)
      )
    )
      throw new ArtifactInventoryValidationError(
        "Artifact node ID is not content-addressed",
      );
  }
  return inventory;
}

const inventoryHeaderCheck = (first: ArtifactInventoryResult) => {
  const policyJson = canonicalJson(
    first.effective_limits ?? null,
    "Artifact reader policy",
  );
  const rootDigestJson = canonicalJson(
    first.root_digest ?? null,
    "Artifact root digest",
  );
  const contradictionsJson = canonicalJson(
    first.integrity_contradictions,
    "Artifact inventory",
  );
  const manifestJson = canonicalJson(first.manifest, "Artifact inventory");
  const coverageJson = canonicalJson(
    first.coverage,
    "Artifact inventory coverage",
  );
  const nuitkaJson = canonicalJson(first.nuitka ?? null, "Artifact inventory");
  return (page: ArtifactInventoryResult): void => {
    if (
      canonicalJson(page.effective_limits ?? null, "Artifact reader policy") !==
      policyJson
    )
      throw new ArtifactInventoryCompositionError(
        "Artifact inventory pages do not share one accepted reader policy",
      );
    if (
      canonicalJson(page.manifest, "Artifact inventory") !== manifestJson ||
      canonicalJson(page.root_digest ?? null, "Artifact root digest") !==
        rootDigestJson
    )
      throw new ArtifactInventoryCompositionError(
        "Artifact inventory pages do not share one manifest",
      );
    if (
      canonicalJson(page.coverage, "Artifact inventory coverage") !==
      coverageJson
    )
      throw new ArtifactInventoryCompositionError(
        "Artifact inventory pages do not share one coverage declaration",
      );
    if (
      canonicalJson(page.integrity_contradictions, "Artifact inventory") !==
      contradictionsJson
    )
      throw new ArtifactInventoryCompositionError(
        "Artifact inventory pages do not share integrity contradictions",
      );
    if (canonicalJson(page.nuitka ?? null, "Artifact inventory") !== nuitkaJson)
      throw new ArtifactInventoryCompositionError(
        "Artifact inventory pages do not share one nuitka container fact",
      );
  };
};

interface MergedInventoryPages {
  readonly nodes: ReadonlyMap<string, ArtifactNode>;
  readonly occurrences: ReadonlyMap<string, ArtifactOccurrence>;
  readonly edges: ReadonlyMap<string, ArtifactInventoryResult["edges"][number]>;
}

function* mergeInventoryPages(
  first: ArtifactInventoryResult,
  pages: readonly ArtifactInventoryResult[],
  checkpoint: InventoryCheckpoint,
): Generator<void, MergedInventoryPages> {
  const checkHeader = inventoryHeaderCheck(first);
  const nodes = new Map<string, ArtifactNode>();
  const occurrences = new Map<string, ArtifactOccurrence>();
  const edges = new Map<string, ArtifactInventoryResult["edges"][number]>();
  for (const page of pages) {
    if (page !== first) checkHeader(page);
    for (const node of page.nodes) {
      if (checkpoint()) yield;
      mergeExact(nodes, node.artifact_id, node, "node");
    }
    for (const occurrence of page.occurrences) {
      if (checkpoint()) yield;
      mergeExact(
        occurrences,
        occurrence.occurrence_id,
        occurrence,
        "occurrence",
      );
    }
    for (const edge of page.edges) {
      if (checkpoint()) yield;
      mergeExact(edges, edge.edge_id, edge, "edge");
    }
  }
  return { nodes, occurrences, edges };
}

function* indexRowsById<Key extends string, Row extends Record<Key, string>>(
  rows: readonly Row[],
  key: Key,
  checkpoint: InventoryCheckpoint,
): Generator<void, ReadonlyMap<string, Row>> {
  const index = new Map<string, Row>();
  for (const row of rows) {
    if (checkpoint()) yield;
    index.set(row[key], row);
  }
  return index;
}

function* assembleInventoryResults(
  pages: readonly ArtifactInventoryResult[],
  checkpoint: InventoryCheckpoint,
): Generator<void, InventorySet> {
  const first = pages[0];
  if (first === undefined)
    throw new ArtifactInventoryValidationError(
      "Artifact inventory requires Evidence pages",
    );
  const merged =
    pages.length === 1
      ? undefined
      : yield* mergeInventoryPages(first, pages, checkpoint);
  const inventory = yield* orderedInventory(first, pages, merged, checkpoint);
  if (
    inventory.nodes.length > inventory.manifest.node_count ||
    inventory.occurrences.length > inventory.manifest.occurrence_count ||
    inventory.edges.length > inventory.manifest.edge_count
  )
    throw new ArtifactInventoryValidationError(
      "Artifact inventory members exceed their manifest counts",
    );
  if (!inventory.complete && inventory.edges.length === 0) return inventory;
  const occurrences =
    merged?.occurrences ??
    (yield* indexRowsById(inventory.occurrences, "occurrence_id", checkpoint));
  for (const edge of inventory.edges) {
    if (checkpoint()) yield;
    const occurrence = occurrences.get(edge.occurrence_id);
    if (occurrence === undefined) continue;
    if (occurrence.artifact_id === null)
      throw new ArtifactInventoryValidationError(
        "Artifact edge references a missing graph member",
      );
    if (edge.edge_id !== artifactEdgeId(edge, occurrence))
      throw new ArtifactInventoryValidationError(
        "Artifact edge ID does not match its identity",
      );
  }
  if (inventory.complete) {
    const nodes =
      merged?.nodes ??
      (yield* indexRowsById(inventory.nodes, "artifact_id", checkpoint));
    yield* validateCompleteInventory(inventory, nodes, occurrences, checkpoint);
  }
  return inventory;
}

function* orderedInventory(
  first: ArtifactInventoryResult,
  pages: readonly ArtifactInventoryResult[],
  merged: MergedInventoryPages | undefined,
  checkpoint: InventoryCheckpoint,
): Generator<void, InventorySet> {
  const nodes = sortByStringKey(
    [...(merged?.nodes.values() ?? first.nodes)],
    "artifact_id",
  );
  const occurrences = yield* orderOccurrences(
    first.manifest.root_artifact_id,
    [...(merged?.occurrences.values() ?? first.occurrences)],
    checkpoint,
  );
  const edges = sortByStringKey(
    [...(merged?.edges.values() ?? first.edges)],
    "edge_id",
  );
  const limitations = uniqueSorted(pages.flatMap((page) => page.limitations));
  return {
    manifest: first.manifest,
    ...(first.root_digest === undefined
      ? {}
      : { rootDigest: first.root_digest }),
    ...(first.effective_limits === undefined
      ? {}
      : { effectiveLimits: first.effective_limits }),
    nodes,
    occurrences,
    edges,
    integrityContradictions: first.integrity_contradictions,
    ...(first.nuitka === undefined ? {} : { nuitka: first.nuitka }),
    limitations,
    coverage: first.coverage,
    complete:
      nodes.length === first.manifest.node_count &&
      occurrences.length === first.manifest.occurrence_count &&
      edges.length === first.manifest.edge_count,
  };
}

function* orderOccurrences(
  rootArtifactId: string,
  occurrences: ArtifactOccurrence[],
  checkpoint: InventoryCheckpoint,
): Generator<void, ArtifactOccurrence[]> {
  sortByStringKey(occurrences, "logical_path");
  for (let start = 0; start < occurrences.length;) {
    if (checkpoint()) yield;
    const path = occurrences[start]!.logical_path;
    let end = start + 1;
    while (occurrences[end]?.logical_path === path) {
      if (checkpoint()) yield;
      end++;
    }
    if (end - start > 1) {
      const group = occurrences.slice(start, end);
      yield* orderDuplicateOccurrences(rootArtifactId, path, group, checkpoint);
      for (let index = start; index < end; index++) {
        if (checkpoint()) yield;
        occurrences[index] = group[index - start]!;
      }
    }
    start = end;
  }
  return occurrences;
}

function* orderDuplicateOccurrences(
  rootArtifactId: string,
  path: string,
  group: ArtifactOccurrence[],
  checkpoint: InventoryCheckpoint,
): Generator<void, void> {
  const ordinalById = new Map<string, number>();
  const kinds = new Set(group.map(({ entry_kind }) => entry_kind));
  for (let ordinal = 0; ordinal < group.length; ordinal++) {
    if (checkpoint()) yield;
    for (const entryKind of kinds)
      ordinalById.set(
        occurrenceIdForLocation({
          rootArtifactId,
          logicalPath: path,
          entryKind,
          ...(ordinal === 0 ? {} : { duplicateOrdinal: ordinal }),
        }),
        ordinal,
      );
  }
  group.sort(
    (left, right) =>
      (ordinalById.get(left.occurrence_id) ?? Number.MAX_SAFE_INTEGER) -
        (ordinalById.get(right.occurrence_id) ?? Number.MAX_SAFE_INTEGER) ||
      compareUnicodeCodePoints(left.occurrence_id, right.occurrence_id),
  );
}

function* validateCompleteInventory(
  inventory: InventorySet,
  nodes: ReadonlyMap<string, ArtifactNode>,
  occurrences: ReadonlyMap<string, ArtifactOccurrence>,
  checkpoint: InventoryCheckpoint,
): Generator<void, void> {
  const rootNode = nodes.get(inventory.manifest.root_artifact_id);
  if (rootNode?.sha256 !== inventory.manifest.root_sha256)
    throw new ArtifactInventoryValidationError(
      "Artifact root node does not match its manifest digest",
    );
  if (artifactRootOccurrence(inventory) === undefined)
    throw new ArtifactInventoryValidationError(
      "Artifact root occurrence does not match its manifest representation",
    );
  let previousPath: string | undefined;
  let ordinal = 0;
  for (const occurrence of inventory.occurrences) {
    if (checkpoint()) yield;
    ordinal = occurrence.logical_path === previousPath ? ordinal + 1 : 0;
    previousPath = occurrence.logical_path;
    validateOccurrence(occurrence, inventory, nodes, occurrences, ordinal);
  }
  for (const edge of inventory.edges) {
    if (checkpoint()) yield;
    validateEdge(edge, nodes, occurrences);
  }
  for (const contradiction of inventory.integrityContradictions) {
    if (checkpoint()) yield;
    if (
      !nodes.has(contradiction.parent_artifact_id) ||
      !occurrences.has(contradiction.occurrence_id)
    )
      throw new ArtifactInventoryValidationError(
        "Integrity contradiction references a missing graph member",
      );
    const expectedId = artifactContradictionId({
      rootArtifactId: inventory.manifest.root_artifact_id,
      logicalPath: contradiction.logical_path,
      integrity: contradiction,
    });
    if (contradiction.contradiction_id !== expectedId)
      throw new ArtifactInventoryValidationError(
        "Integrity contradiction ID does not match its identity",
      );
  }
  if (
    inventory.nodes.length +
      inventory.occurrences.length +
      inventory.edges.length >=
    INVENTORY_CHECKPOINT_ROWS
  )
    yield;
  validateNuitkaReferences(inventory);
  const graphSha256 = artifactGraphDigest({
    nodes: inventory.nodes,
    occurrences: inventory.occurrences,
    edges: inventory.edges,
    contradictions: inventory.integrityContradictions,
  });
  if (graphSha256 !== inventory.manifest.graph_sha256)
    throw new ArtifactInventoryValidationError(
      "Artifact graph commitment does not match its members",
    );
}

const validateNuitkaReferences = (inventory: InventorySet): void => {
  const occurrenceIds = new Set(
    inventory.occurrences.map(({ occurrence_id: id }) => id),
  );
  const nuitka = inventory.nuitka;
  if (nuitka === undefined) return;
  for (const id of nuitka.subject_occurrence_ids)
    if (!occurrenceIds.has(id))
      throw new ArtifactInventoryValidationError(
        "Nuitka inventory subject references a missing graph member",
      );
  nuitka.modules.forEach((module, expected_ref) => {
    if (!occurrenceIds.has(module.owner_occurrence_id))
      throw new ArtifactInventoryValidationError(
        "Nuitka module owner references a missing graph member",
      );
    if (module.module_ref !== expected_ref)
      throw new ArtifactInventoryValidationError(
        "Nuitka module_ref values are not dense zero-based rows",
      );
  });
  for (const constant of nuitka.constants)
    if (constant.module_ref >= nuitka.modules.length)
      throw new ArtifactInventoryValidationError(
        "Nuitka constant references an unknown module_ref",
      );
  const standalone = nuitka.standalone;
  if (standalone === null) return;
  const standaloneReferences = [
    ...standalone.module_occurrence_ids,
    ...standalone.runtime_occurrence_ids,
    ...standalone.data_occurrence_ids,
  ];
  if (
    standalone.entry_occurrence_id !== null &&
    !occurrenceIds.has(standalone.entry_occurrence_id)
  )
    throw new ArtifactInventoryValidationError(
      "Nuitka standalone fact references a missing graph member",
    );
  for (const id of standaloneReferences)
    if (!occurrenceIds.has(id))
      throw new ArtifactInventoryValidationError(
        "Nuitka standalone fact references a missing graph member",
      );
};

const validateOccurrence = (
  occurrence: ArtifactOccurrence,
  inventory: InventorySet,
  nodes: ReadonlyMap<string, ArtifactNode>,
  occurrences: ReadonlyMap<string, ArtifactOccurrence>,
  duplicateOrdinal: number,
): void => {
  if (occurrence.artifact_id !== null && !nodes.has(occurrence.artifact_id))
    throw new ArtifactInventoryValidationError(
      "Artifact occurrence references a missing node",
    );
  if (
    occurrence.parent_occurrence_id !== null &&
    !occurrences.has(occurrence.parent_occurrence_id)
  )
    throw new ArtifactInventoryValidationError(
      "Artifact occurrence references a missing parent",
    );
  const expectedId = occurrenceIdForLocation({
    rootArtifactId: inventory.manifest.root_artifact_id,
    logicalPath: occurrence.logical_path,
    entryKind: occurrence.entry_kind,
    ...(duplicateOrdinal === 0 ? {} : { duplicateOrdinal }),
  });
  if (occurrence.occurrence_id !== expectedId)
    throw new ArtifactInventoryValidationError(
      "Artifact occurrence ID does not match its identity",
    );
};

const validateEdge = (
  edge: ArtifactInventoryResult["edges"][number],
  nodes: ReadonlyMap<string, ArtifactNode>,
  occurrences: ReadonlyMap<string, ArtifactOccurrence>,
): void => {
  const occurrence = occurrences.get(edge.occurrence_id);
  if (
    !nodes.has(edge.parent_artifact_id) ||
    occurrence?.artifact_id === null ||
    occurrence === undefined ||
    !nodes.has(occurrence.artifact_id)
  )
    throw new ArtifactInventoryValidationError(
      "Artifact edge references a missing graph member",
    );
};

const mergeExact = <Value>(
  output: Map<string, Value>,
  key: string,
  value: Value,
  label: string,
): void => {
  const previous = output.get(key);
  if (
    previous !== undefined &&
    canonicalJson(previous, "Artifact inventory") !==
      canonicalJson(value, "Artifact inventory")
  )
    throw new ArtifactInventoryCompositionError(
      `Artifact inventory has conflicting ${label} pages`,
    );
  output.set(key, value);
};

function* assertUnique<Key extends string>(
  values: readonly Record<Key, string>[],
  key: Key,
  label: string,
  checkpoint: InventoryCheckpoint,
): Generator<void, void> {
  const seen = new Set<string>();
  for (const row of values) {
    if (checkpoint()) yield;
    if (seen.has(row[key]))
      throw new ArtifactInventoryValidationError(
        `Artifact inventory contains a duplicate ${label}`,
      );
    seen.add(row[key]);
  }
}
