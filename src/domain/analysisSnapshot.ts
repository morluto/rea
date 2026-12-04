import { serializeCanonicalValue } from "./canonicalDigest.js";
import { z } from "zod";

import {
  compareUnicodeCodePoints,
  compositeKey,
} from "./unicodeCodePointOrder.js";
import {
  binaryTargetIdentity,
  fileTargetIdentitySchema,
  sameTargetIdentity,
  type FileTargetSelection,
} from "./targetIdentity.js";

import {
  analysisProfileSchema,
  analysisProfilesEqual,
  committedProviderSchema,
  committedProvidersEqual,
  type AnalysisProfileCommitment,
} from "./analysisProfile.js";
import {
  BINARY_ARCHITECTURES,
  RAW_ONLY_ARCHITECTURES,
  type BinaryTarget,
} from "./binaryTargetTypes.js";
import {
  detachedEvidenceBundleSchema,
  evidenceBundleForTarget,
  evidenceBundleSchema,
  parseEvidenceBundle,
  parseImmutableEvidenceBundle,
} from "./evidenceBundle.js";
import {
  evidenceFileTarget,
  evidenceLocationSchema,
  evidenceSubjectSchema,
  rebindEvidenceToTargetPath,
  type Evidence,
  type EvidenceLocation,
} from "./evidence.js";
import {
  detachedJsonObjectSchema,
  detachedJsonValueSchema,
  jsonObjectSchema,
  jsonValueSchema,
  ownedJsonObjectSchema,
  type JsonValue,
} from "./jsonValue.js";
import { digestSchema, prefixedDigestSchema } from "./../domain/digests.js";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";
import { freezeJsonSnapshot } from "./immutableJson.js";
import {
  relationshipCoverageSchema,
  type RelationshipCoverage,
} from "./relationshipCoverage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import {
  BINARY_TARGET_FORMAT_KINDS,
  BINARY_TARGET_FORMATS,
} from "./targetFormats.js";

const architectureSchema = z.enum(BINARY_ARCHITECTURES);
const formatSchema = z.enum(BINARY_TARGET_FORMATS);
const kindSchema = z.enum(["executable", "database", "archive", "artifact"]);
type SnapshotFormat = z.infer<typeof formatSchema>;
/** The selection each format's open targets make inside their bytes. */
const SNAPSHOT_SELECTION_KINDS: Partial<
  Record<SnapshotFormat, FileTargetSelection["kind"]>
> = {
  "raw-binary": "entry-point",
  "gamecube-dol": "entry-point",
  // The caller's inputs select how the dump is read, so they are identity.
  "esp-flash-image": "esp-flash",
  "mach-o-universal": "universal-slice",
};
const RAW_ONLY = new Set<string>(RAW_ONLY_ARCHITECTURES);
/**
 * Whether a format admits an architecture, as `binaryTargetIdentity` produces
 * it. A raw load has a family, or a provider language in its place.
 */
const snapshotArchitectureAllowed = (
  format: SnapshotFormat,
  architecture: string | null,
  selection: FileTargetSelection | null,
): boolean =>
  format === "raw-binary"
    ? (architecture === null) ===
      (selection?.kind === "entry-point" &&
        selection.raw_load?.provider_language !== undefined)
    : format === "gamecube-dol"
      ? architecture === "powerpc"
      : format === "esp-flash-image"
        ? architecture === null
        : architecture === null || !RAW_ONLY.has(architecture);
/**
 * The persisted target: the path-free identity `binaryTargetIdentity`
 * produces, plus the binary kind that query IDs commit to.
 */
const targetSchema = z
  .strictObject({
    kind: kindSchema,
    identity: fileTargetIdentitySchema.extend({
      format: formatSchema,
      architecture: architectureSchema.nullable(),
    }),
  })
  .superRefine(({ kind, identity }, context) => {
    // Query IDs commit to the kind, so a kind the format cannot have would
    // admit entries that no live lookup or export of this target can reach.
    if (kind !== BINARY_TARGET_FORMAT_KINDS[identity.format])
      context.addIssue({
        code: "custom",
        path: ["kind"],
        message: `Snapshot target kind ${kind} does not match format ${identity.format}`,
      });
    if (
      !snapshotArchitectureAllowed(
        identity.format,
        identity.architecture,
        identity.selection,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["identity", "architecture"],
        message: `Snapshot target architecture ${String(identity.architecture)} does not apply to format ${identity.format}`,
      });
    const expected = SNAPSHOT_SELECTION_KINDS[identity.format] ?? null;
    if ((identity.selection?.kind ?? null) !== expected)
      context.addIssue({
        code: "custom",
        path: ["identity", "selection"],
        message:
          expected === null
            ? `Snapshot target format ${identity.format} makes no selection`
            : `Snapshot target format ${identity.format} requires a ${expected} selection`,
      });
  });
