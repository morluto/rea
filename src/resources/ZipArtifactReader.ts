import {
  malformedInput,
  ParseFailureError,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import type { ArtifactIntegrityPolicyName } from "../domain/artifactIntegrityPolicy.js";
import { zipRecordShortfall } from "../domain/zipPackageFormat.js";
import {
  zipEntryShortfall,
  type ZipEntryScan,
} from "../domain/zip/zipEntryShortfall.js";
import { assertArtifactReadActive } from "./ArtifactFileOperation.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  assertArtifactReadLength,
  copyArtifactEntry,
  malformedArtifact,
  malformedArtifactFor,
  sameArtifactEntry,
  truncatedArtifact,
  type ArtifactEntry,
  type ArtifactFixedLimit,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
} from "./ArtifactReader.js";
import { Zip64TailReader } from "./Zip64TailReader.js";
import { readZipMemberData, zipMemberSize } from "./boundedZipMember.js";
import type { JarManifestMetadata } from "../domain/formatMetadata/jarMetadata.js";
import type { JavaCardCapMetadata } from "../domain/formatMetadata/javaCardCapMetadata.js";
import { parseJavaCardComponentPath } from "../domain/java/javaCardCap.js";
import { isJarManifestName } from "../domain/java/jarManifest.js";
import {
  observeZipJarManifest,
  type ZipJarManifest,
} from "./zipJarManifest.js";
import {
  ZipJavaCardComponents,
  type JavaCardIdentityComponent,
} from "./zipJavaCardCap.js";
import { ArtifactFileSource } from "./ArtifactFileSource.js";
import { DEFAULT_ZIP_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { artifactReaderLimitFailure } from "./ArtifactReaderLimits.js";
import { ArtifactExpansionBudget } from "./ArtifactExpansionAdmission.js";
import {
  absoluteArtifactPathBasename,
  redundantSegmentsLimitation,
  withoutRedundantSegments,
} from "./ArtifactPaths.js";
import type { FileHandle } from "node:fs/promises";
import { compose, Duplex, PassThrough, type Readable } from "node:stream";
import { addAbortListener, once } from "node:events";
import { constants, createZstdDecompress } from "node:zlib";

import {
  ERR_AMBIGUOUS_ARCHIVE,
  ERR_BAD_FORMAT,
  ERR_CENTRAL_DIRECTORY_NOT_FOUND,
  ERR_ENCRYPTED_CENTRAL_DIRECTORY,
  ERR_ENTRY_DATA_OUT_OF_BOUNDS,
  ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND,
  ERR_EOCDR_NOT_FOUND,
  ERR_EXTRAFIELD_ZIP64_NOT_FOUND,
  ERR_INVALID_COMPRESSED_DATA,
  ERR_INVALID_CRC32,
  ERR_INVALID_UNCOMPRESSED_SIZE,
  ERR_LOCAL_FILE_HEADER_NOT_FOUND,
  ERR_OVERLAPPING_ENTRY,
  ERR_SPLIT_ZIP_FILE,
  ERR_UNSUPPORTED_COMPRESSION,
  ERR_UNSUPPORTED_ENCRYPTION,
  ERR_UNSUPPORTED_UINT64,
  Reader,
  registerCodec,
  ZipReader,
  type DecompressionStreamOptions,
  type Entry,
  type FileEntry,
  type ZipReaderConstructorOptions,
} from "@zip.js/zip.js";

import {
  accountZipMemberRegion,
  type ZipLocalRecord,
  type ZipMemberRegionAccount,
} from "../domain/zip/zipMemberRegion.js";
import {
  accountZipTailRegion,
  readZipTailBoundaries,
  type ZipTailBoundaries,
} from "../domain/zip/zipTailRegion.js";
import { ZIP_CENTRAL_HEADER } from "../domain/zip/zipCentralHeader.js";
import type { ZipPackageFormat } from "../domain/zipPackageFormat.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  decodeStrictUtf8,
  decodeUtf8PreservingBomOrNull,
} from "../domain/strictUtf8.js";
import { decodeZipCp437 } from "../domain/zip/zipEntryText.js";
import { invariantViolation } from "../domain/internalInvariant.js";
import {
  ZstandardFramingError,
  zstandardFrameChunks,
} from "../domain/compression/zstandardFrameChunks.js";

const ZIP_ZSTANDARD_WINDOW_LOG_MAX = 27;

const ZIP_ZSTANDARD_WINDOW_ALLOWANCE = `${String(2 ** (ZIP_ZSTANDARD_WINDOW_LOG_MAX - 20))} MiB`;

const ZIP_ZSTANDARD_WINDOW_LIMIT = `ZIP Zstandard member requires a decoder window above REA's fixed ${ZIP_ZSTANDARD_WINDOW_ALLOWANCE} allowance; the archive is not necessarily corrupt.`;

export const ZIP_ZSTANDARD_WINDOW_CEILING: ArtifactFixedLimit = {
  name: "The ZIP Zstandard decoder window allowance",
  kind: "parser",
  limit: 2 ** ZIP_ZSTANDARD_WINDOW_LOG_MAX,
  unit: "bytes",
  narrowing: `Recompress the member with a window of at most ${ZIP_ZSTANDARD_WINDOW_ALLOWANCE}, or decompress it with a tool that admits larger windows, then retry.`,
};

class ZipZstandardDecompressionStream {
  readonly readable;
  readonly writable;

  constructor(_format: string, options?: DecompressionStreamOptions) {
    const stream = Duplex.toWeb(
      compose(
        new PassThrough(),
        zstandardFrameChunks,
        createZstdDecompress({
          chunkSize: options?.chunkSize,
          params: {
            [constants.ZSTD_d_windowLogMax]: ZIP_ZSTANDARD_WINDOW_LOG_MAX,
          },
        }),
      ),
    );
    this.readable = stream.readable;
    this.writable = stream.writable;
  }
}

