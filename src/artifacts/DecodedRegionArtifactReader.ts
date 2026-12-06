import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { ArtifactContainerIntegrityPair } from "../domain/artifactIntegrity.js";
import type { Result } from "../domain/result.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../domain/firmware/regionDecoder.js";
import {
  ArtifactReaderFailure,
  readArtifactFileChunks,
  artifactReaderLimitFailure,
  malformedArtifact,
  truncatedArtifact,
  unsupportedArtifact,
  copyArtifactEntry,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  assertArtifactReadActive,
  ArtifactFileSource,
} from "../resources/index.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

/** One extractable region: its inventory facts and the decoded bytes behind them. */
export interface DecodedRegion {
  readonly path: string;
  /** The file offset of the bytes when they are one contiguous file range. */
  readonly byteOffset: number | null;
  /** Explicit declared byte size when different from retained `bytes.length` (e.g. opaque encrypted entries). */
  readonly declaredSize?: number;
  /** True when the format declares this entry encrypted; opening it is refused. */
  readonly encrypted?: boolean;
  /** Per-entry limitations recorded on the occurrence. */
  readonly limitations?: readonly string[];
  readonly formatMetadata: ArtifactFormatMetadata;
  readonly bytes: Uint8Array;
}

/** What one format's decoder established about the whole file. */
export interface DecodedRegions {
  readonly metadata: ArtifactFormatMetadata;
  readonly regions: readonly DecodedRegion[];
  /** What the decoder examined, including complete coverage. */
  readonly coverage: ArtifactReaderTraversal;
  readonly containerIntegrity?: ArtifactContainerIntegrityPair;
}

/** How one firmware format turns admitted file bytes into regions. */
export interface RegionDecoding<Image> {
  readonly label: string;
  readonly keyPrefix: string;
  createDecoder(
    fileBytes: number,
  ): Result<RegionDecoder<Image>, RegionDecodeFailure>;
  describe(image: Image): DecodedRegions;
  /**
   * Map a limit refusal onto a typed fixed allowance. When this is absent,
   * or returns undefined, the reader reports a generic fixed-limit failure.
   */
  limitFailure?(
    failure: RegionDecodeFailure,
  ): ArtifactReaderFailure | undefined;
}

const addressText = (address: number): string =>
  `0x${address.toString(16).padStart(8, "0")}`;

/** The shared region file name: inclusive start and end as eight hex digits. */
export const regionFileName = (start: number, end: number): string =>
  `${addressText(start)}-${addressText(end)}.bin`;

/**
 * Decode a whole firmware file once, retain its region bytes for the reader's
 * lifetime, and serve each region as an inventory entry.
 */
export class DecodedRegionArtifactReader<Image> implements ArtifactReader {
  readonly #scope = new ArtifactResourceScope();
  #regions = new Map<
    string,
    { readonly entry: ArtifactEntry; readonly bytes: Uint8Array }
  >();
  readonly #streams = new Set<Readable>();
  readonly #source: ArtifactFileSource;
  readonly #decoding: RegionDecoding<Image>;
  readonly #preparation = new ArtifactPreparation();
  /** Whole-file facts only; the region map is the sole owner of region bytes. */
  #described: Omit<DecodedRegions, "regions"> | undefined;
  #closing = false;

  constructor(
    path: string,
    readonly format:
      | "intel-hex"
      | "srec"
      | "uf2"
      | "dfuse"
      | "bflt"
      | "mega-drive-rom"
      | "swf"
      | "fpga-bitstream",
    decoding: RegionDecoding<Image>,
    admitted?: StableRegularFileDescriptor,
  ) {
    this.#decoding = decoding;
    this.#source = new ArtifactFileSource(path, decoding.label, admitted);
  }

  formatMetadata(): ArtifactFormatMetadata | undefined {
    const metadata = this.#described?.metadata;
    return metadata === undefined ? undefined : { ...metadata };
  }

