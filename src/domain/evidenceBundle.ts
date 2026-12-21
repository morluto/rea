import { addToMapSet } from "./addToMapSet.js";
import { appendToMapList } from "./appendToMapList.js";
import { InvalidResidualUnknownGraphError } from "./residualUnknownGraphError.js";
import { withEvidenceSubjectDeclaration } from "./evidenceSubject.js";
import { digestSchema } from "./digests.js";
import { EvidenceIntegrityError } from "./evidenceErrors.js";
import {
  AnalysisInputError,
  type AnalysisInputIssue,
} from "./analysisErrorCore.js";
import { err, ok, type Result } from "./result.js";
import { describeValidationFailure } from "./validationFailure.js";
import { equalJsonText } from "./jsonSerialization.js";
import { z } from "zod";
import {
  canonicalJsonSerializer,
  createCanonicalKeyEncoder,
} from "./canonicalDigest.js";
import { sortByStringKey, uniqueSortedBy } from "./canonicalOrdering.js";

import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";

import {
  authenticateParsedEvidence,
  detachedEvidenceSchema,
  evidenceFileTarget,
  evidenceSchema,
  immutableEvidence,
  indexEvidenceById,
  ownedEvidenceSchema,
  parseEvidence,
  providerSchema,
  type Evidence,
} from "./evidence.js";
import {
  residualUnknownSchema,
  type ResidualUnknown,
} from "./residualUnknown.js";
import { freezeJsonSnapshot } from "./immutableJson.js";
import {
  admitEvidenceBundleFormat,
  EVIDENCE_FORMAT_REVISION,
  evidenceFormatSchema,
  RECREATE_EVIDENCE_GUIDANCE,
  isUnsupportedEvidenceFormat,
  type UnsupportedEvidenceFormat,
} from "./evidenceFormat.js";

const artifactManifestBaseSchema = z.strictObject({
  digest: z.strictObject({ sha256: digestSchema }),
});
const artifactManifestSchema = withEvidenceSubjectDeclaration(
  artifactManifestBaseSchema,
);
const providerManifestSchema = providerSchema;
const environmentManifestSchema = evidenceSchema.shape.environment.unwrap();
const scenarioManifestSchema = z.strictObject({
  evidence_id: evidenceSchema.shape.evidence_id,
  operation: z.string().min(1),
  authority: z.literal("controlled-replay"),
});
const captureManifestSchema = z.strictObject({
  evidence_id: evidenceSchema.shape.evidence_id,
  predicate_type: z.string().min(1),
});

export const evidenceBundleSchema = z.strictObject({
  evidence_format: evidenceFormatSchema,
  artifacts: z.array(artifactManifestSchema),
  providers: z.array(providerManifestSchema),
  environments: z.array(environmentManifestSchema),
  scenarios: z.array(scenarioManifestSchema),
  captures: z.array(captureManifestSchema),
  unknowns: z.array(residualUnknownSchema),
  records: z.array(evidenceSchema),
});

export const detachedEvidenceBundleSchema = evidenceBundleSchema.extend({
  records: z.array(detachedEvidenceSchema),
});

const ownedEvidenceBundleSchema = evidenceBundleSchema.extend({
  records: z.array(ownedEvidenceSchema),
});

export type EvidenceBundle = z.infer<typeof evidenceBundleSchema>;
const immutableBundles = new WeakMap<object, EvidenceBundle>();

export const isImmutableEvidenceBundle = (
  input: unknown,
): input is EvidenceBundle =>
  typeof input === "object" && input !== null && immutableBundles.has(input);

class NonCanonicalEvidenceBundleError extends TypeError {
  constructor(readonly sections: readonly string[]) {
    super(`Evidence bundle sections are not canonical: ${sections.join(", ")}`);
    this.name = "NonCanonicalEvidenceBundleError";
  }
}

class DuplicateEvidenceRecordError extends TypeError {
  constructor() {
    super("Evidence bundle contains duplicate record IDs");
    this.name = "DuplicateEvidenceRecordError";
  }
}

