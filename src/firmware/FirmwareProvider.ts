import { FIRMWARE_OPERATION_ENGINES } from "../contracts/firmware/firmwareToolRequirements.js";
import { HOST_PLATFORM, type HostPlatform } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { assertArtifactCommandPath } from "../process/ArtifactCommandPath.js";
import { AbortedWait, waitForAbortable } from "../process/AbortablePromise.js";
import { join } from "node:path";
import type { FirmwareAnalysisPort } from "../ports/firmware/FirmwareAnalysisPort.js";
import {
  createAnalysisExecution,
  type AnalysisExecution,
  type ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import {
  firmwareResultSchemas,
  DEFAULT_FIRMWARE_ANALYSIS_TIMEOUT_MS,
  type FirmwareRequest,
  type FirmwarePartialObservation,
} from "../domain/firmware/firmwareAnalysis.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  analysisErrorWithCleanupDependencies,
  providerCleanupErrorFromFailures,
} from "../domain/analysisErrorCleanup.js";
import {
  AnalysisOutputError,
  cancelledBy,
  isAborted,
  OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ownedJsonValueSchema } from "../domain/jsonValue.js";
import { err, ok } from "../domain/result.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import type { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import {
  SafeOutputTree,
  outputDirectoryAdmissionRefusal,
  AnalysisCleanupLease,
} from "../resources/index.js";
import { admitLinuxLimiter } from "../process/LinuxLimiterAdmission.js";
import { publishFirmwareExtraction } from "./FirmwarePublication.js";
import {
  BINWALK_PROVIDER_IDENTITY,
  UNBLOB_PROVIDER_IDENTITY,
} from "./FirmwareProviderIdentities.js";
import {
  startFirmwareDeadline,
  type FirmwareDeadline,
} from "./FirmwareDeadline.js";
import { admitFirmwareVersion } from "./FirmwareVersion.js";
import { firmwareFileSizeCap } from "./FirmwareFileSizeCap.js";
import {
  firmwareToolUnavailable,
  resolveFirmwareCommand,
  firmwareExecutionOutput,
  runFirmwareCommand,
  readFirmwareCommandReport,
  type FirmwareLauncher,
  type FirmwareStagingBudget,
} from "./FirmwareCommand.js";
import {
  inventoryFirmwareOutput,
  FirmwareFileAccess,
} from "./FirmwareFiles.js";
import {
  normalizeBinwalkReport,
  normalizeUnblobReport,
} from "./FirmwareReports.js";

import {
  firmwareFailureDialect,
  firmwarePhaseInterruption,
  firmwareSignalInterruption,
} from "./FirmwareFailures.js";
import { errorMessage } from "../kernel/errorMessage.js";

type Outcome = Awaited<ReturnType<FirmwareAnalysisPort["execute"]>>;
interface PendingFirmwareCleanup {
  supervisor?: ProviderProcessSupervisor;
  tree?: {
    readonly tree: SafeOutputTree;
    readonly lease: AnalysisCleanupLease;
  };
  readonly root: PrivateRuntimeRoot;
  readonly rootLease: AnalysisCleanupLease;
  readonly engine: string;
  readonly operation: string;
}

const bindWorkspaceFailure = (
  pending: PendingFirmwareCleanup,
  failure: AnalysisError,
): AnalysisError => {
  pending.rootLease.bindCleanupError(failure);
  return failure;
};

interface FirmwareCleanupAttempt {
  readonly failure: AnalysisError | undefined;
  readonly executionBlocked: boolean;
  readonly cancelled?: AbortedWait;
}

