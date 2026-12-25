import { addAbortListener } from "node:events";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { capturedProviderOutput } from "../../process/capturedProviderOutput.js";
import { posix } from "node:path";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { nativeDeadlineRecovery } from "../../domain/native/nativeDeadlines.js";
import { Budget } from "../../domain/budget.js";
import {
  ArtifactResourceScope,
  bindArtifactFileCleanup,
} from "../../resources/index.js";
import {
  ProcessOwnershipInspectionCancelled,
  ProcessOwnershipIdentityBatchFailure,
} from "../../process/ProcessInspectionCancellation.js";
import type { ProcessInspectionFailure } from "../../process/ProcessInspectionCleanup.js";
import {
  retainProcessInspectionCleanup,
  processInspectionFailure,
  processInspectionCancellationError,
} from "../../providers/OwnedCommandCleanup.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../../providers/classifyProviderFailure.js";
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  constants as fsConstants,
  type Stats,
} from "node:fs";
import { access, stat as statPath } from "node:fs/promises";
import {
  DEFAULT_POSIX_SEARCH_PATH,
  posixPathCandidates,
  windowsPathCandidates,
} from "../../process/executableSearch.js";

import {
  requireAnalysisViewRetention,
  type AnalysisViewRetention,
} from "../analysisView/AnalysisViewRetention.js";
import {
  AnalysisAccessDeniedError,
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  occupiedHostCapacityConstraint,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
  isAborted,
  OwnerCancellation,
} from "../../domain/analysisErrorCore.js";
import {
  AnalysisError,
  type AnalysisCleanupObservation,
  type AnalysisErrorOptions,
  type OwnedPartialObservation,
} from "../../domain/analysisErrorBase.js";
import { withInheritedCleanupOwnership } from "../../domain/analysisErrorCleanup.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceSubjectInput,
} from "../../domain/evidence.js";
import { analysisInputErrorFromIssues } from "../../domain/inputIssueProjection.js";
import { jsonValueSchema, type JsonValue } from "../../domain/jsonValue.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
  DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
  VERSION_BANNER_TEXT_BYTES,
  reverseCommandOutputLimit,
  objdumpInputSchema,
  type ProviderToolIdentification,
  type Radare2FunctionInput,
  radare2FunctionInputSchema,
  radare2InspectInputSchema,
  radare2InputSchema,
  radiff2InputSchema,
  rabin2InputSchema,
  rafind2InputSchema,
  rahash2InputSchema,
  rasign2InputSchema,
  rasm2InputSchema,
  rizinInputSchema,
  type Radare2Input,
  type Radiff2Input,
  type RizinInput,
} from "../../domain/reverseEngineering.js";
import type {
  ReverseEngineeringCommandPort,
  ReverseEngineeringCommandRepair,
  ReverseEngineeringCommandSelection,
  ReverseEngineeringCommandUnavailable,
  ReverseEngineeringProviderCommand,
} from "./ReverseEngineeringCommandPort.js";
import {
  execFileOutputFailure,
  capturedInvalidUtf8,
  execFileFailureCapturedOutput,
} from "../../process/ExecFileOutput.js";
import {
  describeLaunchFailure,
  launcherFailureOf,
} from "../../process/launchFailure.js";
import { classifyLaunchFailure } from "../../process/classifyProviderOutcome.js";
import {
  OwnedCommandFailure,
  preparationHostCapacityFailure,
  runOwnedCommand,
} from "../../process/OwnedCommand.js";
import { DarwinProcessOwnershipInspectionError } from "../../process/DarwinProcessRunTokenReader.js";
import {
  DARWIN_PROCESS_OWNERSHIP_REMEDIATION,
  LinuxOwnedProcessPrerequisiteError,
  processOwnershipAdmissionRecovery,
  systemProcessOwnershipHost,
} from "../../process/ProcessOwnershipObservation.js";
import { ProcessAdmissionError } from "../../process/ProcessAdmissionError.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessSnapshot,
  ProviderProcessSupervisor,
} from "../../process/ProviderProcess.js";
import { utf8HeadExcerpt } from "../../domain/utf8HeadExcerpt.js";
import {
  lookupExecutable,
  searchesDiffer,
  searchMovesPast,
} from "../../process/ExecutableLookup.js";
import {
  fileDeadline,
  type FileStepOutcome,
} from "../../process/FileDeadline.js";
import { RuntimeControlUnavailableError } from "../../domain/runtimeControlUnavailableError.js";
import { WindowsNativeAuthorityUnavailableError } from "../../windows/WindowsNativeLoader.js";
import {
  WindowsNativeSpawnControlError,
  windowsNativeSpawnControlError,
} from "../../windows/WindowsOwnedProcess.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import { parseAnalysisInput } from "../AnalysisInput.js";
import { analysisErrorWithCancellation } from "../../domain/analysisErrorCancellation.js";
import { errorMessage } from "../../kernel/errorMessage.js";
import { RetryableClose } from "../../kernel/RetryableClose.js";
import {
  FUNCTION_ANALYSIS_PROVIDER_ID,
  type Radare2FunctionAnalysis,
  type Radare2FunctionAnalysisPort,
} from "./Radare2FunctionAnalysisPort.js";

export type ReverseEngineeringOperation =
  | "inspect_with_objdump"
  | "execute_rizin_command"
  | "execute_radare2_command"
  | "compare_with_radiff2"
  | "inspect_with_rabin2"
  | "execute_rasm2"
  | "inspect_with_rafind2"
  | "execute_rahash2"
  | "inspect_with_rasign2"
  | "inspect_with_radare2"
  | "analyze_function_with_radare2";

export interface CommandProviderLaunchFailure {
  readonly reason: string;
  readonly remediation: string;
}

export type CommandProviderLaunchFailures = Readonly<
  Partial<Record<ReverseEngineeringOperation, CommandProviderLaunchFailure>>
>;

interface CommandLaunchOutcome {
  failure:
    | {
        readonly dispatch: number;
        readonly reason: string;
        readonly remediation: string;
      }
    | undefined;
  succeeded: number;
}

const reverseCommandOutputLimitation = (
  bytes: number,
  source: "default" | "request",
): string =>
  `REA stopped collecting output at max_output_bytes=${String(bytes)} bytes (source ${source}) and requested termination of the provider process; captured stdout and stderr are a prefix and command completion is unknown. Narrow or page the provider command, or raise the output_limit control for the next call; no restart is required. Confirm command effects and cleanup before deciding whether it is safe to repeat. Client receive limits are separate.`;
const MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS = 8;
const MAX_ACTIVE_CAPTURE_BYTES =
  MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS *
  DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES;

export interface ReverseEngineeringServiceOptions {
  readonly environment?: Readonly<NodeJS.ProcessEnv>;
  readonly commands: ReverseEngineeringCommandPort;
  readonly processes?: ReverseEngineeringProcesses;
  readonly digest?: typeof digestFile;
  readonly stat?: (path: string) => Promise<Stats>;
  readonly functionAnalysis?: Radare2FunctionAnalysisPort;
}

export interface ReverseEngineeringProcesses {
  readonly lookup: typeof lookupExecutable;
  readonly runOwned: typeof runOwnedCommand;
}

const HOST_PROCESSES: ReverseEngineeringProcesses = {
  lookup: lookupExecutable,
  runOwned: runOwnedCommand,
};

interface ReverseEngineeringCommandRunner {
  (
    command: string,
    arguments_: readonly string[],
    options: {
      readonly env: NodeJS.ProcessEnv;
      readonly signal: AbortSignal | undefined;
      readonly timeout: number;
      readonly maxBuffer: number;
    },
  ): Promise<{
    readonly stdout: string;
    readonly stderr: string;
    readonly stdoutInvalidUtf8?: boolean;
    readonly stderrInvalidUtf8?: boolean;
    readonly stdoutBytes?: number;
    readonly stderrBytes?: number;
    readonly outputTruncated?: boolean;
  }>;
}

export type ReverseEngineeringServiceRuntimeOptions = Omit<
  ReverseEngineeringServiceOptions,
  "commands" | "environment"
>;

export const resolveRizinCommandRequest = (
  input: unknown,
): Result<RizinInput, AnalysisInputError> => {
  const parsed = rizinInputSchema.safeParse(input);
  return parsed.success
    ? ok(parsed.data)
    : err(
        analysisInputErrorFromIssues(
          "execute_rizin_command",
          parsed.error.issues,
          input,
          { cause: parsed.error },
        ),
      );
};

export const resolveRadare2CommandRequest = (
  input: unknown,
): Result<Radare2Input, AnalysisInputError> => {
  const parsed = radare2InputSchema.safeParse(input);
  return parsed.success
    ? ok(parsed.data)
    : err(
        analysisInputErrorFromIssues(
          "execute_radare2_command",
          parsed.error.issues,
          input,
          { cause: parsed.error },
        ),
      );
};

export const resolveRadiff2ComparisonRequest = (
  input: unknown,
): Result<Radiff2Input, AnalysisInputError> => {
  const parsed = radiff2InputSchema.safeParse(input);
  return parsed.success
    ? ok(parsed.data)
    : err(
        analysisInputErrorFromIssues(
          "compare_with_radiff2",
          parsed.error.issues,
          input,
          { cause: parsed.error },
        ),
      );
};

interface ReverseCommandObservation {
  readonly operation: ReverseEngineeringOperation;
  readonly profile: ReverseEngineeringProviderCommand;
  readonly path: string | undefined;
  readonly pathField?: "path" | "path_a";
  readonly secondPath?: string;
  readonly secondPathField?: "path_b";
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly signal: AbortSignal | undefined;
  readonly timeoutMs: number;
  readonly outputBudgetBytes: number;
}

const reverseCommandUnavailable = (
  operation: ReverseEngineeringOperation,
  unavailable: ReverseEngineeringCommandUnavailable,
): AnalysisCapabilityUnavailableError => {
  const { command, reason, repair } = unavailable;
  const { provider, remediationAction } = repair;
  return new AnalysisCapabilityUnavailableError(
    unavailable.identity.id,
    operation,
    reason.kind === "not_found"
      ? "Configured command was not found on PATH"
      : `Configured command could not be searched on PATH (invalid PATHEXT entry ${JSON.stringify(reason.extension)})`,
    {
      userMessage:
        reason.kind === "not_found"
          ? `Could not find the selected ${provider} command ${JSON.stringify(command)} on PATH; REA did not search the current directory.`
          : `Could not search PATH for the selected ${provider} command ${JSON.stringify(command)}: PATHEXT entry ${JSON.stringify(reason.extension)} is not a filename extension.`,
      remediationAction:
        reason.kind === "not_found"
          ? remediationAction
          : `Remove ${JSON.stringify(reason.extension)} from PATHEXT, or ${remediationAction.charAt(0).toLowerCase()}${remediationAction.slice(1)}`,
      diagnostics: {
        boundary: "provider-lookup",
        command,
        lookup_failure: reason.kind,
        ...(reason.kind === "invalid_pathext"
          ? { pathext_entry: reason.extension }
          : {}),
      },
    },
  );
};

const probeSpawn = (
  path: string,
  environment: Readonly<NodeJS.ProcessEnv>,
): OwnedProviderProcessSpawnOptions => ({
  command: path,
  arguments: ["-v"],
  runId: randomUUID(),
  expectedCommand: null,
  env: { ...environment },
  hostEnvironment: {},
  sweepTokenOwnedProcesses: true,
});

const signalled = (
  snapshot: ProviderProcessSnapshot,
): snapshot is ProviderProcessSnapshot & { signal: NodeJS.Signals } =>
  snapshot.signal !== null && snapshot.signal !== undefined;

const PROBE_LAUNCH_CAPACITY_CODES: readonly string[] = [
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
];

const PROBE_PATH_STOPPING_CODES: readonly string[] = ["EPERM", "ELOOP"];

const isProbeOutcome = (
  outcome:
    | "runs"
    | "missing"
    | "timeout"
    | "cancelled"
    | "broken"
    | "not_a_helper"
    | "capacity"
    | "stopping"
    | "preparation",
): outcome is
  | "runs"
  | "broken"
  | "not_a_helper"
  | "timeout"
  | "capacity"
  | "stopping"
  | "preparation" =>
  outcome === "runs" ||
  outcome === "broken" ||
  outcome === "not_a_helper" ||
  outcome === "timeout" ||
  outcome === "capacity" ||
  outcome === "stopping" ||
  outcome === "preparation";

type PendingCleanupDomains = {
  owners: readonly object[];
  inspection: boolean;
  dossier: readonly object[];
};

const domainsChanged = (
  before: PendingCleanupDomains,
  after: PendingCleanupDomains,
): boolean =>
  before.owners.length !== after.owners.length ||
  before.owners.some((owner) => !after.owners.includes(owner)) ||
  before.inspection !== after.inspection ||
  before.dossier.length !== after.dossier.length ||
  before.dossier.some((owner) => !after.dossier.includes(owner));

export class ReverseEngineeringService {
  readonly #environment: Readonly<NodeJS.ProcessEnv>;
  readonly #commands: ReverseEngineeringCommandPort;
  readonly #lookup: typeof lookupExecutable;
  readonly #run: ReverseEngineeringCommandRunner;
  readonly #runOwnedProbe: typeof runOwnedCommand;
  readonly #digest: typeof digestFile;
  readonly #stat: (path: string) => Promise<Stats>;
  readonly #functionAnalysis: Radare2FunctionAnalysisPort | undefined;
  readonly #inspectionResources = new ArtifactResourceScope();
  readonly #pendingCleanup = new Map<
    RetainedCleanupOwner,
    {
      readonly observation: AnalysisCleanupObservation;
      readonly release: AnalysisCleanupRelease;
      readonly retryFailure?: AnalysisError;
    }
  >();
  readonly #activeOperations = new Map<
    AbortController,
    Promise<Result<Evidence, AnalysisError>>
  >();
  readonly #reservedOutput = new Budget(MAX_ACTIVE_CAPTURE_BYTES);
  #closing = false;
  readonly #closeAttempt = new RetryableClose();
  #dispatched = 0;
  readonly #outcomes = new Map<
    ReverseEngineeringOperation,
    CommandLaunchOutcome
  >();

