import type { AnalysisLimit } from "./analysisSettings.js";
import type { JsonValue } from "./jsonValue.js";
import type { AnalysisCleanupRetry } from "./analysisErrorRecovery.js";
import {
  freezeSelectorRecovery,
  type SelectorRecovery,
} from "./selectorRecovery.js";

const ANALYSIS_ERROR_TAGS = [
  "AnalysisProtocolError",
  "AnalysisInputError",
  "AnalysisAccessDeniedError",
  "AnalysisArtifactChangedError",
  "AnalysisOutputError",
  "AnalysisCapabilityUnavailableError",
  "AnalysisTargetFailureError",
  "AnalysisCancelledError",
  "AnalysisTimeoutError",
  "AnalysisResourceConstraintError",
  "ProviderSelectionError",
  "ProviderAdapterError",
  "BrowserObservationError",
  "ArtifactOperationError",
  "ProcessCaptureError",
  "EvidenceIntegrityError",
  "EvidenceFileError",
  "UnknownRegistryError",
  "ConfigurationError",
  "NoBinaryOpenError",
  "BinaryTargetError",
] as const;

export type AnalysisErrorTag = (typeof ANALYSIS_ERROR_TAGS)[number];

const DOMAIN_ERROR_TAGS: ReadonlySet<string> = new Set(ANALYSIS_ERROR_TAGS);

export const isAnalysisErrorTag = (tag: string): tag is AnalysisErrorTag =>
  DOMAIN_ERROR_TAGS.has(tag);

export const domainErrorTag = (error: {
  readonly _tag: string;
}): AnalysisErrorTag | undefined =>
  isAnalysisErrorTag(error._tag) ? error._tag : undefined;

declare const providerErrorTagBrand: unique symbol;

export type ProviderErrorTag = string & {
  readonly [providerErrorTagBrand]: true;
};

export const providerErrorTag = <const Tag extends string>(
  tag: Tag,
): Tag & ProviderErrorTag => tag as Tag & ProviderErrorTag;

export interface AnalysisCapturedOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly stdout_bytes?: number;
  readonly stderr_bytes?: number;
  readonly exit_code?: number | null;
  readonly signal?: string | null;
  readonly stdout_invalid_utf8?: true;
  readonly stderr_invalid_utf8?: true;
}

export interface AnalysisCleanupObservation {
  readonly reason: string;
  readonly resources: readonly string[];
}

export const appendCleanupObservation = (
  previous: AnalysisCleanupObservation | undefined,
  next: AnalysisCleanupObservation,
): AnalysisCleanupObservation =>
  previous === undefined
    ? next
    : {
        reason: `${previous.reason}; ${next.reason}`,
        resources: [...new Set([...previous.resources, ...next.resources])],
      };

export interface WorkflowUnknownPublication {
  readonly evidence_id: string;
  readonly evidence_retention: "retained" | "unverified";
  readonly total_questions: number;
  readonly created_questions: number;
  readonly existing_questions: number;
  readonly next_question_index: number;
}

export type AnalysisCallerLifetime = "continuing" | "invocation";

export interface AnalysisContinuingCallerGuidance {
  readonly userMessage?: string;
  readonly remediationAction?: string;
  readonly selectorRecovery?: SelectorRecovery;
}

export interface AnalysisRelatedInputs {
  readonly parameters?: readonly string[];
  readonly operations?: readonly string[];
  readonly providers?: readonly string[];
}

export interface AnalysisErrorOptions extends ErrorOptions {
  readonly selectorRecovery?: SelectorRecovery | undefined;
  readonly cleanupPrimary?: AnalysisError | undefined;
  readonly diagnostics?: Readonly<Record<string, JsonValue>> | undefined;
  readonly limit?: AnalysisLimit | undefined;
  readonly related?: AnalysisRelatedInputs | undefined;
  readonly continuingCallerGuidance?:
    | AnalysisContinuingCallerGuidance
    | undefined;
  readonly invocationDiagnostics?:
    | Readonly<Record<string, JsonValue>>
    | undefined;
  readonly capturedOutput?: AnalysisCapturedOutput | undefined;
  readonly cleanup?: AnalysisCleanupObservation | undefined;
  readonly partialObservation?: AnalysisPartialObservation | undefined;
}

