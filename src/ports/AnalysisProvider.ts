import type { RetainedResourceScope } from "../resources/index.js";
import type { AnalysisWorkScope } from "./AnalysisWorkScope.js";
import type { AnalysisObservation } from "../domain/analysisObservation.js";
import type { ProviderInspectionScope } from "./ProviderInspectionScope.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import type { BundleExecutableProvenance } from "../domain/apple/bundleExecutableProvenance.js";
import type { TargetApplicability } from "../domain/targetApplicability.js";
import type { ProviderSessionReset } from "../contracts/sessionStatusContract.js";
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
  pseudocodeRepresentationSchema,
  type PseudocodeRepresentation,
} from "../domain/native/pseudocodeRepresentation.js";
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

export const UPCOMING_DECOMPILES_WINDOW = 32;
export const UPCOMING_DECOMPILES_NAMED = 256;

export interface ExecutionOptions {
  readonly includeExportBodyMetadata?: true;
  readonly workScope?: AnalysisWorkScope;
  readonly snapshotContext?: "one-shot-target" | "session-target";
  readonly signal?: AbortSignal;
  /**
   * Procedures a composed workflow will decompile next, this request's own
   * first. Advisory: a provider may prepare them together, and every later
   * request still returns its own result or failure.
   */
  readonly upcomingDecompiles?: readonly string[];
  readonly bundleExecutableProvenance?: BundleExecutableProvenance | null;
  readonly progress?: ProgressReporter;
  readonly retainEvidence?: true;
  readonly selectorOrigin?: "provider";
  readonly isOperationAdvertised?: (operation: AnalysisOperation) => boolean;
}

export type AnalysisOperation =
  | OfficialToolName
  | EnhancedToolName
  | NativeToolName
  | ArtifactAnalysisOperation
  | ManagedToolName
  | "read_binary_inventory_summary"
  | "health";

export interface AnalysisExecution extends AnalysisObservation {
  readonly provider: ProviderIdentity;
  readonly pseudocodeAbsence?: PseudocodeAbsence;
  readonly pseudocodeRepresentation?: PseudocodeRepresentation;
  readonly sourceDescriptor?: AnalysisSourceDescriptor;
  readonly evidenceId?: string;
  readonly sessionLimitations?: readonly string[];
  readonly cachePolicy?: "live";
  /**
   * Whether the provider capped an `xrefs` read: true when it reported a
   * truncation, false when it explicitly reported none. Absent when it reports
   * nothing, which is not a completeness claim. The direct xrefs result stays
   * address-only; composed workflows may use this fact to describe coverage.
   */
  readonly referencesTruncated?: boolean;
  readonly requiresSourceEvidence?: true;
  readonly imageDeclaredAddresses?: true;
  /** Known reference-discovery gaps; absent means coverage was not reported. */
  readonly referenceCoverageGaps?: readonly {
    readonly code: string;
    readonly scope: "image" | "observation";
    readonly description: string;
  }[];
  readonly referenceClassifications?: readonly {
    readonly sourceAddress: string;
    readonly targetAddress: string;
    readonly kind: "stored_pointer";
    readonly provenance: string;
    readonly width: number;
  }[];
  readonly siblingUnavailability?: AnalysisCapabilityUnavailableError;
}

