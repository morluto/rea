import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join, posix, win32 } from "node:path";

import { isQualifiedCallerPath } from "../filesystem/callerPath.js";

import {
  YARA_COMMAND_REMEDIATION,
  YARA_IMPLEMENTATION_IDENTITIES,
  YARA_PROVIDER_IDENTITY,
  yaraImplementationOf,
} from "./YaraProviderIdentity.js";
import {
  parseYaraDiagnostics,
  yaraMatchOutputSink,
  YaraMatchOutputParser,
  type YaraCompileErrorKind,
  type YaraDiagnostics,
  type YaraOutputParser,
  type YaraParsedMatches,
} from "./YaraOutput.js";
import {
  parseYaraXDiagnostics,
  YARA_X_PRINTED_MATCH_BYTES,
  YaraXMatchOutputParser,
} from "./YaraXOutput.js";
import {
  createYaraIncludeScanner,
  type YaraIncludeScan,
} from "./YaraRuleIncludes.js";
import {
  AnalysisCleanupLease,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  assertStableArtifactState,
  closeArtifactScope,
  completedStableArtifactObservation,
  completedStableArtifactStream,
  projectStableArtifactFailure,
  streamStableArtifact,
  withArtifactFileHandle,
  type RequestField,
} from "../resources/index.js";
import {
  OwnedCommandFailure,
  prepareOwnedCommand,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import { privateWorkspaceFailure } from "../process/privateWorkspaceFailure.js";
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
import {
  projectArtifactCommandFailure,
  retainProcessInspectionCleanup,
} from "../providers/OwnedCommandCleanup.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../providers/offlineArtifactFailure.js";
import {
  AnalysisError,
  primaryAnalysisError,
} from "../domain/analysisErrorBase.js";
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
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
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../domain/runtimeControlUnavailableError.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  INSPECT_YARA_MATCHES_OPERATION,
  YARA_FILE_BYTES,
  yaraFileBytesLimit,
  type InspectYaraMatchesInput,
  type YaraImplementation,
  type YaraMatches,
  type YaraScanSettings,
} from "../domain/yara/yaraMatches.js";
import type {
  YaraMatchesPort,
  YaraScanRequest,
} from "../ports/yara/YaraMatchesPort.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";

const OPERATION = INSPECT_YARA_MATCHES_OPERATION;
const PROVIDER_ID = YARA_PROVIDER_IDENTITY.id;
/** Names the admission whose byte limit refused a selected file. */
const YARA_SCAN_FORMAT = "yara-scan";

/** Starts the yara process under owned supervision; tests substitute one. */
export type YaraLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

/** The executable to launch, or why the configured command cannot be used. */
export type YaraCommandSelection = () => Result<string, AnalysisError>;

export interface YaraMatchesProviderOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly selectCommand: YaraCommandSelection;
  readonly platform?: NodeJS.Platform;
  readonly launcher?: YaraLauncher;
  readonly createRuntime?: () => Promise<
    Pick<PrivateRuntimeRoot, "path" | "close">
  >;
  readonly openSnapshotFile?: (path: string) => Promise<FileHandle>;
}

/** The selected file a failed phase was reading. */
interface ReadPhase {
  readonly path: string;
  readonly field: RequestField;
  readonly description: string;
}