  constructor(options: ReverseEngineeringServiceOptions) {
    this.#environment = { ...(options.environment ?? process.env) };
    this.#commands = options.commands;
    const processes = options.processes ?? HOST_PROCESSES;
    this.#lookup = processes.lookup;
    this.#run = runOwnedCommandOutput(processes.runOwned, (owner, cleanup) =>
      this.#retainCleanupOwner(owner, cleanup),
    );
    this.#runOwnedProbe = processes.runOwned;
    this.#digest = options.digest ?? digestFile;
    this.#stat = options.stat ?? statPath;
    this.#functionAnalysis = options.functionAnalysis;
  }

  async retryCleanup(
    operation = "reverse_engineering_cleanup",
  ): Promise<Result<null, AnalysisError>> {
    let failure: AnalysisError | undefined;
    const dossierCleanup = await this.#functionAnalysis?.retryCleanup();
    if (dossierCleanup !== undefined && !dossierCleanup.ok)
      failure ??= dossierCleanup.error;
    try {
      await this.#inspectionResources.retryCleanup();
    } catch (cause: unknown) {
      const inspectionFailure = new AnalysisOutputError(
        operation,
        "Process inspection cleanup remains incomplete.",
        {
          cause,
          cleanup: {
            reason: "Process inspection cleanup remains incomplete.",
            resources: this.#inspectionResources.cleanupResources,
          },
        },
      );
      bindArtifactFileCleanup(cause, inspectionFailure);
      failure ??= inspectionFailure;
    }
    // A stop await yields. Commands that already passed admission can register
    // another owner during that yield, and a concurrent retry can confirm one
    // this attempt is still stopping. Keep visiting owners that appear, but
    // visit each identity once per attempt: an incomplete stop must not replace
    // an owner another retry has already confirmed. Success requires the map
    // to be empty, because admission stays blocked only while this attempt
    // reports cleanup unresolved.
    const visited = new Set<RetainedCleanupOwner>();
    for (;;) {
      const owners = [...this.#pendingCleanup.keys()].filter(
        (owner) => !visited.has(owner),
      );
      if (owners.length === 0) {
        if (failure !== undefined || this.#pendingCleanup.size === 0) break;
        visited.clear();
        continue;
      }
      for (const owner of owners) {
        visited.add(owner);
        const stopped = await this.#stopRetainedOwner(owner, operation);
        if (failure === undefined && stopped !== undefined) failure = stopped;
      }
    }
    if (failure === undefined) {
      for (;;) {
        const pendingBefore = this.#pendingCleanupDomains();
        const rechecked = await this.#functionAnalysis?.retryCleanup();
        if (rechecked !== undefined && !rechecked.ok) {
          failure ??= rechecked.error;
        }
        try {
          await this.#inspectionResources.retryCleanup();
        } catch (cause: unknown) {
          const inspectionFailure = new AnalysisOutputError(
            operation,
            "Process inspection cleanup remains incomplete.",
            {
              cause,
              cleanup: {
                reason: "Process inspection cleanup remains incomplete.",
                resources: this.#inspectionResources.cleanupResources,
              },
            },
          );
          bindArtifactFileCleanup(cause, inspectionFailure);
          failure ??= inspectionFailure;
        }
        const fresh = [...this.#pendingCleanup.keys()].filter(
          (owner) => !visited.has(owner),
        );
        if (fresh.length === 0) {
          const pendingAfter = this.#pendingCleanupDomains();
          if (
            pendingAfter.owners.length === 0 &&
            !pendingAfter.inspection &&
            pendingAfter.dossier.length === 0
          ) {
            failure = undefined;
            break;
          }
          if (domainsChanged(pendingBefore, pendingAfter)) {
            continue;
          }
          failure ??= new AnalysisOutputError(
            operation,
            "Reverse-engineering cleanup remains incomplete across retained owners.",
          );
          break;
        }
        for (const owner of fresh) {
          visited.add(owner);
          const stopped = await this.#stopRetainedOwner(owner, operation);
          if (failure === undefined && stopped !== undefined) failure = stopped;
        }
      }
    }
    return failure === undefined ? ok(null) : err(failure);
  }

  #pendingCleanupDomains(): {
    owners: readonly RetainedCleanupOwner[];
    inspection: boolean;
    dossier: readonly object[];
  } {
    return {
      owners: [...this.#pendingCleanup.keys()],
      inspection: this.#inspectionResources.hasPending,
      dossier: this.#functionAnalysis?.pendingCleanupOwners() ?? [],
    };
  }

  async #stopRetainedOwner(
    owner: RetainedCleanupOwner,
    operation: string,
  ): Promise<AnalysisError | undefined> {
    let stopped: Awaited<ReturnType<ProviderProcessSupervisor["stop"]>>;
    try {
      stopped = await owner.stop();
    } catch (cause) {
      stopped = {
        status: "incomplete",
        reason: errorMessage(cause),
      };
    }
    const current = this.#pendingCleanup.get(owner);
    if (stopped.status === "incomplete") {
      if (current === undefined) return undefined;
      const observation = {
        reason: stopped.reason,
        resources: current.observation.resources,
      };
      const retryFailure =
        current.retryFailure ??
        current.release.bind(
          new AnalysisOutputError(
            operation,
            "A previous provider process still requires cleanup.",
            { cleanup: observation },
          ),
        );
      this.#pendingCleanup.set(owner, {
        observation,
        release: current.release,
        retryFailure,
      });
      return retryFailure;
    }
    current?.release.confirm();
    this.#pendingCleanup.delete(owner);
    return undefined;
  }

  #outcome(operation: ReverseEngineeringOperation): CommandLaunchOutcome {
    const existing = this.#outcomes.get(operation);
    if (existing !== undefined) return existing;
    const created: CommandLaunchOutcome = { failure: undefined, succeeded: 0 };
    this.#outcomes.set(operation, created);
    return created;
  }

  #recordUnavailable(
    operation: ReverseEngineeringOperation,
    dispatch: number,
    failure: AnalysisCapabilityUnavailableError,
    repair: ReverseEngineeringCommandRepair,
  ): void {
    const outcome = this.#outcome(operation);
    if (
      (outcome.failure === undefined || dispatch > outcome.failure.dispatch) &&
      dispatch > outcome.succeeded
    )
      outcome.failure = {
        dispatch,
        reason: failure.userMessage ?? failure.message,
        remediation: failure.remediationAction ?? repair.remediationAction,
      };
  }

  observedLaunchFailures(): CommandProviderLaunchFailures {
    const result: Partial<
      Record<ReverseEngineeringOperation, CommandProviderLaunchFailure>
    > = {};
    for (const [operation, outcome] of this.#outcomes) {
      if (
        outcome.failure !== undefined &&
        outcome.failure.dispatch > outcome.succeeded
      ) {
        result[operation] = {
          reason: outcome.failure.reason,
          remediation: outcome.failure.remediation,
        };
      }
    }
    return result;
  }

  clearObservedFailures(): void {
    this.#outcomes.clear();
  }

  close(): Promise<void> {
    this.#closing = true;
    return this.#closeAttempt.run(() =>
      this.#closeActiveOperationsAndCleanup(),
    );
  }

  async #closeActiveOperationsAndCleanup(): Promise<void> {
    const active = [...this.#activeOperations.entries()];
    for (const [controller] of active)
      controller.abort(OwnerCancellation.ownerClosed);
    await Promise.allSettled(active.map(([, operation]) => operation));

    const cleanup = await this.retryCleanup();
    if (!cleanup.ok) throw cleanup.error;
  }

  async inspectWithObjdump(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
    retention: AnalysisViewRetention = {
      evidenceById: undefined,
      recordEvidence: undefined,
    },
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "inspect_with_objdump",
      rawInput,
      objdumpInputSchema,
    );
    if (!parsed.ok) return parsed;
    const {
      detail,
      command_timeout_ms: commandTimeoutMs,
      max_output_bytes: maxOutputBytes,
      ...input
    } = parsed.value;
    if (detail === "summary") {
      const ready = requireAnalysisViewRetention(
        "inspect_with_objdump",
        retention,
      );
      if (!ready.ok) return ready;
    }
    const selection = this.#commands.objdump(input);
    let parameters: Readonly<Record<string, JsonValue>>;
    if (input.operation === "disassemble") {
      const { symbol, ...base } = input;
      parameters = symbol === undefined ? base : { ...base, symbol };
    } else parameters = input;
    if (commandTimeoutMs !== undefined)
      parameters = { ...parameters, command_timeout_ms: commandTimeoutMs };
    if (maxOutputBytes !== undefined)
      parameters = { ...parameters, max_output_bytes: maxOutputBytes };
    const observed = await this.#observe({
      operation: "inspect_with_objdump",
      selection,
      path: input.operation === "architectures" ? undefined : input.path,
      parameters,
      signal: options.signal,
      timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
      outputBudgetBytes: maxOutputBytes ?? DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
    });
    if (!observed.ok || detail !== "summary") return observed;
    const service = await import("../analysisView/AnalysisViewService.js");
    if (options.signal?.aborted)
      return err(
        cancelledBy("inspect_with_objdump", options.signal, {
          partialObservation: observed.value,
        }),
      );
    return service.summarizeRetainedAnalysis(observed.value, retention);
  }

  executeRizinCommand(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = resolveRizinCommandRequest(rawInput);
    return parsed.ok
      ? this.executeRizinCommandValidated(parsed.value, options)
      : Promise.resolve(parsed);
  }

  executeRizinCommandValidated(
    request: RizinInput,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const {
      command_timeout_ms: commandTimeoutMs,
      max_output_bytes: maxOutputBytes,
      ...input
    } = request;
    return this.#observe({
      operation: "execute_rizin_command",
      selection: this.#commands.rizin(input),
      path: input.path,
      parameters: request,
      signal: options.signal,
      timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
      outputBudgetBytes: maxOutputBytes ?? DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
    });
  }

  executeRadare2Command(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = resolveRadare2CommandRequest(rawInput);
    return parsed.ok
      ? this.executeRadare2CommandValidated(parsed.value, options)
      : Promise.resolve(parsed);
  }

  executeRadare2CommandValidated(
    request: Radare2Input,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const {
      command_timeout_ms: commandTimeoutMs,
      max_output_bytes: maxOutputBytes,
      ...input
    } = request;
    return this.#observe({
      operation: "execute_radare2_command",
      selection: this.#commands.radare2(input),
      path: input.path,
      parameters: request,
      signal: options.signal,
      timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
      outputBudgetBytes: maxOutputBytes ?? DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
    });
  }

  compareWithRadiff2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = resolveRadiff2ComparisonRequest(rawInput);
    return parsed.ok
      ? this.compareWithRadiff2Validated(parsed.value, options)
      : Promise.resolve(parsed);
  }

  #observeParsed<
    T extends {
      readonly command_timeout_ms?: number;
      readonly max_output_bytes?: number;
    } & Record<string, JsonValue>,
  >(
    operation: ReverseEngineeringOperation,
    value: T,
    select: (input: T) => ReverseEngineeringCommandSelection,
    pathOf: (input: T) => string | undefined,
    options: { readonly signal?: AbortSignal },
  ): Promise<Result<Evidence, AnalysisError>> {
    return this.#observe({
      operation,
      selection: select(value),
      path: pathOf(value),
      parameters: value,
      signal: options.signal,
      timeoutMs: value.command_timeout_ms ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
      outputBudgetBytes:
        value.max_output_bytes ?? DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
    });
  }

  async inspectWithRabin2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "inspect_with_rabin2",
      rawInput,
      rabin2InputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "inspect_with_rabin2",
      parsed.value,
      (input) => this.#commands.rabin2(input),
      (input) => input.path,
      options,
    );
  }

  async executeRasm2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "execute_rasm2",
      rawInput,
      rasm2InputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "execute_rasm2",
      parsed.value,
      (input) => this.#commands.rasm2(input),
      () => undefined,
      options,
    );
  }

  async inspectWithRafind2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "inspect_with_rafind2",
      rawInput,
      rafind2InputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "inspect_with_rafind2",
      parsed.value,
      (input) => this.#commands.rafind2(input),
      (input) => input.path,
      options,
    );
  }

  async executeRahash2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "execute_rahash2",
      rawInput,
      rahash2InputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "execute_rahash2",
      parsed.value,
      (input) => this.#commands.rahash2(input),
      (input) => (input.operation === "string_hash" ? undefined : input.path),
      options,
    );
  }

  async inspectWithRasign2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "inspect_with_rasign2",
      rawInput,
      rasign2InputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "inspect_with_rasign2",
      parsed.value,
      (input) => this.#commands.rasign2(input),
      (input) => input.path,
      options,
    );
  }

  async inspectWithRadare2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "inspect_with_radare2",
      rawInput,
      radare2InspectInputSchema,
    );
    if (!parsed.ok) return parsed;
    return this.#observeParsed(
      "inspect_with_radare2",
      parsed.value,
      (input) => this.#commands.radare2Inspect(input),
      (input) => input.path,
      options,
    );
  }

  async analyzeFunctionWithRadare2(
    rawInput: unknown,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const parsed = parseAnalysisInput(
      "analyze_function_with_radare2",
      rawInput,
      radare2FunctionInputSchema,
    );
    if (!parsed.ok) return parsed;
    const analysis = this.#functionAnalysis;
    if (analysis === undefined)
      return err(
        new AnalysisCapabilityUnavailableError(
          FUNCTION_ANALYSIS_PROVIDER_ID,
          "analyze_function_with_radare2",
          "The radare2 function dossier workflow is not configured.",
        ),
      );
    const { command_timeout_ms: commandTimeoutMs, ...input } = parsed.value;
    if (options.signal?.aborted)
      return err(cancelledBy("analyze_function_with_radare2", options.signal));
    if (this.#closing)
      return err(
        new AnalysisOutputError(
          "analyze_function_with_radare2",
          "Reverse-engineering service is closed.",
        ),
      );
    if (
      this.#activeOperations.size >=
      MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS
    )
      return err(
        this.#capacityRefusal("analyze_function_with_radare2", undefined),
      );
    return this.#track(
      "analyze_function_with_radare2",
      options.signal,
      (signal) =>
        this.#analyzeFunctionDossier(
          parsed.value,
          input,
          analysis,
          signal,
          commandTimeoutMs,
        ),
    );
  }

  async #analyzeFunctionDossier(
    parameters: Radare2FunctionInput,
    input: Radare2FunctionInput,
    analysis: Radare2FunctionAnalysisPort,
    signal: AbortSignal,
    commandTimeoutMs: number | undefined,
  ): Promise<Result<Evidence, AnalysisError>> {
    const absolutePath = absoluteCallerPath(input.path);
    const cleanup = await this.retryCleanup("analyze_function_with_radare2");
    if (!cleanup.ok) return cleanup;
    let subject: EvidenceSubjectInput = unknownTarget("not-observed");
    let analyzedDigest: string | undefined;
    try {
      analyzedDigest = await this.#digest(absolutePath, {
        signal,
        timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
        stat: this.#stat,
      });
      subject = {
        path: absolutePath,
        sha256: analyzedDigest,
        format: "unknown",
      };
    } catch (cause) {
      if (cause instanceof AnalysisTimeoutError) return err(cause);
      if (cause instanceof AnalysisCancelledError) return err(cause);
      if (
        typeof cause === "object" &&
        cause !== null &&
        (cause as { code?: unknown }).code === "ETIMEDOUT"
      )
        return err(
          new AnalysisTimeoutError(
            "analyze_function_with_radare2",
            commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
            { cause },
          ),
        );
      if (signal.aborted)
        return err(cancelledBy("analyze_function_with_radare2", signal));
      if (
        typeof cause === "object" &&
        cause !== null &&
        (cause as { code?: unknown }).code === "EINVAL"
      )
        return err(
          new AnalysisInputError("analyze_function_with_radare2", {
            conformsToInputContract: true,
            userMessage: `The dossier target is not a regular file: ${absolutePath}.`,
            remediationAction: "Choose a regular file to analyze.",
          }),
        );
    }
    const analyzed = await analysis.analyze({
      path: input.path,
      function: input.function,
      signal,
      ...(commandTimeoutMs === undefined ? {} : { commandTimeoutMs }),
    });
    if (!analyzed.ok) {
      if (
        analyzed.error instanceof AnalysisOutputError &&
        analyzed.error.partialObservation !== undefined
      ) {
        const carried = analyzed.error.partialObservation as
          | { function_analysis?: Radare2FunctionAnalysis }
          | undefined;
        const value = carried?.function_analysis;
        if (value !== undefined) {
          let afterDigest: string | undefined;
          if (analyzedDigest !== undefined) {
            try {
              afterDigest = await this.#digest(absolutePath, {
                signal,
                timeoutMs:
                  commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
                stat: this.#stat,
              });
            } catch {
              afterDigest = undefined;
            }
          }
          const evidenceSubject =
            analyzedDigest !== undefined && afterDigest !== analyzedDigest
              ? unknownTarget("not-observed")
              : subject;
          const evidence = createEvidence(evidenceSubject, value.provider, {
            predicateType: "rea.reverse-engineering.function-analysis",
            operation: "analyze_function_with_radare2",
            parameters,
            result: value,
            limitations: [
              "The function dossier ran in an ephemeral radare2 session; plugin-visible inputs and network access are not bound to Evidence.",
              "Function names and addresses are resolved by the installed radare2 build and its analysis.",
              ...(analyzedDigest === undefined
                ? ["The analyzed artifact identity could not be established."]
                : afterDigest === undefined
                  ? [
                      "The pre-run and post-run digests detect artifact changes across the analysis but cannot prove the exact bytes the session consumed.",
                      "The artifact could not be re-read after analysis; whether the analyzed bytes are still at the path is unknown.",
                    ]
                  : [
                      "The pre-run and post-run digests detect artifact changes across the analysis but cannot prove the exact bytes the session consumed.",
                    ]),
            ],
          });
          const bound = new AnalysisOutputError(
            "analyze_function_with_radare2",
            analyzed.error.reason,
            {
              cause: analyzed.error,
              cleanupOnly: analyzed.error.cleanupOnly,
              partialObservation:
                evidence as unknown as OwnedPartialObservation,
            },
          );
          return err(withInheritedCleanupOwnership(bound, analyzed.error));
        }
      }
      return analyzed;
    }
    if (signal.aborted)
      return err(cancelledBy("analyze_function_with_radare2", signal));
    let afterDigest: string | undefined;
    let recheckFailed = false;
    if (analyzedDigest !== undefined) {
      try {
        afterDigest = await this.#digest(absolutePath, {
          signal,
          timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
          stat: this.#stat,
        });
      } catch (cause) {
        if (signal.aborted || cause instanceof AnalysisCancelledError)
          return err(cancelledBy("analyze_function_with_radare2", signal));
        recheckFailed = true;
      }
    }
    if (signal.aborted)
      return err(cancelledBy("analyze_function_with_radare2", signal));
    const changed =
      analyzedDigest !== undefined &&
      afterDigest !== undefined &&
      afterDigest !== analyzedDigest;
    if (changed || recheckFailed) subject = unknownTarget("not-observed");
    return ok(
      createEvidence(subject, analyzed.value.provider, {
        predicateType: "rea.reverse-engineering.function-analysis",
        operation: "analyze_function_with_radare2",
        parameters,
        result: analyzed.value,
        limitations: [
          "The function dossier ran in an ephemeral radare2 session; plugin-visible inputs and network access are not bound to Evidence.",
          "Function names and addresses are resolved by the installed radare2 build and its analysis.",
          ...(analyzedDigest === undefined
            ? ["The analyzed artifact identity could not be established."]
            : [
                "The pre-run and post-run digests detect artifact changes across the analysis but cannot prove the exact bytes the session consumed.",
              ]),
          ...(changed
            ? [
                `The artifact changed during analysis (before sha256 ${String(analyzedDigest)}, after sha256 ${String(afterDigest)}); the analyzed version cannot be identified.`,
              ]
            : []),
          ...(recheckFailed
            ? [
                `The artifact could not be re-read after analysis (pre-run sha256 ${String(analyzedDigest)}), so a concurrent change is unknown and the analyzed file is not identified.`,
              ]
            : []),
        ],
      }),
    );
  }

  compareWithRadiff2Validated(
    request: Radiff2Input,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<Result<Evidence, AnalysisError>> {
    const {
      command_timeout_ms: commandTimeoutMs,
      max_output_bytes: maxOutputBytes,
      ...input
    } = request;
    return this.#observe({
      operation: "compare_with_radiff2",
      selection: this.#commands.radiff2(input),
      path: input.path_a,
      pathField: "path_a",
      secondPath: input.path_b,
      secondPathField: "path_b",
      parameters: request,
      signal: options.signal,
      timeoutMs: commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
      outputBudgetBytes: maxOutputBytes ?? DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES,
    });
  }

  #observe({
    selection,
    ...request
  }: Omit<ReverseCommandObservation, "profile"> & {
    readonly selection: ReverseEngineeringCommandSelection;
  }): Promise<Result<Evidence, AnalysisError>> {
    const { operation, signal, outputBudgetBytes } = request;
    if (signal?.aborted)
      return Promise.resolve(err(cancelledBy(operation, signal)));
    if (this.#closing)
      return Promise.resolve(
        err(
          new AnalysisOutputError(
            operation,
            "Reverse-engineering service is closed.",
          ),
        ),
      );
    if (!selection.ok) {
      const refusal = reverseCommandUnavailable(operation, selection.error);
      this.#recordUnavailable(
        operation,
        ++this.#dispatched,
        refusal,
        selection.error.repair,
      );
      return Promise.resolve(err(refusal));
    }
    if (
      this.#activeOperations.size >=
      MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS
    )
      return Promise.resolve(
        err(this.#capacityRefusal(operation, outputBudgetBytes)),
      );
    if (!this.#reservedOutput.tryCharge(outputBudgetBytes))
      return Promise.resolve(
        err(this.#capacityRefusal(operation, outputBudgetBytes)),
      );
    return this.#track(
      operation,
      signal,
      (operationSignal) =>
        this.#observeProvider({
          ...request,
          profile: selection.value,
          signal: operationSignal,
        }),
      () => this.#reservedOutput.refund(outputBudgetBytes),
    );
  }

  #probeHelperBanner(
    path: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
  ): Promise<{
    banner: string | undefined;
    bannerInvalidUtf8: boolean;
    bannerTruncated: boolean;
    retained: ProbeRetention | undefined;
    capacity: boolean;
  }> {
    return (async () => {
      try {
        const snapshot = await this.#runOwnedProbe(
          probeSpawn(path, environment),
          { timeoutMs, diagnosticBytes: 64 * 1024, acceptNonZeroExit: true },
          { signal },
        );
        if (snapshot.exitCode !== 0)
          return {
            banner: undefined,
            bannerInvalidUtf8: false,
            bannerTruncated: false,
            retained: undefined,
            capacity: false,
          };
        if (signalled(snapshot))
          return {
            banner: undefined,
            bannerInvalidUtf8: false,
            bannerTruncated: false,
            retained: undefined,
            capacity: false,
          };
        return {
          banner: capturedProviderOutput(snapshot).stdout,
          bannerInvalidUtf8: snapshot.stdout.invalidUtf8 === true,
          bannerTruncated: snapshot.diagnosticTruncated === true,
          retained: undefined,
          capacity: false,
        };
      } catch (cause: unknown) {
        const retained = this.#retainProbeCleanup(cause);
        const code =
          cause instanceof OwnedCommandFailure &&
          cause.reason === "process" &&
          cause.snapshot === null &&
          cause.cause instanceof Error
            ? Reflect.get(cause.cause, "code")
            : undefined;
        return {
          banner: undefined,
          bannerInvalidUtf8: false,
          bannerTruncated: false,
          retained,
          capacity:
            retained === undefined &&
            typeof code === "string" &&
            PROBE_LAUNCH_CAPACITY_CODES.includes(code),
        };
      }
    })();
  }

  #probeHelperLaunch(
    path: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal | undefined,
    deadlineAt?: number,
    onRetained?: (retained: ProbeRetention) => void,
  ): Promise<
    | "runs"
    | "broken"
    | "not_a_helper"
    | "timeout"
    | "capacity"
    | "stopping"
    | "preparation"
  > {
    return (async () => {
      let fsTimer: ReturnType<typeof setTimeout> | undefined;
      const fsDeadline = new Promise<"timeout">((resolve) => {
        fsTimer = setTimeout(
          () => resolve("timeout"),
          deadlineAt === undefined
            ? 5_000
            : Math.max(Math.ceil(deadlineAt - performance.now()), 1),
        );
      });
      try {
        const checked = await (async () => {
          let onAbort: (() => void) | undefined;
          const cancelled = new Promise<"cancelled">((resolve) => {
            if (signal?.aborted) {
              resolve("cancelled");
              return;
            }
            if (signal === undefined) return;
            onAbort = () => resolve("cancelled");
            signal.addEventListener("abort", onAbort, { once: true });
          });
          try {
            return await Promise.race([
              (async () => {
                try {
                  await access(path, fsConstants.X_OK);
                  if (!(await statPath(path)).isFile()) return "not_a_helper";
                  return undefined;
                } catch (cause: unknown) {
                  const code =
                    cause instanceof Error
                      ? Reflect.get(cause, "code")
                      : undefined;
                  return typeof code === "string" &&
                    PROBE_PATH_STOPPING_CODES.includes(code)
                    ? "stopping"
                    : "not_a_helper";
                }
              })(),
              fsDeadline,
              cancelled,
            ]);
          } finally {
            if (onAbort !== undefined)
              signal?.removeEventListener("abort", onAbort);
          }
        })();
        if (checked === "cancelled") return "not_a_helper";
        if (checked === "timeout") return "timeout";
        if (checked === "stopping") return "stopping";
        if (checked === "not_a_helper") return "not_a_helper";
        if (signal?.aborted) return "not_a_helper";
        if (deadlineAt !== undefined && performance.now() >= deadlineAt)
          return "timeout";
        try {
          const snapshot = await this.#runOwnedProbe(
            probeSpawn(path, environment),
            {
              timeoutMs:
                deadlineAt === undefined
                  ? 5_000
                  : Math.max(Math.ceil(deadlineAt - performance.now()), 1),
              diagnosticBytes: 64 * 1024,
              acceptNonZeroExit: true,
            },
            { signal },
          );
          if (signalled(snapshot)) return "broken";
          return snapshot.exitCode === 0 ? "runs" : "broken";
        } catch (cause: unknown) {
          const retained = this.#retainProbeCleanup(cause);
          if (retained !== undefined) onRetained?.(retained);
          if (retained?.preparation !== undefined) return "preparation";
          if (cause instanceof OwnedCommandFailure) {
            if (cause.reason === "timeout") return "timeout";
            if (cause.reason === "cancelled") return "broken";
            if (cause.reason === "process" && cause.snapshot === null) {
              const code =
                cause.cause instanceof Error
                  ? Reflect.get(cause.cause, "code")
                  : undefined;
              if (
                typeof code === "string" &&
                PROBE_LAUNCH_CAPACITY_CODES.includes(code)
              )
                return "capacity";
              if (
                typeof code === "string" &&
                PROBE_PATH_STOPPING_CODES.includes(code)
              )
                return "stopping";
              return typeof code === "string" && code !== "ETIMEDOUT"
                ? "not_a_helper"
                : "broken";
            }
            return "broken";
          }
          return "not_a_helper";
        }
      } finally {
        if (fsTimer !== undefined) clearTimeout(fsTimer);
      }
    })();
  }

  #retainProbeCleanup(cause: unknown): ProbeRetention | undefined {
    const preparation = ownershipPreparationFailure(cause);
    if (
      !(cause instanceof OwnedCommandFailure) ||
      cause.cleanupOwner === undefined ||
      cause.cleanupFailure === null
    )
      return preparation === undefined
        ? undefined
        : {
            owner: undefined,
            reason: undefined,
            resources: undefined,
            preparation,
            terminated: undefined,
          };
    const retained: ProbeRetention = {
      owner: cause.cleanupOwner,
      reason: cause.cleanupFailure,
      resources: cause.resources,
      preparation,
      terminated: cause.reason,
    };
    this.#retainCleanupOwner(retained.owner, {
      reason: retained.reason,
      resources: retained.resources,
    });
    return retained;
  }

  #withProbeRetention(
    retained: ProbeRetention | undefined,
    failure: (cleanup: AnalysisCleanupObservation | undefined) => AnalysisError,
    operation: ReverseEngineeringOperation,
  ): AnalysisError {
    const error = failure(
      retained?.owner === undefined
        ? undefined
        : { reason: retained.reason, resources: retained.resources },
    );
    const bound =
      retained?.preparation === undefined
        ? error
        : retainProcessInspectionCleanup(
            retained.preparation.inspection,
            error,
            this.#inspectionResources,
            operation,
          );
    return this.#registerCleanupFailure(bound, retained?.owner);
  }

  #probePreparationRefusal(
    retained: ProbeRetention,
    operation: ReverseEngineeringOperation,
    timeoutMs: number,
    repair: ReverseEngineeringCommandRepair,
  ): AnalysisError {
    const preparation = retained.preparation;
    return this.#withProbeRetention(
      retained,
      () =>
        (preparation === undefined
          ? undefined
          : ownershipPreparationError(
              preparation,
              commandFailureCode(preparation.cause),
              operation,
              timeoutMs,
              repair,
            )) ??
        new AnalysisCapabilityUnavailableError(
          "process-ownership",
          "prepare_owned_process",
          "Process ownership preparation failed before the helper probe started.",
          { cause: preparation?.cause },
        ),
      operation,
    );
  }

  async #probeCommandDependency(
    operation: ReverseEngineeringOperation,
    profile: ReverseEngineeringProviderCommand,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    deadlineAt: number,
  ): Promise<AnalysisError | undefined> {
    const probe = profile.dependencyProbe;
    if (probe === undefined) return undefined;
    const remainingBudgetMs = (): number =>
      Math.ceil(deadlineAt - performance.now());
    if (probe.helperBannerVersion !== undefined) {
      if (remainingBudgetMs() <= 0)
        return new AnalysisTimeoutError(operation, timeoutMs, {
          ...reverseCommandTimeoutGuidance(profile.repair.provider, timeoutMs),
        });
      const probed = await this.#probeHelperBanner(
        profile.executable,
        environment,
        signal,
        Math.max(remainingBudgetMs(), 1),
      );
      if (probed.capacity)
        return occupiedHostCapacityConstraint(
          operation,
          `The ${probe.command} banner probe could not start (host exhaustion); the host lacked capacity to launch it.`,
          {},
          {
            remediationAction:
              "Retry the request; the host's process and file capacity freed as other work finished. Running fewer reverse-engineering operations at once avoids a repeat. No restart is required.",
          },
        );
      if (probed.retained !== undefined) {
        if (probed.retained.preparation !== undefined)
          return this.#probePreparationRefusal(
            probed.retained,
            operation,
            timeoutMs,
            profile.repair,
          );
        if (probed.retained.terminated === "timeout")
          return this.#withProbeRetention(
            probed.retained,
            (cleanup) =>
              new AnalysisTimeoutError(operation, timeoutMs, {
                ...reverseCommandTimeoutGuidance(
                  profile.repair.provider,
                  timeoutMs,
                ),
                ...(cleanup === undefined ? {} : { cleanup }),
              }),
            operation,
          );
        return this.#withProbeRetention(
          probed.retained,
          (cleanup) =>
            new AnalysisOutputError(
              operation,
              `The ${probe.command} banner probe could not confirm its helper stopped; the request stops so the retained cleanup can be retried.`,
              {
                cleanup: cleanup ?? {
                  reason:
                    "The banner probe's helper stop stays unconfirmed; its owner is retained for the cleanup retry.",
                  resources: [],
                },
              },
            ),
          operation,
        );
      }
      const banner = probed.banner;
      const match =
        banner === undefined ||
        probed.bannerInvalidUtf8 ||
        probed.bannerTruncated
          ? undefined
          : probe.helperBannerVersion.pattern.exec(
              banner.split(/\r?\n/u, 1)[0] ?? "",
            );
      if (match !== null && match !== undefined) {
        const [, major, minor, patch] = match;
        const floor = probe.helperBannerVersion.floor;
        if (
          Number(major) > floor.major ||
          (Number(major) === floor.major && Number(minor) > floor.minor) ||
          (Number(major) === floor.major &&
            Number(minor) === floor.minor &&
            Number(patch) >= floor.patch)
        )
          return undefined;
      }
    }
    const remaining = remainingBudgetMs();
    if (remaining <= 0)
      return new AnalysisTimeoutError(operation, timeoutMs, {
        ...reverseCommandTimeoutGuidance(profile.repair.provider, timeoutMs),
      });
    const { outcome, retained } = await this.#dependencyOnPath(
      probe.command,
      environment,
      signal,
      remaining,
      deadlineAt,
    );
    const refuse = (
      failure: (
        cleanup: AnalysisCleanupObservation | undefined,
      ) => AnalysisError,
    ): AnalysisError => this.#withProbeRetention(retained, failure, operation);
    if (outcome === "found") return undefined;
    if (outcome === "preparation" && retained !== undefined)
      return this.#probePreparationRefusal(
        retained,
        operation,
        timeoutMs,
        profile.repair,
      );
    if (outcome === "broken")
      return refuse(
        (cleanup) =>
          new AnalysisCapabilityUnavailableError(
            profile.identity.id,
            operation,
            `The ${probe.command} helper on the search path started but failed (nonzero exit or signal death); the search would run without a working helper.`,
            {
              cleanup,
              remediationAction: `Inspect why ${probe.command} -v fails, then repair or remove that entry from the search path.`,
            },
          ),
      );
    if (outcome === "stopping")
      return refuse(
        (cleanup) =>
          new AnalysisCapabilityUnavailableError(
            profile.identity.id,
            operation,
            `The ${probe.command} search stopped at a search-path entry it could not enter (operation not permitted or a symlink loop); the native PATH search stops there too.`,
            {
              cleanup,
              remediationAction:
                "Repair or remove that search-path entry, then retry.",
            },
          ),
      );
    if (outcome === "capacity")
      return refuse((cleanup) =>
        occupiedHostCapacityConstraint(
          operation,
          `The ${probe.command} helper probe could not start (host exhaustion); the host lacked capacity to launch it.`,
          {},
          {
            cleanup,
            remediationAction:
              "Retry the request; the host's process and file capacity freed as other work finished. Running fewer reverse-engineering operations at once avoids a repeat. No restart is required.",
          },
        ),
      );
    if (outcome === "cancelled") {
      if (!isAborted(signal)) return new AnalysisInputError(operation);
      return refuse((cleanup) => cancelledBy(operation, signal, { cleanup }));
    }
    if (outcome === "timeout")
      return refuse(
        (cleanup) =>
          new AnalysisTimeoutError(operation, timeoutMs, {
            cleanup,
            ...reverseCommandTimeoutGuidance(
              profile.repair.provider,
              timeoutMs,
            ),
          }),
      );
    const refusal = reverseCommandUnavailable(operation, {
      identity: profile.identity,
      repair: probe.repair,
      command: probe.command,
      reason: { kind: "not_found" },
    });
    return refusal;
  }

  async #dependencyOnPath(
    command: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    deadlineAt: number,
  ): Promise<{
    outcome:
      | "found"
      | "missing"
      | "timeout"
      | "cancelled"
      | "broken"
      | "capacity"
      | "stopping"
      | "preparation";
    retained: ProbeRetention | undefined;
  }> {
    let retained: ProbeRetention | undefined;
    const settled = (
      outcome:
        | "found"
        | "missing"
        | "timeout"
        | "cancelled"
        | "broken"
        | "capacity"
        | "stopping"
        | "preparation",
    ) => ({ outcome, retained });
    if (signal?.aborted) return settled("cancelled");
    const listed =
      HOST_PLATFORM.platform === "win32"
        ? windowsPathCandidates(command, environment)
        : ok([
            ...posixPathCandidates(
              command,
              environment.PATH ?? DEFAULT_POSIX_SEARCH_PATH,
              {
                relativeEntries: "resolve",
              },
            ),
          ]);
    if (!listed.ok) return settled("missing");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        Math.max(Math.ceil(deadlineAt - performance.now()), 1),
      );
    });
    let onAbort: (() => void) | undefined;
    const cancelledPromise =
      signal === undefined || signal.aborted
        ? undefined
        : new Promise<"cancelled">((resolve) => {
            onAbort = () => resolve("cancelled");
            signal.addEventListener("abort", onAbort, { once: true });
          });
    try {
      for (const candidate of listed.value) {
        const probePromise = this.#probeHelperLaunch(
          candidate.path,
          environment,
          signal,
          deadlineAt,
          (record) => {
            retained = record;
          },
        );
        const outcome = await Promise.race([
          probePromise,
          deadline,
          ...(cancelledPromise === undefined ? [] : [cancelledPromise]),
        ]);
        if (isProbeOutcome(outcome) || outcome === "cancelled")
          await probePromise;
        if (outcome === "timeout") return settled("timeout");
        if (outcome === "cancelled") return settled("cancelled");
        if (outcome === "preparation") return settled("preparation");
        if (outcome === "capacity") return settled("capacity");
        if (outcome === "stopping") return settled("stopping");
        if (outcome === "broken") return settled("broken");
        if (outcome === "runs") return settled("found");
      }
      return settled("missing");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }

  async #resolveOnOriginalPath(
    operation: ReverseEngineeringOperation,
    profile: ReverseEngineeringProviderCommand,
    command: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    deadlineAt: number,
  ): Promise<Result<string, AnalysisError>> {
    let retained: ProbeRetention | undefined;
    const refuse = (
      failure: (
        cleanup: AnalysisCleanupObservation | undefined,
      ) => AnalysisError,
    ): Result<never, AnalysisError> =>
      err(this.#withProbeRetention(retained, failure, operation));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(
        () => resolve("timeout"),
        Math.max(Math.ceil(deadlineAt - performance.now()), 1),
      );
    });
    let onAbort: (() => void) | undefined;
    const cancelledPromise =
      signal === undefined || signal.aborted
        ? undefined
        : new Promise<"cancelled">((resolve) => {
            onAbort = () => resolve("cancelled");
            signal.addEventListener("abort", onAbort, { once: true });
          });
    try {
      for (const candidate of posixPathCandidates(
        command,
        this.#environment.PATH ?? DEFAULT_POSIX_SEARCH_PATH,
        { relativeEntries: "resolve" },
      )) {
        const probePromise = this.#probeHelperLaunch(
          candidate.path,
          environment,
          signal,
          deadlineAt,
          (record) => {
            retained = record;
          },
        );
        const outcome = await Promise.race([
          probePromise,
          deadline,
          ...(cancelledPromise === undefined ? [] : [cancelledPromise]),
        ]);
        if (isProbeOutcome(outcome) || outcome === "cancelled")
          await probePromise;
        if (outcome === "timeout")
          return refuse(
            (cleanup) =>
              new AnalysisTimeoutError(operation, timeoutMs, {
                cleanup,
                ...reverseCommandTimeoutGuidance(
                  profile.repair.provider,
                  timeoutMs,
                ),
              }),
          );
        if (outcome === "cancelled" && isAborted(signal))
          return refuse((cleanup) =>
            cancelledBy(operation, signal, { cleanup }),
          );
        if (outcome === "capacity")
          return refuse((cleanup) =>
            occupiedHostCapacityConstraint(
              operation,
              `The ${command} helper probe could not start (host exhaustion); the host lacked capacity to launch it.`,
              {},
              {
                cleanup,
                remediationAction:
                  "Retry the request; the host's process and file capacity freed as other work finished. Running fewer reverse-engineering operations at once avoids a repeat. No restart is required.",
              },
            ),
          );
        if (outcome === "runs") return ok(candidate.path);
        if (outcome === "preparation" && retained !== undefined)
          return err(
            this.#probePreparationRefusal(
              retained,
              operation,
              timeoutMs,
              profile.repair,
            ),
          );
        if (outcome === "broken")
          return refuse(
            (cleanup) =>
              new AnalysisCapabilityUnavailableError(
                profile.identity.id,
                operation,
                `The ${command} helper on the search path started but failed (nonzero exit or signal death); the search would run the same broken helper.`,
                {
                  cleanup,
                  remediationAction: `Inspect why ${command} fails, then repair or remove that entry from the search path.`,
                },
              ),
          );
        if (outcome === "stopping")
          return refuse(
            (cleanup) =>
              new AnalysisCapabilityUnavailableError(
                profile.identity.id,
                operation,
                `The ${command} search stopped at a search-path entry it could not enter (operation not permitted or a symlink loop); the native PATH search stops there too.`,
                {
                  cleanup,
                  remediationAction:
                    "Repair or remove that search-path entry, then retry.",
                },
              ),
          );
      }
      return err(
        reverseCommandUnavailable(operation, {
          identity: profile.identity,
          repair: profile.repair,
          command,
          reason: { kind: "not_found" },
        }),
      );
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }
  #capacityRefusal(
    operation: string,
    outputBudgetBytes: number | undefined,
  ): AnalysisResourceConstraintError {
    const withBudget = outputBudgetBytes !== undefined;
    return new AnalysisResourceConstraintError(
      operation,
      "transport",
      withBudget
        ? `Reverse-engineering capture capacity reached (${String(MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS)} operations or ${String(MAX_ACTIVE_CAPTURE_BYTES)} reserved output bytes).`
        : `Reverse-engineering active-operation capacity reached (${String(MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS)} operations).`,
      {
        max_concurrent_operations:
          MAX_CONCURRENT_REVERSE_ENGINEERING_OPERATIONS,
        active_operations: this.#activeOperations.size,
        ...(withBudget
          ? {
              max_active_capture_bytes: MAX_ACTIVE_CAPTURE_BYTES,
              reserved_output_bytes: this.#reservedOutput.used,
              requested_output_bytes: outputBudgetBytes,
            }
          : {}),
      },
      {
        retryable: true,
        measuredExhaustion: true,
        remediationAction: withBudget
          ? `Wait for active reverse-engineering work to finish, then retry, or lower max_output_bytes to fit the ${String(MAX_ACTIVE_CAPTURE_BYTES)}-byte aggregate capture admission. This live capacity has no runtime override; command_timeout_ms does not raise it. No restart is required.`
          : "Wait for active reverse-engineering work to finish, then retry. This live capacity has no runtime override. No restart is required.",
      },
    );
  }

  #track(
    operation: string,
    caller: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<Result<Evidence, AnalysisError>>,
    release?: () => void,
  ): Promise<Result<Evidence, AnalysisError>> {
    const controller = new AbortController();
    let subscription: Disposable | undefined;
    const relayAbort = (): void => controller.abort(caller?.reason);
    if (caller instanceof AbortSignal) {
      if (caller.aborted) relayAbort();
      else subscription = addAbortListener(caller, relayAbort);
    }
    const operationSignal =
      caller === undefined || caller instanceof AbortSignal
        ? controller.signal
        : caller;
    const tracked = run(operationSignal)
      .then((result) =>
        !result.ok && operationSignal.aborted
          ? err(
              analysisErrorWithCancellation(
                result.error,
                cancelledBy(operation, operationSignal),
              ),
            )
          : result,
      )
      .finally(() => {
        subscription?.[Symbol.dispose]();
        this.#activeOperations.delete(controller);
        release?.();
      });
    this.#activeOperations.set(controller, tracked);
    return tracked;
  }

  async #observeProvider(
    request: ReverseCommandObservation,
  ): Promise<Result<Evidence, AnalysisError>> {
    const {
      operation,
      profile,
      path,
      pathField,
      secondPath,
      parameters,
      signal,
      timeoutMs,
      outputBudgetBytes,
    } = request;
    const { executable: command } = profile;
    const { provider, setting } = profile.repair;
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    const requestDeadlineAt = performance.now() + timeoutMs;
    const remainingMs = (): number =>
      Math.max(Math.ceil(requestDeadlineAt - performance.now()), 1);
    const cleanup = await this.retryCleanup(operation);
    if (!cleanup.ok) return cleanup;
    if (performance.now() >= requestDeadlineAt)
      return err(
        new AnalysisTimeoutError(operation, timeoutMs, {
          ...reverseCommandTimeoutGuidance(provider, timeoutMs),
        }),
      );
    const environment = {
      ...this.#environment,
      ...profile.environmentOverrides,
    };
    const hash = (file: string): Promise<string> =>
      this.#digest(file, {
        signal,
        timeoutMs: remainingMs(),
        stat: this.#stat,
      });
    let launchProfile = profile;
    if (
      HOST_PLATFORM.platform !== "win32" &&
      profile.environmentOverrides?.PATH !== undefined &&
      !posix.isAbsolute(profile.executable) &&
      !profile.executable.includes("/")
    ) {
      const resolved = await this.#resolveOnOriginalPath(
        operation,
        profile,
        profile.executable,
        environment,
        signal,
        timeoutMs,
        requestDeadlineAt,
      );
      if (!resolved.ok) return resolved;
      launchProfile = { ...profile, executable: resolved.value };
    }
    if (
      profile.repair.provider === "rasm2" &&
      (parameters as { bits?: unknown }).bits !== undefined
    )
      for (const key of Object.keys(environment))
        if (key.toUpperCase() === "RASM2_BITS") delete environment[key];
    const dependency = await this.#probeCommandDependency(
      operation,
      launchProfile,
      environment,
      signal,
      timeoutMs,
      requestDeadlineAt,
    );
    if (dependency !== undefined) return err(dependency);
    const preflightDialect = (
      field: "path" | "path_a" | "path_b",
      absolute: string,
    ): ProviderFailureDialect => ({
      providerId: profile.identity.id,
      operation,
      recognise: (cause, details) => {
        const code = commandFailureCode(cause);
        if (preflightCancelled(signal, cause, code))
          return cancelledBy(
            operation,
            carriedReason(callerCancellationCause(signal, cause)),
          );
        if (code === "EACCES" || code === "EPERM")
          return new AnalysisAccessDeniedError(operation, absolute, code, {
            cause,
          });
        if (code === "ETIMEDOUT")
          return new AnalysisTimeoutError(operation, timeoutMs, {
            cause,
            ...reverseCommandTimeoutGuidance(provider, timeoutMs),
          });
        if (
          code !== "ENOENT" &&
          code !== "ENOTDIR" &&
          code !== "EINVAL" &&
          code !== "ELOOP" &&
          code !== "ENAMETOOLONG"
        )
          return undefined;
        const targetReason =
          code === "EINVAL"
            ? "The selected target is not a regular file."
            : code === "ELOOP"
              ? "The selected target path contains a symbolic-link loop."
              : code === "ENAMETOOLONG"
                ? "The selected target path is too long."
                : "The selected target was not found.";
        return new AnalysisInputError(
          operation,
          {
            cause,
            userMessage: `${targetReason} Selected ${field}: ${absolute}. Check the path and choose a readable regular file before retrying.`,
          },
          [
            {
              path: [field],
              reason: "invalid_value",
              message: `${targetReason}${code === undefined ? "" : ` (host error ${code})`}`,
            },
          ],
        );
      },
      unclassified: (cause) => {
        const code = commandFailureCode(cause);
        return new ProviderAdapterError(profile.identity.id, operation, {
          cause,
          diagnostics: {
            phase: "target_preflight",
            ...(code === undefined ? {} : { system_code: code }),
          },
        });
      },
      file: { path: absolute, description: "the selected target" },
    });
    const absolutePath =
      path === undefined ? undefined : absoluteCallerPath(path);
    let digest: string | undefined;
    let secondDigest: string | undefined;
    let secondDigestPath: string | undefined;
    try {
      if (absolutePath !== undefined) digest = await hash(absolutePath);
    } catch (cause) {
      return err(
        classifyProviderFailure(
          cause,
          preflightDialect(pathField ?? "path", absolutePath ?? command),
        ),
      );
    }
    if (secondPath !== undefined) {
      const secondAbsolute = absoluteCallerPath(secondPath);
      try {
        secondDigest = await hash(secondAbsolute);
        secondDigestPath = secondAbsolute;
      } catch (cause) {
        return err(
          classifyProviderFailure(
            cause,
            preflightDialect("path_b", secondAbsolute),
          ),
        );
      }
    }
    const identified = await this.#identifyProvider(
      operation,
      launchProfile,
      environment,
      signal,
      timeoutMs,
      requestDeadlineAt,
      outputBudgetBytes,
      hash,
    );
    const selection = {
      provider_executable: command,
      ...(absolutePath === undefined || digest === undefined
        ? {}
        : { artifact_path: absolutePath, artifact_sha256: digest }),
    };
    if (!identified.ok)
      return err(identified.error.retainDiagnostics(selection));
    const identification = identified.value;
    const args = identification.arguments;
    const launchBudgetMs = Math.ceil(requestDeadlineAt - performance.now());
    if (launchBudgetMs <= 0)
      return err(
        new AnalysisTimeoutError(operation, timeoutMs, {
          ...reverseCommandTimeoutGuidance(provider, timeoutMs),
        }).retainDiagnostics({ ...selection, ...identification.parameters }),
      );
    const launchTimeoutMs = Math.max(launchBudgetMs, 1);
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let exitCode: number | string | null = 0;
    let signalName: string | null = null;
    let outputTruncated = false;
    let stdoutInvalidUtf8 = false;
    let stderrInvalidUtf8 = false;
    let cleanupIncomplete = false;
    let cleanupOnlyFailure = false;
    let completionStatus: "complete" | "rejected" | "unknown" = "complete";
    let outputLimitReached = false;
    let failure: AnalysisError | undefined;
    let cleanupOwner: RetainedCleanupOwner | undefined;
    let earlyFailure: AnalysisError | undefined;
    const dispatch = ++this.#dispatched;
    try {
      const output = await this.#run(identification.executable, args, {
        env: environment,
        signal,
        timeout: launchTimeoutMs,
        maxBuffer: outputBudgetBytes,
      });
      stdout = output.stdout;
      stderr = output.stderr;
      stdoutBytes = output.stdoutBytes ?? Buffer.byteLength(stdout);
      stderrBytes = output.stderrBytes ?? Buffer.byteLength(stderr);
      stdoutInvalidUtf8 = output.stdoutInvalidUtf8 === true;
      stderrInvalidUtf8 = output.stderrInvalidUtf8 === true;
      outputTruncated = output.outputTruncated === true;
    } catch (cause) {
      const ownedCause =
        cause instanceof OwnedOutputFailure ? cause.cause : cause;
      const preparation = ownershipPreparationFailure(cause);
      const inspection = preparation?.inspection;
      if (
        preparation !== undefined &&
        !(
          preparation.inspection instanceof
          DarwinProcessOwnershipInspectionError
        )
      )
        earlyFailure = ownershipPreparationError(
          preparation,
          undefined,
          operation,
          timeoutMs,
          profile.repair,
        );
      cleanupOwner =
        cause instanceof OwnedOutputFailure ? cause.cleanupOwner : undefined;
      if (
        cause instanceof OwnedOutputFailure &&
        cause.capabilityError !== undefined
      )
        earlyFailure = new AnalysisCapabilityUnavailableError(
          cause.capabilityError.providerId,
          cause.capabilityError.operation,
          cause.capabilityError.reason,
          {
            cause: cause.capabilityError,
            ...(cause.capabilityError.diagnostics === undefined
              ? {}
              : { diagnostics: cause.capabilityError.diagnostics }),
            ...(cause.capabilityError.capturedOutput === undefined
              ? {}
              : { capturedOutput: cause.capabilityError.capturedOutput }),
            ...(cause.capabilityError.partialObservation === undefined
              ? {}
              : {
                  partialObservation: cause.capabilityError.partialObservation,
                }),
            ...(cause.capabilityError.userMessage === undefined
              ? {}
              : { userMessage: cause.capabilityError.userMessage }),
            retry: cause.capabilityError.retry,
            ...ownedCleanupOptions(cause),
          },
        );
      const capture = execFileOutputFailure(cause);
      const code =
        capture?.code ??
        commandFailureCode(cause) ??
        (cause instanceof LinuxOwnedProcessPrerequisiteError
          ? (execFileOutputFailure(cause.cause)?.code ??
            commandFailureCode(cause.cause))
          : undefined);
      if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
        outputLimitReached = true;
      const launch =
        preparationHostCapacityFailure(ownedCause) ??
        launcherFailureOf(
          cause instanceof LinuxOwnedProcessPrerequisiteError
            ? cause.cause
            : cause,
        );
      if (
        earlyFailure === undefined &&
        (launch?.kind === "host-exhausted" || launch?.kind === "argument-list")
      )
        earlyFailure = classifyLaunchFailure(launch, {
          providerId: profile.identity.id,
          operation,
          command,
          selection: setting,
          argumentBytes: args.reduce(
            (bytes, argument, index) =>
              bytes + Buffer.byteLength(argument) + (index === 0 ? 0 : 1),
            0,
          ),
          details: { cause, ...ownedCleanupOptions(cause) },
        });
      if (
        earlyFailure === undefined &&
        cause instanceof LinuxOwnedProcessPrerequisiteError
      ) {
        earlyFailure = cause;
      }
      const admissionFailure =
        cause instanceof ProcessAdmissionError
          ? cause
          : cause instanceof OwnedOutputFailure &&
              cause.cause instanceof ProcessAdmissionError
            ? cause.cause
            : undefined;
      if (earlyFailure === undefined && admissionFailure !== undefined) {
        const rawSystemCode =
          admissionFailure.detail?.system_code ??
          (typeof admissionFailure.cause === "object" &&
          admissionFailure.cause !== null
            ? (execFileOutputFailure(admissionFailure.cause)?.code ??
              commandFailureCode(admissionFailure.cause))
            : undefined);
        const admissionSystemCode =
          typeof rawSystemCode === "string" ? rawSystemCode : undefined;
        const recovery = processOwnershipAdmissionRecovery(
          admissionFailure.code,
          systemProcessOwnershipHost.platform ?? HOST_PLATFORM.platform,
          admissionSystemCode,
        );
        earlyFailure = new AnalysisCapabilityUnavailableError(
          "process-ownership",
          "prepare_owned_process",
          `Process ownership admission failed (${admissionFailure.code}${admissionSystemCode === undefined ? "" : `, ${admissionSystemCode}`}) before starting ${provider}: ${admissionFailure.message}`,
          {
            cause,
            userMessage: `Process ownership admission failed (${admissionFailure.code}${admissionSystemCode === undefined ? "" : `, ${admissionSystemCode}`}) before starting ${provider}.`,
            remediationAction: `${recovery} ${setting} does not need to change.`,
            diagnostics: {
              boundary: "process-ownership",
              admission_code: admissionFailure.code,
              ...(admissionSystemCode === undefined
                ? {}
                : { system_code: admissionSystemCode }),
            },
            ...ownedCleanupOptions(cause),
          },
        );
      }
      if (
        earlyFailure === undefined &&
        preparation?.inspection instanceof DarwinProcessOwnershipInspectionError
      )
        earlyFailure = ownershipPreparationError(
          preparation,
          code,
          operation,
          timeoutMs,
          profile.repair,
        );
      if (inspection !== undefined && earlyFailure !== undefined)
        earlyFailure = retainProcessInspectionCleanup(
          inspection,
          earlyFailure,
          this.#inspectionResources,
          operation,
        );
      const controlFailure = runtimeControlPreparationError(cause);
      if (
        earlyFailure === undefined &&
        controlFailure !== undefined &&
        code !== "ETIMEDOUT" &&
        !commandCancelled(signal, cause, code)
      ) {
        const remediation =
          controlFailure.remediationAction === undefined
            ? `${setting} does not need to change.`
            : `${controlFailure.remediationAction} ${setting} does not need to change.`;
        earlyFailure = new AnalysisCapabilityUnavailableError(
          "process-ownership",
          "prepare_owned_process",
          controlFailure.message,
          {
            cause,
            ...(controlFailure.retryable
              ? { retry: "same_call" as const }
              : {}),
            userMessage: controlFailure.message,
            remediationAction: remediation,
            diagnostics: {
              boundary: "process-ownership",
              control_code: controlFailure.code,
              ...(controlFailure instanceof
              WindowsNativeAuthorityUnavailableError
                ? { failure_stage: controlFailure.failureStage }
                : {}),
              ...(controlFailure instanceof WindowsNativeSpawnControlError &&
              controlFailure.constraint !== undefined
                ? { constraint: controlFailure.constraint }
                : {}),
            },
            ...ownedCleanupOptions(cause),
          },
        );
      }
      if (
        earlyFailure === undefined &&
        (capture === undefined ||
          (cause instanceof OwnedOutputFailure && cause.launchFailure) ||
          code === "ENOENT" ||
          code === "EACCES" ||
          code === "EPERM" ||
          code === "ERR_PROVIDER_LAUNCH")
      ) {
        if (commandCancelled(signal, cause, code))
          earlyFailure = cancelledBy(
            operation,
            carriedReason(callerCancellationCause(signal, cause)),
            { ...ownedCleanupOptions(cause) },
          );
        else if (code === "ETIMEDOUT")
          earlyFailure = new AnalysisTimeoutError(operation, timeoutMs, {
            cause,
            ...ownedCleanupOptions(cause),
            ...reverseCommandTimeoutGuidance(provider, timeoutMs),
          });
        else {
          const { provider, remediationAction } = profile.repair;
          const unavailable = (
            description: string,
            details: AnalysisErrorOptions,
          ): AnalysisError =>
            new AnalysisCapabilityUnavailableError(
              profile.identity.id,
              operation,
              `Unable to run configured command (${description})`,
              {
                ...details,
                userMessage: `Could not launch the selected ${provider} executable ${JSON.stringify(command)} (${description}).`,
                remediationAction,
              },
            );
          const details: AnalysisErrorOptions = {
            cause,
            ...ownedCleanupOptions(cause),
          };
          earlyFailure =
            launch === undefined
              ? unavailable(String(code ?? "unknown error"), {
                  ...details,
                  diagnostics: {
                    boundary: "provider-launch",
                    command,
                    system_code: code ?? null,
                  },
                })
              : classifyLaunchFailure(launch, {
                  providerId: profile.identity.id,
                  operation,
                  command,
                  selection: setting,
                  details,
                  unavailable: (failure, launchDetails) =>
                    unavailable(describeLaunchFailure(failure), launchDetails),
                });
        }
      }
      if (earlyFailure === undefined && capture !== undefined) {
        stdout = capture.stdout;
        stderr = capture.stderr;
        stdoutBytes = capture.stdoutBytes ?? Buffer.byteLength(stdout);
        stderrBytes = capture.stderrBytes ?? Buffer.byteLength(stderr);
        exitCode = capture.code;
        signalName = capture.signal;
        outputTruncated = capture.outputTruncated;
        if (capture.collectionFailure) {
          exitCode = null;
          completionStatus = "unknown";
        }
        const capturedOutput = {
          stdout,
          stderr,
          truncated: outputTruncated,
          stdout_bytes: stdoutBytes,
          stderr_bytes: stderrBytes,
          exit_code:
            !capture.collectionFailure && typeof capture.code === "number"
              ? capture.code
              : null,
          signal: capture.signal,
          ...capturedInvalidUtf8(capture),
        };
        if (commandCancelled(signal, cause, code))
          failure = cancelledBy(
            operation,
            carriedReason(callerCancellationCause(signal, cause)),
            { capturedOutput, ...ownedCleanupOptions(cause) },
          );
        else if (code === "ETIMEDOUT")
          failure = new AnalysisTimeoutError(operation, timeoutMs, {
            cause,
            capturedOutput,
            ...ownedCleanupOptions(cause),
            ...reverseCommandTimeoutGuidance(provider, timeoutMs),
          });
        if (
          cause instanceof OwnedOutputFailure &&
          cause.cleanup !== undefined
        ) {
          cleanupIncomplete = true;
          if (failure === undefined) {
            cleanupOnlyFailure =
              !capture.collectionFailure &&
              !capture.outputTruncated &&
              !capture.killed &&
              capture.signal === null &&
              typeof capture.code === "number" &&
              !signal?.aborted;
            failure = new AnalysisOutputError(
              operation,
              "Provider process cleanup remains incomplete.",
              {
                cause,
                capturedOutput,
                cleanup: cause.cleanup,
                cleanupOnly: cleanupOnlyFailure,
              },
            );
          }
        }
        if (
          failure === undefined &&
          cause instanceof OwnedOutputFailure &&
          cause.collectionFailure
        )
          failure = new AnalysisOutputError(
            operation,
            "Provider output collection failed.",
            { cause, capturedOutput },
          );
        if (
          capture.killed ||
          capture.signal !== null ||
          typeof capture.code !== "number"
        ) {
          exitCode = null;
          completionStatus = "unknown";
        }
        stdoutInvalidUtf8 = capture.stdoutInvalidUtf8 === true;
        stderrInvalidUtf8 = capture.stderrInvalidUtf8 === true;
      }
    }
    if (earlyFailure !== undefined) {
      earlyFailure.retainDiagnostics(
        identification.observed
          ? {
              provider: identification.identity,
              ...selection,
              ...identification.parameters,
            }
          : selection,
      );
      if (
        earlyFailure instanceof AnalysisCapabilityUnavailableError &&
        earlyFailure.diagnostics?.boundary === "provider-launch" &&
        earlyFailure.providerId === profile.identity.id
      ) {
        this.#recordUnavailable(
          operation,
          dispatch,
          earlyFailure,
          profile.repair,
        );
      }
      return err(this.#registerCleanupFailure(earlyFailure, cleanupOwner));
    }
    if (failure !== undefined && cleanupOwner !== undefined)
      failure = this.#registerCleanupFailure(failure, cleanupOwner);
    let digestAfter: string | null = null;
    let digestAfterTimedOut = false;
    if (absolutePath === undefined) {
      digestAfter = null;
    } else if (cleanupIncomplete) {
      if (!cleanupOnlyFailure) completionStatus = "unknown";
    } else {
      try {
        digestAfter = await hash(absolutePath);
      } catch (cause) {
        digestAfterTimedOut = commandFailureCode(cause) === "ETIMEDOUT";
      }
    }
    let secondDigestAfter: string | null = null;
    if (secondDigestPath !== undefined && !cleanupIncomplete) {
      try {
        secondDigestAfter = await hash(secondDigestPath);
      } catch {
        secondDigestAfter = null;
      }
    }
    if (signal?.aborted && failure === undefined) {
      failure = cancelledBy(operation, signal, {
        capturedOutput: {
          stdout,
          stderr,
          truncated: outputTruncated,
          stdout_bytes: stdoutBytes,
          stderr_bytes: stderrBytes,
          exit_code: typeof exitCode === "number" ? exitCode : null,
          signal: signalName,
          ...capturedInvalidUtf8({ stdoutInvalidUtf8, stderrInvalidUtf8 }),
        },
      });
      exitCode = null;
      completionStatus = "unknown";
    }
    const secondChanged =
      secondDigest === undefined
        ? null
        : secondDigestAfter === null
          ? null
          : secondDigestAfter !== secondDigest;
    const artifactChanged =
      absolutePath === undefined
        ? null
        : digestAfter === null || digest === undefined
          ? null
          : digestAfter !== digest;
    const outputBudgetSource =
      parameters.max_output_bytes === undefined ? "default" : "request";
    const rejection =
      completionStatus === "complete" &&
      (failure === undefined ||
        (failure instanceof AnalysisOutputError && failure.cleanupOnly))
        ? profile.rejection?.(stderr)
        : undefined;
    if (rejection !== undefined) completionStatus = "rejected";
    const result = {
      stdout,
      stderr,
      exit_code: exitCode,
      signal: signalName,
      output_budget_bytes: outputBudgetBytes,
      output_budget_source: outputBudgetSource,
      output_truncated: outputTruncated,
      ...(outputLimitReached
        ? { output_limit: reverseCommandOutputLimit(outputBudgetBytes) }
        : {}),
      completion_status: completionStatus,
      artifact_sha256_after: absolutePath === undefined ? null : digestAfter,
      artifact_changed: absolutePath === undefined ? null : artifactChanged,
      ...(secondDigest === undefined
        ? {}
        : {
            path_b_sha256: secondDigest,
            path_b_sha256_after: secondDigestAfter,
            path_b_changed: secondChanged,
          }),
      ...(rejection === undefined ? {} : { refusal: rejection.refusal }),
    };
    const limitations = [
      ...(absolutePath === undefined ? [] : identification.limitations),
      ...(profile.limitations ?? []),
      "A non-zero process exit is preserved as an observed command result.",
      ...(rejection === undefined ? [] : [rejection.limitation]),
      ...(stdoutInvalidUtf8 || stderrInvalidUtf8
        ? [
            `Captured ${[
              ...(stdoutInvalidUtf8 ? ["stdout"] : []),
              ...(stderrInvalidUtf8 ? ["stderr"] : []),
            ].join(
              " and ",
            )} bytes contain invalid or incomplete UTF-8; replacement characters in the text capture do not preserve the original bytes.`,
          ]
        : []),
      ...(outputLimitReached
        ? [
            reverseCommandOutputLimitation(
              outputBudgetBytes,
              outputBudgetSource,
            ),
          ]
        : outputTruncated
          ? [
              "Captured provider output is partial because bytes were omitted; process completion is reported separately.",
            ]
          : []),
      ...(signalName === null || outputLimitReached
        ? []
        : [
            `The provider process terminated by signal ${signalName}; captured output may be partial and command completion is unknown.`,
          ]),
      ...(failure === undefined ||
      (failure instanceof AnalysisOutputError && failure.cleanupOnly)
        ? []
        : [
            `Command completion is unknown because the operation failed with ${failure._tag}: ${failure.message}`,
          ]),
      ...(absolutePath === undefined
        ? []
        : [
            "When both are available, pre-run and post-run digests detect artifact changes across the provider call but cannot prove the exact bytes consumed during the call.",
          ]),
      ...(artifactChanged === true
        ? [
            "The provider command may have changed the artifact while analysis was running; pre-run and post-run digests are both reported.",
          ]
        : []),
      ...(absolutePath !== undefined && digestAfter === null
        ? [
            cleanupIncomplete
              ? "The post-run artifact digest was not captured because owned provider cleanup was incomplete at observation time; artifact changes during the command remain unquantified."
              : signal?.aborted
                ? "The post-run artifact digest is unknown because cancellation interrupted the digest."
                : digestAfterTimedOut
                  ? postRunArtifactDigestDeadline(provider, timeoutMs)
                  : POST_RUN_ARTIFACT_UNREADABLE,
          ]
        : []),
      ...(secondDigest !== undefined && secondDigestAfter === null
        ? [
            cleanupIncomplete
              ? "The post-run digest of path_b was not captured because owned provider cleanup was incomplete at observation time; whether path_b changed during the call is unknown."
              : "The post-run digest of path_b could not be captured; whether path_b changed during the call is unknown.",
          ]
        : []),
    ];
    const evidence = createEvidence(
      absolutePath === undefined || digest === undefined
        ? unknownTarget("not-observed")
        : { path: absolutePath, sha256: digest, format: "unknown" },
      identification.identity,
      {
        predicateType: "rea.reverse-engineering.command-observation",
        operation,
        parameters: {
          ...parameters,
          provider_executable: command,
          ...identification.parameters,
          command_arguments: [...args],
        },
        result,
        limitations,
        ...(absolutePath === undefined
          ? {}
          : {
              locations: [
                { kind: "artifact-path" as const, path: absolutePath },
              ],
            }),
      },
    );
    if (
      failure?._tag !== "AnalysisCancelledError" &&
      failure?._tag !== "AnalysisTimeoutError"
    ) {
      const outcome = this.#outcome(operation);
      outcome.succeeded = Math.max(outcome.succeeded, dispatch);
    }
    return failure === undefined
      ? ok(evidence)
      : err(failure.retainPartialObservation(evidence));
  }

  async #identifyProvider(
    operation: ReverseEngineeringOperation,
    profile: ReverseEngineeringProviderCommand,
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    deadlineAt: number,
    outputBudgetBytes: number,
    hash: (file: string) => Promise<string>,
  ): Promise<Result<ProviderIdentification, AnalysisError>> {
    const probe = profile.versionProbe;
    const remainingMs = (): number => Math.ceil(deadlineAt - performance.now());
    const unidentified = (
      reason: string,
      executable = profile.executable,
      observed?: Readonly<Record<string, JsonValue>>,
    ): ProviderIdentification => ({
      executable,
      arguments: profile.arguments,
      identity: profile.identity,
      limitations: [
        `The executable implementation, version and supported formats are unknown because ${reason}.`,
        ...(observed?.provider_executable_sha256 === undefined
          ? []
          : [EXECUTABLE_OBSERVATION_TIMING]),
        ...(probe === undefined ? [] : [probe.assumedIdentity]),
      ],
      parameters:
        probe === undefined
          ? {}
          : { ...observed, provider_identity: "assumed" },
      observed: observed !== undefined,
    });
    const refuseIfRequired = (
      reason: string,
      observed?: Readonly<Record<string, JsonValue>>,
    ): Result<undefined, AnalysisError> => {
      const refusal = probe?.requiresIdentification?.(profile.arguments);
      if (refusal === undefined) return ok(undefined);
      return err(
        new AnalysisCapabilityUnavailableError(
          profile.identity.id,
          operation,
          `the executable identity could not be established (${reason}): ${refusal.reason}`,
          {
            retry: "change_first",
            userMessage: refusal.userMessage,
            remediationAction: refusal.remediationAction,
            diagnostics: observed ?? {},
          },
        ),
      );
    };
    if (probe === undefined)
      return ok(unidentified("no reliable identity probe was performed"));
    const lookup = await this.#lookup(
      profile.executable,
      () => process.cwd(),
      environment,
      { signal, timeoutMs: Math.max(remainingMs(), 1) },
    );
    if (lookup.status === "interrupted") {
      const diagnostics = {
        phase: "executable_lookup",
        executable_lookup_candidate: lookup.candidate,
      };
      return err(
        lookup.by === "cancellation"
          ? cancelledBy(operation, carriedReason(signal?.reason), {
              diagnostics,
            })
          : new AnalysisTimeoutError(operation, timeoutMs, {
              diagnostics,
              ...reverseCommandTimeoutGuidance(
                profile.repair.provider,
                timeoutMs,
              ),
            }),
      );
    }
    if (lookup.status === "invalid-search-extension")
      return ok(
        unidentified(
          `its lookup could not use PATHEXT entry ${JSON.stringify(lookup.extension)}`,
        ),
      );
    if (lookup.status === "denied") {
      const refused = refuseIfRequired(
        `the executable could not be inspected (${lookup.code})`,
        { provider_executable_path: lookup.path },
      );
      if (!refused.ok) return refused;
      return ok(
        unidentified(
          `the executable could not be inspected (${lookup.code})`,
          lookup.path,
          { provider_executable_path: lookup.path },
        ),
      );
    }
    if (lookup.status !== "found") {
      const missing = lookup.status === "missing" ? lookup : undefined;
      const stopped = missing?.stoppedAt;
      const denied = missing?.deniedAt;
      const cwdCode =
        lookup.status === "no-working-directory"
          ? commandFailureCode(lookup.cause)
          : undefined;
      const observed = {
        ...(lookup.status === "no-working-directory"
          ? {
              executable_lookup_outcome: lookup.status,
              ...(cwdCode === undefined
                ? {}
                : { executable_lookup_code: String(cwdCode) }),
            }
          : {}),
        ...(missing?.selectedPath === undefined
          ? {}
          : { provider_executable_path: missing.selectedPath }),
        ...(denied === undefined
          ? {}
          : {
              executable_lookup_denied_candidate: denied.candidate,
              executable_lookup_denied_reason: denied.reason,
            }),
        ...(stopped === undefined
          ? {}
          : {
              executable_lookup_candidate: stopped.candidate,
              ...(stopped.code === undefined
                ? {}
                : { executable_lookup_code: stopped.code }),
            }),
      };
      const refused = refuseIfRequired(
        lookup.status === "no-working-directory"
          ? "the executable lookup needed the working directory, which could not be read"
          : stopped === undefined
            ? "the executable could not be located"
            : `the executable lookup stopped at ${stopped.candidate}`,
        Object.keys(observed).length === 0 ? undefined : observed,
      );
      if (!refused.ok) return refused;
      return ok(
        unidentified(
          lookup.status === "no-working-directory"
            ? "the executable could not be located: its lookup needed the working directory, which could not be read"
            : stopped === undefined
              ? denied === undefined
                ? "the executable could not be located"
                : `the executable could not be located; a launch by name is denied (EACCES) at ${denied.candidate}, ${denied.reason === "permission" ? "which lacks execute permission or is under a directory that cannot be searched" : "which is not a regular file"}`
              : `the executable lookup stopped at ${stopped.candidate}${stopped.code === undefined ? "" : ` (${stopped.code})`}, where at least one native search stops, so the host's own search decides what runs`,
          profile.executable,
          Object.keys(observed).length === 0 ? undefined : observed,
        ),
      );
    }
    let sha256: string;
    try {
      sha256 = await hash(lookup.path);
    } catch (cause) {
      const code = commandFailureCode(cause);
      const diagnostics = {
        phase: "executable_digest",
        provider_executable_path: lookup.path,
      };
      if (preflightCancelled(signal, cause, code))
        return err(
          cancelledBy(
            operation,
            carriedReason(callerCancellationCause(signal, cause)),
            { diagnostics },
          ),
        );
      if (code === "ETIMEDOUT")
        return err(
          new AnalysisTimeoutError(operation, timeoutMs, {
            cause,
            diagnostics,
            ...reverseCommandTimeoutGuidance(
              profile.repair.provider,
              timeoutMs,
            ),
          }),
        );
      const refused = refuseIfRequired(
        `the executable could not be read${code === undefined ? "" : ` (${String(code)})`}`,
        { provider_executable_path: lookup.path },
      );
      if (!refused.ok) return refused;
      return ok(
        unidentified(
          `the executable could not be read${code === undefined ? "" : ` (${String(code)})`}`,
          lookup.path,
          { provider_executable_path: lookup.path },
        ),
      );
    }
    const parameters = {
      provider_executable_path: lookup.path,
      provider_executable_sha256: sha256,
    };
    if (remainingMs() <= 0)
      return err(
        new AnalysisTimeoutError(operation, timeoutMs, {
          ...reverseCommandTimeoutGuidance(profile.repair.provider, timeoutMs),
        }),
      );
    const outcome = await this.#runVersionProbe(
      operation,
      profile.identity.id,
      profile.repair,
      lookup.path,
      probe,
      profile.arguments,
      environment,
      signal,
      Math.max(remainingMs(), 1),
      timeoutMs,
      VERSION_PROBE_CAPTURE_BYTES,
    );
    if (!outcome.ok) return err(outcome.error.retainDiagnostics(parameters));
    const completed = outcome.value;
    if (completed.status === "not-started") {
      const refused = refuseIfRequired(
        `${lookup.path} did not start (${completed.code})`,
        {
          executable_lookup_candidate: lookup.path,
          executable_lookup_code: completed.code,
          ...(lookup.selectedPath === undefined
            ? {}
            : { executable_lookup_candidate_sha256: sha256 }),
        },
      );
      if (!refused.ok) return refused;
      return ok(
        lookup.selectedPath === undefined
          ? unidentified(
              `${lookup.path}, which the lookup found, did not start (${completed.code}), as when a script's interpreter is missing or not executable; the command runs \`${profile.executable}\` as selected, so the host decides what runs`,
              profile.executable,
              {
                executable_lookup_candidate: lookup.path,
                executable_lookup_code: completed.code,
                executable_lookup_candidate_sha256: sha256,
              },
            )
          : unidentified(
              `${lookup.path} did not start (${completed.code}), as when a script's interpreter is missing or not executable`,
              lookup.path,
              parameters,
            ),
      );
    }
    if (completed.status !== "read" && completed.status !== "unrecognized") {
      if (completed.status === "timed-out") {
        const probeDetail = `its version probe (${probe.arguments.join(" ")}) timed out`;
        const refused = refuseIfRequired(probeDetail, {
          ...parameters,
          provider_version_probe: completed.diagnostics,
        });
        if (!refused.ok)
          return err(
            new AnalysisTimeoutError(operation, timeoutMs, {
              cause: refused.error,
              diagnostics: {
                ...parameters,
                provider_version_probe: completed.diagnostics,
              },
              ...reverseCommandTimeoutGuidance(
                profile.repair.provider,
                timeoutMs,
              ),
            }),
          );
        return ok(
          unidentified(probeDetail, lookup.path, {
            ...parameters,
            provider_version_probe: completed.diagnostics,
          }),
        );
      }
      const probeCode = completed.diagnostics.error_code;
      if (
        completed.status === "failed" &&
        typeof probeCode === "string" &&
        ["EAGAIN", "EMFILE", "ENFILE", "ENOMEM"].includes(probeCode)
      )
        return err(
          occupiedHostCapacityConstraint(
            operation,
            `The ${profile.identity.id} version probe could not start (${probeCode}); the host lacked capacity to launch it.`,
            {
              ...parameters,
              provider_version_probe: completed.diagnostics,
              error_code: probeCode,
            },
            {
              remediationAction:
                "Retry the request; the host's process and file capacity freed as other work finished. Running fewer reverse-engineering operations at once avoids a repeat. No restart is required.",
            },
          ),
        );
      const refused = refuseIfRequired(
        `its version probe (${probe.arguments.join(" ")}) ${VERSION_PROBE_FAILURE_REASONS[completed.status]}`,
        { ...parameters, provider_version_probe: completed.diagnostics },
      );
      if (!refused.ok) return refused;
      return ok(
        unidentified(
          `its version probe (${probe.arguments.join(" ")}) ${VERSION_PROBE_FAILURE_REASONS[completed.status]}`,
          lookup.path,
          { ...parameters, provider_version_probe: completed.diagnostics },
        ),
      );
    }
    const banner = `its ${probe.arguments.join(" ")} banner`;
    const bannerParameters = {
      ...parameters,
      provider_version_banner: completed.banner,
      provider_version_banner_truncated: completed.bannerTruncated,
    };
    if (completed.status === "unrecognized") {
      const refusal = probe.requiresIdentification?.(profile.arguments);
      if (refusal !== undefined)
        return err(
          new AnalysisCapabilityUnavailableError(
            profile.identity.id,
            operation,
            `${banner} did not identify the tool: ${refusal.reason}`,
            {
              retry: "change_first",
              userMessage: refusal.userMessage,
              remediationAction: refusal.remediationAction,
              diagnostics: {
                ...bannerParameters,
                provider_version_probe: completed.diagnostics,
              },
            },
          ),
        );
      return ok(
        unidentified(`${banner} did not identify the tool`, lookup.path, {
          ...bannerParameters,
          provider_version_probe: completed.diagnostics,
        }),
      );
    }
    const { identification } = completed;
    return ok({
      executable: lookup.path,
      arguments: identification.arguments ?? profile.arguments,
      identity: identification.identity,
      limitations: [
        `The executable version comes from ${banner}; supported formats remain unknown.`,
        EXECUTABLE_OBSERVATION_TIMING,
        ...identification.limitations,
      ],
      parameters: { ...bannerParameters, provider_identity: "banner" },
      observed: true,
    });
  }

  async #runVersionProbe(
    operation: ReverseEngineeringOperation,
    providerId: string,
    repair: ReverseEngineeringCommandRepair,
    executable: string,
    probe: NonNullable<ReverseEngineeringProviderCommand["versionProbe"]>,
    commandArguments: readonly string[],
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    configuredTimeoutMs: number,
    outputBudgetBytes: number,
  ): Promise<Result<VersionProbeOutcome, AnalysisError>> {
    try {
      const output = await this.#run(executable, probe.arguments, {
        env: environment,
        signal,
        timeout: timeoutMs,
        maxBuffer: outputBudgetBytes,
      });
      if (
        output.stdoutInvalidUtf8 === true ||
        output.stderrInvalidUtf8 === true
      )
        return ok({
          status: "undecodable",
          diagnostics: versionProbeDiagnostics(0, output),
        });
      const line = output.stdout.split(/\r?\n/u, 1)[0] ?? "";
      const banner = utf8HeadExcerpt(line, VERSION_PROBE_TEXT_BYTES);
      const identification =
        banner.truncated || output.outputTruncated === true
          ? undefined
          : probe.identify(line.trim(), commandArguments);
      return ok(
        identification === undefined
          ? {
              status: "unrecognized",
              banner: banner.text,
              bannerTruncated: banner.truncated,
              diagnostics: versionProbeDiagnostics(0, output),
            }
          : {
              status: "read",
              identification,
              banner: banner.text,
              bannerTruncated: banner.truncated,
            },
      );
    } catch (cause) {
      const capture = execFileOutputFailure(cause);
      const code = capture?.code ?? commandFailureCode(cause);
      const cleanupOwner =
        cause instanceof OwnedOutputFailure ? cause.cleanupOwner : undefined;
      const preparation = ownershipPreparationFailure(cause);
      const capacity = preparationHostCapacityFailure(
        cause instanceof OwnedOutputFailure ? cause.cause : cause,
      );
      const preparationFailure =
        preparation === undefined
          ? undefined
          : capacity === undefined
            ? ownershipPreparationError(
                preparation,
                code,
                operation,
                configuredTimeoutMs,
                repair,
              )
            : classifyLaunchFailure(capacity, {
                providerId,
                operation,
                command: executable,
                selection: repair.setting,
                details: { cause, ...ownedCleanupOptions(cause) },
              });
      if (preparation !== undefined && preparationFailure !== undefined)
        return err(
          this.#registerCleanupFailure(
            retainProcessInspectionCleanup(
              preparation.inspection,
              preparationFailure,
              this.#inspectionResources,
              operation,
            ),
            cleanupOwner,
          ),
        );
      const probeOutput = {
        diagnostics: {
          phase: "version_probe",
          arguments: [...probe.arguments],
        },
        ...(capture === undefined
          ? {}
          : { capturedOutput: execFileFailureCapturedOutput(capture) }),
        ...ownedCleanupOptions(cause),
      };
      if (commandCancelled(signal, cause, code ?? undefined))
        return err(
          this.#registerCleanupFailure(
            cancelledBy(
              operation,
              carriedReason(callerCancellationCause(signal, cause)),
              probeOutput,
            ),
            cleanupOwner,
          ),
        );
      if (cause instanceof OwnedOutputFailure && cause.cleanup !== undefined)
        return err(
          this.#registerCleanupFailure(
            code === "ETIMEDOUT"
              ? new AnalysisTimeoutError(operation, configuredTimeoutMs, {
                  cause,
                  ...probeOutput,
                  ...reverseCommandTimeoutGuidance(
                    repair.provider,
                    configuredTimeoutMs,
                  ),
                })
              : new AnalysisOutputError(
                  operation,
                  "The provider version probe's process cleanup remains incomplete.",
                  { cause, ...probeOutput },
                ),
            cleanupOwner,
          ),
        );
      if (
        typeof code === "string" &&
        (searchMovesPast(code) || searchesDiffer(code))
      )
        return ok({ status: "not-started", code });
      return ok({
        status: code === "ETIMEDOUT" ? "timed-out" : "failed",
        diagnostics: versionProbeDiagnostics(code, capture),
      });
    }
  }

  #retainCleanupOwner(
    owner: RetainedCleanupOwner,
    cleanup: AnalysisCleanupObservation,
  ): void {
    this.#pendingCleanup.set(owner, {
      observation: cleanup,
      release:
        this.#pendingCleanup.get(owner)?.release ??
        new AnalysisCleanupRelease(),
    });
  }

  #registerCleanupFailure(
    failure: AnalysisError,
    cleanupOwner: RetainedCleanupOwner | undefined,
  ): AnalysisError {
    if (cleanupOwner !== undefined && failure.cleanupIncomplete)
      this.#pendingCleanup.get(cleanupOwner)?.release.bind(failure);
    return failure;
  }
}

