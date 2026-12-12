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
  malformedArtifact,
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

/** Audit records describe their source. Only the root occurrence has metadata. */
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
    // The log declares no members, so the root occurrence is the whole
    // inventory; the coverage callback reports what the parse did not establish.
    const coverage =
      this.limitations.length === 0
        ? { status: "complete" as const, limitations: [] }
        : { status: "unknown" as const, limitations: [...this.limitations] };
    options?.onCoverage?.(coverage);
    // onCoverage may abort the supplied signal; cancellation queued during the
    // await must resolve as cancelled rather than as a completed traversal.
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const image = await this.#decode(signal);
    const metadata = this.#decoding.schema.parse(image.metadata);
    // The final read re-verifies the source; publishing the inventory before it
    // succeeds would leave `formatMetadata()` returning facts whose source
    // identity was never confirmed.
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
        // The scanner joins records line by line and keeps only aggregate
        // facts, so each chunk's work is bounded and cancellation is never
        // blocked on a whole-file buffer.
        const written = decoder.value.write(chunk);
        if (!written.ok) throw await this.#stableFailure(written.error, signal);
      }
    const image = decoder.value.finish();
    if (!image.ok) throw await this.#stableFailure(image.error, signal);
    return image.value;
  }

  /**
   * A decoder failure blames the bytes only once the source is shown to be
   * unchanged; a source that shrank or was replaced reports that instead, so an
   * analyst does not read "malformed" for a file that changed mid-read.
   */
  async #stableFailure(
    failure: RegionDecodeFailure,
    signal: AbortSignal | undefined,
  ): Promise<ArtifactReaderFailure> {
    await this.source.read(signal);
    return this.#failure(failure);
  }

  #failure(failure: RegionDecodeFailure): ArtifactReaderFailure {
    if (failure.kind === "limit")
      return artifactFixedLimitFailure(
        { ...this.#decoding.fixedAllowance },
        `${this.#decoding.label} exceeds a fixed limit: ${failure.message}`,
        failure.boundary ?? "capacity",
      );
    return failure.kind === "malformed"
      ? malformedArtifact(
          this.format,
          `${this.#decoding.label} is malformed: ${failure.message}`,
        )
      : new ArtifactReaderFailure(
          "limit",
          `${this.#decoding.label} exceeds a fixed limit: ${failure.message}`,
          failure.boundary === undefined ? {} : { boundary: failure.boundary },
        );
  }
}
