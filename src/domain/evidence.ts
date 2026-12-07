import {
  admitEvidenceRecordFormat,
  EVIDENCE_FORMAT_REVISION,
  evidenceFormatSchema,
} from "./evidenceFormat.js";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { z } from "zod";

import { withEvidenceSubjectDeclaration } from "./evidenceSubject.js";

import { digestCanonicalValue } from "./canonicalDigest.js";
import { canonicalJsonDigestSteps } from "./canonicalJsonDigestSteps.js";
import {
  jsonValueByteLength,
  rememberJsonValueByteLength,
} from "./jsonValueByteLength.js";
import { nulFreeStringSchema } from "./localPath.js";
import {
  binaryTargetIdentity,
  directoryTargetIdentitySchema,
  type DirectoryTargetIdentity,
  fileTargetSelectionSchema,
  nonFileTargetIdentitySchema,
  sessionTargetIdentitySchema,
  unknownTargetIdentitySchema,
  unknownTarget,
  type NonFileTargetIdentity,
  sameTargetIdentity,
  type FileTargetIdentity,
  type FileTargetSelection,
  type TargetIdentity,
} from "./targetIdentity.js";

import {
  DEFAULT_LOGICAL_ROOT_PREFIX,
  normalizeLogicalPath,
  normalizeLogicalPrefix,
  redactEvidenceObservationPathsSteps,
  type LogicalPathRootMapping,
  type LogicalPathFields,
} from "./logicalPathRoot.js";
import {
  analysisProfileSchema,
  type AnalysisProfileCommitment,
} from "./analysisProfile.js";
import type { BinaryArchitecture, BinaryTarget } from "./binaryTargetTypes.js";
import {
  detachedJsonObjectSchema,
  detachedJsonValueSchema,
  jsonObjectSchema,
  jsonValueSchema,
  jsonValueValidationIssue,
  jsonValueValidationSteps,
  type JsonValue,
} from "./jsonValue.js";
import {
  freezeJsonSnapshot,
  freezeOwnedJsonTreeSnapshot,
  canBorrowParsedJsonSnapshot,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "./immutableJson.js";
import { digestSchema, prefixedDigestSchema } from "./../domain/digests.js";
import {
  evidenceRelationshipCoverageSchema,
  type EvidenceRelationshipCoverage,
} from "./relationshipCoverage.js";

/** Predicate shared by ordinary provider analysis observations. */
export const ANALYSIS_EVIDENCE_PREDICATE = "rea.analysis";

/** Provider identity schema shared by evidence-bearing persistence formats. */
export const providerSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  version: z.string().nullable(),
});
/** Formats whose identity carries each selection kind. */
const SELECTION_FORMATS: Readonly<
  Record<FileTargetSelection["kind"], readonly string[]>
> = {
  "entry-point": ["raw-binary", "gamecube-dol"],
  "esp-flash": ["esp-flash-image"],
  "universal-slice": ["mach-o-universal"],
};
/** The file identity an Evidence subject commits to, with its format-owned declaration. */
const subjectIdentitySchema = withEvidenceSubjectDeclaration(
  z.strictObject({
    kind: z.literal("file"),
    sha256: digestSchema,
    selection: fileTargetSelectionSchema.nullable(),
  }),
).superRefine((identity, context) => {
  if (
    identity.selection !== null &&
    !SELECTION_FORMATS[identity.selection.kind].includes(identity.format)
  )
    context.addIssue({
      code: "custom",
      path: ["selection"],
      message: `A ${identity.selection.kind} selection does not apply to format ${identity.format}`,
    });
});
const fileSubjectSchema = z.strictObject({
  /** The committed target identity; the remaining members are display facts. */
  identity: subjectIdentitySchema,
  name: z.string().min(1),
  local_path: nulFreeStringSchema,
});
/** A directory named by its complete root digest, with the same display facts as a file. */
const directorySubjectSchema = z.strictObject({
  identity: directoryTargetIdentitySchema,
  name: z.string().min(1),
  local_path: nulFreeStringSchema,
});
/** A debugger session whose launch file is validated like a file subject. */
const sessionSubjectIdentitySchema = sessionTargetIdentitySchema.extend({
  target: z.discriminatedUnion("kind", [
    subjectIdentitySchema,
    unknownTargetIdentitySchema,
  ]),
});
/** A subject that names no local path (a URL, process, session, or unknown target) has no display facts. */
const nonFileSubjectSchema = z.strictObject({
  identity: z.discriminatedUnion("kind", [
    nonFileTargetIdentitySchema,
    sessionSubjectIdentitySchema,
  ]),
  name: z.null(),
  local_path: z.null(),
});
const subjectSchema = z.union([
  fileSubjectSchema,
  directorySubjectSchema,
  nonFileSubjectSchema,
]);
/** The Evidence subject, for persistence formats that embed one. */
export const evidenceSubjectSchema = subjectSchema;
/** Source location attached to an evidence observation. */
/** Source-location schema shared by evidence-bearing persistence formats. */
export const evidenceLocationSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("address"), address: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("address-range"),
    start: z.string().min(1),
    end: z.string().min(1),
  }),
  z.strictObject({ kind: z.literal("artifact-path"), path: z.string().min(1) }),
  z.strictObject({
    kind: z.literal("file-offset"),
    offset: z.int().min(0),
  }),
  z.strictObject({
    kind: z.literal("file-offset-range"),
    start: z.int().min(0),
    end: z.int().min(0),
  }),
]);

