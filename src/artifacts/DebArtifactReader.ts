import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import {
  ArNameTable,
  arInlineName,
  readArHeader,
  type ArName,
} from "../domain/arFormat.js";
import {
  DEFAULT_AR_READER_LIMITS,
  DEFAULT_TAR_READER_LIMITS,
  type ArReaderLimits,
  type TarReaderLimits,
} from "../domain/artifactReaderLimits.js";
import {
  DEB_AR_HEADER_BYTES,
  DEB_AR_MAGIC,
  debArMemberRole,
} from "../domain/deb/debPackage.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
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
import {
  debExpandedBytesLimitFailure,
  expandDebDataArchive,
} from "./debDataArchive.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";
import type {
  TarByteStream,
  TrailingCarrierBytes,
} from "./tar/TarByteStream.js";
import { walkTar, type TarMember } from "./tar/TarWalk.js";

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_EXPANDED_BYTES = 64 * 1024 * 1024;
const LABEL = "Debian package";

const hasArMagic = (bytes: Uint8Array): boolean =>
  bytes.length >= DEB_AR_MAGIC.length &&
  DEB_AR_MAGIC.every((byte, index) => bytes[index] === byte);

class BufferTarStream implements TarByteStream {
  #position = 0;

  constructor(
    private readonly buffer: Uint8Array,
    private readonly gzipTail?: {
      readonly offset: number;
      readonly bytes: Uint8Array;
    },
  ) {}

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

  async trailingCarrierNonZero(
    signal?: AbortSignal,
  ): Promise<TrailingCarrierBytes> {
    const tail = this.gzipTail;
    if (tail === undefined) return { offset: this.#position, nonZeroBytes: 0 };
    let nonZeroBytes = 0;
    for (
      let position = 0;
      position < tail.bytes.length;
      position += CHUNK_BYTES
    ) {
      if (position > 0 && position % (64 * CHUNK_BYTES) === 0)
        await setImmediate();
      assertArtifactReadActive(signal);
      for (const byte of tail.bytes.subarray(position, position + CHUNK_BYTES))
        if (byte !== 0) nonZeroBytes += 1;
    }
    return { offset: tail.offset, nonZeroBytes };
  }

  close(): void {
    this.#position = this.buffer.length;
  }
}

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

interface DebArMemberLocation {
  readonly name: string;
  readonly start: number;
  readonly size: number;
}

interface DebEntryRecord {
  readonly entry: ArtifactEntry;
  readonly member: TarMember;
}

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

