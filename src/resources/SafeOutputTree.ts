import { invariantViolation } from "../domain/internalInvariant.js";
import {
  hasWindowsReservedFilenameCharacter,
  hasWindowsTrailingDotOrSpace,
  isWindowsNullDeviceName,
  windowsDestinationPathIssue,
} from "../domain/portablePathSegment.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  chmod,
  mkdir,
  open,
  readdir,
  realpath,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { streamChunkToBuffer } from "./StreamBytes.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";

import {
  ArtifactPathRegistry,
  DestinationPathUnrepresentableFailure,
  destinationCaseCollision,
  normalizeArtifactPath,
} from "./ArtifactPaths.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { writeFileHandleChunk } from "../filesystem/writeFileHandleChunk.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import { SafeOutputTreeDestinationRefusal } from "./SafeOutputTreeAdmission.js";
import { SafeOutputTreeCreationFailure } from "./SafeOutputTreeCreationFailure.js";
import { hashOutputFile } from "./SafeOutputTreeReadback.js";
import { removeOwnedTree } from "./SafeOutputTreeCleanup.js";
import {
  assertExactTreeEntries,
  assertHandleIdentity,
  assertFilePathIdentity,
  assertPathIdentity,
  isAbsent,
  readDirectoryIdentity,
  readFileIdentity,
  replacedDirectory,
  type DirectoryIdentity,
  type FileIdentity,
} from "./SafeOutputTreeIdentity.js";
import { errorMessage } from "../kernel/errorMessage.js";

/** One file durably written to an operation-owned output tree. */
export interface SafeOutputFile {
  readonly relativePath: string;
  readonly sha256: string;
  readonly bytesWritten: number;
}

/** Cleanup state established while rolling back an uncommitted tree. */
export type SafeOutputCleanup =
  | { readonly status: "not-required" }
  | { readonly status: "complete"; readonly residualPaths: readonly [] }
  | {
      readonly status: "incomplete";
      readonly residualPaths: readonly [string, ...string[]];
    };

/** Admit an output root's own syntax before any filesystem effect. */
const admitOutputRootSyntax = (outputRoot: string): string => {
  if (!isAbsolute(outputRoot))
    throw new SafeOutputTreeDestinationRefusal("Output root must be absolute");
  // Path syntax follows the host; `platform` selects only the name policy.
  const requested = absoluteCallerPath(outputRoot);
  const name = basename(requested);
  if (name === "." || name === "..")
    throw new SafeOutputTreeDestinationRefusal("Invalid output directory");
  return requested;
};

/**
 * Create a root's missing parents only after its syntax is admitted, so a
 * refused selection leaves no directories behind. A file in the parent path
 * refuses the selection instead of surfacing as a host write failure.
 */
const createOutputParents = async (outputRoot: string): Promise<void> => {
  const requested = admitOutputRootSyntax(outputRoot);
  await mkdir(dirname(requested), { recursive: true, mode: 0o700 }).catch(
    (cause: unknown) => {
      const code =
        cause instanceof Error && "code" in cause ? String(cause.code) : "";
      if (code === "EEXIST" || code === "ENOTDIR")
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent must be a directory",
          { cause },
        );
      if (code === "EACCES" || code === "EPERM")
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent is unavailable",
          { cause },
        );
      throw cause;
    },
  );
};

/**
 * Materialize files in a tree created by this operation.
 *
 * Path identities are revalidated around operations, but Node has no portable
 * descriptor-relative traversal; a syscall-boundary pathname race remains.
 */