/** Source authority vocabulary owned by Evidence and reused by its consumers. */
export const evidenceAuthoritySchema = z.enum([
  "shipped-artifact",
  "controlled-replay",
  "historical-reference",
  "external-service",
  "analyst-inference",
]);

const executionEnvironmentSchema = z.strictObject({
  id: z.string().min(1),
  platform: z.string().min(1),
  architecture: z.string().min(1),
  isolation: z.enum(["none", "process", "container", "virtual-machine"]),
});

/**
 * Where the recording session's provider came from and how the other
 * candidates fared. Session provenance, not observation identity: the same
 * result observed under a different selection is the same observation.
 */
const providerSelectionProvenanceSchema = z
  .strictObject({
    selection_source: z.enum([
      "request",
      "environment",
      "auto-single-candidate",
    ]),
    candidates: z
      .array(
        z.strictObject({
          provider: providerSchema,
          selected: z.boolean(),
          availability: z.enum(["available", "unavailable", "unknown"]),
          target_support: z.enum(["supported", "unsupported", "unknown"]),
          rejection_codes: z.array(z.string().min(1)),
        }),
      )
      // The object carries no separate selected-provider id, so a reader can
      // only name the recording session's provider when exactly one candidate
      // claims the selection. An imported bundle with zero or several would
      // re-export ambiguous provenance under a stable Evidence id.
      .refine(
        (candidates) => {
          const selected = candidates.filter(({ selected }) => selected);
          if (selected.length !== 1) return false;
          // Every registry path binds a provider only after its availability
          // and target support both succeeded, so a selected candidate that
          // reports either as not-known never came from a recording session.
          const [candidate] = selected;
          return (
            candidate !== undefined &&
            candidate.availability === "available" &&
            candidate.target_support === "supported" &&
            candidate.rejection_codes.length === 0
          );
        },
        {
          error:
            "provider selection must mark exactly one available, supported candidate selected",
        },
      ),
  })
  .describe(
    "Selected-session provider provenance; excluded from Evidence semantic identity.",
  );
export type ProviderSelectionProvenance = z.infer<
  typeof providerSelectionProvenanceSchema
>;
const callerInputPathsSchema = z.record(
  nulFreeStringSchema,
  z.union([nulFreeStringSchema, z.array(nulFreeStringSchema)]),
);
/** Caller-selected auxiliary paths, retaining ordered repeated options. */
export type CallerInputPaths = Readonly<
  Record<string, string | readonly string[]>
>;

const evidenceBaseSchema = z
  .object({
    evidence_id: prefixedDigestSchema("ev"),
    /** Selects the reader; not part of the committed content. */
    evidence_format: evidenceFormatSchema,
    subject: subjectSchema,
    provider: providerSchema,
    analysis_profile: analysisProfileSchema.nullable(),
    predicate_type: z.string().min(1),
    operation: z.string().min(1),
    parameters: jsonObjectSchema,
    /** Verbatim selected path; present only when the request selected one directly. */
    caller_input_path: nulFreeStringSchema
      .exactOptional()
      .describe("Verbatim direct-request path; not part of semantic identity."),
    caller_input_paths: callerInputPathsSchema
      .exactOptional()
      .describe(
        "Verbatim auxiliary input paths keyed by argument name; repeated selections retain their order. Caller assertions are outside semantic identity.",
      ),
    provider_selection: providerSelectionProvenanceSchema
      .exactOptional()
      .describe(
        "Provider selection provenance of the recording session; absent on older records and outside semantic identity.",
      ),
    raw_result: jsonValueSchema.nullable(),
    normalized_result: jsonValueSchema,
    confidence: z.enum(["observed", "derived", "inferred"]),
    authority: evidenceAuthoritySchema,
    environment: executionEnvironmentSchema.nullable(),
    limitations: z.array(z.string()),
    relationship_coverage: evidenceRelationshipCoverageSchema.nullable(),
    locations: z.array(evidenceLocationSchema),
    evidence_links: z.array(prefixedDigestSchema("ev")),
  })
  .strict();

