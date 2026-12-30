import type { Readable } from "node:stream";

import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  locateSquirrelSetupPayload,
  type SquirrelSetupPayload,
} from "../domain/squirrel/squirrelSetupPayload.js";
import type { CoverageStatus } from "../domain/coverage.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { BinaryFormatFailure } from "../domain/binaryContainer.js";
import {
  abortIfNeeded,
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  unsupportedArtifact,
  ZipArtifactReader,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactTraversalOptions,
} from "../resources/index.js";

const HEADER_PREFIX_BYTES = 4096;

export interface SquirrelSetupBundle {
  readonly payload: SquirrelSetupPayload;
  readonly coverage: CoverageStatus;
  readonly limitations: readonly string[];
}

export interface SquirrelSetupAdmission {
  readonly kind: "squirrel-setup";
  readonly source: StableRegularFileDescriptor;
  readonly bundle: SquirrelSetupBundle;
}

export const locateSquirrelSetupBundle = async (
  read: (offset: number, length: number) => Promise<Buffer>,
  prefix: Buffer,
  size: number,
): Promise<SquirrelSetupBundle | undefined> => {
  try {
    const { payload, coverage, limitations } = await locateSquirrelSetupPayload(
      { size, prefix, readRange: read },
    );
    return payload?.location === "resource"
      ? { payload, coverage, limitations }
      : undefined;
  } catch (cause: unknown) {
    if (
      cause instanceof ParseFailureError ||
      cause instanceof BinaryFormatFailure
    )
      return undefined;
    throw cause;
  }
};

export const probeSquirrelSetupBundle = async (
  source: StableRegularFileDescriptor,
  signal?: AbortSignal,
): Promise<SquirrelSetupBundle | undefined> => {
  const read = (offset: number, length: number) =>
    readFileHandleRange(source.handle, offset, length, () =>
      abortIfNeeded(signal),
    );
  return locateSquirrelSetupBundle(
    read,
    await read(0, Math.min(HEADER_PREFIX_BYTES, source.initial.size)),
    source.initial.size,
  );
};

interface OpenedSquirrelSetup {
  readonly zip: ZipArtifactReader;
  readonly bundle: SquirrelSetupBundle;
}

export class SquirrelSetupArtifactReader implements ArtifactReader {
  readonly format = "squirrel-setup" as const;
  readonly #source: ArtifactFileSource;
  readonly #scope = new ArtifactResourceScope();
  #bundle: SquirrelSetupBundle | undefined;
  #zip: Promise<OpenedSquirrelSetup> | undefined;
  #opened: ZipArtifactReader | undefined;

  constructor(
    private readonly path: string,
    admitted?: StableRegularFileDescriptor | SquirrelSetupAdmission,
    private readonly expandedBytes?: number,
    private readonly memberCount?: number,
  ) {
    if (admitted !== undefined && "kind" in admitted) {
      this.#bundle = admitted.bundle;
      this.#source = new ArtifactFileSource(
        path,
        "Squirrel Setup",
        admitted.source,
      );
    } else
      this.#source = new ArtifactFileSource(path, "Squirrel Setup", admitted);
  }

  #reader(signal?: AbortSignal): Promise<OpenedSquirrelSetup> {
    this.#zip ??= this.#scope.run(async () => {
      const source = await this.#source.read(signal);
      const bundle =
        this.#bundle ?? (await probeSquirrelSetupBundle(source, signal));
      if (bundle === undefined)
        throw unsupportedArtifact(
          "squirrel-setup",
          "Selected file has no Squirrel DATA/131 bundle resource",
        );
      this.#bundle = bundle;
      const zip = new ZipArtifactReader(this.path, "squirrel-setup", {
        admitted: source,
        region: { offset: bundle.payload.offset, bytes: bundle.payload.bytes },
        expandedBytes: this.expandedBytes,
        memberCount: this.memberCount,
        memberNames: "recorded",
      });
      this.#opened = zip;
      return { zip, bundle };
    });
    this.#zip.catch(() => {
      this.#zip = undefined;
    });
    return this.#zip;
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const { zip, bundle } = await this.#reader(signal);
    yield* zip.entries(signal, {
      ...options,
      onCoverage: (listing) =>
        options?.onCoverage?.({
          ...listing,
          status: bundle.coverage === "complete" ? listing.status : "unknown",
          limitations: [...bundle.limitations, ...listing.limitations],
        }),
    });
  }

  open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    const zip = this.#opened;
    if (zip === undefined)
      return Promise.reject(
        new ArtifactReaderFailure(
          "integrity",
          "Squirrel Setup entry does not belong to this reader's inventory",
          { integrityCheck: "foreign-entry" },
        ),
      );
    return zip.open(entry, signal);
  }

  provenance(): readonly [] {
    return [];
  }

  async close(): Promise<void> {
    const failures: unknown[] = [];
    const opened = await this.#zip?.catch(() => undefined);
    if (opened !== undefined)
      await opened.zip.close().catch((cause: unknown) => failures.push(cause));
    await this.#scope.close().catch((cause: unknown) => failures.push(cause));
    await this.#source.close().catch((cause: unknown) => failures.push(cause));
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1)
      throw new AggregateError(
        failures,
        "Squirrel Setup reader cleanup failed",
      );
  }
}