const bindingSchema = z
  .object({
    provider: committedProviderSchema,
    analysis_profile: analysisProfileSchema,
  })
  .superRefine((binding, context) => {
    if (
      !committedProvidersEqual(
        binding.provider,
        binding.analysis_profile.provider,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["provider"],
        message: "Snapshot binding provider does not match analysis profile",
      });
  });
const createEntrySchema = (
  valueSchema: typeof jsonValueSchema,
  objectSchema: typeof jsonObjectSchema,
) =>
  z.object({
    query_id: prefixedDigestSchema("query"),
    operation: z.string().min(1),
    parameters: objectSchema,
    execution: z.object({
      result: valueSchema,
      raw_result: valueSchema.nullable(),
      provider: committedProviderSchema,
      limitations: z.array(z.string()),
      relationship_coverage: relationshipCoverageSchema.nullable(),
      locations: z.array(evidenceLocationSchema),
      subject: evidenceSubjectSchema,
    }),
  });

const createWorkflowEntrySchema = (
  baseEntrySchema: ReturnType<typeof createEntrySchema>,
) =>
  baseEntrySchema.extend({
    execution: baseEntrySchema.shape.execution.extend({
      analysis_profile: analysisProfileSchema,
    }),
  });

const entrySchema = createEntrySchema(jsonValueSchema, jsonObjectSchema);
const workflowEntrySchema = createWorkflowEntrySchema(entrySchema);

/** Provider- and profile-exact cache of successful immutable analysis calls. */
export const analysisSnapshotSchema = z.object({
  target: targetSchema,
  binding: bindingSchema,
  entries: z.array(entrySchema),
  workflow_entries: z.array(workflowEntrySchema),
  evidence_bundle: evidenceBundleSchema,
});

const detachedEntrySchema = createEntrySchema(
  detachedJsonValueSchema,
  detachedJsonObjectSchema,
);
const detachedWorkflowEntrySchema =
  createWorkflowEntrySchema(detachedEntrySchema);
const detachedAnalysisSnapshotSchema = analysisSnapshotSchema.extend({
  entries: z.array(detachedEntrySchema),
  workflow_entries: z.array(detachedWorkflowEntrySchema),
  evidence_bundle: detachedEvidenceBundleSchema,
});

export type AnalysisSnapshot = z.infer<typeof analysisSnapshotSchema>;
export type AnalysisSnapshotEntry = z.infer<typeof entrySchema>;
export type AnalysisSnapshotWorkflowEntry = z.infer<typeof workflowEntrySchema>;
export type AnalysisSnapshotTarget = z.infer<typeof targetSchema>;
export type AnalysisSnapshotBinding = z.infer<typeof bindingSchema>;

/** Recognize an already-parsed JSON file envelope; this does not validate or authenticate a snapshot. */
export const resemblesAnalysisSnapshot = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
  const record = value as Record<string, unknown>;
  const objectMember = (key: string) =>
    Object.hasOwn(record, key) &&
    typeof record[key] === "object" &&
    record[key] !== null &&
    !Array.isArray(record[key]);
  return (
    objectMember("target") &&
    objectMember("binding") &&
    objectMember("evidence_bundle") &&
    Object.hasOwn(record, "entries") &&
    Array.isArray(record.entries) &&
    Object.hasOwn(record, "workflow_entries") &&
    Array.isArray(record.workflow_entries)
  );
};

// These handles only represent entries parsed in this realm. File readers can
// release their payloads while retaining an authenticated comparison operand.
const preparedEntryBrand = Symbol("prepared-snapshot-entry");
export interface PreparedSnapshotEntry {
  readonly [preparedEntryBrand]: true;
}
type EntryMetadata = Omit<AnalysisSnapshotEntry, "execution"> & {
  readonly execution: Omit<
    AnalysisSnapshotEntry["execution"],
    "result" | "raw_result"
  >;
};
type WorkflowMetadata = Omit<AnalysisSnapshotWorkflowEntry, "execution"> & {
  readonly execution: Omit<
    AnalysisSnapshotWorkflowEntry["execution"],
    "result" | "raw_result"
  >;
};
type PreparedEntry =
  | {
      readonly kind: "provider";
      readonly entry: EntryMetadata;
      readonly digest: string;
    }
  | {
      readonly kind: "workflow";
      readonly entry: WorkflowMetadata;
      readonly digest: string;
    };
