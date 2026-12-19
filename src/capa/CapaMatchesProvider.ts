import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  opendir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import type { Dirent } from "node:fs";
import { posix, win32 } from "node:path";

import { OwnedDirectoryHandle } from "../filesystem/OwnedDirectoryHandle.js";

import { isQualifiedCallerPath } from "../filesystem/callerPath.js";

import {
  CAPA_COMMAND_REMEDIATION,
  CAPA_RULES_REMEDIATION,
  CAPA_PROVIDER_IDENTITY,
} from "./CapaProviderIdentity.js";
import { parseCapaResult, type CapaParsedResult } from "./CapaOutput.js";
import {
  AnalysisCleanupLease,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  assertStableArtifactState,
  closeArtifactScope,
  completedStableArtifactObservation,
  projectStableArtifactFailure,
} from "../resources/index.js";
import {
  OwnedCommandFailure,
  OwnedCommandStdoutBytes,
  prepareOwnedCommand,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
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
import type { AnalysisErrorOptions } from "../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  cancelledBy,
  carriedReason,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { decodeLimit } from "../domain/parseFailure.js";
import { parseLimitConstraint } from "../domain/parseFailureAnalysisError.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  CAPA_FILE_BYTES,
  CAPA_RULE_BYTES,
  CAPA_RULE_FILES,
  capaFileBytesLimit,
  capaRuleBytesLimit,
  capaRuleFilesLimit,
  capaRuleWalkEntries,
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
const CAPA_SCAN_FORMAT = "capa-scan";
const CAPA_RULE_EXTENSION = ".yml";

export type CapaLauncher = (
  options: OwnedProviderProcessSpawnOptions,
) => Promise<SpawnedOwnedProviderProcess>;

export type CapaCommandSelection = () => Result<string, AnalysisError>;

export interface CapaMatchesProviderOptions {
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly selectCommand: CapaCommandSelection;
  readonly platform?: NodeJS.Platform;
  readonly launcher?: CapaLauncher;
  readonly createRuntime?: () => Promise<
    Pick<PrivateRuntimeRoot, "path" | "close">
  >;
  readonly openSnapshotFile?: (path: string) => Promise<FileHandle>;
}

interface ReadPhase {
  readonly path: string;
  readonly field: "path" | "rules_path";
  readonly description: string;
}

interface CompletedAdmittedFiles {
  rule: CompletedFileIdentity | undefined;
  ruleArgument: string | undefined;
  readonly rules: Map<string, CompletedFileIdentity>;
  ruleSet: CompletedRuleSet | undefined;
  target: CompletedFileIdentity | undefined;
  ruleBytesStaged: number;
  ruleIsLast: boolean;
}

type CompletedRuleSet = {
  readonly kind: "capa-rule-set";
  readonly path: string;
  readonly sha256: string;
  readonly files: number;
  readonly bytes: number;
};

interface StagedCapaRules {
  readonly callerPath: string;
  readonly snapshotPath: string;
  readonly files: readonly StagedSnapshotFile[];
  readonly sha256: string;
  readonly bytes: number;
}

interface StagedCapaInputs {
  readonly target: StagedSnapshotFile;
  readonly rules: StagedCapaRules | undefined;
}

const capaArguments = (
  input: InspectCapaMatchesInput,
  staged: StagedCapaInputs,
): readonly string[] => [
  "-j",
  "-q",
  ...(staged.rules === undefined ? [] : ["-r", staged.rules.snapshotPath]),
  ...(input.format === undefined ? [] : ["-f", input.format]),
  staged.target.snapshotPath,
];

const ruleManifestLine = (sha256: string, path: string): string =>
  /[\\\n\r]/u.test(path)
    ? `\\${sha256}  ${path
        .replaceAll("\\", "\\\\")
        .replaceAll("\n", "\\n")
        .replaceAll("\r", "\\r")}\n`
    : `${sha256}  ${path}\n`;

const ruleManifestDigest = (
  entries: readonly { readonly path: string; readonly sha256: string }[],
): string => {
  const hash = createHash("sha256");
  for (const { path, sha256 } of [...entries].sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  ))
    hash.update(ruleManifestLine(sha256, path));
  return hash.digest("hex");
};