export const createImmutableEvidenceBundle = (
  records: readonly Evidence[],
  unknowns: readonly ResidualUnknown[] = [],
): EvidenceBundle => {
  const checkedRecords = records.map(immutableEvidence);
  if (
    new Set(checkedRecords.map(({ evidence_id }) => evidence_id)).size !==
    checkedRecords.length
  )
    throw new DuplicateEvidenceRecordError();
  const checkedUnknowns = unknowns.map((unknown) =>
    residualUnknownSchema.parse(unknown),
  );
  validateUnknownGraph(checkedUnknowns, checkedRecords);
  const bundle = freezeJsonSnapshot(
    createEvidenceBundle(checkedRecords, checkedUnknowns),
  );
  immutableBundles.set(bundle, bundle);
  return bundle;
};

export const createEvidenceBundle = (
  records: readonly Evidence[],
  unknowns: readonly ResidualUnknown[] = [],
): EvidenceBundle => {
  const sortedRecords = sortByStringKey([...records], "evidence_id");
  return {
    evidence_format: EVIDENCE_FORMAT_REVISION,
    artifacts: uniqueSortedBy(
      sortedRecords.flatMap((record) => {
        const file = evidenceFileTarget(record);
        return file === undefined
          ? []
          : [
              artifactManifestSchema.parse({
                digest: { sha256: file.sha256 },
                format: file.format,
                architecture: file.architecture,
              }),
            ];
      }),
      JSON.stringify,
    ),
    providers: uniqueSortedBy(
      sortedRecords.map(({ provider }) => provider),
      JSON.stringify,
    ),
    environments: uniqueSortedBy(
      sortedRecords.flatMap(({ environment }) =>
        environment === null ? [] : [environment],
      ),
      JSON.stringify,
    ),
    scenarios: sortedRecords.flatMap((evidence) =>
      evidence.authority === "controlled-replay"
        ? [
            {
              evidence_id: evidence.evidence_id,
              operation: evidence.operation,
              authority: evidence.authority,
            },
          ]
        : [],
    ),
    captures: sortedRecords.flatMap((evidence) =>
      evidence.predicate_type === "rea.process-capture"
        ? [
            {
              evidence_id: evidence.evidence_id,
              predicate_type: evidence.predicate_type,
            },
          ]
        : [],
    ),
    unknowns: [...unknowns].sort(
      (left, right) =>
        compareUnicodeCodePoints(left.unknown_id, right.unknown_id) ||
        left.revision - right.revision,
    ),
    records: sortedRecords,
  };
};

export const groupUnknownHistories = (unknowns: readonly ResidualUnknown[]) => {
  const groups = new Map<string, ResidualUnknown[]>();
  for (const unknown of unknowns)
    appendToMapList(groups, unknown.unknown_id, unknown);
  return groups;
};

const linkedEvidenceClosure = (
  recordsById: ReadonlyMap<string, Evidence>,
  seedIds: Iterable<string>,
): Set<string> => {
  const selected = new Set<string>();
  const pending: Evidence[] = [];
  const enqueue = (id: string) => {
    if (selected.has(id)) return;
    const record = recordsById.get(id);
    if (record === undefined) return;
    selected.add(id);
    pending.push(record);
  };
  for (const id of seedIds) enqueue(id);
  while (pending.length > 0) {
    const record = pending.pop();
    if (record === undefined) break;
    for (const linkedId of record.evidence_links) enqueue(linkedId);
  }
  return selected;
};