registerCodec({
  compressionMethod: 93,
  format: "rea-zip-zstd",
  DecompressionStream: ZipZstandardDecompressionStream,
});

export const ZIP_READER_OPTIONS = {
  checkSignature: true,
  checkOverlappingEntry: true,
  filenameEncoding: "cp437",
  filenameValidation: "tolerant",
  extractAppendedData: true,
} as const satisfies ZipReaderConstructorOptions;

const ZIP_READ_AHEAD_BYTES = 4096;
const ZIP_MAXIMUM_READ_AHEAD_BYTES = 256 * 1024;
const ZIP_BUFFERED_READ_BYTES = 64 * 1024;
const ZIP_CUT_SCAN_WINDOW_BYTES = 1024 * 1024;

interface ZipReadAhead {
  readonly start: number;
  readonly bytes: Buffer;
}

interface ZipWindowRead {
  readonly bytes: Buffer;
  readonly ahead: ZipReadAhead | undefined;
}

const readZipRange = async (
  handle: FileHandle,
  start: number,
  required: number,
  headroom: number,
): Promise<Buffer> => {
  if (headroom === 0) return readFileHandleRange(handle, start, required);

  const bytes = Buffer.alloc(required + headroom);
  let filled: number;
  try {
    const result = await handle.read(bytes, 0, bytes.length, start);
    filled = result.bytesRead;
  } catch {
    return readFileHandleRange(handle, start, required);
  }
  if (filled > 0 && filled < required) {
    const rest = await readFileHandleRange(
      handle,
      start + filled,
      required - filled,
      undefined,
      bytes.subarray(filled, required),
    );
    filled += rest.length;
  }
  return bytes.subarray(0, filled);
};

class NodeFileReader extends Reader<string> {
  #readAhead: ZipReadAhead | undefined;
  #readAheadBytes = ZIP_READ_AHEAD_BYTES;
  #handle: FileHandle | undefined;
  readonly #source: ArtifactFileSource;
  readonly #sourceLabel: string;
  #initPromise: Promise<void> | undefined;

  constructor(
    path: string,
    readonly maximumReadBytes?: number,
    admitted?: StableRegularFileDescriptor,
  ) {
    super(path);
    this.#sourceLabel = `ZIP source ${path}`;
    this.#source = new ArtifactFileSource(path, "ZIP", admitted);
  }

  override init(): Promise<void> {
    this.#initPromise ??= this.#initialize();
    return this.#initPromise;
  }

  async #initialize(): Promise<void> {
    const source = await this.#source.read();
    this.#handle = source.handle;
    this.size = source.initial.size;
    const shortfall = await zipRecordShortfall(this.size, (offset, length) =>
      this.readUint8Array(offset, length),
    );
    if (shortfall !== undefined)
      throw truncatedArtifact(
        "zip",
        `${shortfall.label} needs ${String(shortfall.requiredBytes)} bytes; the file holds ${String(shortfall.availableBytes)}`,
        {
          offset: 0,
          field: "header",
          availableBytes: shortfall.availableBytes,
          requiredBytes: shortfall.requiredBytes,
        },
      );
  }

  verify(): Promise<StableRegularFileDescriptor> {
    return this.#source.read();
  }

  readCoverageView(index: number, length: number): Promise<Uint8Array> {
    const prefix = this.#bufferedPrefix(index, length);
    return prefix?.length === length
      ? Promise.resolve(prefix)
      : this.readUint8Array(index, length);
  }

  override async readUint8Array(
    index: number,
    length: number,
  ): Promise<Uint8Array> {
    const readBytes = Math.min(length, this.size - index);
    const prefix = this.#bufferedPrefix(index, readBytes);
    if (prefix?.length === readBytes) return Buffer.from(prefix);
    let read: ZipWindowRead;
    try {
      read = await this.#readWindow(index, readBytes, prefix);
    } finally {
      await this.verify();
    }
    if (read.ahead !== undefined) this.#readAhead = read.ahead;
    return read.bytes;
  }

  #bufferedPrefix(index: number, readBytes: number): Buffer | undefined {
    const window = this.#readAhead;
    if (
      window === undefined ||
      readBytes <= 0 ||
      index < window.start ||
      index >= window.start + window.bytes.length ||
      !Number.isSafeInteger(index) ||
      !Number.isSafeInteger(readBytes)
    )
      return undefined;
    const offset = index - window.start;
    return window.bytes.subarray(offset, offset + readBytes);
  }

  #nextReadAheadBytes(index: number): number {
    const window = this.#readAhead;
    const nearby =
      window !== undefined &&
      index >= window.start - ZIP_BUFFERED_READ_BYTES &&
      index <= window.start + window.bytes.length + ZIP_BUFFERED_READ_BYTES;
    this.#readAheadBytes = nearby
      ? Math.min(this.#readAheadBytes * 4, ZIP_MAXIMUM_READ_AHEAD_BYTES)
      : ZIP_READ_AHEAD_BYTES;
    return this.#readAheadBytes;
  }

  async #readWindow(
    index: number,
    readBytes: number,
    prefix: Buffer | undefined,
  ): Promise<ZipWindowRead> {
    const handle = this.#handle;
    if (handle === undefined)
      throw invariantViolation("ZIP reader is not initialized");
    if (readBytes < 0)
      throw malformedArtifactFor("zip", "ZIP archive")(
        `read at ${index} extends beyond the ${this.size}-byte archive`,
        { offset: index },
      );
    if (
      this.maximumReadBytes !== undefined &&
      readBytes > this.maximumReadBytes
    )
      throw new ArtifactReaderFailure(
        "limit",
        `ZIP metadata read requires ${readBytes} bytes, exceeding the ${this.maximumReadBytes}-byte read budget`,
      );
    const end = index + readBytes;
    const buffers =
      readBytes > 0 &&
      readBytes <= ZIP_BUFFERED_READ_BYTES &&
      index >= 0 &&
      Number.isSafeInteger(index) &&
      Number.isSafeInteger(end);
    const headroom = buffers
      ? Math.min(
          this.#nextReadAheadBytes(index),
          this.size - end,
          (this.maximumReadBytes ?? Infinity) - readBytes,
        )
      : 0;
    const cached = buffers ? prefix : undefined;
    const reused = cached?.length ?? 0;
    const missing = readBytes - reused;
    const start = index + reused;
    const range = await readZipRange(handle, start, missing, headroom);
    const suffix = range.subarray(0, missing);
    assertArtifactReadLength(
      this.#sourceLabel,
      index,
      readBytes,
      reused + suffix.length,
    );
    return {
      bytes:
        cached !== undefined
          ? Buffer.concat([cached, suffix])
          : range.buffer.byteLength === missing
            ? range
            : Buffer.from(suffix),
      ahead:
        range.length > missing
          ? { start: end, bytes: range.subarray(missing) }
          : undefined,
    };
  }

  async closeHandle(): Promise<void> {
    await this.#initPromise?.catch(() => undefined);
    await this.#source.close();
    this.#handle = undefined;
    this.#readAhead = undefined;
  }
}

