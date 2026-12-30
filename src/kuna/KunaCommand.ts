import { createHash, randomUUID } from "node:crypto";
import { open, stat } from "node:fs/promises";
import type { Writable } from "node:stream";

import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import { Deadline } from "../domain/deadline.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { analysisErrorWithCleanupFailure } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  assertArtifactReadActive,
  artifactFileCompletion,
  artifactFilePrimaryFacts,
  bindArtifactFileCleanup,
  withArtifactFileHandle,
  type ArtifactResourceScope,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import { hashStableFile } from "../filesystem/StableFileHash.js";
import { assertArtifactCommandPath } from "../process/ArtifactCommandPath.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessSnapshot,
  ProviderProcessSupervisor,
  SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import {
  kunaChildEnvironment,
  kunaInstallationFailureDiagnostics,
  type KunaInstallation,
  type KunaResourceScope,
} from "./KunaInstallation.js";
import { kunaDeadlineTimeout, type KunaDeadline } from "./KunaConfiguration.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";
import {
  comparableKunaExternalSpecs,
  identifyKunaExternalSpecs,
  kunaExternalSpecParameter,
  sameKunaExternalSpecs,
  type KunaSpecCloseOwner,
} from "./KunaSpecIdentity.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { errorMessage } from "../kernel/errorMessage.js";

export const KUNA_INVENTORY_OUTPUT_BYTES = 128 * 1024 * 1024;

export type KunaProcessLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

interface KunaCommandRequest {
  readonly installation: KunaInstallation;
  readonly arguments: readonly string[];
  readonly workspace: string;
  readonly operation: string;
  readonly timeoutMs: number;
  readonly deadline: KunaDeadline;
  readonly outputBytes: number;
  readonly stdout?: Writable | undefined;
  readonly signal: AbortSignal;
  readonly retainFailedFileClose: (
    owner: KunaSpecCloseOwner,
    resource: string,
  ) => AnalysisCleanupLease;
  readonly trackSpecScan?: <T>(work: () => Promise<T>) => Promise<T>;
  readonly launcher?: KunaProcessLauncher | undefined;
}

type KunaCommandOutcome =
  | { readonly kind: "ok"; readonly snapshot: ProviderProcessSnapshot }
  | {
      readonly kind: "failed";
      readonly error: AnalysisError;
      readonly fileCleanupFailure?: RegularFileCleanupFailure;
    }
  | {
      readonly kind: "retained";
      readonly processResources: readonly string[];
      readonly error: ProviderCleanupError;
      readonly owner: ProviderProcessSupervisor | undefined;
    };

const bindRetainedFileClose = (
  failure: RegularFileCleanupFailure,
  error: AnalysisError,
): void => {
  if (failure.retainedClose instanceof AnalysisCleanupLease)
    new AnalysisCleanupLeaseGroup(error, [failure.retainedClose]);
};

export const kunaFileCleanupError = (
  failure: RegularFileCleanupFailure,
  operation: string,
): AnalysisError => {
  const diagnostics = kunaInstallationFailureDiagnostics(failure);
  const cancellation = regularFileCancellation(failure);
  if (cancellation !== undefined) {
    const error = cancelledBy(operation, carriedReason(cancellation.reason), {
      diagnostics,
      cleanup: {
        reason: errorMessage(failure.cleanupCause),
        resources: [failure.path],
      },
    });
    bindRetainedFileClose(failure, error);
    return error;
  }
  const cleanup = new ProviderCleanupError(
    KUNA_PROVIDER_ID,
    [failure.path],
    { reason: errorMessage(failure.cleanupCause), ...diagnostics },
    { cause: failure, operation },
  );
  if (failure.outcome.kind === "completed") {
    bindRetainedFileClose(failure, cleanup);
    return cleanup;
  }
  const primaryCause = failure.outcome.cause;
  const primary =
    primaryCause instanceof AnalysisError
      ? primaryCause
      : new ProviderAdapterError(KUNA_PROVIDER_ID, operation, {
          cause: primaryCause,
          diagnostics,
          userMessage: `Kuna ${operation} failed: ${errorMessage(primaryCause)}`,
        });
  const composed = analysisErrorWithCleanupFailure(primary, cleanup, operation);
  const reported =
    diagnostics === undefined
      ? composed
      : composed.retainDiagnostics(diagnostics);
  bindRetainedFileClose(failure, reported);
  return reported;
};

