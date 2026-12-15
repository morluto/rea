import { ArtifactTraversalLimitFailure } from "./ArtifactTraversalObservation.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
import { Readable, Transform } from "node:stream";
import { setImmediate } from "node:timers/promises";

import {
  ArtifactReaderFailure,
  artifactFixedLimitFailure,
  artifactParseFailure,
  copyArtifactEntry,
  assertProducedEntry,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOmission,
  type ArtifactTraversalOptions,
  ArtifactResourceScope,
  assertArtifactReadActive,
  ArtifactFileSource,
  malformedArtifact,
} from "../resources/index.js";
import {
  ArtifactStreamLifecycle,
  ownArtifactStream,
  type ArtifactMemberLifecycle,
} from "./OwnedArtifactStream.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import type { ArtifactFormatMetadata } from "../domain/artifactFormatMetadata.js";
import type { ArtifactContainerIntegrityPair } from "../domain/artifactIntegrity.js";
import type { ArtifactLimitBoundary } from "../domain/artifactOperationError.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import { invariantViolation } from "../domain/internalInvariant.js";

/** An entry whose bytes are one range of the carrier. */
export type PositionalArtifactEntry = ArtifactEntry & {
  readonly byteOffset: number;
  readonly declaredSize: number;
};

/** Describe a named, uncompressed file region with the adapter's metadata and key prefix. */
export const positionalRegionEntry = (
  region: {
    readonly path: string;
    readonly offset: number;
    readonly length: number;
  },
  keyPrefix: string,
  formatMetadata: ArtifactFormatMetadata,
  limitations: readonly string[] = [],
): PositionalArtifactEntry => ({
  path: region.path,
  kind: "file",
  declaredSize: region.length,
  compressedSize: null,
  executable: false,
  encrypted: false,
  byteOffset: region.offset,
  declaredIntegrity: null,
  unpacked: false,
  limitations,
  adapterKey: `${keyPrefix}:${region.path}`,
  formatMetadata,
});

/**
 * The release-fixed allowance a parser limit name reports as. Each format
 * reader declares `fixedAllowance` inline so its ceiling is registered, with
 * its reason, under that reader in scripts/verify/fixed-ceiling-registry.json.
 */
export interface PositionalParserAllowance {
  readonly fixedAllowance: { readonly name: string; readonly unit: string };
  readonly boundary: ArtifactLimitBoundary;
}

/**
 * Map a parser failure to a reader failure. A limit named in `allowances`
 * becomes its release-fixed allowance at the parser's maximum; any other
 * failure takes the shared parse mapping, so a format reader states only
 * its table of allowances.
 */
export const positionalParseFailure = (
  failure: unknown,
  allowances: ReadonlyMap<string, PositionalParserAllowance>,
  signal?: AbortSignal,
): unknown => {
  if (
    failure instanceof ParseFailureError &&
    failure.failure.kind === "limit"
  ) {
    const { name, maximum } = failure.failure.limit;
    const allowance = allowances.get(name);
    if (allowance !== undefined)
      return artifactFixedLimitFailure(
        {
          name: allowance.fixedAllowance.name,
          kind: "parser",
          limit: maximum,
          unit: allowance.fixedAllowance.unit,
        },
        failure.message,
        allowance.boundary,
        { cause: failure },
      );
  }
  return artifactParseFailure(failure, signal);
};

/** The entries one preparation established and the coverage to report. */
export interface PositionalArtifactEntries<
  Metadata = never,
  Entry extends ArtifactEntry = PositionalArtifactEntry,
> {
  readonly entries: readonly Entry[];
  /** The coverage the preparation established, including complete coverage. */
  readonly coverage: ArtifactReaderTraversal;
  /** Entries or subtrees deliberately excluded during preparation. */
  readonly omissions?: readonly ArtifactTraversalOmission[];
  readonly formatMetadata?: Metadata;
  readonly containerIntegrity?: ArtifactContainerIntegrityPair;
  /** Report a stopped traversal after publishing its established prefix. */
  readonly terminalFailure?: ArtifactReaderFailure;
}

/** Admit aggregate readable bytes, then project entries from an already parsed layout. */
export const budgetedPositionalEntries = <
  Metadata extends ArtifactFormatMetadata,
>(
  layout: {
    readonly regions: readonly {
      readonly path: string;
      readonly offset: number;
      readonly length: number;
      readonly metadata: ArtifactFormatMetadata;
    }[];
    readonly complete: boolean;
    readonly limitations: readonly string[];
    readonly metadata: Metadata;
  },
  keyPrefix: string,
  fileSize: number,
  expandedBytes: number | undefined,
): PositionalArtifactEntries<Metadata> => {
  admitPositionalRegionBytes(layout.regions, fileSize, expandedBytes);
  return {
    entries: layout.regions.map((region) =>
      positionalRegionEntry(region, keyPrefix, region.metadata),
    ),
    coverage: {
      status: layout.complete ? "complete" : "unknown",
      limitations: [...layout.limitations],
    },
    formatMetadata: layout.metadata,
  };
};

