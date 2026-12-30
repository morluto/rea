import { asRecord } from "../kernel/isRecord.js";
import { quotedExcerpt } from "./excerpt.js";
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
import {
  describeValidationFailure,
  firstValidationIssue,
} from "./validationFailure.js";
import { equalJsonText } from "./jsonSerialization.js";
import { z } from "zod";
import {
  canonicalJsonSerializer,
  createCanonicalKeyEncoder,
} from "./canonicalDigest.js";
import { compareUnicodeCodePoints } from "./unicodeCodePointOrder.js";
import {
  compareUtf16Strings,
  containsSurrogateCodeUnit,
  sortRowsSteps,
} from "./canonicalOrdering.js";

import {
  authenticateParsedEvidence,
  detachedEvidenceSchema,
  evidenceFileTarget,
  evidenceSchema,
  immutableEvidence,
  ownedEvidenceSchema,
  parseEvidence,
  providerSchema,
  type Evidence,
} from "./evidence.js";
import {
  residualUnknownSchema,
  type ResidualUnknown,
} from "./residualUnknown.js";
import {
  freezeJsonSnapshot,
  freezeOwnedJsonSnapshotSteps,
} from "./immutableJson.js";
import {
  admitEvidenceBundleFormat,
  EVIDENCE_FORMAT_REVISION,
  evidenceFormatSchema,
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

const BUNDLE_BATCH_SIZE = 256;
type BundleCheckpoint = () => boolean;

const bundleCheckpoint = (
  cooperative: boolean,
): BundleCheckpoint | undefined => {
  let examined = 0;
  return cooperative ? () => ++examined % BUNDLE_BATCH_SIZE === 0 : undefined;
};

const completeBundleSteps = <Value>(steps: Generator<void, Value>): Value => {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

function* sortedManifest<Value>(
  values: ReadonlyMap<string, Value>,
  checkpoint: BundleCheckpoint | undefined,
): Generator<void, Value[]> {
  const entries: [string, Value][] = [];
  let compareKeys = compareUtf16Strings;
  for (const entry of values) {
    if (checkpoint?.()) yield;
    if (containsSurrogateCodeUnit(entry[0]))
      compareKeys = compareUnicodeCodePoints;
    entries.push(entry);
  }
  const ordered = yield* sortRowsSteps(
    entries,
    ([left], [right]) => compareKeys(left, right),
    checkpoint,
  );
  const manifest: Value[] = [];
  for (const [, value] of ordered) {
    if (checkpoint?.()) yield;
    manifest.push(value);
  }
  return manifest;
}

export const createImmutableEvidenceBundle = (
  records: readonly Evidence[],
  unknowns: readonly ResidualUnknown[] = [],
): EvidenceBundle =>
  completeBundleSteps(
    createImmutableEvidenceBundleSteps(records, unknowns, false),
  );

export function* createImmutableEvidenceBundleSteps(
  records: readonly Evidence[],
  unknowns: readonly ResidualUnknown[] = [],
  cooperative = true,
): Generator<void, EvidenceBundle> {
  const checkpoint = bundleCheckpoint(cooperative);
  const checkedRecords: Evidence[] = [];
  const evidenceById = new Map<string, Evidence>();
  for (const record of records) {
    if (checkpoint?.()) yield;
    const checked = immutableEvidence(record);
    checkedRecords.push(checked);
    evidenceById.set(checked.evidence_id, checked);
  }
  if (evidenceById.size !== checkedRecords.length)
    throw new DuplicateEvidenceRecordError();

  const checkedUnknowns: ResidualUnknown[] = [];
  for (const unknown of unknowns) {
    if (checkpoint?.()) yield;
    checkedUnknowns.push(residualUnknownSchema.parse(unknown));
  }
  yield* validateUnknownGraphSteps(checkedUnknowns, evidenceById, checkpoint);
  const bundle = yield* assembleEvidenceBundle(
    checkedRecords,
    checkedUnknowns,
    checkpoint,
  );
  if (cooperative) {
    yield* freezeOwnedJsonSnapshotSteps(bundle);
    yield;
  } else freezeJsonSnapshot(bundle);
  immutableBundles.set(bundle, bundle);
  return bundle;
}

export const createEvidenceBundle = (
  records: readonly Evidence[],
  unknowns: readonly ResidualUnknown[] = [],
): EvidenceBundle =>
  completeBundleSteps(assembleEvidenceBundle([...records], [...unknowns]));

const compareUnknownRevisions = (
  left: ResidualUnknown,
  right: ResidualUnknown,
): number =>
  compareUnicodeCodePoints(left.unknown_id, right.unknown_id) ||
  left.revision - right.revision;

function* assembleEvidenceBundle(
  records: Evidence[],
  unknowns: ResidualUnknown[],
  checkpoint?: BundleCheckpoint,
): Generator<void, EvidenceBundle> {
  let compareIds = compareUtf16Strings;
  for (const record of records) {
    if (checkpoint?.()) yield;
    if (containsSurrogateCodeUnit(record.evidence_id)) {
      compareIds = compareUnicodeCodePoints;
      break;
    }
  }
  const sortedRecords = yield* sortRowsSteps(
    records,
    (left, right) => compareIds(left.evidence_id, right.evidence_id),
    checkpoint,
  );
  const artifacts = new Map<string, EvidenceBundle["artifacts"][number]>();
  const latestByDigest = new Map<string, EvidenceBundle["artifacts"][number]>();
  const addArtifact = (record: Evidence): void => {
    const file = evidenceFileTarget(record);
    if (file === undefined) return;
    const { sha256, format, architecture } = file;
    const previous = latestByDigest.get(sha256);
    if (
      previous !== undefined &&
      previous.format === format &&
      previous.architecture === architecture
    )
      return;
    const declaration = { digest: { sha256 }, format, architecture };
    const known =
      previous !== undefined &&
      typeof format === "string" &&
      (architecture === null || typeof architecture === "string")
        ? artifacts.get(JSON.stringify(declaration))
        : undefined;
    const artifact = known ?? artifactManifestSchema.parse(declaration);
    latestByDigest.set(sha256, artifact);
    if (known === undefined) artifacts.set(JSON.stringify(artifact), artifact);
  };
  const providers = new Map<string, EvidenceBundle["providers"][number]>();
  const environments = new Map<
    string,
    EvidenceBundle["environments"][number]
  >();
  const scenarios: EvidenceBundle["scenarios"] = [];
  const captures: EvidenceBundle["captures"] = [];
  for (const record of sortedRecords) {
    if (checkpoint?.()) yield;
    addArtifact(record);
    providers.set(JSON.stringify(record.provider), record.provider);
    if (record.environment !== null)
      environments.set(JSON.stringify(record.environment), record.environment);
    if (record.authority === "controlled-replay")
      scenarios.push({
        evidence_id: record.evidence_id,
        operation: record.operation,
        authority: record.authority,
      });
    if (record.predicate_type === "rea.process-capture")
      captures.push({
        evidence_id: record.evidence_id,
        predicate_type: record.predicate_type,
      });
  }
  return {
    evidence_format: EVIDENCE_FORMAT_REVISION,
    artifacts: yield* sortedManifest(artifacts, checkpoint),
    providers: yield* sortedManifest(providers, checkpoint),
    environments: yield* sortedManifest(environments, checkpoint),
    scenarios,
    captures,
    unknowns: yield* sortRowsSteps(
      unknowns,
      compareUnknownRevisions,
      checkpoint,
    ),
    records: sortedRecords,
  };
}

export const groupUnknownHistories = (unknowns: readonly ResidualUnknown[]) =>
  completeBundleSteps(groupUnknownHistoriesSteps(unknowns));

function* groupUnknownHistoriesSteps(
  unknowns: readonly ResidualUnknown[],
  checkpoint?: BundleCheckpoint,
): Generator<void, Map<string, ResidualUnknown[]>> {
  const groups = new Map<string, ResidualUnknown[]>();
  for (const unknown of unknowns) {
    if (checkpoint?.()) yield;
    appendToMapList(groups, unknown.unknown_id, unknown);
  }
  return groups;
}

export const evidenceBundleForTarget = (
  bundle: EvidenceBundle,
  sha256: string,
  ownership?: "immutable",
): EvidenceBundle =>
  completeBundleSteps(
    evidenceBundleForTargetSteps(bundle, sha256, ownership, false),
  );

export function* evidenceBundleForTargetSteps(
  bundle: EvidenceBundle,
  sha256: string,
  ownership?: "immutable",
  cooperative = true,
): Generator<void, EvidenceBundle> {
  const checkpoint = bundleCheckpoint(cooperative);
  const recordsById = new Map<string, Evidence>();
  for (const record of bundle.records) {
    if (checkpoint?.()) yield;
    recordsById.set(record.evidence_id, record);
  }
  const { unknowns, mutationIds } = yield* unknownsForTargetSteps(
    bundle.unknowns,
    recordsById,
    sha256,
    checkpoint,
  );
  const selectedIds = yield* targetEvidenceIdsSteps(
    bundle.records,
    recordsById,
    { sha256, mutationIds },
    checkpoint,
  );
  if (
    ownership === "immutable" &&
    isImmutableEvidenceBundle(bundle) &&
    selectedIds.size === bundle.records.length &&
    unknowns.length === bundle.unknowns.length
  )
    return bundle;
  const records: Evidence[] = [];
  for (const record of bundle.records) {
    if (checkpoint?.()) yield;
    if (selectedIds.has(record.evidence_id)) records.push(record);
  }
  return yield* assembleEvidenceBundle(records, unknowns, checkpoint);
}

function* targetEvidenceIdsSteps(
  records: readonly Evidence[],
  recordsById: ReadonlyMap<string, Evidence>,
  { sha256, mutationIds }: { sha256: string; mutationIds: ReadonlySet<string> },
  checkpoint?: BundleCheckpoint,
): Generator<void, Set<string>> {
  const selectedIds = new Set<string>();
  for (const record of records) {
    if (checkpoint?.()) yield;
    if (
      evidenceFileTarget(record)?.sha256 === sha256 ||
      mutationIds.has(record.evidence_id)
    )
      selectedIds.add(record.evidence_id);
  }
  for (const id of selectedIds) {
    if (checkpoint?.()) yield;
    for (const linkedId of recordsById.get(id)?.evidence_links ?? []) {
      if (checkpoint?.()) yield;
      if (recordsById.has(linkedId)) selectedIds.add(linkedId);
    }
  }
  return selectedIds;
}

function* unknownRevisionMatchesTargetSteps(
  unknown: ResidualUnknown,
  recordsById: ReadonlyMap<string, Evidence>,
  sha256: string,
  checkpoint?: BundleCheckpoint,
): Generator<void, boolean> {
  if (unknown.scope_digest !== sha256) return false;
  const mutationIds = new Set<string>();
  for (const id of unknown.mutation_evidence_ids) {
    if (checkpoint?.()) yield;
    mutationIds.add(id);
  }
  for (const references of evidenceReferenceLists(unknown))
    for (const id of references) {
      if (checkpoint?.()) yield;
      const record = recordsById.get(id);
      if (record === undefined) return false;
      if (evidenceFileTarget(record)?.sha256 === sha256) continue;
      if (
        mutationIds.has(id) &&
        record.predicate_type === "rea.residual-unknown-mutation"
      )
        continue;
      return false;
    }
  return true;
}

function* pruneUnknownHistoryDependenciesSteps(
  retained: Map<string, ResidualUnknown[]>,
  checkpoint?: BundleCheckpoint,
): Generator<void> {
  const dependents = new Map<string, Set<string>>();
  const pending: string[] = [];
  for (const [id, history] of retained) {
    let missingRelatedHistory = false;
    for (const unknown of history) {
      if (checkpoint?.()) yield;
      for (const { unknown_id: relatedId } of unknown.relationships) {
        if (checkpoint?.()) yield;
        addToMapSet(dependents, relatedId, id);
        if (!retained.has(relatedId)) missingRelatedHistory = true;
      }
    }
    if (missingRelatedHistory) pending.push(id);
  }
  for (const id of pending) {
    if (checkpoint?.()) yield;
    if (!retained.delete(id)) continue;
    for (const dependent of dependents.get(id) ?? []) {
      if (checkpoint?.()) yield;
      pending.push(dependent);
    }
  }
}

function* unknownsForTargetSteps(
  revisions: readonly ResidualUnknown[],
  recordsById: ReadonlyMap<string, Evidence>,
  sha256: string,
  checkpoint?: BundleCheckpoint,
): Generator<void, { unknowns: ResidualUnknown[]; mutationIds: Set<string> }> {
  const histories = yield* groupUnknownHistoriesSteps(revisions, checkpoint);
  const retained = new Map<string, ResidualUnknown[]>();
  historyLoop: for (const [id, history] of histories) {
    for (const unknown of history) {
      if (checkpoint?.()) yield;
      const matches = yield* unknownRevisionMatchesTargetSteps(
        unknown,
        recordsById,
        sha256,
        checkpoint,
      );
      if (!matches) continue historyLoop;
    }
    retained.set(id, history);
  }
  yield* pruneUnknownHistoryDependenciesSteps(retained, checkpoint);
  const unknowns: ResidualUnknown[] = [];
  const mutationIds = new Set<string>();
  for (const unknown of revisions) {
    if (checkpoint?.()) yield;
    if (!retained.has(unknown.unknown_id)) continue;
    unknowns.push(unknown);
    for (const id of unknown.mutation_evidence_ids) {
      if (checkpoint?.()) yield;
      mutationIds.add(id);
    }
  }
  return { unknowns, mutationIds };
}

const evidenceReferenceLists = (
  unknown: ResidualUnknown,
): readonly (readonly string[])[] => [
  unknown.supporting_evidence_ids,
  unknown.contradicting_evidence_ids,
  unknown.mutation_evidence_ids,
  unknown.resolution?.evidence_ids ?? [],
];

export const referencedEvidenceIds = (
  unknown: ResidualUnknown,
): readonly string[] => evidenceReferenceLists(unknown).flat();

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

const describeBundleSchemaFailure = (
  input: unknown,
  cause: z.ZodError,
): string => {
  const [section, index, field] = firstValidationIssue(cause)?.path ?? [];
  const artifactField =
    typeof index === "number" &&
    section === "artifacts" &&
    (field === "format" || field === "architecture");
  let detail: string | undefined;
  if (artifactField) {
    const artifacts = asRecord(input)?.["artifacts"];
    if (Array.isArray(artifacts)) {
      const artifact: unknown = artifacts[index];
      const value = asRecord(artifact)?.[field];
      if (typeof value === "string")
        detail = `Unexpected ${field} ${quotedExcerpt(value, 64)}`;
    }
  }
  const recovery =
    artifactField ||
    (section === "records" && typeof index === "number" && field === "subject")
      ? "An older reader can reject a whole bundle for one unfamiliar target. Keep the original and check it with a REA reader that supports all its targets and selections. If it still fails, request an unmodified copy."
      : "Request an unmodified copy of the original bundle.";
  return `Evidence bundle does not match the bundle schema ${describeValidationFailure(cause, detail)}. ${recovery}`;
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
          ? describeBundleSchemaFailure(input, cause)
          : `Evidence bundle validation failed: ${describeValidationFailure(cause)}. Recreate or re-export the bundle, then try again.`,
    };
  }
};

