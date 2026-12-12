import type { Readable } from "node:stream";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  assertArtifactReadActive,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";

/** Owns file binding and metadata publication for formats without child members. */
export abstract class RootObservationArtifactReader implements ArtifactReader {
  abstract readonly format: ArtifactReader["format"];
  readonly #scope = new ArtifactResourceScope();
  readonly #source: ArtifactFileSource;
  readonly #label: string;
  readonly #closedLabel: string;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.prepareObservation(signal),
    (signal) => this.assertOpen(signal),
  );
  #metadata: ArtifactFormatMetadata | undefined;
  #limitations: readonly string[] = [];
  #closing = false;

  protected constructor(
    path: string,
    label: string,
    admitted: StableRegularFileDescriptor | undefined,
    closedLabel = label,
  ) {
    this.#source = new ArtifactFileSource(path, label, admitted);
    this.#label = label;
    this.#closedLabel = closedLabel;
  }

  protected get source(): ArtifactFileSource {
    return this.#source;
  }

  protected get limitations(): readonly string[] {
    return this.#limitations;
  }

  protected abstract prepareObservation(signal?: AbortSignal): Promise<void>;

  protected publishObservation(
    metadata: ArtifactFormatMetadata,
    limitations: readonly string[],
  ): void {
    this.#metadata = metadata;
    this.#limitations = limitations;
  }

  formatMetadata(): ArtifactFormatMetadata | undefined {
    return structuredClone(this.#metadata);
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.assertOpen(signal);
      await this.#source.bindSha256(expectedSha256, signal);
    });
  }

  abstract entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry>;

  protected prepareEntries(signal?: AbortSignal): Promise<void> {
    return this.#scope.run(async () => {
      this.assertOpen(signal);
      await this.#preparation.run(signal);
      this.assertOpen(signal);
      await this.#source.read(signal);
    });
  }

  async open(entry: ArtifactEntry, _signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      throw new ArtifactReaderFailure(
        "unavailable",
        `${this.#label} declares no member to open for ${entry.path}`,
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

  protected assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        `${this.#closedLabel} reader is closed`,
      );
  }
}