export type ExclusiveLimitOrRemediation<
  Options extends AnalysisErrorOptions = AnalysisErrorOptions,
> =
  | (Omit<Options, "limit"> & {
      readonly limit?: undefined;
      readonly remediationAction?: string;
    })
  | (Omit<Options, "limit"> & {
      readonly limit: Extract<
        AnalysisLimit,
        { readonly control_kind: "environment" }
      >;
      readonly remediationAction?: string;
    })
  | (Options & {
      readonly limit: AnalysisLimit;
      readonly remediationAction?: never;
    });

export interface AnalysisArgumentObservation {
  readonly argument: string;
  readonly observation: AnalysisPartialObservation;
}

export interface AnalysisCleanupResourceOwner {
  readonly cleanupResources: readonly string[] | undefined;
}

export interface AnalysisCleanupReleaseClaim {
  readonly cleanupReleased: boolean;
}

export type SourcePublicationCompletion =
  | {
      readonly kind: "unretained-evidence";
      readonly source_closure: "not-established";
      readonly evidence: Evidence;
    }
  | {
      readonly kind: "retained-evidence";
      readonly source_closure: "not-established";
      readonly evidence_id: string;
    }
  | {
      readonly kind: "unretained-observation";
      readonly source_closure: "not-established";
      readonly observation: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly kind: "inline-evidence";
      readonly retention: "one-shot-session" | "unknown";
      readonly source_closure: "not-established";
      readonly evidence: Evidence;
    }
  | {
      readonly kind: "omitted";
      readonly source_closure: "not-established";
      readonly reason:
        | "primary-authentication-failed"
        | "insufficient-authentication-headroom"
        | "recovery-input-invalid";
    };

export interface SourcePublicationRecovery {
  readonly source: AnalysisPartialObservation | undefined;
  readonly completed: SourcePublicationCompletion;
}

export interface AnalysisErrorOwnPresentation {
  readonly code: AnalysisErrorProjection["code"];
  readonly category: AnalysisErrorProjection["category"];
  readonly message?: string;
  readonly continuing?: AnalysisContinuingCallerGuidance;
  readonly remediation?: string;
  readonly retry: AnalysisRetryClass;
  readonly details?: Readonly<Record<string, JsonValue>>;
}

export interface ProviderRequestFailure {
  readonly facts: Readonly<Record<string, JsonValue>>;
  readonly reattribute: (
    operation: string,
    options: AnalysisErrorOptions,
  ) => AnalysisError;
}

