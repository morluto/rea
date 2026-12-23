import { RetryableClose } from "../kernel/RetryableClose.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import {
  capturedProviderOutput,
  providerResultDiagnostics,
} from "../process/capturedProviderOutput.js";
import { EvmAdmissionError } from "./EvmAdmissionError.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import type { ProviderRejectionCode } from "../domain/providerSelection.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { safeParseUtf8Json } from "../domain/safeJson.js";
import { randomUUID } from "node:crypto";
import { access, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { z } from "zod";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import {
  createAnalysisExecution,
  type ExecutionOptions,
  type ProviderAvailability,
} from "../ports/AnalysisProvider.js";
import type {
  EvmInterfaceExecution,
  EvmInterfacePort,
} from "../ports/evm/EvmInterfacePort.js";
import {
  completedStableArtifact,
  readStableArtifact,
  ArtifactResourceScope,
  ArtifactReaderFailure,
  artifactFileCancellationError,
  bindArtifactFileCleanup,
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import {
  OwnedCommandFailure,
  ownedCommandResources,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import {
  type AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisTargetFailureError,
  AnalysisOutputError,
  cancelledBy,
  type AbortedSignal,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import { isAbortOf } from "../process/SignalAbort.js";
import {
  projectAnalysisError,
  projectAnalysisErrorWithoutCapturedOutput,
} from "../domain/analysisErrorProjection.js";
import { evmInterfaceEvidence } from "../domain/evm/evmInterfaceEvidence.js";
import {
  DEFAULT_EVM_TIMEOUT_MS,
  selectedEvmProducerLimits,
  type InspectEvmInterfaceInput,
  evmInterfaceSchema,
  evmCompilerSelection,
  evmProducerLimitRecovery,
} from "../domain/evm/evmInterface.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import type { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import {
  describeLinuxResourceLimitsFailure,
  readLinuxResourceLimits,
  type LinuxResourceLimits,
} from "../process/LinuxResourceLimits.js";
import {
  evmFailureDialect,
  compilerJsonLimitRefusal,
  evmReplyBudgetFailure,
  type EvmFileSizeFailureEvidence,
} from "./EvmoleFailures.js";
import { projectEvmoleFunctions } from "./EvmoleInterfaceAdapter.js";
import {
  EVM_WORKER_HEAP_MIB,
  EVM_FILE_SIZE_FAILURE_EXIT,
} from "./EvmoleRelease.js";
import {
  MAX_EVM_WORKER_REQUEST_BYTES,
  evmWorkerReplySchema,
} from "./EvmInterfaceWorkerContract.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import { SOLC_JSON_LIMITS } from "../domain/evm/solcCompilerJson.js";
import {
  compilerDiagnosticsBindCarrier,
  compilerIdentityBytes,
} from "../domain/evm/solcArtifact.js";
import { EVMOLE_PROVIDER_IDENTITY } from "./EvmoleProviderIdentity.js";
import { decodeEvmBytecodeCarrier } from "./EvmBytecodeCarrier.js";
import { assertArtifactCommandPath } from "../process/ArtifactCommandPath.js";
import { classifyLaunchFailure } from "../process/classifyProviderOutcome.js";
import {
  admitLinuxLimiter,
  LIMITER_PROBE_LIMITS,
  readLimiterProbeOutput,
} from "../process/LinuxLimiterAdmission.js";
import { launcherFailureOf } from "../process/launchFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const OPERATION = "inspect_evm_interface";

const abortedFailure = (
  signal: AbortedSignal,
  retainedOutput: AnalysisCapturedOutput | undefined,
): AnalysisCancelledError =>
  cancelledBy(
    OPERATION,
    signal,
    retainedOutput === undefined ? {} : { capturedOutput: retainedOutput },
  );
const HOST_REQUIREMENT =
  "Initial real-verified offline EVM interface profile supports Linux x64 only.";
const HOST_REMEDIATION =
  "Run inspect_evm_interface on a Linux x64 host with caller-supplied util-linux prlimit (/usr/bin/prlimit or REA_EVM_PRLIMIT_COMMAND); no setting enables it on this host.";

export const evmHostSupported = (
  platform: NodeJS.Platform,
  arch: string,
): boolean => platform === "linux" && arch === "x64";
const EVM_PRLIMIT_COMMAND_DEFAULT = "/usr/bin/prlimit";

interface EvmLimiterProbeFileSystem {
  access(path: string, mode: number): Promise<void>;
  stat(path: string): Promise<{ isFile(): boolean }>;
}

interface EvmLimiterProbeOptions {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly fs?: EvmLimiterProbeFileSystem;
  readonly signal?: AbortSignal;
}

type EvmLimiterSelection = {
  readonly path: string;
  readonly diagnostics: Readonly<Record<string, JsonValue>>;
};
type EvmLimiterUnavailable = EvmLimiterSelection & {
  readonly code: ProviderRejectionCode;
  readonly reason: string;
  readonly remediation: string;
  readonly cause: unknown;
};

const selectEvmLimiter = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  probes: {
    readonly platform: NodeJS.Platform;
    readonly arch: string;
    readonly fs?: EvmLimiterProbeFileSystem;
  },
  signal?: AbortSignal,
  operation = OPERATION,
): Promise<Result<EvmLimiterSelection, EvmLimiterUnavailable> | undefined> => {
  const throwIfAborted = (): void => {
    if (signal?.aborted) throw cancelledBy(operation, signal);
  };
  throwIfAborted();
  const { platform, arch } = probes;
  if (!evmHostSupported(platform, arch)) return undefined;

  const path =
    environment.REA_EVM_PRLIMIT_COMMAND ?? EVM_PRLIMIT_COMMAND_DEFAULT;
  const diagnostics = { limiter_path: path, platform, arch };
  try {
    if (!isAbsolute(path))
      throw new EvmAdmissionError("prlimit_not_absolute", {
        setting: "REA_EVM_PRLIMIT_COMMAND",
      });
    const fs = probes.fs ?? { access, stat };
    await fs.access(path, constants.X_OK);
    throwIfAborted();
    if (!(await fs.stat(path)).isFile())
      throw new EvmAdmissionError("prlimit_not_file");
    throwIfAborted();
    return ok({ path, diagnostics });
  } catch (cause: unknown) {
    throwIfAborted();
    if (cause instanceof EvmAdmissionError) {
      const reason = `Selected util-linux prlimit path ${path} ${cause.code === "prlimit_not_absolute" ? "is not an absolute executable regular file" : "is not an absolute executable regular file (not a regular file)"}.`;
      const remediation = `Set REA_EVM_PRLIMIT_COMMAND to an absolute executable regular file for caller-supplied util-linux prlimit (currently selected: ${path}).`;
      return err({
        path,
        code: "not_configured",
        diagnostics: {
          ...diagnostics,
          code: cause.code,
          ...cause.detail,
        },
        reason,
        remediation,
        cause,
      });
    }
    const systemCode = systemCodeFromError(cause);
    const permissionDenied = systemCode === "EACCES" || systemCode === "EPERM";
    const missing = systemCode === "ENOENT" || systemCode === "ENOTDIR";
    const recovery = permissionDenied
      ? `Grant execute permission and filesystem access to ${path}, or set REA_EVM_PRLIMIT_COMMAND to an accessible absolute executable regular file for caller-supplied util-linux prlimit.`
      : missing
        ? `Set REA_EVM_PRLIMIT_COMMAND to an existing absolute executable regular file for caller-supplied util-linux prlimit (${path} was not found).`
        : `Check ${path} and filesystem access, or set REA_EVM_PRLIMIT_COMMAND to an accessible absolute executable regular file for caller-supplied util-linux prlimit.`;
    const reason = `Offline EVM interface inspection requires caller-supplied util-linux prlimit: ${path}; ${errorMessage(cause)}.`;
    return err({
      path,
      code: missing ? "executable_missing" : "runtime_unavailable",
      diagnostics: {
        ...diagnostics,
        ...(systemCode === undefined ? {} : { system_code: systemCode }),
      },
      reason,
      remediation: recovery,
      cause,
    });
  }
};

export const evmLimiterAvailability = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  probes: EvmLimiterProbeOptions,
): Promise<ProviderAvailability | undefined> => {
  const selected = await selectEvmLimiter(
    environment,
    probes,
    probes.signal,
    "binary_session",
  );
  if (selected === undefined) return undefined;
  return selected.ok
    ? {
        status: "available",
        code: null,
        reason: null,
        diagnostics: selected.value.diagnostics,
      }
    : {
        status: "unavailable",
        code: selected.error.code,
        reason: selected.error.reason,
        remediation: selected.error.remediation,
        diagnostics: selected.error.diagnostics,
      };
};

const replySchema = evmWorkerReplySchema;
type Launcher = NonNullable<Parameters<typeof runOwnedCommand>[2]>["launcher"];
type EvmOutcome = Result<EvmInterfaceExecution, AnalysisError>;
type EvmRuntimeRoot = Pick<PrivateRuntimeRoot, "path" | "close">;
type PendingEvmCleanup = {
  readonly input: InspectEvmInterfaceInput;
  readonly result: EvmOutcome;
  readonly output: AnalysisCapturedOutput | undefined;
  root:
    | { readonly owner: EvmRuntimeRoot; readonly lease: AnalysisCleanupLease }
    | undefined;
  process: AnalysisCleanupLease | undefined;
};

const ownerCleanupMarker = (
  owners: readonly AnalysisCleanupLease[],
): ProviderCleanupError =>
  new ProviderCleanupError(
    EVMOLE_PROVIDER_IDENTITY.id,
    owners.flatMap((owner) => owner.cleanupResources ?? ["owned-EVM-resource"]),
    { reason: "Exact EVM cleanup owners have not confirmed release." },
    { operation: OPERATION },
  );

const bindEvmCleanupOwners = (
  failure: AnalysisError,
  owners: readonly AnalysisCleanupLease[],
  primary?: AnalysisError,
): void => {
  const marker = ownerCleanupMarker(owners);
  new AnalysisCleanupLeaseGroup(marker, owners);
  failure.bindCleanupDependencies([
    marker,
    ...(primary?.cleanupIncomplete === true ? [primary] : []),
  ]);
};

const retainedCleanupFailure = (cause: unknown): ProviderCleanupError => {
  if (cause instanceof ProviderCleanupError) return cause;
  if (cause instanceof ArtifactReaderFailure) {
    const observation = ArtifactReaderFailure.cleanupObservation(
      cause,
      "EVM artifact resources",
    );
    const failure = new ProviderCleanupError(
      EVMOLE_PROVIDER_IDENTITY.id,
      observation.resources.length === 0
        ? ["EVM artifact resources"]
        : observation.resources,
      { reason: observation.reason },
      { operation: OPERATION, cause },
    );
    bindArtifactFileCleanup(cause, failure);
    return failure;
  }
  return new ProviderCleanupError(
    EVMOLE_PROVIDER_IDENTITY.id,
    cause instanceof AnalysisError && cause.cleanupResources.length > 0
      ? cause.cleanupResources
      : ["EVM provider cleanup"],
    { reason: errorMessage(cause) },
    {
      operation: OPERATION,
      cause,
      ...(cause instanceof AnalysisError ? { cleanupPrimary: cause } : {}),
    },
  );
};

const inheritedLimitsDialect = {
  providerId: EVMOLE_PROVIDER_IDENTITY.id,
  operation: OPERATION,
  readCleanup: (read, primary) => {
    const cleanup = retainedCleanupFailure(read);
    return primary === undefined
      ? cleanup
      : analysisErrorWithCleanupDependencies(primary, cleanup, OPERATION);
  },
  unclassified: (failure, details) => {
    const reason = describeLinuxResourceLimitsFailure(failure);
    return new AnalysisCapabilityUnavailableError(
      EVMOLE_PROVIDER_IDENTITY.id,
      OPERATION,
      reason,
      { ...details, cause: failure, userMessage: reason },
    );
  },
} satisfies ProviderFailureDialect;

const compactErrorProjection = (error: AnalysisError) => {
  const projection = projectAnalysisError(error);
  if (error.capturedOutput === undefined) return projection;
  const details = { ...projection.details };
  delete details.captured_output;
  return { ...projection, details };
};

const evmCleanupFailure = (
  input: InspectEvmInterfaceInput,
  result: EvmOutcome,
  resources: readonly string[],
  reason: string,
  output?: AnalysisCapturedOutput,
  cause?: unknown,
): ProviderCleanupError => {
  const partialObservation = result.ok
    ? evmInterfaceEvidence(input, result.value)
    : result.error.partialObservation;
  const capturedOutput = result.ok
    ? output
    : (result.error.capturedOutput ?? output);
  return new ProviderCleanupError(
    EVMOLE_PROVIDER_IDENTITY.id,
    resources,
    {
      reason,
      previous_error: result.ok ? null : compactErrorProjection(result.error),
      ...(capturedOutput === undefined
        ? {}
        : { captured_output: { ...capturedOutput } }),
    },
    {
      operation: OPERATION,
      ...(result.ok ? {} : { cleanupPrimary: result.error }),
      ...(cause === undefined ? {} : { cause }),
      ...(partialObservation === undefined ? {} : { partialObservation }),
    },
  );
};

const evmReplyCompletionFailure = (
  cause: ArtifactReaderFailure,
  capturedOutput: AnalysisCapturedOutput,
): AnalysisError => {
  const cancellation =
    cause.reason === "cancelled"
      ? artifactFileCancellationError(OPERATION, cause, { capturedOutput })
      : undefined;
  if (cause.cleanup === undefined) {
    if (cancellation !== undefined) return cancellation;
    return new AnalysisOutputError(
      OPERATION,
      "Owned EVM reply finalization failed.",
      { cause, capturedOutput },
    );
  }
  const cleanup = new ProviderCleanupError(
    EVMOLE_PROVIDER_IDENTITY.id,
    cause.cleanup.resources,
    { phase: "reply_descriptor_close", reason: cause.cleanup.reason },
    { operation: OPERATION, cause, capturedOutput },
  );
  bindArtifactFileCleanup(cause, cleanup);
  return cancellation === undefined
    ? cleanup
    : analysisErrorWithCleanupDependencies(cancellation, cleanup, OPERATION);
};

export class EvmoleInterfaceProvider implements EvmInterfacePort {
  readonly #resources = new ArtifactResourceScope();
  #resourceScopeLease: AnalysisCleanupLease | undefined;
  #tail: Promise<void> = Promise.resolve();
  #closing = false;
  readonly #closeAttempt = new RetryableClose();
  #pendingCleanup: PendingEvmCleanup | undefined;

  #artifactScopeLease(): AnalysisCleanupLease {
    if (this.#resourceScopeLease !== undefined) return this.#resourceScopeLease;
    const provider = this;
    const owner = {
      close: () => provider.#resources.close(),
      get cleanupResources() {
        return provider.#resources.cleanupResources;
      },
    };
    this.#resourceScopeLease = AnalysisCleanupLease.forCloseOwner(
      owner,
      "EVM artifact resources",
    );
    return this.#resourceScopeLease;
  }

  constructor(
    readonly environment: Readonly<NodeJS.ProcessEnv> = process.env,
    readonly launcher?: Launcher,
    readonly createRuntime: () => Promise<
      Pick<PrivateRuntimeRoot, "path" | "close">
    > = () => PrivateRuntimeRoot.create({ prefix: "rea-evm-interface-" }),
    readonly host: HostPlatform = HOST_PLATFORM,
  ) {}

  inspect(
    input: InspectEvmInterfaceInput,
    options?: ExecutionOptions,
  ): Promise<Result<EvmInterfaceExecution, AnalysisError>> {
    if (this.#closing) return Promise.resolve(err(this.#closedError()));
    const operation = this.#tail.then(async () => {
      if (this.#closing) return err(this.#closedError());
      const environment = snapshotEnvironment(
        this.environment,
        this.host.platform,
      );
      try {
        return await this.#resources.run(() =>
          this.#inspect(input, environment, options),
        );
      } catch (cause: unknown) {
        const failure = classifyProviderFailure(
          cause,
          evmFailureDialect({
            phase: "artifact-read",
            path: input.path,
            limiter:
              environment.REA_EVM_PRLIMIT_COMMAND ??
              EVM_PRLIMIT_COMMAND_DEFAULT,
            timeoutMs: input.timeout_ms ?? DEFAULT_EVM_TIMEOUT_MS,
            producerLimits: selectedEvmProducerLimits(input.producer_limits),
          }),
        );
        return err(failure);
      }
    });
    this.#tail = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  async #inspect(
    input: InspectEvmInterfaceInput,
    environment: Readonly<NodeJS.ProcessEnv>,
    options?: ExecutionOptions,
  ): Promise<Result<EvmInterfaceExecution, AnalysisError>> {
    const { encoding } = input;
    const compilerSelection = evmCompilerSelection(input);
    const pending = await this.#retire();
    if (pending !== undefined) return err(pending);
    let root: Pick<PrivateRuntimeRoot, "path" | "close"> | undefined;
    let rootLease: AnalysisCleanupLease | undefined;
    let processOwner: ProviderProcessSupervisor | undefined;
    let processCleanup:
      | {
          readonly reason: string;
          readonly resources: readonly string[];
        }
      | undefined;
    const processLeases = new WeakMap<
      ProviderProcessSupervisor,
      AnalysisCleanupLease
    >();
    const processLeaseFor = (owner: ProviderProcessSupervisor) => {
      let lease = processLeases.get(owner);
      if (lease === undefined) {
        lease = new AnalysisCleanupLease(
          async () => {
            const stopped = await owner.stop();
            if (
              stopped.status === "incomplete" ||
              stopped.status === "not-owned"
            )
              throw new EvmAdmissionError(
                stopped.status === "incomplete"
                  ? "cleanup_incomplete"
                  : "cleanup_unconfirmed",
                stopped.status === "incomplete"
                  ? { reason: stopped.reason }
                  : undefined,
                { cause: stopped },
              );
          },
          owner.launch.ownership === undefined
            ? ["owned-worker"]
            : ownedCommandResources(owner.launch.ownership, root?.path),
        );
        processLeases.set(owner, lease);
      }
      return lease;
    };
    const rootLeaseFor = (owner: EvmRuntimeRoot) => {
      rootLease ??= AnalysisCleanupLease.forCloseOwner(owner, owner.path);
      return rootLease;
    };
    const timeoutMs = input.timeout_ms ?? DEFAULT_EVM_TIMEOUT_MS;
    const producerLimits = selectedEvmProducerLimits(input.producer_limits);
    let retainedOutput: AnalysisCapturedOutput | undefined;
    let replyFinalization: AnalysisError | undefined;
    let phase: "configuration" | "artifact-read" | "worker" = "configuration";
    let workerLimits: LinuxResourceLimits | undefined;
    let limiter =
      environment.REA_EVM_PRLIMIT_COMMAND ?? EVM_PRLIMIT_COMMAND_DEFAULT;
    const carrierBudget =
      compilerSelection === undefined
        ? producerLimits.input_bytes
        : Math.min(producerLimits.input_bytes, SOLC_JSON_LIMITS.inputBytes);
    let result: Result<EvmInterfaceExecution, AnalysisError>;
    try {
      if (options?.signal?.aborted)
        throw cancelledBy(OPERATION, options.signal);
      if (compilerSelection !== undefined) {
        const identityBytes = compilerIdentityBytes(compilerSelection);
        if (identityBytes > carrierBudget)
          throw new AnalysisInputError(
            OPERATION,
            {
              conformsToInputContract: true,
              userMessage:
                "The exact compiler identities do not fit the admitted carrier budget.",
              remediationAction:
                identityBytes > producerLimits.input_bytes
                  ? evmProducerLimitRecovery(producerLimits, "input_bytes")
                  : "Select exact source-unit and contract keys that exist in the compiler output.",
            },
            [
              {
                path: ["encoding"],
                reason: "out_of_range",
                message: `Exact compiler identities occupy ${String(identityBytes)} UTF-8 bytes above the admitted carrier budget of ${String(carrierBudget)} bytes; no admitted carrier can contain these exact keys.`,
                maximum: carrierBudget,
                observed: identityBytes,
              },
            ],
          );
      }
      if (!evmHostSupported(this.host.platform, this.host.architecture))
        throw new AnalysisCapabilityUnavailableError(
          EVMOLE_PROVIDER_IDENTITY.id,
          OPERATION,
          HOST_REQUIREMENT,
          {
            userMessage: HOST_REQUIREMENT,
            remediationAction: HOST_REMEDIATION,
          },
        );
      const selectedLimiter = await selectEvmLimiter(
        environment,
        { platform: this.host.platform, arch: this.host.architecture },
        options?.signal,
      );
      if (selectedLimiter === undefined)
        throw new AnalysisCapabilityUnavailableError(
          EVMOLE_PROVIDER_IDENTITY.id,
          OPERATION,
          HOST_REQUIREMENT,
          {
            userMessage: HOST_REQUIREMENT,
            remediationAction: HOST_REMEDIATION,
          },
        );
      if (!selectedLimiter.ok) {
        limiter = selectedLimiter.error.path;
        throw new AnalysisCapabilityUnavailableError(
          EVMOLE_PROVIDER_IDENTITY.id,
          OPERATION,
          selectedLimiter.error.reason,
          {
            cause: selectedLimiter.error.cause,
            diagnostics: selectedLimiter.error.diagnostics,
            userMessage: selectedLimiter.error.reason,
            remediationAction: selectedLimiter.error.remediation,
          },
        );
      }
      limiter = selectedLimiter.value.path;
      try {
        workerLimits = await readLinuxResourceLimits(
          producerLimits,
          this.#resources,
          options?.signal,
        );
      } catch (cause: unknown) {
        throw classifyProviderFailure(cause, inheritedLimitsDialect);
      }
      phase = "artifact-read";
      const carrier = await readStableArtifact(
        input.path,
        carrierBudget,
        options?.signal,
        undefined,
        this.#resources,
      );
      phase = "worker";
      root = await this.createRuntime();
      rootLeaseFor(root);
      const snapshotPath = join(root.path, "carrier.snapshot");
      const requestPath = join(root.path, "request.json");
      const replyPath = join(root.path, "reply.json");
      await writeFile(snapshotPath, carrier.bytes, {
        flag: "wx",
        mode: 0o600,
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
      const requestJson = JSON.stringify({
        snapshot_path: snapshotPath,
        reply_path: replyPath,
        failure_marker_path: join(root.path, "resource.failure"),
        file_size_bytes: workerLimits.file_bytes,
        encoding: input.encoding,
        ...(input.compiler_selection === undefined
          ? {}
          : { compiler_selection: input.compiler_selection }),
        producer_limits: producerLimits,
      });
      if (Buffer.byteLength(requestJson) > MAX_EVM_WORKER_REQUEST_BYTES)
        throw invariantViolation(
          "Encoded worker request exceeds the shared request ceiling.",
        );
      await writeFile(requestPath, requestJson, { flag: "wx", mode: 0o600 });
      const { NODE_OPTIONS: _ambientNodeOptions, ...workerEnvironment } =
        environment;
      const retainCleanup = (
        owner: ProviderProcessSupervisor,
        cleanup: { readonly reason: string },
      ) => {
        processOwner = owner;
        processLeaseFor(owner);
        processCleanup = {
          reason: cleanup.reason,
          resources:
            owner.launch.ownership === undefined
              ? ["owned-worker"]
              : ownedCommandResources(owner.launch.ownership, root?.path),
        };
      };
      const probeRoot = root.path;
      const { command: admittedLimiter } = await admitLinuxLimiter({
        environment,
        configurationKey: "REA_EVM_PRLIMIT_COMMAND",
        subject: "inspecting EVM bytecode",
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
        operation: OPERATION,
        provider: EVMOLE_PROVIDER_IDENTITY.id,
        probe: async (selected, arguments_) => {
          let probeCleanupRetained = false;
          const output = await runOwnedCommand(
            {
              command: selected.invocationPath,
              arguments: arguments_,
              cwd: probeRoot,
              expectedCommand: null,
              runId: `rea-evm-limiter-probe-${randomUUID()}`,
              hostEnvironment: {
                ...workerEnvironment,
                LC_ALL: "C",
                LANG: "C",
              },
            },
            {
              timeoutMs: LIMITER_PROBE_LIMITS.command_timeout_ms,
              diagnosticBytes: LIMITER_PROBE_LIMITS.output_bytes,
            },
            {
              ...(options?.signal === undefined
                ? {}
                : { signal: options.signal }),
              ...(this.launcher === undefined
                ? {}
                : { launcher: this.launcher }),
              retainCleanup: (owner, cleanup) => {
                probeCleanupRetained = true;
                retainCleanup(owner, cleanup);
              },
            },
          ).catch((cause: unknown) => {
            const launchFailure = launcherFailureOf(cause);
            if (launchFailure !== undefined)
              throw classifyLaunchFailure(launchFailure, {
                providerId: EVMOLE_PROVIDER_IDENTITY.id,
                operation: OPERATION,
                command: selected.invocationPath,
                selection: "the selected limiter",
                fixedArguments: true,
                details: { cause },
              });
            if (
              cause instanceof OwnedCommandFailure &&
              cause.reason === "process" &&
              cause.snapshot !== null &&
              cause.cleanupOwner === undefined &&
              cause.cleanupFailure === null
            )
              throw new ProviderAdapterError(
                EVMOLE_PROVIDER_IDENTITY.id,
                OPERATION,
                {
                  cause,
                  capturedOutput: capturedProviderOutput(cause.snapshot),
                  diagnostics: {
                    reason:
                      "The selected limiter could not be run or exited unsuccessfully",
                    exit_code: cause.snapshot.exitCode ?? null,
                  },
                },
              );
            throw cause;
          });
          const probeOutput = capturedProviderOutput(output);
          if (probeCleanupRetained)
            throw new ProviderAdapterError(
              EVMOLE_PROVIDER_IDENTITY.id,
              OPERATION,
              {
                capturedOutput: probeOutput,
                diagnostics: {
                  reason:
                    "The selected limiter probe left an unresolved process",
                },
              },
            );
          return readLimiterProbeOutput(output, OPERATION, probeOutput);
        },
      });
      await assertArtifactCommandPath(admittedLimiter, OPERATION, {
        signal: options?.signal,
      });
      const execution = await runOwnedCommand(
        {
          command: admittedLimiter.invocationPath,
          arguments: [
            `--as=${String(workerLimits.address_space_bytes)}:`,
            `--fsize=${String(workerLimits.file_bytes)}:`,
            "--core=0:",
            `--cpu=${String(workerLimits.cpu_seconds)}:`,
            "--",
            process.execPath,
            `--max-old-space-size=${String(EVM_WORKER_HEAP_MIB)}`,
            "--v8-pool-size=1",
            "--disable-wasm-trap-handler",
            fileURLToPath(
              new URL("./EvmoleInterfaceWorker.js", import.meta.url),
            ),
            requestPath,
          ],
          cwd: root.path,
          expectedCommand: null,
          runId: `rea-evm-interface-${randomUUID()}`,
          hostEnvironment: workerEnvironment,
        },
        {
          timeoutMs,
          diagnosticBytes: producerLimits.diagnostic_bytes,
          runtime: "v8",
        },
        {
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
          ...(this.launcher === undefined ? {} : { launcher: this.launcher }),
          retainCleanup,
        },
      );
      const capturedOutput = capturedProviderOutput(execution);
      retainedOutput = capturedOutput;
      let reply: z.output<typeof replySchema>;
      try {
        let file;
        try {
          file = await readStableArtifact(
            replyPath,
            producerLimits.output_bytes,
            options?.signal,
            undefined,
            this.#resources,
          );
        } catch (cause: unknown) {
          const completed = completedStableArtifact(cause);
          if (
            !(cause instanceof ArtifactReaderFailure) ||
            completed === undefined
          )
            throw cause;
          file = completed;
          replyFinalization = evmReplyCompletionFailure(cause, capturedOutput);
        }
        const decoded = safeParseUtf8Json(file.bytes);
        if (!decoded.ok) throw decoded.cause;
        reply = replySchema.parse(decoded.value);
      } catch (cause: unknown) {
        const cleanup =
          cause instanceof ArtifactReaderFailure ? cause.cleanup : undefined;
        if (
          cause instanceof ArtifactReaderFailure &&
          cause.reason === "cancelled"
        ) {
          const failure = artifactFileCancellationError(OPERATION, cause, {
            capturedOutput,
            ...(cleanup === undefined ? {} : { cleanup }),
          });
          if (cause instanceof ArtifactReaderFailure)
            bindArtifactFileCleanup(cause, failure);
          throw failure;
        }
        const failure =
          cause instanceof ArtifactReaderFailure &&
          cause.reason === "limit" &&
          cause.boundary === "file-size"
            ? evmReplyBudgetFailure(
                cause.message,
                {
                  cause,
                  capturedOutput,
                  ...(cleanup === undefined ? {} : { cleanup }),
                },
                producerLimits,
              )
            : new AnalysisOutputError(
                OPERATION,
                `Owned interface worker reply failed for ${input.path}: ${errorMessage(cause)}`,
                {
                  cause,
                  capturedOutput,
                  ...(cleanup === undefined ? {} : { cleanup }),
                },
              );
        if (cause instanceof ArtifactReaderFailure)
          bindArtifactFileCleanup(cause, failure);
        throw failure;
      }
      if (!reply.ok) {
        if (
          compilerSelection !== undefined
            ? reply.carrier_sha256 !== carrier.sha256 ||
              !compilerDiagnosticsBindCarrier(
                reply.compiler_diagnostics,
                carrier.bytes,
              )
            : reply.compiler_diagnostics !== undefined ||
              reply.compiler_diagnostics_omitted !== undefined ||
              reply.carrier_sha256 !== undefined
        )
          throw new AnalysisOutputError(
            OPERATION,
            "Compiler failure evidence does not bind to the selected carrier.",
            { capturedOutput },
          );
        const diagnostics =
          compilerSelection === undefined
            ? undefined
            : {
                carrier_path: input.path,
                carrier_sha256: carrier.sha256,
                carrier_bytes: carrier.bytes.length,
                compiler_selection: compilerSelection,
                ...(reply.compiler_diagnostics === undefined
                  ? {}
                  : { compiler_diagnostics: reply.compiler_diagnostics }),
                ...(reply.compiler_diagnostics_omitted === undefined
                  ? {}
                  : {
                      compiler_diagnostics_omitted:
                        reply.compiler_diagnostics_omitted,
                    }),
              };
        if (reply.reason === "unsupported")
          throw unsupportedTarget(
            OPERATION,
            input.path,
            "evm-bytecode",
            reply.message,
            { capturedOutput, diagnostics },
          );
        if (reply.reason === "resource") {
          if (reply.limit === undefined)
            throw invariantViolation(
              "A compiler JSON resource refusal carries the parser ceiling that stopped it.",
            );
          const { name, maximum, required } = reply.limit;
          throw compilerJsonLimitRefusal(
            reply.message,
            required === undefined
              ? { name, maximum }
              : { name, maximum, required },
            { capturedOutput, diagnostics },
          );
        }
        if (reply.reason === "malformed")
          throw new AnalysisTargetFailureError(
            OPERATION,
            input.path,
            {
              kind: "malformed",
              format:
                compilerSelection === undefined ? "evm-bytecode" : "solc-json",
              detail: reply.message,
            },
            { capturedOutput, diagnostics },
          );
        if (reply.reason === "selection")
          throw new AnalysisInputError(
            OPERATION,
            {
              capturedOutput,
              diagnostics,
              conformsToInputContract: true,
              userMessage: reply.message,
              remediationAction:
                "Check the exact source-unit and contract keys in the selected compiler output and select an existing contract.",
            },
            [
              {
                path: ["encoding"],
                reason: "invalid_value",
                message: reply.message,
              },
            ],
          );
        if (reply.reason === "output-limit")
          throw evmReplyBudgetFailure(
            reply.message,
            {
              capturedOutput,
              diagnostics,
            },
            producerLimits,
            workerLimits.file_bytes,
          );
        throw new ProviderAdapterError(EVMOLE_PROVIDER_IDENTITY.id, OPERATION, {
          diagnostics: {
            phase,
            failure_kind: reply.reason,
            reason: reply.message,
            ...diagnostics,
            stdout: capturedOutput.stdout,
            stderr: capturedOutput.stderr,
            captured_output: { ...capturedOutput },
          },
        });
      }
      const compilerArtifact = reply.compiler_artifact;
      if (compilerSelection !== undefined) {
        if (
          compilerArtifact === undefined ||
          reply.carrier_sha256 !== carrier.sha256 ||
          compilerArtifact.selection.source_unit !==
            compilerSelection.source_unit ||
          compilerArtifact.selection.contract_name !==
            compilerSelection.contract_name ||
          compilerArtifact.selection.bytecode_kind !==
            compilerSelection.bytecode_kind ||
          (compilerArtifact.status === "concrete"
            ? compilerArtifact.object?.toLowerCase() !== reply.bytecode.hex ||
              reply.raw === null
            : reply.raw !== null)
        )
          throw new AnalysisOutputError(
            OPERATION,
            "Compiler worker changed the selected carrier or exact compiler selection.",
            { capturedOutput },
          );
        if (
          !compilerDiagnosticsBindCarrier(
            compilerArtifact.diagnostics,
            carrier.bytes,
          )
        )
          throw new AnalysisOutputError(
            OPERATION,
            "Compiler worker diagnostics do not match the retained carrier text.",
            { capturedOutput },
          );
      } else {
        if (input.encoding === "solc-json")
          throw new AnalysisOutputError(
            OPERATION,
            "Compiler encoding has no parsed compiler selection.",
            { capturedOutput },
          );
        const selectedBytes = decodeEvmBytecodeCarrier(
          carrier.bytes,
          input.encoding,
        );
        if (
          compilerArtifact !== undefined ||
          reply.raw === null ||
          Buffer.from(selectedBytes).toString("hex") !== reply.bytecode.hex
        )
          throw new AnalysisOutputError(
            OPERATION,
            "Decoded bytecode does not match the selected raw/hex carrier.",
            { capturedOutput },
          );
      }
      if (
        reply.bytecode.hex !== null &&
        (sha256Hex(Buffer.from(reply.bytecode.hex, "hex")) !==
          reply.bytecode.sha256 ||
          reply.bytecode.hex.length / 2 !== reply.bytecode.bytes)
      )
        throw new AnalysisOutputError(
          OPERATION,
          "Decoded byte identity does not match reported bytecode.",
          { capturedOutput },
        );
      const limitations = [
        `Configured worker resource soft limits: address_space_bytes=${String(workerLimits.address_space_bytes)}, cpu_seconds=${String(workerLimits.cpu_seconds)}, file_size_bytes=${String(workerLimits.file_bytes)}. Selected from inherited tighter limits; original hard limits are retained. Effective worker limits are not independently probed.`,
        "Upstream may also report terminal metadata while recovering selectors. Its reported values are retained in raw_result, but integer precision and non-text-key coverage are unknown in the JS binding; complete original bytecode remains available.",
        "Recovered selectors, argument strings and mutability are upstream inferences, not verified ABI signatures or names. Empty results do not prove the absence of callable dispatch.",
        compilerArtifact === undefined
          ? "Bytecode kind, hardfork and deployed-contract authenticity are unknown. This inspection performs no target runtime execution, chain/RPC lookup or network request."
          : "Creation/deployed kind and compiler metadata are recorded compiler-artifact facts, not authenticated compilation or deployment evidence. Hardfork and deployed-contract authenticity remain unknown. No compiler, source acquisition, chain/RPC lookup or target runtime execution is performed.",
        "Original carrier and decoded bytecode SHA-256 are distinct identities; SHA-256 is not the Ethereum Keccak code hash.",
        "Terminal CBOR metadata is an independently decoded candidate, not proof of Solidity origin, source identity or deployment. Nested or unsupported values retain explicit unavailable interpretation and original byte ranges.",
        `The owned worker has a 256 MiB JavaScript heap. The profile maxima are ${String(producerLimits.address_space_bytes)} address-space bytes and ${String(producerLimits.cpu_seconds)} CPU seconds; the configured soft limits above retain tighter inherited limits. The command deadline is timeout_ms at ${String(timeoutMs)} ms (default ${String(DEFAULT_EVM_TIMEOUT_MS)}). producer_limits can change those requested byte, address-space and CPU allowances on the next call without restart; timeout_ms does not raise them. The 256 MiB worker heap remains independent. Virtual address space is distinct from resident memory; limits fail without partial success.`,
      ];
      if (compilerArtifact !== undefined) {
        if (compilerArtifact.status !== "concrete")
          limitations.push(
            "Interface inference is unavailable because the selected compiler object is absent or contains unresolved library placeholders. Decoded hex and byte digest are unavailable; no addresses were substituted.",
          );
        if (
          compilerArtifact.link_references === null ||
          compilerArtifact.immutable_references === null
        )
          limitations.push(
            "Omitted compiler link/immutable reference facets were not supplied; missing facets do not establish absence of references.",
          );
        if (compilerArtifact.reference_bounds === "unavailable")
          limitations.push(
            "Selected compiler bytecode is absent; recorded reference spans are retained but their byte bounds cannot be verified.",
          );
        if (compilerArtifact.metadata.parse_status !== "valid")
          limitations.push(
            "Recorded selected-contract metadata is absent, malformed or resource-limited; compiler version and settings are unavailable.",
          );
        if (compilerArtifact.diagnostics === null)
          limitations.push(
            "Compiler diagnostics were not supplied; their absence does not establish successful compilation.",
          );
      }
      const validated = evmInterfaceSchema.safeParse({
        artifact: {
          path: input.path,
          sha256: carrier.sha256,
          bytes: carrier.bytes.length,
          encoding,
        },
        bytecode: {
          ...reply.bytecode,
          digest_algorithm: "sha256",
          kind: compilerArtifact?.selection.bytecode_kind ?? "unknown",
          deployment_authenticity: "unknown",
          hardfork: "unknown",
        },
        ...(compilerArtifact === undefined
          ? {}
          : {
              compiler_artifact: compilerArtifact,
              inference_status:
                compilerArtifact.status === "concrete"
                  ? "examined"
                  : "unavailable",
            }),
        evidence_kind: "inferred",
        functions: reply.raw === null ? [] : projectEvmoleFunctions(reply.raw),
        discovery_completeness: "unknown",
        runtime_execution: "not-performed",
        diagnostics: providerResultDiagnostics(capturedOutput),
        limitations,
      });
      if (!validated.success)
        throw new AnalysisOutputError(
          OPERATION,
          `Interface worker returned invalid bytecode-relative evidence: ${validated.error.issues[0]?.message ?? "schema mismatch"}`,
          { capturedOutput },
        );
      const report = validated.data;
      result = ok(
        createAnalysisExecution(report, EVMOLE_PROVIDER_IDENTITY, {
          rawResult: reply.raw,
          subject: { path: input.path, format: "file", sha256: carrier.sha256 },
          locations: [{ kind: "artifact-path", path: input.path }],
          limitations,
        }),
      );
    } catch (cause: unknown) {
      if (
        cause instanceof OwnedCommandFailure &&
        cause.cleanupOwner !== undefined
      ) {
        processOwner = cause.cleanupOwner;
        processLeaseFor(cause.cleanupOwner);
      }
      let fileFailure: EvmFileSizeFailureEvidence | undefined;
      let markerCleanupFailure: ArtifactReaderFailure | undefined;
      if (
        cause instanceof OwnedCommandFailure &&
        cause.snapshot?.exitCode === EVM_FILE_SIZE_FAILURE_EXIT &&
        cause.snapshot.signal === null &&
        cause.cleanupOwner === undefined &&
        cause.cleanupFailure === null &&
        processOwner === undefined &&
        root !== undefined
      ) {
        try {
          let marker;
          try {
            marker = await readStableArtifact(
              join(root.path, "resource.failure"),
              1,
              undefined,
              undefined,
              this.#resources,
            );
          } catch (markerFailure: unknown) {
            if (
              markerFailure instanceof ArtifactReaderFailure &&
              markerFailure.cleanup !== undefined
            )
              markerCleanupFailure = markerFailure;
            const completed = completedStableArtifact(markerFailure);
            if (completed === undefined) throw markerFailure;
            marker = completed;
          }
          if (!marker.bytes.equals(Buffer.from("F")))
            throw new EvmAdmissionError("marker_mismatch");
          fileFailure = { verified: true, failure: null };
        } catch (markerFailure: unknown) {
          fileFailure = {
            verified: false,
            failure: errorMessage(markerFailure),
          };
        }
      }
      const signal = options?.signal;
      let failure = isAbortOf(cause, signal)
        ? abortedFailure(signal, retainedOutput)
        : classifyProviderFailure(
            cause,
            evmFailureDialect({
              phase,
              path: input.path,
              workerLimits,
              limiter,
              fileFailure,
              timeoutMs,
              producerLimits,
              fixedInputBytes:
                carrierBudget < producerLimits.input_bytes
                  ? carrierBudget
                  : undefined,
            }),
          );
      if (markerCleanupFailure !== undefined) {
        const cleanup = retainedCleanupFailure(markerCleanupFailure);
        failure = analysisErrorWithCleanupDependencies(
          failure,
          cleanup,
          OPERATION,
        );
      }
      result = err(failure);
    }
    if (replyFinalization !== undefined) {
      if (result.ok) {
        replyFinalization.retainPartialObservation(
          evmInterfaceEvidence(input, result.value),
        );
        result = err(replyFinalization);
      } else {
        result = err(
          replyFinalization.cleanupIncomplete
            ? analysisErrorWithCleanupDependencies(
                result.error,
                replyFinalization,
                OPERATION,
              )
            : result.error.retainSecondaryFailure(replyFinalization, {
                reply_finalization_error:
                  projectAnalysisErrorWithoutCapturedOutput(replyFinalization),
              }),
        );
      }
    }
    let rootCleanup:
      | { readonly owner: EvmRuntimeRoot; readonly lease: AnalysisCleanupLease }
      | undefined;
    const finalized = await runOwned(async () => result, {
      providerId: EVMOLE_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      signal: options?.signal,
      partial: (execution) => evmInterfaceEvidence(input, execution),
      capturedOutput: (_execution, replacement) =>
        replacement === "cancellation" ? retainedOutput : undefined,
      close: async () => {
        if (root === undefined || processOwner !== undefined) return;
        const lease = rootLeaseFor(root);
        try {
          await lease.release();
        } catch (cause: unknown) {
          rootCleanup = { owner: root, lease };
          const failure = result.ok
            ? evmCleanupFailure(
                input,
                result,
                [root.path],
                errorMessage(cause),
                retainedOutput,
                cause,
              )
            : new ProviderCleanupError(
                EVMOLE_PROVIDER_IDENTITY.id,
                [root.path],
                { reason: errorMessage(cause) },
                { operation: OPERATION, cause },
              );
          bindEvmCleanupOwners(failure, [lease]);
          throw failure;
        }
      },
      composeCleanupFailure: (primary, cleanup) =>
        evmCleanupFailure(
          input,
          err(primary),
          cleanup.cleanupResources,
          errorMessage(cleanup.cause),
          retainedOutput,
          cleanup.cause,
        ),
    });
    if (rootCleanup !== undefined) {
      const cleanup = rootCleanup;
      const primary =
        finalized.kind === "completed-cleanup-retained"
          ? ok(finalized.value)
          : finalized.kind === "failed" || finalized.kind === "cancelled"
            ? err(finalized.error.cleanupPrimary ?? finalized.error)
            : result;
      this.#pendingCleanup = {
        input,
        result: primary,
        output: retainedOutput,
        root: cleanup,
        process: undefined,
      };
    }
    result = finalizedResult(finalized);
    if (processOwner !== undefined) {
      const lease = processLeaseFor(processOwner);
      const rootOwnerLease =
        root === undefined ? undefined : rootLeaseFor(root);
      this.#pendingCleanup = {
        input,
        result,
        output: retainedOutput,
        root:
          root === undefined || rootOwnerLease === undefined
            ? undefined
            : { owner: root, lease: rootOwnerLease },
        process: lease,
      };
      if (processCleanup === undefined) {
        const owners = [lease, rootOwnerLease].filter(
          (owner): owner is AnalysisCleanupLease => owner !== undefined,
        );
        if (!result.ok && result.error.cleanupIncomplete) {
          bindEvmCleanupOwners(result.error, owners);
          return result;
        }
        const failure = evmCleanupFailure(
          input,
          result,
          [
            ...new Set([
              ...(root === undefined ? [] : [root.path]),
              ...(lease.cleanupResources ?? []),
            ]),
          ],
          "Owned EVM worker cleanup remained unresolved without a failure description.",
          retainedOutput,
          processOwner,
        );
        bindEvmCleanupOwners(
          failure,
          owners,
          result.ok ? undefined : result.error,
        );
        return err(failure);
      }
      const failure = evmCleanupFailure(
        input,
        result,
        [
          ...new Set([
            ...(root === undefined ? [] : [root.path]),
            ...processCleanup.resources,
          ]),
        ],
        processCleanup.reason,
        retainedOutput,
        processOwner,
      );
      bindEvmCleanupOwners(
        failure,
        [lease, rootOwnerLease].filter(
          (lease): lease is AnalysisCleanupLease => lease !== undefined,
        ),
        result.ok ? undefined : result.error,
      );
      return err(failure);
    }
    return result;
  }

  async close(): Promise<void> {
    this.#closing = true;
    return this.#closeAttempt.run(() =>
      this.#tail.then(async () => {
        const [retirement, artifacts] = await Promise.allSettled([
          this.#retire(),
          this.#artifactScopeLease().release(),
        ]);
        const failures: AnalysisError[] = [];
        if (retirement.status === "rejected")
          failures.push(retainedCleanupFailure(retirement.reason));
        else if (retirement.value !== undefined)
          failures.push(retirement.value);
        if (artifacts.status === "rejected") {
          const scopeLease = this.#artifactScopeLease();
          const artifactFailure = retainedCleanupFailure(artifacts.reason);
          const marker = ownerCleanupMarker([scopeLease]);
          new AnalysisCleanupLeaseGroup(marker, [scopeLease]);
          artifactFailure.bindCleanupDependencies([marker]);
          failures.push(artifactFailure);
        }
        if (failures.length > 0) {
          const resources = failures.flatMap((failure) =>
            failure instanceof ProviderCleanupError
              ? failure.cleanupResources
              : failure instanceof ArtifactReaderFailure &&
                  failure.cleanup !== undefined
                ? failure.cleanup.resources
                : ["artifact-resources"],
          );
          const failure = new ProviderCleanupError(
            EVMOLE_PROVIDER_IDENTITY.id,
            [...new Set(resources)],
            {
              failures: failures.map((failure) => errorMessage(failure)),
            },
            { operation: OPERATION, cause: new AggregateError(failures) },
          );
          failure.bindCleanupDependencies(failures);
          throw failure;
        }
      }),
    );
  }

  #closedError(): AnalysisCapabilityUnavailableError {
    return new AnalysisCapabilityUnavailableError(
      EVMOLE_PROVIDER_IDENTITY.id,
      OPERATION,
      "Provider is closing; create a new EVM inspection service.",
    );
  }

  async #retire(): Promise<ProviderCleanupError | undefined> {
    const pending = this.#pendingCleanup;
    if (pending === undefined) return undefined;
    if (pending.process !== undefined) {
      try {
        await pending.process.release();
      } catch (cause: unknown) {
        const failure = evmCleanupFailure(
          pending.input,
          pending.result,
          [
            ...new Set([
              ...(pending.root === undefined ? [] : [pending.root.owner.path]),
              ...(pending.process.cleanupResources ?? []),
            ]),
          ],
          errorMessage(cause),
          pending.output,
          cause,
        );
        bindEvmCleanupOwners(
          failure,
          [
            pending.process,
            ...(pending.root === undefined ? [] : [pending.root.lease]),
          ],
          pending.result.ok ? undefined : pending.result.error,
        );
        return failure;
      }
      pending.process = undefined;
    }
    if (pending.root !== undefined) {
      const { owner: root, lease } = pending.root;
      try {
        await lease.release();
        pending.root = undefined;
      } catch (cause: unknown) {
        const failure = evmCleanupFailure(
          pending.input,
          pending.result,
          lease.cleanupResources ?? [root.path],
          errorMessage(cause),
          pending.output,
          cause,
        );
        bindEvmCleanupOwners(
          failure,
          [lease],
          pending.result.ok ? undefined : pending.result.error,
        );
        return failure;
      }
    }
    this.#pendingCleanup = undefined;
    return undefined;
  }
}
