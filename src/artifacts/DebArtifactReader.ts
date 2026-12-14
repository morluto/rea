import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { constants, zstdDecompressSync } from "node:zlib";

import { decodeXz, type XzDecodeFailure } from "../compression/xzDecoder.js";
import { ArNameTable, readArHeader, type ArName } from "../domain/arFormat.js";
import {
  DEFAULT_AR_READER_LIMITS,
  DEFAULT_TAR_READER_LIMITS,
  type ArReaderLimits,
  type TarReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  debArchiveCompressionFromName,
  debArMemberRole,
} from "../domain/deb/debPackage.js";
import { gunzip, isGzip } from "../domain/desktop/gzipDocument.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactReaderLimitFailure,
  assertArtifactReadActive,
  assertProducedEntry,
  copyArtifactEntry,
  malformedArtifact,
  unsupportedArtifact,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import {
  createBoundedArtifactRead,
  createExactArtifactRead,
} from "./ArtifactFileRange.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";
import type {
  TarByteStream,
  TrailingCarrierBytes,
} from "./tar/TarByteStream.js";
import { walkTar, type TarMember } from "./tar/TarWalk.js";

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_EXPANDED_BYTES = 64 * 1024 * 1024;
const LABEL = "Debian package";
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_WINDOW_LOG_MAX = 27;

const looksLike = (bytes: Uint8Array, magic: Uint8Array): boolean =>
  bytes.length >= magic.length &&
  magic.every((byte, index) => bytes[index] === byte);

class BufferTarStream implements TarByteStream {
  #position = 0;

  constructor(private readonly buffer: Uint8Array) {}

  get position(): number {
    return this.#position;
  }