export abstract class AnalysisError extends Error {
  readonly selectorRecovery: SelectorRecovery | undefined;
  limit: Readonly<AnalysisLimit> | undefined;
  bindLimit(limit: AnalysisLimit): this {
    this.limit = Object.freeze({ ...limit });
    return this;
  }
  readonly #cleanupPrimary: AnalysisError | undefined;
  #cleanupDependencies: Set<AnalysisError> | undefined;
  #cleanupResourceProjection:
    | { readonly cleanupResources: readonly string[] }
    | undefined;
  readonly diagnostics: Readonly<Record<string, JsonValue>> | undefined;
  readonly related: Readonly<AnalysisRelatedInputs> | undefined;
  readonly continuingCallerGuidance:
    | Readonly<AnalysisContinuingCallerGuidance>
    | undefined;
  readonly invocationDiagnostics:
    | Readonly<Record<string, JsonValue>>
    | undefined;
  #capturedOutput: AnalysisCapturedOutput | undefined;
  get capturedOutput(): AnalysisCapturedOutput | undefined {
    return this.#capturedOutput;
  }
  readonly cleanup: AnalysisCleanupObservation | undefined;
  #cleanupIncomplete: boolean;
  #carriesCleanup: boolean;
  #ownedCleanupResources: readonly string[];
  #cleanupResourceOwner: AnalysisCleanupResourceOwner | undefined;
  #cleanupCompletionOwner: AnalysisCleanupResourceOwner | undefined;
  readonly #cleanupReleaseClaims = new Set<AnalysisCleanupReleaseClaim>();
  #cleanupRetry: AnalysisCleanupRetry | undefined;
  #secondaryFailures: AnalysisError[] = [];
  constructor(message: string, options?: AnalysisErrorOptions) {
    super(message, options);
    this.selectorRecovery =
      options?.selectorRecovery === undefined
        ? undefined
        : freezeSelectorRecovery(options.selectorRecovery);
    this.#cleanupPrimary = options?.cleanupPrimary;
    if (options?.limit !== undefined) this.bindLimit(options.limit);
    this.related =
      options?.related === undefined
        ? undefined
        : Object.freeze({
            ...(options.related.parameters === undefined
              ? {}
              : { parameters: Object.freeze([...options.related.parameters]) }),
            ...(options.related.operations === undefined
              ? {}
              : { operations: Object.freeze([...options.related.operations]) }),
            ...(options.related.providers === undefined
              ? {}
              : { providers: Object.freeze([...options.related.providers]) }),
          });
    this.diagnostics =
      options?.diagnostics === undefined
        ? undefined
        : structuredClone(options.diagnostics);
    this.continuingCallerGuidance =
      options?.continuingCallerGuidance === undefined
        ? undefined
        : Object.freeze({
            ...options.continuingCallerGuidance,
            ...(options.continuingCallerGuidance.selectorRecovery === undefined
              ? {}
              : {
                  selectorRecovery: freezeSelectorRecovery(
                    options.continuingCallerGuidance.selectorRecovery,
                  ),
                }),
          });
    this.invocationDiagnostics =
      options?.invocationDiagnostics === undefined
        ? undefined
        : structuredClone(options.invocationDiagnostics);
    this.#capturedOutput =
      options?.capturedOutput === undefined
        ? undefined
        : { ...options.capturedOutput };
    this.cleanup = options?.cleanup;
    this.#cleanupIncomplete = options?.cleanup !== undefined;
    this.#carriesCleanup = this.#cleanupIncomplete;
    this.#ownedCleanupResources = [...(options?.cleanup?.resources ?? [])];
    this.partialObservation = options?.partialObservation;
  }
  abstract readonly _tag: AnalysisErrorTag | ProviderErrorTag;
  ownPresentation(): AnalysisErrorOwnPresentation | undefined {
    return undefined;
  }
  redactOwnPresentation(
    _text: (value: string) => string,
    _options: AnalysisErrorOptions,
  ): AnalysisError | undefined {
    return undefined;
  }
  get providerWide(): boolean {
    return false;
  }
  providerRequest(): ProviderRequestFailure | undefined {
    return undefined;
  }
  readonly userMessage: string | undefined = undefined;
  readonly userCategory: "cancelled" | undefined = undefined;
  readonly executionFailure: string | undefined = undefined;
  partialObservation: AnalysisPartialObservation | undefined;
  #argumentObservations: AnalysisArgumentObservation[] = [];
  readonly #retainedArguments = new Set<string>();
  get argumentObservations(): readonly AnalysisArgumentObservation[] {
    return this.#argumentObservations;
  }
  sourcePublicationRecovery: SourcePublicationRecovery | undefined;
  workflowUnknownPublication: WorkflowUnknownPublication | undefined;

  retainSourcePublication(completed: SourcePublicationCompletion): this {
    this.sourcePublicationRecovery = {
      source: this.partialObservation,
      completed,
    };
    this.partialObservation = undefined;
    return this;
  }

  get cleanupPrimary(): AnalysisError | undefined {
    return this.#cleanupPrimary;
  }