/** One selected file's completed digest and byte count before later failures. */
interface CompletedFileIdentity {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Completed admitted file identities accumulated during one scan call. */
interface CompletedAdmittedFiles {
  readonly rules: Map<number, CompletedFileIdentity>;
  target: CompletedFileIdentity | undefined;
}

/** One selected file staged into the private snapshot with its hashed identity. */
interface StagedSnapshotFile {
  readonly callerPath: string;
  readonly snapshotPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly state: BigIntStats;
}

/** Owned snapshot inputs passed to yara and mapped back to caller paths. */
interface StagedScanInputs {
  readonly target: StagedSnapshotFile;
  readonly rules: readonly StagedSnapshotFile[];
  readonly fastScan: boolean;
}

/** Diagnostics one implementation wrote, read by its own grammar. */
interface DialectDiagnostics extends YaraDiagnostics {
  /** Errors that mean the scan did not complete, whatever the exit status. */
  readonly reportedErrors: readonly string[];
}

/**
 * How one implementation is run and read. Everything else, from snapshot
 * staging to limits and Evidence, is shared.
 */
interface YaraDialect {
  readonly implementation: YaraImplementation;
  /** The command as messages name it. */
  readonly label: string;
  /** What one unit of its stdout grammar is called in a parse failure. */
  readonly outputUnit: string;
  readonly arguments: (staged: StagedScanInputs) => readonly string[];
  readonly parser: (scannedPath: string, maxListed: number) => YaraOutputParser;
  readonly diagnostics: (
    stderr: string,
    staged: StagedScanInputs,
  ) => DialectDiagnostics;
  /** The limitation that names the implementation REA ran. */
  readonly implementationLimitation: string;
  /** The limitation that says how far `data` and `length` can be trusted. */
  readonly dataLimitation: string;
}

/**
 * The namespace every rule file is compiled into. yara 4 reads a rule
 * argument as a file path, relative to its working directory, when that
 * file exists, and otherwise splits it at the first `:` into NAMESPACE:FILE.
 * With this prefix and the working directory at the filesystem root, the whole
 * argument names no file, so yara takes the explicit namespace and reads the
 * rest of the argument verbatim as the snapshot path even if TMPDIR contains `:`.
 */
const RULE_NAMESPACE = "rea";

/** Every rule argument, namespaced; see RULE_NAMESPACE. */
const ruleArguments = (staged: StagedScanInputs): readonly string[] =>
  staged.rules.map((rule) => `${RULE_NAMESPACE}:${rule.snapshotPath}`);

/**
 * The two implementations. In each argv every snapshot path is absolute, so
 * none parses as an option.
 */
const YARA_DIALECTS: Readonly<Record<YaraImplementation, YaraDialect>> = {
  yara: {
    implementation: "yara",
    label: "yara",
    outputUnit: "line",
    // Print matching strings with their lengths, metadata and tags, and
    // suppress console-module output so stdout carries only matches.
    arguments: (staged) => [
      "-s",
      "-L",
      "-m",
      "-g",
      "-q",
      ...(staged.fastScan ? ["-f"] : []),
      ...ruleArguments(staged),
      staged.target.snapshotPath,
    ],
    parser: (scannedPath, maxListed) =>
      new YaraMatchOutputParser(scannedPath, maxListed),
    diagnostics: (stderr, staged) => ({
      ...parseYaraDiagnostics(
        stderr,
        staged.target.snapshotPath,
        ruleSnapshotPaths(staged),
      ),
      // yara 4.x exits EXIT_FAILURE after every error it reports.
      reportedErrors: [],
    }),
    implementationLimitation:
      "REA ran the selected command as YARA 4.x (yara), chosen by its file name; its version is not observed.",
    // yara 4.6.0 `-L` prints the kept data length, so a 600-byte match
    // reports 512 (checked against the matched bytes).
    dataLimitation:
      "String data is yara's display text of at most the first 512 matched bytes, and yara 4.x reports a longer match's length as 512; read file_offset and length from the artifact for the bytes yara kept.",
  },
  "yara-x": {
    implementation: "yara-x",
    label: "yr",
    outputUnit: "record",
    // yr's namespace split is the first `:` (`path_with_namespace_parser`),
    // so the `rea:` prefix also keeps a TMPDIR containing `:` intact.
    arguments: (staged) => [
      "scan",
      "--output-format=ndjson",
      `--print-strings=${String(YARA_X_PRINTED_MATCH_BYTES)}`,
      "--print-meta",
      "--print-tags",
      "--disable-console-logs",
      ...(staged.fastScan ? ["--fast-scan"] : []),
      ...ruleArguments(staged),
      staged.target.snapshotPath,
    ],
    parser: (scannedPath, maxListed) =>
      new YaraXMatchOutputParser(scannedPath, maxListed),
    diagnostics: (stderr, staged) =>
      parseYaraXDiagnostics(stderr, staged.target.snapshotPath),
    implementationLimitation:
      "REA ran the selected command as YARA-X (yr), chosen by its file name; its version is not observed.",
    dataLimitation: `String data is yr's display text of at most the first ${String(YARA_X_PRINTED_MATCH_BYTES)} matched bytes, followed by " ... N more bytes" when longer; length is the full match length, so read file_offset and length from the artifact for the exact bytes.`,
  },
};

/**
 * yara 4.x `cli/yara.c` ends through `exit_with_code(EXIT_FAILURE)` for compile
 * errors, `--fail-on-warnings` and scan errors, and C's EXIT_FAILURE is 1.
 */
const YARA_EXIT_FAILURE = 1;

/** The rule file paths yara was given, as it names them in diagnostics. */
const ruleSnapshotPaths = (staged: StagedScanInputs): readonly string[] =>
  staged.rules.map((rule) => rule.snapshotPath);

/** The selected rule file yara named in a compile error, if it is one. */
const ruleFileIndex = (staged: StagedScanInputs, source: string): number => {
  const prefix = `${RULE_NAMESPACE}:`;
  const named = source.startsWith(prefix)
    ? source.slice(prefix.length)
    : source;
  return staged.rules.findIndex((rule) => rule.snapshotPath === named);
};

/** Replace internal snapshot paths with the caller's selected paths in yara text. */
const restoreCallerPaths = (text: string, staged: StagedScanInputs): string => {
  let restored = text;
  for (const rule of staged.rules) {
    restored = restored
      .replaceAll(`${RULE_NAMESPACE}:${rule.snapshotPath}`, rule.callerPath)
      .replaceAll(rule.snapshotPath, rule.callerPath);
  }
  return restored.replaceAll(
    staged.target.snapshotPath,
    staged.target.callerPath,
  );
};

/**
 * Pre-flight path checks that cannot be expressed in the portable schema:
 * - yara prints one match per line and names the scanned path on each rule
 *   line, so a line break in a selected path makes its output ambiguous.
 * - On Windows, the child runs from the scanned path's root (for example
 *   `D:\`). A drive-relative rooted path such as `\rules\packers.yar` would
 *   resolve against REA's current drive when hashing and against the child's
 *   drive when yara opens it, so Windows paths must be drive-qualified or UNC.
 */
const pathInputRefusal = (
  input: InspectYaraMatchesInput,
  platform: NodeJS.Platform,
): AnalysisInputError | undefined => {
  const fields: { path: (string | number)[]; value: string }[] = [
    { path: ["path"], value: input.path },
    ...input.rule_paths.map((value, index) => ({
      path: ["rule_paths", index],
      value,
    })),
  ];
  const issues: {
    path: (string | number)[];
    reason: "invalid_value";
    message: string;
  }[] = [];
  let hasLineBreak = false;
  let hasUnqualifiedWindowsPath = false;
  for (const { path, value } of fields) {
    if (/[\r\n]/u.test(value)) {
      hasLineBreak = true;
      issues.push({
        path,
        reason: "invalid_value",
        message:
          "The path contains a line break, which yara's line-oriented output cannot represent.",
      });
    }
    if (platform === "win32" && !isQualifiedCallerPath(value, platform)) {
      hasUnqualifiedWindowsPath = true;
      issues.push({
        path,
        reason: "invalid_value",
        message:
          "On Windows, paths must be drive-qualified (for example C:\\...) or UNC paths so they do not depend on the working drive.",
      });
    }
  }
  if (issues.length === 0) return undefined;
  const remediation = [
    ...(hasLineBreak
      ? ["Rename or link the file to a path without line breaks."]
      : []),
    ...(hasUnqualifiedWindowsPath
      ? ["Pass drive-qualified or UNC paths for path and rule_paths."]
      : []),
  ].join(" ");
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage:
        "yara cannot be given these paths: its output is line-oriented, and a Windows path must not depend on the working drive.",
      remediationAction: `${remediation} Then retry.`,
    },
    issues,
  );
};