interface ProviderIdentification {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly identity: Evidence["provider"];
  readonly limitations: readonly string[];
  readonly parameters: Readonly<Record<string, JsonValue>>;
  readonly observed: boolean;
}

type VersionProbeOutcome =
  | {
      readonly status: "read";
      readonly identification: ProviderToolIdentification;
      readonly banner: string;
      readonly bannerTruncated: boolean;
    }
  | {
      readonly status: "unrecognized";
      readonly banner: string;
      readonly bannerTruncated: boolean;
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    }
  | {
      readonly status: "failed" | "timed-out" | "undecodable";
      readonly diagnostics: Readonly<Record<string, JsonValue>>;
    }
  | { readonly status: "not-started"; readonly code: string };

export const EXECUTABLE_OBSERVATION_TIMING =
  "The executable's SHA-256, and any -v banner, were read before the command launched, so they do not prove the bytes or the version that ran.";

export const VERSION_PROBE_FAILURE_REASONS = {
  failed: "did not complete successfully",
  "timed-out": "reached the command deadline",
  undecodable: "printed output that is not valid UTF-8",
} as const satisfies Record<
  Exclude<
    VersionProbeOutcome["status"],
    "read" | "unrecognized" | "not-started"
  >,
  string
>;

const VERSION_PROBE_TEXT_BYTES = VERSION_BANNER_TEXT_BYTES;