const preparedEntries = new WeakMap<PreparedSnapshotEntry, PreparedEntry>();

/** Capture a cache entry without retaining a second copy of its full payload. */
export const prepareSnapshotEntry = (
  input: unknown,
  kind: "provider" | "workflow",
): PreparedSnapshotEntry => {
  const handle: PreparedSnapshotEntry = Object.freeze({
    [preparedEntryBrand]: true as const,
  });
  if (kind === "provider") {
    const entry = entrySchema.parse(input);
    const { result, raw_result, ...execution } = entry.execution;
    preparedEntries.set(handle, {
      kind,
      entry: { ...entry, execution },
      digest: snapshotContentDigest(result, raw_result, execution),
    });
  } else {
    const entry = workflowEntrySchema.parse(input);
    const { result, raw_result, ...execution } = entry.execution;
    preparedEntries.set(handle, {
      kind,
      entry: { ...entry, execution },
      digest: snapshotContentDigest(result, raw_result, execution),
    });
  }
  return handle;
};

const snapshotFileHeaderSchema = z.object({
  target: targetSchema,
  binding: bindingSchema,
  evidence_bundle: z.unknown(),
});

/**
 * The bundle is validated on its own, so locate its schema issues within the
 * snapshot document, as entry issues are.
 */
const parseSnapshotBundle = <Bundle>(
  value: unknown,
  parse: (value: unknown) => Bundle,
): Bundle => {
  try {
    return parse(value);
  } catch (cause: unknown) {
    if (!(cause instanceof z.ZodError)) throw cause;
    throw new z.ZodError(
      cause.issues.map((issue) => ({
        ...issue,
        path: ["evidence_bundle", ...issue.path],
      })),
    );
  }
};

/** Reconstruct file entries only from fully authenticated matching Evidence. */
export const parsePreparedAnalysisSnapshot = (
  input: unknown,
  entries: readonly PreparedSnapshotEntry[],
  workflowEntries: readonly PreparedSnapshotEntry[],
): AnalysisSnapshot => {
  const header = snapshotFileHeaderSchema.parse(input);
  const bundle = parseSnapshotBundle(
    header.evidence_bundle,
    parseImmutableEvidenceBundle,
  );
  const providerRows = entries.map((handle) => {
    const row = preparedEntries.get(handle);
    if (row?.kind !== "provider")
      throw new TypeError(
        "Analysis snapshot entry was not parsed in this realm",
      );
    return row;
  });
  const workflowRows = workflowEntries.map((handle) => {
    const row = preparedEntries.get(handle);
    if (row?.kind !== "workflow")
      throw new TypeError(
        "Analysis snapshot workflow entry was not parsed in this realm",
      );
    return row;
  });
  const restored = sealSnapshot(
    restoreSnapshot(header, bundle, providerRows, workflowRows),
  );
  for (const handle of [...entries, ...workflowEntries])
    preparedEntries.delete(handle);
  return restored;
};

const contentDigest = (value: JsonValue): string => {
  const steps = canonicalJsonDigestSteps(value);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
};

const snapshotContentDigest = (
  result: JsonValue,
  rawResult: JsonValue | null,
  execution: Pick<
    AnalysisSnapshotEntry["execution"],
    "limitations" | "locations" | "subject" | "relationship_coverage"
  >,
): string => {
  const metadata = ownedJsonObjectSchema.parse({
    limitations: execution.limitations,
    locations: execution.locations,
    subject: subjectContent(execution.subject),
    relationship_coverage: execution.relationship_coverage,
  });
  return contentDigest({
    ...metadata,
    normalized_result: result,
    raw_result: rawResult,
  });
};

/** The subject facts a snapshot content digest commits to; the display name is not one. */
const subjectContent = (subject: Evidence["subject"]) => ({
  identity: subject.identity,
  local_path: subject.local_path,
});

const evidenceContentDigest = (evidence: Evidence): string => {
  return contentDigest({
    ...ownedJsonObjectSchema.parse(evidenceContentMetadata(evidence)),
    normalized_result: evidence.normalized_result,
    raw_result: evidence.raw_result,
  });
};