/** Require a reported analysis profile to identify the observation provider. */
export const validateAnalysisProfileProvider = (
  evidence: Pick<
    z.infer<typeof evidenceBaseSchema>,
    "analysis_profile" | "provider"
  >,
  context: z.RefinementCtx,
): void => {
  const profile = evidence.analysis_profile;
  if (
    profile !== null &&
    (profile.provider.id !== evidence.provider.id ||
      profile.provider.name !== evidence.provider.name ||
      profile.provider.version !== evidence.provider.version)
  )
    context.addIssue({
      code: "custom",
      path: ["analysis_profile", "provider"],
      message: "Analysis profile provider does not match Evidence provider",
    });
};

/** Strict, provider-neutral record for one successful public observation. */
export const evidenceSchema = evidenceBaseSchema.superRefine(
  validateAnalysisProfileProvider,
);

/** Strict Evidence parser that detaches sealed JSON payloads for mutable caller exports. */
export const detachedEvidenceSchema = evidenceBaseSchema
  .safeExtend({
    parameters: detachedJsonObjectSchema,
    raw_result: detachedJsonValueSchema.nullable(),
    normalized_result: detachedJsonValueSchema,
  })
  .superRefine(validateAnalysisProfileProvider);

const authenticatedEvidenceSchema = evidenceSchema.superRefine(
  (evidence, context) => {
    const { evidence_id: evidenceId, ...withoutId } = evidence;
    if (computeEvidenceId(withoutId) !== evidenceId)
      context.addIssue({
        code: "custom",
        path: ["evidence_id"],
        message: "Evidence semantic identifier does not match its record",
      });
  },
);

/** Complete observation whose normalized payload retains its operation-specific type. */
type EvidenceSchemaValue = z.infer<typeof evidenceSchema>;
export type Evidence<Result extends JsonValue = JsonValue> =
  EvidenceSchemaValue & {
    readonly normalized_result: Result;
  };
const immutableEvidenceSnapshots = new WeakMap<object, Evidence>();
const immutableResultSchema = z
  .custom<JsonValue>(isImmutableJsonSnapshot)
  .superRefine((value, context) => {
    const issue = jsonValueValidationIssue(value);
    if (issue !== undefined)
      context.addIssue({ code: "custom", message: issue });
  });
const immutableResultEvidenceSchema = evidenceSchema.safeExtend({
  normalized_result: immutableResultSchema,
});
export type EvidenceLocation = z.infer<typeof evidenceLocationSchema>;

/** Candidate local artifact identity validated by the Evidence subject schema. */
export interface EvidenceSubjectTarget {
  readonly path: string;
  /** The file's SHA-256, or a directory's complete tree digest. */
  readonly sha256: string;
  readonly format: z.infer<typeof subjectIdentitySchema>["format"];
  readonly architecture?: BinaryArchitecture;
  /**
   * What the observation selected inside the bytes. Null selects nothing: the
   * observation covers the whole file even when a session opened one slice of
   * it. Absent also selects nothing, except that a session binds a subject
   * naming its open target's bytes to that target's selection.
   */
  readonly selection?: FileTargetSelection | null;
  /**
   * Present only for a directory named by its complete tree digest: the
   * digest's algorithm and version. `sha256` is then that digest and
   * `format` is `directory`. Absent, the target is a file.
   */
  readonly tree?: DirectoryTreeAlgorithm;
  /** Preserve an existing Evidence subject's display name when deriving observations. */
  readonly name?: string;
}

/** The tree digest algorithm a directory subject names. */
export type DirectoryTreeAlgorithm = Pick<
  DirectoryTargetIdentity,
  "algorithm" | "version"
>;

/** What a producer names as an Evidence subject: a file or directory target, or an identity without a local path such as a URL or an explicit unknown. */
export type EvidenceSubjectInput =
  | EvidenceSubjectTarget
  | BinaryTarget
  | NonFileTargetIdentity;

type FileEvidenceSubject = z.infer<typeof fileSubjectSchema>;
type DirectoryEvidenceSubject = z.infer<typeof directorySubjectSchema>;

/** Whether a subject names a file. */
const isFileSubject = (
  subject: Evidence["subject"] | undefined,
): subject is FileEvidenceSubject => subject?.identity.kind === "file";

/** Whether a subject names a local file or directory; only those have display facts. */
const isLocalSubject = (
  subject: Evidence["subject"] | undefined,
): subject is FileEvidenceSubject | DirectoryEvidenceSubject =>
  subject?.identity.kind === "file" || subject?.identity.kind === "directory";

/** Preserve the complete file or directory subject when deriving a new Evidence observation. */
export const evidenceSubjectTarget = (
  subject: Evidence["subject"] | undefined,
): EvidenceSubjectTarget | undefined => {
  if (!isLocalSubject(subject)) return undefined;
  const { identity } = subject;
  if (identity.kind === "directory")
    return {
      path: subject.local_path,
      sha256: identity.sha256,
      format: "directory",
      tree: { algorithm: identity.algorithm, version: identity.version },
      name: subject.name,
    };
  return {
    path: subject.local_path,
    sha256: identity.sha256,
    format: identity.format,
    name: subject.name,
    ...(identity.architecture === null
      ? {}
      : { architecture: identity.architecture }),
    ...(identity.selection === null ? {} : { selection: identity.selection }),
  };
};