export const evidenceBundleForEvidenceIds = (
  bundle: EvidenceBundle,
  evidenceIds: readonly string[],
): Result<EvidenceBundle, AnalysisInputError> => {
  const recordsById = indexEvidenceById(bundle.records);
  const issues: AnalysisInputIssue[] = [];
  for (const [index, evidenceId] of evidenceIds.entries()) {
    if (recordsById.has(evidenceId)) continue;
    issues.push({
      path: ["evidence_ids", index],
      reason: "invalid_value",
      message: `Evidence ${evidenceId} is not retained in this session. Select retained Evidence IDs from get_evidence_bundle detail summary or omit evidence_ids to export the complete session.`,
      observed: evidenceId,
    });
  }
  if (issues.length > 0)
    return err(
      new AnalysisInputError(
        "export_evidence_bundle",
        {
          conformsToInputContract: true,
          userMessage:
            "Evidence IDs were not found in this session. Select only retained Evidence IDs, or omit evidence_ids to export the complete session.",
          remediationAction:
            "Call get_evidence_bundle to list retained Evidence IDs, retry evidence_ids with IDs from that bundle, or omit evidence_ids to export the complete session.",
        },
        issues,
      ),
    );
  const selectedIds = linkedEvidenceClosure(recordsById, evidenceIds);
  const selectedRecords = bundle.records.filter(({ evidence_id }) =>
    selectedIds.has(evidence_id),
  );
  const missingLinks: AnalysisInputIssue[] = [];
  for (const record of selectedRecords)
    for (const linkedId of record.evidence_links)
      if (!selectedIds.has(linkedId))
        missingLinks.push({
          path: ["evidence_ids"],
          reason: "invalid_value",
          message: `Selected Evidence ${record.evidence_id} links to ${linkedId}, which is not retained in this session, so its linked closure cannot be completed. Import the missing record or omit evidence_ids to export the complete session.`,
          observed: {
            evidence_id: record.evidence_id,
            linked_evidence_id: linkedId,
          },
        });
  if (missingLinks.length > 0)
    return err(
      new AnalysisInputError(
        "export_evidence_bundle",
        {
          conformsToInputContract: true,
          userMessage:
            "Selected Evidence links to records that are not retained in this session. Import them, select different Evidence, or omit evidence_ids to export the complete session.",
          remediationAction:
            "Call import_evidence_bundle with a bundle containing the missing linked Evidence, select Evidence whose links are retained, or omit evidence_ids to export the complete session.",
        },
        missingLinks,
      ),
    );
  return ok(createImmutableEvidenceBundle(selectedRecords, []));
};

export const evidenceBundleForTarget = (
  bundle: EvidenceBundle,
  sha256: string,
  ownership?: "immutable",
): EvidenceBundle => {
  const recordsById = indexEvidenceById(bundle.records);
  const histories = groupUnknownHistories(bundle.unknowns);
  const retained = new Set<string>();
  const dependents = new Map<string, Set<string>>();
  const relationships = new Map<string, Set<string>>();
  for (const [id, history] of histories) {
    const eligible = history.every((unknown) => {
      if (unknown.scope_digest !== sha256) return false;
      const mutationEvidenceIds = new Set(unknown.mutation_evidence_ids);
      return referencedEvidenceIds(unknown).every((evidenceId) => {
        const record = recordsById.get(evidenceId);
        return (
          (record !== undefined &&
            evidenceFileTarget(record)?.sha256 === sha256) ||
          (mutationEvidenceIds.has(evidenceId) &&
            record?.predicate_type === "rea.residual-unknown-mutation")
        );
      });
    });
    if (!eligible) continue;
    retained.add(id);
    const relatedIds = new Set(
      history.flatMap((unknown) =>
        unknown.relationships.map(({ unknown_id }) => unknown_id),
      ),
    );
    relationships.set(id, relatedIds);
    for (const relatedId of relatedIds) addToMapSet(dependents, relatedId, id);
  }
  const pending: string[] = [];
  for (const [id, relatedIds] of relationships)
    if ([...relatedIds].some((relatedId) => !retained.has(relatedId)))
      pending.push(id);
  for (let index = 0; index < pending.length; index += 1) {
    const id = pending[index];
    if (id === undefined || !retained.delete(id)) continue;
    for (const dependent of dependents.get(id) ?? []) pending.push(dependent);
  }
  const unknowns = bundle.unknowns.filter((unknown) =>
    retained.has(unknown.unknown_id),
  );
  const mutationIds = new Set(
    unknowns.flatMap(({ mutation_evidence_ids: ids }) => ids),
  );
  const selectedIds = linkedEvidenceClosure(
    recordsById,
    bundle.records
      .filter(
        (record) =>
          evidenceFileTarget(record)?.sha256 === sha256 ||
          mutationIds.has(record.evidence_id),
      )
      .map((record) => record.evidence_id),
  );
  if (
    ownership === "immutable" &&
    isImmutableEvidenceBundle(bundle) &&
    selectedIds.size === bundle.records.length &&
    unknowns.length === bundle.unknowns.length
  )
    return bundle;
  return createEvidenceBundle(
    bundle.records.filter((record) => selectedIds.has(record.evidence_id)),
    unknowns,
  );
};

