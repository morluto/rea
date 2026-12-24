import { constants as bufferConstants } from "node:buffer";
import { readFileHandleRange } from "../../filesystem/readFileHandleRange.js";
import { Utf8NdjsonLineBuffer } from "../../process/Utf8NdjsonLineBuffer.js";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rmdir,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ArtifactFileCleanupFailure,
  bindArtifactFileCleanup,
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../../resources/index.js";

import {
  DECOMPILE_DIRECTORY_FUNCTIONS_DIRECTORY,
  DECOMPILE_DIRECTORY_INDEX_NAME,
  DECOMPILE_DIRECTORY_JOURNAL_NAME,
  decompileDirectoryIndexSchema,
  decompileJournalHeaderSchema,
  decompileJournalLineSchema,
  isDecompileFunctionRelativePath,
  type DecompileDirectoryFunctionRecord,
  type DecompileDirectoryIndex,
  type DecompileJournalHeader,
} from "../../contracts/decompileDirectory.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  occupiedHostCapacityConstraint,
} from "../../domain/analysisErrorCore.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { analysisErrorWithCleanupDependencies } from "../../domain/analysisErrorCleanup.js";
import { isPathWithinRoot } from "../../domain/localPath.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  acquireOwnedLease,
  OwnedLeaseCleanupFailure,
  type LeaseFailure,
  type OwnedLease,
} from "../../process/OwnedLease.js";
import type { RetainedResourceScope } from "../../ports/AnalysisProvider.js";
import { ExportResources, type StagedExportFile } from "./exportResources.js";
import { decompileInputError } from "./inputError.js";
import { sortByProcedureAddress } from "./selection.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import { reportedSystemCode } from "../../kernel/reportedSystemCode.js";

export interface ExportIdentity {
  readonly targetSha256: string | null;
  readonly provider: DecompileJournalHeader["provider"];
  readonly analysisProfileDigest: string | null;
  readonly layout: DecompileJournalHeader["layout"];
}

export type OutputPlacement =
  | { readonly mode: "create"; readonly root: string }
  | { readonly mode: "resume"; readonly root: string };

const outputDirectoryAccessError = (message: string): AnalysisInputError =>
  decompileInputError(
    "output_directory",
    message,
    "Check that this user can create, inspect and write the output directory on the host, then retry; or choose another output_directory.",
  );

const functionsDirectoryIdentityError = (): AnalysisInputError =>
  decompileInputError(
    "output_directory",
    "The functions directory is not a real directory.",
    "Choose a new output_directory to start a fresh export.",
  );

export const classifyOutputPath = async (
  requested: string,
  resume: boolean,
): Promise<Result<OutputPlacement, AnalysisError>> => {
  const stripped = requested.replace(/\/+$/u, "");
  const name = basename(stripped);
  if (stripped.length === 0 || name === "" || name === "." || name === "..")
    return err(
      decompileInputError(
        "output_directory",
        "The output directory name is invalid.",
      ),
    );
  const listed = await lstat(stripped).then(
    (stat) => stat,
    (cause: unknown) => cause,
  );
  if (!isDirectoryStat(listed)) {
    if (resume && reportedSystemCode(listed) === "ENOENT")
      return err(
        decompileInputError(
          "output_directory",
          "Resume requires an existing export directory. Omit resume to start a new export.",
          "Omit resume to start a new export, or name the existing export directory.",
        ),
      );
    return missingOrRejected(stripped, listed);
  }
  if (!resume)
    return err(
      decompileInputError(
        "output_directory",
        "Output directory already exists. Pass resume to continue an export that matches this target and analysis profile.",
        "Pass resume to continue the export, or choose a new output_directory.",
      ),
    );
  const root = await realpath(stripped).catch((cause: unknown) => cause);
  return typeof root === "string"
    ? ok({ mode: "resume", root })
    : err(
        decompileInputError(
          "output_directory",
          "The output directory could not be resolved.",
        ),
      );
};

export interface UnknownBodies {
  readonly count: number;
  readonly sharedReason: string | undefined;
}

export class DecompileExport {
  private constructor(
    readonly root: string,
    private readonly journal: FileHandle,
    private readonly records: Map<string, DecompileDirectoryFunctionRecord>,
    private readonly written: Map<string, DecompileDirectoryFunctionRecord>,
    private readonly paths: PathReservations,
    private readonly identity: ExportIdentity,
    private readonly resources: ExportResources,
  ) {}

