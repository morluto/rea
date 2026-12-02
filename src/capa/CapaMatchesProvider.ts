import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

import { isQualifiedCallerPath } from "../filesystem/callerPath.js";

import {
  CAPA_COMMAND_REMEDIATION,
  CAPA_PROVIDER_IDENTITY,
} from "./CapaProviderIdentity.js";
import { parseCapaResult, type CapaParsedResult } from "./CapaOutput.js";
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
  OwnedCommandStdoutBytes,
  prepareOwnedCommand,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessSnapshot,
  SpawnedOwnedProviderProcess,
} from "../process/ProviderProcess.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import { describeLaunchFailure } from "../process/launchFailure.js";
import type { ProviderOutcomeContext } from "../process/classifyProviderOutcome.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import {
  createScanSnapshot,
  runInScanSnapshot,
  scanCommandFailure,
  stageSnapshotFile,
  type CompletedFileIdentity,
  type ScanSnapshot,
  type ScanSnapshotRoot,
  type StagedSnapshotFile,
} from "../providers/ScanSnapshot.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  CAPA_FILE_BYTES,
  capaFileBytesLimit,
  INSPECT_CAPA_MATCHES_OPERATION,
  type CapaMatches,
  type CapaScanSettings,
  type InspectCapaMatchesInput,
} from "../domain/capa/capaMatches.js";
import type {
  CapaMatchesPort,
  CapaScanRequest,
} from "../ports/capa/CapaMatchesPort.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

const OPERATION = INSPECT_CAPA_MATCHES_OPERATION;
const PROVIDER_ID = CAPA_PROVIDER_IDENTITY.id;
/** Names the admission whose byte limit refused the selected file. */
const CAPA_SCAN_FORMAT = "capa-scan";
const SNAPSHOT_OWNER = { providerId: PROVIDER_ID, operation: OPERATION };

/** Starts the capa process under owned supervision; tests substitute one. */
export type CapaLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

/** The executable to launch, or why the configured command cannot be used. */
export type CapaCommandSelection = () => Result<string, AnalysisError>;

export interface CapaMatchesProviderOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly selectCommand: CapaCommandSelection;
  readonly platform?: NodeJS.Platform;
  readonly launcher?: CapaLauncher;
  readonly createRuntime?: () => Promise<ScanSnapshotRoot>;
  readonly openSnapshotFile?: (path: string) => Promise<FileHandle>;
}

/** The analyzed file's identity once its staging pass completes. */
interface CompletedAdmittedFiles {
  target: CompletedFileIdentity | undefined;
}

/**
 * The argv capa receives: JSON output, quiet logging, then the caller's rules
 * and format. Every path is absolute, so none parses as an option.
 */
const capaArguments = (
  input: InspectCapaMatchesInput,
  target: StagedSnapshotFile,
): readonly string[] => [
  "-j",
  "-q",
  ...(input.rules_path === undefined ? [] : ["-r", input.rules_path]),
  ...(input.format === undefined ? [] : ["-f", input.format]),
  target.snapshotPath,
];

/**
 * capa's exit codes (`capa/main.py`, unchanged from 9.0 through 10.x) for
 * inputs it refuses. The file ones mean capa cannot analyze the selected
 * bytes; the rule ones mean the selected or bundled rules cannot be loaded.
 * capa exits 14 (E_FILE_LIMITATION) for a packed, installer or AutoIt file
 * only when `-v`, `-vv` and `-j` are all absent; under `-j` it reports the
 * matched file-limitation rule in the result document and exits 0, so that
 * case is a limitation of a successful result (see `parseCapaResult`).
 */
const E_MISSING_RULES = 10;
const E_INVALID_RULE = 12;
const E_CORRUPT_FILE = 13;
const E_INVALID_FILE_TYPE = 16;
const E_INVALID_FILE_ARCH = 17;
const E_INVALID_FILE_OS = 18;

const CAPA_FILE_REFUSALS: ReadonlyMap<number, string> = new Map([
  [E_CORRUPT_FILE, "corrupt file"],
  [E_INVALID_FILE_TYPE, "unsupported file type"],
  [E_INVALID_FILE_ARCH, "unsupported architecture"],
  [E_INVALID_FILE_OS, "unsupported operating system"],
]);
const CAPA_RULE_REFUSALS: ReadonlyMap<number, string> = new Map([
  [E_MISSING_RULES, "missing rules"],
  [E_INVALID_RULE, "invalid rule"],
]);

