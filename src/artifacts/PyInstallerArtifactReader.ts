import { hasElfMagic } from "../domain/binaryContainer.js";
import type { PyInstallerAdmission } from "./pyinstaller/PyInstallerAdmission.js";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  normalizeArtifactPath,
  ArtifactReaderFailure,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
  artifactReadCancelledBy,
  ArtifactResourceScope,
  abortIfNeeded,
  ArtifactFileSource,
  unsupportedArtifact,
} from "../resources/index.js";
import type { FileHandle } from "node:fs/promises";

import type { PyInstallerMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import {
  cookieMetadata,
  scriptPythonMagic,
} from "./pyinstaller/PyInstallerMetadata.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { observeMzWindowsHeader } from "../domain/dosMz.js";
import {
  readFatContainerHeader,
  readMachoHeaderPrefixFacts,
} from "../domain/apple/machoContainer.js";
import { ARTIFACT_CLASSIFICATION_PREFIX_BYTES } from "./ArtifactClassificationProbe.js";
import { PyInstallerPyzStore } from "./pyinstaller/PyInstallerPyzStore.js";
import { pyInstallerMemberStream } from "./pyinstaller/PyInstallerMemberStream.js";
import {
  carchiveMemberGaps,
  observePyInstallerCookie,
  readCArchiveToc,
  type CArchiveEntry,
  type PyInstallerCookie,
} from "./pyinstaller/CArchiveLayout.js";
import {
  hasEncryptionMarker,
  projectPyzContainer,
  projectPyzMember,
  projectStoredMember,
  sealMember,
  type PyInstallerMember,
  type PyzImage,
  type CarrierPathDialect,
} from "./pyinstaller/CArchiveMembers.js";
import { readPyzArchive } from "./pyinstaller/PyzArchive.js";
import { pyInstallerReaderFailure as failure } from "./pyinstaller/PyInstallerFailure.js";
import { readPyInstallerBytes } from "./pyinstaller/PyInstallerBytes.js";

const MAX_PARSED_FACT_BYTES = 32 * 1024 * 1024;
const MAX_RETAINED_ENTRY_BYTES = 64 * 1024 * 1024;
const RECORD_OWNERSHIP_RESERVATION = 256;
// Conservative allowance for registry/case trie nodes, maps and traversal state.
// Repeated prefixes are charged again rather than underestimating retained work.
const PATH_COMPONENT_RESERVATION = 1024;

const carrierPathDialect = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
): Promise<CarrierPathDialect> => {
  const prefixRead = await readPyInstallerBytes(handle, {
    measuredEnd: fileSize,
    position: 0,
    length: Math.min(fileSize, ARTIFACT_CLASSIFICATION_PREFIX_BYTES),
    label: "carrier header",
    signal,
  });
  if (!prefixRead.ok) return "unknown";
  const prefix = prefixRead.value;
  let windowsHeader = observeMzWindowsHeader(prefix, fileSize);
  if (windowsHeader.state === "signature-needed") {
    const signatureRead = await readPyInstallerBytes(handle, {
      measuredEnd: fileSize,
      position: windowsHeader.offset,
      length: 4,
      label: "PE signature",
      signal,
    });
    if (!signatureRead.ok) return "unknown";
    windowsHeader = observeMzWindowsHeader(prefix, fileSize, {
      offset: windowsHeader.offset,
      bytes: signatureRead.value,
    });
  }
  if (windowsHeader.state === "declared")
    return windowsHeader.signature === "PE" ? "windows" : "unknown";
  if (hasElfMagic(prefix)) return "posix";
  const thinMachO = readMachoHeaderPrefixFacts(prefix);
  if (thinMachO.identity !== null) return "posix";
  if (readFatContainerHeader(prefix, fileSize).state === "parsed")
    return "posix";
  // A missing carrier proof does not establish POSIX separator semantics.
  return "unknown";
};

interface ArchiveParseState {
  readonly signal: AbortSignal | undefined;
  readonly pyzStore: PyInstallerPyzStore;
  budget: number;
  charged: number;
  parsedFactBytes: number;
  retainedEntryBytes: number;
}

interface LoadedArchive {
  readonly state: ArchiveParseState;
  readonly members: readonly PyInstallerMember[];
  readonly traversal: ArtifactReaderTraversal;
}

/**
 * Read-only inventory of a PyInstaller CArchive appended to a native executable.
 * Encrypted PYZ entries are reported and not decoded. Code members are not decompiled.
 */