export const referencedEvidenceIds = (
  unknown: ResidualUnknown,
): readonly string[] => [
  ...unknown.supporting_evidence_ids,
  ...unknown.contradicting_evidence_ids,
  ...unknown.mutation_evidence_ids,
  ...(unknown.resolution?.evidence_ids ?? []),
];

type EvidenceBundleValidationFailure =
  | UnsupportedEvidenceFormat
  | z.ZodError
  | DuplicateEvidenceRecordError
  | InvalidResidualUnknownGraphError
  | NonCanonicalEvidenceBundleError;

export type EvidenceBundleFailure = {
  readonly kind: "single-record" | "unsupported-format" | "invalid-bundle";
  readonly message: string;
  readonly cause: EvidenceBundleValidationFailure;
};

const describeEvidenceBundleFailure = (
  input: unknown,
  cause: EvidenceBundleValidationFailure,
): EvidenceBundleFailure => {
  try {
    const record = parseEvidence(input);
    return {
      kind: "single-record",
      cause,
      message: `Expected an Evidence bundle with records and manifest arrays, but this JSON is one Evidence record (${record.evidence_id}). Export a session bundle with the MCP export_evidence_bundle tool and supply that file.`,
    };
  } catch (recordFailure: unknown) {
    if (
      !(recordFailure instanceof z.ZodError) &&
      !isUnsupportedEvidenceFormat(recordFailure)
    )
      throw recordFailure;
    if (isUnsupportedEvidenceFormat(cause))
      return { kind: "unsupported-format", cause, message: cause.message };
    return {
      kind: "invalid-bundle",
      cause,
      message:
        cause instanceof z.ZodError
          ? `Evidence bundle does not match the bundle schema ${describeValidationFailure(cause)}. Supply an unmodified bundle produced by this REA release. ${RECREATE_EVIDENCE_GUIDANCE}`
          : `Evidence bundle validation failed: ${describeValidationFailure(cause)}. Recreate or re-export the bundle, then try again.`,
    };
  }
};

export const parseEvidenceBundle = (input: unknown): EvidenceBundle => {
  return parseBundle(input, false);
};

export const parseImmutableEvidenceBundle = (input: unknown): EvidenceBundle =>
  parseBundle(input, true);

export const safeParseEvidenceBundle = (
  input: unknown,
): Result<EvidenceBundle, EvidenceBundleFailure> => readBundle(input, false);

export const safeParseImmutableEvidenceBundle = (
  input: unknown,
): Result<EvidenceBundle, EvidenceBundleFailure> => readBundle(input, true);

export const safeParseOwnedEvidenceBundle = (
  input: unknown,
  seal: boolean,
): Result<EvidenceBundle, EvidenceBundleFailure> =>
  readBundle(input, seal, ownedEvidenceBundleSchema);

const parseBundle = (
  input: unknown,
  seal: boolean,
  schema: z.ZodType<EvidenceBundle> = evidenceBundleSchema,
): EvidenceBundle => {
  if (typeof input === "object" && input !== null) {
    const owned = immutableBundles.get(input);
    if (owned !== undefined) return owned;
  }
  admitEvidenceBundleFormat(input);
  return authenticateBundle(schema.parse(input), seal);
};

