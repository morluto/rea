import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

import { isQualifiedCallerPath } from "../filesystem/callerPath.js";

import {
  FLOSS_COMMAND_REMEDIATION,
  FLOSS_PROVIDER_IDENTITY,
} from "./FlossProviderIdentity.js";
import { parseFlossResult, type FlossParsedResult } from "./FlossOutput.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  assertStableArtifactState,
  closeArtifactResources,
  projectStableArtifactFailure,
} from "../resources/index.js";
import {
  OwnedCommandFailure,
  OwnedCommandStdoutBytes,
  prepareOwnedCommand,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessSnapshot,
  SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { providerOutcomeOf } from "../process/ProviderOutcome.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { describeLaunchFailure } from "../process/launchFailure.js";
import {
  classifyProviderOutcome,
  type ProviderOutcomeContext,
} from "../process/classifyProviderOutcome.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { retainProcessInspectionCleanup } from "../providers/OwnedCommandCleanup.js";
import {
  PrivateScanSnapshot,
  scanInPrivateSnapshot,
  stageSnapshotFile,
  type CompletedFileIdentity,
  type PrivateScanOwner,
  type StagedSnapshotFile,
} from "../providers/PrivateScanSnapshot.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { privateScanCommandFailure } from "../providers/privateScanCommandFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import {
  AnalysisError,
  primaryAnalysisError,
} from "../domain/analysisErrorBase.js";
import type {
  AnalysisCapturedOutput,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
} from "../domain/analysisErrorCore.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  FLOSS_FILE_BYTES,
  flossFileBytesLimit,
  FLOSS_MIN_LENGTH,
  flossRequestedTypes,
  INSPECT_FLOSS_STRINGS_OPERATION,
  type FlossStringClass,
  type FlossStrings,
  type FlossScanSettings,
  type InspectFlossStringsInput,
} from "../domain/floss/flossStrings.js";
import type {
  FlossStringsPort,
  FlossScanRequest,
} from "../ports/floss/FlossStringsPort.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

const OPERATION = INSPECT_FLOSS_STRINGS_OPERATION;
const PROVIDER_ID = FLOSS_PROVIDER_IDENTITY.id;
/** Names the admission whose byte limit refused the selected file. */
const FLOSS_SCAN_FORMAT = "floss-scan";

/** Starts the floss process under owned supervision; tests substitute one. */
export type FlossLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

/** The executable to launch, or why the configured command cannot be used. */
export type FlossCommandSelection = () => Result<string, AnalysisError>;

export interface FlossStringsProviderOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly selectCommand: FlossCommandSelection;
  readonly platform?: NodeJS.Platform;
  readonly launcher?: FlossLauncher;
  readonly createRuntime?: () => Promise<
    Pick<PrivateRuntimeRoot, "path" | "close">
  >;
  readonly openSnapshotFile?: (path: string) => Promise<FileHandle>;
}

/** The analyzed file's identity once its staging pass completes. */
interface CompletedAdmittedFiles {
  target: CompletedFileIdentity | undefined;
}

/**
 * The argv FLOSS receives: JSON output, the minimum length and format, the
 * selected classes, then `--` so the snapshot path is never read as a class.
 * Every path is absolute, so none parses as an option.
 *
 * Without `--large-file` (FLOSS 2.1 and later), FLOSS refuses stack, tight and
 * decoded strings for files over 16 MiB. REA's `max_file_bytes` already admits
 * the file and `command_timeout_ms` bounds the run, so FLOSS's own size guard
 * is lifted rather than duplicated as a second, unnamed limit.
 */
const flossArguments = (
  input: InspectFlossStringsInput,
  target: StagedSnapshotFile,
): readonly string[] => [
  "-j",
  "--large-file",
  "-n",
  String(input.min_length ?? FLOSS_MIN_LENGTH.default_value),
  ...(input.format === undefined ? [] : ["-f", input.format]),
  "--only",
  ...flossRequestedTypes(input),
  "--",
  target.snapshotPath,
];

