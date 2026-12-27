import type { ByteSource } from "../domain/byteSource.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { createInflate } from "node:zlib";

import {
  DEFAULT_JIMAGE_READER_LIMITS,
  type JimageReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { BinaryReader } from "../domain/binaryContainer.js";
import { ellipsisExcerpt } from "../domain/excerpt.js";
import type { JimageMetadata } from "../domain/formatMetadata/packageAndGameMetadata.js";
import { JIMAGE_TREE_ROOT_NAMES } from "../domain/jimageFormat.js";
import { unaccountedBytes } from "../domain/unaccountedBytes.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  assertArtifactReadActive,
  assertProducedEntry,
  copyArtifactEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { StoredArtifactExpansion } from "./artifactExpansionAdmission.js";
import {
  artifactFileByteSource,
  readExactArtifactSource,
} from "./ArtifactFileRange.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";
import {
  jimageFormatFailure,
  readJimageHeader,
  readJimageIndex,
  type JimageHeader,
  type JimageIndex,
  type JimageResource,
} from "./JimageStructures.js";
import { OwnedAsyncArtifactStreams } from "./OwnedAsyncArtifactStreams.js";

const FORMAT = "jimage";
const CHUNK_BYTES = 64 * 1024;
const COMPRESSED_HEADER_BYTES = 29;
const COMPRESSED_MAGIC = 0xcafefafa;
const MAX_SHOWN_NAME = 64;

interface JimageEntry {
  readonly entry: ArtifactEntry;
  readonly resource: JimageResource;
}

interface LoadedJimage {
  readonly header: JimageHeader;
  readonly index: JimageIndex;
}

export class JimageArtifactReader implements ArtifactReader {
  readonly format = FORMAT;
  readonly #scope = new ArtifactResourceScope();
  readonly #streams = new OwnedAsyncArtifactStreams(
    this.#scope,
    FORMAT,
    CHUNK_BYTES,
  );
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  readonly #entries = new Map<string, JimageEntry>();
  #loaded: LoadedJimage | undefined;
  #coverageLimitations: readonly string[] = [];
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: JimageReaderLimits = DEFAULT_JIMAGE_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    this.#source = new ArtifactFileSource(path, "jimage container", admitted);
  }

  formatMetadata(): JimageMetadata | undefined {
    if (this.#loaded === undefined) return undefined;
    const { header, index } = this.#loaded;
    return {
      kind: FORMAT,
      major_version: header.majorVersion,
      minor_version: header.minorVersion,
      byte_order: header.byteOrder,
      flags: header.flags,
      declared_resource_count: header.resourceCount,
      payload_entry_count: index.resources.length,
      tree_record_count: index.treeRecords,
      index_bytes: header.indexBytes,
      modules: [...index.modules],
    };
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
    let index = 0;
    for (const { entry } of this.#entries.values()) {
      if (index++ % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.#assertOpen(signal);
    options?.onCoverage?.(
      readerCoverageFromLimitations(this.#coverageLimitations),
    );
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const owned = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        owned?.entry,
        "jimage entry does not match its owning inventory",
      );
      const { resource } = owned;
      const { handle, initial } = await this.#source.read(signal);
      const encodedBytes = resource.compressed
        ? await this.#admitCompressedMember(
            artifactFileByteSource(handle, initial.size, signal),
            resource,
            signal,
          )
        : undefined;
      this.#assertOpen(signal);
      return this.#streams.open(signal, (active) => {
        const source = artifactFileByteSource(handle, initial.size, active);
        return encodedBytes === undefined
          ? this.#storedChunks(
              source,
              resource.offset,
              resource.storedSize,
              active,
            )
          : this.#inflatedChunks(source, resource, encodedBytes, active);
      });
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    this.#streams.close();
    await this.#scope.close();
    await this.#source.close();
    this.#entries.clear();
    this.#loaded = undefined;
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure("unavailable", "jimage reader is closed");
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.#source.read(signal);
    const source = artifactFileByteSource(handle, initial.size, signal);
    const header = await readJimageHeader(source, signal);
    const index = await readJimageIndex(source, header, {
      limits: this.limits,
      signal,
    });
    const expansion = new StoredArtifactExpansion();
    for (const { size } of index.resources) expansion.add(size);
    expansion.admit(initial.size, this.expandedBytes);
    const limitations = await this.#coverageOf(
      source,
      { header, index },
      signal,
    );
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#loaded = { header, index };
    this.#coverageLimitations = limitations;
    for (const [position, resource] of index.resources.entries()) {
      const adapterKey = `jimage-entry:${String(position)}`;
      this.#entries.set(adapterKey, {
        resource,
        entry: {
          path: resource.path,
          kind: "file",
          declaredSize: resource.size,
          compressedSize: resource.compressed ? resource.storedSize : null,
          executable: false,
          encrypted: false,
          byteOffset: resource.offset,
          byteLength: resource.storedSize,
          declaredIntegrity: null,
          unpacked: false,
          limitations: [],
          adapterKey,
        },
      });
    }
  }

  async #coverageOf(
    source: ByteSource,
    { header, index }: LoadedJimage,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    const limitations: string[] = [];
    const recorded = index.resources.length + index.treeRecords;
    if (recorded !== header.resourceCount)
      limitations.push(
        `The header declares ${String(header.resourceCount)} resource(s), but its table describes ${String(recorded)}.`,
      );
    if (index.unknownAttributes > 0)
      limitations.push(
        `${String(index.unknownAttributes)} resource(s) carry location attributes this jimage reader does not know; jimage ${String(header.majorVersion)}.${String(header.minorVersion)} may give them a meaning that is not reported.`,
      );
    const treeRootBytes = await this.#treeRootBytes(
      source,
      { header, index },
      signal,
    );
    const unaccounted = unaccountedBytes(
      header.indexBytes,
      source.size - treeRootBytes,
      index.extents,
    );
    if (unaccounted.firstOffset !== null)
      limitations.push(
        `${String(unaccounted.bytes)} byte(s) in ${String(unaccounted.ranges)} range(s), the first at offset ${String(unaccounted.firstOffset)}, lie outside the index and every resource and were not exposed as entries.`,
      );
    return limitations;
  }

  async #treeRootBytes(
    source: ByteSource,
    { header, index }: LoadedJimage,
    signal?: AbortSignal,
  ): Promise<number> {
    const length = JIMAGE_TREE_ROOT_NAMES.length * 4;
    if (
      index.treeRoot.length !== JIMAGE_TREE_ROOT_NAMES.length ||
      length > source.size - header.indexBytes
    )
      return 0;
    const tail = new BinaryReader(
      await readExactArtifactSource(
        FORMAT,
        source,
        source.size - length,
        length,
        source.size,
        signal,
      ),
      header.byteOrder === "little",
      FORMAT,
    );
    return index.treeRoot.every(
      (location, child) => tail.u32(child * 4) === location,
    )
      ? length
      : 0;
  }

  async #admitCompressedMember(
    source: ByteSource,
    resource: JimageResource,
    signal?: AbortSignal,
  ): Promise<number> {
    const { header, index } = this.#loaded!;
    if (resource.storedSize < COMPRESSED_HEADER_BYTES)
      throw jimageFormatFailure(
        `compressed resource ${resource.path} is too short for its header`,
      );
    const reader = new BinaryReader(
      await readExactArtifactSource(
        FORMAT,
        source,
        resource.offset,
        COMPRESSED_HEADER_BYTES,
        resource.offset + resource.storedSize,
        signal,
      ),
      header.byteOrder === "little",
      FORMAT,
    );
    const encodedBytes = Number(reader.word(4, 64));
    if (
      reader.u32(0) !== COMPRESSED_MAGIC ||
      encodedBytes !== resource.storedSize - COMPRESSED_HEADER_BYTES
    )
      throw jimageFormatFailure(
        `compressed resource ${resource.path} has an inconsistent header`,
      );
    const decompressor = index.stringAt(reader.u32(20));
    const terminal = reader.u8(COMPRESSED_HEADER_BYTES - 1) === 1;
    const sizeMatches = reader.word(12, 64) === BigInt(resource.size);
    if (decompressor === "zip" && terminal && sizeMatches) return encodedBytes;
    const reason = !terminal
      ? "the compression stage is not marked as the final stage"
      : !sizeMatches
        ? "the declared output size differs from the resource size"
        : "REA does not support this decompressor";
    const limitation = `Resources stored with the jimage ${JSON.stringify(ellipsisExcerpt(decompressor, MAX_SHOWN_NAME))} decompressor were listed, but ${reason}. Their contents and digests are unknown.`;
    throw new ArtifactEntryContentUnavailable(
      `jimage resource ${resource.path} was not decoded`,
      limitation,
      { traversal: { status: "unknown", limitations: [limitation] } },
    );
  }

  async *#storedChunks(
    source: ByteSource,
    offset: number,
    length: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const end = offset + length;
    for (let position = offset; position < end;) {
      this.#assertOpen(signal);
      const chunk = await readExactArtifactSource(
        FORMAT,
        source,
        position,
        Math.min(CHUNK_BYTES, end - position),
        end,
        signal,
      );
      position += chunk.length;
      yield chunk;
    }
    await this.#source.read(signal);
  }

  async *#inflatedChunks(
    source: ByteSource,
    resource: JimageResource,
    encodedBytes: number,
    signal: AbortSignal,
  ): AsyncGenerator<Buffer> {
    const damaged = (cause?: unknown): ArtifactReaderFailure =>
      jimageFormatFailure(
        `compressed resource ${resource.path} does not decode to its declared ${String(resource.size)} bytes`,
        { cause },
      );
    const inflater = createInflate();
    let readFailure: { readonly cause: unknown } | undefined;
    const encoded = this.#storedChunks(
      source,
      resource.offset + COMPRESSED_HEADER_BYTES,
      encodedBytes,
      signal,
    );
    const pumping = pipeline(
      Readable.from(
        (async function* () {
          try {
            yield* encoded;
          } catch (cause: unknown) {
            readFailure = { cause };
            throw cause;
          }
        })(),
      ),
      inflater,
    );
    void pumping.catch(() => undefined);
    let delivered = 0;
    try {
      for await (const chunk of inflater) {
        this.#assertOpen(signal);
        delivered += (chunk as Buffer).length;
        if (delivered > resource.size) throw damaged();
        yield chunk as Buffer;
      }
      await pumping;
      if (delivered !== resource.size || inflater.bytesWritten !== encodedBytes)
        throw damaged();
    } catch (cause) {
      if (readFailure !== undefined) throw readFailure.cause;
      this.#assertOpen(signal);
      if (cause instanceof ArtifactReaderFailure) throw cause;
      throw damaged(cause);
    } finally {
      inflater.destroy();
      await pumping.catch(() => undefined);
    }
  }
}