/** Replace the internal snapshot path with the caller's selected path in capa text. */
const restoreCallerPath = (text: string, target: StagedSnapshotFile): string =>
  text.replaceAll(target.snapshotPath, target.callerPath);

/** The last lines capa wrote to stderr, which state why it stopped. */
const stderrReason = (stderr: string, target: StagedSnapshotFile): string => {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return restoreCallerPath(lines.slice(-5).join(" "), target);
};

/**
 * On Windows, the child runs from the snapshot path's root. A drive-relative
 * rooted path such as `\rules` would resolve against REA's current drive when
 * checked and against the child's drive when capa opens it, so Windows paths
 * must be drive-qualified or UNC.
 */
const pathInputRefusal = (
  input: InspectCapaMatchesInput,
  platform: NodeJS.Platform,
): AnalysisInputError | undefined => {
  if (platform !== "win32") return undefined;
  const fields = [
    { path: ["path"], value: input.path },
    ...(input.rules_path === undefined
      ? []
      : [{ path: ["rules_path"], value: input.rules_path }]),
  ];
  const issues = fields
    .filter(({ value }) => !isQualifiedCallerPath(value, platform))
    .map(({ path }) => ({
      path,
      reason: "invalid_value" as const,
      message:
        "On Windows, paths must be drive-qualified (for example C:\\...) or UNC paths so they do not depend on the working drive.",
    }));
  if (issues.length === 0) return undefined;
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage:
        "capa cannot be given these paths: a Windows path must not depend on the working drive.",
      remediationAction:
        "Pass drive-qualified or UNC paths for path and rules_path. Then retry.",
    },
    issues,
  );
};

/** A file capa refused to analyze is the caller's selection. */
const fileRefusal = (
  reason: string,
  detail: string,
  details: AnalysisErrorOptions,
): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      ...details,
      conformsToInputContract: true,
      userMessage: `capa cannot analyze the selected file (${reason})${detail.length === 0 ? "." : `: ${detail}`}`,
      remediationAction:
        "Select a PE, ELF or .NET file capa supports, or pass format sc32 or sc64 for raw shellcode. Then retry.",
      diagnostics: { ...details.diagnostics, capa_reason: reason },
    },
    [
      {
        path: ["path"],
        reason: "invalid_value",
        message: `capa refused the file: ${reason}`,
      },
    ],
  );

/** Rules capa could not load: the caller's rules_path, or capa's own rules. */
const ruleRefusal = (
  input: InspectCapaMatchesInput,
  reason: string,
  detail: string,
  details: AnalysisErrorOptions,
  command: string,
): AnalysisError => {
  const message = `capa could not load its rules (${reason})${detail.length === 0 ? "." : `: ${detail}`}`;
  if (input.rules_path === undefined)
    return new AnalysisCapabilityUnavailableError(
      PROVIDER_ID,
      OPERATION,
      `The capa command ${command} has no usable rules (${reason}).`,
      {
        ...details,
        userMessage: `${message} Pass rules_path to a capa rules directory, or install the standalone capa release, which includes its rules.`,
        remediationAction:
          "Pass rules_path to a local capa rules directory, or install the standalone capa release, which includes its rules. Then retry.",
      },
    );
  return new AnalysisInputError(
    OPERATION,
    {
      ...details,
      conformsToInputContract: true,
      userMessage: message,
      remediationAction:
        "Point rules_path at a capa rule file or rules directory that capa can load. Then retry.",
      diagnostics: { ...details.diagnostics, capa_reason: reason },
    },
    [
      {
        path: ["rules_path"],
        reason: "invalid_value",
        message: `capa could not load these rules: ${reason}`,
      },
    ],
  );
};