/**
 * yara reads an included file while it compiles, outside the hashed snapshot,
 * so its rules would not be bound to this Evidence. A selected rule file with
 * an `include` directive is refused before yara starts.
 */
const ruleIncludeRefusal = (
  input: InspectYaraMatchesInput,
  scans: readonly YaraIncludeScan[],
): AnalysisInputError | undefined => {
  const found = scans.flatMap((scan, index) =>
    scan.total === 0 ? [] : [{ index, scan }],
  );
  if (found.length === 0) return undefined;
  const issues = found.flatMap(({ index, scan }) => {
    const rulePath = input.rule_paths[index]!;
    const listed = scan.directives.map((directive) => ({
      path: ["rule_paths", index],
      reason: "invalid_value" as const,
      message: `${rulePath}(${String(directive.line)}:${String(directive.column)}): include ${directive.path === null ? "directive" : JSON.stringify(directive.path)}; included files are not hashed into this Evidence.`,
    }));
    const unlisted = scan.total - scan.directives.length;
    return unlisted === 0
      ? listed
      : [
          ...listed,
          {
            path: ["rule_paths", index],
            reason: "invalid_value" as const,
            message: `${rulePath}: ${String(unlisted)} more include directives are not listed.`,
          },
        ];
  });
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `The selected rules contain include directives, which this tool refuses: ${issues.map((issue) => issue.message).join("; ")}`,
      remediationAction:
        "Remove each include directive and pass the included file as another rule_paths entry, or inline its rules into the selected file, so every rule yara compiles is hashed. Then retry.",
      diagnostics: {
        include_directives: found.map(({ index, scan }) => ({
          rule_path_index: index,
          total: scan.total,
          listed: scan.directives.map(({ line, column, path }) => ({
            line,
            column,
            path,
          })),
        })),
      },
    },
    issues,
  );
};

/** The repair each kind of compile error needs, in the order they are reported. */
const COMPILE_ERROR_REMEDIATION: Readonly<
  Record<YaraCompileErrorKind, string>
> = {
  syntax: "Fix the rule syntax at the reported line.",
  undefined:
    "Define the identifier or string, or import the module that provides it; rules that need external variables or module data cannot be compiled by this tool.",
  duplicate:
    "Names must be unique in their scope: rule names across all selected files, and string, tag and metadata identifiers within their rule. Rename or remove the duplicated identifier at the reported source and line.",
  unreadable_file:
    "Select a rule file that exists and is readable, or remove it from rule_paths.",
  other: "Fix the reported rule source, or remove that file from rule_paths.",
};

/** One repair sentence per kind present, then the retry. */
const compileRemediation = (diagnostics: YaraDiagnostics): string =>
  [
    ...new Set(
      diagnostics.compileErrors.map(
        ({ kind }) => COMPILE_ERROR_REMEDIATION[kind],
      ),
    ),
    "Then retry.",
  ].join(" ");

/** Lines yara wrote that match no documented form, kept for the caller. */
const unrecognizedDiagnostics = (
  diagnostics: YaraDiagnostics,
  staged: StagedScanInputs,
): Readonly<Record<string, unknown>> =>
  diagnostics.unrecognized.length === 0
    ? {}
    : {
        unrecognized_stderr_lines: diagnostics.unrecognized.map((line) =>
          restoreCallerPaths(line, staged),
        ),
      };

