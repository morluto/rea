import { isMissingPathError } from "../filesystem/isMissingPathError.js";
import {
  type AnalysisCleanupLease,
  type ArtifactResourceScope,
  ArtifactReaderFailure,
  artifactFileCancellationCause,
  bindArtifactFileCleanup,
} from "../resources/index.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import type { RegularFileState } from "../filesystem/RegularFile.js";
import {
  assertKunaProjectState,
  type KunaProjectFileStates,
} from "./KunaProjectState.js";
import { createReadStream } from "node:fs";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { AnalysisError } from "../domain/analysisErrorBase.js";
import { Deadline } from "../domain/deadline.js";
import {
  AnalysisArtifactChangedError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  observeStableFile,
  StableFileHashFailure,
} from "../filesystem/StableFileHash.js";
import type { KunaSpecCloseOwner } from "./KunaSpecIdentity.js";
import { prepareProcessOwnershipInspection } from "../process/ProcessOwnershipObservation.js";
import type { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import {
  copyAndHash,
  kunaCopyFailureFacts,
  KUNA_INVENTORY_OUTPUT_BYTES,
  kunaFileCleanupError,
  runKunaCommand,
  verifyKunaExecutableDigest,
  type KunaProcessLauncher,
} from "./KunaCommand.js";
import type { KunaDeadline } from "./KunaConfiguration.js";
import type { KunaInstallation } from "./KunaInstallation.js";
import { KUNA_DIAGNOSTIC_BYTES } from "./KunaLimits.js";
import {
  createKunaProjectSourceScanner,
  parseKunaExportSummary,
  parseKunaInventory,
  scanKunaProjectSource,
  type KunaExportSummary,
  type KunaInventory,
  type KunaProjectFunction,
} from "./KunaProjectFiles.js";
import { KUNA_PROVIDER_ID } from "./KunaRelease.js";
import {
  RegularFileCleanupFailure,
  regularFileCancellation,
} from "../filesystem/OwnedRegularFile.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type { TargetFunctionBounds } from "../domain/functionBounds.js";
import {
  kunaFunctionBoundsArguments,
  kunaFunctionBoundsChanged,
  kunaFunctionBoundsCopy,
} from "./KunaFunctionBounds.js";

export const KUNA_EXPORT_OPERATION = "kuna:decompile-project";

const INVENTORY_FILE = "functions.json";

export const kunaExportFileNames = (targetPath: string) => {
  const stem = basename(targetPath);
  return {
    c: `${stem}.c`,
    h: `${stem}.h`,
    asm: `${stem}.asm`,
    readme: "README.md",
    inventory: INVENTORY_FILE,
  } as const;
};

export interface KunaExportFile {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface KunaExportFiles {
  readonly c: KunaExportFile;
  readonly h: KunaExportFile;
  readonly asm: KunaExportFile;
  readonly readme: KunaExportFile;
  readonly inventory: KunaExportFile;
}

export interface KunaExport {
  readonly fileStates: KunaProjectFileStates;
  readonly files: KunaExportFiles;
  readonly summary: KunaExportSummary;
  readonly functions: readonly KunaProjectFunction[];
  readonly inventory: KunaInventory;
}

export interface KunaExportStatus {
  readonly phase: "inventory" | "decompiling" | "sealing";
  readonly inventory: KunaInventory | null;
}

export type KunaExportOutcome =
  | {
      readonly kind: "done";
      readonly result: Result<KunaExport, AnalysisError>;
      readonly fileCleanupFailure?: RegularFileCleanupFailure;
    }
  | {
      readonly kind: "retained";
      readonly error: ProviderCleanupError;
      readonly owner: ProviderProcessSupervisor | undefined;
    };

export interface KunaExportRequest {
  readonly installation: KunaInstallation;
  readonly targetPath: string;
  readonly targetSha256: string;
  readonly functionBounds: TargetFunctionBounds | undefined;
  readonly workspace: string;
  readonly output: string;
  readonly signal: AbortSignal;
  readonly copyResources: ArtifactResourceScope;
  readonly retainFailedFileClose: (
    owner: KunaSpecCloseOwner,
    resource: string,
  ) => AnalysisCleanupLease;
  readonly onStatus: (status: KunaExportStatus) => void;
  readonly launcher?: KunaProcessLauncher | undefined;
  readonly deadline: KunaDeadline;
}

const projectCacheFailure = (cause: unknown) =>
  new ProviderAdapterError(KUNA_PROVIDER_ID, KUNA_EXPORT_OPERATION, {
    cause,
    userMessage: `Kuna project cache failed: ${errorMessage(cause)}`,
  });

const projectCacheReadFailure = (read: ArtifactReaderFailure) => {
  const { completion } = kunaCopyFailureFacts(read);
  return read.reason === "cancelled" || completion?.cancellation !== undefined
    ? cancelledBy(
        KUNA_EXPORT_OPERATION,
        carriedReason(
          completion?.cancellation === undefined
            ? artifactFileCancellationCause(read)
            : completion.cancellation.reason,
        ),
      )
    : projectCacheFailure(read);
};

export const kunaExportFailureDialect = (
  signal: AbortSignal | undefined,
): ProviderFailureDialect => ({
  providerId: KUNA_PROVIDER_ID,
  operation: KUNA_EXPORT_OPERATION,
  recognise: (cause) => {
    if (cause instanceof RegularFileCleanupFailure)
      return kunaFileCleanupError(cause, KUNA_EXPORT_OPERATION);
    const cancellation = regularFileCancellation(cause);
    return cancellation === undefined
      ? undefined
      : cancelledBy(KUNA_EXPORT_OPERATION, carriedReason(cancellation.reason));
  },
  readCleanup: (read) => {
    const cleanup = new ProviderCleanupError(
      KUNA_PROVIDER_ID,
      read.cleanup.resources,
      { reason: read.cleanup.reason },
      { cause: read, operation: KUNA_EXPORT_OPERATION },
    );
    bindArtifactFileCleanup(read, cleanup);
    const { completion } = kunaCopyFailureFacts(read);
    if (completion !== undefined && completion.cancellation === undefined)
      return cleanup;
    return analysisErrorWithCleanupDependencies(
      projectCacheReadFailure(read),
      cleanup,
      KUNA_EXPORT_OPERATION,
    );
  },
  unclassified: (cause) => {
    if (cause instanceof ArtifactReaderFailure)
      return projectCacheReadFailure(cause);
    if (!(cause instanceof StableFileHashFailure) && signal?.aborted === true)
      return cancelledBy(KUNA_EXPORT_OPERATION, carriedReason(cause));
    return projectCacheFailure(cause);
  },
});

const unusable = (reason: string): KunaExportOutcome => ({
  kind: "done",
  result: err(
    new ProviderAdapterError(KUNA_PROVIDER_ID, KUNA_EXPORT_OPERATION, {
      userMessage: `Kuna's project export is not usable: ${reason}`,
    }),
  ),
});

const verifyKunaExecutable = async (
  installation: KunaInstallation,
  signal: AbortSignal,
  retainFailedFileClose: KunaExportRequest["retainFailedFileClose"],
): Promise<Result<null, ProviderAdapterError>> => {
  const changed = await verifyKunaExecutableDigest(
    installation,
    signal,
    KUNA_EXPORT_OPERATION,
    retainFailedFileClose,
  );
  if (changed === undefined) return ok(null);
  return err(
    new ProviderAdapterError(KUNA_PROVIDER_ID, KUNA_EXPORT_OPERATION, {
      userMessage: `${installation.executable} changed after readiness inspection; reopen the target so REA probes the current Kuna executable.`,
      diagnostics: {
        expected_sha256: installation.sha256,
        observed_sha256: changed,
      },
    }),
  );
};

export const exportKunaProject = async (
  request: KunaExportRequest,
): Promise<KunaExportOutcome> => {
  const { installation, signal } = request;
  const acceptedDeadline = request.deadline;
  const deadline = Deadline.after(acceptedDeadline.ms);
  const input = join(request.workspace, "input", basename(request.targetPath));
  await mkdir(join(request.workspace, "input"), { mode: 0o700 });
  await mkdir(request.output, { recursive: true, mode: 0o700 });

  const copied = await copyAndHash(request.targetPath, input, {
    signal,
    resources: request.copyResources,
  });
  if (copied.sha256 !== request.targetSha256)
    return {
      kind: "done",
      result: err(
        new AnalysisArtifactChangedError(
          KUNA_EXPORT_OPERATION,
          request.targetPath,
          "the target no longer matches the digest selected for analysis",
        ),
      ),
    };
  const { functionBounds } = request;
  const boundsCopy = kunaFunctionBoundsCopy(
    request.workspace,
    request.targetPath,
  );
  if (functionBounds !== undefined) {
    const map = await copyAndHash(functionBounds.path, boundsCopy, {
      signal,
      resources: request.copyResources,
    });
    if (map.sha256 !== functionBounds.sha256)
      return {
        kind: "done",
        result: err(
          kunaFunctionBoundsChanged(KUNA_EXPORT_OPERATION, functionBounds),
        ),
      };
  }
  const boundsArguments = kunaFunctionBoundsArguments(
    functionBounds,
    boundsCopy,
    "map",
  );
  await prepareProcessOwnershipInspection(signal);
  const run = async (arguments_: readonly string[], outputBytes: number) => {
    const outcome = await runKunaCommand({
      installation,
      arguments: arguments_,
      workspace: request.workspace,
      operation: KUNA_EXPORT_OPERATION,
      timeoutMs: deadline.remainingMs(),
      deadline: acceptedDeadline,
      outputBytes,
      signal,
      launcher: request.launcher,
      retainFailedFileClose: request.retainFailedFileClose,
      trackSpecScan: (work) => request.copyResources.track(work),
    });
    if (outcome.kind === "ok")
      return { ok: true as const, snapshot: outcome.snapshot };
    return {
      ok: false as const,
      outcome:
        outcome.kind === "retained"
          ? ({
              kind: "retained",
              error: outcome.error,
              owner: outcome.owner,
            } as const)
          : ({
              kind: "done",
              result: err(outcome.error),
              ...(outcome.fileCleanupFailure === undefined
                ? {}
                : { fileCleanupFailure: outcome.fileCleanupFailure }),
            } as const),
    };
  };

  request.onStatus({ phase: "inventory", inventory: null });
  const listed = await run(
    ["functions", input, "--json", ...boundsArguments],
    KUNA_INVENTORY_OUTPUT_BYTES,
  );
  if (!listed.ok) return listed.outcome;
  const inventory = parseKunaInventory(listed.snapshot.stdout.text);
  if (!inventory.ok) return unusable(inventory.error);
  await writeFile(
    join(request.output, INVENTORY_FILE),
    listed.snapshot.stdout.text,
    { mode: 0o600 },
  );

  request.onStatus({ phase: "decompiling", inventory: inventory.value });
  const exported = await run(
    [
      "decompile-project",
      input,
      "-o",
      request.output,
      "--jobs",
      String(installation.configuration.jobs),
      ...boundsArguments,
    ],
    KUNA_DIAGNOSTIC_BYTES,
  );
  if (!exported.ok) return exported.outcome;

  request.onStatus({ phase: "sealing", inventory: inventory.value });
  const summary = parseKunaExportSummary(exported.snapshot.stdout.text);
  if (summary === undefined)
    return unusable(
      "Kuna did not print its `functions: N ok, M failed` summary.",
    );
  const names = kunaExportFileNames(request.targetPath);
  const files: Partial<Record<keyof KunaExportFiles, KunaExportFile>> = {};
  const fileStates: Partial<
    Record<keyof KunaProjectFileStates, RegularFileState>
  > = {};
  const sourceScanner = createKunaProjectSourceScanner(summary);
  for (const [role, name] of Object.entries(names) as [
    keyof KunaExportFiles,
    string,
  ][]) {
    const path = join(request.output, name);
    const status = await lstat(path).catch((cause: unknown) => {
      if (isMissingPathError(cause)) return undefined;
      throw cause;
    });
    if (status === undefined || !status.isFile())
      return unusable(`Kuna's export has no regular ${name}.`);
    const observed = await observeStableFile(path, {
      signal,
      retainFailedClose: (owner) => request.retainFailedFileClose(owner, path),
      ...(role === "c"
        ? {
            onChunk: (chunk) => {
              sourceScanner.push(chunk);
            },
          }
        : {}),
    });
    files[role] = {
      path: name,
      sha256: observed.sha256,
      bytes: observed.bytes,
    };
    fileStates[role] = observed.state;
  }
  const complete = files as KunaExportFiles;
  const states = fileStates as KunaProjectFileStates;
  if (complete.inventory.sha256 !== sha256Hex(listed.snapshot.stdout.text))
    return unusable("the retained inventory changed before export sealing");
  await assertKunaProjectState(request.output, complete, states, signal);
  const functions = sourceScanner.finish();
  if (!functions.ok) return unusable(functions.error);
  const identity = await verifyKunaExecutable(
    installation,
    signal,
    request.retainFailedFileClose,
  );
  if (!identity.ok) return { kind: "done", result: identity };
  return {
    kind: "done",
    result: ok({
      files: complete,
      fileStates: states,
      summary,
      functions: functions.value,
      inventory: inventory.value,
    }),
  };
};

const readKunaExportSource = (
  directory: string,
  file: KunaExportFile,
  summary: KunaExportSummary,
  signal: AbortSignal | undefined,
): Promise<Result<readonly KunaProjectFunction[], string>> =>
  scanKunaProjectSource(
    createReadStream(
      join(directory, file.path),
      signal === undefined ? {} : { signal },
    ),
    summary,
  );

export const readKunaExport = async (
  directory: string,
  files: KunaExportFiles,
  summary: KunaExportSummary,
  fileStates: KunaProjectFileStates,
  signal?: AbortSignal,
): Promise<
  Result<
    {
      readonly functions: readonly KunaProjectFunction[];
      readonly inventory: KunaInventory;
    },
    string
  >
> => {
  await assertKunaProjectState(directory, files, fileStates, signal);
  const functions = await readKunaExportSource(
    directory,
    files.c,
    summary,
    signal,
  );
  if (!functions.ok) return functions;
  const inventory = parseKunaInventory(
    await readFile(join(directory, files.inventory.path), {
      encoding: "utf8",
      ...(signal === undefined ? {} : { signal }),
    }),
  );
  if (!inventory.ok) return inventory;
  await assertKunaProjectState(directory, files, fileStates, signal);
  return ok({ functions: functions.value, inventory: inventory.value });
};