/** What one capa outcome means; owner-observed facts are shared. */
const capaOutcomeContext = (
  input: InspectCapaMatchesInput,
  target: StagedSnapshotFile,
  settings: CapaScanSettings,
  command: string,
): ProviderOutcomeContext => ({
  providerId: PROVIDER_ID,
  operation: OPERATION,
  capturedOutput: capturedProviderOutput,
  details: { diagnostics: { command } },
  timeout: {
    ms: settings.command_timeout_ms.value,
    limit: analysisSettingLimit(
      "capa.command_timeout_ms",
      settings.command_timeout_ms.value,
      settings.command_timeout_ms.source,
    ),
  },
  outputLimit: {
    reason: `capa output exceeded max_output_bytes (${String(settings.max_output_bytes.value)} bytes on stdout or stderr).`,
    limits: { max_output_bytes: settings.max_output_bytes.value },
    recovery: { retryable: false },
    limit: analysisSettingLimit(
      "capa.max_output_bytes",
      settings.max_output_bytes.value,
      settings.max_output_bytes.source,
    ),
  },
  launchUnavailable: (failure, details) => {
    const reason =
      failure.kind === "missing"
        ? `The capa command ${command} was not found (${describeLaunchFailure(failure)}).`
        : `The capa command ${command} could not be started (${describeLaunchFailure(failure)}).`;
    return new AnalysisCapabilityUnavailableError(
      PROVIDER_ID,
      OPERATION,
      reason,
      {
        ...details,
        userMessage: `${reason} ${CAPA_COMMAND_REMEDIATION}`,
        remediationAction: CAPA_COMMAND_REMEDIATION,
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
    if (reported && outcome.kind === "exited") {
      const file = CAPA_FILE_REFUSALS.get(outcome.exitCode ?? -1);
      if (file !== undefined) return fileRefusal(file, detail, details);
      const rule = CAPA_RULE_REFUSALS.get(outcome.exitCode ?? -1);
      if (rule !== undefined)
        return ruleRefusal(input, rule, detail, details, command);
    }
    return unclassified({
      diagnostics: detail.length === 0 ? {} : { stderr_tail: detail },
    });
  },
});

const buildCapaMatchesReport = (
  input: InspectCapaMatchesInput,
  target: StagedSnapshotFile,
  settings: CapaScanSettings,
  maxFileBytes: number,
  parsed: CapaParsedResult,
): CapaMatches => ({
  artifact: { path: input.path, sha256: target.sha256, bytes: target.bytes },
  rules_path: input.rules_path ?? null,
  format: input.format ?? null,
  capa: parsed.run,
  rules: [...parsed.rules],
  coverage: {
    status:
      parsed.fileLimitations.length > 0 ||
      parsed.listedMatchAddresses < parsed.matchAddresses
        ? "partial"
        : "complete",
    matched_rules: parsed.rules.length,
    library_rules: parsed.libraryRules,
    match_addresses: parsed.matchAddresses,
    listed_match_addresses: parsed.listedMatchAddresses,
    file_limitation_rules: parsed.fileLimitations.map(({ rule }) => rule),
  },
  limits: { ...settings, max_file_bytes: maxFileBytes },
  limitations: limitations(input, parsed, settings),
});

const limitations = (
  input: InspectCapaMatchesInput,
  parsed: CapaParsedResult,
  settings: CapaScanSettings,
): string[] => [
  `REA ran the caller-selected capa command, which reported version ${parsed.run.version}; REA does not verify that report.`,
  "The analyzed file is copied into an owned snapshot while computing its SHA-256 digest, and capa reads only that snapshot.",
  input.rules_path === undefined
    ? "capa used the rules it ships with; they are not hashed into this Evidence."
    : "capa read the rules at rules_path directly; they are not hashed into this Evidence.",
  "Only matched rules are reported; a capability that is absent was not matched by these rules, which does not show the file lacks it.",
  ...parsed.fileLimitations.map(
    ({ rule, reason }) =>
      `capa matched its file-limitation rule "${rule}"${reason === null ? "" : ` (${reason})`}: capa's static analysis may see only the packer, installer or script wrapper, so these matches may be misleading or incomplete. Unpack or extract the program and analyze that file.`,
  ),
  ...(parsed.listedMatchAddresses < parsed.matchAddresses
    ? [
        `${String(parsed.matchAddresses - parsed.listedMatchAddresses)} of ${String(parsed.matchAddresses)} match addresses are counted but not listed because max_matches_per_rule is ${String(settings.max_matches_per_rule.value)}.`,
      ]
    : []),
];

/** Runs the caller-selected capa command against one stable local file. */
export class CapaMatchesProvider implements CapaMatchesPort {
  readonly identity = CAPA_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  constructor(readonly options: CapaMatchesProviderOptions) {}

  /** Retry retained command, snapshot, and descriptor cleanup. */
  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      CAPA_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    { input, settings }: CapaScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<CapaMatches, AnalysisError>> {
    const signal = options?.signal;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const maxFileBytes = input.max_file_bytes ?? CAPA_FILE_BYTES.default_value;
    const refusal = pathInputRefusal(input, platform);
    if (refusal !== undefined) return err(refusal);
    const command = this.options.selectCommand();
    if (!command.ok) return err(command.error);
    const completedFiles: CompletedAdmittedFiles = { target: undefined };
    try {
      return await this.#resources.run(async () => {
        const snapshot = await createScanSnapshot(
          SNAPSHOT_OWNER,
          "rea-capa-",
          platform,
          this.options.createRuntime,
        );
        return ok(
          await runInScanSnapshot(
            SNAPSHOT_OWNER,
            this.#resources,
            snapshot,
            signal,
            () =>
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
      });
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

  async #inspectInSnapshot(
    snapshot: ScanSnapshot,
    command: string,
    input: InspectCapaMatchesInput,
    settings: CapaScanSettings,
    maxFileBytes: number,
    signal: AbortSignal | undefined,
    completedFiles: CompletedAdmittedFiles,
  ): Promise<CapaMatches> {
    const target = await stageSnapshotFile(
      SNAPSHOT_OWNER,
      snapshot,
      input.path,
      join(snapshot.path, "target.bin"),
      maxFileBytes,
      signal,
      {
        openSnapshotFile: this.options.openSnapshotFile,
        onIdentity: (identity) => {
          completedFiles.target = identity;
        },
      },
    );
    const retainVerifiedRun = async (
      cause: unknown,
      completed: CapaParsedResult | undefined,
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
          buildCapaMatchesReport(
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
    let observed: CapaParsedResult | undefined;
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
      return buildCapaMatchesReport(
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
    input: InspectCapaMatchesInput,
    target: StagedSnapshotFile,
    settings: CapaScanSettings,
    runResources: ArtifactResourceScope,
    signal: AbortSignal | undefined,
    onCompleted?: (parsed: CapaParsedResult) => void,
  ): Promise<CapaParsedResult> {
    const stdout = new OwnedCommandStdoutBytes();
    const context = capaOutcomeContext(input, target, settings, command);
    const maxOutputBytes = settings.max_output_bytes.value;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const pathApi = platform === "win32" ? win32 : posix;
    let completed: Result<CapaParsedResult, AnalysisOutputError> | undefined;
    const finalize = (
      observedSnapshot: ProviderProcessSnapshot,
    ): Result<CapaParsedResult, AnalysisOutputError> => {
      const parsed = parseCapaResult(
        stdout.bytes.toString("utf8"),
        settings.max_matches_per_rule.value,
      );
      if (!parsed.ok)
        return err(
          new AnalysisOutputError(
            OPERATION,
            restoreCallerPath(parsed.error, target),
            { capturedOutput: capturedProviderOutput(observedSnapshot) },
          ),
        );
      return ok(parsed.value);
    };
    let snapshot: ProviderProcessSnapshot;
    try {
      // Ownership preparation has its own deadline; it does not spend capa's.
      await prepareOwnedCommand(signal);
      snapshot = await runOwnedCommand(
        {
          command,
          arguments: capaArguments(input, target),
          cwd: pathApi.parse(target.snapshotPath).root,
          runId: `rea-capa-${randomUUID()}`,
          // pip installs capa as a Python entry script, so the process table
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
      throw scanCommandFailure(
        SNAPSHOT_OWNER,
        cause,
        completed,
        context,
        runResources,
        signal,
      );
    }
    const result = completed ?? finalize(snapshot);
    if (!result.ok) throw result.error;
    return result.value;
  }

  #failure(
    cause: unknown,
    input: InspectCapaMatchesInput,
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
              CAPA_SCAN_FORMAT,
              failure.message,
              { name: "max_file_bytes", maximum: maxFileBytes },
              { cause: failure },
            ),
            {
              path: input.path,
              retryable: false,
              limit: capaFileBytesLimit(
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
