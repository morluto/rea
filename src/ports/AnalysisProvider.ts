import { z } from "zod";

import type { RetainedResourceScope } from "../resources/index.js";
import type { AnalysisWorkScope } from "./AnalysisWorkScope.js";
import type { AnalysisObservation } from "../domain/analysisObservation.js";
import type { ProviderInspectionScope } from "./ProviderInspectionScope.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { BundleExecutableProvenance } from "../domain/apple/bundleExecutableProvenance.js";
import type { TargetApplicability } from "../domain/targetApplicability.js";
import type { OfficialToolName } from "../contracts/officialToolContracts.js";
import type { EnhancedToolName } from "../contracts/enhancedInputs.js";
import type { NativeToolName } from "../contracts/native/nativeToolContracts.js";
import type { ArtifactAnalysisOperation } from "../contracts/artifactToolContracts.js";
import type { ManagedToolName } from "../contracts/managed/managedToolContracts.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import type { EngineCloseReport } from "../domain/engineCloseReport.js";
import type {
  Evidence,
  EvidenceAuthority,
  EvidenceLocation,
  EvidenceSubjectTarget,
} from "../domain/evidence.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import {
  pseudocodeAbsenceSchema,
  type PseudocodeAbsence,
} from "../domain/native/pseudocodeAbsence.js";
import {
  analysisSourceDescriptorSchema,
  type AnalysisSourceDescriptor,
} from "../domain/analysisSource.js";
import type { ProgressReporter } from "./ProgressReporter.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import type { ProcessLineageObservation } from "../process/ProcessOwnership.js";
import type {
  ProviderOperationHealth,
  ProviderRequestCallerState,
} from "../domain/providerOperationHealth.js";
import type { ProviderReleaseVerification } from "../domain/providerReleaseVerification.js";
import {
  relationshipCoverageSchema,
  type RelationshipCoverage,
} from "../domain/relationshipCoverage.js";

/**
 * How many functions one decompile request names in `upcomingDecompiles`,
 * its own first. A provider that prepares them together retains that many
 * results at most, so a larger window would only discard work. This is a
 * batching size, not an analysis limit, and a provider is free to ignore it.
 */
export const UPCOMING_DECOMPILES_WINDOW = 32;

export interface ExecutionOptions {
  /** Request available export-body facts with the procedure inventory. */
  readonly includeExportBodyMetadata?: true;
  /** Ephemeral state shared only by one composed workflow. */
  readonly workScope?: AnalysisWorkScope;
  /**
   * A caller's own read of the bound target, not a workflow-internal read:
   * `one-shot-target` is a single CLI answer bound to its isolated target, and
   * `session-target` is a direct tool call on the session's active target.
   * Neither names a persistent default document.
   */
  readonly snapshotContext?: "one-shot-target" | "session-target";
  readonly signal?: AbortSignal;
  /**
   * Procedures a composed workflow will decompile next, this request's own
   * first. Advisory: a provider may prepare them together, and every later
   * request still returns its own result or failure.
   */
  readonly upcomingDecompiles?: readonly string[];
  /** Bundle facts from the current target admission, even when a client is reused. */
  readonly bundleExecutableProvenance?: BundleExecutableProvenance | null;
  readonly progress?: ProgressReporter;
  /** The composed workflow will cite this observation and needs its Evidence. */
  readonly retainEvidence?: true;
  /**
   * Set when a procedure selector came from provider output, such as a
   * revisited callee, rather than from the caller. A provider-derived
   * selector is never the caller's input mistake. Absent means the caller
   * supplied it.
   */
  readonly selectorOrigin?: "provider";
  /**
   * Whether the caller's catalog advertises an operation; refusal recovery
   * names only advertised operations. Absent means every operation is.
   */
  readonly isOperationAdvertised?: (operation: AnalysisOperation) => boolean;
}

/** Closed operations accepted by provider-backed analysis sessions. */
export type AnalysisOperation =
  | OfficialToolName
  | EnhancedToolName
  | NativeToolName
  | ArtifactAnalysisOperation
  | ManagedToolName
  // Provider aggregate and composed public overview have distinct Evidence and
  // snapshot identities. This capability does not add a CLI/MCP tool.
  | "read_binary_inventory_summary"
  | "health";