export interface CreateAnalysisExecutionOptions {
  readonly rawResult?: unknown;
  readonly pseudocodeAbsence?: PseudocodeAbsence;
  readonly pseudocodeRepresentation?: PseudocodeRepresentation;
  readonly sourceDescriptor?: AnalysisSourceDescriptor;
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly cachePolicy?: "live";
  readonly limitations?: readonly string[];
  readonly sessionLimitations?: readonly string[];
  readonly relationshipCoverage?: RelationshipCoverage;
  readonly referencesTruncated?: boolean;
  readonly requiresSourceEvidence?: true;
  readonly imageDeclaredAddresses?: true;
  readonly referenceClassifications?: AnalysisExecution["referenceClassifications"];
  readonly referenceCoverageGaps?: AnalysisExecution["referenceCoverageGaps"];
  readonly siblingUnavailability?: AnalysisCapabilityUnavailableError;
  readonly locations?: readonly EvidenceLocation[];
  readonly sourceEvidence?: readonly Evidence[];
  readonly subject?: EvidenceSubjectTarget | null;
  readonly authority?: EvidenceAuthority;
}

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
    ...(options.pseudocodeRepresentation === undefined
      ? {}
      : {
          pseudocodeRepresentation: pseudocodeRepresentationSchema.parse(
            options.pseudocodeRepresentation,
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
    ...(options.imageDeclaredAddresses === undefined
      ? {}
      : { imageDeclaredAddresses: options.imageDeclaredAddresses }),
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

export interface AnalysisOperationPort {
  readonly isOperationAvailable?:
    | ((operation: AnalysisOperation) => boolean)
    | undefined;
  readonly resourceScope?: RetainedResourceScope | undefined;
  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
  lookupCachedExecution?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): AnalysisExecution | undefined;
  retainResolvedExecution?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    execution: AnalysisExecution,
    options?: Pick<ExecutionOptions, "snapshotContext">,
  ): Result<AnalysisExecution, AnalysisError>;
}

export interface ProviderRuntimeLineageSnapshot {
  readonly provider: ProviderIdentity;
  readonly observation: ProcessLineageObservation;
}

export interface ProviderCommandCleanup {
  readonly providerId: string;
  readonly unconfirmedStops: number;
}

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

export interface AnalysisClient extends AnalysisOperationPort {
  prepareAnalysis?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<Result<null, AnalysisError>>;
  executeIfReady?(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError> | undefined>;
  sessionResets?(): readonly ProviderSessionReset[];
  runtimeLineageSnapshots?(): readonly ProviderRuntimeLineageSnapshot[];
  requestActivitySnapshots?(): readonly ProviderRequestActivitySnapshot[];
  pendingCommandStops?(): readonly ProviderCommandCleanup[];
  reuseReadiness?(): "ready" | "blocked" | "unknown";
  operationHealthSnapshot?(): ProviderOperationHealth | undefined;
  unsavedCloseReport?(): EngineCloseReport | null;
  close(
    options?: Pick<ExecutionOptions, "progress"> & {
      readonly retainDocument?: boolean;
      readonly onCleanupFailure?: (failure: AnalysisError) => void;
    },
  ): Promise<Result<EngineCloseReport | null, AnalysisError>>;
}

export interface AnalysisClientContext {
  readonly runId: string;
}

export type { RetainedResourceScope };

export interface ProviderIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: string | null;
}

export interface AnalysisProfileResolution {
  readonly profile: AnalysisProfileCommitment | null;
  readonly releaseVerification?: ProviderReleaseVerification;

  readonly refreshAfterRetirement?: true;
  readonly createClient?: AnalysisProviderBoundClientFactory;
}

export type AnalysisProviderBoundClientFactory = (
  target: BinaryTarget,
  profile: AnalysisProfileCommitment,
  context?: AnalysisClientContext,
) => AnalysisClient;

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
      readonly userMessage?: string;
      readonly remediation?: string;
    };

export type CapabilityDescriptor = CapabilityAvailability & {
  readonly targetApplicability?: TargetApplicability;
  readonly cachePolicy?: "snapshot" | "live";
  readonly independentDecompile?: true;
  readonly callDestinationDecompile?: true;
  readonly analysisProfile?: AnalysisProfileCommitment;
  readonly provider: ProviderIdentity;
  readonly operation: Exclude<AnalysisOperation, "health">;
  readonly effects: CapabilityEffects;
  readonly limitations: readonly string[];
  readonly nativeValueFlow?:
    | { readonly status: "supported" }
    | { readonly status: "unavailable"; readonly reason: string };
};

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
      readonly reason: string;
      readonly remediation: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    };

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
        | "managed_target_unsupported"
        | "function_bounds_unsupported";
      readonly reason: string;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    };

export interface AnalysisProviderReadinessSnapshot {
  readonly availability: ProviderAvailability;
  readonly capabilities: readonly CapabilityDescriptor[];
}

export interface AnalysisProviderCandidate extends AnalysisProvider {
  readonly acceptsFunctionBounds?: true;
  resolveAnalysisProfile(
    target: BinaryTarget,
    options?: AnalysisProfileResolutionOptions,
  ): Promise<Result<AnalysisProfileResolution, AnalysisError>>;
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
  hasPendingOwnedResources?(): boolean;
  closeOwnedResources?(): Promise<Result<null, AnalysisError>>;
}

export interface RequestAnalysisPort<TRequest> {
  inspectAvailability(signal?: AbortSignal): Promise<ProviderAvailability>;
  close(): Promise<void>;
  execute(
    request: TRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>>;
}