export const singleEvidenceRecordIssue = (
  path: readonly (string | number)[],
  message: string,
): AnalysisInputIssue => ({
  path,
  reason: "invalid_value",
  message,
  observed: { detected_kind: "evidence-record" },
});

export const readEvidenceBundle = (
  input: unknown,
  context: {
    readonly operation: string;
    readonly path: readonly (string | number)[];
  },
): Result<EvidenceBundle, AnalysisInputError | EvidenceIntegrityError> => {
  const parsed = safeParseEvidenceBundle(input);
  if (parsed.ok) return parsed;
  const { cause, kind, message } = parsed.error;
  if (kind === "single-record")
    return err(
      new AnalysisInputError(
        context.operation,
        { cause, userMessage: message, remediationAction: message },
        [singleEvidenceRecordIssue(context.path, message)],
      ),
    );
  return err(
    new EvidenceIntegrityError(cause.message, {
      cause,
      userMessage: message,
    }),
  );
};

const readBundle = (
  input: unknown,
  seal: boolean,
  schema: z.ZodType<EvidenceBundle> = evidenceBundleSchema,
): Result<EvidenceBundle, EvidenceBundleFailure> => {
  try {
    return ok(parseBundle(input, seal, schema));
  } catch (cause: unknown) {
    if (
      !isUnsupportedEvidenceFormat(cause) &&
      !(cause instanceof z.ZodError) &&
      !(cause instanceof DuplicateEvidenceRecordError) &&
      !(cause instanceof InvalidResidualUnknownGraphError) &&
      !(cause instanceof NonCanonicalEvidenceBundleError)
    )
      throw cause;
    return err(describeEvidenceBundleFailure(input, cause));
  }
};

export const authenticateParsedEvidenceBundle = (
  parsed: EvidenceBundle,
): EvidenceBundle => authenticateBundle(parsed, false);

const authenticateBundle = (
  parsed: EvidenceBundle,
  seal: boolean,
): EvidenceBundle => {
  const recordIds = parsed.records.map(({ evidence_id: id }) => id);
  if (new Set(recordIds).size !== recordIds.length)
    throw new DuplicateEvidenceRecordError();
  validateUnknownGraph(parsed.unknowns, parsed.records);
  const keys =
    parsed.records.length > 1 ? createCanonicalKeyEncoder() : undefined;
  const canonical = createEvidenceBundle(
    parsed.records.map((record, index) => {
      try {
        return authenticateParsedEvidence(record, seal, keys);
      } catch (cause: unknown) {
        if (cause instanceof z.ZodError)
          throw new z.ZodError(
            cause.issues.map((issue) => ({
              ...issue,
              path: ["records", index, ...issue.path],
            })),
          );
        throw cause;
      }
    }),
    parsed.unknowns,
  );
  const differingSections: (keyof EvidenceBundle)[] = [];
  for (const section of Object.keys(canonical) as (keyof EvidenceBundle)[]) {
    if (section === "records") {
      let sameOrder = parsed.records.length === canonical.records.length;
      if (sameOrder) {
        for (let index = 0; index < parsed.records.length; index += 1) {
          if (parsed.records[index] !== canonical.records[index]) {
            sameOrder = false;
            break;
          }
        }
      }
      if (!sameOrder && !equalJsonText(parsed.records, canonical.records))
        differingSections.push("records");
    } else if (!equalJsonText(parsed[section], canonical[section])) {
      differingSections.push(section);
    }
  }
  if (differingSections.length > 0)
    throw new NonCanonicalEvidenceBundleError(differingSections);
  if (seal) {
    freezeJsonSnapshot(canonical);
    immutableBundles.set(canonical, canonical);
  }
  return canonical;
};