interface ZipArtifactReaderOptions {
  readonly maximumMetadataReadBytes?: number;
  readonly admitted?: StableRegularFileDescriptor | undefined;
  readonly expandedBytes?: number | undefined;
  readonly memberCount?: number | undefined;
  readonly integrity?: ArtifactIntegrityPolicyName | undefined;
  readonly memberNames?: ZipMemberNames;
}

interface ZipMemberCrcPolicy {
  readonly manifest: ZipJarManifest | undefined;
  readonly recoverableJavaCardComponent:
    | JavaCardIdentityComponent["kind"]
    | undefined;
}

interface StoredZipMember {
  readonly source: Entry;
  readonly metadata: ArtifactEntry;
  readonly manifest?: ZipJarManifest;
  readonly javaCardComponent?: JavaCardIdentityComponent;
}

export class ZipArtifactReader implements ArtifactReader {
  readonly format: ZipPackageFormat;
  readonly #source: NodeFileReader;
  readonly #reader: ZipReader<string>;
  readonly #streams = new Map<Readable, Promise<void>>();
  readonly #enumerations = new Set<AsyncGenerator<ZipDirectoryRecord, void>>();
  readonly #traversalSteps = new Set<Promise<unknown>>();
  #closing = false;
  #closePromise: Promise<void> | undefined;
  readonly #entries = new Map<string, StoredZipMember>();
  readonly #expandedBytes: number | undefined;
  readonly #memberCount: number;
  readonly #integrity: ArtifactIntegrityPolicyName;
  readonly #memberNames: ZipMemberNames;
  #rootMetadata: JarManifestMetadata | JavaCardCapMetadata | undefined;
  #javaCardHeaderIndex: Promise<ReadonlySet<string> | undefined> | undefined;

  formatMetadata(): JarManifestMetadata | JavaCardCapMetadata | undefined {
    return this.#rootMetadata;
  }

