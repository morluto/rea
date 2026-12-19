import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type {
  RegionDecodeFailure,
  RegionDecoder,
} from "../domain/firmware/regionDecoder.js";
import type { Result } from "../domain/result.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  readArtifactFileChunks,
  artifactFixedLimitFailure,
  type ArtifactFixedLimit,
  malformedArtifactFor,
  truncatedArtifactFor,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
  yieldArtifactRead,
} from "../resources/index.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

type AuditLogFormat = "auditd-log" | "kubernetes-audit-log";

interface AuditLogInventory<Format extends AuditLogFormat> {
  readonly metadata: { readonly kind: Format };
  readonly limitations: readonly string[];
}

interface AuditLogDecoding<Format extends AuditLogFormat> {
  readonly label: string;
  readonly fixedAllowance: ArtifactFixedLimit;
  readonly schema: {
    parse(metadata: unknown): Extract<ArtifactFormatMetadata, { kind: Format }>;
  };
  createDecoder(
    fileBytes: number,
  ): Result<RegionDecoder<AuditLogInventory<Format>>, RegionDecodeFailure>;
}

export abstract class AuditLogArtifactReader<
  Format extends AuditLogFormat,
> extends RootObservationArtifactReader {
  readonly format: Format;
  readonly #decoding: AuditLogDecoding<Format>;

  protected constructor(
    format: Format,
    path: string,
    admitted: StableRegularFileDescriptor | undefined,
    decoding: AuditLogDecoding<Format>,
  ) {
    super(path, decoding.label, admitted);
    this.format = format;
    this.#decoding = decoding;
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    const coverage =
      this.limitations.length === 0
        ? { status: "complete" as const, limitations: [] }
        : { status: "unknown" as const, limitations: [...this.limitations] };
    options?.onCoverage?.(coverage);
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const image = await this.#decode(signal);
    const metadata = this.#decoding.schema.parse(image.metadata);
    await this.source.read(signal);
    this.publishObservation(metadata, image.limitations);
  }

  async #decode(signal?: AbortSignal): Promise<AuditLogInventory<Format>> {
    const { handle, initial } = await this.source.read(signal);
    const decoder = this.#decoding.createDecoder(initial.size);
    if (!decoder.ok) throw this.#failure(decoder.error);
    if (initial.size > 0)
      for await (const chunk of readArtifactFileChunks(
        handle,
        { end: initial.size - 1, signal },
        () => `${this.#decoding.label} read cancelled`,
      ) as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
        const written = decoder.value.write(chunk);
        if (!written.ok) throw await this.#stableFailure(written.error, signal);
      }
    const image = decoder.value.finish();
    if (!image.ok) throw await this.#stableFailure(image.error, signal);
    return image.value;
  }

  async #stableFailure(
    failure: RegionDecodeFailure,
    signal: AbortSignal | undefined,
  ): Promise<ArtifactReaderFailure> {
    await this.source.read(signal);
    return this.#failure(failure);
  }

  #failure(failure: RegionDecodeFailure): ArtifactReaderFailure {
    if (failure.kind === "truncated")
      return truncatedArtifactFor(this.format, this.#decoding.label)(
        failure.message,
        failure.extent ?? {},
      );
    if (failure.kind === "limit")
      return artifactFixedLimitFailure(
        { ...this.#decoding.fixedAllowance },
        `${this.#decoding.label} exceeds a fixed limit: ${failure.message}`,
        failure.boundary ?? "capacity",
      );
    return failure.kind === "malformed"
      ? malformedArtifactFor(this.format, this.#decoding.label)(failure.message)
      : new ArtifactReaderFailure(
          "limit",
          `${this.#decoding.label} exceeds a fixed limit: ${failure.message}`,
          failure.boundary === undefined ? {} : { boundary: failure.boundary },
        );
  }
}