/** Name the same subject in a derived observation: the file or directory target, or the same identity without a local path. */
export const evidenceSubjectInput = (
  subject: Evidence["subject"],
): EvidenceSubjectInput =>
  evidenceSubjectTarget(subject) ?? (subject.identity as NonFileTargetIdentity);

/** The one projection of a producer's subject input into its target identity. */
export const evidenceSubjectTargetIdentity = (
  target: EvidenceSubjectTarget | BinaryTarget,
): FileTargetIdentity | DirectoryTargetIdentity => {
  if ("kind" in target) return binaryTargetIdentity(target);
  if (target.tree === undefined)
    return {
      kind: "file",
      sha256: target.sha256,
      format: target.format,
      architecture: target.architecture ?? null,
      selection: target.selection ?? null,
    };
  if (
    target.format !== "directory" ||
    target.architecture !== undefined ||
    (target.selection ?? null) !== null
  )
    throw new TypeError(
      "A directory subject names only its tree digest; it has no format other than directory, architecture or selection",
    );
  return {
    kind: "directory",
    algorithm: target.tree.algorithm,
    version: target.tree.version,
    sha256: target.sha256,
  };
};

/** Rebind a matching immutable artifact subject to the caller's selected path. */
export const rebindEvidenceSubjectTargetPath = (
  subject: EvidenceSubjectTarget,
  target: EvidenceSubjectTarget | BinaryTarget,
): EvidenceSubjectTarget =>
  sameTargetIdentity(
    evidenceSubjectTargetIdentity(subject),
    evidenceSubjectTargetIdentity(target),
  )
    ? { ...subject, path: target.path }
    : subject;

/** The one builder of a persisted Evidence subject from a producer's target. */
export const evidenceSubject = (
  target: EvidenceSubjectInput,
): Evidence["subject"] =>
  subjectSchema.parse(
    "path" in target
      ? {
          identity: evidenceSubjectTargetIdentity(target),
          name:
            ("name" in target ? target.name : undefined) ??
            (basename(target.path) || "artifact"),
          local_path: target.path,
        }
      : { identity: target, name: null, local_path: null },
  );
/** The target identity an Evidence record commits to; absent only for a partial record. */
export const evidenceTargetIdentity = (evidence: {
  readonly subject?: Evidence["subject"] | undefined;
}): TargetIdentity | null => evidence.subject?.identity ?? null;

/** The file identity an Evidence record names, when its subject is a file. */
export const evidenceFileTarget = (evidence: {
  readonly subject?: Evidence["subject"] | undefined;
}): FileTargetIdentity | undefined => {
  const identity = evidenceTargetIdentity(evidence);
  return identity?.kind === "file" ? identity : undefined;
};

/** The content identity a local file or directory subject commits to. */
export const evidenceLocalTarget = (evidence: {
  readonly subject?: Evidence["subject"] | undefined;
}): FileTargetIdentity | DirectoryTargetIdentity | undefined => {
  const identity = evidenceTargetIdentity(evidence);
  return identity?.kind === "file" || identity?.kind === "directory"
    ? identity
    : undefined;
};

/** Display facts beside the subject identity; never part of the Evidence ID. */
export const evidenceSubjectDisplay = (evidence: {
  readonly subject?: Evidence["subject"] | undefined;
}): { readonly name: string; readonly local_path: string } | undefined => {
  const subject = evidence.subject;
  return isLocalSubject(subject)
    ? { name: subject.name, local_path: subject.local_path }
    : undefined;
};

export type EvidenceAuthority = z.infer<typeof evidenceAuthoritySchema>;
type ExecutionEnvironment = z.infer<typeof executionEnvironmentSchema>;

export type EvidenceProvider = Readonly<z.output<typeof providerSchema>>;

/** Payloads admitted and snapshotted by the ordinary Evidence constructor. */
export interface EvidenceObservationInput {
  readonly predicateType?: string;
  readonly operation: string;
  readonly parameters: unknown;
  readonly result: unknown;
  /** Producer-owned filesystem locations, not names inferred from target data. */
  readonly logicalPathFields?: LogicalPathFields;
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly rawResult?: unknown;
  readonly confidence?: "observed" | "derived" | "inferred";
  readonly authority?: EvidenceAuthority;
  readonly environment?: ExecutionEnvironment | null;
  readonly limitations?: readonly string[];
  readonly relationshipCoverage?: EvidenceRelationshipCoverage;
  readonly locations?: readonly EvidenceLocation[];
  readonly evidenceLinks?: readonly string[];
}