  constructor(
    path: string,
    format: ZipPackageFormat,
    options: ZipArtifactReaderOptions = {},
  ) {
    this.format = format;
    this.#expandedBytes = options.expandedBytes;
    this.#memberCount =
      options.memberCount ?? DEFAULT_ZIP_READER_LIMITS.member_count;
    this.#integrity = options.integrity ?? "fail";
    this.#memberNames = options.memberNames ?? "recorded";
    this.#source = new NodeFileReader(
      path,
      options.maximumMetadataReadBytes,
      options.admitted,
    );
    this.#reader = new ZipReader(
      new Zip64TailReader(this.#source),
      ZIP_READER_OPTIONS,
    );
  }

  entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    return this.#entriesInScope(true, signal, options);
  }

  entriesForMemberSelection(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    return this.#entriesInScope(false, signal, options);
  }

  #entriesInScope(
    chargeDirectoryExpansion: boolean,
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const traversal = this.#enumerate(
      chargeDirectoryExpansion,
      signal,
      options,
    );
    const steps = this.#traversalSteps;
    const step = <T>(running: Promise<T>): Promise<T> => {
      steps.add(running);
      const settled = () => {
        steps.delete(running);
      };
      running.then(settled, settled);
      return running;
    };
    const iterator: AsyncIterator<ArtifactEntry, void> = {
      next: () => step(traversal.next()),
      return: (value) => step(traversal.return(value)),
      throw: (cause: unknown) => step(traversal.throw(cause)),
    };
    return { [Symbol.asyncIterator]: () => iterator };
  }

  async *#enumerate(
    chargeDirectoryExpansion: boolean,
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncGenerator<ArtifactEntry, void> {
    this.#assertOpen(signal);
    let index = 0;
    let expansionBudget: ArtifactExpansionBudget | undefined;
    const paths = new ZipMemberPaths(this.#memberNames);
    const records: ZipListingRecord[] = [];
    let manifest: ZipJarManifest | null | undefined;
    const javaCard =
      this.format === "zip" ? new ZipJavaCardComponents() : undefined;
    const enumeration = this.#directoryRecords(signal);
    this.#enumerations.add(enumeration);
    try {
      for await (const { entry, declaredEntries } of enumeration) {
        await this.#source.verify();
        this.#assertOpen(signal);
        if (records.length >= this.#memberCount)
          throw artifactReaderLimitFailure(
            "artifact_limits.zip.member_count",
            this.#memberCount,
            "count",
            declaredEntries,
          );
        records.push(zipListingRecord(entry));
        const metadata = projectZipEntry(entry, index++, this.format, paths);
        const stored = metadata && this.#entries.get(metadata.adapterKey);
        const candidate =
          this.format === "jar" && isJarManifestName(entry.rawFilename)
            ? (stored?.manifest ?? { entry, integrity: this.#integrity })
            : undefined;
        if (candidate) manifest = manifest === undefined ? candidate : null;
        if (metadata === undefined) continue;
        const javaCardIdentity = javaCard?.add(entry, metadata.path);
        if (
          chargeDirectoryExpansion &&
          metadata.kind === "file" &&
          !metadata.encrypted &&
          metadata.declaredSize !== null &&
          Number.isSafeInteger(metadata.declaredSize) &&
          metadata.declaredSize >= 0
        ) {
          const budget = (expansionBudget ??=
            ArtifactExpansionBudget.forArtifact(
              this.#source.size,
              this.#expandedBytes,
              "capacity",
            ));
          const refusal = budget.charge(
            metadata.declaredSize,
            records.length === declaredEntries ? "exact" : "lower-bound",
          );
          if (refusal !== undefined) throw refusal;
        }
        if (
          stored !== undefined &&
          !sameArtifactEntry(metadata, stored.metadata)
        )
          throw new ArtifactReaderFailure(
            "integrity",
            `ZIP member identity changed during enumeration: ${entry.filename}`,
            { integrityCheck: "entry-metadata" },
          );
        if (stored === undefined)
          this.#entries.set(metadata.adapterKey, {
            source: entry,
            metadata: copyArtifactEntry(metadata),
            ...(candidate && { manifest: candidate }),
            ...(javaCardIdentity !== undefined &&
              this.#integrity === "record-and-continue" && {
                javaCardComponent: javaCardIdentity,
              }),
          });
        yield metadata;
      }
      this.#assertOpen(signal);
      const coverage = await zipReaderListingCoverage(
        this.#reader,
        records,
        this.#source.size,
        (at, length) => {
          this.#assertOpen(signal);
          return this.#source.readCoverageView(at, length);
        },
      );
      this.#assertOpen(signal);
      await this.#source.verify();
      this.#assertOpen(signal);
      if (this.format === "jar") {
        const observed = await observeZipJarManifest(
          manifest,
          coverage,
          signal,
        );
        this.#assertOpen(signal);
        await this.#source.verify();
        this.#rootMetadata = { ...observed, stored_name_overrides: "recorded" };
      }
      if (javaCard !== undefined) {
        this.#rootMetadata = await javaCard.observe(coverage, signal);
        this.#assertOpen(signal);
        await this.#source.verify();
      }
      options?.onCoverage?.(paths.withLimitations(coverage));
    } finally {
      this.#enumerations.delete(enumeration);
      await enumeration.return();
    }
  }

  open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    this.#assertOpen(signal);
    const stored = this.#entries.get(entry.adapterKey);
    if (stored === undefined || !sameArtifactEntry(entry, stored.metadata))
      return Promise.reject(
        new ArtifactReaderFailure(
          "integrity",
          "ZIP entry metadata does not match this reader's inventory",
          {
            integrityCheck:
              stored === undefined ? "foreign-entry" : "entry-metadata",
          },
        ),
      );
    const source = stored.source;
    if (source.directory || source.symlink)
      return Promise.reject(
        new ArtifactReaderFailure("path", "ZIP entry is not a regular file"),
      );
    if (source.encrypted)
      return Promise.reject(
        new ArtifactReaderFailure(
          "unavailable",
          "Encrypted ZIP entry is unsupported",
        ),
      );
    const { output, completion } = extractStream(
      source,
      () => this.#source.verify(),
      (cause, activeSignal) =>
        this.#classifyMemberFailure(
          cause,
          source.compressionMethod,
          stored,
          activeSignal,
        ),
      signal,
    );
    this.#streams.set(output, completion);
    output.once("close", () => {
      void completion.then(() => this.#streams.delete(output));
    });
    return Promise.resolve(output);
  }

  async #classifyMemberFailure(
    cause: unknown,
    compressionMethod: number,
    member: StoredZipMember,
    signal: AbortSignal,
  ): Promise<unknown> {
    const component = member.javaCardComponent;
    let recoverableJavaCardComponent = component?.kind;
    if (
      component?.kind === "applet" &&
      cause instanceof Error &&
      cause.message === ERR_INVALID_CRC32 &&
      !(await this.#hasListedJavaCardHeader(component.directory, signal))
    )
      recoverableJavaCardComponent = undefined;
    return typedZipFailure(cause, compressionMethod, {
      manifest: member.manifest,
      recoverableJavaCardComponent,
    });
  }

  async #hasListedJavaCardHeader(
    directory: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    this.#assertOpen(signal);
    const headers = await (this.#javaCardHeaderIndex ??=
      this.#readJavaCardHeaderIndex().catch((cause: unknown) => {
        this.#javaCardHeaderIndex = undefined;
        throw cause;
      }));
    this.#assertOpen(signal);
    await this.#source.verify();
    this.#assertOpen(signal);
    return headers?.has(directory) === true;
  }

  async #readJavaCardHeaderIndex(): Promise<ReadonlySet<string> | undefined> {
    const paths = new ZipMemberPaths(this.#memberNames);
    const headers = new Set<string>();
    const enumeration = this.#directoryRecords();
    this.#enumerations.add(enumeration);
    try {
      let seen = 0;
      for await (const { entry, declaredEntries } of enumeration) {
        this.#assertOpen();
        if (declaredEntries > this.#memberCount || ++seen > this.#memberCount)
          return undefined;
        const member = paths.resolve(entry);
        if (member?.kind !== "file") continue;
        const component = parseJavaCardComponentPath(member.path);
        if (component?.name.toLowerCase() === "header")
          headers.add(component.directory);
      }
      await this.#source.verify();
      this.#assertOpen();
      return headers;
    } finally {
      this.#enumerations.delete(enumeration);
      await enumeration.return();
    }
  }

  close(): Promise<void> {
    this.#closing = true;
    this.#closePromise ??= this.#close().finally(() => {
      this.#closePromise = undefined;
    });
    return this.#closePromise;
  }

  async #close(): Promise<void> {
    for (const output of this.#streams.keys())
      output.destroy(
        new ArtifactReaderFailure("unavailable", "ZIP reader closed"),
      );
    const [outcomes] = await Promise.all([
      Promise.allSettled([
        ...this.#streams.values(),
        ...Array.from(this.#enumerations, (enumeration) =>
          enumeration.return(),
        ),
      ]),
      Promise.allSettled(this.#traversalSteps),
    ]);
    this.#enumerations.clear();
    // best-effort cleanup: zip-reader close must not mask prior extraction state.
    await this.#reader.close().catch(() => undefined);
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    );
    try {
      await this.#source.closeHandle();
      this.#entries.clear();
      this.#javaCardHeaderIndex = undefined;
    } catch (cause: unknown) {
      failures.push(cause);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(failures, "ZIP reader cleanup failed");
  }

  #directoryRecords(
    signal?: AbortSignal,
  ): AsyncGenerator<ZipDirectoryRecord, void> {
    return typedZipFailures(zipDirectoryRecords(this.#reader), (cause) =>
      this.#cutArchive(cause, signal),
    );
  }

  async #cutArchive(cause: unknown, signal?: AbortSignal): Promise<unknown> {
    const cut = await zipDirectoryShortfall(
      cause,
      this.#source,
      {
        maximumEntries: this.#memberCount,
        checkpoint: () => {
          this.#assertOpen(signal);
        },
      },
      this.#source.maximumReadBytes,
    );
    return cut === undefined
      ? typedZipFailure(cause)
      : truncatedArtifact("zip", cut.detail, {
          offset: cut.offset,
          field: cut.field,
          ...cut.extent,
          cause,
        });
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure("unavailable", "ZIP reader is closed");
  }

  provenance(): readonly [] {
    return [];
  }
}