  static open(input: {
    readonly placement: OutputPlacement;
    readonly identity: ExportIdentity;
    readonly resourceScope?: RetainedResourceScope | undefined;
  }): Promise<Result<DecompileExport, AnalysisError>> {
    return input.placement.mode === "create"
      ? DecompileExport.#create(
          input.placement.root,
          input.identity,
          input.resourceScope,
        )
      : DecompileExport.#resume(
          input.placement.root,
          input.identity,
          input.resourceScope,
        );
  }

  record(address: string): DecompileDirectoryFunctionRecord | undefined {
    return this.records.get(address);
  }

  lastWritten(address: string): DecompileDirectoryFunctionRecord | undefined {
    return this.written.get(address);
  }

  unknownBodies(): UnknownBodies {
    let count = 0;
    let sharedReason: string | undefined;
    for (const record of this.records.values()) {
      if (record.status === "external" || record.body.available) continue;
      sharedReason =
        count === 0 || sharedReason === record.body.reason
          ? record.body.reason
          : undefined;
      count += 1;
    }
    return { count, sharedReason };
  }

  pathFor(address: string): string {
    const owned = this.paths.byAddress.get(address);
    if (owned !== undefined) return owned;
    const relativePath = allocateFunctionPath(
      address,
      this.paths.byPortablePath,
    );
    reservePath(this.paths, relativePath, address);
    return relativePath;
  }

  async append(
    records: readonly DecompileDirectoryFunctionRecord[],
  ): Promise<Result<void, AnalysisError>> {
    const lines: DecompileDirectoryFunctionRecord[] = [];
    let text = "";
    let invalid: AnalysisOutputError | undefined;
    for (const record of records) {
      const line = decompileJournalLineSchema.safeParse({
        kind: "function",
        ...record,
      });
      if (!line.success || line.data.kind !== "function") {
        invalid = new AnalysisOutputError(
          "decompile_all",
          "decompile journal record is invalid",
        );
        break;
      }
      text += `${JSON.stringify(line.data)}\n`;
      const { kind: _kind, ...committed } = line.data;
      lines.push(committed);
    }
    if (lines.length > 0) {
      const written = await this.journal
        .writeFile(text)
        .then(() => this.journal.sync())
        .then(
          () => true,
          () => false,
        );
      if (!written) {
        const failure = new AnalysisOutputError(
          "decompile_all",
          "decompile journal could not be updated",
        );
        if (invalid !== undefined) failure.retainSecondaryFailure(invalid);
        return err(failure);
      }
    }
    for (const committed of lines) {
      this.records.set(committed.address, committed);
      if (committed.status === "written")
        this.written.set(committed.address, committed);
      if (committed.relative_path !== undefined)
        reservePath(this.paths, committed.relative_path, committed.address);
    }
    return invalid === undefined ? ok(undefined) : err(invalid);
  }

  async writeIndex(input: {
    readonly layoutStatus: "address" | "debug_layout_unavailable";
    readonly limitations: readonly string[];
    readonly latestRun: {
      readonly resume: boolean;
      readonly selected: number;
      readonly excluded: number;
      readonly selection: {
        readonly name: string | null;
        readonly namespace: string | null;
        readonly address_start: string | null;
        readonly address_end: string | null;
        readonly limit: number | null;
      };
      readonly inventoryLimitations: readonly string[];
    };
  }): Promise<Result<void, AnalysisError>> {
    const index = decompileDirectoryIndexSchema.safeParse({
      version: 1,
      target_sha256: this.identity.targetSha256,
      provider: this.identity.provider,
      analysis_profile_digest: this.identity.analysisProfileDigest,
      layout: this.identity.layout,
      layout_status: input.layoutStatus,
      latest_run: {
        resume: input.latestRun.resume,
        selected: input.latestRun.selected,
        excluded: input.latestRun.excluded,
        selection: input.latestRun.selection,
        inventory_limitations: [...input.latestRun.inventoryLimitations],
      },
      limitations: [...input.limitations],
      functions: sortByProcedureAddress([...this.records.values()]),
    });
    if (!index.success)
      return err(
        new AnalysisOutputError(
          "decompile_all",
          "decompile index could not be built",
        ),
      );
    return writeOwnedIndex(this.root, formatIndex(index.data), this.resources);
  }

  stageFunctionFile(bytes: Buffer): Promise<StagedExportFile> {
    return this.resources.stage(bytes);
  }

  commitFunctionFile(
    relativePath: string,
    bytes: Buffer,
    staged: StagedExportFile,
    legacyDigest?: () => string,
  ): Promise<FileCommit> {
    return commitFunctionFile(
      this.root,
      relativePath,
      bytes,
      staged,
      this.resources,
      legacyDigest,
    );
  }

  discardStaged(staged: StagedExportFile): Promise<void> {
    return this.resources.discardStaged(staged);
  }

  hashFile(relativePath: string, signal?: AbortSignal): Promise<string> {
    return this.resources.hashFile(join(this.root, relativePath), signal);
  }

  close(): Promise<Result<void, AnalysisError>> {
    return this.resources.close();
  }

  static async #create(
    root: string,
    identity: ExportIdentity,
    scope: RetainedResourceScope | undefined,
  ): Promise<Result<DecompileExport, AnalysisError>> {
    const created = await createPrivateDirectory(root);
    if (!created.ok) return created;
    const lease = await acquireExportLease(root, scope);
    if (!lease.ok) {
      lease.error.retainDiagnostics({ created_output_directory: root });
      return lease;
    }
    const resources = new ExportResources(
      root,
      lease.value.identity,
      lease.value.lease,
      scope,
    );
    const functions = await prepareFunctionsDirectory(root, resources);
    if (!functions.ok) return resources.failedInitialization(functions.error);
    const opened = await seedJournal(root, identity, resources);
    if (!opened.ok) return resources.failedInitialization(opened.error);
    return ok(
      new DecompileExport(
        root,
        opened.value,
        new Map(),
        new Map(),
        { byPortablePath: new Map(), byAddress: new Map() },
        identity,
        resources,
      ),
    );
  }

  static async #resume(
    root: string,
    identity: ExportIdentity,
    scope: RetainedResourceScope | undefined,
  ): Promise<Result<DecompileExport, AnalysisError>> {
    const lease = await acquireExportLease(root, scope);
    if (!lease.ok) return lease;
    const resources = new ExportResources(
      root,
      lease.value.identity,
      lease.value.lease,
      scope,
    );
    const opened = await openResumedJournal(root, identity, resources);
    if (!opened.ok) {
      const closed = await resources.close();
      return closed.ok
        ? opened
        : err(
            analysisErrorWithCleanupDependencies(
              opened.error,
              closed.error,
              "decompile_all",
            ),
          );
    }
    return ok(
      new DecompileExport(
        root,
        opened.value.handle,
        opened.value.journal.records,
        opened.value.journal.written,
        opened.value.journal.paths,
        identity,
        resources,
      ),
    );
  }
}

