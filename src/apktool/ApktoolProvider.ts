import { producerLimitControl } from "../domain/producerResourceLimits.js";
import type { FileSnapshotPartialObservation } from "../domain/fileSnapshotObservation.js";
import {
  deadlineParameterLimit,
  MAX_NODE_TIMER_DELAY_MS,
} from "../domain/analysisResourceLimits.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { processInspectionCancellationError } from "../providers/OwnedCommandCleanup.js";
import { APKTOOL_PROVIDER_IDENTITY } from "./ApktoolProviderIdentity.js";
import { countDecodedFiles } from "./ApktoolDecodedInventory.js";
import { ApktoolWorkspace } from "./ApktoolWorkspace.js";
import {
  ArtifactResourceScope,
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
  ArtifactFileCleanupFailure,
  artifactFilePrimaryFacts,
  artifactFileCancellationError,
} from "../resources/index.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { capturedApktoolFailureOutput } from "./ApktoolCommandOutput.js";
import { providerOutcomeOf } from "../process/ProviderOutcome.js";
import { classifyProviderOutcome } from "../process/classifyProviderOutcome.js";
import { ApktoolCommandCleanup } from "./ApktoolCommandCleanup.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import { analysisClientFailureForOperation } from "../providers/AnalysisClientFailure.js";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  type ExecutionOptions,
  type ProviderAvailability,
  createAnalysisExecution,
  type AnalysisExecution,
} from "../ports/AnalysisProvider.js";
import { providerConfigurationRefusal } from "../domain/providerConfigurationRefusal.js";
import type { AnalysisLimit } from "../domain/analysisSettings.js";
import {
  producerOutputBytesLimit,
  resolveProducerOutputBytes,
} from "../config/producerOutputBytes.js";
import { observedExecutionEvidence } from "../domain/analysisObservation.js";
import {
  apktoolStringTablesRequested,
  APKTOOL_PUBLIC_RESOURCES_PATH,
  DEFAULT_APKTOOL_DECODE_OUTPUT_BYTES,
  DEFAULT_APKTOOL_DECODE_TIMEOUT_MS,
  DEFAULT_APKTOOL_RESOURCE_ID_TABLE_BYTES,
  MAX_APKTOOL_DECODE_OUTPUT_BYTES,
  type ApktoolRequest,
  type ApktoolDecodeResult,
} from "../domain/apktool/apktoolResourceAnalysis.js";
import { projectApktoolStringTables } from "./ApktoolStringTables.js";
import {
  AnalysisProtocolError,
  cancelledBy,
  carriedReason,
  isAborted,
  OwnerCancellation,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { err, ok, type Result } from "../domain/result.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import {
  externalJvmExhaustionRecovery,
  type ExternalJvm,
} from "../process/RuntimeExhaustion.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { WindowsBatchCommandError } from "../process/WindowsBatchCommand.js";
import { ownedProcessPrerequisiteAvailability } from "../providers/ownedProcessAvailability.js";
import {
  ApktoolConfigurationFailure,
  apktoolConfigurationAvailability,
  APKTOOL_COMMAND_ENV,
  apktoolInvocation,
  inspectApktoolClient,
  resolveApktoolCommand,
  type ApktoolCommandSelection,
  type ApktoolClientIdentity,
} from "./ApktoolConfiguration.js";
import {
  parseApktoolYml,
  decodeApktoolResourceIds,
  parseManifestPackage,
} from "./ApktoolDecodeOutput.js";
import { RetryableClose } from "../kernel/RetryableClose.js";

const MANIFEST_MAX_BYTES = 512 * 1024;
const MAX_DECODED_ENTRIES_VISITED = 100_000;
const APKTOOL_JVM: ExternalJvm = {
  program: "Apktool's",
  role: "decoder",
  raise: (option) =>
    `Raise the ${option} of the selected Apktool launcher's JVM`,
  settings: "the selected Apktool launcher's JVM memory settings",
  threads:
    "Check host thread/process limits and available native memory for the selected Apktool launcher",
  smaller: "decode a smaller APK",
};