const VERSION_PROBE_CAPTURE_BYTES = 64 * 1024;

const versionProbeDiagnostics = (
  code: string | number | null | undefined,
  output:
    | {
        readonly stdout: string;
        readonly stderr: string;
        readonly signal?: string | null;
        readonly killed?: boolean;
        readonly outputTruncated?: boolean;
        readonly collectionFailure?: boolean;
        readonly stdoutInvalidUtf8?: boolean;
        readonly stderrInvalidUtf8?: boolean;
      }
    | undefined,
): Readonly<Record<string, JsonValue>> => {
  const stdout = utf8HeadExcerpt(
    output?.stdout ?? "",
    VERSION_PROBE_TEXT_BYTES,
  );
  const stderr = utf8HeadExcerpt(
    output?.stderr ?? "",
    VERSION_PROBE_TEXT_BYTES,
  );
  return {
    exit_code:
      output?.collectionFailure !== true && typeof code === "number"
        ? code
        : null,
    signal: output?.signal ?? null,
    error_code: typeof code === "string" ? code : null,
    stdout: stdout.text,
    stderr: stderr.text,
    output_truncated:
      output?.outputTruncated === true || stdout.truncated || stderr.truncated,
    completion_status:
      output?.collectionFailure !== true &&
      output?.killed !== true &&
      (output?.signal ?? null) === null &&
      typeof code === "number"
        ? "complete"
        : "unknown",
    stdout_invalid_utf8: output?.stdoutInvalidUtf8 === true,
    stderr_invalid_utf8: output?.stderrInvalidUtf8 === true,
  };
};