/** Producer facts that already promise JSON, including cooperative Evidence input. */
export interface EvidenceObservation extends EvidenceObservationInput {
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly result: JsonValue;
  readonly rawResult?: JsonValue;
}

type EvidenceWithoutId = Omit<EvidenceSchemaValue, "evidence_id">;

/** Content committed by an Evidence ID, excluding local request/display metadata. */
export const evidenceSemanticContent = (
  evidence: EvidenceWithoutId,
): Record<string, JsonValue> => ({
  subject: evidence.subject.identity,
  provider: evidence.provider,
  analysis_profile: evidence.analysis_profile,
  predicate_type: evidence.predicate_type,
  operation: evidence.operation,
  parameters: evidence.parameters,
  raw_result: evidence.raw_result,
  normalized_result: evidence.normalized_result,
  confidence: evidence.confidence,
  authority: evidence.authority,
  environment: evidence.environment,
  limitations: evidence.limitations,
  relationship_coverage: evidence.relationship_coverage,
  locations: evidence.locations,
  evidence_links: evidence.evidence_links,
});

/** Hash semantic content, including raw results and excluding local metadata. */
const computeEvidenceId = (evidence: EvidenceWithoutId): string =>
  `ev_${digestCanonicalValue(evidenceSemanticContent(evidence), "Evidence")}`;

/** Parse evidence and reject a syntactically valid but tampered semantic ID. */
export const parseEvidence = (input: unknown): Evidence => {
  const immutable =
    typeof input === "object" && input !== null
      ? immutableEvidenceSnapshots.get(input)
      : undefined;
  if (immutable !== undefined) return immutable;
  admitEvidenceRecordFormat(input);
  return authenticatedEvidenceSchema.parse(input);
};

/** Evidence owns all presentation metadata excluded from its semantic identity. */
export const evidenceDisplayMetadataAgree = (
  left: Evidence,
  right: Evidence,
): boolean =>
  left.subject?.name === right.subject?.name &&
  left.subject?.local_path === right.subject?.local_path &&
  left.caller_input_path === right.caller_input_path &&
  isDeepStrictEqual(left.caller_input_paths, right.caller_input_paths) &&
  isDeepStrictEqual(left.provider_selection, right.provider_selection);

/**
 * Adopt the display metadata an incoming copy actually carries, keeping the
 * retained subject and caller-selected inputs where the copy omits them.
 *
 * A copy is produced by a different recording session; it may render the same
 * semantic record without the caller's selected paths or subject display.
 * Display metadata is a presentation fact of the session that recorded the
 * observation, so omission cannot stand for deletion.
 */
export const adoptEvidenceDisplayMetadata = (
  retained: Evidence,
  incoming: Evidence,
): Evidence => {
  const subject = mergedSubjectDisplay(retained.subject, incoming.subject);
  // Display metadata names the caller's selection for this observation. A
  // record already held under the semantic ID keeps the selection this ledger
  // recorded first; a later copy only supplies a fact the retained value lacks.
  const callerInputPath =
    retained.caller_input_path ?? incoming.caller_input_path;
  const callerInputPaths =
    retained.caller_input_paths ?? incoming.caller_input_paths;
  const providerSelection =
    incoming.provider_selection ?? retained.provider_selection;
  if (
    subject === retained.subject &&
    callerInputPath === retained.caller_input_path &&
    callerInputPaths === retained.caller_input_paths &&
    isDeepStrictEqual(providerSelection, retained.provider_selection)
  )
    return retained;
  const display: Record<string, unknown> = { ...retained };
  delete display.subject;
  delete display.caller_input_path;
  delete display.caller_input_paths;
  delete display.provider_selection;
  if (subject !== undefined) display.subject = subject;
  if (callerInputPath !== undefined)
    display.caller_input_path = callerInputPath;
  if (callerInputPaths !== undefined)
    display.caller_input_paths = callerInputPaths;
  if (providerSelection !== undefined)
    display.provider_selection = providerSelection;
  return rememberReboundEvidence(retained, display as unknown as Evidence);
};

/**
 * Per-field display facts keep the retained value wherever the copy omits one.
 * The subject is either present or null, so a null copy keeps the retained
 * subject rather than clearing the display identity.
 */
const mergedSubjectDisplay = (
  retained: Evidence["subject"],
  incoming: Evidence["subject"],
): Evidence["subject"] => {
  if (retained === incoming) return retained;
  // A copy that carries no subject cannot clear the recording session's one.
  if (retained === null || incoming === null) return retained;
  // Only a file subject carries display facts; every other subject is
  // identity, so the retained one wins rather than being rewritten.
  if (!isFileSubject(retained) || !isFileSubject(incoming)) return retained;
  if (
    incoming.name === retained.name &&
    incoming.local_path === retained.local_path
  )
    return retained;
  return {
    ...retained,
    name: incoming.name,
    local_path: incoming.local_path || retained.local_path,
  };
};

