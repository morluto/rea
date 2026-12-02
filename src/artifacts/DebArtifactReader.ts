import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { constants, zstdDecompressSync } from "node:zlib";

import { decodeXz } from "../compression/xzDecoder.js";
import { ArNameTable, readArHeader } from "../domain/arFormat.js";
import {
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  DEB_PACKAGE_LIMIT_DEFAULTS,
  debArchiveCompressionFromName,
  debArMemberRole,
} from "../domain/deb/debPackage.js";
import { gunzip, isGzip } from "../domain/desktop/gzipDocument.js";
import {
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  isTarDirectoryHeader,
  isZeroBlock,
  parseTarNumber,
  tarHeaderChecksumMatches,
  tarPaddedSize,
  tarStoredDataBytes,
  walkPaxRecords,
} from "../domain/tarFormat.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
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
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";

const CHUNK_BYTES = 64 * 1024;
const LABEL = "Debian package";
const XZ_MAGIC = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ZSTD_WINDOW_MAX_BYTES = 2 ** 27;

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
): ArtifactEntry["kind"] => {
  if (isDir) return "directory";
  if ((TAR_TYPEFLAGS.regular as readonly number[]).includes(typeFlag))
    return "file";
  if (typeFlag === TAR_TYPEFLAGS.symlink) return "symlink";
  return "other";
};

const findDataMember = (
  bytes: Uint8Array,
  maxMembers: number,
): { readonly name: string; readonly bytes: Uint8Array } => {
  if (bytes.length < DEB_AR_MAGIC.length || !looksLike(bytes, DEB_AR_MAGIC))
    throw malformedArtifact("deb", "File does not begin with Debian ar magic.");

  let offset = DEB_AR_MAGIC.length;
  let stringTable: ArNameTable | undefined;
  let count = 0;
  while (offset < bytes.length) {
    if (offset + DEB_AR_HEADER_BYTES > bytes.length) {
      if (isZeroBlock(bytes.subarray(offset))) break;
      throw malformedArtifact(
        "deb",
        "ar member header extends past the end of the file.",
      );
    }
    if (count >= maxMembers)
      throw artifactReaderLimitFailure(
        "deb.max_ar_members",
        maxMembers,
        "count",
        count + 1,
      );
    count += 1;
    const header = Buffer.from(
      bytes.subarray(offset, offset + DEB_AR_HEADER_BYTES),
    );
    const parsed = readArHeader(header);
    if (!parsed.ok)
      throw malformedArtifact("deb", `Invalid ar header (${parsed.error}).`);

    const dataStart = offset + DEB_AR_HEADER_BYTES;
    const dataEnd = dataStart + parsed.value.size;
    if (dataEnd > bytes.length)
      throw malformedArtifact(
        "deb",
        "ar member extends past the end of the file.",
      );
    const payload = bytes.subarray(dataStart, dataEnd);
    offset = dataEnd + (parsed.value.size % 2);

    const headerName = parsed.value.name;
    if (headerName.kind === "gnu-table") {
      stringTable = new ArNameTable(Buffer.from(payload));
      continue;
    }
    let name: string | undefined;
    if (headerName.kind === "short") {
      name = headerName.value;
    } else if (
      headerName.kind === "gnu-reference" &&
      stringTable !== undefined
    ) {
      const resolved = stringTable.resolve(headerName.offset, 4096);
      if (resolved.ok)
        name = resolved.value.toString("utf8").replace(/\/$/u, "");
    }
    if (name !== undefined && debArMemberRole(name) === "data")
      return { name, bytes: payload };
  }
  throw malformedArtifact("deb", "Debian package has no data archive member.");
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
        "deb.max_data_bytes",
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
          "deb.max_data_bytes",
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
        params: { [constants.ZSTD_d_windowLogMax]: ZSTD_WINDOW_MAX_BYTES },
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
    if (!out.ok) {
      if (out.error.kind === "budget")
        throw artifactReaderLimitFailure(
          "deb.max_data_bytes",
          maxBytes,
          "bytes",
          maxBytes + 1,
        );
      throw malformedArtifact("deb", out.error.message);
    }
    return out.value;
  }
  throw new ArtifactReaderFailure(
    "unsupported",
    `Unsupported .deb data archive compression (${compression}) for ${name}.`,
  );
};

/**
 * Artifact reader for Debian `.deb` packages: inventories `data.tar.*`
 * entries and streams regular-file payloads for `extract-artifact`.
 */