const combineCleanupFailures = (
  failures: readonly AnalysisError[],
): AnalysisError | undefined => {
  if (failures.length < 2) return failures[0];
  return providerCleanupErrorFromFailures(
    "firmware",
    failures,
    {
      reason: "Multiple owned firmware resources could not be cleaned",
      failures: failures.map((failure) => ({
        engine:
          failure instanceof ProviderAdapterError
            ? failure.providerId
            : "firmware",
        operation:
          failure instanceof ProviderAdapterError
            ? failure.operation
            : "close_firmware",
        resources: [...failure.cleanupResources],
        reason: failure.diagnostics?.reason ?? failure.message,
      })),
    },
    { operation: "close_firmware" },
  );
};
const limitations = [
  "Signature matches and reported sizes do not establish partition validity, encryption or runtime mappings. Binwalk may infer unknown lengths before emitting its report.",
  "Only Linux is supported by this integration. One worker, inherited per-process address-space/file-size/CPU limits and a deadline constrain execution; staging byte and entry budgets are polled and may transiently overshoot. Limits are not aggregate process-memory or filesystem quotas.",
  "Unblob's default sandbox and skip rules remain enabled. Missing external extractors, unknown chunks, encrypted chunks and depth limits yield partial coverage. Extracted code is never executed; only regular files are published, without executable permission bits.",
  "extraction_gaps lists regions that were carved or left unextracted and names extractor dependencies the producer reported as missing. A listed gap does not mean the target is corrupt or that a retained region is empty.",
  "The actual launcher executable is hashed. Interpreter, shared libraries and installed Python package dependencies are not independently attested; source revision remains unknown for caller-supplied builds.",
] as const;

const UNBLOB_LINK_TARGET_LIMITATION =
  "Symlink link_target values are read from Unblob's extracted tree, not from the firmware's filesystem metadata. Unblob rewrites absolute targets relative to the extraction root, so a relative link_target may have been stored as an absolute path in the image.";

const publishedSymlinks = (result: unknown): boolean => {
  const parsed = firmwareResultSchemas.extract_firmware.safeParse(result);
  return (
    parsed.success &&
    parsed.data.unpublished_entries.some((entry) => entry.kind === "symlink")
  );
};

export class FirmwareProvider implements FirmwareAnalysisPort {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #closing: Promise<void> | undefined;
  readonly #files = new FirmwareFileAccess();
  readonly #pendingCleanup = new Map<string, PendingFirmwareCleanup>();
  constructor(
    readonly environment: Readonly<
      Record<string, string | undefined>
    > = process.env,
    readonly launcher?: FirmwareLauncher,
    readonly host: HostPlatform = HOST_PLATFORM,
  ) {}

  async execute(
    request: FirmwareRequest,
    options?: ExecutionOptions,
  ): Promise<Outcome> {
    if (this.#closed)
      return err(cancelledBy(request.operation, OwnerCancellation.ownerClosed));
    const predecessor = this.#tail;
    let release = () => {};
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waited = await waitForAbortable(predecessor, options?.signal);
    if (waited instanceof AbortedWait) {
      void predecessor.then(release);
      return err(cancelledBy(request.operation, waited));
    }
    try {
      if (this.#closed)
        return err(
          cancelledBy(request.operation, OwnerCancellation.ownerClosed),
        );
      const cleanup = await this.#retryCleanup(options?.signal);
      if (cleanup.cancelled !== undefined)
        return err(cancelledBy(request.operation, cleanup.cancelled));
      if (cleanup.executionBlocked && cleanup.failure !== undefined)
        return err(cleanup.failure);
      return await this.#execute(request, options);
    } finally {
      release();
    }
  }

  close(): Promise<void> {
    this.#closed = true;
    return (this.#closing ??= this.#close().finally(() => {
      this.#closing = undefined;
    }));
  }