const openResumedJournal = async (
  root: string,
  identity: ExportIdentity,
  resources: ExportResources,
): Promise<
  Result<
    { readonly handle: FileHandle; readonly journal: OpenedJournal },
    AnalysisError
  >
> => {
  const opened = await readJournal(root, identity, resources);
  if (!opened.ok) return opened;
  const functions = await prepareFunctionsDirectory(root, resources);
  if (!functions.ok) return functions;
  const repaired =
    opened.value.committedBytes === opened.value.journalBytes ||
    (await truncateJournal(root, opened.value.committedBytes, resources));
  if (!repaired) {
    return err(
      decompileInputError(
        "output_directory",
        "The decompile journal could not be repaired after an interrupted write.",
        "Choose a new output_directory to start a fresh export.",
      ),
    );
  }
  const handle = await openJournal(root, "a");
  if (!handle.ok) return handle;
  resources.ownFile(
    handle.value,
    join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME),
    true,
  );
  return ok({ handle: handle.value, journal: opened.value });
};

const truncateJournal = async (
  root: string,
  bytes: number,
  resources: ExportResources,
): Promise<boolean> => {
  const path = join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME);
  const handle = await open(path, constants.O_WRONLY | NO_FOLLOW).catch(
    (cause: unknown) => cause,
  );
  if (!isFileHandle(handle)) return false;
  const close = resources.ownFile(handle, path);
  const truncated = await handle.truncate(bytes).then(
    () => true,
    () => false,
  );
  return (await close()) && truncated;
};

export type FileCommit =
  | { readonly status: "written"; readonly sha256: string }
  | {
      readonly status: "matched";
      readonly sha256: string;
      readonly format: "current" | "legacy";
    }
  | { readonly status: "conflict" }
  | { readonly status: "io" }
  | { readonly status: "error"; readonly error: AnalysisError };