interface SnapshotExecution {
  readonly result: JsonValue;
  readonly rawResult: JsonValue | null;
  readonly provider: {
    readonly id: string;
    readonly name: string;
    readonly version: string | null;
  };
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly limitations: readonly string[];
  readonly relationshipCoverage?: RelationshipCoverage | null | undefined;
  readonly locations: readonly EvidenceLocation[];
  readonly subject: Evidence["subject"];
}

type SnapshotExecutionProjection = Pick<
  AnalysisSnapshotEntry["execution"],
  | "result"
  | "raw_result"
  | "provider"
  | "limitations"
  | "relationship_coverage"
  | "locations"
  | "subject"
>;

/** Own one execution's snapshot data independently of its caller-visible result. */
const snapshotExecutionProjection = (
  execution: SnapshotExecution,
  provider: AnalysisSnapshotEntry["execution"]["provider"],
): SnapshotExecutionProjection =>
  entrySchema.shape.execution.parse({
    result: execution.result,
    raw_result: execution.rawResult,
    provider,
    limitations: execution.limitations,
    relationship_coverage: execution.relationshipCoverage ?? null,
    locations: execution.locations,
    subject: execution.subject,
  });

const canonicalJsonValidated = (value: unknown): string => {
  const encoded = serializeCanonicalValue(value);
  if (encoded === undefined)
    throw new TypeError("RFC 8785 canonicalization rejected snapshot data");
  return encoded;
};

const canonicalJson = (value: unknown): string =>
  canonicalJsonValidated(jsonValueSchema.parse(value));

/** The persisted snapshot target of an open binary: its target identity and kind. */
export const snapshotTarget = (target: BinaryTarget): AnalysisSnapshotTarget =>
  targetSchema.parse({
    kind: target.kind,
    identity: binaryTargetIdentity(target),
  });

/** Build the immutable provider/profile binding used by a cached snapshot. */
export const snapshotBinding = (
  profile: AnalysisProfileCommitment,
): AnalysisSnapshotBinding =>
  bindingSchema.parse({
    provider: profile.provider,
    analysis_profile: profile,
  });

/** Compare an open binary with the immutable target identity in a snapshot. */
export const snapshotMatchesTarget = (
  snapshot: AnalysisSnapshotTarget,
  target: BinaryTarget,
): boolean =>
  sameTargetIdentity(snapshot.identity, binaryTargetIdentity(target));

/** Compare a snapshot binding with the selected concrete analysis profile. */
export const snapshotMatchesProfile = (
  binding: AnalysisSnapshotBinding,
  profile: AnalysisProfileCommitment,
): boolean =>
  committedProvidersEqual(binding.provider, profile.provider) &&
  analysisProfilesEqual(binding.analysis_profile, profile);

/** Confirmed differences in the same target and profile commitments used for replay. */
export interface SnapshotBindingMismatch {
  readonly target?: {
    readonly snapshot: AnalysisSnapshotTarget;
    readonly selected: AnalysisSnapshotTarget;
  };
  readonly provider?: {
    readonly snapshot: AnalysisSnapshotBinding["provider"];
    readonly selected: AnalysisProfileCommitment["provider"];
  };
  readonly profile_digest?: {
    readonly snapshot: string;
    readonly selected: string;
  };
  /** A selected profile was not available at this validation boundary. */
  readonly profile_comparison?: "not_compared";
  /** A matching profileless binding contains workflows outside its permitted scope. */
  readonly workflow_scope?: "incompatible";
  /** Staged internal state has no complete binding to compare. */
  readonly staged_binding?: "incomplete";
}

/** Explain only comparisons made against authenticated binding facts. */
export const snapshotBindingMismatch = (
  snapshot: Pick<AnalysisSnapshot, "target" | "binding">,
  target: BinaryTarget,
  profile: AnalysisProfileCommitment | undefined,
): SnapshotBindingMismatch | undefined => {
  const targetMatches = snapshotMatchesTarget(snapshot.target, target);
  const profileMatches =
    profile !== undefined && snapshotMatchesProfile(snapshot.binding, profile);
  if (targetMatches && profileMatches) return undefined;
  return {
    ...(targetMatches
      ? {}
      : {
          target: {
            snapshot: { ...snapshot.target },
            selected: snapshotTarget(target),
          },
        }),
    ...(profile === undefined
      ? { profile_comparison: "not_compared" as const }
      : {
          ...(committedProvidersEqual(
            snapshot.binding.provider,
            profile.provider,
          )
            ? {}
            : {
                provider: {
                  snapshot: { ...snapshot.binding.provider },
                  selected: { ...profile.provider },
                },
              }),
          ...(profileMatches
            ? {}
            : {
                profile_digest: {
                  snapshot: snapshot.binding.analysis_profile.digest,
                  selected: profile.digest,
                },
              }),
        }),
  };
};