type RetainedCleanupOwner = Pick<ProviderProcessSupervisor, "stop">;

type ProbeRetention =
  | {
      readonly owner: RetainedCleanupOwner;
      readonly reason: string;
      readonly resources: readonly string[];
      readonly preparation: OwnershipPreparationFailure | undefined;
      readonly terminated:
        | "cancelled"
        | "timeout"
        | "output-limit"
        | "process"
        | undefined;
    }
  | {
      readonly owner: undefined;
      readonly reason: undefined;
      readonly resources: undefined;
      readonly preparation: OwnershipPreparationFailure;
      readonly terminated: undefined;
    };

interface OwnedOutputFailureOptions {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | string | null;
  readonly signal: string | null;
  readonly outputTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly capabilityError?: AnalysisCapabilityUnavailableError;
  readonly collectionFailure?: boolean;
  readonly cleanup?: AnalysisCleanupObservation;
  readonly cleanupOwner?: RetainedCleanupOwner;
  readonly cause?: unknown;
  readonly launchFailure?: boolean;
}

class OwnedOutputFailure extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number | string | null;
  readonly signal: string | null;
  readonly outputTruncated: boolean;
  readonly stdoutInvalidUtf8: boolean;
  readonly stderrInvalidUtf8: boolean;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
  readonly capabilityError: AnalysisCapabilityUnavailableError | undefined;
  readonly collectionFailure: boolean;
  readonly cleanup: AnalysisCleanupObservation | undefined;
  readonly cleanupOwner: RetainedCleanupOwner | undefined;
  readonly launchFailure: boolean;

  constructor(options: OwnedOutputFailureOptions) {
    super("Owned provider command did not produce a complete result.", {
      cause: options.cause,
    });
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.code = options.code;
    this.signal = options.signal;
    this.outputTruncated = options.outputTruncated;
    this.stdoutInvalidUtf8 = options.stdoutInvalidUtf8;
    this.stderrInvalidUtf8 = options.stderrInvalidUtf8;
    this.stdoutBytes = options.stdoutBytes;
    this.stderrBytes = options.stderrBytes;
    this.capabilityError = options.capabilityError;
    this.collectionFailure = options.collectionFailure ?? false;
    this.cleanup = options.cleanup;
    this.cleanupOwner = options.cleanupOwner;
    this.launchFailure = options.launchFailure ?? false;
  }
}