/** Atomic successful provider observation with exact producing provenance. */
export interface AnalysisExecution extends AnalysisObservation {
  readonly provider: ProviderIdentity;
  /** Provider-observed cause of a null pseudocode result, when known. */
  readonly pseudocodeAbsence?: PseudocodeAbsence;
  /**
   * Provider-reported pseudocode language for a `procedure_pseudo_code`
   * observation. Absent means unavailable; consumers must not invent one.
   */
  readonly pseudocodeLanguage?: string;
  /**
   * Provider-reported pseudocode representation for a `procedure_pseudo_code`
   * observation. Absent means unavailable.
   */
  readonly pseudocodeRepresentation?: string;
  /**
   * Provider-reported production source kind for a `procedure_pseudo_code`
   * observation (for example `single-function` or `project-export`). Absent
   * means unavailable.
   */
  readonly pseudocodeSource?: string;
  /**
   * Compact provider-owned facts for this execution. This is not an Evidence
   * record and is not restored by snapshot replay; consumers must treat its
   * absence as unknown.
   */
  readonly sourceDescriptor?: AnalysisSourceDescriptor;
  /** Session-issued identity of the committed record consumed by this execution. */
  readonly evidenceId?: string;
  /**
   * The entries of `limitations` that describe the provider session rather
   * than this call. `limitations` still holds them, so a consumer that
   * ignores this field keeps the full text. A session owner may state them
   * once and reference a retained session-context record afterwards.
   */
  readonly sessionLimitations?: readonly string[];
  /** Result-specific veto of snapshot replay; Evidence remains retainable. */
  readonly cachePolicy?: "live";
  /**
   * Whether the provider capped an `xrefs` read: true when it reported a
   * truncation, false when it explicitly reported none. Absent when it reports
   * nothing, which is not a completeness claim. The direct xrefs result stays
   * address-only; composed workflows may use this fact to describe coverage.
   */
  readonly referencesTruncated?: boolean;
  /** The producer needs this observation retained as source Evidence for composed workflows. */
  readonly requiresSourceEvidence?: true;
  /** Known reference-discovery gaps; absent means coverage was not reported. */
  readonly referenceCoverageGaps?: readonly {
    readonly code: string;
    readonly scope: "image" | "observation";
    readonly description: string;
  }[];
  /** Typed source facts for this live xref observation; absent means unreported. */
  readonly referenceClassifications?: readonly {
    readonly sourceAddress: string;
    readonly targetAddress: string;
    readonly kind: "stored_pointer";
    readonly provenance: string;
    readonly width: number;
  }[];
  /**
   * Sibling operations known to be unavailable at the provider level when this
   * operation answered from a standalone or fallback path.
   */
  readonly siblingUnavailability?: AnalysisCapabilityUnavailableError;
}

export interface CreateAnalysisExecutionOptions {
  readonly rawResult?: unknown;
  readonly pseudocodeAbsence?: PseudocodeAbsence;
  readonly pseudocodeLanguage?: string;
  readonly pseudocodeRepresentation?: string;
  readonly pseudocodeSource?: string;
  readonly sourceDescriptor?: AnalysisSourceDescriptor;
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly cachePolicy?: "live";
  readonly limitations?: readonly string[];
  /** Entries of `limitations` that describe the session, not this call. */
  readonly sessionLimitations?: readonly string[];
  readonly relationshipCoverage?: RelationshipCoverage;
  readonly referencesTruncated?: boolean;
  readonly requiresSourceEvidence?: true;
  readonly referenceClassifications?: AnalysisExecution["referenceClassifications"];
  readonly referenceCoverageGaps?: AnalysisExecution["referenceCoverageGaps"];
  readonly siblingUnavailability?: AnalysisCapabilityUnavailableError;
  readonly locations?: readonly EvidenceLocation[];
  readonly sourceEvidence?: readonly Evidence[];
  readonly subject?: EvidenceSubjectTarget | null;
  readonly authority?: EvidenceAuthority;
}

const pseudocodeFactStringSchema = z.string().min(1);