const STDERR_EXCERPT_CHARACTERS = 512;

const apktoolDecodeTimeoutGuidance = (timeoutMs: number) => ({
  userMessage: `apktool decode reached its ${String(timeoutMs)} ms wall-clock deadline (deadlineExpired).`,
  limit: deadlineParameterLimit(
    "decode_timeout_ms",
    timeoutMs,
    DEFAULT_APKTOOL_DECODE_TIMEOUT_MS,
  ),
  remediationAction: `${
    timeoutMs < MAX_NODE_TIMER_DELAY_MS
      ? `Increase decode_timeout_ms above ${String(timeoutMs)} (integer milliseconds from 1 to ${String(MAX_NODE_TIMER_DELAY_MS)}; omitted means ${String(DEFAULT_APKTOOL_DECODE_TIMEOUT_MS)}).`
      : `decode_timeout_ms is already at the maximum ${String(MAX_NODE_TIMER_DELAY_MS)} ms; do not increase it further.`
  } A change applies on the next decode. It does not raise producer_limits.output_bytes or the version probe. Allow execution, cleanup and delivery headroom in the outer MCP client deadline. Confirm outstanding work and cleanup before retrying.`,
});

const cancelApktool =
  (operation: string) =>
  (reason: unknown): never => {
    throw cancelledBy(operation, carriedReason(reason));
  };

const throwIfCancelled = (
  operation: string,
  signal: AbortSignal | undefined,
): void => {
  if (isAborted(signal)) throw cancelledBy(operation, signal);
};

const apktoolBatchConfigurationError = (
  cause: WindowsBatchCommandError,
  message: string,
): ConfigurationError => {
  const remediationAction = `Use a launcher path and decode paths without quotes, line breaks, or percent expansions, or set ${APKTOOL_COMMAND_ENV} to a native apktool executable.`;
  return new ConfigurationError(message, {
    cause,
    userMessage: `${message} ${remediationAction}`,
    remediationAction,
  });
};

interface DecodeLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly outputLimit: AnalysisLimit;
}

const runApktool = async (
  operation: string,
  targetPath: string,
  selection: ApktoolCommandSelection,
  arguments_: readonly string[],
  limits: DecodeLimits,
  signal: AbortSignal | undefined,
  environment: Readonly<Record<string, string | undefined>>,
  commands: ApktoolCommandCleanup,
  root: string,
  platform: NodeJS.Platform,
): Promise<Result<{ stdout: string; stderr: string }, AnalysisError>> => {
  if (isAborted(signal)) return err(cancelledBy(operation, signal));
  let invocation: ReturnType<typeof apktoolInvocation>;
  try {
    invocation = apktoolInvocation(
      selection,
      arguments_,
      environment,
      platform,
    );
  } catch (cause) {
    if (!(cause instanceof WindowsBatchCommandError)) throw cause;
    return err(
      apktoolBatchConfigurationError(
        cause,
        `The apktool batch launcher ${selection.command} cannot receive REA's decode paths through cmd.exe: ${cause.message}`,
      ),
    );
  }
  try {
    const output = await runOwnedCommand(
      {
        command: invocation.command,
        arguments: invocation.arguments,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        expectedCommand: null,
        runId: randomUUID(),
        hostEnvironment: environment,
      },
      {
        timeoutMs: limits.timeoutMs,
        diagnosticBytes: limits.maxOutputBytes,
        runtime: "jvm",
      },
      signal === undefined ? {} : { signal },
    );
    const { stdout, stderr } = capturedProviderOutput(output);
    return ok({ stdout, stderr });
  } catch (cause) {
    return err(
      commands.retainFailure(
        cause,
        apktoolCommandFailure(cause, operation, targetPath, selection, limits),
        operation,
        root,
      ),
    );
  }
};

