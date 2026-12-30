import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import { faissFlatMetadataSchema } from "../domain/formatMetadata/faissFlatMetadata.js";
import {
  FAISS_FLAT_HEADER_BYTES,
  parseFaissFlatIndex,
} from "../domain/faissFlatIndex.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  assertArtifactReadLength,
  artifactParseFailure,
  yieldArtifactRead,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

export const FAISS_FLAT_LIMITATION =
  "FAISS inspection reports the declared flat index layout. It does not decode vectors or infer normalization, the embedding model or document provenance.";

export class FaissFlatArtifactReader extends RootObservationArtifactReader {
  readonly format = "faiss-flat" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "FAISS flat index", admitted);
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    options?.onCoverage?.({
      status: "complete",
      limitations: [...this.limitations],
    });
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.source.read(signal);
    const assertActive = (): void => this.assertOpen(signal);
    const length = Math.min(initial.size, FAISS_FLAT_HEADER_BYTES);
    const bytes = await readFileHandleRange(handle, 0, length, assertActive);
    await this.source.read(signal);
    assertArtifactReadLength(
      "FAISS flat index header",
      0,
      length,
      bytes.length,
    );

    let layout;
    try {
      layout = parseFaissFlatIndex(bytes, initial.size);
    } catch (error) {
      throw artifactParseFailure(error, signal);
    }
    this.publishObservation(
      faissFlatMetadataSchema.parse({
        kind: "faiss-flat",
        tag: layout.tag,
        index_type: layout.indexType,
        dimensions: layout.dimensions,
        vector_count: layout.vectorCount,
        is_trained: layout.isTrained,
        metric: layout.metric,
        metric_type: layout.metricType,
        float_count: layout.elementCount,
        payload_offset: layout.payload.offset,
        payload_bytes: layout.payload.byteLength,
      }) satisfies ArtifactFormatMetadata,
      [FAISS_FLAT_LIMITATION],
    );
  }
}
