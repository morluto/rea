import type { Readable } from "node:stream";

import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import {
  locateSquirrelSetupPayload,
  type SquirrelSetupPayload,
} from "../domain/squirrel/squirrelSetupPayload.js";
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

/** Bytes of PE header the payload locator reads before any range read. */
const HEADER_PREFIX_BYTES = 4096;

/** The resource bundle classification located, with the descriptor it read. */
export interface SquirrelSetupAdmission {
  readonly kind: "squirrel-setup";
  readonly source: StableRegularFileDescriptor;
  readonly payload: SquirrelSetupPayload;
}

/**
 * Locate the DATA/131 bundle Squirrel's Setup stub carries. A Setup.exe is
 * claimed only from that resource: a ZIP-led overlay alone leaves the image
 * an executable. A PE this probe cannot read stays an executable too; its own
 * analysis reports the damage, so only the Setup claim is withdrawn.
 */
export const locateSquirrelSetupBundle = async (
  read: (offset: number, length: number) => Promise<Buffer>,
  prefix: Buffer,
  size: number,
): Promise<SquirrelSetupPayload | undefined> => {
  try {
    const located = await locateSquirrelSetupPayload({
      size,
      prefix,
      readRange: read,
    });
    return located.payload?.location === "resource"
      ? located.payload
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

/** Probe one open regular file for a Squirrel Setup bundle. */
export const probeSquirrelSetupBundle = async (
  source: StableRegularFileDescriptor,
  signal?: AbortSignal,
): Promise<SquirrelSetupPayload | undefined> => {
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

/**
 * Serve a Squirrel Setup.exe's bundle members (Update.exe, RELEASES and the
 * packages) through the shared ZIP reader over the resource's byte range.
 * Nothing is executed. Without an admission the bundle is located again from
 * the borrowed descriptor.
 */
export class SquirrelSetupArtifactReader implements ArtifactReader {
  readonly format = "squirrel-setup" as const;
  readonly #source: ArtifactFileSource;
  readonly #scope = new ArtifactResourceScope();
  #payload: SquirrelSetupPayload | undefined;
  #zip: Promise<ZipArtifactReader> | undefined;
  #opened: ZipArtifactReader | undefined;

  constructor(
    private readonly path: string,
    admitted?: StableRegularFileDescriptor | SquirrelSetupAdmission,
    private readonly expandedBytes?: number,
    private readonly memberCount?: number,
  ) {
    if (admitted !== undefined && "kind" in admitted) {
      this.#payload = admitted.payload;
      this.#source = new ArtifactFileSource(
        path,
        "Squirrel Setup",
        admitted.source,
      );
    } else
      this.#source = new ArtifactFileSource(path, "Squirrel Setup", admitted);
  }

  #reader(signal?: AbortSignal): Promise<ZipArtifactReader> {
    this.#zip ??= this.#scope.run(async () => {
      const source = await this.#source.read(signal);
      const payload =
        this.#payload ?? (await probeSquirrelSetupBundle(source, signal));
      if (payload === undefined)
        throw unsupportedArtifact(
          "squirrel-setup",
          "Selected file has no Squirrel DATA/131 bundle resource",
        );
      this.#payload = payload;
      const zip = new ZipArtifactReader(
        this.path,
        "squirrel-setup",
        undefined,
        source,
        this.expandedBytes,
        this.memberCount,
        { offset: payload.offset, bytes: payload.bytes },
      );
      this.#opened = zip;
      return zip;
    });
    // A failed location may be retried by a later traversal.
    this.#zip.catch(() => {
      this.#zip = undefined;
    });
    return this.#zip;
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    const zip = await this.#reader(signal);
    yield* zip.entries(signal, options);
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
    const zip = await this.#zip?.catch(() => undefined);
    if (zip !== undefined)
      await zip.close().catch((cause: unknown) => failures.push(cause));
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