/**
 * FLOSS's `main` returns -1 (exit 255 on POSIX, 0xFFFFFFFF on Windows) after
 * logging why it stopped. It refuses the selected bytes with one of these
 * WorkspaceLoadError messages from `floss/main.py`: the file is not PE or ELF
 * and no shellcode format was given, or vivisect has no loader for it. An
 * uncaught vivisect or emulator exception exits 1 with a traceback and stays
 * a provider failure, whatever its text says.
 */
const FLOSS_REFUSAL_EXIT_CODES: ReadonlySet<number> = new Set([
  255, -1, 0xffff_ffff,
]);
const FLOSS_FILE_REFUSAL =
  /\bfailed to analyze sample: (?:FLOSS currently supports the following formats for string decoding and stackstrings\b|unsupported file type for vivisect workspace\b)/u;

/** Replace the internal snapshot path with the caller's selected path in FLOSS text. */
const restoreCallerPath = (text: string, target: StagedSnapshotFile): string =>
  text.replaceAll(target.snapshotPath, target.callerPath);

/** The last lines FLOSS wrote to stderr, which state why it stopped. */
const stderrReason = (stderr: string, target: StagedSnapshotFile): string => {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return restoreCallerPath(lines.slice(-5).join(" "), target);
};

/**
 * On Windows, the child runs from the snapshot path's root. A drive-relative
 * rooted path such as `\\sample` would resolve against REA's current drive
 * when checked, so Windows paths must be drive-qualified or UNC.
 */
const pathInputRefusal = (
  input: InspectFlossStringsInput,
  platform: NodeJS.Platform,
): AnalysisInputError | undefined => {
  if (platform !== "win32" || isQualifiedCallerPath(input.path, platform))
    return undefined;
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage:
        "FLOSS cannot be given this path: a Windows path must not depend on the working drive.",
      remediationAction: "Pass a drive-qualified or UNC path. Then retry.",
    },
    [
      {
        path: ["path"],
        reason: "invalid_value",
        message:
          "On Windows, paths must be drive-qualified (for example C:\\...) or UNC paths so they do not depend on the working drive.",
      },
    ],
  );
};

/** A file FLOSS refused to analyze is the caller's selection. */
const fileRefusal = (
  detail: string,
  details: AnalysisErrorOptions,
): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      ...details,
      conformsToInputContract: true,
      userMessage: `FLOSS cannot analyze the selected file: ${detail}`,
      remediationAction:
        "Select a PE file, or pass format sc32 or sc64 for raw shellcode. To list only stored strings of another format, pass string_types [static]. Then retry.",
    },
    [
      {
        path: ["path"],
        reason: "invalid_value",
        message: "FLOSS refused the file",
      },
    ],
  );

/** What one floss outcome means; owner-observed facts are shared. */
const flossOutcomeContext = (
  input: InspectFlossStringsInput,
  target: StagedSnapshotFile,
  settings: FlossScanSettings,
  command: string,
): ProviderOutcomeContext => ({
  providerId: PROVIDER_ID,
  operation: OPERATION,
  capturedOutput: capturedProviderOutput,
  details: { diagnostics: { command } },
  timeout: {
    ms: settings.command_timeout_ms.value,
    limit: analysisSettingLimit(
      "floss.command_timeout_ms",
      settings.command_timeout_ms.value,
      settings.command_timeout_ms.source,
    ),
  },
  outputLimit: {
    reason: `floss output exceeded max_output_bytes (${String(settings.max_output_bytes.value)} bytes on stdout or stderr).`,
    limits: { max_output_bytes: settings.max_output_bytes.value },
    recovery: { retryable: false },
    limit: analysisSettingLimit(
      "floss.max_output_bytes",
      settings.max_output_bytes.value,
      settings.max_output_bytes.source,
    ),
  },
  launchUnavailable: (failure, details) => {
    const reason =
      failure.kind === "missing"
        ? `The floss command ${command} was not found (${describeLaunchFailure(failure)}).`
        : `The floss command ${command} could not be started (${describeLaunchFailure(failure)}).`;
    return new AnalysisCapabilityUnavailableError(
      PROVIDER_ID,
      OPERATION,
      reason,
      {
        ...details,
        userMessage: `${reason} ${FLOSS_COMMAND_REMEDIATION}`,
        remediationAction: FLOSS_COMMAND_REMEDIATION,
      },
    );
  },
  dialect: (outcome, details, unclassified) => {
    const reported =
      outcome.kind === "exited" &&
      outcome.signal === null &&
      !outcome.stopRequested &&
      outcome.output?.truncated === false;
    const detail = stderrReason(
      outcome.output?.snapshot.stderr.text ?? "",
      target,
    );
    if (
      reported &&
      outcome.kind === "exited" &&
      outcome.exitCode !== null &&
      FLOSS_REFUSAL_EXIT_CODES.has(outcome.exitCode) &&
      FLOSS_FILE_REFUSAL.test(detail)
    )
      return fileRefusal(detail, details);
    return unclassified({
      diagnostics: detail.length === 0 ? {} : { stderr_tail: detail },
    });
  },
});