/**
 * Build a validated atomic provider observation at an adapter boundary.
 *
 * Pass `rawResult` only for a provider representation distinct from
 * `result`. Omitting it records `null` rather than a second complete copy of
 * the normalized result in every Evidence record and tool response.
 */
export function createAnalysisExecution<Subject extends EvidenceSubjectTarget>(
  result: unknown,
  provider: ProviderIdentity,
  options: CreateAnalysisExecutionOptions & { readonly subject: Subject },
): Omit<AnalysisExecution, "subject"> & { readonly subject: Subject };
export function createAnalysisExecution(
  result: unknown,
  provider: ProviderIdentity,
  options?: CreateAnalysisExecutionOptions,
): AnalysisExecution;
export function createAnalysisExecution(
  result: unknown,
  provider: ProviderIdentity,
  options: CreateAnalysisExecutionOptions = {},
): AnalysisExecution {
  return {
    result: jsonValueSchema.parse(result),
    rawResult:
      options.rawResult === undefined
        ? null
        : jsonValueSchema.parse(options.rawResult),
    provider,
    ...(options.pseudocodeAbsence === undefined
      ? {}
      : {
          pseudocodeAbsence: pseudocodeAbsenceSchema.parse(
            options.pseudocodeAbsence,
          ),
        }),
    ...(options.pseudocodeLanguage === undefined
      ? {}
      : {
          pseudocodeLanguage: pseudocodeFactStringSchema.parse(
            options.pseudocodeLanguage,
          ),
        }),
    ...(options.pseudocodeRepresentation === undefined
      ? {}
      : {
          pseudocodeRepresentation: pseudocodeFactStringSchema.parse(
            options.pseudocodeRepresentation,
          ),
        }),
    ...(options.pseudocodeSource === undefined
      ? {}
      : {
          pseudocodeSource: pseudocodeFactStringSchema.parse(
            options.pseudocodeSource,
          ),
        }),
    ...(options.sourceDescriptor === undefined
      ? {}
      : {
          sourceDescriptor: analysisSourceDescriptorSchema.parse(
            options.sourceDescriptor,
          ),
        }),
    ...(options.cachePolicy === undefined
      ? {}
      : { cachePolicy: options.cachePolicy }),
    ...(options.analysisProfile === undefined
      ? {}
      : { analysisProfile: structuredClone(options.analysisProfile) }),
    limitations: [...(options.limitations ?? [])],
    ...(options.sessionLimitations === undefined
      ? {}
      : { sessionLimitations: [...options.sessionLimitations] }),
    ...(options.relationshipCoverage === undefined
      ? {}
      : {
          relationshipCoverage: relationshipCoverageSchema.parse(
            options.relationshipCoverage,
          ),
        }),
    ...(options.referencesTruncated === undefined
      ? {}
      : { referencesTruncated: options.referencesTruncated }),
    ...(options.requiresSourceEvidence === undefined
      ? {}
      : { requiresSourceEvidence: options.requiresSourceEvidence }),
    ...(options.referenceCoverageGaps === undefined
      ? {}
      : { referenceCoverageGaps: options.referenceCoverageGaps }),
    ...(options.referenceClassifications === undefined
      ? {}
      : { referenceClassifications: options.referenceClassifications }),
    ...(options.siblingUnavailability === undefined
      ? {}
      : { siblingUnavailability: options.siblingUnavailability }),
    locations: [...(options.locations ?? [])],
    ...(options.sourceEvidence === undefined
      ? {}
      : { sourceEvidence: Object.freeze([...options.sourceEvidence]) }),
    ...(options.subject === undefined ? {} : { subject: options.subject }),
    ...(options.authority === undefined
      ? {}
      : { authority: options.authority }),
  };
}

/** Provider-neutral application capability for one analysis operation. */
export interface AnalysisOperationPort {
  /** The session retains workflow resources whose final cleanup failed. */
  readonly resourceScope?: RetainedResourceScope | undefined;
  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
  /** Look up a snapshot-replayed observation for an exact query without running the provider. */
  lookupCachedExecution?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): AnalysisExecution | undefined;
  /** Retain Evidence and snapshot replay for an execution answered under a resolved selector. */
  retainResolvedExecution?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    execution: AnalysisExecution,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): Result<AnalysisExecution, AnalysisError>;
}