export class SafeOutputTree {
  readonly #registry = new ArtifactPathRegistry();
  readonly #outputRoot: string;
  #rootIdentity: DirectoryIdentity | undefined;
  readonly #nestedDirectories = new Map<string, DirectoryIdentity>();
  readonly #creatingDirectories = new Map<string, Promise<DirectoryIdentity>>();
  readonly #unknownDirectories = new Set<string>();
  readonly #ownedFiles = new Map<string, FileIdentity>();
  /** Exclusive files whose path is not yet admitted. */
  readonly #pendingFiles = new Map<string, OwnedFileHandle>();
  /** Identity taken from a pending exclusive handle, before the path check. */
  readonly #pendingFileIdentity = new Map<string, FileIdentity>();
  readonly #openHandles = new Set<OwnedFileHandle>();
  #published = false;
  #createdRoot = true;
  #cleanup: SafeOutputCleanup = {
    status: "not-required",
  };

  private constructor(
    outputRoot: string,
    private readonly platform: NodeJS.Platform,
    private readonly selectedRoot: string,
  ) {
    this.#outputRoot = outputRoot;
  }

  /**
   * Exclusively create the destination, or explicitly admit a caller-owned empty
   * directory. Admission never grants authority to remove that existing root.
   *
   * Windows inherits ACLs: mode bits do not establish owner-only access there.
   * Directory `fchmod`/`fsync` are skipped on Windows because those operations
   * have no equivalent on the directory descriptor.
   */
  static async create(
    outputRoot: string,
    platform: NodeJS.Platform = HOST_PLATFORM.platform,
    options: {
      readonly acceptExistingEmpty?: boolean;
      /** Create missing parents, after the root's own syntax is admitted. */
      readonly createParents?: boolean;
    } = {},
  ): Promise<SafeOutputTree> {
    if (options.createParents === true) await createOutputParents(outputRoot);
    const { requested, canonicalOutput } =
      await this.resolveDestination(outputRoot);
    let created = true;
    await mkdir(canonicalOutput, { mode: 0o700 }).catch((cause: unknown) => {
      if (!isAlreadyExists(cause)) throw cause;
      if (options.acceptExistingEmpty) {
        created = false;
        return;
      }
      throw new SafeOutputTreeDestinationRefusal("Output root already exists", {
        cause,
      });
    });
    const tree = new SafeOutputTree(canonicalOutput, platform, requested);
    tree.#createdRoot = created;
    try {
      const rootIdentity = await readDirectoryIdentity(canonicalOutput).catch(
        (cause: unknown) => {
          // An accepted existing root that is not a directory refuses the
          // selection itself; a root this call created was replaced by a host race.
          if (
            !created &&
            cause instanceof ArtifactReaderFailure &&
            cause.reason === "path"
          )
            throw new SafeOutputTreeDestinationRefusal(cause.message, {
              cause,
            });
          throw cause;
        },
      );
      tree.#rootIdentity = rootIdentity;
      if (!created && (await readdir(canonicalOutput)).length > 0)
        throw new SafeOutputTreeDestinationRefusal(
          "Output directory is not empty",
        );
      if (created) {
        tree.#rootIdentity = await tree.#secureCreatedDirectory(
          canonicalOutput,
          rootIdentity,
        );
      }
      await assertPathIdentity(canonicalOutput, tree.#rootIdentity);
      return tree;
    } catch (cause: unknown) {
      // The caller still owns this directory. A refusal must not hand back a
      // tree whose rollback treats the caller's files as an unowned remainder.
      if (!created && cause instanceof SafeOutputTreeDestinationRefusal)
        throw cause;
      throw new SafeOutputTreeCreationFailure(cause, tree);
    }
  }

  /** Read-only early admission; create() still rechecks and acquires exclusively. */
  static async checkDestination(outputRoot: string): Promise<void> {
    const { canonicalOutput } = await this.resolveDestination(outputRoot);
    const existing = await lstat(canonicalOutput).catch((cause: unknown) => {
      if (systemCodeFromError(cause) === "ENOENT") return undefined;
      if (
        cause instanceof Error &&
        "code" in cause &&
        ["ENOTDIR", "EACCES", "EPERM"].includes(String(cause.code))
      )
        throw new SafeOutputTreeDestinationRefusal(
          "Output path is unavailable",
          { cause },
        );
      throw cause;
    });
    if (existing !== undefined)
      throw new SafeOutputTreeDestinationRefusal("Output root already exists");
    await access(
      dirname(canonicalOutput),
      constants.W_OK | constants.X_OK,
    ).catch((cause: unknown) => {
      if (
        cause instanceof Error &&
        "code" in cause &&
        ["EACCES", "EPERM", "ENOENT", "ENOTDIR"].includes(String(cause.code))
      )
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent is not writable",
          { cause },
        );
      throw cause;
    });
  }

  /** Resolve an admissible parent without acquiring output; create rechecks it. */
  static async resolveDestination(outputRoot: string) {
    const requested = admitOutputRootSyntax(outputRoot);
    const name = basename(requested);
    let parent: string;
    try {
      const selectedParent = dirname(requested);
      // Darwin realpath can collapse file/.. despite stat rejecting that
      // traversal. Admit the selected directory before canonicalizing it.
      if (!(await stat(selectedParent)).isDirectory())
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent must be a directory",
        );
      parent = await realpath(selectedParent);
    } catch (cause: unknown) {
      if (cause instanceof SafeOutputTreeDestinationRefusal) throw cause;
      if (
        cause instanceof Error &&
        "code" in cause &&
        ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(String(cause.code))
      )
        throw new SafeOutputTreeDestinationRefusal(
          "Output parent is unavailable",
          { cause },
        );
      throw new ArtifactReaderFailure(
        "unavailable",
        "Output parent is unavailable",
        { cause },
      );
    }
    const canonicalOutput = join(parent, name);
    return { requested, canonicalOutput };
  }

  get outputRoot(): string {
    return this.#outputRoot;
  }

  /** The output was durably committed, even if descriptor cleanup later failed. */
  get published(): boolean {
    return this.#published;
  }

  get cleanup(): SafeOutputCleanup {
    return structuredClone(this.#cleanup);
  }

  /** Stream one regular file with exact byte and digest verification. */
  async write(
    relativePath: string,
    source: Readable,
    expected: { readonly sha256?: string | null; readonly bytes: number },
    signal?: AbortSignal,
  ): Promise<SafeOutputFile> {
    try {
      this.#assertWritable();
      if (!Number.isSafeInteger(expected.bytes) || expected.bytes < 0)
        throw invariantViolation(
          `Invalid expected extraction size for ${relativePath}`,
        );
      const path = normalizeDestinationPath(relativePath, this.platform);
      this.#registry.add(path, "file");
      const lineage = await this.#prepareParent(path);
      const parent = lineage.at(-1);
      if (parent === undefined) throw replacedDirectory(this.#outputRoot);
      const fileName = path.slice(path.lastIndexOf("/") + 1);
      const destination = join(parent.path, fileName);
      const handle = await open(
        destination,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDWR |
          constants.O_NOFOLLOW,
        0o600,
      ).catch(async (cause: unknown) => {
        if (hasUnrepresentableName(cause))
          throw new DestinationPathUnrepresentableFailure(path, { cause });
        if (isAlreadyExists(cause))
          await throwIfDestinationCaseCollision(parent.path, path, cause);
        throw new ArtifactReaderFailure(
          "path",
          `Could not exclusively create extraction path: ${path}`,
          { cause },
        );
      });
      const ownedHandle = this.#trackHandle(handle);
      this.#pendingFiles.set(destination, ownedHandle);
      let fileIdentity = await readFileIdentity(
        ownedHandle.handle,
        destination,
      );
      await assertFilePathIdentity(destination, fileIdentity);
      this.#ownedFiles.set(destination, fileIdentity);
      this.#pendingFiles.delete(destination);
      if (this.platform !== "win32") {
        await ownedHandle.handle.chmod(0o600);
        const postFileStat = await ownedHandle.handle.stat({ bigint: true });
        if (postFileStat.dev !== fileIdentity.dev)
          throw new ArtifactReaderFailure(
            "path",
            `Extraction file identity changed: ${destination}`,
          );
        if ((postFileStat.mode & 0o777n) !== 0o600n)
          throw new ArtifactReaderFailure(
            "path",
            "Could not establish private output file permissions",
          );
        // Bind to the open file handle's post-chmod (dev, ino) so virtualized
        // mounts that allocate a new inode on fchmod keep ownership.
        fileIdentity = {
          dev: postFileStat.dev,
          ino: postFileStat.ino,
        };
        this.#ownedFiles.set(destination, fileIdentity);
      }
      const hash = createHash("sha256");
      let bytes = 0;
      await this.#assertLineage(lineage);
      for await (const raw of source) {
        abortIfNeeded(signal);
        const chunk = streamChunkToBuffer(raw);
        if (chunk.length > expected.bytes - bytes)
          throw new ArtifactReaderFailure(
            "integrity",
            `Extracted content exceeds the inventoried size: ${path}`,
            { integrityCheck: "declared-size" },
          );
        bytes += chunk.length;
        hash.update(chunk);
        await writeFileHandleChunk(
          ownedHandle.handle,
          chunk,
          () =>
            new ArtifactReaderFailure(
              "unavailable",
              "Output stopped accepting bytes",
            ),
        );
      }
      if (bytes !== expected.bytes)
        throw new ArtifactReaderFailure(
          "integrity",
          `Extracted content size disagrees with inventory: ${path}`,
          { integrityCheck: "declared-size" },
        );
      const sha256 = hash.digest("hex");
      if (
        expected.sha256 !== undefined &&
        expected.sha256 !== null &&
        sha256 !== expected.sha256
      )
        throw new ArtifactReaderFailure(
          "integrity",
          `Extracted content disagrees with inventory: ${path}`,
          { integrityCheck: "member-identity" },
        );
      await this.#assertLineage(lineage);
      await assertFilePathIdentity(destination, fileIdentity);
      await ownedHandle.handle.sync();
      // Read the durable bytes back through the same descriptor instead of
      // closing and reopening the path: a second open per file is what made
      // many-file extraction wait (see #8410). The readback still hashes the
      // bytes on disk through positional reads, and the pathname identity
      // checks below still prove the path names this same file.
      const readback = await hashOutputFile(
        ownedHandle,
        destination,
        fileIdentity,
        { maximum: bytes, signal },
      );
      await this.#closeHandle(ownedHandle);
      await this.#assertLineage(lineage);
      await assertFilePathIdentity(destination, fileIdentity);
      if (readback.sha256 !== sha256 || readback.bytes !== bytes)
        throw new ArtifactReaderFailure(
          "integrity",
          `Durable readback verification failed: ${path}`,
          { integrityCheck: "output-readback" },
        );
      return { relativePath: path, sha256, bytesWritten: bytes };
    } catch (cause: unknown) {
      try {
        source.destroy();
      } catch {
        // Preserve the write refusal or failure as the caller-visible error.
      }
      throw cause;
    }
  }

  /** Sync files' containing directories from children to root, then publish the root in its parent. */
  async commit(signal?: AbortSignal): Promise<void> {
    this.#assertWritable();
    abortIfNeeded(signal);
    await this.#assertOwnedDirectories();
    await this.#assertExactEntries();
    abortIfNeeded(signal);
    // Windows has no directory fsync; file contents are already synced in write().
    if (this.platform === "win32") {
      this.#published = true;
      return;
    }
    const parent = this.#trackHandle(
      await open(
        dirname(this.#outputRoot),
        constants.O_RDONLY | constants.O_DIRECTORY,
      ),
    );
    const handles: OwnedFileHandle[] = [parent];
    let sync:
      | { readonly kind: "synced" }
      | {
          readonly kind: "failed";
          readonly cause: unknown;
        } = { kind: "synced" };
    try {
      // A directory's entries become durable before its parent publishes the
      // child directory name. Keep only one nested descriptor open at a time.
      const directories = [...this.#nestedDirectories].reverse();
      directories.push([this.#outputRoot, this.#requireRootIdentity()]);
      for (const [path, identity] of directories) {
        abortIfNeeded(signal);
        const directory = this.#trackHandle(
          await open(path, constants.O_RDONLY | constants.O_DIRECTORY),
        );
        handles.push(directory);
        await assertHandleIdentity(directory.handle, identity, path);
        await directory.handle.sync();
        abortIfNeeded(signal);
        await this.#closeHandle(directory);
        handles.pop();
      }
      await parent.handle.sync();
      abortIfNeeded(signal);
      await this.#assertExactEntries();
      abortIfNeeded(signal);
      this.#published = true;
    } catch (cause: unknown) {
      sync = { kind: "failed", cause };
    }
    const closeResults = await Promise.allSettled(
      handles.map((handle) => this.#closeHandle(handle)),
    );
    const closeFailures = closeResults
      .filter(isRejected)
      .map(({ reason }) => reason);
    if (closeFailures.length > 0) {
      const closeFailure = new AggregateError(
        closeFailures,
        "Output directory handles could not be closed",
      );
      const cleanup = ArtifactReaderFailure.cleanupObservation(
        closeFailure,
        this.#outputRoot,
      );
      if (sync.kind === "failed") {
        const primary = isCancellationFailure(sync.cause)
          ? sync.cause
          : new ArtifactReaderFailure(
              "path",
              "Could not durably sync extraction output",
              { cause: sync.cause },
            );
        throw ArtifactReaderFailure.withCleanup(primary, cleanup);
      }
      throw ArtifactReaderFailure.withCleanup(closeFailure, cleanup);
    }
    if (sync.kind === "failed") {
      if (isCancellationFailure(sync.cause)) throw sync.cause;
      throw new ArtifactReaderFailure(
        "path",
        "Could not durably sync extraction output",
        { cause: sync.cause },
      );
    }
  }

  /** Remove only this operation's unsealed tree and verify absence. */
  async rollback(): Promise<SafeOutputCleanup> {
    if (this.#published) {
      await this.closeHandles();
      return structuredClone(this.#cleanup);
    }
    if (this.#cleanup.status === "complete")
      return structuredClone(this.#cleanup);
    this.#cleanup = {
      status: "incomplete",
      residualPaths: [basename(this.#outputRoot)],
    };
    let removalFailure: unknown;
    let admitFailure: unknown;
    try {
      await this.#admitPendingFiles();
    } catch (cause: unknown) {
      admitFailure = cause;
    }
    let closeFailure: unknown;
    try {
      // The exclusive handle is the only safe identity source. Close it only
      // after that identity is stored. A later rollback checks the path.
      await (admitFailure === undefined
        ? this.closeHandles()
        : this.#closeAdmittedHandles());
    } catch (cause: unknown) {
      closeFailure = cause;
    }
    if (admitFailure !== undefined) {
      throw ArtifactReaderFailure.withCleanup(
        admitFailure,
        ArtifactReaderFailure.cleanupObservation(
          closeFailure ?? admitFailure,
          this.#outputRoot,
        ),
      );
    }
    try {
      if (closeFailure !== undefined) throw closeFailure;
      await this.#assertOwnedDirectories();
      await removeOwnedTree({
        outputRoot: this.#outputRoot,
        rootIdentity: this.#requireRootIdentity(),
        directories: this.#nestedDirectories,
        files: this.#ownedFiles,
        preserveRoot: !this.#createdRoot,
      });
      if (!this.#createdRoot)
        await assertPathIdentity(this.#outputRoot, this.#requireRootIdentity());
    } catch (cause: unknown) {
      removalFailure = cause;
    }
    const complete =
      removalFailure === undefined &&
      (!this.#createdRoot || (await isAbsent(this.#outputRoot)));
    this.#cleanup = complete
      ? { status: "complete", residualPaths: [] }
      : {
          status: "incomplete",
          residualPaths: [basename(this.#outputRoot)],
        };
    if (!complete)
      throw new ArtifactReaderFailure(
        "integrity",
        `Output cleanup could not be verified${removalFailure === undefined ? "" : `: ${errorMessage(removalFailure)}`}`,
        {
          integrityCheck: "output-lifecycle",
          cause: removalFailure,
          cleanup: {
            reason:
              removalFailure instanceof Error
                ? removalFailure.message
                : "Output root remains after rollback",
            resources: [this.#outputRoot],
          },
        },
      );
    return structuredClone(this.#cleanup);
  }

  async #secureCreatedDirectory(
    path: string,
    identity: DirectoryIdentity,
  ): Promise<DirectoryIdentity> {
    if (this.platform === "win32") return identity;
    const stagingHandle = this.#trackHandle(
      await open(path, constants.O_RDONLY | constants.O_DIRECTORY).catch(
        async (cause: unknown) => {
          if (
            !(cause instanceof Error) ||
            !("code" in cause) ||
            cause.code !== "EACCES"
          )
            throw cause;
          // Owner-read can be masked at mkdir; repair only the proven created
          // directory under the same portable pathname-race boundary.
          await assertPathIdentity(path, identity);
          await chmod(path, 0o700);
          await assertPathIdentity(path, identity);
          return open(path, constants.O_RDONLY | constants.O_DIRECTORY);
        },
      ),
    );
    let setup:
      | { readonly kind: "ready"; readonly identity: DirectoryIdentity }
      | {
          readonly kind: "failed";
          readonly cause: unknown;
        } = { kind: "ready", identity };
    try {
      await assertHandleIdentity(stagingHandle.handle, identity, path);
      await stagingHandle.handle.chmod(0o700);
      const postStat = await stagingHandle.handle.stat({ bigint: true });
      if (postStat.dev !== identity.dev) throw replacedDirectory(path);
      if ((postStat.mode & 0o777n) !== 0o700n)
        throw new ArtifactReaderFailure(
          "path",
          "Could not establish owner access to output directory",
        );
      // Bind to the open directory handle's post-chmod (dev, ino) so
      // virtualized mounts that mutate ino on fchmod keep ownership.
      setup = {
        kind: "ready",
        identity: { dev: postStat.dev, ino: postStat.ino },
      };
    } catch (cause: unknown) {
      setup = { kind: "failed", cause };
    }
    try {
      await this.#closeHandle(stagingHandle);
    } catch (closeCause: unknown) {
      if (setup.kind === "failed")
        throw ArtifactReaderFailure.withCleanup(
          setup.cause,
          ArtifactReaderFailure.cleanupObservation(closeCause, path),
        );
      throw closeCause;
    }
    if (setup.kind === "failed") throw setup.cause;
    return setup.identity;
  }

  async #prepareParent(
    relativePath: string,
  ): Promise<readonly DirectoryLineageEntry[]> {
    const parts = relativePath.split("/");
    if (parts.pop() === undefined)
      throw new ArtifactReaderFailure("path", "Invalid output path");
    let current = this.#outputRoot;
    let logicalParent = "";
    const lineage: DirectoryLineageEntry[] = [
      { path: this.#outputRoot, identity: this.#requireRootIdentity() },
    ];
    if (parts.length === 0)
      await assertPathIdentity(this.#outputRoot, this.#requireRootIdentity());
    for (const part of parts) {
      const parent = lineage.at(-1);
      if (parent === undefined) throw replacedDirectory(this.#outputRoot);
      const logicalPath =
        logicalParent.length === 0 ? part : `${logicalParent}/${part}`;
      current = join(current, part);
      await assertPathIdentity(parent.path, parent.identity);
      const inflight = this.#creatingDirectories.get(current);
      if (inflight !== undefined) {
        await inflight;
        await throwIfDestinationCaseCollision(parent.path, logicalPath);
        const existingIdentity = this.#nestedDirectories.get(current);
        if (existingIdentity === undefined) throw replacedDirectory(current);
        await assertPathIdentity(current, existingIdentity);
      } else {
        const ensureDir = async (): Promise<DirectoryIdentity> => {
          const creation = await mkdir(current, { mode: 0o700 }).then(
            () => ({ kind: "created" }) as const,
            (cause: unknown) => {
              if (hasUnrepresentableName(cause))
                throw new DestinationPathUnrepresentableFailure(logicalPath, {
                  cause,
                });
              if (!isAlreadyExists(cause)) throw cause;
              return { kind: "existing", cause } as const;
            },
          );
          if (creation.kind === "existing") {
            await throwIfDestinationCaseCollision(
              parent.path,
              logicalPath,
              creation.cause,
            );
            const known = this.#nestedDirectories.get(current);
            if (known === undefined) throw replacedDirectory(current);
            await assertPathIdentity(current, known);
            return known;
          }
          const createdIdentity = await readDirectoryIdentity(current).catch(
            (cause: unknown) => {
              this.#unknownDirectories.add(current);
              throw cause;
            },
          );
          this.#nestedDirectories.set(current, createdIdentity);
          const securedIdentity = await this.#secureCreatedDirectory(
            current,
            createdIdentity,
          );
          this.#nestedDirectories.set(current, securedIdentity);
          return securedIdentity;
        };
        const pending = ensureDir();
        this.#creatingDirectories.set(current, pending);
        try {
          await pending;
        } finally {
          this.#creatingDirectories.delete(current);
        }
      }
      await assertPathIdentity(parent.path, parent.identity);
      const identity = this.#nestedDirectories.get(current);
      if (identity === undefined) throw replacedDirectory(current);
      await assertPathIdentity(current, identity);
      lineage.push({ path: current, identity });
      logicalParent = logicalPath;
    }
    return lineage;
  }

  async #assertLineage(
    lineage: readonly DirectoryLineageEntry[],
  ): Promise<void> {
    for (const { path, identity } of lineage)
      await assertPathIdentity(path, identity);
  }

  async #assertOwnedDirectories(): Promise<void> {
    const rootIdentity = this.#requireRootIdentity();
    await assertPathIdentity(this.#outputRoot, rootIdentity);
    await assertPathIdentity(this.selectedRoot, rootIdentity);
    for (const [path, identity] of this.#nestedDirectories)
      await assertPathIdentity(path, identity);
    if (this.#unknownDirectories.size > 0)
      throw new ArtifactReaderFailure(
        "path",
        `Extraction directory ownership is unknown: ${[...this.#unknownDirectories].join(", ")}`,
      );
  }

  async #assertExactEntries(): Promise<void> {
    await assertExactTreeEntries(
      this.#outputRoot,
      this.#nestedDirectories,
      this.#ownedFiles,
    );
    await this.#assertOwnedDirectories();
  }

  #requireRootIdentity(): DirectoryIdentity {
    if (this.#rootIdentity === undefined)
      throw new ArtifactReaderFailure(
        "path",
        `Output root identity is unknown: ${this.#outputRoot}`,
      );
    return this.#rootIdentity;
  }

  #assertWritable(): void {
    if (this.#published)
      throw new ArtifactReaderFailure(
        "integrity",
        "Extraction tree is already committed",
        { integrityCheck: "output-lifecycle" },
      );
    if (this.#cleanup.status !== "not-required")
      throw new ArtifactReaderFailure(
        "integrity",
        "Extraction tree cleanup has already started",
        { integrityCheck: "output-lifecycle" },
      );
  }

  #trackHandle(handle: FileHandle): OwnedFileHandle {
    const owner = new OwnedFileHandle(handle);
    this.#openHandles.add(owner);
    return owner;
  }

  async #closeHandle(owner: OwnedFileHandle): Promise<void> {
    await owner.close();
    this.#openHandles.delete(owner);
  }

  /** Release descriptors without deleting an inspectable partial output tree. */
  async closeHandles(): Promise<void> {
    await this.#closeOpenHandles();
  }

  /** Close handles whose identity is already known. Unidentified pending files stay open. */
  async #closeAdmittedHandles(): Promise<void> {
    const retain = new Set<OwnedFileHandle>();
    for (const [path, owner] of this.#pendingFiles)
      if (!this.#pendingFileIdentity.has(path)) retain.add(owner);
    await this.#closeOpenHandles(retain);
  }

  async #closeOpenHandles(
    retain?: ReadonlySet<OwnedFileHandle>,
  ): Promise<void> {
    const failures: unknown[] = [];
    for (const owner of this.#openHandles) {
      if (retain?.has(owner) === true) continue;
      try {
        await this.#closeHandle(owner);
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    if (failures.length > 0)
      throw new AggregateError(failures, "Output tree handles remain open");
  }

  async #admitPendingFiles(): Promise<void> {
    for (const [path, owner] of this.#pendingFiles) {
      let identity = this.#ownedFiles.get(path);
      if (identity === undefined) {
        identity = this.#pendingFileIdentity.get(path);
        if (identity === undefined) {
          identity = await readFileIdentity(owner.handle, path);
          this.#pendingFileIdentity.set(path, identity);
        }
        await assertFilePathIdentity(path, identity);
        this.#ownedFiles.set(path, identity);
        this.#pendingFileIdentity.delete(path);
      }
      this.#pendingFiles.delete(path);
    }
  }
}

const isRejected = (
  result: PromiseSettledResult<void>,
): result is PromiseRejectedResult => result.status === "rejected";

type DirectoryLineageEntry = {
  readonly path: string;
  readonly identity: DirectoryIdentity;
};

const normalizeDestinationPath = (
  relativePath: string,
  platform: NodeJS.Platform,
): string => {
  const path = normalizeArtifactPath(relativePath);
  if (platform === "win32") {
    const issue = windowsDestinationPathIssue(path);
    if (issue === "backslash")
      throw new ArtifactReaderFailure(
        "path",
        `Windows destination cannot materialize artifact path: ${JSON.stringify(path)}; backslashes denote path separators.`,
      );
    if (issue === "colon")
      throw new ArtifactReaderFailure(
        "path",
        `Windows destination cannot materialize artifact path as a regular file: ${path}; ':' denotes alternate data stream syntax.`,
      );
    if (issue === "control")
      throw new ArtifactReaderFailure(
        "path",
        `Windows destination cannot materialize artifact path: ${JSON.stringify(path)}; Windows names cannot contain U+0001-U+001F.`,
      );
    // Win32 has no file name for these characters, so creating the destination
    // fails with a bare ENOENT that reads as a missing path. Refuse the name
    // itself, before any extraction path is created.
    if (hasWindowsReservedFilenameCharacter(path))
      throw new DestinationPathUnrepresentableFailure(path, {});
    // Node creates these names literally; other Win32 programs resolve them
    // without the trailing character.
    if (path.split("/").some(hasWindowsTrailingDotOrSpace))
      throw new DestinationPathUnrepresentableFailure(
        path,
        {},
        "Windows paths drop a trailing dot or space from a name, so other programs would open a different file or none. Leave this path out of the selection, or write the output on a non-Windows host.",
      );
    // Node creates this name literally; Win32 opens it as the null device.
    if (path.split("/").some(isWindowsNullDeviceName))
      throw new DestinationPathUnrepresentableFailure(
        path,
        {},
        "Windows paths open a name that is exactly NUL as the null device, so other programs would read nothing or fail to delete it. Leave this path out of the selection, or write the output on a non-Windows host.",
      );
  }
  return path;
};

const abortIfNeeded = (signal?: AbortSignal): void => {
  if (signal?.aborted === true)
    throw new ArtifactReaderFailure(
      "cancelled",
      "Artifact extraction cancelled",
      { cause: signal.reason },
    );
};

const isCancellationFailure = (
  cause: unknown,
): cause is ArtifactReaderFailure =>
  cause instanceof ArtifactReaderFailure && cause.reason === "cancelled";

const isAlreadyExists = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "EEXIST";

/** Fail when this directory already holds another spelling of the requested segment. */
const throwIfDestinationCaseCollision = async (
  parentDirectory: string,
  logicalPath: string,
  cause?: unknown,
): Promise<void> => {
  const names = await readdir(parentDirectory).catch(() => undefined);
  if (names === undefined) return;
  const failure = destinationCaseCollision(
    logicalPath,
    names,
    cause === undefined ? undefined : { cause },
  );
  if (failure !== undefined) throw failure;
};

const hasUnrepresentableName = (cause: unknown): boolean =>
  cause instanceof Error && "code" in cause && cause.code === "ENAMETOOLONG";
