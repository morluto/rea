import { addAbortListener } from "node:events";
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
  malformedArtifactFor,
  truncatedArtifactFor,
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

export interface DecodedRegion {
  readonly path: string;
  readonly byteOffset: number | null;
  readonly formatMetadata: ArtifactFormatMetadata;
  readonly bytes: Uint8Array;
}

export interface DecodedRegions {
  readonly metadata: ArtifactFormatMetadata;
  readonly regions: readonly DecodedRegion[];
  readonly coverage: ArtifactReaderTraversal;
  readonly containerIntegrity?: readonly ArtifactContainerIntegrityPair[];
}

interface ArtifactRegionDecoder<Image> {
  write: RegionDecoder<Image>["write"];
  finish(
    signal?: AbortSignal,
  ):
    | Result<Image, RegionDecodeFailure>
    | Promise<Result<Image, RegionDecodeFailure>>;
}

export interface RegionDecoding<Image> {
  readonly label: string;
  readonly keyPrefix: string;
  createDecoder(
    fileBytes: number,
  ): Result<ArtifactRegionDecoder<Image>, RegionDecodeFailure>;
  describe(image: Image): DecodedRegions;
  limitFailure?(
    failure: RegionDecodeFailure,
  ): ArtifactReaderFailure | undefined;
}

const addressText = (address: number): string =>
  `0x${address.toString(16).padStart(8, "0")}`;

export const regionFileName = (start: number, end: number): string =>
  `${addressText(start)}-${addressText(end)}.bin`;

export class DecodedRegionArtifactReader<Image> implements ArtifactReader {
  readonly #scope = new ArtifactResourceScope();
  #regions = new Map<
    string,
    { readonly entry: ArtifactEntry; readonly bytes: Uint8Array }
  >();
  readonly #streams = new Set<Readable>();
  readonly #source: ArtifactFileSource;
  readonly #decoding: RegionDecoding<Image>;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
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
      | "swf",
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

  containerIntegrity(): readonly ArtifactContainerIntegrityPair[] | undefined {
    const integrity = this.#described?.containerIntegrity;
    return integrity === undefined
      ? undefined
      : integrity.map((pair) => ({ ...pair }));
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
      await this.#source.read(signal);
      this.#assertOpen(signal);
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
      const subscription = signal && addAbortListener(signal, onAbort);
      output.once("close", () => subscription?.[Symbol.dispose]());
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
    for (let offset = 0; offset < bytes.length; offset += 64 * 1024) {
      await setImmediate();
      this.#assertOpen(signal);
      yield Buffer.from(bytes.subarray(offset, offset + 64 * 1024));
    }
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
        declaredSize: region.bytes.length,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: region.byteOffset,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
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
    const image = await decoder.value.finish(signal);
    this.#assertOpen(signal);
    if (!image.ok) throw this.#failure(image.error);
    return image.value;
  }

  #failure(failure: RegionDecodeFailure): ArtifactReaderFailure {
    const label = this.#decoding.label;
    switch (failure.kind) {
      case "malformed":
        return malformedArtifactFor(this.format, label)(
          failure.message,
          failure.offset === undefined ? undefined : { offset: failure.offset },
        );
      case "truncated":
        return truncatedArtifactFor(this.format, label)(
          failure.message,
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