interface ZipListingRecord extends ZipLocalRecord {
  readonly centralBytes: number;
}

export const zipListingRecord = (entry: Entry): ZipListingRecord => ({
  centralBytes:
    ZIP_CENTRAL_HEADER.bytes +
    entry.rawFilename.length +
    entry.rawExtraField.length +
    entry.rawComment.length,
  offset: entry.offset,
  compressedSize: entry.compressedSize,
  uncompressedSize: entry.uncompressedSize,
  crc32: entry.crc32,
  zip64: entry.zip64,
  dataDescriptor: entry.bitFlag?.dataDescriptor ?? false,
});

export const zipMemberCoverage = (
  account: ZipMemberRegionAccount | undefined,
): ArtifactReaderTraversal => {
  if (account === undefined)
    return {
      status: "unknown",
      limitations: [
        "ZIP central directory offset was not established; bytes outside the listed members were not accounted for.",
      ],
    };
  const gaps = [
    ...(account.unaccountedRanges === 0
      ? []
      : [
          `ZIP central directory does not account for ${String(account.unaccountedBytes)} byte(s) in ${String(account.unaccountedRanges)} range(s) before it, first at offset ${String(account.firstUnaccountedOffset)}; local entries it does not list may exist there.`,
        ]),
    ...(account.unlocatedHeaders === 0
      ? []
      : [
          `${String(account.unlocatedHeaders)} ZIP central directory record(s) point at no local file header; the bytes they claim were not accounted for.`,
        ]),
    ...(account.unverifiedExtents === 0
      ? []
      : [
          `${String(account.unverifiedExtents)} ZIP central directory record(s) have payload extents that conflict with or cannot be established from their local headers or required data descriptors; those claims were not used to establish complete coverage.`,
        ]),
  ];
  return {
    status: gaps.length === 0 ? "complete" : "unknown",
    limitations: gaps,
  };
};

const zipTailLimitations = (
  boundaries: ZipTailBoundaries | undefined,
): readonly string[] => {
  if (boundaries === undefined)
    return [
      "ZIP end of central directory structures could not be established; bytes after the central directory records were not accounted for.",
    ];
  const { commentShortfall } = boundaries;
  const tail = accountZipTailRegion(boundaries);
  const limitations: string[] = [];
  if (commentShortfall !== undefined)
    limitations.push(
      `ZIP end of central directory comment is truncated with ${String(commentShortfall.availableBytes)} of ${String(commentShortfall.requiredBytes)} declared bytes available.`,
    );
  if (tail.unaccountedRanges > 0)
    limitations.push(
      `ZIP listing does not account for ${String(tail.unaccountedBytes)} byte(s) in ${String(tail.unaccountedRanges)} range(s) after the central directory records, first at offset ${String(tail.firstUnaccountedOffset)}; another archive or payload may exist there.`,
    );
  return limitations;
};