/** A rule source yara refused to compile is the caller's selection. */
const ruleCompileError = (
  dialect: YaraDialect,
  diagnostics: YaraDiagnostics,
  staged: StagedScanInputs,
  details: AnalysisErrorOptions,
): AnalysisInputError => {
  const compileErrors = diagnostics.compileErrors.map((failure) => {
    const index =
      failure.source === null ? -1 : ruleFileIndex(staged, failure.source);
    const source =
      failure.source === null
        ? null
        : index === -1
          ? restoreCallerPaths(failure.source, staged)
          : staged.rules[index]!.callerPath;
    return {
      index,
      failure: {
        ...failure,
        source,
        message: restoreCallerPaths(failure.message, staged),
      },
    };
  });
  const issues = compileErrors.map(({ index, failure }) => ({
    path: index === -1 ? ["rule_paths"] : ["rule_paths", index],
    reason: "invalid_value" as const,
    message: `${failure.source === null ? "" : `${failure.source}${failure.line === null ? "" : `(${String(failure.line)})`}: `}${failure.rule === null ? "" : `rule "${failure.rule}": `}${failure.message}`,
  }));
  return new AnalysisInputError(
    OPERATION,
    {
      ...details,
      conformsToInputContract: true,
      userMessage: `${dialect.label} could not compile the selected rules: ${issues.map((issue) => issue.message).join("; ")}`,
      remediationAction: compileRemediation(diagnostics),
      diagnostics: {
        ...details.diagnostics,
        compile_errors: compileErrors.map(({ failure }) => failure),
        ...unrecognizedDiagnostics(diagnostics, staged),
      },
    },
    issues,
  );
};

/** What one yara outcome means; owner-observed facts are shared. */
const yaraOutcomeContext = (
  dialect: YaraDialect,
  staged: StagedScanInputs,
  settings: YaraScanSettings,
  command: string,
): ProviderOutcomeContext => ({
  providerId: PROVIDER_ID,
  operation: OPERATION,
  capturedOutput: capturedProviderOutput,
  details: { diagnostics: { command } },
  timeout: {
    ms: settings.command_timeout_ms.value,
    limit: analysisSettingLimit(
      "yara.command_timeout_ms",
      settings.command_timeout_ms.value,
      settings.command_timeout_ms.source,
    ),
  },
  outputLimit: {
    reason: `${dialect.label} output exceeded max_output_bytes (${String(settings.max_output_bytes.value)} bytes on stdout or stderr).`,
    limits: { max_output_bytes: settings.max_output_bytes.value },
    recovery: { retryable: false },
    limit: analysisSettingLimit(
      "yara.max_output_bytes",
      settings.max_output_bytes.value,
      settings.max_output_bytes.source,
    ),
  },
  launchUnavailable: (failure, details) => {
    const reason =
      failure.kind === "missing"
        ? `The yara command ${command} was not found (${describeLaunchFailure(failure)}).`
        : `The yara command ${command} could not be started (${describeLaunchFailure(failure)}).`;
    return new AnalysisCapabilityUnavailableError(
      PROVIDER_ID,
      OPERATION,
      reason,
      {
        ...details,
        userMessage: `${reason} ${YARA_COMMAND_REMEDIATION}`,
        remediationAction: YARA_COMMAND_REMEDIATION,
      },
    );
  },
  dialect: (outcome, details, unclassified) => {
    const diagnostics = dialect.diagnostics(
      outcome.output?.snapshot.stderr.text ?? "",
      staged,
    );
    // yara and yr exit EXIT_FAILURE after printing why they refused the rules
    // or the file.
    const reported =
      outcome.kind === "exited" &&
      outcome.exitCode === YARA_EXIT_FAILURE &&
      outcome.signal === null &&
      !outcome.stopRequested &&
      outcome.output?.truncated === false;
    if (reported && diagnostics.compileErrors.length > 0)
      return ruleCompileError(dialect, diagnostics, staged, details);
    return unclassified({
      diagnostics: {
        ...(diagnostics.scanErrors.length === 0
          ? {}
          : {
              scan_errors: diagnostics.scanErrors.map(({ reason }) =>
                restoreCallerPaths(reason, staged),
              ),
            }),
        ...unrecognizedDiagnostics(diagnostics, staged),
      },
    });
  },
});

/**
 * Classify one yara run through the shared command outcome owner and move
 * any unresolved process cleanup to the provider scope, which retries it
 * before the next scan and on close.
 */
const yaraCommandFailure = (
  cause: unknown,
  context: ProviderOutcomeContext,
  resources: ArtifactResourceScope,
) => {
  return projectArtifactCommandFailure(cause, resources, OPERATION, (outcome) =>
    outcome === undefined
      ? new ProviderAdapterError(PROVIDER_ID, OPERATION, { cause })
      : classifyProviderOutcome(outcome, context),
  );
};

interface CompletedScan {
  readonly parsed: YaraParsedMatches;
  readonly warnings: readonly string[];
}