/** Retained provider-process observation attributed to its producing provider. */
export interface ProviderRuntimeLineageSnapshot {
  readonly provider: ProviderIdentity;
  readonly observation: ProcessLineageObservation;
}

/** One provider's current serial-request activity, including detached callers. */
export interface ProviderRequestActivitySnapshot {
  readonly provider: ProviderIdentity;
  readonly active: {
    readonly requestId: number;
    readonly operation: string;
    readonly elapsedMs: number;
    readonly callerState: ProviderRequestCallerState;
  } | null;
  readonly queuedRequests: number;
}

/** Provider session bound to exactly one parsed artifact. */
export interface AnalysisClient extends AnalysisOperationPort {
  /** Execute only if this operation can run without loading or starting a provider. */
  executeIfReady?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError> | undefined>;
  /** Retained token-verified process snapshots for dynamic providers this client started. */
  runtimeLineageSnapshots?(): readonly ProviderRuntimeLineageSnapshot[];
  /** Current provider work that may outlive a timed-out or cancelled caller. */
  requestActivitySnapshots?(): readonly ProviderRequestActivitySnapshot[];
  /** Local reuse admission is separate from observed native process health. */
  reuseReadiness?(): "ready" | "blocked" | "unknown";
  /** Current operational health for the active provider bridge. */
  operationHealthSnapshot?(): ProviderOperationHealth | undefined;
  /**
   * What closing now would report as engine state released unsaved, without
   * closing. Only a close reports it, so other transitions refuse to release it.
   */
  unsavedCloseReport?(): EngineCloseReport | null;
  /**
   * Close owned resources and retain failed cleanup for a later retry. A
   * report names engine state the close released without persisting it.
   */
  close(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainDocument?: boolean;
      /** Report each owned cleanup failure as soon as its owner observes it. */
      readonly onCleanupFailure?: (failure: AnalysisError) => void;
    },
  ): Promise<Result<EngineCloseReport | null, AnalysisError>>;
}

/** Per-client identity allocated before any provider side effect starts. */
export interface AnalysisClientContext {
  readonly runId: string;
}

export type { RetainedResourceScope };

export interface ProviderIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
}

/** Typed analysis profile resolved before provider startup; null means unresolved. */
export interface AnalysisProfileResolution {
  readonly profile: AnalysisProfileCommitment | null;
  /** Readiness fact for the resolved selection; omitted means not reported. */
  readonly releaseVerification?: ProviderReleaseVerification;

  /** Closing a client can publish state that invalidates a previewed profile. */
  readonly refreshAfterRetirement?: true;
  /** Keep provider-private facts bound to this selection without Evidence serialization. */
  readonly createClient?: AnalysisProviderBoundClientFactory;
}

export type AnalysisProviderBoundClientFactory = (
  target: BinaryTarget,
  profile: AnalysisProfileCommitment,
  context?: AnalysisClientContext,
) => AnalysisClient;

/** Cancellation context for side-effect-free provider profile resolution. */
export interface AnalysisProviderInspectionOptions {
  readonly signal?: AbortSignal;
  readonly scope?: ProviderInspectionScope;
  readonly resourceScope?: RetainedResourceScope;
}

export interface AnalysisProfileResolutionOptions extends AnalysisProviderInspectionOptions {
  readonly resourceScope?: RetainedResourceScope;
}

interface CapabilityEffects {
  readonly mutatesArtifact: boolean;
  readonly launchesProcess: boolean;
  readonly mayShowUi: boolean;
  readonly mayAccessNetwork: boolean;
  readonly mayWriteFilesystem: boolean;
  readonly changesPermissions: boolean;
  readonly requiresRoot: boolean;
}

type CapabilityAvailability =
  | {
      readonly available: true;
      readonly reason: null;
      readonly availabilityCode?: null;
    }
  | {
      readonly available: false;
      readonly reason: string;
      readonly availabilityCode?: ProviderRejectionCode;
      /** Provider-owned explanation and recovery for an attempted operation. */
      readonly userMessage?: string;
      /**
       * Recovery instruction from the owner that made this operation
       * unavailable. Static capability facts omit it.
       */
      readonly remediation?: string;
    };