export class PyInstallerArtifactReader implements ArtifactReader {
  readonly format = "pyinstaller" as const;
  readonly #source: ArtifactFileSource;
  #admission: PyInstallerAdmission | undefined;
  #closed = false;
  readonly #scope = new ArtifactResourceScope();
  readonly #cleanup = new ArtifactResourceScope();
  readonly #lifecycle = new AbortController();
  #loaded:
    | {
        readonly signal: AbortSignal | undefined;
        readonly promise: Promise<LoadedArchive>;
      }
    | undefined;
  #metadata: PyInstallerMetadata | undefined;
  readonly #members = new Map<string, PyInstallerMember>();
  readonly #openedPyzSizes = new Map<string, number>();

  constructor(
    path: string,
    source?: StableRegularFileDescriptor | PyInstallerAdmission,
  ) {
    if (source !== undefined && "kind" in source) {
      this.#admission = source;
      this.#source = new ArtifactFileSource(path, "PyInstaller", source.source);
    } else {
      this.#source = new ArtifactFileSource(path, "PyInstaller", source);
    }
    this.#cleanup.retain({
      kind: "lease",
      resource: path,
      lease: { release: () => this.#source.close() },
    });
  }

  formatMetadata(): PyInstallerMetadata | undefined {
    return this.#metadata === undefined ? undefined : { ...this.#metadata };
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const active = this.#signal(signal);
    await this.#scope.run(async () => {
      await this.#openHandle(active);
      await this.#source.bindSelectedPathSha256(expectedSha256, active);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const active = this.#signal(signal);
    const loaded = await this.#scope.run(async () => {
      const value = await this.#load(active);
      await this.#source.readSelectedPath();
      this.#members.clear();
      return value;
    });
    this.#signal(signal);
    options?.onCoverage?.(loaded.traversal);
    for (const member of loaded.members) {
      abortIfNeeded(active);
      const sealed = sealMember(member);
      this.#members.set(sealed.entry.adapterKey, sealed);
      yield sealed.entry;
    }
    this.#signal(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    const active = this.#signal(signal);
    return this.#scope.run(async () => {
      const stored = this.#members.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored?.entry,
        `PyInstaller entry was not produced by this reader: ${entry.path}`,
      );
      if (entry.kind !== "file")
        throw new ArtifactReaderFailure(
          "path",
          `PyInstaller entry is not a regular file: ${entry.path}`,
        );
      if (entry.encrypted)
        throw new ArtifactReaderFailure(
          "unavailable",
          `PYZ entry is encrypted and was not decoded: ${entry.path}`,
        );
      const { state } = await this.#load(active);
      const read = stored.read;
      if (read === undefined)
        throw new ArtifactReaderFailure(
          "path",
          `PyInstaller entry has no readable bytes: ${entry.path}`,
        );
      const { handle } = await this.#source.readSelectedPath();
      const knownSize =
        read.kind === "pyz"
          ? (read.uncompressedSize ??
            this.#openedPyzSizes.get(entry.adapterKey))
          : undefined;
      if (read.kind === "pyz" && knownSize === undefined)
        this.#charge(state, read.header?.length ?? 0);
      const parts = await state.pyzStore.memberSource(read, handle, active);
      if (active.aborted) {
        parts.source.destroy();
        await finished(parts.source, { cleanup: true }).catch(() => undefined);
        abortIfNeeded(active);
      }
      // Keep one close attempt in this read. Failed owners stay in the store
      // for reader.close() to retry, without losing the original failure.
      let closeAttempt: Promise<void> | undefined;
      const closeSource = (primary?: unknown) =>
        (closeAttempt ??= parts.close?.(primary));
      const stream = pyInstallerMemberStream(parts.source, {
        sourceBytes:
          read.kind === "carchive" ? read.source.compressedSize : read.length,
        compressed:
          read.kind === "pyz"
            ? read.compressed
            : read.source.compressionFlag === 1,
        header: read.header,
        expectedBytes:
          read.kind === "carchive" ? read.source.uncompressedSize : knownSize,
        maxBytes:
          read.kind === "carchive"
            ? read.source.uncompressedSize
            : (knownSize ?? state.budget - state.charged),
        signal: active,
        ...(read.kind === "pyz" && knownSize === undefined
          ? { charge: (bytes: number) => this.#charge(state, bytes) }
          : {}),
        complete: async (bytes) => {
          try {
            await parts.verify?.();
            await this.#source.readSelectedPath();
            abortIfNeeded(active);
          } catch (cause: unknown) {
            await closeSource(cause);
            throw cause;
          }
          await closeSource();
          abortIfNeeded(active);
          if (read.kind === "pyz" && knownSize === undefined)
            this.#openedPyzSizes.set(entry.adapterKey, bytes);
        },
      });
      void this.#scope
        .run(async () => {
          let primary: unknown;
          try {
            await stream.completion;
          } catch (cause: unknown) {
            primary = cause;
          }
          await closeSource(primary);
          if (primary !== undefined) throw primary;
        })
        .catch((cause: unknown) =>
          stream.output.destroy(
            cause instanceof Error
              ? cause
              : new Error("PyInstaller stream failed", { cause }),
          ),
        );
      return stream.output;
    });
  }

  provenance(): readonly [] {
    return [];
  }

  async close(): Promise<void> {
    this.#closed = true;
    const closing = new ArtifactReaderFailure(
      "unavailable",
      "PyInstaller reader closed",
    );
    this.#lifecycle.abort(closing);
    await this.#scope.close();
    await this.#cleanup.close();
    this.#closed = true;
    this.#loaded = undefined;
    this.#admission = undefined;
    this.#members.clear();
    this.#openedPyzSizes.clear();
  }

  #signal(signal?: AbortSignal): AbortSignal {
    abortIfNeeded(signal);
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "PyInstaller archive is closed",
      );
    return signal === undefined
      ? this.#lifecycle.signal
      : AbortSignal.any([signal, this.#lifecycle.signal]);
  }

  async #load(signal?: AbortSignal): Promise<LoadedArchive> {
    for (;;) {
      abortIfNeeded(signal);
      const pending = (this.#loaded ??= {
        signal,
        promise: this.#parseAttempt(signal),
      });
      let loaded: LoadedArchive;
      try {
        loaded = await pending.promise;
      } catch (cause: unknown) {
        if (artifactReadCancelledBy(cause, pending.signal)) {
          if (this.#loaded === pending) this.#loaded = undefined;
          if (pending.signal !== signal && signal?.aborted !== true) continue;
        }
        throw cause;
      }
      abortIfNeeded(signal);
      return loaded;
    }
  }

  async #parseAttempt(signal?: AbortSignal): Promise<LoadedArchive> {
    const state: ArchiveParseState = {
      signal,
      pyzStore: new PyInstallerPyzStore(),
      budget: 0,
      charged: 0,
      parsedFactBytes: 0,
      retainedEntryBytes: 0,
    };
    const owner = {
      kind: "lease" as const,
      resource: "PyInstaller private PYZ images",
      lease: { release: () => state.pyzStore.close() },
    };
    this.#cleanup.retain(owner);
    try {
      return await this.#parse(state);
    } catch (cause: unknown) {
      // A cancelled attempt owns its private files until their cleanup settles.
      // Failed cleanup stays with the reader and blocks reuse of the attempt.
      if (artifactReadCancelledBy(cause, signal)) {
        const cleanup = await this.#cleanup.release(owner);
        if (cleanup.kind === "failed")
          throw this.#cleanup.cleanupFailure({ kind: "failed", cause }, [
            cleanup,
          ]);
      }
      throw cause;
    }
  }

  async #parse(state: ArchiveParseState): Promise<LoadedArchive> {
    const { signal } = state;
    await this.#openHandle(signal);
    const { handle, initial } = await this.#source.readSelectedPath();
    const size = initial.size;
    const pathDialect =
      this.#admission?.carrierPathDialect ??
      (await carrierPathDialect(handle, size, signal));
    const cookie =
      this.#admission?.cookie ?? (await this.#cookie(handle, size, signal));
    state.budget = artifactExpansionBudgetBytes(cookie.packageLength);
    const toc = await this.#toc(handle, cookie, size, signal);
    for (const entry of toc) {
      this.#charge(state, entry.uncompressedSize);
      this.#reserveMetadata(state, { ...entry }, false);
    }
    const images = await this.#pyzImages(state, handle, cookie, size, toc);
    const magic = scriptPythonMagic(
      cookie,
      [...images.values()].map((image) => image.archive),
    );
    const encrypted = hasEncryptionMarker(toc);
    const members = await this.#project(
      state,
      toc,
      cookie,
      images,
      magic,
      encrypted,
      pathDialect,
    );
    for (const member of members)
      if (member.read?.kind === "carchive")
        this.#charge(state, member.read.header?.length ?? 0);
    await this.#source.readSelectedPath();
    abortIfNeeded(signal);
    this.#admission = undefined;
    this.#metadata = cookieMetadata(cookie, toc, encrypted);
    let opaqueImages = 0;
    for (const image of images.values())
      if (image.archive.kind === "opaque") opaqueImages++;
    // Member offsets are archive-relative, so the account's offsets are
    // rebased onto the archive start the entries themselves are reported at.
    const gaps = carchiveMemberGaps(toc, cookie.tocOffset);
    const limitations = [
      ...(opaqueImages === 0
        ? []
        : [
            `${String(opaqueImages)} PYZ archives remain opaque; module traversal is unknown. See opaque PYZ occurrences for source magic and per-archive limitations.`,
          ]),
      ...(gaps.firstOffset === null
        ? []
        : [
            `The PyInstaller CArchive table of contents does not account for ${String(gaps.bytes)} byte(s) in ${String(gaps.ranges)} range(s) before it, first at offset ${String(cookie.archiveStart + gaps.firstOffset)}; members it does not list may exist there.`,
          ]),
    ];
    return {
      state,
      members,
      traversal: {
        status: limitations.length === 0 ? "complete" : "unknown",
        limitations,
      },
    };
  }

  async #openHandle(signal?: AbortSignal): Promise<FileHandle> {
    abortIfNeeded(signal);
    if (this.#closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        "PyInstaller archive is closed",
      );
    // Admission belongs to the reader. A departing caller cannot cancel a peer
    // or replace a late descriptor owner; every caller joins the same admission.
    let handle: FileHandle;
    try {
      ({ handle } = await this.#source.read(this.#lifecycle.signal));
    } catch (cause: unknown) {
      if (
        cause instanceof ArtifactReaderFailure &&
        cause.reason === "cancelled" &&
        signal?.aborted
      )
        throw new ArtifactReaderFailure("cancelled", cause.message, {
          cause: signal.reason,
          cleanup: cause.cleanup,
          cleanupLeases: cause.cleanupLeases,
        });
      throw cause;
    }
    abortIfNeeded(signal);
    return handle;
  }

  async #cookie(
    handle: FileHandle,
    size: number,
    signal?: AbortSignal,
  ): Promise<PyInstallerCookie> {
    const found = await observePyInstallerCookie(handle, size, signal);
    if (!found.ok) throw failure(found.error);
    const observed = found.value;
    if (observed.state === "absent")
      throw unsupportedArtifact(
        "pyinstaller",
        "PyInstaller CArchive cookie was not found",
      );
    if (observed.state === "rejected-candidates")
      throw failure(observed.failure);
    return observed.cookie;
  }

  async #toc(
    handle: FileHandle,
    cookie: PyInstallerCookie,
    fileSize: number,
    signal?: AbortSignal,
  ): Promise<readonly CArchiveEntry[]> {
    const toc = await readCArchiveToc(handle, cookie, signal, fileSize);
    if (!toc.ok) throw failure(toc.error);
    return toc.value;
  }

  async #pyzImages(
    state: ArchiveParseState,
    handle: FileHandle,
    cookie: PyInstallerCookie,
    fileSize: number,
    toc: readonly CArchiveEntry[],
  ): Promise<ReadonlyMap<CArchiveEntry, PyzImage>> {
    const { signal } = state;
    const images = new Map<CArchiveEntry, PyzImage>();
    // Admit the complete filesystem footprint before the first private write.
    state.pyzStore.reserveImages(
      toc.reduce(
        (count, entry) =>
          count + (entry.role === "pyz" && entry.compressionFlag === 1 ? 1 : 0),
        0,
      ),
    );
    for (const entry of toc) {
      if (entry.role !== "pyz") continue;
      abortIfNeeded(signal);
      const spooled =
        entry.compressionFlag === 0
          ? undefined
          : await state.pyzStore.spool(
              handle,
              cookie.archiveStart,
              entry,
              signal,
            );
      const source = spooled ?? {
        handle,
        start: cookie.archiveStart + entry.offset,
        size: fileSize,
      };
      const parsed = await readPyzArchive(
        source.handle,
        source.start,
        entry.uncompressedSize,
        signal,
        source.size,
      );
      if (!parsed.ok) throw failure(parsed.error);
      if (parsed.value.kind === "entries")
        for (const item of parsed.value.entries)
          this.#reserveMetadata(
            state,
            { ...item, container: entry.name },
            false,
          );
      if (spooled !== undefined) await state.pyzStore.release(spooled.handle);
      images.set(entry, {
        archive: parsed.value,
        handle: source.handle,
        start: source.start,
      });
    }
    return images;
  }

  async #project(
    state: ArchiveParseState,
    toc: readonly CArchiveEntry[],
    cookie: PyInstallerCookie,
    images: ReadonlyMap<CArchiveEntry, PyzImage>,
    magic: Buffer | undefined,
    encrypted: boolean,
    pathDialect: CarrierPathDialect,
  ): Promise<PyInstallerMember[]> {
    const { signal } = state;
    const handle = await this.#openHandle(signal);
    const members: PyInstallerMember[] = [];
    const append = (member: PyInstallerMember): void => {
      this.#reservePathComponents(state, member.entry.path);
      const entry = {
        ...member.entry,
        path: normalizeArtifactPath(member.entry.path),
      };
      this.#reserveMetadata(
        state,
        {
          path: entry.path,
          source_path: entry.sourcePath ?? null,
          adapter_key: entry.adapterKey,
          format_metadata: entry.formatMetadata ?? null,
          limitations: [...entry.limitations],
        },
        true,
      );
      members.push({ ...member, entry });
    };
    for (const entry of toc) {
      if (members.length % 256 === 0) await setImmediate();
      abortIfNeeded(signal);
      const image = entry.role === "pyz" ? images.get(entry) : undefined;
      if (image === undefined) {
        const bytecode = await state.pyzStore.bytecodeHeader(
          handle,
          cookie.archiveStart,
          entry,
          magic,
          signal,
        );
        append(
          projectStoredMember(
            entry,
            cookie.archiveStart,
            bytecode,
            pathDialect,
          ),
        );
        continue;
      }
      append(
        projectPyzContainer(
          entry,
          cookie.archiveStart,
          image,
          encrypted,
          pathDialect,
        ),
      );
      if (image.archive.kind !== "entries") continue;
      for (const item of image.archive.entries) {
        if (members.length % 256 === 0) await setImmediate();
        abortIfNeeded(signal);
        append(
          projectPyzMember(
            entry,
            item,
            encrypted,
            image.archive.pythonMagic,
            pathDialect,
            item.role === "namespace" || encrypted
              ? undefined
              : {
                  handle: image.handle,
                  offset: image.start + item.offset,
                  length: item.length,
                },
          ),
        );
      }
    }
    return members;
  }

  #reservePathComponents(state: ArchiveParseState, path: string): void {
    const remaining = MAX_RETAINED_ENTRY_BYTES - state.retainedEntryBytes;
    // Case annotations can carry the path and two prefixes at every component.
    // Reserve escaped text growth as well as registry/case trie nodes and maps.
    const componentCost =
      PATH_COMPONENT_RESERVATION + 6 * jsonValueByteLength(path);
    let reservation = componentCost;
    for (
      let index = 0;
      index < path.length && reservation <= remaining;
      index++
    )
      if (path.charCodeAt(index) === 47) reservation += componentCost;
    if (reservation > remaining)
      throw new ArtifactReaderFailure(
        "limit",
        "PyInstaller paths exceed their retained namespace budget",
        { boundary: "memory" },
      );
    state.retainedEntryBytes += reservation;
  }

  #reserveMetadata(
    state: ArchiveParseState,
    value: JsonValue,
    projected: boolean,
  ): void {
    const used = projected ? state.retainedEntryBytes : state.parsedFactBytes;
    const limit = projected ? MAX_RETAINED_ENTRY_BYTES : MAX_PARSED_FACT_BYTES;
    const remaining = limit - used - RECORD_OWNERSHIP_RESERVATION;
    const bytes = remaining < 0 ? 0 : jsonValueByteLength(value, remaining);
    if (remaining < 0 || bytes > remaining)
      throw new ArtifactReaderFailure(
        "limit",
        "PyInstaller directory facts exceed their retained metadata budget",
        { boundary: "memory" },
      );
    if (projected)
      state.retainedEntryBytes += bytes + RECORD_OWNERSHIP_RESERVATION;
    else state.parsedFactBytes += bytes + RECORD_OWNERSHIP_RESERVATION;
  }

  #charge(state: ArchiveParseState, bytes: number): void {
    if (
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      state.charged + bytes > state.budget
    )
      throw new ArtifactReaderFailure(
        "limit",
        `PyInstaller members declare ${String(state.charged + Math.max(0, bytes))} uncompressed bytes, exceeding the decompression budget`,
      );
    state.charged += bytes;
  }
}