export const parseEvidenceBundle = (input: unknown): EvidenceBundle => {
  return parseBundle(input, false);
};

export const parseImmutableEvidenceBundle = (input: unknown): EvidenceBundle =>
  parseBundle(input, true);

export function* parseImmutableEvidenceBundleSteps(
  input: unknown,
  cooperative = true,
): Generator<void, EvidenceBundle> {
  const checkpoint = bundleCheckpoint(cooperative);
  return yield* parseBundleSteps(input, true, evidenceBundleSchema, checkpoint);
}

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
  completeBundleSteps(safeParseOwnedEvidenceBundleSteps(input, seal, false));

const parseBundle = (input: unknown, seal: boolean): EvidenceBundle =>
  completeBundleSteps(parseBundleSteps(input, seal, evidenceBundleSchema));

function* parseBundleSteps(
  input: unknown,
  seal: boolean,
  schema: z.ZodType<EvidenceBundle>,
  checkpoint?: BundleCheckpoint,
): Generator<void, EvidenceBundle> {
  if (typeof input === "object" && input !== null) {
    const owned = immutableBundles.get(input);
    if (owned !== undefined) return owned;
  }
  admitEvidenceBundleFormat(input);
  return yield* authenticateBundleSteps(schema.parse(input), seal, checkpoint);
}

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
): Result<EvidenceBundle, EvidenceBundleFailure> =>
  completeBundleSteps(readBundleSteps(input, seal, evidenceBundleSchema));