  get cleanupIncomplete(): boolean {
    if (!this.#cleanupIncomplete) return false;
    if (this.#ownCleanupPending()) return true;
    for (const dependency of this.#cleanupDependencies ?? [])
      if (dependency.cleanupIncomplete) return true;
    this.#cleanupIncomplete = false;
    this.#cleanupDependencies?.clear();
    this.#cleanupReleaseClaims.clear();
    return false;
  }

  #ownCleanupPending(): boolean {
    if (this.#cleanupReleaseClaims.size === 0)
      return this.#cleanupDependencies === undefined;
    for (const claim of this.#cleanupReleaseClaims)
      if (claim.cleanupReleased) return false;
    return true;
  }

  bindCleanupReleaseClaim(claim: AnalysisCleanupReleaseClaim): this {
    this.#carriesCleanup = true;
    this.#cleanupReleaseClaims.add(claim);
    return this;
  }

  protected markCleanupIncomplete(incomplete: boolean): void {
    this.#cleanupIncomplete = incomplete;
    if (incomplete) this.#carriesCleanup = true;
  }
  get secondaryFailures(): readonly AnalysisError[] {
    return [...this.#secondaryFailures];
  }
  readonly cleanupReport: ProcessCaptureCleanupReport | undefined = undefined;

  get cleanupResources(): readonly string[] {
    const own =
      this.#cleanupResourceOwner?.cleanupResources ??
      this.#ownedCleanupResources;
    if (this.#cleanupDependencies === undefined) return own;
    const pending = [...this.#cleanupDependencies].filter(
      (dependency) => dependency.cleanupIncomplete,
    );
    if (pending.length > 0)
      return (
        this.#cleanupResourceProjection?.cleanupResources ?? [
          ...new Set(
            pending.flatMap((dependency) => dependency.cleanupResources),
          ),
        ]
      );
    return this.#cleanupIncomplete && this.#ownCleanupPending() ? own : [];
  }

  get hasCleanupOwner(): boolean {
    return (
      this.#cleanupResourceOwner !== undefined ||
      this.#cleanupCompletionOwner !== undefined ||
      this.#cleanupDependencies !== undefined
    );
  }

  get carriesCleanup(): boolean {
    return this.#carriesCleanup || this.hasCleanupOwner;
  }

  bindCleanupResourceOwner(owner: AnalysisCleanupResourceOwner): this {
    this.#cleanupResourceOwner = owner;
    return this;
  }

  bindCleanupCompletionOwner(owner: AnalysisCleanupResourceOwner): this {
    this.#cleanupCompletionOwner = owner;
    return this;
  }

  get cleanupRetry(): AnalysisCleanupRetry | undefined {
    return this.cleanupIncomplete ? this.#cleanupRetry : undefined;
  }

  bindCleanupRetry(retry: AnalysisCleanupRetry): this {
    this.#cleanupRetry = Object.freeze({ ...retry });
    return this;
  }

  protected setCleanupResources(resources: readonly string[]): void {
    this.#ownedCleanupResources = [...resources];
  }

  retainDiagnostics(diagnostics: Readonly<Record<string, JsonValue>>): this {
    Object.assign(this, {
      diagnostics: structuredClone({ ...this.diagnostics, ...diagnostics }),
      ...(this.invocationDiagnostics === undefined
        ? {}
        : {
            invocationDiagnostics: structuredClone({
              ...this.invocationDiagnostics,
              ...diagnostics,
            }),
          }),
    });
    return this;
  }

  retainPrimaryDiagnostics(
    diagnostics: Readonly<Record<string, JsonValue>>,
  ): this {
    for (
      let error: AnalysisError | undefined = this;
      error !== undefined;
      error = error.cleanupPrimary
    )
      error.retainDiagnostics(diagnostics);
    return this;
  }

  diagnosticsFor(
    callerLifetime: AnalysisCallerLifetime,
  ): Readonly<Record<string, JsonValue>> | undefined {
    return callerLifetime === "invocation"
      ? (this.invocationDiagnostics ?? this.diagnostics)
      : this.diagnostics;
  }

  retainSecondaryFailure(
    failure: AnalysisError,
    diagnostics?: Readonly<Record<string, JsonValue>>,
  ): this {
    if (diagnostics !== undefined) this.retainDiagnostics(diagnostics);
    this.#secondaryFailures.push(failure);
    return this;
  }

  bindCleanupDependencies(
    dependencies: readonly AnalysisError[],
    resourceProjection?: { readonly cleanupResources: readonly string[] },
  ): this {
    if (this.#carriesCleanup && !this.cleanupIncomplete) {
      this.#cleanupDependencies?.clear();
      return this;
    }
    const incomplete = dependencies.filter(
      (dependency) => dependency.cleanupIncomplete,
    );
    if (!this.#carriesCleanup && incomplete.length > 0)
      this.#cleanupIncomplete = true;
    this.#carriesCleanup = true;
    const pending = (this.#cleanupDependencies ??= new Set<AnalysisError>());
    if (resourceProjection !== undefined)
      this.#cleanupResourceProjection = resourceProjection;
    for (const dependency of incomplete) pending.add(dependency);
    return this;
  }

  retainPartialObservation(observation: AnalysisPartialObservation): this {
    this.partialObservation ??= observation;
    return this;
  }

  retainArgumentObservation(
    argument: string,
    observation: AnalysisPartialObservation,
  ): this {
    if (this.#retainedArguments.has(argument)) return this;
    this.#retainedArguments.add(argument);
    this.#argumentObservations.push(Object.freeze({ argument, observation }));
    return this;
  }

  retainCapturedOutput(output: AnalysisCapturedOutput): this {
    this.#capturedOutput ??= { ...output };
    return this;
  }

  retainWorkflowUnknownPublication(
    publication: WorkflowUnknownPublication,
  ): this {
    this.workflowUnknownPublication ??= Object.freeze({ ...publication });
    return this;
  }
}

export abstract class ProviderOwnedAnalysisError extends AnalysisError {
  abstract override readonly _tag: ProviderErrorTag;
  abstract override ownPresentation(): AnalysisErrorOwnPresentation;
}

export const resolvedAnalysisError = (error: AnalysisError): AnalysisError => {
  while (!error.cleanupIncomplete && error.cleanupPrimary !== undefined)
    error = error.cleanupPrimary;
  return error;
};

export const primaryAnalysisError = (error: AnalysisError): AnalysisError => {
  while (error.cleanupPrimary !== undefined) error = error.cleanupPrimary;
  return error;
};

export const sourcePublicationRecoveryOf = (
  error: AnalysisError,
): SourcePublicationRecovery | undefined => {
  for (
    let owner: AnalysisError | undefined = error;
    owner !== undefined;
    owner = owner.cleanupPrimary
  )
    if (owner.sourcePublicationRecovery !== undefined)
      return owner.sourcePublicationRecovery;
  return undefined;
};
import type { ProcessCaptureCleanupReport } from "./process/processCapture.js";
import type { AnalysisErrorProjection } from "./analysisErrorProjection.js";
import type { AnalysisRetryClass } from "./analysisErrorClassification.js";
import type { Evidence } from "./evidence.js";

export type PartialObservationEnvelope =
  | {
      readonly kind: "omitted-observation";
      readonly reason:
        | "insufficient-authentication-headroom"
        | "recovery-input-invalid";
    }
  | { readonly kind: "unretained-evidence"; readonly evidence: Evidence }
  | { readonly kind: "retained-evidence"; readonly evidence_id: string };

type JsonSerializable =
  | string
  | number
  | boolean
  | null
  | readonly JsonSerializable[]
  | OwnedPartialObservation;

export type OwnedPartialObservation = {
  readonly [key: string]: JsonSerializable | undefined;
};

export type AnalysisPartialObservation =
  | PartialObservationEnvelope
  | OwnedPartialObservation;