const runOwnedCommandOutput =
  (
    runOwned: typeof runOwnedCommand,
    onCleanupOwner: (
      owner: RetainedCleanupOwner,
      cleanup: AnalysisCleanupObservation,
    ) => void,
  ): ReverseEngineeringCommandRunner =>
  async (command, args, options) => {
    const spawnEnv = { ...options.env };
    try {
      const snapshot = await runOwned(
        {
          command,
          arguments: [...args],
          runId: randomUUID(),
          expectedCommand: null,
          env: spawnEnv,
          hostEnvironment: {},
          sweepTokenOwnedProcesses: true,
        },
        {
          timeoutMs: options.timeout,
          diagnosticBytes: options.maxBuffer,
          acceptNonZeroExit: true,
        },
        { signal: options.signal },
      );
      const captured = capturedProviderOutput(snapshot);
      const output = {
        stdout: captured.stdout,
        stderr: captured.stderr,
        outputTruncated: captured.truncated,
        stdoutInvalidUtf8: snapshot.stdout.invalidUtf8 === true,
        stderrInvalidUtf8: snapshot.stderr.invalidUtf8 === true,
        stdoutBytes: snapshot.stdout.bytes,
        stderrBytes: snapshot.stderr.bytes,
      };
      if (signalled(snapshot))
        throw new OwnedOutputFailure({
          ...output,
          code: captured.exit_code ?? null,
          signal: snapshot.signal,
        });
      if (snapshot.exitCode !== 0)
        throw new OwnedOutputFailure({
          ...output,
          code: captured.exit_code ?? null,
          signal: null,
        });
      return output;
    } catch (cause) {
      if (!(cause instanceof OwnedCommandFailure)) throw cause;
      if (cause.cleanupOwner !== undefined && cause.cleanupFailure !== null)
        onCleanupOwner(cause.cleanupOwner, {
          reason: cause.cleanupFailure,
          resources: cause.resources,
        });
      const snapshot = cause.snapshot;
      const launchErrorCode =
        cause.cause instanceof Error
          ? Reflect.get(cause.cause, "code")
          : undefined;
      const code =
        cause.reason === "cancelled"
          ? "ABORT_ERR"
          : cause.reason === "timeout"
            ? "ETIMEDOUT"
            : cause.reason === "output-limit"
              ? "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
              : snapshot === null
                ? typeof launchErrorCode === "string"
                  ? launchErrorCode
                  : "ERR_PROVIDER_LAUNCH"
                : (snapshot.exitCode ?? null);
      throw new OwnedOutputFailure({
        stdout: snapshot?.stdout.text ?? "",
        stderr: snapshot?.stderr.text ?? "",
        code,
        launchFailure: cause.reason === "process" && snapshot === null,
        signal: snapshot?.signal ?? null,
        outputTruncated: snapshot?.diagnosticTruncated === true,
        stdoutInvalidUtf8: snapshot?.stdout.invalidUtf8 === true,
        stderrInvalidUtf8: snapshot?.stderr.invalidUtf8 === true,
        stdoutBytes: snapshot?.stdout.bytes ?? 0,
        stderrBytes: snapshot?.stderr.bytes ?? 0,
        ...(cause.cause instanceof AnalysisCapabilityUnavailableError
          ? { capabilityError: cause.cause }
          : {}),
        ...(cause.collectionFailure ? { collectionFailure: true } : {}),
        ...(cause.cleanupFailure === null
          ? {}
          : {
              cleanup: {
                reason: cause.cleanupFailure,
                resources: cause.resources,
              },
            }),
        ...(cause.cleanupOwner === undefined
          ? {}
          : { cleanupOwner: cause.cleanupOwner }),
        cause,
      });
    }
  };