const commitFunctionFile = async (
  root: string,
  relativePath: string,
  bytes: Buffer,
  staged: StagedExportFile,
  resources: ExportResources,
  legacyDigest: (() => string) | undefined,
): Promise<FileCommit> => {
  const finalPath = join(root, relativePath);
  if (
    !isDecompileFunctionRelativePath(relativePath) ||
    !isPathWithinRoot(root, finalPath)
  ) {
    await resources.discardStaged(staged);
    return { status: "io" };
  }
  const digest = sha256Hex(bytes);
  const linked = await resources.publishStaged(staged, finalPath, "link").then(
    () => true,
    (cause: unknown) => cause,
  );
  if (linked === true) return { status: "written", sha256: digest };
  if (linked instanceof ArtifactReaderFailure && linked.cleanup !== undefined)
    return {
      status: "error",
      error: exportOutputFailure(
        "decompile function publication cleanup failed",
        linked,
      ),
    };
  if (reportedSystemCode(linked) !== "EEXIST") return { status: "io" };
  const existing = await resources
    .hashFile(finalPath)
    .catch((cause: unknown) => cause);
  if (
    existing instanceof ArtifactReaderFailure &&
    existing.cleanup !== undefined
  )
    return {
      status: "error",
      error: exportOutputFailure(
        "decompile file verification cleanup failed",
        existing,
      ),
    };
  if (typeof existing !== "string") return { status: "io" };
  if (existing === digest)
    return { status: "matched", sha256: existing, format: "current" };
  if (existing === legacyDigest?.())
    return { status: "matched", sha256: existing, format: "legacy" };
  return { status: "conflict" };
};

const missingOrRejected = async (
  stripped: string,
  listed: unknown,
): Promise<Result<OutputPlacement, AnalysisError>> => {
  if (isSymlinkStat(listed))
    return err(
      decompileInputError(
        "output_directory",
        "The output directory must be a real directory, not a symlink.",
        "Select the real directory instead of the symlink, or choose a new output_directory.",
      ),
    );
  if (isStat(listed))
    return err(
      decompileInputError(
        "output_directory",
        "The output path exists and is not a directory.",
        "Choose an output_directory that does not exist or is an export directory.",
      ),
    );
  if (reportedSystemCode(listed) !== "ENOENT")
    return err(
      outputDirectoryAccessError(
        "The output directory could not be inspected.",
      ),
    );
  const parent = await realpath(dirname(stripped)).catch(
    (cause: unknown) => cause,
  );
  if (typeof parent !== "string")
    return err(
      decompileInputError(
        "output_directory",
        "The output directory's parent does not exist.",
        "Create the parent directory, or choose an output_directory whose parent exists.",
      ),
    );
  return ok({ mode: "create", root: join(parent, basename(stripped)) });
};

const createPrivateDirectory = async (
  root: string,
): Promise<Result<void, AnalysisError>> => {
  const created = await mkdir(root, { mode: 0o700 }).catch(
    (cause: unknown) => cause,
  );
  if (created !== undefined)
    return err(
      reportedSystemCode(created) === "EEXIST"
        ? decompileInputError(
            "output_directory",
            "Output directory already exists. Pass resume to continue an export that matches this target and analysis profile.",
            "Pass resume to continue the export, or choose a new output_directory.",
          )
        : outputDirectoryAccessError(
            "The output directory could not be created.",
          ),
    );
  const secured = await chmod(root, 0o700).catch((cause: unknown) => cause);
  if (secured === undefined) return ok(undefined);
  const removed = await rmdir(root).then(
    () => true,
    () => false,
  );
  return err(
    decompileInputError(
      "output_directory",
      removed
        ? "The output directory could not be secured."
        : "The output directory could not be secured, and the directory this call created could not be removed.",
      removed
        ? "Check that this user can make the output directory private on the host, then retry; or choose another output_directory."
        : "Remove the directory this call created, then retry; or choose another output_directory.",
    ),
  );
};

const prepareFunctionsDirectory = async (
  root: string,
  resources: ExportResources,
): Promise<Result<void, AnalysisError>> => {
  const directory = join(root, DECOMPILE_DIRECTORY_FUNCTIONS_DIRECTORY);
  const created = await mkdir(directory, { mode: 0o700 }).catch(
    (cause: unknown) => cause,
  );
  if (created !== undefined && reportedSystemCode(created) !== "EEXIST")
    return err(
      outputDirectoryAccessError(
        "The functions directory could not be created.",
      ),
    );
  const stat = await lstat(directory, { bigint: true }).catch(
    (cause: unknown) => cause,
  );
  if (!isDirectoryStat(stat) || !hasFileIdentity(stat))
    return err(functionsDirectoryIdentityError());
  resources.ownFunctionsDirectory(stat);
  if (directoryPermissionMode(stat) === 0o700n) return ok(undefined);
  const secured = await chmod(directory, 0o700).catch(
    (cause: unknown) => cause,
  );
  if (secured !== undefined)
    return err(
      outputDirectoryAccessError(
        "The functions directory could not be secured.",
      ),
    );
  const repaired = await lstat(directory, { bigint: true }).catch(
    (cause: unknown) => cause,
  );
  if (
    !isDirectoryStat(repaired) ||
    !hasFileIdentity(repaired) ||
    repaired.dev !== stat.dev
  )
    return err(functionsDirectoryIdentityError());
  resources.ownFunctionsDirectory(repaired);
  return ok(undefined);
};