const validateUnknownGraph = (
  unknowns: readonly ResidualUnknown[],
  records: readonly Evidence[],
): void => {
  const evidenceById = indexEvidenceById(records);
  const histories = groupUnknownHistories(unknowns);
  const unknownById = new Map<string, ResidualUnknown>();
  for (const [id, unordered] of histories) {
    const history = [...unordered].sort(
      (left, right) => left.revision - right.revision,
    );
    for (const [index, revision] of history.entries()) {
      if (revision.revision !== index + 1)
        throw new InvalidResidualUnknownGraphError({
          kind: "history_gap",
          unknown_id: id,
        });
      if (
        index > 0 &&
        revision.previous_revision_digest !==
          history[index - 1]?.revision_digest
      )
        throw new InvalidResidualUnknownGraphError({
          kind: "revision_chain",
          unknown_id: id,
        });
    }
    const head = history.at(-1);
    if (head === undefined)
      throw new TypeError("Residual unknown revision history is empty");
    unknownById.set(id, head);
  }
  for (const unknown of unknowns)
    validateUnknownReferences(unknown, evidenceById, unknownById);
  rejectDependencyCycles(unknownById);
};

const validateVerifiedResolution = (
  unknown: ResidualUnknown,
  evidenceById: Pick<ReadonlyMap<string, Evidence>, "get">,
): void => {
  if (unknown.contradicting_evidence_ids.length > 0)
    throw new InvalidResidualUnknownGraphError({
      kind: "contradicting_evidence",
      unknown_id: unknown.unknown_id,
    });
  const qualifies = unknown.resolution?.evidence_ids.some((evidenceId) => {
    const evidence = evidenceById.get(evidenceId);
    return (
      unknown.supporting_evidence_ids.includes(evidenceId) &&
      evidence !== undefined &&
      evidence.predicate_type !== "rea.residual-unknown-mutation" &&
      evidenceQualifies(unknown, evidence)
    );
  });
  if (qualifies !== true)
    throw new InvalidResidualUnknownGraphError({
      kind: "resolution_unproven",
      unknown_id: unknown.unknown_id,
    });
};

const validateUnknownReferences = (
  unknown: ResidualUnknown,
  evidenceById: Pick<ReadonlyMap<string, Evidence>, "get" | "has">,
  knownUnknowns: ReadonlyMap<string, ResidualUnknown>,
): void => {
  for (const evidenceId of referencedEvidenceIds(unknown))
    if (!evidenceById.has(evidenceId))
      throw new InvalidResidualUnknownGraphError({
        kind: "missing_evidence",
        unknown_id: unknown.unknown_id,
        evidence_id: evidenceId,
      });
  for (const relationship of unknown.relationships)
    if (
      relationship.unknown_id !== unknown.unknown_id &&
      !knownUnknowns.has(relationship.unknown_id)
    )
      throw new InvalidResidualUnknownGraphError({
        kind: "missing_unknown",
        unknown_id: unknown.unknown_id,
        related_unknown_id: relationship.unknown_id,
      });
  if (unknown.resolution?.disposition === "verified")
    validateVerifiedResolution(unknown, evidenceById);
};

export const validateResidualUnknownAddition = (
  unknown: ResidualUnknown,
  evidenceById: Pick<ReadonlyMap<string, Evidence>, "get" | "has">,
  currentHeads: ReadonlyMap<string, ResidualUnknown>,
): void => {
  const current = currentHeads.get(unknown.unknown_id);
  if (
    current === undefined
      ? unknown.revision !== 1 || unknown.previous_revision_digest !== null
      : unknown.revision !== current.revision + 1 ||
        unknown.previous_revision_digest !== current.revision_digest
  )
    throw new InvalidResidualUnknownGraphError({
      kind: "revision_chain",
      unknown_id: unknown.unknown_id,
    });
  validateUnknownReferences(unknown, evidenceById, currentHeads);
  if (current !== undefined) {
    const dependencies = unknown.relationships
      .filter((relationship) => relationship.type === "depends-on")
      .map(({ unknown_id }) => unknown_id);
    if (
      dependencies.length > 0 &&
      reachesUnknown(dependencies, unknown.unknown_id, currentHeads, unknown)
    )
      throw new InvalidResidualUnknownGraphError({
        kind: "dependency_cycle",
        unknown_id: unknown.unknown_id,
      });
  }
};

