import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import { prefetchMetadataSchema } from "../domain/formatMetadata/androidAndSystemMetadata.js";
import {
  PREFETCH_HEADER_READ_BYTES,
  parsePrefetchHeader,
} from "../domain/windows/prefetchFormat.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  artifactParseFailure,
  yieldArtifactRead,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

/** Windows Prefetch file whose header facts become the root occurrence. */
export class WindowsPrefetchArtifactReader extends RootObservationArtifactReader {
  readonly format = "windows-prefetch" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Windows Prefetch", admitted);
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    // The header is the root observation; parse limitations qualify the root
    // facts without making member enumeration incomplete because there are no
    // members to enumerate.
    options?.onCoverage?.({
      status: "complete",
      limitations: [...this.limitations],
    });
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.source.read(signal);
    const assertActive = (): void => this.assertOpen(signal);
    const length = Math.min(initial.size, PREFETCH_HEADER_READ_BYTES);
    const bytes = await readFileHandleRange(handle, 0, length, assertActive);
    // Verify the source before classifying the bytes. A source that changed
    // during the read takes precedence over the recorded format facts.
    await this.source.read(signal);
    if (bytes.length !== length)
      throw new ArtifactReaderFailure(
        "integrity",
        `Windows Prefetch header read ended at ${String(bytes.length)} of ${String(length)} bytes`,
        { integrityCheck: "read-coverage" },
      );
    const parsed = parsePrefetchHeader(bytes, initial.size);
    if (!parsed.ok) throw artifactParseFailure(parsed.error, signal);
    const metadata = parsed.value;
    this.publishObservation(
      prefetchMetadataSchema.parse({
        kind: "windows-prefetch",
        version: metadata.version,
        file_bytes: metadata.fileBytes,
        declared_file_bytes: metadata.declaredFileBytes,
        executable_name: metadata.executableName,
        executable_path_hash: metadata.executablePathHash,
        run_count: metadata.runCount,
        run_time_slots: metadata.runTimeSlots,
      }) satisfies ArtifactFormatMetadata,
      metadata.limitations,
    );
  }
}