/** Find exact persisted CLI Evidence without starting an analysis provider. */
export const snapshotEvidenceForQuery = (
  snapshot: AnalysisSnapshot,
  query: {
    readonly target: BinaryTarget;
    readonly bindingProfile: AnalysisProfileCommitment;
    readonly operation: string;
    readonly parameters: Readonly<Record<string, JsonValue>>;
    readonly provider: SnapshotExecution["provider"];
    readonly evidenceProfile: AnalysisProfileCommitment;
  },
): Evidence | undefined => {
  const {
    target,
    bindingProfile,
    operation,
    parameters,
    provider,
    evidenceProfile,
  } = query;
  if (snapshotBindingMismatch(snapshot, target, bindingProfile) !== undefined)
    return undefined;
  const encodedParameters = canonicalJson(parameters);
  const queryId = analysisQueryId(
    snapshot.target,
    snapshot.binding,
    operation,
    parameters,
  );
  const entry = snapshot.entries.find(
    (candidate) => candidate.query_id === queryId,
  );
  const workflowEntry = snapshot.workflow_entries.find(
    (candidate) => candidate.query_id === queryId,
  );
  if (entry === undefined && workflowEntry === undefined) return undefined;
  let expectedEntryKey: string | undefined;
  let expectedWorkflowKey: string | undefined;
  let evidence: Evidence | undefined;
  for (const record of snapshot.evidence_bundle.records) {
    if (
      !(
        evidenceFileTarget(record)?.sha256 === target.sha256 &&
        record.operation === operation &&
        committedProvidersEqual(record.provider, provider) &&
        record.analysis_profile !== null &&
        analysisProfilesEqual(record.analysis_profile, evidenceProfile) &&
        canonicalJson(record.parameters) === encodedParameters
      )
    )
      continue;
    let recordKey: string | undefined;
    const getRecordKey = (): string => (recordKey ??= evidenceMatchKey(record));
    const matchesEntry =
      entry !== undefined &&
      matchesProviderEvidence(
        record,
        snapshot,
        getRecordKey,
        () => (expectedEntryKey ??= entryEvidenceKey(entry, snapshot.binding)),
      );
    const matchesWorkflow =
      !matchesEntry &&
      workflowEntry !== undefined &&
      matchesWorkflowEvidence(
        record,
        snapshot,
        workflowEntry,
        getRecordKey,
        () => (expectedWorkflowKey ??= workflowEntryEvidenceKey(workflowEntry)),
      );
    if (!matchesEntry && !matchesWorkflow) continue;
    // Entries bind the result, not every part of the Evidence commitment
    // (for example, upstream links). Do not choose provenance by ID sort order.
    if (evidence !== undefined && evidence.evidence_id !== record.evidence_id)
      return undefined;
    evidence = record;
  }
  return evidence === undefined
    ? undefined
    : rebindEvidenceToTargetPath(evidence, target);
};

/** Create one exact replay record for a derived application workflow result. */
export const createAnalysisSnapshotWorkflowEntry = (input: {
  readonly target: AnalysisSnapshotTarget;
  readonly binding: AnalysisSnapshotBinding;
  readonly operation: string;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly execution: SnapshotExecution & {
    readonly analysisProfile: AnalysisProfileCommitment;
  };
}): AnalysisSnapshotWorkflowEntry => {
  const { target, binding, operation, parameters, execution } = input;
  if (
    !committedProvidersEqual(
      execution.provider,
      execution.analysisProfile.provider,
    )
  )
    throw new TypeError(
      "Workflow snapshot execution provider does not match its profile",
    );
  return {
    query_id: analysisQueryId(target, binding, operation, parameters),
    operation,
    parameters: jsonObjectSchema.parse(parameters),
    execution: {
      ...snapshotExecutionProjection(
        execution,
        execution.analysisProfile.provider,
      ),
      analysis_profile: analysisProfileSchema.parse(execution.analysisProfile),
    },
  };
};

/** Match an authenticated Evidence record to one exact provider cache binding. */
export const evidenceMatchesEntry = (
  evidence: Evidence,
  entry: AnalysisSnapshotEntry,
  snapshot: Pick<AnalysisSnapshot, "target" | "binding">,
): boolean =>
  matchesProviderEvidence(
    evidence,
    snapshot,
    () => evidenceMatchKey(evidence),
    () => entryEvidenceKey(entry, snapshot.binding),
  );