const kunaRetainedResourceCleanupError = (
  cause: ArtifactReaderFailure,
  operation: string,
): ProviderCleanupError | undefined => {
  if (cause.cleanupLeases === undefined || cause.cleanupLeases.length === 0)
    return undefined;
  const cleanup = new ProviderCleanupError(
    KUNA_PROVIDER_ID,
    cause.cleanup?.resources ?? [],
    { reason: errorMessage(cause) },
    { cause, operation },
  );
  bindArtifactFileCleanup(cause, cleanup);
  return cleanup;
};

export const kunaInstallationDialect = (
  operation: string,
  resources: KunaResourceScope,
  unclassified: ProviderFailureDialect["unclassified"],
): ProviderFailureDialect => ({
  providerId: KUNA_PROVIDER_ID,
  operation,
  recognise: (cause) => {
    if (cause instanceof ArtifactReaderFailure) {
      const retained = kunaRetainedResourceCleanupError(cause, operation);
      if (retained !== undefined) return retained;
    }
    if (!(cause instanceof RegularFileCleanupFailure))
      return resources.installationCancellationError(cause, operation);
    const error = kunaFileCleanupError(cause, operation);
    resources.bindFailure(cause, error);
    return error;
  },
  unclassified,
});

const verifiedExecutables = new Map<
  string,
  { readonly identity: string; readonly sha256: string }
>();

export const verifyKunaExecutableDigest = async (
  installation: KunaInstallation,
  signal: AbortSignal,
  operation: string,
  retainFailedFileClose: KunaCommandRequest["retainFailedFileClose"],
): Promise<string | undefined> => {
  const invocationPath = installation.configuration.command;
  await assertArtifactCommandPath(
    { invocationPath, resolvedPath: installation.executable },
    operation,
  );
  const status = await stat(invocationPath, { bigint: true });
  const identity = [
    status.dev,
    status.ino,
    status.size,
    status.mtimeNs,
    status.ctimeNs,
  ].join(":");
  const known = verifiedExecutables.get(invocationPath);
  let sha256 = known?.identity === identity ? known.sha256 : undefined;
  if (sha256 === undefined) {
    sha256 = (
      await hashStableFile(invocationPath, {
        signal,
        retainFailedClose: (owner) =>
          retainFailedFileClose(owner, invocationPath),
      })
    ).sha256;
    verifiedExecutables.set(invocationPath, { identity, sha256 });
  }
  return sha256 === installation.sha256 ? undefined : sha256;
};

const kunaOperationTimeout = (
  request: KunaCommandRequest,
  details?: Parameters<typeof kunaDeadlineTimeout>[3],
): AnalysisTimeoutError =>
  kunaDeadlineTimeout(
    request.operation,
    request.deadline,
    ["kuna", ...request.arguments.slice(0, 1)].join(" "),
    details,
  );

const preSpawnCheckFailure = (
  cause: unknown,
  request: KunaCommandRequest,
  userMessage: string,
): KunaCommandOutcome => {
  if (cause instanceof RegularFileCleanupFailure)
    return {
      kind: "failed",
      error: kunaFileCleanupError(cause, request.operation),
      fileCleanupFailure: cause,
    };
  if (cause instanceof ArtifactReaderFailure) {
    const retained = kunaRetainedResourceCleanupError(cause, request.operation);
    if (retained !== undefined) return { kind: "failed", error: retained };
  }
  const cancellation = regularFileCancellation(cause);
  return {
    kind: "failed",
    error:
      cause instanceof AnalysisError
        ? cause
        : cancellation !== undefined
          ? cancelledBy(request.operation, carriedReason(cancellation.reason))
          : new ProviderAdapterError(KUNA_PROVIDER_ID, request.operation, {
              cause,
              userMessage: `${userMessage}: ${errorMessage(cause)}`,
            }),
  };
};