const seedJournal = async (
  root: string,
  identity: ExportIdentity,
  resources: ExportResources,
): Promise<Result<FileHandle, AnalysisError>> => {
  const header = decompileJournalHeaderSchema.safeParse({
    kind: "header",
    version: 1,
    target_sha256: identity.targetSha256,
    provider: identity.provider,
    analysis_profile_digest: identity.analysisProfileDigest,
    layout: identity.layout,
  });
  if (!header.success)
    return err(
      new AnalysisOutputError(
        "decompile_all",
        "decompile journal header is invalid",
      ),
    );
  const opened = await openJournal(root, "wx");
  if (!opened.ok) return opened;
  resources.ownFile(
    opened.value,
    join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME),
    true,
  );
  const seeded = await opened.value
    .writeFile(`${JSON.stringify(header.data)}\n`)
    .then(() => opened.value.sync())
    .then(() => chmod(join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME), 0o600))
    .then(
      () => true,
      () => false,
    );
  if (seeded) return opened;
  return err(
    outputDirectoryAccessError("The decompile journal could not be created."),
  );
};

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

const JOURNAL_FLAGS = {
  wx: constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NO_FOLLOW,
  a: constants.O_WRONLY | constants.O_APPEND | NO_FOLLOW,
} as const;

const openJournal = async (
  root: string,
  flag: "wx" | "a",
): Promise<Result<FileHandle, AnalysisError>> => {
  const handle = await open(
    join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME),
    JOURNAL_FLAGS[flag],
    0o600,
  ).catch((cause: unknown) => cause);
  return isFileHandle(handle)
    ? ok(handle)
    : err(
        outputDirectoryAccessError(
          "The decompile journal could not be opened.",
        ),
      );
};

interface OpenedJournal {
  readonly records: Map<string, DecompileDirectoryFunctionRecord>;
  readonly written: Map<string, DecompileDirectoryFunctionRecord>;
  readonly paths: PathReservations;
  readonly committedBytes: number;
  readonly journalBytes: number;
}

const JOURNAL_READ_CHUNK_BYTES = 64 * 1024;

const journalReadError = (cause: unknown): AnalysisInputError =>
  reportedSystemCode(cause) === "ENOENT"
    ? decompileInputError(
        "output_directory",
        "Resume requires decompile-journal.jsonl in the output directory. An export stopped before its journal was written has no functions to keep; choose a new output directory, or remove this one if it is yours.",
        "Choose a new output_directory, or remove this one if it is yours, then retry.",
      )
    : outputDirectoryAccessError("The decompile journal could not be read.");

const readJournal = async (
  root: string,
  identity: ExportIdentity,
  resources: ExportResources,
): Promise<Result<OpenedJournal, AnalysisError>> => {
  const path = join(root, DECOMPILE_DIRECTORY_JOURNAL_NAME);
  const listed = await lstat(path).catch((cause: unknown) => cause);
  if (!isStat(listed) || !listed.isFile()) return err(journalReadError(listed));
  const handle = await open(path, constants.O_RDONLY | NO_FOLLOW).catch(
    (cause: unknown) => cause,
  );
  if (!isFileHandle(handle)) return err(journalReadError(handle));
  const close = resources.ownFile(handle, path);
  const parsed = await readOpenedJournal(handle).catch((cause: unknown) =>
    err(journalReadError(cause)),
  );
  if (!(await close())) return err(journalReadError(undefined));
  if (!parsed.ok) return parsed;

  const { header, ...journal } = parsed.value;
  const unknown = unknownIdentity(header, identity);
  if (unknown !== undefined) return err(unknown);
  const mismatches = identityMismatches(header, identity);
  if (mismatches.length > 0)
    return err(journalIdentityMismatch(header, identity, mismatches));
  return ok(journal);
};

