import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { constants, zstdDecompressSync } from "node:zlib";

import { decodeXz, type XzDecodeFailure } from "../compression/xzDecoder.js";
import { ArNameTable, readArHeader } from "../domain/arFormat.js";
import {
  DEFAULT_AR_READER_LIMITS,
  type ArReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  debArchiveCompressionFromName,
  debArMemberRole,
} from "../domain/deb/debPackage.js";
import { gunzip, isGzip } from "../domain/desktop/gzipDocument.js";
import {
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  isTarDirectoryHeader,
  isZeroBlock,
  parsePaxRecords,
  parseTarNumber,
  tarHeaderChecksumMatches,
  tarHeaderDialect,
  tarPaddedSize,
  tarStoredDataBytes,
} from "../domain/tarFormat.js";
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
  normalizeArtifactPath,
  unsupportedArtifact,
  withoutCurrentDirectoryPrefix,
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

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_EXPANDED_BYTES = 64 * 1024 * 1024;
const LABEL = "Debian package";
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_WINDOW_LOG_MAX = 27;

const looksLike = (bytes: Uint8Array, magic: Uint8Array): boolean =>
  bytes.length >= magic.length &&
  magic.every((byte, index) => bytes[index] === byte);

const trimField = (value: string): string => {
  const nul = value.indexOf("\0");
  return (nul === -1 ? value : value.slice(0, nul)).trim();
};

const tarText = (bytes: Uint8Array): string => {
  const nul = bytes.indexOf(0);
  const slice = nul === -1 ? bytes : bytes.subarray(0, nul);
  return Buffer.from(slice).toString("utf8");
};

const toEntryKind = (
  typeFlag: number,
  isDir: boolean,
): ArtifactEntry["kind"] | undefined => {
  if (isDir) return "directory";
  if ((TAR_TYPEFLAGS.regular as readonly number[]).includes(typeFlag))
    return "file";
  if (typeFlag === TAR_TYPEFLAGS.symlink) return "symlink";
  return undefined;
};

const specialOmissionKind = (
  typeFlag: number,
): ArtifactTraversalOmission["kind"] => {
  if (typeFlag === TAR_TYPEFLAGS.fifo) return "fifo";
  if (typeFlag === TAR_TYPEFLAGS.characterDevice) return "character-device";
  if (typeFlag === TAR_TYPEFLAGS.blockDevice) return "block-device";
  return "unsupported";
};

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

interface DebEntryRecord {
  readonly entry: ArtifactEntry;
  readonly bytes: Uint8Array | undefined;
}

/**
 * Artifact reader for Debian `.deb` packages: walks `ar` headers with bounded
 * reads, expands `data.tar.*`, and streams regular-file payloads for
 * `extract-artifact`.
 */