/** Compute the stable lookup key for one provider/profile-specific query. */
export const analysisQueryId = (
  target: AnalysisSnapshotTarget,
  binding: AnalysisSnapshotBinding,
  operation: string,
  parameters: Readonly<Record<string, JsonValue>>,
): string =>
  `query_${sha256Hex(canonicalJson({ target, binding, operation, parameters }))}`;

/** Create one serializable snapshot entry from a successful provider call. */
export const createAnalysisSnapshotEntry = (input: {
  readonly target: AnalysisSnapshotTarget;
  readonly binding: AnalysisSnapshotBinding;
  readonly operation: string;
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly execution: SnapshotExecution;
}): AnalysisSnapshotEntry => {
  const { target, binding, operation, parameters, execution } = input;
  if (
    execution.analysisProfile === undefined ||
    !snapshotMatchesProfile(binding, execution.analysisProfile) ||
    !committedProvidersEqual(execution.provider, binding.provider)
  )
    throw new TypeError(
      "Snapshot execution does not match its provider/profile binding",
    );
  return {
    query_id: analysisQueryId(target, binding, operation, parameters),
    operation,
    parameters: jsonObjectSchema.parse(parameters),
    execution: snapshotExecutionProjection(execution, binding.provider),
  };
};

const validatedSnapshots = new WeakMap<object, AnalysisSnapshot>();

/** Parse a provider/profile-exact snapshot and verify its entries and evidence. */
export const parseAnalysisSnapshot = (input: unknown): AnalysisSnapshot =>
  authenticateSnapshot(input, true).parsed;

const authenticateSnapshot = (
  input: unknown,
  detach: boolean,
): {
  readonly parsed: AnalysisSnapshot;
  readonly restored: AnalysisSnapshot;
} => {
  if (typeof input === "object" && input !== null) {
    const owned = validatedSnapshots.get(input);
    if (owned !== undefined) return { parsed: owned, restored: owned };
  }
  const parsed = (
    detach ? detachedAnalysisSnapshotSchema : analysisSnapshotSchema
  ).parse(input);
  const restored = restoreSnapshot(
    parsed,
    parseSnapshotBundle(parsed.evidence_bundle, parseEvidenceBundle),
    parsed.entries.map((entry) => ({
      kind: "provider",
      entry,
      digest: snapshotContentDigest(
        entry.execution.result,
        entry.execution.raw_result,
        entry.execution,
      ),
    })),
    parsed.workflow_entries.map((entry) => ({
      kind: "workflow",
      entry,
      digest: snapshotContentDigest(
        entry.execution.result,
        entry.execution.raw_result,
        entry.execution,
      ),
    })),
  );
  return { parsed, restored };
};

/** Own an authenticated immutable cache while preserving mutable caller exports. */
export const immutableAnalysisSnapshot = (input: unknown): AnalysisSnapshot =>
  sealSnapshot(authenticateSnapshot(input, false).restored);

const sealSnapshot = (snapshot: AnalysisSnapshot): AnalysisSnapshot => {
  for (const entry of [...snapshot.entries, ...snapshot.workflow_entries]) {
    freezeJsonSnapshot(entry.execution.result);
    freezeJsonSnapshot(entry.execution.raw_result);
  }
  freezeJsonSnapshot(snapshot);
  validatedSnapshots.set(snapshot, snapshot);
  return snapshot;
};