const readJournalChunk = async (
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Buffer> => {
  const bytes = await readFileHandleRange(handle, position, length);
  if (bytes.length !== length)
    throw new Error("decompile journal shortened during read");
  return bytes;
};

const findCommittedJournalBytes = async (
  handle: FileHandle,
  size: number,
): Promise<number> => {
  let end = size;
  while (end > 0) {
    const start = Math.max(0, end - JOURNAL_READ_CHUNK_BYTES);
    const bytes = await readJournalChunk(handle, start, end - start);
    const newline = bytes.lastIndexOf(0x0a);
    if (newline >= 0) return start + newline + 1;
    end = start;
  }
  return 0;
};

const readOpenedJournal = async (
  handle: FileHandle,
): Promise<
  Result<
    OpenedJournal & { readonly header: DecompileJournalHeader },
    AnalysisError
  >
> => {
  const opened = await handle.stat();
  if (!opened.isFile()) return err(journalReadError(undefined));
  const journalBytes = opened.size;
  const committedBytes = await findCommittedJournalBytes(handle, journalBytes);
  const records = new Map<string, DecompileDirectoryFunctionRecord>();
  const written = new Map<string, DecompileDirectoryFunctionRecord>();
  const paths: PathReservations = {
    byPortablePath: new Map(),
    byAddress: new Map(),
  };
  const lines = new Utf8NdjsonLineBuffer(() => bufferConstants.MAX_LENGTH);
  let header: DecompileJournalHeader | undefined;
  for (
    let start = 0;
    start < committedBytes;
    start += JOURNAL_READ_CHUNK_BYTES
  ) {
    const bytes = await readJournalChunk(
      handle,
      start,
      Math.min(JOURNAL_READ_CHUNK_BYTES, committedBytes - start),
    );
    for (const line of lines.pushRaw(bytes)) {
      if (!line.ok) return err(incompatibleJournal());
      const parsed = decompileJournalLineSchema.safeParse(
        parseJson(line.value),
      );
      if (!parsed.success) return err(incompatibleJournal());
      if (header === undefined) {
        if (parsed.data.kind !== "header") return err(incompatibleJournal());
        header = parsed.data;
        continue;
      }
      if (parsed.data.kind !== "function") return err(incompatibleJournal());
      const { kind: _kind, ...record } = parsed.data;
      const path = record.relative_path;
      if (path !== undefined) {
        const owner = paths.byPortablePath.get(portablePathKey(path));
        if (owner !== undefined && owner !== record.address)
          return err(incompatibleJournal());
        reservePath(paths, path, record.address);
      }
      records.set(record.address, record);
      if (record.status === "written") written.set(record.address, record);
    }
  }
  if (header === undefined) return err(incompatibleJournal());
  return ok({ header, records, written, paths, committedBytes, journalBytes });
};

const unknownIdentity = (
  header: DecompileJournalHeader,
  identity: ExportIdentity,
): AnalysisInputError | undefined => {
  if (header.target_sha256 === null || identity.targetSha256 === null)
    return decompileInputError(
      "output_directory",
      "Resume requires an observed target SHA-256 for both the journal and this target.",
      "Choose a new output_directory to start a fresh export; the existing files were left unchanged.",
    );
  if (
    header.analysis_profile_digest === null ||
    identity.analysisProfileDigest === null
  )
    return decompileInputError(
      "output_directory",
      "Resume requires an analysis profile digest for both the journal and this provider.",
      "Choose a new output_directory to start a fresh export; the existing files were left unchanged.",
    );
  return undefined;
};

const identityMismatches = (
  header: DecompileJournalHeader,
  identity: ExportIdentity,
): readonly string[] => [
  ...(header.target_sha256 === identity.targetSha256 ? [] : ["target SHA-256"]),
  ...(header.analysis_profile_digest === identity.analysisProfileDigest
    ? []
    : ["analysis profile digest"]),
  ...(header.layout === identity.layout ? [] : ["layout"]),
  ...(header.provider.id === identity.provider.id ? [] : ["provider id"]),
  ...(header.provider.name === identity.provider.name ? [] : ["provider name"]),
  ...(header.provider.version === identity.provider.version
    ? []
    : ["provider version"]),
];

const journalIdentityMismatch = (
  header: DecompileJournalHeader,
  identity: ExportIdentity,
  mismatches: readonly string[],
): AnalysisInputError => {
  const message = `The decompile journal does not match the current ${mismatches.join(", ")}.`;
  return new AnalysisInputError(
    "decompile_all",
    {
      userMessage: message,
      conformsToInputContract: true,
      remediationAction:
        "Resume with the target, provider, analysis profile, and layout that created this directory, or choose a new output directory. The journal and existing files were left unchanged.",
    },
    [
      {
        path: ["output_directory"],
        reason: "invalid_value",
        message,
        expected: {
          target_sha256: header.target_sha256,
          analysis_profile_digest: header.analysis_profile_digest,
          layout: header.layout,
          provider: header.provider,
        },
        observed: {
          target_sha256: identity.targetSha256,
          analysis_profile_digest: identity.analysisProfileDigest,
          layout: identity.layout,
          provider: identity.provider,
        },
      },
    ],
  );
};

const incompatibleJournal = (): AnalysisInputError => {
  const message = "The decompile journal is not a compatible export.";
  return new AnalysisInputError(
    "decompile_all",
    {
      userMessage: message,
      conformsToInputContract: true,
      remediationAction:
        "Inspect the journal and use the REA version that created it, or choose a new output directory. The journal may be damaged or from an unsupported version; existing files were left unchanged.",
    },
    [{ path: ["output_directory"], reason: "invalid_value", message }],
  );
};

const parseJson = (line: string): unknown => {
  try {
    return JSON.parse(line) as unknown;
  } catch {
    return undefined;
  }
};

interface PathReservations {
  readonly byPortablePath: Map<string, string>;
  readonly byAddress: Map<string, string>;
}

const portablePathKey = (path: string): string => path.toLowerCase();

const reservePath = (
  paths: PathReservations,
  path: string,
  address: string,
): void => {
  const key = portablePathKey(path);
  if (!paths.byPortablePath.has(key)) paths.byPortablePath.set(key, address);
  if (!paths.byAddress.has(address)) paths.byAddress.set(address, path);
};

const allocateFunctionPath = (
  address: string,
  used: ReadonlyMap<string, string>,
): string => {
  const base = sanitizeAddress(address);
  const directory = DECOMPILE_DIRECTORY_FUNCTIONS_DIRECTORY;
  const plain = `${directory}/${base}.c`;
  if (!used.has(portablePathKey(plain))) return plain;
  const suffix = sha256Hex(address).slice(0, 8);
  let candidate = `${directory}/${base}-${suffix}.c`;
  let discriminator = 0;
  while (used.has(portablePathKey(candidate))) {
    discriminator += 1;
    candidate = `${directory}/${base}-${suffix}-${discriminator.toString(16)}.c`;
  }
  return candidate;
};

const sanitizeAddress = (address: string): string => {
  const cleaned = address
    .replace(/[^A-Za-z0-9._-]+/gu, "_")
    .replace(/^\.+/u, "")
    .slice(0, 120);
  return cleaned.length === 0 ? "function" : cleaned;
};

const DECOMPILE_EXPORT_LEASE_DIRECTORY = join(
  "/tmp",
  `rea-decompile-${(process.getuid?.() ?? 0).toString()}`,
);

const acquireExportLease = async (
  root: string,
  scope: RetainedResourceScope | undefined,
): Promise<
  Result<
    {
      readonly lease: OwnedLease;
      readonly identity: { readonly dev: bigint; readonly ino: bigint };
    },
    AnalysisError
  >
> => {
  const stat = await lstat(root, { bigint: true }).catch(
    (cause: unknown) => cause,
  );
  if (!isDirectoryStat(stat) || !hasFileIdentity(stat))
    return err(
      outputDirectoryAccessError(
        "The output directory could not be inspected.",
      ),
    );
  const leaseResources = new ArtifactResourceScope();
  try {
    const acquisition = await acquireOwnedLease({
      identity: {
        operation: "decompile_all",
        device: stat.dev.toString(),
        inode: stat.ino.toString(),
      },
      runId: randomUUID(),
      directory: DECOMPILE_EXPORT_LEASE_DIRECTORY,
      failure: exportLeaseFailure,
      resources: leaseResources,
    });
    return acquisition.acquired
      ? ok({ lease: acquisition.lease, identity: stat })
      : err(
          occupiedHostCapacityConstraint(
            "decompile_all",
            `another decompile_all run (process ${acquisition.owner.processId.toString()}) is using this output directory`,
            { holder_process_id: acquisition.owner.processId },
            {
              remediationAction:
                "Wait for the other decompile_all run on this output directory to finish, then retry with resume.",
            },
          ),
        );
  } catch (cause: unknown) {
    if (leaseResources.hasPending)
      scope?.retain(
        {
          close: () => leaseResources.close(),
          get cleanupResources() {
            return leaseResources.cleanupResources;
          },
        },
        "decompile lease directory",
      );
    return err(
      cause instanceof AnalysisError
        ? cause
        : new AnalysisOutputError(
            "decompile_all",
            "output directory lease could not be acquired",
            { cause },
          ),
    );
  }
};

const exportLeaseFailure = (
  failure: LeaseFailure,
  cause?: unknown,
): AnalysisOutputError => {
  const primary =
    cause instanceof OwnedLeaseCleanupFailure
      ? cause.primary
      : cause instanceof ArtifactFileCleanupFailure &&
          cause.fileCleanupFailure.outcome.kind === "failed"
        ? cause.fileCleanupFailure.outcome.cause
        : undefined;
  const error = new AnalysisOutputError(
    "decompile_all",
    "output directory lease could not be acquired",
    {
      ...(cause === undefined ? {} : { cause }),
      ...(primary instanceof AnalysisError ? { cleanupPrimary: primary } : {}),
      ...(cause instanceof ArtifactFileCleanupFailure ||
      cause instanceof OwnedLeaseCleanupFailure
        ? { cleanup: cause.cleanup }
        : {}),
      userMessage:
        primary instanceof AnalysisError
          ? (primary.userMessage ?? exportLeaseMessage(failure))
          : exportLeaseMessage(failure),
    },
  );
  bindArtifactFileCleanup(cause, error);
  return error;
};

const exportLeaseMessage = (failure: LeaseFailure): string => {
  switch (failure.kind) {
    case "owner_unverified":
      return `Another process holds this output directory's lease but did not identify itself (${failure.reason}). Retry after it finishes.`;
    case "recovery_busy":
      return `Another run is recovering this output directory's lease at ${JSON.stringify(failure.path)}. Retry shortly. If no REA process is running, remove that directory.`;
    case "recovery_remove":
      return `REA could not remove its lease recovery directory at ${JSON.stringify(failure.path)}. Check its write access before retrying.`;
    case "unrecoverable":
      return "REA could not take this output directory's lease. Retry after other decompile_all runs finish.";
    case "socket_permissions":
      return "REA could not secure its lease socket permissions.";
    case "directory_close":
      return "REA could not confirm closure of its output lease directory handle.";
    case "directory_access_denied":
      return `REA could not access its lease directory at ${JSON.stringify(failure.directory)}. Restore owner-only permissions (0700) on a directory you own, then retry.`;
    case "directory_create":
    case "directory_not_private":
    case "directory_permissions":
    case "directory_inspect":
    case "recovery_create":
      return `REA could not use its private lease directory ${JSON.stringify(DECOMPILE_EXPORT_LEASE_DIRECTORY)}. Check that it is a directory owned by this user with permissions 0700.`;
  }
};

const hasFileIdentity = (
  value: unknown,
): value is { readonly dev: bigint; readonly ino: bigint } =>
  typeof value === "object" &&
  value !== null &&
  "dev" in value &&
  "ino" in value &&
  typeof value.dev === "bigint" &&
  typeof value.ino === "bigint";

export const INDEX_CHUNK_CHARACTERS = 1 << 20;

function* formatIndex(index: DecompileDirectoryIndex): Generator<string> {
  const { functions, ...rest } = index;
  const head = JSON.stringify({ ...rest, functions: [] }, null, 2);
  if (functions.length === 0) {
    yield `${head}\n`;
    return;
  }
  let chunk = `${head.slice(0, -"[]\n}".length)}[\n`;
  for (const [position, record] of functions.entries()) {
    const text = JSON.stringify(record, null, 2).replaceAll("\n", "\n    ");
    chunk += `${position === 0 ? "" : ",\n"}    ${text}`;
    if (chunk.length < INDEX_CHUNK_CHARACTERS) continue;
    yield chunk;
    chunk = "";
  }
  yield `${chunk}\n  ]\n}\n`;
}

const writeOwnedIndex = async (
  root: string,
  text: Iterable<string>,
  resources: ExportResources,
): Promise<Result<void, AnalysisError>> => {
  try {
    await resources.publish(
      text,
      join(root, DECOMPILE_DIRECTORY_INDEX_NAME),
      "rename",
    );
    return ok(undefined);
  } catch (cause: unknown) {
    return err(
      exportOutputFailure(
        cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
          ? "decompile index publication cleanup failed"
          : "decompile index could not be written",
        cause,
      ),
    );
  }
};

export const exportOutputFailure = (
  message: string,
  cause: unknown,
): AnalysisOutputError => {
  const error = new AnalysisOutputError("decompile_all", message, {
    cause,
    ...(cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined
      ? { cleanup: cause.cleanup }
      : {}),
  });
  bindArtifactFileCleanup(cause, error);
  return error;
};

const isFileHandle = (value: unknown): value is FileHandle =>
  typeof value === "object" &&
  value !== null &&
  "write" in value &&
  "sync" in value &&
  "close" in value;

const isDirectoryStat = (value: unknown): boolean =>
  isStat(value) && value.isDirectory() && !value.isSymbolicLink();

const directoryPermissionMode = (value: unknown): bigint | undefined => {
  if (typeof value !== "object" || value === null || !("mode" in value))
    return undefined;
  return typeof value.mode === "bigint" ? value.mode & 0o7777n : undefined;
};

const isSymlinkStat = (value: unknown): boolean =>
  isStat(value) && value.isSymbolicLink();

const isStat = (
  value: unknown,
): value is {
  isDirectory: () => boolean;
  isFile: () => boolean;
  isSymbolicLink: () => boolean;
} =>
  typeof value === "object" &&
  value !== null &&
  "isDirectory" in value &&
  "isFile" in value &&
  "isSymbolicLink" in value &&
  typeof value.isDirectory === "function" &&
  typeof value.isSymbolicLink === "function";