export class DebArtifactReader implements ArtifactReader {
  readonly format = "deb" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new Set<Readable>();
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation();
  readonly #expandedBytesLimit: number;
  readonly #arLimits: ArReaderLimits;
  #entries = new Map<string, DebEntryRecord>();
  #omissions: ArtifactTraversalOmission[] = [];
  #coverage: ArtifactReaderTraversal = { status: "complete", limitations: [] };
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytesLimit = DEFAULT_EXPANDED_BYTES,
    arLimits: ArReaderLimits = DEFAULT_AR_READER_LIMITS,
  ) {
    this.#source = new ArtifactFileSource(path, LABEL, admitted);
    this.#expandedBytesLimit = expandedBytesLimit;
    this.#arLimits = arLimits;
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
      await this.#preparation.run(
        signal,
        () => this.#prepare(signal),
        () => this.#assertOpen(signal),
      );
      await this.#source.read(signal);
    });
    this.#assertOpen(signal);
    for (const omission of this.#omissions) options?.onOmission?.(omission);
    options?.onCoverage?.({
      ...this.#coverage,
      limitations: [...this.#coverage.limitations],
    });
    let index = 0;
    for (const { entry } of this.#entries.values()) {
      if (index % 256 === 0) await setImmediate();
      index += 1;
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.#assertOpen(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(
        signal,
        () => this.#prepare(signal),
        () => this.#assertOpen(signal),
      );
      const stored = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored?.entry,
        `${LABEL} entry does not match its owning inventory`,
      );
      if (stored?.bytes === undefined)
        throw new ArtifactReaderFailure(
          "path",
          `Selected artifact entry cannot be read: ${entry.path}`,
        );
      await this.#source.read(signal);
      this.#assertOpen(signal);
      const output = Readable.from(this.#entryChunks(stored.bytes, signal), {
        objectMode: false,
      });
      const onAbort = (): void => {
        output.destroy(
          new ArtifactReaderFailure("cancelled", `${LABEL} read cancelled`, {
            cause: signal?.reason,
          }),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      output.once("close", () => signal?.removeEventListener("abort", onAbort));
      output.on("error", () => undefined);
      this.#streams.add(output);
      output.once("close", () => this.#streams.delete(output));
      void this.#scope
        .run(
          () =>
            new Promise<void>((resolve) => {
              output.once("close", () => resolve());
            }),
        )
        .catch((cause: unknown) =>
          output.destroy(
            cause instanceof Error
              ? cause
              : new ArtifactReaderFailure(
                  "unavailable",
                  `${LABEL} stream ownership failed`,
                  { cause },
                ),
          ),
        );
      return output;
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
    for (const stream of this.#streams)
      stream.destroy(
        new ArtifactReaderFailure("unavailable", `${LABEL} reader closed`),
      );
    await this.#scope.close();
    await this.#source.close();
    this.#entries.clear();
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
      let name: string | undefined;
      if (headerName.kind === "short") {
        name = headerName.value;
      } else if (
        headerName.kind === "gnu-reference" &&
        stringTable !== undefined
      ) {
        const resolved = stringTable.resolve(
          headerName.offset,
          this.#arLimits.name_bytes,
        );
        if (resolved.ok)
          name = resolved.value.toString("utf8").replace(/\/$/u, "");
      }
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

  async #prepare(signal?: AbortSignal): Promise<void> {
    const dataMember = await this.#findDataMember(signal);
    const tarBytes = await expandDataMember(
      dataMember.name,
      dataMember.bytes,
      this.#expandedBytesLimit,
      signal,
    );
    const { entries, omissions, coverage } = await this.#collectTarEntries(
      dataMember.name,
      tarBytes,
      signal,
    );
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#entries = entries;
    this.#omissions = omissions;
    this.#coverage = coverage;
  }

  async #collectTarEntries(
    memberName: string,
    tarBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<{
    readonly entries: Map<string, DebEntryRecord>;
    readonly omissions: ArtifactTraversalOmission[];
    readonly coverage: ArtifactReaderTraversal;
  }> {
    const entries = new Map<string, DebEntryRecord>();
    const omissions: ArtifactTraversalOmission[] = [];
    const limitations: string[] = [];
    let offset = 0;
    let longname: string | undefined;
    let paxPath: string | undefined;
    let paxSize: number | undefined;
    let count = 0;
    let cleanEnd = false;

    while (offset + TAR_BLOCK_BYTES <= tarBytes.length) {
      if (count % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
      if (isZeroBlock(header)) {
        cleanEnd = true;
        break;
      }
      if (!tarHeaderChecksumMatches(header))
        throw malformedArtifact(
          "deb",
          `${memberName} has an invalid tar header checksum.`,
        );
      const typeFlag = header[156] ?? TAR_TYPEFLAGS.regular[0];
      const name = tarText(header.subarray(0, 100));
      const prefix =
        tarHeaderDialect(header) === "ustar"
          ? tarText(header.subarray(345, 500))
          : "";
      const headerPath = prefix.length > 0 ? `${prefix}/${name}` : name;
      const parsedSize = parseTarNumber(header.subarray(124, 136));
      if (parsedSize === null)
        throw malformedArtifact("deb", `${memberName} has invalid tar size.`);
      const effectiveSize = paxSize ?? Number(parsedSize);
      const storedSize = tarStoredDataBytes(
        typeFlag,
        paxPath ?? longname ?? headerPath,
        effectiveSize,
      );
      const dataStart = offset + TAR_BLOCK_BYTES;
      if (dataStart + storedSize > tarBytes.length)
        throw malformedArtifact("deb", `${memberName} is truncated.`);
      const payload = tarBytes.subarray(dataStart, dataStart + storedSize);
      offset = dataStart + tarPaddedSize(storedSize);

      if (typeFlag === TAR_TYPEFLAGS.gnuLongName) {
        longname = trimField(Buffer.from(payload).toString("utf8"));
        continue;
      }
      if (typeFlag === TAR_TYPEFLAGS.paxLocal) {
        const pax = parsePaxRecords(payload);
        if ("reason" in pax)
          throw malformedArtifact("deb", `${memberName}: ${pax.reason}`);
        const pathValue = pax.records.get("path");
        if (pathValue !== undefined) paxPath = pathValue;
        const sizeValue = pax.records.get("size");
        if (sizeValue !== undefined) {
          const n = Number(sizeValue);
          if (Number.isSafeInteger(n) && n >= 0) paxSize = n;
        }
        continue;
      }
      if (
        typeFlag === TAR_TYPEFLAGS.gnuLongLink ||
        typeFlag === TAR_TYPEFLAGS.paxGlobal
      ) {
        continue;
      }

      if (count >= this.#arLimits.header_count)
        throw artifactReaderLimitFailure(
          "artifact_limits.ar.header_count",
          this.#arLimits.header_count,
          "count",
          count + 1,
        );
      const memberIndex = count;
      count += 1;

      const rawPath = paxPath ?? longname ?? headerPath;
      longname = undefined;
      paxPath = undefined;
      paxSize = undefined;

      const stripped = withoutCurrentDirectoryPrefix(rawPath);
      if (stripped.length === 0 || stripped === ".") continue;
      let normalizedPath: string;
      try {
        normalizedPath = normalizeArtifactPath(stripped);
      } catch (cause: unknown) {
        if (cause instanceof ArtifactReaderFailure && cause.reason === "path") {
          omissions.push({ path: rawPath, kind: "unsupported" });
          limitations.push(
            `Skipped unsafe tar member path ${rawPath} in ${memberName}.`,
          );
          continue;
        }
        throw cause;
      }
      const mode = parseTarNumber(header.subarray(100, 108));
      const kind = toEntryKind(
        typeFlag,
        isTarDirectoryHeader(typeFlag, rawPath),
      );
      if (kind === undefined) {
        omissions.push({
          path: normalizedPath,
          kind: specialOmissionKind(typeFlag),
        });
        continue;
      }
      const entry: ArtifactEntry = {
        path: normalizedPath,
        ...(rawPath !== normalizedPath ? { sourcePath: rawPath } : {}),
        kind,
        declaredSize: effectiveSize,
        compressedSize: null,
        executable: mode !== null && (Number(mode) & 0o111) !== 0,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey: `deb:${String(memberIndex)}`,
      };
      entries.set(entry.adapterKey, {
        entry,
        bytes: kind === "file" ? payload : undefined,
      });
    }

    if (!cleanEnd && offset !== tarBytes.length) {
      limitations.push(
        `${memberName} ended without an end-of-archive zero block at offset ${String(offset)}.`,
      );
    }
    const status =
      cleanEnd && omissions.length === 0 && limitations.length === 0
        ? "complete"
        : "unknown";
    return {
      entries,
      omissions,
      coverage: {
        status,
        limitations,
      },
    };
  }
}