const apktoolCommandFailure = (
  failure: unknown,
  operation: string,
  targetPath: string,
  selection: ApktoolCommandSelection,
  limits: DecodeLimits,
): AnalysisError => {
  const capturedOutput = capturedApktoolFailureOutput(failure);
  const inspectionCancellation =
    !(failure instanceof OwnedCommandFailure) ||
    failure.preparationFailure !== undefined
      ? processInspectionCancellationError(failure, operation)
      : undefined;
  if (inspectionCancellation !== undefined) return inspectionCancellation;
  const userMessage = `The selected Apktool command failed while decoding ${targetPath}`;
  const diagnostics = {
    selected_command: selection.command,
    target_path: targetPath,
  };
  const outcome = providerOutcomeOf(failure);
  if (outcome === undefined)
    return new ProviderAdapterError("apktool", operation, {
      ...(failure instanceof OwnedCommandFailure ? { userMessage } : {}),
      cause: failure,
      ...(capturedOutput === undefined ? {} : { capturedOutput }),
      diagnostics,
    });
  return classifyProviderOutcome(outcome, {
    providerId: APKTOOL_PROVIDER_IDENTITY.id,
    operation,
    capturedOutput: capturedProviderOutput,
    details: capturedOutput === undefined ? {} : { capturedOutput },
    timeout: {
      ms: limits.timeoutMs,
      ...apktoolDecodeTimeoutGuidance(limits.timeoutMs),
    },
    outputLimit: {
      limits: { max_output_bytes: limits.maxOutputBytes },
      limit: limits.outputLimit,
      recovery: { retryable: false },
    },
    runtimeExhaustion: ({ area }) => ({
      limits: null,
      recovery:
        area === "native-thread"
          ? {
              retryable: true,
              remediationAction: externalJvmExhaustionRecovery(
                area,
                APKTOOL_JVM,
              ),
            }
          : {
              retryable: false,
              remediationAction: `${externalJvmExhaustionRecovery(area, APKTOOL_JVM)} Repeating the unchanged request is expected to fail the same way.`,
            },
    }),
    dialect: (exit, details, unclassified) => {
      if (
        exit.kind !== "exited" ||
        !(failure instanceof OwnedCommandFailure) ||
        failure.processError !== undefined ||
        failure.preparationFailure !== undefined ||
        exit.exitCode === null ||
        exit.exitCode === 0 ||
        exit.signal !== null ||
        exit.output?.truncated !== false
      )
        return unclassified({ userMessage, diagnostics });
      return unsupportedTarget(
        operation,
        targetPath,
        "apk",
        ellipsisExcerpt(
          exit.output.snapshot.stderr.text.trim(),
          STDERR_EXCERPT_CHARACTERS,
        ) ||
          `apktool exited with code ${String(exit.exitCode)} for ${operation}`,
        details,
      );
    },
  });
};

export interface ApktoolProviderOptions {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly removeWorkspace?: (path: string) => Promise<void>;
  readonly platform?: NodeJS.Platform;
}

type DecodeFacts = Pick<ApktoolDecodeResult, "client" | "target" | "locale"> &
  Partial<
    Omit<ApktoolDecodeResult, "metadata" | "client" | "target" | "locale">
  > & {
    metadata?: Partial<ApktoolDecodeResult["metadata"]>;
  };

export class ApktoolProvider {
  private readonly platform: NodeJS.Platform;
  private readonly selectedEnvironment:
    | Readonly<Record<string, string | undefined>>
    | undefined;

  readonly #artifacts = new ArtifactResourceScope();
  private readonly removeWorkspace:
    | ((path: string) => Promise<void>)
    | undefined;
  readonly #commands = new ApktoolCommandCleanup();
  readonly #shutdown = new AbortController();
  readonly #active = new Set<Promise<void>>();
  #closing = false;
  readonly #closeAttempt = new RetryableClose();

  constructor(options: ApktoolProviderOptions = {}) {
    this.platform = options.platform ?? HOST_PLATFORM.platform;
    this.selectedEnvironment =
      options.environment === undefined
        ? undefined
        : snapshotEnvironment(options.environment, this.platform);
    this.removeWorkspace = options.removeWorkspace;
  }