const verifyKunaSpecTrees = async (
  request: KunaCommandRequest,
  budget: Deadline,
): Promise<KunaCommandOutcome | undefined> => {
  const { installation } = request;
  const selected = installation.configuration.externalSpecs;
  if (selected.length === 0) return undefined;
  const committed = installation.externalSpecIdentities;
  const scan = () =>
    identifyKunaExternalSpecs(selected, {
      operation: request.operation,
      deadline: request.deadline,
      budget,
      platform: installation.configuration.platform,
      signal: request.signal,
      committed,
      retainFailedClose: request.retainFailedFileClose,
    });
  let observed: Awaited<ReturnType<typeof scan>>;
  try {
    observed = await (request.trackSpecScan?.(scan) ?? scan());
  } catch (cause: unknown) {
    return preSpawnCheckFailure(
      cause,
      request,
      "Cannot read the Kuna specification tree",
    );
  }
  if (sameKunaExternalSpecs(kunaExternalSpecParameter(committed), observed))
    return undefined;
  return {
    kind: "failed",
    error: new ProviderAdapterError(KUNA_PROVIDER_ID, request.operation, {
      userMessage:
        "The Kuna specification tree no longer matches the analysis profile committed for this session; reopen the target to analyze it with the current specifications.",
      diagnostics: {
        reason: "spec_identity_diverged",
        committed_external_specs: comparableKunaExternalSpecs(committed),
        observed_external_specs: comparableKunaExternalSpecs(observed),
      },
    }),
  };
};

export const runKunaCommand = async (
  request: KunaCommandRequest,
): Promise<KunaCommandOutcome> => {
  const { installation } = request;
  try {
    const changed = await verifyKunaExecutableDigest(
      installation,
      request.signal,
      request.operation,
      request.retainFailedFileClose,
    );
    if (changed !== undefined)
      return {
        kind: "failed",
        error: new ProviderAdapterError(KUNA_PROVIDER_ID, request.operation, {
          userMessage: `${installation.executable} changed after this target was opened; reopen the target so REA probes the current Kuna executable.`,
          diagnostics: {
            expected_sha256: installation.sha256,
            observed_sha256: changed,
          },
        }),
      };
  } catch (cause: unknown) {
    return preSpawnCheckFailure(
      cause,
      request,
      `Cannot verify ${installation.executable}`,
    );
  }
  const budget = Deadline.after(request.timeoutMs);
  if (budget.remainingMs() === 0)
    return { kind: "failed", error: kunaOperationTimeout(request) };
  const specs = await verifyKunaSpecTrees(request, budget);
  if (specs !== undefined) return specs;
  if (budget.remainingMs() === 0)
    return { kind: "failed", error: kunaOperationTimeout(request) };
  try {
    const snapshot = await runOwnedCommand(
      {
        command: installation.configuration.command,
        arguments: request.arguments,
        runId: `rea-kuna-${randomUUID()}`,
        ...(installation.script ? { expectedCommand: null } : {}),
        cwd: request.workspace,
        hostEnvironment: kunaChildEnvironment(installation.configuration),
        env: { TMPDIR: request.workspace },
      },
      {
        timeoutMs: Math.max(1, budget.remainingMs()),
        diagnosticBytes: request.outputBytes,
        ...(request.stdout === undefined ? {} : { stdout: request.stdout }),
      },
      {
        signal: request.signal,
        ...(request.launcher === undefined
          ? {}
          : { launcher: request.launcher }),
      },
    );
    if (request.stdout === undefined && snapshot.stdout.invalidUtf8 === true)
      return {
        kind: "failed",
        error: new AnalysisOutputError(
          request.operation,
          "Kuna stdout is not valid UTF-8",
          {
            diagnostics: { stdout_invalid_utf8: true },
            capturedOutput: capturedKunaOutput(snapshot),
          },
        ),
      };
    return { kind: "ok", snapshot };
  } catch (cause: unknown) {
    return commandFailure(cause, request);
  }
};