const buildYaraMatchesReport = (
  dialect: YaraDialect,
  input: InspectYaraMatchesInput,
  staged: StagedScanInputs,
  settings: YaraScanSettings,
  maxFileBytes: number,
  scan: CompletedScan,
): YaraMatches => ({
  artifact: {
    path: input.path,
    sha256: staged.target.sha256,
    bytes: staged.target.bytes,
  },
  rule_files: staged.rules.map((rule) => ({
    path: rule.callerPath,
    sha256: rule.sha256,
    bytes: rule.bytes,
  })),
  implementation: dialect.implementation,
  fast_scan: input.fast_scan === true,
  matches: [...scan.parsed.matches],
  coverage: {
    status:
      scan.parsed.listedStringMatches < scan.parsed.stringMatches
        ? "partial"
        : "complete",
    matched_rules: scan.parsed.matches.length,
    string_matches: scan.parsed.stringMatches,
    listed_string_matches: scan.parsed.listedStringMatches,
  },
  limits: { ...settings, max_file_bytes: maxFileBytes },
  warnings: [...scan.warnings],
  limitations: limitations(dialect, input, scan.parsed, settings),
});

const limitations = (
  dialect: YaraDialect,
  input: InspectYaraMatchesInput,
  parsed: YaraParsedMatches,
  settings: YaraScanSettings,
): string[] => [
  dialect.implementationLimitation,
  `The scanned file and rule files are copied into an owned snapshot while computing their SHA-256 digests, and ${dialect.label} reads only those snapshot files; rule files with include directives are refused, and module data that ${dialect.label} reads is not bound to this Evidence.`,
  "Only matching rules are reported; a rule that is absent did not match this file under these rules.",
  dialect.dataLimitation,
  ...(parsed.listedStringMatches < parsed.stringMatches
    ? [
        `${String(parsed.stringMatches - parsed.listedStringMatches)} of ${String(parsed.stringMatches)} string matches are counted but not listed because max_matches is ${String(settings.max_matches.value)}.`,
      ]
    : []),
  ...(input.fast_scan === true
    ? [
        "fast_scan stops at the first match of each string, so string match counts are lower bounds.",
      ]
    : []),
];

/**
 * Per-scan cleanup owner: closes child file handles and any retained command
 * before removing the private snapshot root, and retries in that order.
 */
class YaraScanSnapshot {
  readonly files = new ArtifactResourceScope();
  #rootClosed = false;

  constructor(readonly root: Pick<PrivateRuntimeRoot, "path" | "close">) {}

  get path(): string {
    return this.root.path;
  }

  get hasPendingFiles(): boolean {
    return this.files.hasPending;
  }

  get cleanupResources(): readonly string[] {
    return [
      ...new Set([
        ...this.files.cleanupResources,
        ...(this.#rootClosed ? [] : [this.root.path]),
      ]),
    ];
  }

  async close(): Promise<void> {
    await this.files.close();
    if (!this.#rootClosed) {
      await this.root.close();
      this.#rootClosed = true;
    }
  }
}

/** Runs caller-supplied YARA rules against one stable local file. */
export class YaraMatchesProvider implements YaraMatchesPort {
  readonly identity = YARA_PROVIDER_IDENTITY;

  /** The Evidence provider of a scan that `implementation` produced. */
  evidenceProvider(implementation: YaraImplementation): ProviderIdentity {
    return YARA_IMPLEMENTATION_IDENTITIES[implementation];
  }
  readonly #resources = new ArtifactResourceScope();

  constructor(readonly options: YaraMatchesProviderOptions) {}