  private operationEnvironment(): Readonly<NodeJS.ProcessEnv> {
    return (
      this.selectedEnvironment ??
      snapshotEnvironment(process.env, this.platform)
    );
  }

  inspectAvailability(signal?: AbortSignal): Promise<ProviderAvailability> {
    if (this.#closing)
      return Promise.reject(
        cancelledBy("inspect_apktool_client", OwnerCancellation.ownerClosed),
      );
    const operationSignal =
      signal === undefined
        ? this.#shutdown.signal
        : AbortSignal.any([signal, this.#shutdown.signal]);
    return this.#track(
      this.#commands
        .run(
          () =>
            this.#artifacts.run(
              () => this.#inspectAvailability(operationSignal),
              operationSignal,
              cancelApktool("inspect_apktool_client"),
            ),
          "inspect_apktool_client",
          operationSignal,
        )
        .catch((cause: unknown) => {
          throw analysisClientFailureForOperation(
            cause,
            "apktool",
            "inspect_apktool_client",
          );
        }),
    );
  }

  async #inspectAvailability(
    signal: AbortSignal,
  ): Promise<ProviderAvailability> {
    const environment = this.operationEnvironment();
    try {
      const selection = await resolveApktoolCommand(
        environment,
        this.platform,
        signal,
      );
      await inspectApktoolClient(selection, this.#commands, {
        signal,
        environment,
        platform: this.platform,
      });
      throwIfCancelled("inspect_apktool_client", signal);
      return {
        status: "available",
        code: null,
        reason: null,
        diagnostics: {
          selected_command: selection.command,
          command_source: selection.commandSource,
        },
      };
    } catch (cause) {
      if (cause instanceof ApktoolConfigurationFailure) {
        return apktoolConfigurationAvailability(cause);
      }
      const prerequisite = ownedProcessPrerequisiteAvailability(cause);
      if (prerequisite !== undefined) return prerequisite;
      throw cause;
    }
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#shutdown.abort(OwnerCancellation.ownerClosed);
    return this.#closeAttempt.run(() => this.#drainAndClean());
  }

  execute(
    request: ApktoolRequest,
    options?: ExecutionOptions,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (this.#closing)
      return Promise.resolve(
        err(cancelledBy(request.operation, OwnerCancellation.ownerClosed)),
      );
    const signal =
      options?.signal === undefined
        ? this.#shutdown.signal
        : AbortSignal.any([options.signal, this.#shutdown.signal]);
    return this.#track(
      this.#commands
        .run(
          () =>
            this.#artifacts.run(
              () => this.#execute(request, signal),
              signal,
              cancelApktool(request.operation),
            ),
          request.operation,
          signal,
        )
        .catch((cause: unknown) =>
          err(
            analysisClientFailureForOperation(
              cause,
              "apktool",
              request.operation,
            ),
          ),
        ),
    );
  }

  async #execute(
    request: ApktoolRequest,
    signal: AbortSignal,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    if (isAborted(signal)) return err(cancelledBy(request.operation, signal));
    const environment = this.operationEnvironment();
    let selection: ApktoolCommandSelection;
    let identity: ApktoolClientIdentity;
    try {
      selection = await resolveApktoolCommand(
        environment,
        this.platform,
        signal,
      );
      identity = await inspectApktoolClient(selection, this.#commands, {
        signal,
        environment,
        platform: this.platform,
      });
    } catch (cause) {
      if (cause instanceof AnalysisError)
        return err(
          analysisClientFailureForOperation(
            cause,
            "apktool",
            request.operation,
          ),
        );
      if (cause instanceof ApktoolConfigurationFailure) {
        const batch = cause.cause;
        if (
          request.operation === "decode_android_resources" &&
          cause.code === "launcher_unsupported" &&
          batch instanceof WindowsBatchCommandError
        ) {
          const selected = cause.diagnostics["selected_command"];
          const launcher = typeof selected === "string" ? selected : "apktool";
          return err(
            apktoolBatchConfigurationError(
              batch,
              `The apktool batch launcher ${launcher} cannot receive this decode through cmd.exe: ${batch.message}`,
            ),
          );
        }
        return err(
          providerConfigurationRefusal(
            APKTOOL_PROVIDER_IDENTITY.id,
            request.operation,
            cause,
          ),
        );
      }
      return err(
        new AnalysisProtocolError(
          `apktool version probe failed for ${request.operation}`,
          { cause },
        ),
      );
    }
    if (isAborted(signal)) return err(cancelledBy(request.operation, signal));
    const client = {
      command: selection.command,
      command_source: selection.commandSource,
      apktool_version: identity.version,
    };
    const provider = {
      ...APKTOOL_PROVIDER_IDENTITY,
      version: identity.version,
    };
    if (request.operation === "inspect_apktool_client")
      return ok(
        createAnalysisExecution({ client }, provider, {
          limitations: identity.limitations,
        }),
      );
    return this.decodeResources(
      request.operation,
      selection,
      environment,
      client,
      provider,
      request.input,
      identity.limitations,
      signal,
    );
  }

  #track<T>(operation: Promise<T>): Promise<T> {
    const settled = operation.then(
      () => undefined,
      () => undefined,
    );
    this.#active.add(settled);
    void settled.then(() => this.#active.delete(settled));
    return operation;
  }

  async #drainAndClean(): Promise<void> {
    await Promise.all(this.#active);
    const failures: AnalysisError[] = [];
    for (const close of [
      () => this.#commands.close(),
      () => this.#artifacts.close(),
    ]) {
      try {
        await close();
      } catch (cause) {
        failures.push(
          analysisClientFailureForOperation(cause, "apktool", "close"),
        );
      }
    }
    const first = failures.shift();
    if (first === undefined) return;
    throw failures.reduce(
      (primary, cleanup) =>
        analysisErrorWithCleanupDependencies(primary, cleanup, "close"),
      first,
    );
  }

  private async decodeResources(
    operation: "decode_android_resources",
    selection: ApktoolCommandSelection,
    environment: Readonly<NodeJS.ProcessEnv>,
    client: ApktoolDecodeResult["client"],
    provider: { id: string; name: string; version: string | null },
    input: Extract<
      ApktoolRequest,
      { operation: "decode_android_resources" }
    >["input"],
    clientLimitations: readonly string[],
    signal: AbortSignal | undefined,
  ): Promise<Result<AnalysisExecution, AnalysisError>> {
    const runtime = await PrivateRuntimeRoot.create({ prefix: "rea-apktool-" });
    const resources = new ApktoolWorkspace(
      runtime,
      this.#commands,
      this.removeWorkspace,
    );
    const root = resources.path;
    const workspace = join(root, "decoded");
    const snapshot = join(root, "input.apk");
    const framework = join(root, "framework");
    const lease = new AnalysisCleanupLease(() => resources.close(), [root]);
    const owner = { kind: "lease" as const, resource: root, lease };
    this.#artifacts.retain(owner);
    let result: Result<AnalysisExecution, AnalysisError>;
    const retainObservation = observedExecutionEvidence(operation, input);
    let completedDecode: DecodeFacts | undefined;
    let stoppedAt = "metadata";
    const limitations: string[] = [
      ...clientLimitations,
      "Decoding skips smali (--no-src); Java-source recovery belongs to the JADX family",
    ];
    try {
      const identity = await resources.snapshotInput(
        input.path,
        operation,
        signal,
      );
      const sha256 = identity.sha256;
      await mkdir(workspace);
      await mkdir(framework);
      const output = resolveProducerOutputBytes(
        input.producer_limits?.output_bytes,
        environment,
        {
          defaultValue: DEFAULT_APKTOOL_DECODE_OUTPUT_BYTES,
          maximum: MAX_APKTOOL_DECODE_OUTPUT_BYTES,
        },
      );
      if (!output.ok) throw output.error;
      const decoded = await runApktool(
        operation,
        input.path,
        selection,
        [
          "d",
          "--no-src",
          "-f",
          "-o",
          workspace,
          "--frame-path",
          framework,
          snapshot,
        ],
        {
          timeoutMs:
            input.decode_timeout_ms ?? DEFAULT_APKTOOL_DECODE_TIMEOUT_MS,
          maxOutputBytes: output.value.value,
          outputLimit:
            output.value.source === "runtime" ||
            output.value.source === "setting"
              ? producerOutputBytesLimit(
                  output.value,
                  MAX_APKTOOL_DECODE_OUTPUT_BYTES,
                )
              : producerLimitControl(
                  "output_bytes",
                  output.value.value,
                  DEFAULT_APKTOOL_DECODE_OUTPUT_BYTES,
                  MAX_APKTOOL_DECODE_OUTPUT_BYTES,
                ),
        },
        signal,
        environment,
        this.#commands,
        root,
        this.platform,
      );
      if (!decoded.ok) {
        throw decoded.error;
      }
      completedDecode = {
        client,
        target: { path: input.path, bytes: identity.bytes, sha256 },
        locale: input.locale ?? null,
        coverage: "partial",
      };
      throwIfCancelled(operation, signal);
      const yml = await resources.readText(
        join(workspace, "apktool.yml"),
        MANIFEST_MAX_BYTES,
        signal,
      );
      if (yml.text === null || yml.truncated) {
        throw new AnalysisProtocolError(
          `apktool produced missing or oversized apktool.yml: ${input.path}`,
        );
      }
      const metadata = parseApktoolYml(yml.text);
      completedDecode.metadata = {
        version_name: metadata.versionName,
        version_code: metadata.versionCode,
        min_sdk_version: metadata.minSdkVersion,
        target_sdk_version: metadata.targetSdkVersion,
      };
      stoppedAt = "manifest";
      const manifestRead = await resources.readText(
        join(workspace, "AndroidManifest.xml"),
        MANIFEST_MAX_BYTES,
        signal,
      );
      const manifest = manifestRead.text;
      completedDecode.manifest = manifest;
      if (manifestRead.truncated) {
        limitations.push(
          `manifest is truncated at ${String(MANIFEST_MAX_BYTES)} bytes`,
        );
      }
      const packageName =
        manifest === null || manifestRead.truncated
          ? null
          : parseManifestPackage(manifest, metadata.packageName);
      completedDecode.metadata.package_name = packageName;
      stoppedAt = "inventory";
      const inventory = await countDecodedFiles(
        resources,
        workspace,
        signal,
        MAX_DECODED_ENTRIES_VISITED,
      );
      const files = inventory.ok ? inventory.value : inventory.error.partial;
      completedDecode.locales = [...files.locales];
      completedDecode.decoded_file_count = files.count;
      if (files.unreadableStringsTables.length > 0) {
        limitations.push(
          `String tables omitted because they are not regular files: ${files.unreadableStringsTables.map((table) => `${JSON.stringify(table.path)} (${table.kind})`).join(", ")}`,
        );
      }
      if (files.otherStringsTables.length > 0) {
        limitations.push(
          `Other strings tables are not selected by locale; their resource configuration suffixes are preserved without inferring Android runtime matching: ${files.otherStringsTables.map((table) => JSON.stringify(table)).join(", ")}`,
        );
      }
      if (files.capped) {
        limitations.push(
          `Decoded workspace enumeration stopped after ${String(MAX_DECODED_ENTRIES_VISITED)} entries; decoded_file_count and locales may be partial`,
        );
      }
      if (!inventory.ok) throw inventory.error.cause;
      throwIfCancelled(operation, signal);
      stoppedAt = "string projection";

      const projection = await projectApktoolStringTables(
        resources,
        workspace,
        input,
        signal,
      );
      const projectedStrings = projection.ok
        ? projection.value
        : projection.error.partial;
      limitations.push(...projectedStrings.limitations);
      const coverage =
        projectedStrings.coverage === "partial" ||
        manifestRead.truncated ||
        files.capped ||
        files.unreadableStringsTables.length > 0
          ? "partial"
          : "complete";

      completedDecode.strings = [...projectedStrings.strings];
      if (apktoolStringTablesRequested(input))
        completedDecode.string_tables = [...projectedStrings.tables];
      completedDecode.coverage = coverage;
      if (!projection.ok) throw projection.error.cause;
      if (input.include_resource_ids === true) {
        stoppedAt = "resource ID projection";
        const byteBudget =
          input.max_resource_id_table_bytes ??
          DEFAULT_APKTOOL_RESOURCE_ID_TABLE_BYTES;
        const table = await resources.readText(
          join(workspace, APKTOOL_PUBLIC_RESOURCES_PATH),
          byteBudget,
          signal,
        );
        throwIfCancelled(operation, signal);
        const resourceIds = decodeApktoolResourceIds(table);
        completedDecode.resource_ids = resourceIds;
        if (resourceIds.coverage !== "complete") {
          completedDecode.coverage = "partial";
          const limitationsByStatus = {
            present:
              "The decoded resource ID table contains unrecognized declarations",
            missing: "Apktool did not emit the resource ID table",
            truncated: `Apktool resource ID table exceeds ${String(byteBudget)} bytes. Raise max_resource_id_table_bytes on the next decode.`,
            malformed: "Apktool emitted a malformed resource ID table",
          };
          limitations.push(limitationsByStatus[resourceIds.status]);
        }
      }
      result = ok(
        createAnalysisExecution(completedDecode, provider, {
          subject: { path: input.path, sha256, format: "apk" },
          limitations,
        }),
      );
    } catch (cause) {
      const { cause: physical, origin } = artifactFilePrimaryFacts(cause);
      const primary =
        origin === "owned-or-classified" && physical instanceof AnalysisError
          ? physical
          : origin === "owned-or-classified" &&
              physical instanceof ArtifactReaderFailure &&
              physical.reason === "cancelled"
            ? artifactFileCancellationError(operation, physical)
            : new AnalysisProtocolError("Apktool resource projection failed", {
                cause: physical,
              });
      const failure = analysisClientFailureForOperation(
        cause,
        "apktool",
        operation,
      );
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.cleanup !== undefined &&
        !(cause instanceof ArtifactFileCleanupFailure)
      )
        new AnalysisCleanupLeaseGroup(failure, [lease]);
      const retained =
        physical === cause && cause instanceof AnalysisError
          ? cause
          : failure.cleanupIncomplete
            ? analysisErrorWithCleanupDependencies(primary, failure, operation)
            : primary;
      if (
        completedDecode !== undefined &&
        retained.partialObservation === undefined
      ) {
        limitations.push(
          `Decode observation stopped during ${stoppedAt}; fields not yet observed are omitted`,
        );
        const partialExecution = createAnalysisExecution(
          { ...completedDecode, coverage: "partial" },
          provider,
          {
            subject: {
              path: input.path,
              sha256: completedDecode.target.sha256,
              format: "apk",
            },
            limitations,
          },
        );
        retained.retainPartialObservation(retainObservation(partialExecution));
      }
      if (
        resources.snapshot !== undefined &&
        retained.partialObservation === undefined
      )
        retained.retainPartialObservation({
          kind: "file-snapshot-hash",
          ...resources.snapshot,
        } satisfies FileSnapshotPartialObservation);
      result = err(retained);
    }
    const completed = result;
    return finalizedResult(
      await runOwned(async () => completed, {
        providerId: "apktool",
        operation,
        signal,
        close: async () => {
          const released = await this.#artifacts.release(owner);
          if (released.kind === "failed")
            throw new ProviderCleanupError(
              "apktool",
              [root],
              {},
              { operation, cause: released.cause },
            );
        },
        cleanupLeases: [lease],
        partial: retainObservation,
      }),
    );
  }
}
