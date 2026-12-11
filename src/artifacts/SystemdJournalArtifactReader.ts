import type { Readable } from "node:stream";

import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import { systemdJournalMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import type { RegionDecodeFailure } from "../domain/firmware/regionDecoder.js";
import {
  createJournalDecoder,
  hasSystemdJournalHeader,
  type JournalInventory,
} from "../domain/linux/systemdJournal.js";
import {
  ArtifactReaderFailure,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  assertArtifactReadActive,
  ArtifactFileSource,
  artifactParseFailure,
} from "../resources/index.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

/**
 * A journal file is its own content: entries and fields describe the source
 * system, not members inside the file, so header facts are attached to the
 * root occurrence.
 */
export class SystemdJournalArtifactReader implements ArtifactReader {
  readonly format = "systemd-journal" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation();
  #metadata: ArtifactFormatMetadata | undefined;
  #limitations: readonly string[] = [];
  #closing = false;
  /** First object header the inventory window retains. */
  readonly #objectHeaderStart: number;
  readonly #pageSha256: string | undefined;

  /**
   * `objectHeaderStart` selects the object-header window; a page of the
   * `format_record_headers` view reads from the page's offset.
   */
  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    options: {
      readonly objectHeaderStart?: number;
      readonly pageSha256?: string;
    } = {},
  ) {
    this.#source = new ArtifactFileSource(
      path,
      "systemd journal file",
      admitted,
    );
    this.#objectHeaderStart = options.objectHeaderStart ?? 0;
    this.#pageSha256 = options.pageSha256;
  }

  formatMetadata(): ArtifactFormatMetadata | undefined {
    return this.#metadata === undefined
      ? undefined
      : structuredClone(this.#metadata);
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
      this.#assertOpen(signal);
      await this.#source.read(signal);
    });
    // A journal declares no members, so the root occurrence is the whole
    // inventory; the coverage callback reports what its parse did not establish.
    options?.onCoverage?.(coverageOf(this.#limitations));
  }

  async open(entry: ArtifactEntry, _signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      throw new ArtifactReaderFailure(
        "unavailable",
        `systemd journal file declares no member to open for ${entry.path}`,
      );
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    await this.#scope.close();
    await this.#source.close();
    this.#metadata = undefined;
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        "systemd journal reader is closed",
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const image = await this.#decode(signal);
    await this.#source.read(signal);
    this.#metadata = systemdJournalMetadataSchema.parse(image.metadata);
    this.#limitations = image.limitations;
  }

  async #decode(signal?: AbortSignal): Promise<JournalInventory> {
    const { handle, initial } = await this.#source.read(signal);
    const decoder = createJournalDecoder(initial.size, this.#objectHeaderStart);
    const prefix = Buffer.alloc(8);
    let prefixBytes = 0;
    let failure = decoder.ok ? undefined : decoder.error;
    const write = (chunk: Buffer): void => {
      if (prefixBytes < prefix.length)
        prefixBytes += chunk.copy(
          prefix,
          prefixBytes,
          0,
          prefix.length - prefixBytes,
        );
      if (decoder.ok && failure === undefined) {
        const written = decoder.value.write(chunk);
        if (!written.ok) failure = written.error;
      }
    };
    const parserFailure = async (cause: RegionDecodeFailure) => {
      // A changing file must surface as an identity failure, not parse damage.
      await this.#source.read(signal);
      return this.#failure(
        cause,
        hasSystemdJournalHeader(prefix.subarray(0, prefixBytes)),
      );
    };
    if (this.#pageSha256 !== undefined) {
      // Compare the complete digest before exposing any rows or parse failure.
      await this.#source.bindSha256(this.#pageSha256, signal, write);
    } else if (initial.size > 0) {
      for await (const chunk of readFileHandleChunks(handle, {
        end: initial.size - 1,
        signal,
        cancellationFailure: (reason) =>
          new ArtifactReaderFailure(
            "cancelled",
            "systemd journal read cancelled",
            { cause: reason },
          ),
      }) as AsyncIterable<Buffer>) {
        this.#assertOpen(signal);
        write(chunk);
        if (failure !== undefined) throw await parserFailure(failure);
      }
    }
    if (!decoder.ok) throw await parserFailure(decoder.error);
    if (failure !== undefined) throw await parserFailure(failure);
    const image = decoder.value.finish();
    if (!image.ok) throw await parserFailure(image.error);
    return image.value;
  }

  #failure(
    failure: RegionDecodeFailure,
    signatureSeen: boolean,
  ): ArtifactReaderFailure {
    // A recognized journal with a short structure is truncated. An unknown
    // signature is malformed, and a known unsupported layout is unsupported.
    const cause =
      failure.kind === "unsupported"
        ? unsupportedInput("systemd-journal", failure.message, {
            undecodedContent: true,
          })
        : signatureSeen
          ? truncatedInput("systemd-journal", failure.message)
          : malformedInput("systemd-journal", failure.message);
    const mapped = artifactParseFailure(cause, undefined);
    if (mapped instanceof ArtifactReaderFailure) return mapped;
    throw mapped;
  }
}

const coverageOf = (limitations: readonly string[]): ArtifactReaderTraversal =>
  limitations.length === 0
    ? { status: "complete", limitations: [] }
    : { status: "unknown", limitations };