const ownedCleanupOptions = (
  cause: unknown,
): { readonly cleanup?: AnalysisCleanupObservation } =>
  cause instanceof OwnedOutputFailure && cause.cleanup !== undefined
    ? { cleanup: cause.cleanup }
    : {};

const runtimeControlPreparationError = (
  cause: unknown,
): RuntimeControlUnavailableError | undefined => {
  if (cause instanceof RuntimeControlUnavailableError) return cause;
  if (cause instanceof OwnedOutputFailure)
    return runtimeControlPreparationError(cause.cause);
  if (cause instanceof OwnedCommandFailure && cause.reason === "process")
    return runtimeControlPreparationError(cause.cause);
  return windowsNativeSpawnControlError(cause);
};

interface OwnershipPreparationFailure {
  readonly inspection: ProcessInspectionFailure;
  readonly cause: Error;
  readonly ownedCause: Error;
}

const ownershipPreparationFailure = (
  cause: unknown,
): OwnershipPreparationFailure | undefined => {
  const ownedCause = cause instanceof OwnedOutputFailure ? cause.cause : cause;
  const inspection = processInspectionFailure(ownedCause);
  return inspection === undefined ||
    !(cause instanceof Error) ||
    !(ownedCause instanceof Error)
    ? undefined
    : { inspection, cause, ownedCause };
};

