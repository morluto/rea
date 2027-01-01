import { AUDIT_LOG_FILE_PARAMETER } from "../domain/artifactReaderLimits.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type {
  AuditLogDecodeFailure,
  AuditLogDecoder,
} from "../domain/linux/auditLogLines.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  type ArtifactReaderFailure,
  artifactReaderLimitFailure,
  readArtifactFileChunks,
  malformedArtifactFor,
  truncatedArtifactFor,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
  yieldArtifactRead,
} from "../resources/index.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

type AuditLogFormat = keyof typeof AUDIT_LOG_FILE_PARAMETER;

interface AuditLogInventory<Format extends AuditLogFormat> {
  readonly metadata: { readonly kind: Format };
  readonly limitations: readonly string[];
}

interface AuditLogDecoding<Format extends AuditLogFormat> {
  readonly label: string;
  readonly fileBytes: number;
  readonly schema: {
    parse(metadata: unknown): Extract<ArtifactFormatMetadata, { kind: Format }>;
  };
  createDecoder(): AuditLogDecoder<AuditLogInventory<Format>>;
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
    if (initial.size > this.#decoding.fileBytes)
      throw artifactReaderLimitFailure(
        AUDIT_LOG_FILE_PARAMETER[this.format],
        this.#decoding.fileBytes,
        "bytes",
        initial.size,
        "file-size",
      );
    const decoder = this.#decoding.createDecoder();
    if (initial.size > 0)
      for await (const chunk of readArtifactFileChunks(
        handle,
        { end: initial.size - 1, signal },
        () => `${this.#decoding.label} read cancelled`,
      ) as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
        decoder.write(chunk);
      }
    const image = decoder.finish();
    if (!image.ok) {
      await this.source.read(signal);
      throw this.#failure(image.error);
    }
    return image.value;
  }

  #failure(failure: AuditLogDecodeFailure): ArtifactReaderFailure {
    return failure.kind === "truncated"
      ? truncatedArtifactFor(this.format, this.#decoding.label)(failure.message)
      : malformedArtifactFor(
          this.format,
          this.#decoding.label,
        )(failure.message);
  }
}