/** Authenticate and seal a ledger-owned snapshot; external mutable values are copied first. */
export const immutableEvidence = (input: unknown): Evidence => {
  const parsed = parseEvidence(input);
  return rememberImmutableEvidence(
    canBorrowParsedJsonSnapshot(input, parsed) ? input : parsed,
  );
};

/**
 * Authenticate a record already validated and exclusively owned by
 * `evidenceSchema`, avoiding a second schema parse and deep clone.
 */
export const authenticateParsedEvidence = (
  record: Evidence,
  seal: boolean,
): Evidence => {
  const immutable = immutableEvidenceSnapshots.get(record);
  if (immutable !== undefined) return immutable;
  admitEvidenceRecordFormat(record);
  const { evidence_id: evidenceId, ...withoutId } = record;
  if (computeEvidenceId(withoutId) !== evidenceId)
    throw new z.ZodError([
      {
        code: "custom",
        path: ["evidence_id"],
        message: "Evidence semantic identifier does not match its record",
      },
    ]);
  if (!seal) return record;
  return rememberImmutableEvidence(freezeOwnedJsonTreeSnapshot(record));
};

/** Rebind display path metadata when an authenticated record names this target. */
export const rebindEvidenceToTargetPath = (
  evidence: Evidence,
  target: EvidenceSubjectTarget,
): Evidence => {
  const subject = evidence.subject;
  if (!isLocalSubject(subject)) return evidence;
  if (
    !sameTargetIdentity(subject.identity, evidenceSubjectTargetIdentity(target))
  )
    return evidence;
  if (
    target.path === subject.local_path &&
    (target.name === undefined || target.name === subject.name)
  )
    return evidence;
  const reboundSubject = subjectSchema.parse({
    ...subject,
    name: target.name ?? (basename(target.path) || "artifact"),
    local_path: target.path,
  });
  const reboundEvidence = { ...evidence, subject: reboundSubject };
  if (!isImmutableEvidence(evidence)) return immutableEvidence(reboundEvidence);

  // The original authenticated Evidence owns immutable payloads. Only the
  // small display subject and envelope are new, so preserve those payloads
  // without reparsing a potentially large analysis result.
  return rememberReboundEvidence(evidence, reboundEvidence);
};

/** Bind the exact selected request path without changing semantic identity or stored history. */
export const withEvidenceCallerInputPath = (
  evidence: Evidence,
  rawPath: string | undefined,
  additionalPaths?: CallerInputPaths,
): Evidence => {
  const callerInputPath =
    rawPath === undefined ? undefined : nulFreeStringSchema.parse(rawPath);
  const owned = immutableEvidence(evidence);
  const paths =
    additionalPaths === undefined
      ? undefined
      : callerInputPathsSchema.parse(additionalPaths);
  const samePaths =
    paths === undefined || isDeepStrictEqual(owned.caller_input_paths, paths);
  if (
    (callerInputPath === undefined ||
      owned.caller_input_path === callerInputPath) &&
    samePaths
  )
    return owned;
  // The authenticated source owns its immutable payloads. Only this small
  // envelope changes, so replay does not copy a document-sized result.
  const rebound = {
    ...owned,
    ...(callerInputPath === undefined
      ? {}
      : { caller_input_path: callerInputPath }),
    ...(paths === undefined ? {} : { caller_input_paths: paths }),
  };
  return rememberReboundEvidence(owned, rebound);
};

/** Bind the recording session's provider selection facts without changing semantic identity. */
export const withEvidenceProviderSelection = (
  evidence: Evidence,
  selection: ProviderSelectionProvenance | undefined,
): Evidence => {
  if (selection === undefined) return immutableEvidence(evidence);
  const provenance = providerSelectionProvenanceSchema.parse(selection);
  const owned = immutableEvidence(evidence);
  if (isDeepStrictEqual(owned.provider_selection, provenance)) return owned;
  const rebound = { ...owned, provider_selection: provenance };
  return rememberReboundEvidence(owned, rebound);
};

/** Carry the source's sealing proof before sealing only the changed envelope. */
const rememberReboundEvidence = (
  source: Evidence,
  rebound: Evidence,
): Evidence => {
  // Each own member belongs to an authenticated immutable source. Register
  // these shared roots so sealing the envelope never walks their payloads.
  for (const key of Object.keys(source))
    immutableJsonSnapshotMember(source, key);
  return rememberImmutableEvidence(rebound);
};

/** Recognize authenticated Evidence whose complete reachable JSON data is immutable. */
export const isImmutableEvidence = (evidence: Evidence): boolean =>
  immutableEvidenceSnapshots.has(evidence);

const rememberImmutableEvidence = (evidence: Evidence): Evidence => {
  freezeJsonSnapshot(evidence);
  immutableEvidenceSnapshots.set(evidence, evidence);
  return evidence;
};