const ownershipPreparationError = (
  { inspection, cause, ownedCause }: OwnershipPreparationFailure,
  code: string | number | null | undefined,
  operation: ReverseEngineeringOperation,
  timeoutMs: number,
  repair: ReverseEngineeringCommandRepair,
): AnalysisError | undefined => {
  const { provider, setting } = repair;
  if (!(inspection instanceof DarwinProcessOwnershipInspectionError)) {
    const cancellation = processInspectionCancellationError(
      ownedCause,
      operation,
    );
    return ownedCause instanceof OwnedCommandFailure &&
      ownedCause.reason === "timeout"
      ? new AnalysisTimeoutError(operation, timeoutMs, {
          cause: ownedCause,
          ...reverseCommandTimeoutGuidance(provider, timeoutMs),
        })
      : inspection instanceof ProcessOwnershipInspectionCancelled ||
          (inspection instanceof ProcessOwnershipIdentityBatchFailure &&
            inspection.origin === "cancelled")
        ? cancellation
        : new ProviderAdapterError("process-ownership", operation, {
            cause: inspection,
            diagnostics: { stage: "ownership_preparation" },
          });
  }
  if (code === "ETIMEDOUT")
    return new AnalysisTimeoutError(operation, timeoutMs, {
      cause,
      ...reverseCommandTimeoutGuidance(provider, timeoutMs),
      ...(inspection.capturedOutput === undefined
        ? {}
        : { capturedOutput: inspection.capturedOutput }),
    });
  if (inspection.cancellation !== undefined)
    return cancelledBy(
      operation,
      carriedReason(inspection.cancellation?.reason),
    );
  return new AnalysisCapabilityUnavailableError(
    "process-ownership",
    "prepare_owned_process",
    `Darwin process ownership inspection could not be prepared: ${inspection.message}`,
    {
      cause,
      userMessage: inspection.message,
      remediationAction: `${DARWIN_PROCESS_OWNERSHIP_REMEDIATION} ${setting} does not need to change.`,
      diagnostics: {
        boundary: "process-ownership",
        stage: "ownership_preparation",
        ...(inspection.compilerOutcome === undefined
          ? {}
          : {
              compiler_outcome: jsonValueSchema.parse(
                inspection.compilerOutcome,
              ),
            }),
      },
      ...(inspection.capturedOutput === undefined
        ? {}
        : { capturedOutput: inspection.capturedOutput }),
    },
  );
};

const reverseCommandTimeoutGuidance = (provider: string, timeoutMs: number) =>
  nativeDeadlineRecovery({
    timeoutMs,
    parameter: "command_timeout_ms",
    defaultMs: DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
    phase: `${provider} command deadline`,
    unchanged: `No restart is required. The combined output allowance is separately selected by max_output_bytes (default ${String(DEFAULT_REVERSE_COMMAND_OUTPUT_BYTES)} bytes).`,
    detail:
      " It covers target preflight, executable identification and the one-shot command (deadlineExpired); it is not a Ghidra or Hopper startup deadline or a debugger session deadline.",
  });

export const postRunArtifactDigestDeadline = (
  provider: string,
  timeoutMs: number,
): string =>
  `The post-run artifact digest is unknown because hashing the artifact after the provider call reached the ${String(timeoutMs)} ms command_timeout_ms deadline (ETIMEDOUT), for example at a read or close that a stalled mount holds; artifact changes during the command remain unquantified. ${reverseCommandTimeoutGuidance(provider, timeoutMs).remediationAction}`;

export const POST_RUN_ARTIFACT_UNREADABLE =
  "The post-run artifact digest is unknown because the artifact could not be read after the provider call.";

export interface FileDigestBounds {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stat?: (path: string) => Promise<Stats>;
  readonly open?: (path: string) => ReturnType<typeof createReadStream>;
}

export const digestFile = async (
  path: string,
  bounds: FileDigestBounds = {},
): Promise<string> => {
  const {
    signal,
    timeoutMs = DEFAULT_REVERSE_COMMAND_TIMEOUT_MS,
    stat = statPath,
    open = createReadStream,
  } = bounds;
  const deadline = fileDeadline(signal, timeoutMs);
  try {
    const info = digestStep(await deadline.run(() => stat(path)), signal);
    if (!info.isFile())
      throw Object.assign(
        new Error("Artifact digest requires a regular file"),
        { code: "EINVAL" },
      );
    let stream: ReturnType<typeof open> | undefined;
    const read = await deadline.run(() => readDigest((stream = open(path))));
    if (read.status === "interrupted") stream?.destroy();
    return digestStep(read, signal);
  } finally {
    deadline.release();
  }
};

const readDigest = (
  stream: ReturnType<typeof createReadStream>,
): Promise<string> =>
  new Promise<string>((resolveDigest, rejectDigest) => {
    const hash = createHash("sha256");
    let digest: string | undefined;
    stream.on("data", (chunk: Buffer | string) => hash.update(chunk));
    stream.once("end", () => {
      digest = hash.digest("hex");
    });
    stream.once("error", rejectDigest);
    stream.once("close", () => {
      if (digest !== undefined) resolveDigest(digest);
      else
        rejectDigest(
          Object.assign(new Error("Artifact stream closed before its end"), {
            code: "ERR_STREAM_PREMATURE_CLOSE",
          }),
        );
    });
  });

const digestStep = <Value>(
  outcome: FileStepOutcome<Value>,
  signal: AbortSignal | undefined,
): Value => {
  if (outcome.status === "fulfilled") return outcome.value;
  if (outcome.status === "rejected") throw outcome.cause;
  if (outcome.by === "cancellation")
    throw cancelledBy("artifact_digest", carriedReason(signal?.reason));
  throw Object.assign(new Error("Artifact digest timed out"), {
    code: "ETIMEDOUT",
  });
};

const PHYSICAL_FAILURE_CODES = new Set([
  "EACCES",
  "EPERM",
  "ETIMEDOUT",
  "ENOENT",
  "ENOTDIR",
  "EINVAL",
  "ELOOP",
  "ENAMETOOLONG",
  "E2BIG",
  "EBUSY",
  "ERR_PROVIDER_LAUNCH",
]);

const preflightCancelled = (
  signal: AbortSignal | undefined,
  cause: unknown,
  code: string | number | undefined,
): boolean => {
  if (cause instanceof AnalysisCancelledError) return true;
  if (signal?.aborted !== true) return false;
  if (cause === signal.reason) return true;
  return typeof code !== "string" || !PHYSICAL_FAILURE_CODES.has(code);
};

const commandCancelled = (
  signal: AbortSignal | undefined,
  cause: unknown,
  code: string | number | undefined,
): boolean => {
  if (
    cause instanceof OwnedOutputFailure &&
    cause.cause instanceof OwnedCommandFailure
  )
    return cause.cause.reason === "cancelled";
  return preflightCancelled(signal, cause, code);
};

const callerCancellationCause = (
  signal: AbortSignal | undefined,
  cause: unknown,
): unknown => (signal?.aborted === true ? signal.reason : cause);

const commandFailureCode = (cause: unknown): string | number | undefined => {
  if (typeof cause !== "object" || cause === null) return undefined;
  const code: unknown = Reflect.get(cause, "code");
  return typeof code === "string" || typeof code === "number"
    ? code
    : undefined;
};