  /** Retry retained command, snapshot, and descriptor cleanup. */
  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      YARA_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    { input, settings }: YaraScanRequest,
    options?: ExecutionOptions,
  ): Promise<Result<YaraMatches, AnalysisError>> {
    const signal = options?.signal;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const maxFileBytes = input.max_file_bytes ?? YARA_FILE_BYTES.default_value;
    const refusal = pathInputRefusal(input, platform);
    if (refusal !== undefined) return err(refusal);
    const command = this.options.selectCommand();
    if (!command.ok) return err(command.error);
    const dialect =
      YARA_DIALECTS[yaraImplementationOf(command.value, platform)];
    let phase: ReadPhase | undefined;
    const completedFiles: CompletedAdmittedFiles = {
      rules: new Map(),
      target: undefined,
    };
    try {
      return await this.#resources.run(async () => {
        const snapshot = new YaraScanSnapshot(
          await this.#createRuntime(platform),
        );
        let outcome:
          | { readonly kind: "completed"; readonly value: YaraMatches }
          | { readonly kind: "failed"; readonly cause: unknown };
        try {
          outcome = {
            kind: "completed",
            value: await this.#inspectInSnapshot(
              snapshot,
              dialect,
              command.value,
              input,
              settings,
              maxFileBytes,
              signal,
              (next) => {
                phase = next;
              },
              completedFiles,
            ),
          };
        } catch (cause: unknown) {
          outcome = { kind: "failed", cause };
        }
        const scanLease = AnalysisCleanupLease.forCloseOwner(
          snapshot,
          snapshot.path,
        );
        const scanOwner = {
          kind: "lease" as const,
          resource: snapshot.path,
          lease: scanLease,
        };
        const completed =
          outcome.kind === "completed" ? outcome.value : undefined;
        const cleanupOutcome = ():
          | { readonly kind: "completed" }
          | { readonly kind: "failed"; readonly cause: unknown } => {
          if (outcome.kind === "failed")
            return { kind: "failed", cause: outcome.cause };
          if (signal?.aborted)
            return {
              kind: "failed",
              cause: new ArtifactReaderFailure(
                "cancelled",
                "Artifact read cancelled",
                { cause: signal.reason, partialObservation: outcome.value },
              ),
            };
          return { kind: "completed" };
        };
        const composeSnapshotCleanup = (
          primary: AnalysisError,
          lease: AnalysisCleanupLease,
          failure: { readonly reason: string; readonly cause?: unknown },
        ): AnalysisError => {
          const scanCleanup = new ProviderCleanupError(
            PROVIDER_ID,
            [snapshot.path],
            { reason: failure.reason },
            {
              operation: OPERATION,
              ...(failure.cause === undefined ? {} : { cause: failure.cause }),
            },
          );
          scanCleanup.bindCleanupResourceOwner(lease);
          lease.bindCleanupError(scanCleanup);
          return analysisErrorWithCleanupDependencies(
            primary,
            scanCleanup,
            OPERATION,
          );
        };
        // Never remove the snapshot root while child handles or the child
        // process remain open; retain the ordered per-scan owner to retry
        // child cleanup first and root removal second.
        if (snapshot.hasPendingFiles) {
          this.#resources.retain(scanOwner);
          const pendingReason = `Snapshot directory ${snapshot.path} remains owned until child handles close`;
          if (
            outcome.kind === "failed" &&
            outcome.cause instanceof AnalysisError
          )
            throw composeSnapshotCleanup(outcome.cause, scanLease, {
              reason: pendingReason,
            });
          throw this.#resources.cleanupFailure(
            cleanupOutcome(),
            [
              {
                kind: "failed",
                cause: new Error(pendingReason),
                owner: scanOwner,
                lease: scanLease,
              },
            ],
            completed,
          );
        }
        const release = await this.#resources.release(scanOwner);
        if (release.kind === "failed") {
          if (
            outcome.kind === "failed" &&
            outcome.cause instanceof AnalysisError
          )
            throw composeSnapshotCleanup(outcome.cause, release.lease, {
              reason: ArtifactReaderFailure.cleanupObservation(
                release.cause,
                snapshot.path,
              ).reason,
              cause: release.cause,
            });
          throw this.#resources.cleanupFailure(
            cleanupOutcome(),
            [release],
            completed,
          );
        }
        if (outcome.kind === "failed") throw outcome.cause;
        if (signal?.aborted)
          throw cancelledBy(OPERATION, signal, {
            partialObservation: outcome.value,
          });
        return ok(outcome.value);
      });
    } catch (cause: unknown) {
      const failure = this.#failure(
        cause,
        input,
        phase,
        maxFileBytes,
        completedFiles,
      );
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

  async #createRuntime(
    platform: NodeJS.Platform,
  ): Promise<Pick<PrivateRuntimeRoot, "path" | "close">> {
    try {
      return this.options.createRuntime === undefined
        ? await PrivateRuntimeRoot.create({ prefix: "rea-yara-", platform })
        : await this.options.createRuntime();
    } catch (cause: unknown) {
      if (cause instanceof RuntimeControlUnavailableError)
        throw runtimeControlCapabilityError(PROVIDER_ID, OPERATION, cause);
      throw privateWorkspaceFailure(PROVIDER_ID, OPERATION, cause, null);
    }
  }

  async #stageFile(
    sourcePath: string,
    destinationPath: string,
    maxFileBytes: number,
    signal: AbortSignal | undefined,
    snapshot: YaraScanSnapshot,
    options?: {
      /** Sees every byte staged, unchanged, in order. */
      readonly observe?: (chunk: Buffer) => void;
      readonly onIdentity?: (identity: {
        readonly path: string;
        readonly sha256: string;
        readonly bytes: number;
      }) => void;
    },
  ): Promise<StagedSnapshotFile> {
    const observe = options?.observe;
    const onIdentity = options?.onIdentity;
    let destHandle;
    try {
      destHandle =
        this.options.openSnapshotFile === undefined
          ? await open(destinationPath, "wx", 0o600)
          : await this.options.openSnapshotFile(destinationPath);
    } catch (cause: unknown) {
      throw privateWorkspaceFailure(
        PROVIDER_ID,
        OPERATION,
        cause,
        snapshot.path,
      );
    }
    return withArtifactFileHandle(
      destinationPath,
      destHandle,
      snapshot.files,
      signal,
      async (dest) => {
        const writeChunk = async (bytes: Buffer): Promise<void> => {
          if (bytes.length === 0) return;
          try {
            await dest.writeFile(bytes);
          } catch (cause: unknown) {
            throw privateWorkspaceFailure(
              PROVIDER_ID,
              OPERATION,
              cause,
              snapshot.path,
            );
          }
        };
        let streamed;
        try {
          streamed = await streamStableArtifact(sourcePath, maxFileBytes, {
            retainBytes: () => 0,
            signal,
            resourceScope: snapshot.files,
            onChunk: async (chunk) => {
              observe?.(chunk);
              await writeChunk(chunk);
            },
          });
        } catch (cause: unknown) {
          const completed = completedStableArtifactStream(cause);
          if (completed !== undefined)
            onIdentity?.({
              path: sourcePath,
              sha256: completed.sha256,
              bytes: completed.size,
            });
          throw cause;
        }
        onIdentity?.({
          path: sourcePath,
          sha256: streamed.sha256,
          bytes: streamed.size,
        });
        const state = await dest.stat({ bigint: true });
        return {
          callerPath: sourcePath,
          snapshotPath: destinationPath,
          sha256: streamed.sha256,
          bytes: streamed.size,
          state,
        };
      },
    );
  }

  async #inspectInSnapshot(
    snapshot: YaraScanSnapshot,
    dialect: YaraDialect,
    command: string,
    input: InspectYaraMatchesInput,
    settings: YaraScanSettings,
    maxFileBytes: number,
    signal: AbortSignal | undefined,
    setPhase: (phase: ReadPhase) => void,
    completedFiles: CompletedAdmittedFiles,
  ): Promise<YaraMatches> {
    const rulePhase = (index: number, path: string): ReadPhase => ({
      path,
      field: ["rule_paths", index],
      description: "rule file",
    });
    const targetPhase: ReadPhase = {
      path: input.path,
      field: "path",
      description: "file",
    };
    const stagedRules: StagedSnapshotFile[] = [];
    const includeScans: YaraIncludeScan[] = [];
    for (const [index, path] of input.rule_paths.entries()) {
      setPhase(rulePhase(index, path));
      const includes = createYaraIncludeScanner(dialect.implementation);
      stagedRules.push(
        await this.#stageFile(
          path,
          join(snapshot.path, `rule-${String(index)}.yar`),
          maxFileBytes,
          signal,
          snapshot,
          {
            observe: (chunk) => {
              includes.push(chunk);
            },
            onIdentity: (identity) => {
              completedFiles.rules.set(index, identity);
            },
          },
        ),
      );
      includeScans.push(includes.finish());
    }
    const includeRefusal = ruleIncludeRefusal(input, includeScans);
    if (includeRefusal !== undefined) throw includeRefusal;
    setPhase(targetPhase);
    const stagedTarget = await this.#stageFile(
      input.path,
      join(snapshot.path, "target.bin"),
      maxFileBytes,
      signal,
      snapshot,
      {
        onIdentity: (identity) => {
          completedFiles.target = identity;
        },
      },
    );
    const staged: StagedScanInputs = {
      target: stagedTarget,
      rules: stagedRules,
      fastScan: input.fast_scan === true,
    };
    const verifySnapshots = async (
      checkSignal: AbortSignal | undefined,
      trackPhase: boolean,
    ): Promise<void> => {
      // Verify that neither the target snapshot nor any rule snapshot was
      // modified while yara ran before attributing matches to their digests.
      if (trackPhase) setPhase(targetPhase);
      await assertStableArtifactState(
        stagedTarget.snapshotPath,
        stagedTarget.state,
        checkSignal,
      );
      for (const [index, rule] of stagedRules.entries()) {
        if (trackPhase) setPhase(rulePhase(index, rule.callerPath));
        await assertStableArtifactState(
          rule.snapshotPath,
          rule.state,
          checkSignal,
        );
      }
    };
    const retainVerifiedScan = async (
      cause: unknown,
      completed: CompletedScan | undefined,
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
        await verifySnapshots(undefined, false);
        cause.retainPartialObservation(
          buildYaraMatchesReport(
            dialect,
            input,
            staged,
            settings,
            maxFileBytes,
            completed,
          ),
        );
      } catch {
        // Keep file checks before presenting matches as a verified report:
        // if a snapshot changed or could not be re-verified, leave only the
        // scanned file's snapshot hash on the primary failure.
      }
    };
    let observedScan: CompletedScan | undefined;
    try {
      const scan = await this.#scan(
        dialect,
        command,
        staged,
        settings,
        snapshot.files,
        signal,
        (completed) => {
          observedScan = completed;
        },
      );
      observedScan = scan;
      await verifySnapshots(signal, true);
      assertArtifactReadActive(signal);
      return buildYaraMatchesReport(
        dialect,
        input,
        staged,
        settings,
        maxFileBytes,
        scan,
      );
    } catch (cause: unknown) {
      await retainVerifiedScan(cause, observedScan);
      throw cause;
    }
  }

  async #scan(
    dialect: YaraDialect,
    command: string,
    staged: StagedScanInputs,
    settings: YaraScanSettings,
    scanResources: ArtifactResourceScope,
    signal: AbortSignal | undefined,
    onCompleted?: (scan: CompletedScan) => void,
  ): Promise<CompletedScan> {
    const parser = dialect.parser(
      staged.target.snapshotPath,
      settings.max_matches.value,
    );
    const context = yaraOutcomeContext(dialect, staged, settings, command);
    const maxOutputBytes = settings.max_output_bytes.value;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    const pathApi = platform === "win32" ? win32 : posix;
    let completed: Result<CompletedScan, AnalysisError> | undefined;
    const finalize = (
      observedSnapshot: ProviderProcessSnapshot,
    ): Result<CompletedScan, AnalysisError> => {
      const diagnostics = dialect.diagnostics(
        observedSnapshot.stderr.text,
        staged,
      );
      // yr reports a file it could not scan and still exits 0; its matches
      // would read as a complete scan that matched nothing.
      if (diagnostics.reportedErrors.length > 0)
        return err(
          new ProviderAdapterError(PROVIDER_ID, OPERATION, {
            userMessage: `${dialect.label} reported an error while scanning, so its matches are incomplete: ${restoreCallerPaths(diagnostics.reportedErrors[0]!, staged)}`,
            capturedOutput: capturedProviderOutput(observedSnapshot),
            diagnostics: {
              command,
              exit_code: observedSnapshot.exitCode ?? null,
              reported_errors: diagnostics.reportedErrors.map((text) =>
                restoreCallerPaths(text, staged),
              ),
              ...(diagnostics.scanErrors.length === 0
                ? {}
                : {
                    scan_errors: diagnostics.scanErrors.map(({ reason }) =>
                      restoreCallerPaths(reason, staged),
                    ),
                  }),
            },
          }),
        );
      const parsed = parser.finish();
      if (!parsed.ok)
        return err(
          new AnalysisOutputError(
            OPERATION,
            `${dialect.label} stdout ${dialect.outputUnit} ${String(parsed.error.line)} is not a documented match ${dialect.outputUnit}: ${parsed.error.reason}.`,
            { capturedOutput: capturedProviderOutput(observedSnapshot) },
          ),
        );
      return ok({
        parsed: parsed.value,
        warnings: [...diagnostics.warnings, ...diagnostics.unrecognized].map(
          (line) => restoreCallerPaths(line, staged),
        ),
      });
    };
    let snapshot: ProviderProcessSnapshot;
    try {
      // Ownership preparation has its own deadline; it does not spend yara's.
      await prepareOwnedCommand(signal);
      snapshot = await runOwnedCommand(
        {
          command,
          arguments: dialect.arguments(staged),
          // See RULE_NAMESPACE: no relative path resolves to a rule file.
          cwd: pathApi.parse(staged.target.snapshotPath).root,
          runId: `rea-yara-${randomUUID()}`,
          hostEnvironment: {
            ...snapshotEnvironment(this.options.environment, platform),
            LC_ALL: "C",
            LANG: "C",
          },
        },
        {
          timeoutMs: settings.command_timeout_ms.value,
          diagnosticBytes: maxOutputBytes,
          stdout: yaraMatchOutputSink(parser),
          maxStdoutBytes: maxOutputBytes,
          observeCompleted: (observed) => {
            completed = finalize(observed);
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
          scanResources,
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
      throw yaraCommandFailure(cause, context, scanResources);
    }
    const result = completed ?? finalize(snapshot);
    if (!result.ok) throw result.error;
    return result.value;
  }

  #failure(
    cause: unknown,
    input: InspectYaraMatchesInput,
    phase: ReadPhase | undefined,
    maxFileBytes: number,
    completedFiles: CompletedAdmittedFiles,
  ) {
    const read = phase ?? {
      path: input.path,
      field: "path",
      description: "file",
    };
    const facts = artifactFilePrimaryFacts(cause);
    const primary = classifyProviderFailure(
      facts.cause,
      offlineArtifactFailureDialect(facts, {
        providerId: PROVIDER_ID,
        operation: OPERATION,
        path: read.path,
        description: read.description,
        field: read.field,
        fileSize: (failure) =>
          parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              YARA_SCAN_FORMAT,
              failure.message,
              { name: "max_file_bytes", maximum: maxFileBytes },
              { cause: failure },
            ),
            {
              path: read.path,
              retryable: false,
              limit: yaraFileBytesLimit(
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
    // `primary` already names the failing `read.path`. Once the scanned target
    // file is hashed, attribute `partialObservation` to it; if failure happened
    // after hashing a rule file before target staging, attribute it only to
    // that failing rule file. Keep all other completed admitted rule identities
    // separately as `argumentObservations` so earlier rules survive later failures.
    const failingRuleIndex =
      Array.isArray(read.field) &&
      read.field[0] === "rule_paths" &&
      typeof read.field[1] === "number"
        ? read.field[1]
        : undefined;
    const primaryFileIdentity =
      completedFiles.target ??
      (failingRuleIndex === undefined
        ? undefined
        : completedFiles.rules.get(failingRuleIndex));
    const projected = projectStableArtifactFailure(
      cause,
      primary,
      primaryFileIdentity === undefined ? read.path : primaryFileIdentity.path,
      PROVIDER_ID,
      OPERATION,
      primaryFileIdentity,
    );
    const hasCompleteReport =
      projected.partialObservation !== undefined &&
      "matches" in projected.partialObservation;
    if (!hasCompleteReport && completedFiles.rules.size > 0) {
      const rootPrimary = primaryAnalysisError(projected);
      for (const [index, identity] of completedFiles.rules.entries()) {
        if (completedFiles.target === undefined && failingRuleIndex === index)
          continue;
        const observation = completedStableArtifactObservation(
          undefined,
          identity.path,
          identity,
        );
        if (observation === undefined) continue;
        const argument = `rule_paths[${String(index)}]`;
        projected.retainArgumentObservation(argument, observation);
        if (rootPrimary !== projected)
          rootPrimary.retainArgumentObservation(argument, observation);
      }
    }
    return projected;
  }
}