const reachesUnknown = (
  starts: readonly string[],
  goal: string,
  currentHeads: ReadonlyMap<string, ResidualUnknown>,
  candidate: ResidualUnknown,
): boolean => {
  const pending = [...starts];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined) break;
    if (id === goal) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const unknown =
      id === candidate.unknown_id ? candidate : currentHeads.get(id);
    if (unknown === undefined) continue;
    for (const relationship of unknown.relationships)
      if (relationship.type === "depends-on")
        pending.push(relationship.unknown_id);
  }
  return false;
};

const evidenceQualifies = (
  unknown: ResidualUnknown,
  evidence: Evidence,
): boolean => {
  if (
    unknown.required_authority !== null &&
    evidence.authority !== unknown.required_authority
  )
    return false;
  const confidenceRank = { inferred: 1, derived: 2, observed: 3 } as const;
  if (
    confidenceRank[evidence.confidence] <
    confidenceRank[unknown.required_confidence]
  )
    return false;
  const requirement = unknown.required_environment;
  if (requirement === null) return true;
  if (evidence.environment === null) return false;
  return (
    (requirement.id === null || requirement.id === evidence.environment.id) &&
    (requirement.platform === null ||
      requirement.platform === evidence.environment.platform) &&
    (requirement.architecture === null ||
      requirement.architecture === evidence.environment.architecture) &&
    (requirement.isolation === null ||
      requirement.isolation === evidence.environment.isolation)
  );
};

const rejectDependencyCycles = (
  unknownById: ReadonlyMap<string, ResidualUnknown>,
): void => {
  const visited = new Set<string>();
  const active = new Set<string>();
  const pending: {
    readonly id: string;
    readonly relationships: ResidualUnknown["relationships"];
    nextRelationship: number;
  }[] = [];
  for (const root of unknownById.keys()) {
    if (visited.has(root)) continue;
    const rootUnknown = unknownById.get(root);
    if (rootUnknown === undefined)
      throw new TypeError("Residual unknown dependency graph is inconsistent");
    active.add(root);
    pending.push({
      id: root,
      relationships: rootUnknown.relationships,
      nextRelationship: 0,
    });
    while (pending.length > 0) {
      const frame = pending[pending.length - 1];
      if (frame === undefined) break;
      let descended = false;
      while (frame.nextRelationship < frame.relationships.length) {
        const relationship = frame.relationships[frame.nextRelationship];
        frame.nextRelationship += 1;
        if (relationship?.type !== "depends-on") continue;
        const dependency = relationship.unknown_id;
        if (active.has(dependency))
          throw new InvalidResidualUnknownGraphError({
            kind: "dependency_cycle",
            unknown_id: dependency,
          });
        if (visited.has(dependency)) continue;
        const unknown = unknownById.get(dependency);
        if (unknown === undefined)
          throw new TypeError(
            "Residual unknown dependency graph is inconsistent",
          );
        active.add(dependency);
        pending.push({
          id: dependency,
          relationships: unknown.relationships,
          nextRelationship: 0,
        });
        descended = true;
        break;
      }
      if (descended) continue;
      pending.pop();
      active.delete(frame.id);
      visited.add(frame.id);
    }
  }
};

/** Encode an already-authenticated bundle as byte-stable RFC 8785 canonical JSON. */
export const serializeValidatedEvidenceBundle =
  canonicalJsonSerializer<EvidenceBundle>(
    "Evidence bundle canonicalization failed",
  );

/** Encode a validated bundle as byte-stable RFC 8785 canonical JSON. */
export const serializeEvidenceBundle = (bundle: EvidenceBundle): string =>
  serializeValidatedEvidenceBundle(parseEvidenceBundle(bundle));