const restoreSnapshot = (
  header: Pick<AnalysisSnapshot, "target" | "binding">,
  bundle: AnalysisSnapshot["evidence_bundle"],
  providerRows: readonly Extract<PreparedEntry, { kind: "provider" }>[],
  workflowRows: readonly Extract<PreparedEntry, { kind: "workflow" }>[],
): AnalysisSnapshot => {
  const scopedEvidence = evidenceBundleForTarget(
    bundle,
    header.target.identity.sha256,
  );
  if (
    scopedEvidence.records.length !== bundle.records.length ||
    scopedEvidence.unknowns.length !== bundle.unknowns.length
  )
    throw new TypeError(
      "Analysis snapshot evidence contains records unrelated to the selected target and its linked sources",
    );
  if (!hasCanonicalQueryOrder(providerRows.map(({ entry }) => entry)))
    throw new TypeError("Analysis snapshot entries are not canonical");
  if (!hasCanonicalQueryOrder(workflowRows.map(({ entry }) => entry)))
    throw new TypeError("Analysis snapshot workflow entries are not canonical");
  const ids = new Set<string>();
  const corresponding = new Set<string>();
  const matching = new Map<string, Evidence>();
  for (const evidence of bundle.records) {
    if (
      evidence.predicate_type !== "rea.analysis" ||
      evidence.authority !== "shipped-artifact" ||
      evidenceFileTarget(evidence)?.sha256 !== header.target.identity.sha256 ||
      evidence.analysis_profile === null ||
      (evidence.confidence !== "observed" && evidence.confidence !== "derived")
    )
      continue;
    if (
      evidence.confidence === "observed" &&
      !isCorrespondingEvidence(evidence, header)
    )
      continue;
    const query = compositeKey([
      evidence.confidence,
      evidenceQueryKey(evidence),
    ]);
    corresponding.add(query);
    matching.set(
      compositeKey([query, evidenceContentDigest(evidence)]),
      evidence,
    );
  }
  const find = (
    query: string,
    digest: string,
    label: string,
    operation: string,
  ): Evidence => {
    const evidence = matching.get(compositeKey([query, digest]));
    if (evidence !== undefined) return evidence;
    throw new TypeError(
      corresponding.has(query)
        ? `Analysis snapshot ${label} ${operation} differs from its Evidence record`
        : `Analysis snapshot ${label} ${operation} has no profile-bound Evidence record`,
    );
  };
  const checkId = (
    entry: EntryMetadata | WorkflowMetadata,
    workflow: boolean,
  ): void => {
    const expected = analysisQueryId(
      header.target,
      header.binding,
      entry.operation,
      entry.parameters,
    );
    if (entry.query_id !== expected)
      throw new TypeError(
        workflow
          ? "Analysis snapshot workflow query identifier does not match"
          : "Analysis snapshot query identifier does not match",
      );
    if (ids.has(entry.query_id))
      throw new TypeError("Analysis snapshot contains duplicate queries");
    ids.add(entry.query_id);
  };
  const entries = providerRows.map(({ entry, digest }) => {
    if (
      !committedProvidersEqual(
        entry.execution.provider,
        header.binding.provider,
      )
    )
      throw new TypeError("Analysis snapshot entry provider does not match");
    checkId(entry, false);
    const evidence = find(
      compositeKey(["observed", entryQueryKey(entry, header.binding)]),
      digest,
      "entry",
      entry.operation,
    );
    return {
      ...entry,
      execution: {
        ...entry.execution,
        result: evidence.normalized_result,
        raw_result: evidence.raw_result,
      },
    };
  });
  const workflow_entries = workflowRows.map(({ entry, digest }) => {
    const provider = entry.execution.analysis_profile.provider;
    if (!committedProvidersEqual(entry.execution.provider, provider))
      throw new TypeError(
        "Analysis snapshot workflow entry provider does not match its profile",
      );
    checkId(entry, true);
    const evidence = find(
      compositeKey(["derived", workflowEntryQueryKey(entry)]),
      digest,
      "workflow entry",
      entry.operation,
    );
    return {
      ...entry,
      execution: {
        ...entry.execution,
        result: evidence.normalized_result,
        raw_result: evidence.raw_result,
      },
    };
  });
  return {
    target: header.target,
    binding: header.binding,
    entries,
    workflow_entries,
    evidence_bundle: bundle,
  };
};

const hasCanonicalQueryOrder = (
  entries: readonly { readonly query_id: string }[],
): boolean => {
  let previous: string | undefined;
  for (const { query_id: queryId } of entries) {
    if (
      previous !== undefined &&
      compareUnicodeCodePoints(previous, queryId) > 0
    )
      return false;
    previous = queryId;
  }
  return true;
};

/**
 * Whether Evidence is about the snapshot target's bytes. A subject in the
 * target's own format is the target, so its whole identity, including the
 * selection that the query IDs commit to, must agree with the header.
 */
const subjectNamesSnapshotTarget = (
  evidence: Evidence,
  target: AnalysisSnapshotTarget,
): boolean => {
  const file = evidenceFileTarget(evidence);
  const expected = target.identity;
  if (file === undefined || file.sha256 !== expected.sha256) return false;
  return file.format !== expected.format || sameTargetIdentity(file, expected);
};

const isCorrespondingEvidence = (
  evidence: Evidence,
  snapshot: Pick<AnalysisSnapshot, "target" | "binding">,
): boolean =>
  evidence.predicate_type === "rea.analysis" &&
  evidence.confidence === "observed" &&
  evidence.authority === "shipped-artifact" &&
  subjectNamesSnapshotTarget(evidence, snapshot.target) &&
  evidence.analysis_profile !== null &&
  analysisProfilesEqual(
    evidence.analysis_profile,
    snapshot.binding.analysis_profile,
  );