  async #close(): Promise<void> {
    await this.#tail;
    const failures: AnalysisError[] = [];
    try {
      await this.#files.close();
    } catch (cause: unknown) {
      failures.push(
        classifyProviderFailure(
          cause,
          firmwareFailureDialect({
            engine: "firmware",
            operation: "close_firmware",
          }),
        ),
      );
    }
    const workspace = await this.#retryWorkspaceCleanup();
    if (workspace.failure !== undefined) failures.push(workspace.failure);
    const failure = combineCleanupFailures(failures);
    if (failure !== undefined) throw failure;
  }

  async #retryCleanup(signal?: AbortSignal): Promise<FirmwareCleanupAttempt> {
    let fileFailure: AnalysisError | undefined;
    try {
      const waited = await waitForAbortable(this.#files.retryCleanup(), signal);
      if (waited instanceof AbortedWait)
        return {
          failure: undefined,
          executionBlocked: true,
          cancelled: waited,
        };
    } catch (cause: unknown) {
      fileFailure = classifyProviderFailure(
        cause,
        firmwareFailureDialect({
          engine: "firmware",
          operation: "close_firmware",
        }),
      );
    }
    const workspace = await this.#retryWorkspaceCleanup(signal);
    if (workspace.cancelled !== undefined)
      return {
        failure: fileFailure,
        executionBlocked: true,
        cancelled: workspace.cancelled,
      };
    return {
      failure: combineCleanupFailures([
        ...(fileFailure === undefined ? [] : [fileFailure]),
        ...(workspace.failure === undefined ? [] : [workspace.failure]),
      ]),
      executionBlocked: fileFailure !== undefined || workspace.executionBlocked,
    };
  }

  async #retryWorkspaceCleanup(
    signal?: AbortSignal,
  ): Promise<FirmwareCleanupAttempt> {
    const failures: AnalysisError[] = [];
    let executionBlocked = false;
    for (const [path, pending] of this.#pendingCleanup) {
      try {
        const stopped = await waitForAbortable(
          Promise.resolve(pending.supervisor?.stop()),
          signal,
        );
        if (stopped instanceof AbortedWait)
          return {
            failure: combineCleanupFailures(failures),
            executionBlocked: true,
            cancelled: stopped,
          };
        if (stopped?.status === "incomplete") {
          executionBlocked = true;
          failures.push(
            bindWorkspaceFailure(
              pending,
              new ProviderCleanupError(
                pending.engine,
                [path],
                { reason: stopped.reason },
                { operation: pending.operation },
              ),
            ),
          );
          continue;
        }
        delete pending.supervisor;
      } catch (cause: unknown) {
        executionBlocked = true;
        failures.push(
          bindWorkspaceFailure(
            pending,
            new ProviderCleanupError(
              pending.engine,
              [path],
              {
                reason: errorMessage(cause),
              },
              { operation: pending.operation, cause },
            ),
          ),
        );
        continue;
      }
      try {
        if (pending.tree !== undefined) {
          await pending.tree.lease.release();
          delete pending.tree;
        }
      } catch (cause: unknown) {
        failures.push(
          bindWorkspaceFailure(
            pending,
            new ProviderCleanupError(
              pending.engine,
              [path, pending.tree?.tree.outputRoot ?? path],
              {
                reason: errorMessage(cause),
              },
              { operation: pending.operation, cause },
            ),
          ),
        );
      }
      if (pending.tree !== undefined) continue;
      try {
        await pending.rootLease.release();
        this.#pendingCleanup.delete(path);
      } catch (cause: unknown) {
        failures.push(
          bindWorkspaceFailure(
            pending,
            new ProviderCleanupError(
              pending.engine,
              [path],
              {
                reason: errorMessage(cause),
              },
              { operation: pending.operation, cause },
            ),
          ),
        );
      }
    }
    return { failure: combineCleanupFailures(failures), executionBlocked };
  }

  async #execute(
    request: FirmwareRequest,
    options?: ExecutionOptions,
  ): Promise<Outcome> {
    const environment = snapshotEnvironment(
      this.environment,
      this.host.platform,
    );
    let root: PrivateRuntimeRoot | undefined;
    let rootLease: AnalysisCleanupLease | undefined;
    const engineName = FIRMWARE_OPERATION_ENGINES[request.operation];
    const withCaller = (phase: FirmwareDeadline) =>
      options?.signal === undefined
        ? phase.signal
        : AbortSignal.any([options.signal, phase.signal]);
    // Extraction and publication have separate budgets: publication time depends on the
    // destination filesystem, so it must not be charged to the extraction deadline.
    const analysisTimeoutMs =
      request.input.analysis_timeout_ms ?? DEFAULT_FIRMWARE_ANALYSIS_TIMEOUT_MS;
    let deadline = startFirmwareDeadline("analysis", analysisTimeoutMs);
    let signal = withCaller(deadline);
    let outcome: Outcome;
    try {
      if (isAborted(signal))
        throw firmwareSignalInterruption(request.operation, signal, deadline);
      if (request.operation === "extract_firmware")
        await SafeOutputTree.checkDestination(
          request.input.output_directory,
        ).catch((cause: unknown) => {
          throw outputDirectoryAdmissionRefusal(
            request.operation,
            "output_directory",
            cause,
          );
        });
      const command = await resolveFirmwareCommand(
        environment,
        engineName,
        request.operation,
        this.#files,
        this.host.platform,
        signal,
      );
      root = await PrivateRuntimeRoot.create({ prefix: "rea-firmware-" });
      const ownedRoot = root;
      const ownedRootLease = new AnalysisCleanupLease(() => ownedRoot.close());
      rootLease = ownedRootLease;
      const target = await this.#files.snapshot(request, root.path, signal);
      const { command: limiter } = await admitLinuxLimiter({
        environment,
        configurationKey: "REA_FIRMWARE_PRLIMIT_COMMAND",
        subject: `running ${engineName}`,
        signal,
        operation: request.operation,
        provider: engineName,
        probe: async (selected, arguments_) => {
          const output = await runFirmwareCommand({
            engine: engineName,
            operation: request.operation,
            fileSizeCeiling: command.fileSizeCeiling,
            command: selected.invocationPath,
            limiter: selected.invocationPath,
            args: arguments_,
            cwd: ownedRoot.path,
            environment,
            signal,
            deadline,
            resources: this.#files.resources,
            limiterProbe: true,
            retainCleanup: (supervisor) => {
              this.#pendingCleanup.set(ownedRoot.path, {
                supervisor,
                root: ownedRoot,
                rootLease: ownedRootLease,
                engine: engineName,
                operation: request.operation,
              });
            },
            ...(this.launcher === undefined ? {} : { launcher: this.launcher }),
          });
          const { text } = output.stdout;
          return {
            stdout: text,
            capturedOutput: firmwareExecutionOutput(output),
          };
        },
      });
      const run = async (
        args: readonly string[],
        outputBudget?: FirmwareStagingBudget,
      ) => {
        for (const selected of [command.command, limiter])
          await assertArtifactCommandPath(selected, request.operation, {
            signal,
          });
        const output = await runFirmwareCommand({
          engine: engineName,
          operation: request.operation,
          fileSizeCeiling: command.fileSizeCeiling,
          command: command.command.invocationPath,
          limiter: limiter.invocationPath,
          args,
          cwd: root?.path ?? "",
          environment,
          signal,
          deadline,
          resources: this.#files.resources,
          retainCleanup: (supervisor) => {
            this.#pendingCleanup.set(ownedRoot.path, {
              supervisor,
              root: ownedRoot,
              rootLease: ownedRootLease,
              engine: engineName,
              operation: request.operation,
            });
          },
          ...(this.launcher === undefined ? {} : { launcher: this.launcher }),
          ...(outputBudget === undefined
            ? {}
            : { outputBudget, acceptReportedExtractionFailure: true }),
        });
        for (const selected of [command.command, limiter])
          await assertArtifactCommandPath(selected, request.operation, {
            capturedOutput: firmwareExecutionOutput(output),
          });
        return output;
      };
      const versionRun = await run(["--version"]);
      const version = versionRun.stdout.text.trim();
      if (versionRun.stdout.bytes > 1024)
        throw firmwareToolUnavailable(
          engineName,
          request.operation,
          `Tool version banner is ${String(versionRun.stdout.bytes)} bytes; expected a short ${engineName} version line.`,
        );
      const admitted = admitFirmwareVersion(engineName, version);
      if (admitted.status === "unsupported" || admitted.status === "unresolved")
        throw firmwareToolUnavailable(
          engineName,
          request.operation,
          admitted.message,
        );
      const engine = {
        name: engineName,
        version: admitted.version,
        executable_path: command.command.resolvedPath,
        executable_sha256: command.sha256,
        source_revision: null,
        worker_count: 1 as const,
      };
      const reportPath = join(root.path, "report.json");
      let result: unknown;
      let raw: unknown;
      if (request.operation === "inspect_firmware_regions") {
        const processRun = await run([
          "--quiet",
          "--search-all",
          "--threads",
          "1",
          "--log",
          reportPath,
          target.inputPath,
        ]);
        const report = await readFirmwareCommandReport({
          path: reportPath,
          engine: engineName,
          operation: request.operation,
          execution: processRun,
          files: this.#files,
          fileSizeCeiling: command.fileSizeCeiling,
          signal,
          deadline,
        });
        result = firmwareResultSchemas.inspect_firmware_regions.parse({
          analysis_timeout_ms: analysisTimeoutMs,
          engine,
          input_size: target.size,
          regions: normalizeBinwalkReport(
            report,
            target.inputPath,
            target.size,
          ),
          coverage: "signature_scan",
        });
        raw = { report, execution: processRun, version_execution: versionRun };
      } else {
        const outputRoot = join(root.path, "extracted");
        const outputBudget = {
          bytes: request.input.max_output_bytes,
          entries: request.input.max_output_files,
        };
        const processRun = await run(
          [
            "--process-num",
            "1",
            "--depth",
            String(request.input.max_depth),
            "--randomness-depth",
            "0",
            "--report",
            reportPath,
            "--log",
            join(root.path, "unblob.log"),
            "--extract-dir",
            outputRoot,
            target.inputPath,
          ],
          { root: outputRoot, ...outputBudget },
        );
        const report = await readFirmwareCommandReport({
          path: reportPath,
          engine: engineName,
          operation: request.operation,
          execution: processRun,
          files: this.#files,
          fileSizeCeiling: command.fileSizeCeiling,
          outputBudget,
          signal,
          deadline,
        });
        const normalized = normalizeUnblobReport(report, {
          inputPath: target.inputPath,
          outputRoot,
          ...target.selection,
          maxDepth: request.input.max_depth,
        });
        if (processRun.exit_code === 1 && normalized.diagnostics.length === 0)
          throw new AnalysisOutputError(
            request.operation,
            "Unblob failed without a reported extraction diagnostic",
          );
        const entries = await inventoryFirmwareOutput(
          outputRoot,
          request.input.max_output_bytes,
          request.input.max_output_files,
          firmwareFileSizeCap(command.fileSizeCeiling, outputBudget).bytes,
          request.operation,
          signal,
          deadline,
        );
        // The inventory can finish after its deadline expired; an expired
        // extraction must not publish under the fresh publication budget.
        const interruption = firmwarePhaseInterruption(
          request.operation,
          signal,
          deadline,
        );
        if (interruption !== undefined) throw interruption;
        deadline = startFirmwareDeadline(
          "publication",
          request.input.publication_timeout_ms,
        );
        signal = withCaller(deadline);
        result = await publishFirmwareExtraction({
          analysisTimeoutMs,
          files: this.#files,
          workspacePath: root.path,
          deadline,
          outputDirectory: request.input.output_directory,
          entries,
          normalized,
          selection: target.selection,
          maxDepth: request.input.max_depth,
          engine,
          signal,
          retainCleanup: (tree, lease, failure) => {
            ownedRootLease.bindCleanupError(failure);
            const pending: PendingFirmwareCleanup = this.#pendingCleanup.get(
              ownedRoot.path,
            ) ?? {
              root: ownedRoot,
              rootLease: ownedRootLease,
              engine: engineName,
              operation: request.operation,
            };
            pending.tree = { tree, lease };
            this.#pendingCleanup.set(ownedRoot.path, pending);
          },
        });
        raw = { report, execution: processRun, version_execution: versionRun };
      }
      const catalog =
        engineName === "binwalk"
          ? BINWALK_PROVIDER_IDENTITY
          : UNBLOB_PROVIDER_IDENTITY;
      outcome = ok(
        createAnalysisExecution(
          result,
          { ...catalog, version: admitted.version },
          {
            subject: target.subject,
            rawResult: raw,
            limitations: [
              ...limitations,
              ...(engineName === "unblob" && publishedSymlinks(result)
                ? [UNBLOB_LINK_TARGET_LIMITATION]
                : []),
              ...(admitted.status === "compatible"
                ? [admitted.limitation]
                : []),
            ],
            locations: [
              {
                kind: "file-offset-range",
                start: target.selection.offset,
                end: target.selection.offset + target.selection.length,
              },
            ],
          },
        ),
      );
    } catch (cause: unknown) {
      outcome = err(
        classifyProviderFailure(
          cause,
          firmwareFailureDialect({
            engine: engineName,
            operation: request.operation,
            phase: { signal, deadline },
          }),
        ),
      );
    }
    const finished = await finishFirmwareWorkspace(
      root,
      outcome,
      engineName,
      request,
      rootLease,
      signal,
      deadline,
    );
    if (
      !finished.ok &&
      finished.error.cleanupIncomplete &&
      root !== undefined &&
      rootLease !== undefined &&
      finished.error.cleanupResources.includes(root.path) &&
      !this.#pendingCleanup.has(root.path)
    )
      this.#pendingCleanup.set(root.path, {
        root,
        rootLease,
        engine: engineName,
        operation: request.operation,
      });
    if (
      !finished.ok &&
      root !== undefined &&
      rootLease !== undefined &&
      finished.error.cleanupResources.includes(root.path)
    )
      rootLease.bindCleanupError(finished.error);
    if (finished.ok) {
      const interruption = firmwarePhaseInterruption(
        request.operation,
        signal,
        deadline,
      );
      if (interruption !== undefined)
        return err(
          interruption.retainPartialObservation(
            completedFirmwareObservation(finished.value),
          ),
        );
    }
    return finished;
  }
}

