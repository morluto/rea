import { readerCoverageFromLimitations } from "./ArtifactTraversalObservation.js";

import { systemdJournalMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import type { RegionDecodeFailure } from "../domain/firmware/regionDecoder.js";
import {
  createJournalDecoder,
  hasSystemdJournalHeader,
  type JournalInventory,
} from "../domain/linux/systemdJournal.js";
import {
  ArtifactReaderFailure,
  readArtifactFileChunks,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
  artifactParseFailure,
} from "../resources/index.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

export class SystemdJournalArtifactReader extends RootObservationArtifactReader {
  readonly format = "systemd-journal" as const;
  readonly #objectHeaderStart: number;
  readonly #pageSha256: string | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    options: {
      readonly objectHeaderStart?: number;
      readonly pageSha256?: string;
    } = {},
  ) {
    super(path, "systemd journal file", admitted, "systemd journal");
    this.#objectHeaderStart = options.objectHeaderStart ?? 0;
    this.#pageSha256 = options.pageSha256;
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    options?.onCoverage?.(readerCoverageFromLimitations(this.limitations));
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const image = await this.#decode(signal);
    await this.source.read(signal);
    this.publishObservation(
      systemdJournalMetadataSchema.parse(image.metadata),
      image.limitations,
    );
  }

  async #decode(signal?: AbortSignal): Promise<JournalInventory> {
    const { handle, initial } = await this.source.read(signal);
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
      await this.source.read(signal);
      return this.#failure(
        cause,
        hasSystemdJournalHeader(prefix.subarray(0, prefixBytes)),
      );
    };
    if (this.#pageSha256 !== undefined) {
      await this.source.bindSha256(this.#pageSha256, signal, write);
    } else if (initial.size > 0) {
      for await (const chunk of readArtifactFileChunks(
        handle,
        { end: initial.size - 1, signal },
        () => "systemd journal read cancelled",
      ) as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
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
    const cause =
      failure.kind === "unsupported"
        ? unsupportedInput("systemd-journal", failure.message, {
            undecodedContent: true,
          })
        : signatureSeen
          ? truncatedInput("systemd-journal", failure.message, {
              ...(failure.kind === "truncated"
                ? { offset: 0, field: "header" }
                : {}),
              ...(failure.extent === undefined
                ? {}
                : { extent: failure.extent }),
            })
          : malformedInput("systemd-journal", failure.message);
    const mapped = artifactParseFailure(cause, undefined);
    if (mapped instanceof ArtifactReaderFailure) return mapped;
    throw mapped;
  }
}