export const zipReaderListingCoverage = async (
  reader: {
    readonly directoryOffset?: number;
    readonly directoryLength?: number;
    readonly comment?: Uint8Array;
    readonly digitalSignature?: Uint8Array;
    readonly appendedData?: Uint8Array;
  },
  records: readonly ZipListingRecord[],
  fileSize: number,
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<ArtifactReaderTraversal> => {
  const { directoryOffset, directoryLength, comment } = reader;
  const signatureLength = reader.digitalSignature?.length;
  const appendedLength = reader.appendedData?.length;
  const members = zipMemberCoverage(
    directoryOffset === undefined
      ? undefined
      : await accountZipMemberRegion(records, directoryOffset, read),
  );
  const boundaries =
    directoryOffset === undefined ||
    directoryLength === undefined ||
    comment === undefined ||
    appendedLength === undefined
      ? undefined
      : await readZipTailBoundaries(
          {
            directoryOffset,
            directoryLength,
            recordCount: records.length,
            commentLength: comment.length,
            fileSize,
            recordsEnd: records.reduce(
              (offset, record) => offset + record.centralBytes,
              directoryOffset,
            ),
            ...(signatureLength === undefined ? {} : { signatureLength }),
            appendedLength,
          },
          read,
        );
  const tail =
    directoryOffset === undefined ? [] : zipTailLimitations(boundaries);
  return {
    status:
      members.status === "complete" && tail.length === 0
        ? "complete"
        : "unknown",
    limitations: [...members.limitations, ...tail],
  };
};

type ZipMemberNames = "recorded" | "windows-folders";

const ZIP_FAT_HOST = 0;

const backslashSeparatorLimitation = (members: number): string =>
  `${String(members)} ZIP member name(s) written for a FAT host use backslashes as folder separators, as Windows PowerShell 5.1 does; their logical paths use forward slashes and each occurrence's source_path keeps the recorded name.`;

const mayContainMultibyteBackslash = (entry: Entry): boolean =>
  !entry.filenameUTF8 &&
  entry.extraFieldUnicodePath?.valid !== true &&
  entry.rawFilename.some(
    (byte, index, bytes) => byte === 0x5c && (bytes[index - 1] ?? 0) >= 0x80,
  );

const windowsFolderPath = (
  entry: Entry,
  name: string,
):
  | {
      readonly path: string;
      readonly directory: boolean;
      readonly prefixed: boolean;
    }
  | undefined => {
  if (
    entry.versionMadeBy >>> 8 !== ZIP_FAT_HOST ||
    !name.includes("\\") ||
    name.includes("/") ||
    absoluteArtifactPathBasename(name) !== undefined ||
    mayContainMultibyteBackslash(entry)
  )
    return undefined;
  const separated = name.replaceAll("\\", "/");
  const directory = separated.endsWith("/");
  const path = withoutRedundantSegments(separated);
  const segments = path.split("/");
  if (directory) segments.pop();
  return (directory && entry.uncompressedSize > 0) ||
    absoluteArtifactPathBasename(path) !== undefined ||
    segments.some((segment) => ["", ".", ".."].includes(segment))
    ? undefined
    : { path, directory, prefixed: path !== separated };
};

class ZipMemberPaths {
  #forwardPrefixes = 0;
  #backslashPrefixes = 0;
  #backslashMembers = 0;

  constructor(private readonly policy: ZipMemberNames) {}

  withLimitations(coverage: ArtifactReaderTraversal): ArtifactReaderTraversal {
    if (this.#forwardPrefixes === 0 && this.#backslashMembers === 0)
      return coverage;
    const limitations = [...coverage.limitations];
    if (this.#forwardPrefixes > 0)
      limitations.push(
        redundantSegmentsLimitation("ZIP", this.#forwardPrefixes),
      );
    if (this.#backslashPrefixes > 0)
      limitations.push(
        redundantSegmentsLimitation("ZIP", this.#backslashPrefixes, ".\\"),
      );
    if (this.#backslashMembers > 0)
      limitations.push(backslashSeparatorLimitation(this.#backslashMembers));
    return { ...coverage, limitations };
  }

  resolve(entry: Entry):
    | {
        readonly sourcePath: string;
        readonly path: string;
        readonly kind: ArtifactEntry["kind"];
      }
    | undefined {
    const sourcePath = zipEntryPath(entry);
    const windows =
      this.policy === "windows-folders"
        ? windowsFolderPath(entry, sourcePath)
        : undefined;
    const path = windows?.path ?? withoutRedundantSegments(sourcePath);
    const kind = entry.symlink
      ? "symlink"
      : entry.directory || (windows?.directory ?? sourcePath.endsWith("/"))
        ? "directory"
        : "file";
    if (kind === "directory" && (path === "" || path === "." || path === "/"))
      return undefined;
    if (windows) {
      this.#backslashMembers += 1;
      if (windows.prefixed) this.#backslashPrefixes += 1;
    } else if (path !== sourcePath) this.#forwardPrefixes += 1;
    return { path, sourcePath, kind };
  }
}

const projectZipEntry = (
  entry: Entry,
  index: number,
  format: ZipPackageFormat,
  paths: ZipMemberPaths,
): ArtifactEntry | undefined => {
  const member = paths.resolve(entry);
  if (member === undefined) return undefined;
  const { path, sourcePath, kind } = member;
  const storedName =
    format === "jar" &&
    (entry.extraFieldUnicodePath?.valid === true || !entry.filenameUTF8)
      ? decodeUtf8PreservingBomOrNull(entry.rawFilename)
      : sourcePath;
  return {
    path,
    ...(path === sourcePath ? {} : { sourcePath }),
    ...(storedName === sourcePath
      ? {}
      : {
          formatMetadata: { kind: "jar-entry", stored_name: storedName },
        }),
    kind,
    declaredSize: kind === "directory" ? null : entry.uncompressedSize,
    compressedSize: kind === "directory" ? null : entry.compressedSize,
    executable: entry.executable,
    encrypted: entry.encrypted,
    byteOffset: null,
    declaredIntegrity: null,
    unpacked: false,
    limitations: [
      ...(kind === "symlink" ? ["Archive symlink target was not read."] : []),
      ...zipEntryNameLimitations(entry),
    ],
    adapterKey: `zip-entry:${index}`,
  };
};

export const zipEntryNameLimitations = (entry: Entry): readonly string[] => {
  if (entry.filenameUTF8 || entry.extraFieldUnicodePath?.valid === true)
    return [];
  const bytes = entry.rawFilename;
  if (!bytes.some((byte) => byte >= 0x80)) return [];
  const hex = Buffer.from(bytes).toString("hex");
  return [
    `ZIP name uses CP437 fallback; source encoding unverified; raw hex: ${hex}.`,
  ];
};

export const decodeZipEntryText = (
  bytes: Uint8Array,
  encoding: string,
  type: "filename" | "comment",
): string | undefined => {
  if (type !== "filename") return undefined;
  if (encoding === "utf-8")
    return decodeStrictZipUtf8(bytes, "ZIP filename is not valid UTF-8");
  return encoding === "cp437" ? decodeZipCp437(bytes) : undefined;
};

export interface ZipDirectoryRecord {
  readonly entry: Entry;
  readonly declaredEntries: number;
}

export async function* zipDirectoryRecords<Type>(
  reader: ZipReader<Type>,
  options: { readonly signal?: AbortSignal } = {},
): AsyncGenerator<ZipDirectoryRecord, void> {
  let declaredEntries = 0;
  for await (const entry of reader.getEntriesGenerator({
    ...options,
    decodeText: decodeZipEntryText,
    onprogress: (_index, total) => {
      declaredEntries = Number(total);
    },
  }))
    yield { entry, declaredEntries };
}

export const zipEntryPath = (entry: Entry): string => {
  const field = entry.extraFieldUnicodePath;
  if (field?.valid !== true) return entry.filename;
  return decodeStrictZipUtf8(
    field.data.subarray(5),
    "ZIP Unicode Path extra field is not valid UTF-8",
  );
};

const decodeStrictZipUtf8 = (bytes: Uint8Array, message: string): string => {
  try {
    return decodeStrictUtf8(bytes, "preserve");
  } catch (cause: unknown) {
    throw malformedArtifact("zip", message, { cause, field: "name" });
  }
};

const INLINE_ZIP_DEFLATE_BYTES = 64 * 1024;
const ZIP_DEFLATE_METHOD = 8;

const extractStream = (
  entry: FileEntry,
  verifySource: () => Promise<StableRegularFileDescriptor>,
  classifyFailure: (cause: unknown, signal: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
): { readonly output: Readable; readonly completion: Promise<void> } => {
  const output = new PassThrough();
  output.on("error", () => undefined);
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(signal?.reason);
    output.destroy(
      new ArtifactReaderFailure("cancelled", "ZIP operation cancelled", {
        cause: signal?.reason,
      }),
    );
  };
  const listener =
    signal === undefined ? undefined : addAbortListener(signal, onAbort);
  output.once("close", () => {
    listener?.[Symbol.dispose]();
    controller.abort(OwnerCancellation.noLongerNeeded);
  });
  const destroy = (cause: unknown): void => {
    output.destroy(toError(cause));
  };
  let failure: Promise<void> | undefined;
  const fail = (cause: unknown): Promise<void> =>
    (failure ??= classifyFailure(cause, controller.signal).then(
      destroy,
      destroy,
    ));
  const writable = new WritableStream<Uint8Array>({
    write: (chunk) => {
      assertArtifactReadActive(signal);
      return output.write(Buffer.from(chunk))
        ? undefined
        : once(output, "drain", { signal: controller.signal }).then(
            () => undefined,
          );
    },
    abort: fail,
  });
  const inlineDeflate =
    entry.compressionMethod === ZIP_DEFLATE_METHOD &&
    (zipMemberSize(entry.compressedSize) ?? Infinity) <=
      INLINE_ZIP_DEFLATE_BYTES &&
    (zipMemberSize(entry.uncompressedSize) ?? Infinity) <=
      INLINE_ZIP_DEFLATE_BYTES;
  const completion = verifySource()
    .then(() =>
      readZipMemberData(entry, writable, {
        signal: controller.signal,
        checkSignature: true,
        checkOverlappingEntry: true,
        ...(inlineDeflate
          ? { useWebWorkers: false, useCompressionStream: false }
          : {}),
        onprogress: () => assertArtifactReadActive(signal),
      }),
    )
    .then(async () => {
      await verifySource();
      assertArtifactReadActive(signal);
      output.end();
    })
    .catch(fail);
  return { output, completion };
};

const ZIP_FAILURE_REASONS: ReadonlyMap<string, "malformed" | "unavailable"> =
  new Map([
    ...[
      ERR_AMBIGUOUS_ARCHIVE,
      ERR_BAD_FORMAT,
      ERR_CENTRAL_DIRECTORY_NOT_FOUND,
      ERR_ENTRY_DATA_OUT_OF_BOUNDS,
      ERR_EOCDR_LOCATOR_ZIP64_NOT_FOUND,
      ERR_EOCDR_NOT_FOUND,
      ERR_EXTRAFIELD_ZIP64_NOT_FOUND,
      ERR_INVALID_COMPRESSED_DATA,
      ERR_INVALID_CRC32,
      ERR_INVALID_UNCOMPRESSED_SIZE,
      ERR_LOCAL_FILE_HEADER_NOT_FOUND,
      ERR_OVERLAPPING_ENTRY,
      ERR_UNSUPPORTED_UINT64,
    ].map((message) => [message, "malformed"] as const),
    ...[
      ERR_ENCRYPTED_CENTRAL_DIRECTORY,
      ERR_SPLIT_ZIP_FILE,
      ERR_UNSUPPORTED_COMPRESSION,
      ERR_UNSUPPORTED_ENCRYPTION,
    ].map((message) => [message, "unavailable"] as const),
  ]);

const typedZipFailure = (
  cause: unknown,
  compressionMethod?: number,
  crcPolicy?: ZipMemberCrcPolicy,
): unknown => {
  if (!(cause instanceof Error) || cause instanceof ArtifactReaderFailure)
    return cause;
  const manifest = crcPolicy?.manifest;
  if (manifest && cause.message === ERR_INVALID_CRC32) {
    if (manifest.integrity === "fail")
      return malformedArtifact(
        "zip",
        "JAR manifest failed its CRC32 check. To inspect other entries, set integrity_policy to record-and-continue.",
        { cause },
      );
    manifest.crcFailed = true;
    return new ArtifactEntryContentUnavailable(
      "JAR manifest failed its CRC32 check",
      "JAR manifest CRC32 did not match. Its contents and multi-release declaration are unavailable.",
      { cause },
    );
  }
  const capComponent = crcPolicy?.recoverableJavaCardComponent;
  if (capComponent !== undefined && cause.message === ERR_INVALID_CRC32)
    return new ArtifactEntryContentUnavailable(
      `Java Card CAP ${capComponent} failed its CRC32 check`,
      `Java Card CAP ${capComponent} contents are unavailable because its CRC32 did not match.`,
      { cause },
    );
  if (
    compressionMethod !== undefined &&
    cause.message === ERR_UNSUPPORTED_COMPRESSION
  )
    return new ArtifactEntryContentUnavailable(
      `ZIP archive uses an unsupported feature: ${cause.message} (method ${String(compressionMethod)})`,
      `ZIP member compression method ${String(compressionMethod)} is unsupported; no content hash or child artifact was produced.`,
      { cause },
    );
  const codecCause =
    compressionMethod === 93 &&
    cause.message === ERR_INVALID_COMPRESSED_DATA &&
    cause.cause instanceof Error
      ? cause.cause
      : cause;
  const code = "code" in codecCause ? codecCause.code : undefined;
  if (compressionMethod === 93 && code === "ZSTD_error_dictionary_wrong")
    return new ArtifactReaderFailure(
      "unavailable",
      "ZIP archive uses an unsupported Zstandard dictionary",
      { cause: codecCause },
    );
  if (
    compressionMethod === 93 &&
    code === "ZSTD_error_frameParameter_windowTooLarge"
  )
    return new ArtifactReaderFailure("limit", ZIP_ZSTANDARD_WINDOW_LIMIT, {
      cause: codecCause,
      boundary: "memory",
      fixedAllowance: ZIP_ZSTANDARD_WINDOW_CEILING,
    });
  const invalidZstandard =
    compressionMethod === 93 &&
    (codecCause instanceof ZstandardFramingError ||
      code === "ZSTD_error_prefix_unknown" ||
      code === "ZSTD_error_checksum_wrong" ||
      code === "ZSTD_error_corruption_detected" ||
      code === "ZSTD_error_dictionary_corrupted" ||
      code === "ZSTD_error_frameParameter_unsupported" ||
      code === "Z_BUF_ERROR");
  const reason =
    ZIP_FAILURE_REASONS.get(cause.message) ??
    (invalidZstandard ? "malformed" : undefined);
  if (reason === undefined) return cause;
  const failureCause = invalidZstandard ? codecCause : cause;
  return reason === "malformed"
    ? malformedArtifact(
        "zip",
        `ZIP archive is malformed: ${invalidZstandard ? ERR_INVALID_COMPRESSED_DATA : cause.message}`,
        { cause: failureCause },
      )
    : new ArtifactReaderFailure(
        reason,
        `ZIP archive uses an unsupported feature: ${cause.message}`,
        { cause: failureCause },
      );
};

const zipDirectoryShortfall = (
  cause: unknown,
  source: Reader<unknown>,
  scan: Omit<ZipEntryScan, "windowBytes">,
  maximumReadBytes = Infinity,
) => {
  if (
    !(cause instanceof Error) ||
    cause.message !== ERR_EOCDR_NOT_FOUND ||
    source.size === undefined
  )
    return undefined;
  return zipEntryShortfall(
    source.size,
    (offset, length) => Promise.resolve(source.readUint8Array(offset, length)),
    {
      ...scan,
      windowBytes: Math.min(ZIP_CUT_SCAN_WINDOW_BYTES, maximumReadBytes),
    },
  );
};

export const checkZipPackageShortfall = async (
  cause: unknown,
  source: Reader<unknown>,
  format: string,
  maximumEntries: number,
  signal?: AbortSignal,
): Promise<void> => {
  if (signal?.aborted === true) return;
  const cut = await zipDirectoryShortfall(cause, source, {
    maximumEntries,
    checkpoint: () => assertArtifactReadActive(signal),
  });
  if (cut === undefined) return;
  assertArtifactReadActive(signal);
  throw truncatedInput(format, cut.detail, {
    offset: cut.offset,
    field: cut.field,
    ...(cut.extent === undefined ? {} : { extent: cut.extent }),
    cause,
  });
};

export const throwZipPackageFailure = (
  cause: unknown,
  format: string,
  packageName: string,
  compressionMethod?: number,
): never => {
  if (
    cause instanceof ArtifactReaderFailure ||
    cause instanceof ParseFailureError
  )
    throw cause;
  const typed = typedZipFailure(cause, compressionMethod);
  if (!(typed instanceof ArtifactReaderFailure)) throw cause;
  if (typed.reason === "limit") throw typed;
  if (typed.reason === "unavailable")
    throw unsupportedInput(
      format,
      `${packageName} ZIP uses an unsupported layout: ${typed.message}`,
      { cause: typed },
    );
  if (typed.parseFailure !== undefined)
    throw malformedInput(format, typed.message, { cause: typed });
  throw cause;
};

async function* typedZipFailures<T>(
  source: AsyncIterable<T>,
  refine: (cause: unknown) => unknown = typedZipFailure,
): AsyncGenerator<T, void> {
  try {
    yield* source;
  } catch (cause: unknown) {
    throw await refine(cause);
  }
}

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error("ZIP extraction failed");