  containerIntegrity(): ArtifactContainerIntegrityPair | undefined {
    const integrity = this.#described?.containerIntegrity;
    return integrity === undefined ? undefined : { ...integrity };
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
    const coverage = this.#described?.coverage;
    if (coverage !== undefined)
      options?.onCoverage?.({
        ...coverage,
        limitations: [...coverage.limitations],
      });
    let index = 0;
    for (const { entry } of this.#regions.values()) {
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
      const region = this.#regions.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        region?.entry,
        `${this.#decoding.label} entry does not match its owning inventory`,
      );
      // Decoded bytes are retained, so only the carrier identity is rechecked.
      await this.#source.read(signal);
      this.#assertOpen(signal);
      if (region.entry.encrypted)
        throw new ArtifactReaderFailure(
          "unavailable",
          `Encrypted ${this.#decoding.label} member is unsupported: ${region.entry.path}`,
        );
      const output = Readable.from(this.#regionChunks(region.bytes, signal), {
        objectMode: false,
      });
      const onAbort = (): void => {
        output.destroy(
          new ArtifactReaderFailure(
            "cancelled",
            `${this.#decoding.label} region read cancelled`,
            { cause: signal?.reason },
          ),
        );
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      output.once("close", () => signal?.removeEventListener("abort", onAbort));
      output.on("error", () => undefined);
      this.#streams.add(output);
      output.once("close", () => this.#streams.delete(output));
      // Draining the scope must wait for the readable side, including an
      // abandoned consumer and an in-flight asynchronous chunk producer.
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
                  `${this.#decoding.label} stream ownership failed`,
                  { cause },
                ),
          ),
        );
      return output;
    });
  }

  async *#regionChunks(
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): AsyncIterable<Buffer> {
    // Keep cached bytes isolated from consumers without copying a whole
    // region for every open. Match descriptor reads' 64 KiB chunk size.
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      await setImmediate();
      this.#assertOpen(signal);
      yield Buffer.from(bytes.subarray(offset, offset + 64 * 1024));
    }
    // A decoded snapshot was admitted before opening, but successful stream
    // completion still attests to the same carrier after asynchronous delivery.
    await this.#source.read(signal);
    this.#assertOpen(signal);
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const stream of this.#streams)
      stream.destroy(
        new ArtifactReaderFailure(
          "unavailable",
          `${this.#decoding.label} reader closed`,
        ),
      );
    await this.#scope.close();
    await this.#source.close();
    this.#regions.clear();
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        `${this.#decoding.label} reader is closed`,
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const described = this.#decoding.describe(await this.#decode(signal));
    const regions = new Map<
      string,
      { readonly entry: ArtifactEntry; readonly bytes: Uint8Array }
    >();
    let index = 0;
    for (const region of described.regions) {
      if (index % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const entry = {
        path: region.path,
        kind: "file" as const,
        declaredSize: region.declaredSize ?? region.bytes.length,
        compressedSize: null,
        executable: false,
        encrypted: region.encrypted ?? false,
        byteOffset: region.byteOffset,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [...(region.limitations ?? [])],
        adapterKey: `${this.#decoding.keyPrefix}:${String(index)}`,
        formatMetadata: region.formatMetadata,
      } satisfies ArtifactEntry;
      regions.set(entry.adapterKey, { entry, bytes: region.bytes });
      index += 1;
    }
    const { regions: _regions, ...facts } = described;
    await this.#source.read(signal);
    this.#assertOpen(signal);
    this.#regions = regions;
    this.#described = facts;
  }

  async #decode(signal?: AbortSignal): Promise<Image> {
    const { handle, initial } = await this.#source.read(signal);
    const decoder = this.#decoding.createDecoder(initial.size);
    if (!decoder.ok) throw this.#failure(decoder.error);
    // Reading only the admitted extent keeps decoded bytes within the arena.
    if (initial.size > 0)
      for await (const chunk of readArtifactFileChunks(
        handle,
        { end: initial.size - 1, signal },
        () => `${this.#decoding.label} read cancelled`,
      ) as AsyncIterable<Buffer>) {
        this.#assertOpen(signal);
        const written = decoder.value.write(chunk);
        if (!written.ok) throw this.#failure(written.error);
      }
    const image = decoder.value.finish();
    if (!image.ok) throw this.#failure(image.error);
    return image.value;
  }

  /** Each decoder failure kind keeps its own typed reader failure. */
  #failure(failure: RegionDecodeFailure): ArtifactReaderFailure {
    const label = this.#decoding.label;
    switch (failure.kind) {
      case "malformed":
        return malformedArtifact(
          this.format,
          `${label} is malformed: ${failure.message}`,
        );
      case "truncated":
        return truncatedArtifact(
          this.format,
          `${label} is truncated: ${failure.message}`,
          failure.extent ?? {},
        );
      case "unsupported":
        return unsupportedArtifact(
          this.format,
          `${label} is not supported: ${failure.message}`,
        );
      case "limit": {
        const admission = failure.readerLimit;
        if (admission !== undefined)
          return artifactReaderLimitFailure(
            admission.parameter,
            admission.effective,
            admission.unit,
            admission.required,
            failure.boundary,
          );
        const mapped = this.#decoding.limitFailure?.(failure);
        if (mapped !== undefined) return mapped;
        return new ArtifactReaderFailure(
          "limit",
          `${label} exceeds a fixed limit: ${failure.message}`,
          failure.boundary === undefined ? {} : { boundary: failure.boundary },
        );
      }
    }
  }
}