/**
 * Serve entries that are byte ranges of one carrier file. Preparation runs
 * once; every traversal, open and completed entry stream rechecks the
 * carrier's identity, and close retires open streams before the carrier.
 * Encrypted entries, and any a subclass refuses, are listed but never opened.
 */
export abstract class PositionalArtifactReader<
  Metadata extends ArtifactFormatMetadata = never,
  Entry extends ArtifactEntry = PositionalArtifactEntry,
> implements ArtifactReader {
  abstract readonly format: ArtifactReader["format"];
  protected readonly malformedEntryLabel: string | undefined = undefined;
  readonly #scope = new ArtifactResourceScope();
  readonly #lifecycle: ArtifactStreamLifecycle;
  readonly #label: string;
  readonly #source: ArtifactFileSource;
  readonly #verifySelectedPath: boolean;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.assertOpen(signal),
  );
  #prepared:
    | {
        readonly entries: ReadonlyMap<string, Entry>;
        readonly coverage: ArtifactReaderTraversal;
        readonly omissions: readonly ArtifactTraversalOmission[];
        readonly terminalFailure: ArtifactReaderFailure | undefined;
        readonly formatMetadata: Metadata | undefined;
        readonly containerIntegrity: ArtifactContainerIntegrityPair | undefined;
      }
    | undefined;

  constructor(
    path: string,
    label: string,
    admitted?: StableRegularFileDescriptor,
    sourceOptions:
      | string
      | {
          readonly sourceLabel?: string;
          readonly verifySelectedPath?: boolean;
        } = label,
  ) {
    this.#label = label;
    this.#lifecycle = new ArtifactStreamLifecycle(label);
    const sourceLabel =
      typeof sourceOptions === "string"
        ? sourceOptions
        : (sourceOptions.sourceLabel ?? label);
    this.#verifySelectedPath =
      typeof sourceOptions === "string"
        ? false
        : (sourceOptions.verifySelectedPath ?? false);
    this.#source = new ArtifactFileSource(path, sourceLabel, admitted);
  }

  /** Read the carrier once and describe its entries. */
  protected abstract prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Metadata, Entry>>;

  formatMetadata(): Metadata | undefined {
    return this.snapshotMetadata(structuredClone);
  }

  /** Metadata from the same validated preparation that established entries and coverage. */
  protected snapshotMetadata(
    copy: (metadata: Metadata) => Metadata,
  ): Metadata | undefined {
    const metadata = this.#prepared?.formatMetadata;
    return metadata === undefined ? undefined : copy(metadata);
  }

  containerIntegrity(): ArtifactContainerIntegrityPair | undefined {
    const integrity = this.#prepared?.containerIntegrity;
    return integrity === undefined ? undefined : { ...integrity };
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.assertOpen(signal);
      if (this.#verifySelectedPath)
        await this.#source.bindSelectedPathSha256(expectedSha256, signal);
      else await this.#source.bindSha256(expectedSha256, signal);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.#scope.run(async () => {
      this.assertOpen(signal);
      // The first preparation validates before publishing; cached traversals
      // still need their own freshness admission.
      if (this.#prepared !== undefined) await this.verifyCarrier(signal);
      await this.#preparation.run(signal);
    });
    this.assertOpen(signal);
    const prepared = this.#prepared;
    if (prepared === undefined)
      throw invariantViolation(
        "Positional artifact preparation did not complete",
      );
    for (const omission of prepared.omissions)
      options?.onOmission?.({ ...omission });
    options?.onCoverage?.({
      ...prepared.coverage,
      limitations: [...prepared.coverage.limitations],
    });
    let index = 0;
    for (const entry of prepared.entries.values()) {
      // Yield between batches so a large inventory does not hold the loop.
      if (index++ % 256 === 0) await setImmediate();
      this.assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.assertOpen(signal);
    if (prepared.terminalFailure !== undefined)
      throw new ArtifactTraversalLimitFailure(prepared.terminalFailure);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.assertOpen(signal);
      const stored = this.#prepared?.entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored,
        `${this.#label} entry does not match its owning inventory`,
      );
      // A changed carrier is reported as changed before cached facts refuse
      // the entry's content.
      const carrier = await this.verifyCarrier(signal);
      this.assertOpen(signal);
      const refusal = this.contentRefusal(stored);
      if (refusal !== undefined) throw refusal;
      if (stored.byteOffset === null || stored.declaredSize === null)
        throw this.noPhysicalRange(stored);
      const lifecycle = this.#lifecycle.member(signal);
      const { signal: streamSignal, cancellationFailure } = lifecycle;
      const source =
        this.entrySource(stored, carrier, lifecycle) ??
        (stored.declaredSize === 0
          ? Readable.from([])
          : readFileHandleChunks(carrier.handle, {
              start: stored.byteOffset,
              end: stored.byteOffset + stored.declaredSize - 1,
              signal: streamSignal,
              cancellationFailure,
            }));
      const output = this.#entryStream(stored, lifecycle);
      ownArtifactStream(source, output, {
        scope: this.#scope,
        signal: streamSignal,
        cancellationFailure,
        label: this.#label,
      });
      return output;
    });
  }

  async close(): Promise<void> {
    this.#lifecycle.close();
    await this.#scope.close();
    await this.#source.close();
    this.#prepared = undefined;
    this.#preparation.clear();
  }

  provenance(): readonly [] {
    return [];
  }

  /**
   * Why a listed entry's bytes cannot be served as one carrier range, decided
   * from its prepared facts after the carrier's identity is rechecked.
   */
  protected contentRefusal(entry: Entry): ArtifactReaderFailure | undefined {
    return entry.encrypted
      ? new ArtifactReaderFailure(
          "unavailable",
          `Encrypted ${this.#label} member is unsupported: ${entry.path}`,
        )
      : undefined;
  }

  /**
   * The bytes to serve for an entry that is not one stored carrier range,
   * such as a decoded segment; undefined serves the stored range. The source
   * must honor the member's signal and report cancellation through its
   * `cancellationFailure`. The base reader owns the returned stream like any
   * other member: close waits for it, and its length is checked against the
   * entry's `declaredSize` after the carrier is rechecked.
   */
  protected entrySource(
    _entry: Entry,
    _carrier: StableRegularFileDescriptor,
    _member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    return undefined;
  }

  /** Recheck the carrier's identity and borrow its descriptor. */
  protected verifyCarrier(
    signal?: AbortSignal,
  ): Promise<StableRegularFileDescriptor> {
    return this.#verifySelectedPath
      ? this.#source.readSelectedPath(signal)
      : this.#source.read(signal);
  }

  /** Refuse work once the caller cancels or close begins. */
  protected assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#lifecycle.closed)
      throw new ArtifactReaderFailure(
        "unavailable",
        `${this.#label} reader is closed`,
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    const prepared = await this.prepareEntries(signal);
    const entries = new Map(
      prepared.entries.map((entry) => [entry.adapterKey, entry] as const),
    );
    await this.verifyCarrier(signal);
    this.assertOpen(signal);
    this.#prepared = {
      entries,
      coverage: prepared.coverage,
      omissions: prepared.omissions ?? [],
      terminalFailure: prepared.terminalFailure,
      formatMetadata: prepared.formatMetadata,
      containerIntegrity: prepared.containerIntegrity,
    };
  }

  /** Format-specific failure when an entry without a physical byte range is opened. */
  protected noPhysicalRange(entry: Entry): ArtifactReaderFailure {
    return new ArtifactReaderFailure(
      "path",
      `${this.#label} member has no physical byte range: ${entry.path}`,
    );
  }

  /** Format-specific failure when a member stream ends before its declared byte count. */
  protected entryEndedEarly(entry: Entry): ArtifactReaderFailure {
    if (this.malformedEntryLabel !== undefined)
      return malformedArtifact(
        this.format,
        `${this.malformedEntryLabel} ended early: ${entry.path}`,
      );
    return new ArtifactReaderFailure(
      "integrity",
      `${this.#label} entry ended early: ${entry.path}`,
      { integrityCheck: "declared-size" },
    );
  }

  #entryStream(entry: Entry, lifecycle: ArtifactMemberLifecycle): Transform {
    const label = this.#label;
    let bytes = 0;
    const check = async (): Promise<void> => {
      // A carrier that changed during the read reports that change; only a
      // stable carrier's short member is the format's fault.
      await lifecycle.verify((signal) => this.verifyCarrier(signal));
      if (bytes !== entry.declaredSize) throw this.entryEndedEarly(entry);
    };
    return new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(null, chunk);
      },
      flush(callback) {
        void check().then(
          () => callback(),
          (cause: unknown) =>
            callback(
              cause instanceof Error
                ? cause
                : new Error(`${label} read failed`, { cause }),
            ),
        );
      },
    });
  }
}