const evidenceQueryKey = (evidence: Evidence): string =>
  contentDigest({
    operation: evidence.operation,
    parameters: evidence.parameters,
    provider: evidence.provider,
    analysis_profile: evidence.analysis_profile,
  });

const entryQueryKey = (
  entry: Pick<AnalysisSnapshotEntry, "operation" | "parameters"> & {
    readonly execution: Pick<AnalysisSnapshotEntry["execution"], "provider">;
  },
  binding: AnalysisSnapshotBinding,
): string =>
  contentDigest({
    operation: entry.operation,
    parameters: entry.parameters,
    provider: entry.execution.provider,
    analysis_profile: binding.analysis_profile,
  });

const entryEvidenceKey = (
  entry: AnalysisSnapshotEntry,
  binding: AnalysisSnapshotBinding,
): string =>
  compositeKey([
    entryQueryKey(entry, binding),
    snapshotContentDigest(
      entry.execution.result,
      entry.execution.raw_result,
      entry.execution,
    ),
  ]);

const workflowEntryQueryKey = (
  entry: Pick<AnalysisSnapshotWorkflowEntry, "operation" | "parameters"> & {
    readonly execution: Pick<
      AnalysisSnapshotWorkflowEntry["execution"],
      "provider" | "analysis_profile"
    >;
  },
): string =>
  contentDigest({
    operation: entry.operation,
    parameters: entry.parameters,
    provider: entry.execution.provider,
    analysis_profile: entry.execution.analysis_profile,
  });

const workflowEntryEvidenceKey = (
  entry: AnalysisSnapshotWorkflowEntry,
): string =>
  compositeKey([
    workflowEntryQueryKey(entry),
    snapshotContentDigest(
      entry.execution.result,
      entry.execution.raw_result,
      entry.execution,
    ),
  ]);

const isWorkflowEvidence = (
  evidence: Evidence,
  snapshot: Pick<AnalysisSnapshot, "target">,
  entry: AnalysisSnapshotWorkflowEntry,
): boolean =>
  evidence.predicate_type === "rea.analysis" &&
  evidence.confidence === "derived" &&
  evidence.authority === "shipped-artifact" &&
  subjectNamesSnapshotTarget(evidence, snapshot.target) &&
  evidence.analysis_profile !== null &&
  analysisProfilesEqual(
    evidence.analysis_profile,
    entry.execution.analysis_profile,
  ) &&
  committedProvidersEqual(evidence.provider, entry.execution.provider);

/** Match an authenticated Evidence record to one exact composed cache binding. */
export const evidenceMatchesWorkflowEntry = (
  evidence: Evidence,
  entry: AnalysisSnapshotWorkflowEntry,
  snapshot: Pick<AnalysisSnapshot, "target">,
): boolean =>
  matchesWorkflowEvidence(
    evidence,
    snapshot,
    entry,
    () => evidenceMatchKey(evidence),
    () => workflowEntryEvidenceKey(entry),
  );

const evidenceMatchKey = (evidence: Evidence): string =>
  compositeKey([evidenceQueryKey(evidence), evidenceContentDigest(evidence)]);

const matchesProviderEvidence = (
  evidence: Evidence,
  snapshot: Pick<AnalysisSnapshot, "target" | "binding">,
  recordKey: () => string,
  expectedKey: () => string,
): boolean =>
  isCorrespondingEvidence(evidence, snapshot) && recordKey() === expectedKey();

const matchesWorkflowEvidence = (
  evidence: Evidence,
  snapshot: Pick<AnalysisSnapshot, "target">,
  entry: AnalysisSnapshotWorkflowEntry,
  recordKey: () => string,
  expectedKey: () => string,
): boolean =>
  isWorkflowEvidence(evidence, snapshot, entry) &&
  recordKey() === expectedKey();

const evidenceContentMetadata = (evidence: Evidence) => {
  return {
    limitations: evidence.limitations,
    relationship_coverage: evidence.relationship_coverage,
    locations: evidence.locations,
    subject: subjectContent(evidence.subject),
  };
};

/** Serialize a validated snapshot with byte-stable canonical entry ordering. */
export const serializeAnalysisSnapshot = (snapshot: AnalysisSnapshot): string =>
  `${canonicalJsonValidated(authenticateSnapshot(snapshot, false).parsed)}\n`;