const ruleCountRefusal = (
  rulesPath: string,
  maxRuleFiles: number,
): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      limit: capaRuleFilesLimit(maxRuleFiles),
      userMessage: `The rules directory ${rulesPath} holds more than ${String(maxRuleFiles)} rule files, which this tool does not copy into its snapshot.`,
      remediationAction: `Raise max_rule_files (up to ${String(CAPA_RULE_FILES.maximum)}), or select a rules directory with at most ${String(maxRuleFiles)} .yml rule files. Then retry.`,
    },
    [
      {
        path: ["rules_path"],
        reason: "invalid_value",
        message: `More than ${String(maxRuleFiles)} rule files.`,
      },
    ],
  );

const ruleWalkRefusal = (
  rulesPath: string,
  maxRuleFiles: number,
): AnalysisInputError => {
  const entries = capaRuleWalkEntries(maxRuleFiles);
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      limit: capaRuleFilesLimit(maxRuleFiles),
      userMessage: `The rules directory ${rulesPath} holds more than ${String(entries)} files and directories, more than this tool examines for max_rule_files ${String(maxRuleFiles)}.`,
      remediationAction: `Raise max_rule_files (up to ${String(CAPA_RULE_FILES.maximum)}); the walk examines four entries per allowed rule file plus 1024. Or select a rules directory that holds fewer files and directories other than its .yml rules. Then retry.`,
    },
    [
      {
        path: ["rules_path"],
        reason: "invalid_value",
        message: `More than ${String(entries)} directory entries.`,
      },
    ],
  );
};

interface ListedRuleFile {
  readonly parts: readonly string[];
  readonly sourcePath: string;
}

const underRulesPath = (
  rulesPath: string,
  parts: readonly string[],
  pathApi: typeof posix,
): string => {
  if (parts.length === 0) return rulesPath;
  const endsWithSeparator =
    rulesPath.endsWith(pathApi.sep) ||
    (pathApi.sep === "\\" && rulesPath.endsWith("/"));
  return `${endsWithSeparator ? rulesPath : rulesPath + pathApi.sep}${parts.join(pathApi.sep)}`;
};

const readRuleDirectory = async (
  path: string,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
  visit: (entry: Dirent) => Promise<void>,
): Promise<void> => {
  assertArtifactReadActive(signal);
  const owner = new OwnedDirectoryHandle(
    await opendir(path, { bufferSize: 32 }),
  );
  let outcome:
    | { readonly kind: "completed" }
    | { readonly kind: "failed"; readonly cause: unknown };
  try {
    for (;;) {
      assertArtifactReadActive(signal);
      const entry = await owner.handle.read();
      if (entry === null) break;
      await visit(entry);
    }
    outcome = { kind: "completed" };
  } catch (cause: unknown) {
    outcome = { kind: "failed", cause };
  }
  const lease = new AnalysisCleanupLease(() => owner.close(), [path]);
  const attempt = await resources.release({
    kind: "lease",
    resource: path,
    lease,
  });
  if (attempt.kind === "failed") {
    if (outcome.kind === "failed" && outcome.cause instanceof AnalysisError) {
      const cleanup = new ProviderCleanupError(
        PROVIDER_ID,
        [path],
        {
          reason: ArtifactReaderFailure.cleanupObservation(attempt.cause, path)
            .reason,
        },
        { operation: OPERATION, cause: attempt.cause },
      );
      cleanup.bindCleanupResourceOwner(lease);
      lease.bindCleanupError(cleanup);
      throw analysisErrorWithCleanupDependencies(
        outcome.cause,
        cleanup,
        OPERATION,
      );
    }
    throw resources.cleanupFailure(outcome, [attempt]);
  }
  if (outcome.kind === "failed") throw outcome.cause;
};