export interface KunaInputPrefix {
  readonly probeBytes: number;
  readonly length: (head: Buffer) => number;
}

interface KunaCopiedInput {
  readonly sha256: string;
  readonly bytes: number;
  readonly prefix: Buffer;
}

export const kunaCopyFailureFacts = (cause: unknown) => {
  const primary = artifactFilePrimaryFacts(cause);
  return {
    ...primary,
    completion:
      primary.origin === "owned-or-classified"
        ? artifactFileCompletion(primary.cause)
        : undefined,
  };
};

const copyIO = async <Value>(
  operation: () => Promise<Value>,
): Promise<Value> => {
  try {
    return await operation();
  } catch (cause: unknown) {
    throw new ArtifactReaderFailure("io", errorMessage(cause), { cause });
  }
};

export const copyAndHash = async (
  source: string,
  destination: string,
  options: {
    readonly signal: AbortSignal;
    readonly resources: ArtifactResourceScope;
    readonly keep?: KunaInputPrefix;
  },
): Promise<KunaCopiedInput> =>
  options.resources.run(async () => {
    const { signal, resources, keep } = options;
    assertArtifactReadActive(signal);
    const input = await copyIO(() => open(source, "r"));
    return withArtifactFileHandle(
      source,
      input,
      resources,
      signal,
      async (input) => {
        assertArtifactReadActive(signal);
        const output = await copyIO(() => open(destination, "wx", 0o600));
        return withArtifactFileHandle(
          destination,
          output,
          resources,
          signal,
          async (output) => {
            const hash = createHash("sha256");
            let bytes = 0;
            const kept: Buffer[] = [];
            let keptBytes = 0;
            let wanted: number | undefined = keep === undefined ? 0 : undefined;
            const decide = (prefix: KunaInputPrefix) => {
              wanted = Math.max(
                0,
                prefix.length(Buffer.concat(kept, keptBytes)),
              );
            };
            const scratch = Buffer.allocUnsafe(64 * 1024);
            while (true) {
              assertArtifactReadActive(signal);
              const { bytesRead } = await copyIO(() =>
                input.read(scratch, 0, scratch.length, null),
              );
              assertArtifactReadActive(signal);
              if (bytesRead === 0) break;
              const chunk = scratch.subarray(0, bytesRead);
              let written = 0;
              while (written < bytesRead) {
                assertArtifactReadActive(signal);
                const { bytesWritten } = await copyIO(() =>
                  output.write(chunk, written, bytesRead - written, null),
                );
                if (bytesWritten === 0)
                  throw new ArtifactReaderFailure(
                    "io",
                    "File copy made no write progress",
                  );
                written += bytesWritten;
                assertArtifactReadActive(signal);
              }
              hash.update(chunk);
              bytes += bytesRead;
              if (
                keep !== undefined &&
                (wanted === undefined || keptBytes < wanted)
              ) {
                const take =
                  wanted === undefined
                    ? bytesRead
                    : Math.min(bytesRead, wanted - keptBytes);
                kept.push(Buffer.from(chunk.subarray(0, take)));
                keptBytes += take;
                if (wanted === undefined && keptBytes >= keep.probeBytes)
                  decide(keep);
              }
            }
            if (keep !== undefined && wanted === undefined) decide(keep);
            assertArtifactReadActive(signal);
            return {
              sha256: hash.digest("hex"),
              bytes,
              prefix: Buffer.concat(kept, Math.min(wanted ?? 0, keptBytes)),
            };
          },
        );
      },
    );
  }, options.signal);