  async #findDataMember(signal?: AbortSignal): Promise<{
    readonly name: string;
    readonly start: number;
    readonly bytes: Uint8Array;
    readonly limitations: readonly string[];
  }> {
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
    if (!hasArMagic(magic))
      throw malformedArtifact(
        "deb",
        "File does not begin with Debian ar magic.",
      );

    let offset = DEB_AR_MAGIC.length;
    let count = 0;
    let stringTable: ArNameTable | undefined;
    let selected: DebArMemberLocation | undefined;
    let additionalDataMembers = 0;
    let unresolvedNames = 0;
    const limitations: string[] = [];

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
      const header =
        selected === undefined
          ? await readExact(offset, DEB_AR_HEADER_BYTES)
          : await readPrefix(offset, DEB_AR_HEADER_BYTES);
      const parsed = readArHeader(header);
      if (!parsed.ok) {
        if (selected === undefined)
          throw malformedArtifact(
            "deb",
            `Invalid ar header (${parsed.error}).`,
          );
        limitations.push(
          `Invalid or truncated ar header at byte ${String(offset)}.`,
        );
        break;
      }

      const dataStart = offset + DEB_AR_HEADER_BYTES;
      const memberSize = parsed.value.size;
      if (memberSize > fileSize - dataStart) {
        if (selected === undefined)
          throw malformedArtifact(
            "deb",
            "ar member extends past the end of the file.",
          );
        limitations.push(`Truncated ar member at byte ${String(offset)}.`);
        break;
      }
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
      const location = await this.#resolveMemberLocation(
        parsed.value,
        dataStart,
        stringTable,
        readExact,
      );
      if (location === undefined) {
        if (headerName.kind === "gnu-reference") unresolvedNames += 1;
      } else if (debArMemberRole(location.name) === "data") {
        if (selected === undefined) selected = location;
        else additionalDataMembers += 1;
      }
    }
    if (selected === undefined)
      throw malformedArtifact(
        "deb",
        "Debian package has no data archive member.",
      );
    if (offset > fileSize)
      limitations.push("The final ar member is missing its alignment byte.");
    if (unresolvedNames > 0)
      limitations.push(
        `${String(unresolvedNames)} ar member name(s) could not be resolved.`,
      );
    if (additionalDataMembers > 0)
      limitations.push(
        `${String(additionalDataMembers)} additional data archive member(s) were not inventoried.`,
      );
    if (selected.size > this.#expandedBytesLimit)
      throw debExpandedBytesLimitFailure(
        this.#expandedBytesLimit,
        selected.size,
      );
    return {
      name: selected.name,
      start: selected.start,
      bytes: await readExact(selected.start, selected.size),
      limitations,
    };
  }

  async #resolveMemberLocation(
    header: { readonly name: ArName; readonly size: number },
    dataStart: number,
    stringTable: ArNameTable | undefined,
    readExact: (offset: number, length: number) => Promise<Buffer>,
  ): Promise<DebArMemberLocation | undefined> {
    if (header.name.kind === "bsd-inline") {
      const nameLength = header.name.length;
      if (nameLength > header.size)
        throw malformedArtifact("deb", "BSD ar long name length is invalid.");
      if (nameLength > this.#arLimits.name_bytes)
        throw artifactReaderLimitFailure(
          "artifact_limits.ar.name_bytes",
          this.#arLimits.name_bytes,
          "bytes",
          nameLength,
        );
      const raw = arInlineName(await readExact(dataStart, nameLength));
      const decoded = raw === null ? null : decodeUtf8PreservingBomOrNull(raw);
      if (decoded === null)
        throw malformedArtifact(
          "deb",
          "BSD ar name is not valid UTF-8 or contains an interior NUL.",
        );
      return {
        name: decoded,
        start: dataStart + nameLength,
        size: header.size - nameLength,
      };
    }
    const name = this.#resolveMemberName(header.name, stringTable);
    return name === undefined
      ? undefined
      : { name, start: dataStart, size: header.size };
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
      if (!resolved.ok) {
        if (resolved.error.kind === "limit")
          throw artifactReaderLimitFailure(
            "artifact_limits.ar.name_bytes",
            this.#arLimits.name_bytes,
            "bytes",
            resolved.error.required,
          );
        return undefined;
      }
      const decoded = decodeUtf8PreservingBomOrNull(resolved.value);
      return decoded === null || decoded.includes("\0")
        ? undefined
        : decoded.replace(/\/$/u, "");
    }
    return undefined;
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const dataMember = await this.#findDataMember(signal);
    const expanded = await expandDebDataArchive(
      dataMember.name,
      dataMember.bytes,
      this.#expandedBytesLimit,
      signal,
    );
    const consumed = expanded.gzipBytesConsumed;
    const stream = new BufferTarStream(
      expanded.bytes,
      consumed === undefined
        ? undefined
        : {
            offset: dataMember.start + consumed,
            bytes: dataMember.bytes.subarray(consumed),
          },
    );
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
      dataMember.limitations.length === 0 &&
      walk.endState === "end-marker" &&
      walk.trailingNonZeroBytes === 0 &&
      walk.omissions.length === 0;
    this.#tarBytes = expanded.bytes;
    this.#entries = entries;
    this.#omissions = [...walk.omissions];
    this.#coverage = {
      status: complete ? "complete" : "unknown",
      limitations: [...dataMember.limitations, ...walk.limitations],
    };
  }
}