export type CapabilityDescriptor = CapabilityAvailability & {
  /** Provider-owned static target requirements, evaluated for an open target. */
  readonly targetApplicability?: TargetApplicability;
  /**
   * Snapshot opts immutable, profile-bound reads into replay despite incidental
   * private filesystem writes. Live state must always be re-observed. Omitting
   * this policy retains conservative effect checks; mutation and UI-state
   * exclusions apply to every policy.
   */
  readonly cachePolicy?: "snapshot" | "live";
  readonly independentDecompile?: true;
  /** Standalone decompilation of an evidenced exact direct-call destination. */
  readonly callDestinationDecompile?: true;
  /** Exact source profile for an operation implemented by a versioned local reader. */
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly provider: ProviderIdentity;
  readonly operation: Exclude<AnalysisOperation, "health">;
  readonly effects: CapabilityEffects;
  readonly limitations: readonly string[];
  /** Whether analyze_function can supply value flow for some procedures. */
  readonly nativeValueFlow?:
    | { readonly status: "supported" }
    | { readonly status: "unavailable"; readonly reason: string };
};

/** Factory and capability declaration for an analysis implementation. */
export interface AnalysisProvider {
  identity(): ProviderIdentity;
  capabilities(): readonly CapabilityDescriptor[];
  resolveAnalysisProfile?(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>>;
  createClient(
    target: BinaryTarget,
    profile?: AnalysisProfileCommitment,
    context?: AnalysisClientContext,
  ): AnalysisClient;
}

/** Bounded host observation made without starting an analysis process. */
export type ProviderAvailability =
  | {
      readonly status: "available";
      readonly code: null;
      readonly reason: null;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly status: "unavailable";
      readonly code: ProviderRejectionCode;
      /** What the owner observed; not a repair instruction. */
      readonly reason: string;
      /** The owner's repair instruction for this exact failure. */
      readonly remediation: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    };

/** Provider-owned target support observation before profile resolution. */
export type ProviderTargetSupport =
  | {
      readonly status: "unknown";
      readonly code: null;
      readonly reason: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly status: "supported";
      readonly code: null;
      readonly reason: null;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly status: "unsupported";
      readonly code:
        | "target_kind_unsupported"
        | "target_format_unsupported"
        | "architecture_unsupported"
        | "target_role_unsupported"
        | "managed_target_unsupported";
      readonly reason: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    };

/** One owner-observed availability/capability snapshot for provider discovery. */
export interface AnalysisProviderReadinessSnapshot {
  readonly availability: ProviderAvailability;
  readonly capabilities: readonly CapabilityDescriptor[];
}

/** Deep provider candidate discoverable before one target-bound route is chosen. */
export interface AnalysisProviderCandidate extends AnalysisProvider {
  /**
   * Own inspection through final reads and cleanup. Observe the supplied owner
   * signal cooperatively; resolve only after finalization settles, retaining any
   * failed cleanup capability. Registry cancellation and shutdown join this
   * completion rather than abandoning the promise.
   */
  resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>>;
  /** Await prerequisite observations and finalization under the supplied owner signal. */
  inspectAvailability(
    options?: AnalysisProviderInspectionOptions,
  ): ProviderAvailability | Promise<ProviderAvailability>;
  inspectReadinessSnapshot?(
    options?: AnalysisProviderInspectionOptions,
  ):
    | AnalysisProviderReadinessSnapshot
    | Promise<AnalysisProviderReadinessSnapshot>;
  inspectTargetSupport(target: BinaryTarget): ProviderTargetSupport;
  inspectTargetSupportWithOptions?(
    target: BinaryTarget,
    options?: AnalysisProviderInspectionOptions,
  ): Promise<ProviderTargetSupport>;
  /** Observe retained candidate cleanup without starting or retrying work. */
  hasPendingOwnedResources?(): boolean;
  /** Release candidate resources that are independent of any active client. */
  closeOwnedResources?(): Promise<Result<null, AnalysisError>>;
}

/** Request-dispatched provider boundary with availability probing and cleanup. */
export interface RequestAnalysisPort<TRequest> {
  inspectAvailability(signal?: AbortSignal): Promise<ProviderAvailability>;
  close(): Promise<void>;
  execute(
    request: TRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}