const buildFlossStringsReport = (
  input: InspectFlossStringsInput,
  target: StagedSnapshotFile,
  settings: FlossScanSettings,
  maxFileBytes: number,
  parsed: FlossParsedResult,
): FlossStrings => {
  const unexamined = parsed.classes.filter((entry) => !entry.examined);
  const listed = parsed.strings.length;
  return {
    artifact: { path: input.path, sha256: target.sha256, bytes: target.bytes },
    string_types: [...flossRequestedTypes(input)],
    min_length: input.min_length ?? FLOSS_MIN_LENGTH.default_value,
    format: input.format ?? null,
    floss: parsed.run,
    classes: [...parsed.classes],
    strings: [...parsed.strings],
    coverage: {
      status:
        listed < parsed.totalStrings || unexamined.length > 0
          ? "partial"
          : "complete",
      strings: parsed.totalStrings,
      listed_strings: listed,
    },
    limits: { ...settings, max_file_bytes: maxFileBytes },
    limitations: limitations(parsed, settings, unexamined),
  };
};

const limitations = (
  parsed: FlossParsedResult,
  settings: FlossScanSettings,
  unexamined: readonly FlossStringClass[],
): string[] => [
  `REA ran the caller-selected FLOSS command, which reported version ${parsed.run.version}; REA does not verify that report.`,
  "The analyzed file is copied into an owned snapshot while computing its SHA-256 digest, and FLOSS reads only that snapshot.",
  "Stack, tight and decoded strings come from FLOSS's emulation of candidate functions; a string FLOSS did not recover may still be built at run time.",
  ...unexamined.map(
    (entry) =>
      `FLOSS did not examine ${entry.type} strings for this file, so their absence is not evidence.`,
  ),
  ...(parsed.strings.length < parsed.totalStrings
    ? [
        `${String(parsed.totalStrings - parsed.strings.length)} of ${String(parsed.totalStrings)} strings are counted but not listed because max_strings is ${String(settings.max_strings.value)}.`,
      ]
    : []),
];

/**
 * The supervisor does not capture stdout when a sink consumes it, so a run
 * whose document is refused reports the bytes the sink received, which
 * `max_output_bytes` already bounds.
 */
const sinkCapturedOutput = (
  snapshot: ProviderProcessSnapshot,
  stdout: OwnedCommandStdoutBytes,
): AnalysisCapturedOutput => {
  const bytes = stdout.bytes;
  return {
    ...capturedProviderOutput(snapshot),
    stdout: bytes.toString("utf8"),
    stdout_bytes: bytes.byteLength,
  };
};

/** Runs the caller-selected floss command against one stable local file. */
export class FlossStringsProvider implements FlossStringsPort {
  readonly identity = FLOSS_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  constructor(readonly options: FlossStringsProviderOptions) {}