  read(length: number): Promise<Buffer> {
    const end = Math.min(this.#position + length, this.buffer.length);
    const chunk = Buffer.from(this.buffer.subarray(this.#position, end));
    this.#position = end;
    return Promise.resolve(chunk);
  }

  skip(length: number): Promise<number> {
    const skipped = Math.min(length, this.buffer.length - this.#position);
    this.#position += skipped;
    return Promise.resolve(skipped);
  }

  trailingCarrierNonZero(): Promise<TrailingCarrierBytes> {
    return Promise.resolve({ offset: this.#position, nonZeroBytes: 0 });
  }

  close(): void {
    this.#position = this.buffer.length;
  }
}

const mapXzFailure = (
  name: string,
  failure: XzDecodeFailure,
  maxBytes: number,
): ArtifactReaderFailure => {
  if (failure.kind === "too_large")
    return artifactReaderLimitFailure(
      "artifact_limits.expanded_bytes",
      maxBytes,
      "bytes",
      maxBytes + 1,
    );
  if (failure.kind === "dictionary_too_large")
    return new ArtifactReaderFailure(
      "limit",
      `${name} requires an XZ LZMA2 dictionary of ${String(failure.dictionaryBytes)} bytes, above the fixed ${String(failure.maximum / 2 ** 20)} MiB allowance; the stream is not necessarily corrupt.`,
      { boundary: "memory" },
    );
  if (failure.kind === "unavailable")
    return new ArtifactReaderFailure(
      "unavailable",
      `XZ decoder is unavailable to read ${name}.`,
    );
  return malformedArtifact(
    "deb",
    failure.kind === "truncated"
      ? `${name} has a truncated XZ stream.`
      : `${name} has a malformed XZ stream.`,
  );
};

const expandDataMember = async (
  name: string,
  bytes: Uint8Array,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> => {
  const fromName = debArchiveCompressionFromName(name);
  const compression =
    fromName !== "unknown" && fromName !== "none"
      ? fromName
      : isGzip(bytes)
        ? "gzip"
        : looksLike(bytes, ZSTD_MAGIC)
          ? "zstd"
          : looksLike(bytes, XZ_MAGIC)
            ? "xz"
            : fromName;

  if (compression === "none") {
    if (bytes.length > maxBytes)
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        maxBytes,
        "bytes",
        bytes.length,
      );
    return bytes;
  }
  if (compression === "gzip") {
    const out = gunzip(bytes, maxBytes);
    if (!out.ok) {
      if (out.error === "too_large")
        throw artifactReaderLimitFailure(
          "artifact_limits.expanded_bytes",
          maxBytes,
          "bytes",
          maxBytes + 1,
        );
      throw malformedArtifact("deb", `${name} is not a readable gzip stream.`);
    }
    return out.value;
  }
  if (compression === "zstd") {
    try {
      return zstdDecompressSync(bytes, {
        maxOutputLength: maxBytes,
        params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_LOG_MAX },
      });
    } catch (cause: unknown) {
      throw malformedArtifact(
        "deb",
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  }
  if (compression === "xz") {
    const out = await decodeXz(bytes, maxBytes, signal);
    if (!out.ok) throw mapXzFailure(name, out.error, maxBytes);
    return out.value;
  }
  throw unsupportedArtifact(
    "deb",
    `Unsupported .deb data archive compression (${compression}) for ${name}.`,
  );
};

const toArtifactEntry = (
  member: TarMember,
  adapterKey: string,
): ArtifactEntry => ({
  path: member.path,
  ...(member.path === member.sourcePath
    ? {}
    : { sourcePath: member.sourcePath }),
  kind: member.kind,
  ...(member.linkTarget === undefined ? {} : { linkTarget: member.linkTarget }),
  declaredSize: member.kind === "file" ? member.size : null,
  compressedSize: null,
  executable: member.kind === "file" && (member.mode & 0o111) !== 0,
  encrypted: false,
  byteOffset: null,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [...member.limitations],
  adapterKey,
});

interface DebEntryRecord {
  readonly entry: ArtifactEntry;
  readonly member: TarMember;
}

/**
 * Artifact reader for Debian `.deb` packages: walks `ar` headers with bounded
 * reads, expands `data.tar.*`, delegates tar inventory to `walkTar`, and
 * streams regular-file payloads for `extract-artifact`.
 */
export class DebArtifactReader implements ArtifactReader {
  readonly format = "deb" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    "deb",
    CHUNK_BYTES,
  );
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  readonly #expandedBytesLimit: number;
  readonly #arLimits: ArReaderLimits;
  readonly #tarLimits: TarReaderLimits;
  #tarBytes: Uint8Array = new Uint8Array(0);
  #entries = new Map<string, DebEntryRecord>();
  #omissions: ArtifactTraversalOmission[] = [];
  #coverage: ArtifactReaderTraversal = { status: "complete", limitations: [] };
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytesLimit = DEFAULT_EXPANDED_BYTES,
    limits?: { readonly ar?: ArReaderLimits; readonly tar?: TarReaderLimits },
  ) {
    this.#source = new ArtifactFileSource(path, LABEL, admitted);
    this.#expandedBytesLimit = expandedBytesLimit;
    this.#arLimits = limits?.ar ?? DEFAULT_AR_READER_LIMITS;
    this.#tarLimits = limits?.tar ?? DEFAULT_TAR_READER_LIMITS;
  }

  formatMetadata(): undefined {
    return undefined;
  }

  containerIntegrity(): undefined {
    return undefined;
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#source.bindSha256(expectedSha256, signal);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      await this.#source.read(signal);
    });
    this.#assertOpen(signal);
    for (const omission of this.#omissions)
      options?.onOmission?.({ ...omission });
    options?.onCoverage?.({
      ...this.#coverage,
      limitations: [...this.#coverage.limitations],
    });
    let index = 0;
    for (const { entry } of this.#entries.values()) {
      if (index++ % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.#assertOpen(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      const stored = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored?.entry,
        `${LABEL} entry does not match its owning inventory`,
      );
      if (stored?.member.kind !== "file")
        throw new ArtifactReaderFailure(
          "path",
          `Selected artifact entry cannot be read: ${entry.path}`,
        );
      await this.#source.read(signal);
      this.#assertOpen(signal);
      const payload = this.#tarBytes.subarray(
        stored.member.dataOffset,
        stored.member.dataOffset + stored.member.size,
      );
      return this.#streams.open(signal, (active) =>
        this.#entryChunks(payload, active),
      );
    });
  }

  async *#entryChunks(
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): AsyncIterable<Buffer> {
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      await setImmediate();
      this.#assertOpen(signal);
      yield Buffer.from(bytes.subarray(offset, offset + CHUNK_BYTES));
    }
    await this.#source.read(signal);
    this.#assertOpen(signal);
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    await this.#scope.close();
    await this.#source.close();
    this.#tarBytes = new Uint8Array(0);
    this.#entries.clear();
    this.#preparation.clear();
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        `${LABEL} reader is closed`,
      );
  }

  async #findDataMember(
    signal?: AbortSignal,
  ): Promise<{ readonly name: string; readonly bytes: Uint8Array }> {
    const { handle, initial } = await this.#source.read(signal);
    const fileSize = initial.size;
    const readPrefix = createBoundedArtifactRead(
      this.format,
      handle,
      fileSize,
      signal,
    );
    const readExact = createExactArtifactRead(
      this.format,
      handle,
      fileSize,
      signal,
    );
    const magic = await readPrefix(0, DEB_AR_MAGIC.length);
    if (magic.length < DEB_AR_MAGIC.length || !looksLike(magic, DEB_AR_MAGIC))
      throw malformedArtifact(
        "deb",
        "File does not begin with Debian ar magic.",
      );

    let offset = DEB_AR_MAGIC.length;
    let count = 0;
    let stringTable: ArNameTable | undefined;

    while (offset < fileSize) {
      this.#assertOpen(signal);
      if (count >= this.#arLimits.header_count)
        throw artifactReaderLimitFailure(
          "artifact_limits.ar.header_count",
          this.#arLimits.header_count,
          "count",
          count + 1,
        );
      count += 1;
      const header = await readExact(offset, DEB_AR_HEADER_BYTES);
      const parsed = readArHeader(header);
      if (!parsed.ok)
        throw malformedArtifact("deb", `Invalid ar header (${parsed.error}).`);

      const dataStart = offset + DEB_AR_HEADER_BYTES;
      const memberSize = parsed.value.size;
      if (dataStart + memberSize > fileSize)
        throw malformedArtifact(
          "deb",
          "ar member extends past the end of the file.",
        );
      offset = dataStart + memberSize + (memberSize % 2);

      const headerName = parsed.value.name;
      if (headerName.kind === "gnu-table") {
        if (memberSize > this.#arLimits.name_table_bytes)
          throw artifactReaderLimitFailure(
            "artifact_limits.ar.name_table_bytes",
            this.#arLimits.name_table_bytes,
            "bytes",
            memberSize,
          );
        stringTable = new ArNameTable(await readExact(dataStart, memberSize));
        continue;
      }
      const name = this.#resolveMemberName(headerName, stringTable);
      if (name !== undefined && debArMemberRole(name) === "data") {
        if (memberSize > this.#expandedBytesLimit)
          throw artifactReaderLimitFailure(
            "artifact_limits.expanded_bytes",
            this.#expandedBytesLimit,
            "bytes",
            memberSize,
          );
        return { name, bytes: await readExact(dataStart, memberSize) };
      }
    }
    throw malformedArtifact(
      "deb",
      "Debian package has no data archive member.",
    );
  }

  #resolveMemberName(
    headerName: ArName,
    stringTable: ArNameTable | undefined,
  ): string | undefined {
    if (headerName.kind === "short") return headerName.value;
    if (headerName.kind === "gnu-reference" && stringTable !== undefined) {
      const resolved = stringTable.resolve(
        headerName.offset,
        this.#arLimits.name_bytes,
      );
      if (resolved.ok)
        return resolved.value.toString("utf8").replace(/\/$/u, "");
    }
    return undefined;
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const dataMember = await this.#findDataMember(signal);
    const tarBytes = await expandDataMember(
      dataMember.name,
      dataMember.bytes,
      this.#expandedBytesLimit,
      signal,
    );
    const stream = new BufferTarStream(tarBytes);
    let walk;
    try {
      walk = await walkTar(stream, signal, this.#tarLimits);
    } finally {
      stream.close();
    }
    const entries = new Map<string, DebEntryRecord>();
    walk.members.forEach((member, index) => {
      const adapterKey = `deb:${String(index)}`;
      entries.set(adapterKey, {
        member,
        entry: toArtifactEntry(member, adapterKey),
      });
    });
    await this.#source.read(signal);
    this.#assertOpen(signal);
    const complete =
      walk.endState === "end-marker" &&
      walk.trailingNonZeroBytes === 0 &&
      walk.omissions.length === 0;
    this.#tarBytes = tarBytes;
    this.#entries = entries;
    this.#omissions = [...walk.omissions];
    this.#coverage = {
      status: complete ? "complete" : "unknown",
      limitations: [...walk.limitations],
    };
  }
}