export function* safeParseOwnedEvidenceBundleSteps(
  input: unknown,
  seal: boolean,
  cooperative = true,
): Generator<void, Result<EvidenceBundle, EvidenceBundleFailure>> {
  let examined = 0;
  const checkpoint = cooperative
    ? () => ++examined % BUNDLE_BATCH_SIZE === 0
    : undefined;
  return yield* readBundleSteps(
    input,
    seal,
    ownedEvidenceBundleSchema,
    checkpoint,
  );
}

function* readBundleSteps(
  input: unknown,
  seal: boolean,
  schema: z.ZodType<EvidenceBundle>,
  checkpoint?: BundleCheckpoint,
): Generator<void, Result<EvidenceBundle, EvidenceBundleFailure>> {
  try {
    return ok(yield* parseBundleSteps(input, seal, schema, checkpoint));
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
}

export const authenticateParsedEvidenceBundle = (
  parsed: EvidenceBundle,
): EvidenceBundle =>
  completeBundleSteps(authenticateBundleSteps(parsed, false));

function* authenticateBundleSteps(
  parsed: EvidenceBundle,
  seal: boolean,
  checkpoint?: BundleCheckpoint,
): Generator<void, EvidenceBundle> {
  const evidenceById = new Map<string, Evidence>();
  for (const record of parsed.records) {
    if (checkpoint?.()) yield;
    evidenceById.set(record.evidence_id, record);
  }
  if (evidenceById.size !== parsed.records.length)
    throw new DuplicateEvidenceRecordError();
  yield* validateUnknownGraphSteps(parsed.unknowns, evidenceById, checkpoint);
  const keys =
    parsed.records.length > 1 ? createCanonicalKeyEncoder() : undefined;
  const authenticated: Evidence[] = [];
  for (const [index, record] of parsed.records.entries()) {
    if (checkpoint?.()) yield;
    try {
      authenticated.push(authenticateParsedEvidence(record, seal, keys));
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
  }
  const canonical = yield* assembleEvidenceBundle(
    authenticated,
    [...parsed.unknowns],
    checkpoint,
  );
  const differingSections: (keyof EvidenceBundle)[] = [];
  for (const section of Object.keys(canonical) as (keyof EvidenceBundle)[]) {
    if (
      section === "records" &&
      (yield* sameEvidenceRecordOrder(
        parsed.records,
        canonical.records,
        checkpoint,
      ))
    )
      continue;
    if (!equalJsonText(parsed[section], canonical[section]))
      differingSections.push(section);
  }
  if (differingSections.length > 0)
    throw new NonCanonicalEvidenceBundleError(differingSections);
  if (seal) {
    if (checkpoint === undefined) freezeJsonSnapshot(canonical);
    else yield* freezeOwnedJsonSnapshotSteps(canonical);
    immutableBundles.set(canonical, canonical);
  }
  return canonical;
}

function* sameEvidenceRecordOrder(
  records: readonly Evidence[],
  canonical: readonly Evidence[],
  checkpoint?: BundleCheckpoint,
): Generator<void, boolean> {
  if (records.length !== canonical.length) return false;
  for (const [index, record] of records.entries()) {
    if (checkpoint?.()) yield;
    if (record !== canonical[index]) return false;
  }
  return true;
}

function* validateUnknownGraphSteps(
  unknowns: readonly ResidualUnknown[],
  evidenceById: ReadonlyMap<string, Evidence>,
  checkpoint?: BundleCheckpoint,
): Generator<void> {
  const histories = new Map<string, ResidualUnknown[]>();
  for (const unknown of unknowns) {
    if (checkpoint?.()) yield;
    appendToMapList(histories, unknown.unknown_id, unknown);
  }
  const unknownById = new Map<string, ResidualUnknown>();
  for (const [id, unordered] of histories) {
    if (checkpoint?.()) yield;
    const history = yield* sortRowsSteps(
      unordered,
      (left, right) => left.revision - right.revision,
      checkpoint,
    );
    for (const [index, revision] of history.entries()) {
      if (checkpoint?.()) yield;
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
  for (const unknown of unknowns) {
    if (checkpoint?.()) yield;
    yield* validateUnknownReferenceSteps(
      unknown,
      evidenceById,
      unknownById,
      checkpoint,
    );
  }
  yield* rejectDependencyCycleSteps(unknownById, checkpoint);
}

function* validateVerifiedResolutionSteps(
  unknown: ResidualUnknown,
  evidenceById: Pick<ReadonlyMap<string, Evidence>, "get">,
  checkpoint: BundleCheckpoint | undefined,
): Generator<void> {
  if (unknown.contradicting_evidence_ids.length > 0)
    throw new InvalidResidualUnknownGraphError({
      kind: "contradicting_evidence",
      unknown_id: unknown.unknown_id,
    });
  const supporting = new Set<string>();
  for (const id of unknown.supporting_evidence_ids) {
    if (checkpoint?.()) yield;
    supporting.add(id);
  }
  for (const evidenceId of unknown.resolution?.evidence_ids ?? []) {
    if (checkpoint?.()) yield;
    const evidence = evidenceById.get(evidenceId);
    if (
      supporting.has(evidenceId) &&
      evidence !== undefined &&
      evidence.predicate_type !== "rea.residual-unknown-mutation" &&
      evidenceQualifies(unknown, evidence)
    )
      return;
  }
  throw new InvalidResidualUnknownGraphError({
    kind: "resolution_unproven",
    unknown_id: unknown.unknown_id,
  });
}

function* validateUnknownReferenceSteps(
  unknown: ResidualUnknown,
  evidenceById: Pick<ReadonlyMap<string, Evidence>, "get" | "has">,
  knownUnknowns: ReadonlyMap<string, ResidualUnknown>,
  checkpoint?: BundleCheckpoint,
): Generator<void> {
  for (const references of evidenceReferenceLists(unknown))
    for (const evidenceId of references) {
      if (checkpoint?.()) yield;
      if (!evidenceById.has(evidenceId))
        throw new InvalidResidualUnknownGraphError({
          kind: "missing_evidence",
          unknown_id: unknown.unknown_id,
          evidence_id: evidenceId,
        });
    }
  for (const relationship of unknown.relationships) {
    if (checkpoint?.()) yield;
    if (
      relationship.unknown_id !== unknown.unknown_id &&
      !knownUnknowns.has(relationship.unknown_id)
    )
      throw new InvalidResidualUnknownGraphError({
        kind: "missing_unknown",
        unknown_id: unknown.unknown_id,
        related_unknown_id: relationship.unknown_id,
      });
  }
  if (unknown.resolution?.disposition === "verified")
    yield* validateVerifiedResolutionSteps(unknown, evidenceById, checkpoint);
}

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
  completeBundleSteps(
    validateUnknownReferenceSteps(unknown, evidenceById, currentHeads),
  );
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

function* rejectDependencyCycleSteps(
  unknownById: ReadonlyMap<string, ResidualUnknown>,
  checkpoint: BundleCheckpoint | undefined,
): Generator<void> {
  const visited = new Set<string>();
  const active = new Set<string>();
  const pending: {
    readonly id: string;
    readonly relationships: ResidualUnknown["relationships"];
    nextRelationship: number;
  }[] = [];
  for (const root of unknownById.keys()) {
    if (checkpoint?.()) yield;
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
      if (checkpoint?.()) yield;
      const frame = pending[pending.length - 1];
      if (frame === undefined) break;
      let descended = false;
      while (frame.nextRelationship < frame.relationships.length) {
        if (checkpoint?.()) yield;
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
}

/** Encode an already-authenticated bundle as byte-stable RFC 8785 canonical JSON. */
export const serializeValidatedEvidenceBundle =
  canonicalJsonSerializer<EvidenceBundle>(
    "Evidence bundle canonicalization failed",
  );

/** Encode a validated bundle as byte-stable RFC 8785 canonical JSON. */
export const serializeEvidenceBundle = (bundle: EvidenceBundle): string =>
  serializeValidatedEvidenceBundle(parseEvidenceBundle(bundle));