export class DebArtifactReader implements ArtifactReader {
  readonly format = "deb" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new Set<Readable>();
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation();
  readonly #expandedBytesLimit: number | undefined;
  #entries = new Map<
    string,
    { readonly entry: ArtifactEntry; readonly bytes: Uint8Array | undefined }
  >();
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytesLimit?: number,
  ) {
    this.#source = new ArtifactFileSource(path, LABEL, admitted);
    this.#expandedBytesLimit = expandedBytesLimit;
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
    options?.onCoverage?.({ status: "complete", limitations: [] });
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

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    const debBytes = await readFileHandleRange(handle, 0, initial.size, () =>
      this.#assertOpen(signal),
    );
    const dataMember = findDataMember(
      debBytes,
      DEB_PACKAGE_LIMIT_DEFAULTS.max_ar_members,
    );
    const maxDataBytes =
      this.#expandedBytesLimit ?? DEB_PACKAGE_LIMIT_DEFAULTS.max_data_bytes;
    const tarBytes = await expandDataMember(
      dataMember.name,
      dataMember.bytes,
      maxDataBytes,
      signal,
    );
    const entries = await this.#collectTarEntries(
      dataMember.name,
      tarBytes,
      signal,
    );
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#entries = entries;
  }

  async #collectTarEntries(
    memberName: string,
    tarBytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<
    Map<
      string,
      { readonly entry: ArtifactEntry; readonly bytes: Uint8Array | undefined }
    >
  > {
    const entries = new Map<
      string,
      { readonly entry: ArtifactEntry; readonly bytes: Uint8Array | undefined }
    >();
    let offset = 0;
    let longname: string | undefined;
    let paxPath: string | undefined;
    let paxSize: number | undefined;
    let count = 0;

    while (offset + TAR_BLOCK_BYTES <= tarBytes.length) {
      if (count % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const header = tarBytes.subarray(offset, offset + TAR_BLOCK_BYTES);
      if (isZeroBlock(header)) break;
      if (!tarHeaderChecksumMatches(header))
        throw malformedArtifact(
          "deb",
          `${memberName} has an invalid tar header checksum.`,
        );
      const typeFlag = header[156] ?? TAR_TYPEFLAGS.regular[0];
      const name = tarText(header.subarray(0, 100));
      const prefix = tarText(header.subarray(345, 500));
      const headerPath = prefix.length > 0 ? `${prefix}/${name}` : name;
      const parsedSize = parseTarNumber(header.subarray(124, 136));
      if (parsedSize === null)
        throw malformedArtifact("deb", `${memberName} has invalid tar size.`);
      const storedSize = tarStoredDataBytes(
        typeFlag,
        headerPath,
        Number(parsedSize),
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
        const records = walkPaxRecords(payload);
        if (records.path !== undefined) paxPath = records.path;
        if (records.size !== undefined) {
          const n = Number(records.size);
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

      if (count >= DEB_PACKAGE_LIMIT_DEFAULTS.max_data_entries)
        throw artifactReaderLimitFailure(
          "deb.max_data_entries",
          DEB_PACKAGE_LIMIT_DEFAULTS.max_data_entries,
          "count",
          count + 1,
        );
      count += 1;

      const rawPath = paxPath ?? longname ?? headerPath;
      const effectiveSize = paxSize ?? storedSize;
      longname = undefined;
      paxPath = undefined;
      paxSize = undefined;

      if (rawPath === "." || rawPath === "./") continue;
      let normalizedPath: string;
      try {
        normalizedPath = normalizeArtifactPath(rawPath);
      } catch (cause: unknown) {
        if (cause instanceof ArtifactReaderFailure && cause.reason === "path")
          continue;
        throw cause;
      }
      const mode = parseTarNumber(header.subarray(100, 108));
      const kind = toEntryKind(
        typeFlag,
        isTarDirectoryHeader(typeFlag, rawPath),
      );
      const entry: ArtifactEntry = {
        path: normalizedPath,
        kind,
        declaredSize: effectiveSize,
        compressedSize: null,
        executable: mode !== null && (Number(mode) & 0o111) !== 0,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey: `deb:${normalizedPath}`,
      };
      entries.set(entry.adapterKey, {
        entry,
        bytes: kind === "file" ? payload : undefined,
      });
    }

    return entries;
  }
}