/** Ownership policy for the freshly parsed Evidence snapshot. */
export interface EvidenceCreationOptions {
  readonly immutable?: boolean;
  /** Opt-in configuration for logical path root redaction at Evidence creation time. */
  readonly logicalRoot?: LogicalPathRootMapping;
  /** Selected spelling is recorded only when this target matches the subject. */
  readonly callerTarget?: BinaryTarget | null | undefined;
}

/** Admit payloads into deterministic Evidence bound to an immutable artifact subject. */
export const createEvidence = (
  target: EvidenceSubjectInput | undefined,
  provider: EvidenceProvider,
  observation: EvidenceObservationInput,
  options?: EvidenceCreationOptions,
): Evidence => {
  const { normalized, sharedResult } = normalizeEvidenceObservation(
    target,
    provider,
    observation,
    options,
  );
  const evidence = {
    ...normalized,
    evidence_id: computeEvidenceId(normalized),
  };
  // Seal this already parsed, exclusively owned snapshot without authenticating
  // or copying its payload again, including later partial-error delivery.
  if (sharedResult || options?.immutable === true) {
    // The normalizer's JSON parser clones mutable payloads into trees and only
    // borrows previously sealed roots. No graph-sized sealing scratch is needed.
    freezeOwnedJsonTreeSnapshot(evidence);
    immutableEvidenceSnapshots.set(evidence, evidence);
  }
  return evidence;
};

/** Create Evidence from owned immutable JSON while exposing cooperative computation steps. */
export function* createImmutableEvidenceSteps(
  target: EvidenceSubjectInput | undefined,
  provider: EvidenceProvider,
  observation: EvidenceObservation,
  options?: EvidenceCreationOptions,
): Generator<void, Evidence> {
  if (!isImmutableJsonSnapshot(observation.result))
    throw new TypeError(
      "Cooperative Evidence requires an authenticated immutable result",
    );
  // The envelope parser below retains its usual diagnostics, using the completed
  // immutable validation rather than traversing the payload synchronously again.
  yield* jsonValueValidationSteps(observation.result);
  const applied =
    options?.logicalRoot === undefined
      ? undefined
      : yield* applyLogicalRootRedactionSteps(
          target,
          observation,
          options.logicalRoot,
        );
  const { normalized } = normalizeEvidenceObservation(
    target,
    provider,
    observation,
    options,
    applied,
  );
  const semantic = evidenceSemanticContent(normalized);
  const counted = { bytes: 0 };
  const digest = yield* canonicalJsonDigestSteps(semantic, counted);
  const evidence = rememberImmutableEvidence({
    ...normalized,
    evidence_id: `ev_${digest}`,
  });
  // The digest streamed the validated result's exact bytes; only the envelope
  // around it is measured again, so delivery never re-walks the result.
  const semanticEnvelope = { bytes: 0 };
  yield* canonicalJsonDigestSteps(
    { ...semantic, normalized_result: null },
    semanticEnvelope,
  );
  rememberJsonValueByteLength(
    evidence,
    jsonValueByteLength({ ...evidence, normalized_result: null }) +
      counted.bytes -
      semanticEnvelope.bytes,
  );
  return evidence;
}

interface AppliedLogicalPathRootOutcome {
  readonly effectiveTarget: EvidenceSubjectInput | undefined;
  readonly effectiveObservation: EvidenceObservationInput;
  readonly addedLimitations: readonly string[];
}