const listRuleDirectory = async (
  rulesPath: string,
  pathApi: typeof posix,
  maxRuleFiles: number,
  resources: ArtifactResourceScope,
  signal: AbortSignal | undefined,
): Promise<readonly ListedRuleFile[] | undefined> => {
  try {
    if (!(await stat(rulesPath)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const found: ListedRuleFile[] = [];
  const pending: (readonly string[])[] = [[]];
  const maxEntries = capaRuleWalkEntries(maxRuleFiles);
  let examined = 0;
  for (let parts = pending.pop(); parts !== undefined; parts = pending.pop()) {
    await readRuleDirectory(
      underRulesPath(rulesPath, parts, pathApi),
      resources,
      signal,
      async (entry) => {
        examined += 1;
        if (examined > maxEntries)
          throw ruleWalkRefusal(rulesPath, maxRuleFiles);
        const relative = [...parts, entry.name];
        if (entry.isDirectory()) {
          if (!entry.name.includes(".git")) pending.push(relative);
          return;
        }
        if (!entry.name.endsWith(CAPA_RULE_EXTENSION)) return;
        const entryPath = underRulesPath(rulesPath, relative, pathApi);
        let sourcePath = entryPath;
        if (entry.isSymbolicLink()) {
          const target = await realpath(entryPath).catch(() => undefined);
          const linked =
            target === undefined
              ? undefined
              : await stat(target).catch(() => undefined);
          if (linked?.isDirectory() === true) return;
          if (target !== undefined && linked?.isFile() === true)
            sourcePath = target;
        } else if (!entry.isFile()) return;
        found.push({ parts: relative, sourcePath });
        if (found.length > maxRuleFiles)
          throw ruleCountRefusal(rulesPath, maxRuleFiles);
      },
    );
  }
  return found;
};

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

const restoreCallerPaths = (text: string, staged: StagedCapaInputs): string => {
  const rules = staged.rules;
  const restored =
    rules === undefined
      ? text
      : text.replaceAll(rules.snapshotPath, () => rules.callerPath);
  return restored.replaceAll(
    staged.target.snapshotPath,
    () => staged.target.callerPath,
  );
};

const stderrReason = (stderr: string, staged: StagedCapaInputs): string => {
  const lines = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return restoreCallerPaths(lines.slice(-5).join(" "), staged);
};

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
        userMessage: `${message} ${CAPA_RULES_REMEDIATION}`,
        remediationAction: CAPA_RULES_REMEDIATION,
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

const capaOutcomeContext = (
  input: InspectCapaMatchesInput,
  staged: StagedCapaInputs,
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
      staged,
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
  staged: StagedCapaInputs,
  settings: CapaScanSettings,
  maxFileBytes: number,
  maxRuleFiles: number,
  maxRuleBytes: number,
  parsed: CapaParsedResult,
): CapaMatches => ({
  artifact: {
    path: input.path,
    sha256: staged.target.sha256,
    bytes: staged.target.bytes,
  },
  rules_path: input.rules_path ?? null,
  rule_set:
    staged.rules === undefined
      ? null
      : {
          sha256: staged.rules.sha256,
          files: staged.rules.files.length,
          bytes: staged.rules.bytes,
        },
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
  limits: {
    ...settings,
    max_file_bytes: maxFileBytes,
    max_rule_files: maxRuleFiles,
    max_rule_bytes: maxRuleBytes,
  },
  limitations: limitations(input, parsed, settings),
});

const limitations = (
  input: InspectCapaMatchesInput,
  parsed: CapaParsedResult,
  settings: CapaScanSettings,
): string[] => [
  `REA ran the caller-selected capa command, which reported version ${parsed.run.version}; REA does not verify that report.`,
  input.rules_path === undefined
    ? "The analyzed file is copied into an owned snapshot while computing its SHA-256 digest, and capa reads only that snapshot. capa used the rules it ships with; they are not hashed into this Evidence."
    : "The analyzed file and the rule files capa loads from rules_path are copied into an owned snapshot while computing their SHA-256 digests, and capa reads only that snapshot; rule_set.sha256 binds the staged rules.",
  "capa's bundled function signatures and any rule cache it keeps are not bound to this Evidence.",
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

export class CapaMatchesProvider implements CapaMatchesPort {
  readonly identity = CAPA_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  constructor(readonly options: CapaMatchesProviderOptions) {}

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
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
    const maxRuleFiles = input.max_rule_files ?? CAPA_RULE_FILES.default_value;
    const maxRuleBytes = input.max_rule_bytes ?? CAPA_RULE_BYTES.default_value;
    const refusal = pathInputRefusal(input, platform);
    if (refusal !== undefined) return err(refusal);
    const command = this.options.selectCommand();
    if (!command.ok) return err(command.error);
    let phase: ReadPhase | undefined;
    const completedFiles: CompletedAdmittedFiles = {
      rule: undefined,
      ruleArgument: undefined,
      rules: new Map(),
      ruleSet: undefined,
      target: undefined,
      ruleBytesStaged: 0,
      ruleIsLast: false,
    };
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
              maxRuleFiles,
              maxRuleBytes,
              signal,
              (next) => {
                phase = next;
              },
              completedFiles,
            ),
        ),
      );
    } catch (cause: unknown) {
      const failure = this.#failure(
        cause,
        input,
        phase,
        maxFileBytes,
        maxRuleBytes,
        completedFiles,
      );
      return err(
        isAborted(signal)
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
      prefix: "rea-capa-",
      platform: this.options.platform ?? HOST_PLATFORM.platform,
      createRuntime: this.options.createRuntime,
      openSnapshotFile: this.options.openSnapshotFile,
    };
  }

  #pathApi(): typeof posix {
    return (this.options.platform ?? HOST_PLATFORM.platform) === "win32"
      ? win32
      : posix;
  }

  async #stageRules(
    snapshot: PrivateScanSnapshot,
    rulesPath: string,
    maxRuleFiles: number,
    maxRuleBytes: number,
    signal: AbortSignal | undefined,
    setPhase: (phase: ReadPhase) => void,
    completedFiles: CompletedAdmittedFiles,
  ): Promise<StagedCapaRules> {
    const pathApi = this.#pathApi();
    const stagedRoot = pathApi.join(snapshot.path, "rules");
    setPhase({ path: rulesPath, field: "rules_path", description: "rules" });
    const listed = await listRuleDirectory(
      rulesPath,
      pathApi,
      maxRuleFiles,
      snapshot.files,
      signal,
    );
    const isDirectory = listed !== undefined;
    const relativeFiles: readonly ListedRuleFile[] = listed ?? [
      { parts: [pathApi.basename(rulesPath)], sourcePath: rulesPath },
    ];
    const directories = new Set(
      relativeFiles.map(({ parts }) =>
        pathApi.join(stagedRoot, ...parts.slice(0, -1)),
      ),
    );
    try {
      await mkdir(stagedRoot, { mode: 0o700 });
      for (const directory of [...directories].sort())
        await mkdir(directory, { recursive: true, mode: 0o700 });
    } catch (cause: unknown) {
      throw privateWorkspaceFailure(
        PROVIDER_ID,
        OPERATION,
        cause,
        snapshot.path,
      );
    }
    const files: StagedSnapshotFile[] = [];
    const manifest: { path: string; sha256: string }[] = [];
    let bytes = 0;
    for (const [index, { parts, sourcePath }] of relativeFiles.entries()) {
      setPhase({
        path: sourcePath,
        field: "rules_path",
        description: "rule file",
      });
      const ruleArgument = isDirectory
        ? `rules_path/${parts.join("/")}`
        : "rules_path";
      completedFiles.rule = undefined;
      completedFiles.ruleArgument = ruleArgument;
      completedFiles.ruleBytesStaged = bytes;
      completedFiles.ruleIsLast = index === relativeFiles.length - 1;
      const staged = await stageSnapshotFile(
        this.#scanOwner(),
        snapshot,
        {
          sourcePath,
          destinationPath: pathApi.join(stagedRoot, ...parts),
          maxFileBytes: maxRuleBytes - bytes,
        },
        signal,
        {
          onIdentity: (identity) => {
            completedFiles.rule = identity;
            completedFiles.rules.set(ruleArgument, identity);
          },
        },
      );
      files.push(staged);
      manifest.push({ path: parts.join("/"), sha256: staged.sha256 });
      bytes += staged.bytes;
    }
    const sha256 = ruleManifestDigest(manifest);
    if (isDirectory)
      completedFiles.ruleSet = {
        kind: "capa-rule-set",
        path: rulesPath,
        sha256,
        files: files.length,
        bytes,
      };
    return {
      callerPath: rulesPath,
      snapshotPath: isDirectory
        ? stagedRoot
        : pathApi.join(stagedRoot, ...relativeFiles[0]!.parts),
      files,
      sha256,
      bytes,
    };
  }

  async #inspectInSnapshot(
    snapshot: PrivateScanSnapshot,
    command: string,
    input: InspectCapaMatchesInput,
    settings: CapaScanSettings,
    maxFileBytes: number,
    maxRuleFiles: number,
    maxRuleBytes: number,
    signal: AbortSignal | undefined,
    setPhase: (phase: ReadPhase) => void,
    completedFiles: CompletedAdmittedFiles,
  ): Promise<CapaMatches> {
    const rules =
      input.rules_path === undefined
        ? undefined
        : await this.#stageRules(
            snapshot,
            input.rules_path,
            maxRuleFiles,
            maxRuleBytes,
            signal,
            setPhase,
            completedFiles,
          );
    const targetPhase: ReadPhase = {
      path: input.path,
      field: "path",
      description: "file",
    };
    setPhase(targetPhase);
    const target = await stageSnapshotFile(
      this.#scanOwner(),
      snapshot,
      {
        sourcePath: input.path,
        destinationPath: this.#pathApi().join(snapshot.path, "target.bin"),
        maxFileBytes,
      },
      signal,
      {
        onIdentity: (identity) => {
          completedFiles.target = identity;
        },
      },
    );
    const staged: StagedCapaInputs = { target, rules };
    const verifySnapshots = async (
      checkSignal: AbortSignal | undefined,
      trackPhase: boolean,
    ): Promise<void> => {
      if (trackPhase) setPhase(targetPhase);
      await assertStableArtifactState(
        target.snapshotPath,
        target.state,
        checkSignal,
      );
      // optional-fact-default: an omitted rules_path stages no rule files to re-verify.
      for (const rule of rules?.files ?? []) {
        if (trackPhase)
          setPhase({
            path: rule.callerPath,
            field: "rules_path",
            description: "rule file",
          });
        await assertStableArtifactState(
          rule.snapshotPath,
          rule.state,
          checkSignal,
        );
      }
    };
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
        await verifySnapshots(undefined, false);
        cause.retainPartialObservation(
          buildCapaMatchesReport(
            input,
            staged,
            settings,
            maxFileBytes,
            maxRuleFiles,
            maxRuleBytes,
            completed,
          ),
        );
      } catch {}
    };
    let observed: CapaParsedResult | undefined;
    try {
      const parsed = await this.#run(
        command,
        input,
        staged,
        settings,
        snapshot.files,
        signal,
        (completed) => {
          observed = completed;
        },
      );
      observed = parsed;
      await verifySnapshots(signal, true);
      assertArtifactReadActive(signal);
      return buildCapaMatchesReport(
        input,
        staged,
        settings,
        maxFileBytes,
        maxRuleFiles,
        maxRuleBytes,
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
    staged: StagedCapaInputs,
    settings: CapaScanSettings,
    runResources: ArtifactResourceScope,
    signal: AbortSignal | undefined,
    onCompleted?: (parsed: CapaParsedResult) => void,
  ): Promise<CapaParsedResult> {
    const stdout = new OwnedCommandStdoutBytes();
    const context = capaOutcomeContext(input, staged, settings, command);
    const maxOutputBytes = settings.max_output_bytes.value;
    const platform = this.options.platform ?? HOST_PLATFORM.platform;
    let completed: Result<CapaParsedResult, AnalysisOutputError> | undefined;
    const finalize = (
      observedSnapshot: ProviderProcessSnapshot,
    ): Result<CapaParsedResult, AnalysisOutputError> => {
      const bytes = stdout.bytes;
      const text = bytes.toString("utf8");
      const parsed = parseCapaResult(text, settings.max_matches_per_rule.value);
      if (!parsed.ok)
        return err(
          new AnalysisOutputError(
            OPERATION,
            restoreCallerPaths(parsed.error, staged),
            {
              capturedOutput: {
                ...capturedProviderOutput(observedSnapshot),
                stdout: restoreCallerPaths(text, staged),
                stdout_bytes: bytes.byteLength,
              },
            },
          ),
        );
      return ok(parsed.value);
    };
    let snapshot: ProviderProcessSnapshot;
    try {
      await prepareOwnedCommand(signal);
      snapshot = await runOwnedCommand(
        {
          command,
          arguments: capaArguments(input, staged),
          cwd: this.#pathApi().parse(staged.target.snapshotPath).root,
          runId: `rea-capa-${randomUUID()}`,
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
            : isAborted(signal)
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
    input: InspectCapaMatchesInput,
    phase: ReadPhase | undefined,
    maxFileBytes: number,
    maxRuleBytes: number,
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
        fileSize: (failure) => {
          const observed =
            failure.observedBytes !== undefined &&
            failure.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(failure.observedBytes)
              : undefined;
          const ruleRequired =
            observed === undefined || !completedFiles.ruleIsLast
              ? undefined
              : completedFiles.ruleBytesStaged + observed;
          const isRule = read.field === "rules_path";
          return parseLimitConstraint(
            OPERATION,
            "file-size",
            decodeLimit(
              CAPA_SCAN_FORMAT,
              failure.message,
              isRule
                ? { name: "max_rule_bytes", maximum: maxRuleBytes }
                : { name: "max_file_bytes", maximum: maxFileBytes },
              { cause: failure },
            ),
            {
              path: read.path,
              retryable: false,
              limit: isRule
                ? capaRuleBytesLimit(
                    maxRuleBytes,
                    ruleRequired !== undefined &&
                      Number.isSafeInteger(ruleRequired)
                      ? ruleRequired
                      : undefined,
                  )
                : capaFileBytesLimit(maxFileBytes, observed),
            },
          );
        },
      }),
    );
    if (
      cause instanceof ArtifactReaderFailure &&
      cause.partialObservation !== undefined
    )
      primary.retainPartialObservation(cause.partialObservation);
    const identity =
      completedFiles.target ??
      (read.field === "rules_path" ? completedFiles.rule : undefined);
    const projected = projectStableArtifactFailure(
      cause,
      primary,
      identity?.path ?? read.path,
      PROVIDER_ID,
      OPERATION,
      identity,
    );
    const hasCompleteReport =
      projected.partialObservation !== undefined &&
      "rule_set" in projected.partialObservation;
    if (!hasCompleteReport && completedFiles.ruleSet !== undefined) {
      projected.retainArgumentObservation("rules_path", completedFiles.ruleSet);
      const rootPrimary = primaryAnalysisError(projected);
      if (rootPrimary !== projected)
        rootPrimary.retainArgumentObservation(
          "rules_path",
          completedFiles.ruleSet,
        );
    }
    if (!hasCompleteReport && completedFiles.rules.size > 0) {
      const failingRule =
        completedFiles.target === undefined && read.field === "rules_path"
          ? completedFiles.ruleArgument
          : undefined;
      const rootPrimary = primaryAnalysisError(projected);
      for (const [argument, rule] of completedFiles.rules) {
        if (argument === failingRule) continue;
        const observation = completedStableArtifactObservation(
          undefined,
          rule.path,
          rule,
        );
        if (observation === undefined) continue;
        projected.retainArgumentObservation(argument, observation);
        if (rootPrimary !== projected)
          rootPrimary.retainArgumentObservation(argument, observation);
      }
    }
    return projected;
  }
}