const capturedKunaOutput = (
  snapshot: ProviderProcessSnapshot | null,
  failureReason?: OwnedCommandFailure["reason"],
): AnalysisCapturedOutput | undefined => {
  if (snapshot === null) return undefined;
  const text = snapshot.stdout.text;
  let start = Math.max(0, text.length - 4096);
  if (start > 0 && (text.codePointAt(start - 1) ?? 0) > 0xffff) start += 1;
  return {
    stdout: failureReason === "output-limit" ? "" : text.slice(start),
    stderr: snapshot.stderr.text,
    truncated:
      snapshot.diagnosticTruncated === true ||
      snapshot.outputIncomplete === true ||
      start > 0,
    stdout_bytes: snapshot.stdout.observedBytes,
    stderr_bytes: snapshot.stderr.observedBytes,
    exit_code: snapshot.exitCode ?? null,
    signal: snapshot.signal ?? null,
  };
};

const kunaErrorText = (stderr: string | undefined): string | undefined => {
  const lines = stderr?.trim().split("\n") ?? [];
  const error = lines.findLastIndex((line) => line.startsWith("error:"));
  if (error === -1) return lines.at(-1);
  const usage = lines.findIndex(
    (line, index) => index > error && line.startsWith("usage:"),
  );
  return lines.slice(error, usage === -1 ? undefined : usage).join("\n");
};

const commandFailure = (
  cause: unknown,
  request: KunaCommandRequest,
): KunaCommandOutcome => {
  const { operation } = request;
  const subcommand = request.arguments[0] ?? "";
  if (!(cause instanceof OwnedCommandFailure))
    return {
      kind: "failed",
      error: new ProviderAdapterError(KUNA_PROVIDER_ID, operation, {
        cause,
        userMessage: `Cannot run ${request.installation.executable}: ${errorMessage(cause)}`,
      }),
    };
  const capturedOutput = capturedKunaOutput(cause.snapshot, cause.reason);
  const details = {
    cause,
    ...(capturedOutput === undefined ? {} : { capturedOutput }),
  };
  let primary: AnalysisError;
  if (cause.reason === "cancelled")
    primary = cancelledBy(
      operation,
      carriedReason(cause.cancellation?.reason),
      capturedOutput === undefined ? undefined : { capturedOutput },
    );
  else if (cause.reason === "timeout")
    primary = kunaOperationTimeout(request, details);
  else if (cause.reason === "output-limit")
    primary = new AnalysisResourceConstraintError(
      operation,
      "memory",
      `kuna ${subcommand} wrote more than ${String(request.outputBytes)} bytes of output.`,
      { output_limit_bytes: request.outputBytes },
      {
        ...details,
        ...fixedAllowanceOptions(
          `The kuna ${subcommand} output buffer`,
          "capture",
          {
            limit: request.outputBytes,
            unit: "bytes",
            narrowing: "Use another provider for this target.",
          },
        ),
      },
    );
  else {
    const exitCode = capturedOutput?.exit_code;
    primary = new ProviderAdapterError(KUNA_PROVIDER_ID, operation, {
      ...details,
      userMessage: `kuna ${subcommand} failed${exitCode === undefined || exitCode === null ? "" : ` with exit code ${String(exitCode)}`}: ${kunaErrorText(capturedOutput?.stderr) || cause.message}`,
    });
  }
  if (cause.cleanupFailure !== null)
    return {
      kind: "retained",
      processResources: cause.resources,
      error: new ProviderCleanupError(
        KUNA_PROVIDER_ID,
        [...cause.resources, request.workspace],
        { reason: cause.cleanupFailure },
        { ...details, operation, cleanupPrimary: primary },
      ),
      owner: cause.cleanupOwner,
    };
  return { kind: "failed", error: primary };
};