const applyLogicalRootRedaction = (
  target: EvidenceSubjectInput | undefined,
  observation: EvidenceObservationInput,
  mapping: LogicalPathRootMapping,
): AppliedLogicalPathRootOutcome => {
  const steps = applyLogicalRootRedactionSteps(target, observation, mapping);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

function* applyLogicalRootRedactionSteps(
  target: EvidenceSubjectInput | undefined,
  observation: EvidenceObservationInput,
  mapping: LogicalPathRootMapping,
): Generator<void, AppliedLogicalPathRootOutcome> {
  let outsideCount = 0;
  let effectiveTarget = target;
  if (
    target !== undefined &&
    "path" in target &&
    typeof target.path === "string"
  ) {
    const res = normalizeLogicalPath(target.path, mapping);
    if (res.kind === "mapped") {
      // Preserve the display name before rewriting the path: when the target IS
      // the mapped root (path === mapping.root), res.path becomes the bare
      // logical prefix (e.g. "workspace://") and basename() would return an
      // empty string, causing evidenceSubject to fall back to "artifact".
      const preservedName =
        "name" in target && target.name != null
          ? target.name
          : basename(target.path) || undefined;
      effectiveTarget = {
        ...target,
        ...(preservedName !== undefined ? { name: preservedName } : {}),
        path: res.path,
      };
    } else if (res.kind === "outside-root") {
      outsideCount += 1;
    } else if (res.kind === "invalid") {
      throw new Error(res.reason);
    }
  }

  const {
    observation: effectiveObservation,
    mappedCount,
    outsideCount: obsOutsideCount,
  } = yield* redactEvidenceObservationPathsSteps(observation, mapping);

  const totalOutsideCount = outsideCount + obsOutsideCount;
  const addedLimitations: string[] = [];
  addedLimitations.push(
    observation.logicalPathFields === undefined
      ? "logical-root redaction incomplete; producer did not declare filesystem field locations."
      : "logical-root mapping covers only producer-declared filesystem fields; other recorded data may contain host paths.",
  );
  const prefix = normalizeLogicalPrefix(
    mapping.logicalPrefix ?? DEFAULT_LOGICAL_ROOT_PREFIX,
  );
  if (
    mappedCount > 0 ||
    (target !== undefined &&
      effectiveTarget !== undefined &&
      "path" in target &&
      "path" in effectiveTarget &&
      effectiveTarget.path !== target.path)
  ) {
    addedLimitations.push(
      `Local filesystem paths under configured logical root were normalized to '${prefix}' before Evidence sealing.`,
    );
  }
  if (totalOutsideCount > 0) {
    addedLimitations.push(
      "logical-root redaction incomplete; host-local path retained.",
    );
  }

  return { effectiveTarget, effectiveObservation, addedLimitations };
}

/** Borrow input collections for admission. */
export const evidenceEnvelopeForAdmission = (
  target: EvidenceSubjectInput | undefined,
  provider: EvidenceProvider,
  observation: EvidenceObservationInput,
  callerTarget?: EvidenceCreationOptions["callerTarget"],
) => {
  const resolvedTarget = target ?? unknownTarget("not-observed");
  const subject = evidenceSubject(resolvedTarget);
  const callerInputPath =
    callerTarget?.callerInputPath !== undefined &&
    isFileSubject(subject) &&
    subject.local_path === callerTarget.path &&
    sameTargetIdentity(subject.identity, binaryTargetIdentity(callerTarget))
      ? callerTarget.callerInputPath
      : undefined;
  return {
    ...(callerInputPath === undefined
      ? {}
      : { caller_input_path: callerInputPath }),
    evidence_id: `ev_${"0".repeat(64)}`,
    evidence_format: EVIDENCE_FORMAT_REVISION,
    subject,
    provider: {
      id: provider.id,
      name: provider.name,
      version: provider.version,
    },
    analysis_profile: observation.analysisProfile ?? null,
    predicate_type: observation.predicateType ?? ANALYSIS_EVIDENCE_PREDICATE,
    operation: observation.operation,
    parameters: observation.parameters,
    raw_result: observation.rawResult ?? null,
    normalized_result: observation.result,
    confidence: observation.confidence ?? "observed",
    // Only a subject that names an identified target can support shipment
    // authority; an unknown target names no artifact and claims none.
    authority:
      observation.authority ??
      (subject.identity.kind === "unknown"
        ? "analyst-inference"
        : "shipped-artifact"),
    environment: observation.environment ?? null,
    limitations: observation.limitations ?? [],
    ...(observation.relationshipCoverage === undefined
      ? { relationship_coverage: null }
      : { relationship_coverage: observation.relationshipCoverage }),
    locations: observation.locations ?? [],
    evidence_links: observation.evidenceLinks ?? [],
  };
};

const normalizeEvidenceObservation = (
  target: EvidenceSubjectInput | undefined,
  provider: EvidenceProvider,
  observation: EvidenceObservationInput,
  options?: EvidenceCreationOptions,
  applied?: AppliedLogicalPathRootOutcome,
) => {
  const { effectiveTarget, effectiveObservation, addedLimitations } =
    applied ??
    (options?.logicalRoot !== undefined
      ? applyLogicalRootRedaction(target, observation, options.logicalRoot)
      : {
          effectiveTarget: target,
          effectiveObservation: observation,
          addedLimitations: [],
        });
  const envelope = evidenceEnvelopeForAdmission(
    effectiveTarget,
    provider,
    effectiveObservation,
    options?.callerTarget,
  );
  if (addedLimitations.length > 0) {
    envelope.limitations = [...envelope.limitations, ...addedLimitations];
  }
  const sharedResult =
    typeof effectiveObservation.result === "object" &&
    effectiveObservation.result !== null &&
    isImmutableJsonSnapshot(effectiveObservation.result);
  const selectedSchema = sharedResult
    ? immutableResultEvidenceSchema
    : evidenceSchema;
  const normalized = selectedSchema.parse(envelope);
  // The envelope has already been parsed into an independent snapshot. Only
  // its derived identifier changes here; parsing again clones the full payload
  // and recomputes the same digest while the previous snapshot is still live.
  return { normalized, sharedResult };
};