const finishFirmwareWorkspace = async (
  root: { readonly path: string; close(): Promise<void> } | undefined,
  outcome: Outcome,
  engineName: string,
  request: FirmwareRequest,
  rootLease: AnalysisCleanupLease | undefined,
  signal: AbortSignal,
  deadline: FirmwareDeadline,
): Promise<Outcome> => {
  if (
    !outcome.ok &&
    outcome.error.cleanupIncomplete &&
    (root === undefined || outcome.error.cleanupResources.includes(root.path))
  )
    return outcome;
  try {
    await rootLease?.release();
  } catch (cause: unknown) {
    const cleanup = new ProviderCleanupError(
      engineName,
      [
        root?.path ?? "unknown",
        ...(outcome.ok && request.operation === "extract_firmware"
          ? [request.input.output_directory]
          : []),
      ],
      { reason: errorMessage(cause) },
      {
        cause,
        operation: request.operation,
        ...(outcome.ok
          ? {
              partialObservation: completedFirmwareObservation(outcome.value),
            }
          : outcome.error.partialObservation === undefined
            ? {}
            : { partialObservation: outcome.error.partialObservation }),
      },
    );
    rootLease?.bindCleanupError(cleanup);
    const primary = outcome.ok
      ? firmwarePhaseInterruption(request.operation, signal, deadline)
      : undefined;
    if (outcome.ok && primary !== undefined) {
      primary.retainPartialObservation(
        completedFirmwareObservation(outcome.value),
      );
      return err(
        analysisErrorWithCleanupDependencies(
          primary,
          cleanup,
          request.operation,
        ),
      );
    }
    return err(
      outcome.ok
        ? cleanup
        : analysisErrorWithCleanupDependencies(
            outcome.error,
            cleanup,
            request.operation,
          ),
    );
  }
  return outcome;
};

const completedFirmwareObservation = (
  execution: AnalysisExecution,
): FirmwarePartialObservation => ({
  kind: "firmware",
  result: execution.result,
  provenance: ownedJsonValueSchema.parse({
    raw_result: execution.rawResult,
    provider: execution.provider,
    subject: execution.subject,
    locations: execution.locations,
    limitations: execution.limitations,
    ...(execution.analysisProfile === undefined
      ? {}
      : { analysis_profile: execution.analysisProfile }),
  }),
});