  /** Retry retained command, snapshot, and descriptor cleanup. */
  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      FLOSS_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    { input, settings }: FlossScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<FlossStrings, AnalysisError>> {
    const signal = options?.signal;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const maxFileBytes = input.max_file_bytes ?? FLOSS_FILE_BYTES.default_value;
    const refusal = pathInputRefusal(input, platform);
    if (refusal !== undefined) return err(refusal);
    const command = this.options.selectCommand();
    if (!command.ok) return err(command.error);
    const completedFiles: CompletedAdmittedFiles = { target: undefined };
    try {
      return ok(
        await scanInPrivateSnapshot(
          this.#resources,
          this.#scanOwner(),
          signal,
          (snapshot) =>
            this.#inspectInSnapshot(
              snapshot,
              command.value,
              input,
              settings,
              maxFileBytes,
              signal,
              completedFiles,
            ),
        ),
      );
    } catch (cause: unknown) {
      const failure = this.#failure(cause, input, maxFileBytes, completedFiles);
      return err(
        signal?.aborted
          ? analysisErrorWithCancellation(
              failure,
              cancelledBy(OPERATION, signal),
            )
          : failure,
      );
    }
  }

  #scanOwner(): PrivateScanOwner {
    return {
      providerId: PROVIDER_ID,
      operation: OPERATION,
      prefix: "rea-floss-",
      platform: this.options.platform ?? HOST_PLATFORM.platform,
      createRuntime: this.options.createRuntime,
      openSnapshotFile: this.options.openSnapshotFile,
    };
  }

  async #inspectInSnapshot(
    snapshot: PrivateScanSnapshot,
    command: string,
    input: InspectFlossStringsInput,
    settings: FlossScanSettings,
    maxFileBytes: number,
    signal: AbortSignal | undefined,
    completedFiles: CompletedAdmittedFiles,
  ): Promise<FlossStrings> {
    const target = await stageSnapshotFile(
      this.#scanOwner(),
      snapshot,
      {
        sourcePath: input.path,
        destinationPath: join(snapshot.path, "target.bin"),
        maxFileBytes,
      },
      signal,
      {
        onIdentity: (identity) => {
          completedFiles.target = identity;
        },
      },
    );
    const retainVerifiedRun = async (
      cause: unknown,
      completed: FlossParsedResult | undefined,
    ): Promise<void> => {
      if (
        completed === undefined ||
        !(
          cause instanceof AnalysisError ||
          (cause instanceof ArtifactReaderFailure &&
            cause.reason === "cancelled")
        )
      )
        return;
      try {
        await assertStableArtifactState(
          target.snapshotPath,
          target.state,
          undefined,
        );
        cause.retainPartialObservation(
          buildFlossStringsReport(
            input,
            target,
            settings,
            maxFileBytes,
            completed,
          ),
        );
      } catch {
        // A snapshot that changed or could not be re-verified keeps only the
        // analyzed file's hash on the primary failure.
      }
    };
    let observed: FlossParsedResult | undefined;
    try {
      const parsed = await this.#run(
        command,
        input,
        target,
        settings,
        snapshot.files,
        signal,
        (completed) => {
          observed = completed;
        },
      );
      observed = parsed;
      // The snapshot must be unchanged before matches are bound to its digest.
      await assertStableArtifactState(
        target.snapshotPath,
        target.state,
        signal,
      );
      assertArtifactReadActive(signal);
      return buildFlossStringsReport(
        input,
        target,
        settings,
        maxFileBytes,
        parsed,
      );
    } catch (cause: unknown) {
      await retainVerifiedRun(cause, observed);
      throw cause;
    }
  }

  async #run(
    command: string,
    input: InspectFlossStringsInput,
    target: StagedSnapshotFile,
    settings: FlossScanSettings,
    runResources: ArtifactResourceScope,
    signal: AbortSignal | undefined,
    onCompleted?: (parsed: FlossParsedResult) => void,
  ): Promise<FlossParsedResult> {
    const stdout = new OwnedCommandStdoutBytes();
    const context = flossOutcomeContext(input, target, settings, command);
    const maxOutputBytes = settings.max_output_bytes.value;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const pathApi = platform === "win32" ? win32 : posix;
    let completed: Result<FlossParsedResult, AnalysisOutputError> | undefined;
    const finalize = (
      observedSnapshot: ProviderProcessSnapshot,
    ): Result<FlossParsedResult, AnalysisOutputError> => {
      const parsed = parseFlossResult(
        stdout.bytes.toString("utf8"),
        flossRequestedTypes(input),
        settings.max_strings.value,
      );
      if (!parsed.ok)
        return err(
          new AnalysisOutputError(
            OPERATION,
            restoreCallerPath(parsed.error, target),
            { capturedOutput: sinkCapturedOutput(observedSnapshot, stdout) },
          ),
        );
      return ok(parsed.value);
    };
    let snapshot: ProviderProcessSnapshot;
    try {
      // Ownership preparation has its own deadline; it does not spend floss's.
      await prepareOwnedCommand(signal);
      snapshot = await runOwnedCommand(
        {
          command,
          arguments: flossArguments(input, target),
          cwd: pathApi.parse(target.snapshotPath).root,
          runId: `rea-floss-${randomUUID()}`,
          // pip installs floss as a Python entry script, so the process table
          // shows the interpreter rather than the selected path. Match by
          // process group and run identity only, as other interpreter-driven
          // providers do; argv-prefix matching would refuse cleanup.
          expectedCommand: null,
          hostEnvironment: {
            ...snapshotEnvironment(this.options.environment, platform),
            LC_ALL: "C",
            LANG: "C",
          },
        },
        {
          timeoutMs: settings.command_timeout_ms.value,
          diagnosticBytes: maxOutputBytes,
          stdout,
          maxStdoutBytes: maxOutputBytes,
          observeCompleted: (observedSnapshot) => {
            completed = finalize(observedSnapshot);
            if (completed.ok) onCompleted?.(completed.value);
          },
        },
        {
          ...(signal === undefined ? {} : { signal }),
          ...(this.options.launcher === undefined
            ? {}
            : { launcher: this.options.launcher }),
        },
      );
    } catch (cause: unknown) {
      if (completed !== undefined && !completed.ok) {
        let failure = retainProcessInspectionCleanup(
          cause,
          completed.error,
          runResources,
          OPERATION,
        );
        const cancellation =
          cause instanceof OwnedCommandFailure &&
          cause.cancellation !== undefined
            ? cancelledBy(OPERATION, carriedReason(cause.cancellation.reason))
            : signal?.aborted
              ? cancelledBy(OPERATION, signal)
              : undefined;
        if (cancellation !== undefined)
          failure = analysisErrorWithCancellation(failure, cancellation);
        if (
          cause instanceof OwnedCommandFailure &&
          cause.reason === "timeout"
        ) {
          const outcome = providerOutcomeOf(cause);
          if (outcome !== undefined)
            primaryAnalysisError(failure).retainSecondaryFailure(
              classifyProviderOutcome(outcome, context),
            );
        }
        throw failure;
      }
      throw privateScanCommandFailure(
        { providerId: PROVIDER_ID, operation: OPERATION },
        cause,
        context,
        runResources,
      );
    }
    const result = completed ?? finalize(snapshot);
    if (!result.ok) throw result.error;
    return result.value;
  }

  #failure(
    cause: unknown,
    input: InspectFlossStringsInput,
    maxFileBytes: number,
    completedFiles: CompletedAdmittedFiles,
  ) {
    const facts = artifactFilePrimaryFacts(cause);
    const primary = classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        providerId: PROVIDER_ID,
        operation: OPERATION,
        path: input.path,
        description: "file",
        field: "path",
        fileSize: (failure) =>
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              FLOSS_SCAN_FORMAT,
              failure.message,
              { name: "max_file_bytes", maximum: maxFileBytes },
              { cause: failure },
            ),
            {
              path: input.path,
              retryable: false,
              limit: flossFileBytesLimit(
                maxFileBytes,
                failure.observedBytes !== undefined &&
                  failure.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
                  ? Number(failure.observedBytes)
                  : undefined,
              ),
            },
          ),
      }),
    );
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.partialObservation !== undefined
    )
      primary.retainPartialObservation(cause.partialObservation);
    return projectStableArtifactFailure(
      cause,
      primary,
      input.path,
      PROVIDER_ID,
      OPERATION,
      completedFiles.target,
    );
  }
}
