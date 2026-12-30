import type { Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";

import {
  DEFAULT_VPK_READER_LIMITS,
  type VpkReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import {
  VPK_FORMAT,
  VPK_V2_HEADER_BYTES,
  parseVpkHeader,
  vpkDataLimitation,
  vpkEntries,
  vpkSizeLimitation,
  vpkTreeTruncation,
  type VpkEntry,
  type VpkHeader,
  type VpkRange,
} from "../domain/vpk.js";
import type { VpkMetadata } from "../domain/formatMetadata/vpkMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactPathRegistry,
  ArtifactReaderFailure,
  artifactParseFailure,
  artifactReaderLimitFailure,
  chargeArtifactExpansion,
  createArtifactExpansionBudget,
  type ArtifactEntry,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import { artifactSegmentSource } from "./ArtifactSegmentStream.js";
import type { ArtifactMemberLifecycle } from "./OwnedArtifactStream.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

type VpkArtifactEntry = ArtifactEntry & {
  readonly declaredSize: number;
  readonly formatMetadata: VpkEntry["metadata"];
};

const treeStop = (
  cause: unknown,
  signal: AbortSignal | undefined,
): ArtifactReaderFailure => {
  const failure = artifactParseFailure(cause, signal);
  if (
    failure instanceof ArtifactReaderFailure &&
    (failure.reason === "malformed" ||
      failure.reason === "truncated" ||
      failure.reason === "limit")
  )
    return failure;
  throw failure;
};

const SPLIT_LIMITATION =
  "The member joins preload bytes in the directory tree with bytes in the data section; source_location covers only the preload bytes.";

const companionName = (index: number): string =>
  `_${String(index).padStart(3, "0")}.vpk`;

export class VpkArtifactReader extends PositionalArtifactReader<
  VpkMetadata,
  VpkArtifactEntry
> {
  override readonly format = VPK_FORMAT;
  readonly #unavailable = new Map<string, string>();
  readonly #split = new Map<string, readonly VpkRange[]>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: VpkReaderLimits = DEFAULT_VPK_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    super(path, "VPK", admitted);
  }

  protected override contentRefusal(
    entry: VpkArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const limitation = this.#unavailable.get(entry.adapterKey);
    return limitation === undefined
      ? super.contentRefusal(entry)
      : new ArtifactEntryContentUnavailable(
          `VPK member bytes are not in this file: ${entry.path}`,
          limitation,
        );
  }

  protected override entrySource(
    entry: VpkArtifactEntry,
    carrier: StableRegularFileDescriptor,
    member: ArtifactMemberLifecycle,
  ): Readable | undefined {
    const ranges = this.#split.get(entry.adapterKey);
    return ranges === undefined
      ? undefined
      : artifactSegmentSource(this.format, ranges, carrier, member);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<VpkMetadata, VpkArtifactEntry>> {
    this.#unavailable.clear();
    this.#split.clear();
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    try {
      const read = createExactArtifactRead(
        this.format,
        handle,
        fileSize,
        signal,
      );
      const header = parseVpkHeader(
        await read(0, Math.min(fileSize, VPK_V2_HEADER_BYTES)),
        fileSize,
      );
      if (header.treeBytes > this.limits.tree_bytes)
        throw (
          vpkTreeTruncation(header, fileSize) ??
          artifactReaderLimitFailure(
            "artifact_limits.vpk.tree_bytes",
            this.limits.tree_bytes,
            "bytes",
            header.treeBytes,
            "memory",
          )
        );
      const tree = await read(
        header.headerBytes,
        Math.min(header.treeBytes, fileSize - header.headerBytes),
      );
      const walked: VpkArtifactEntry[] = [];
      const paths = new ArtifactPathRegistry({
        group: "vpk",
        maxParts: this.limits.path_parts,
        maxNodes: this.limits.path_nodes,
      });
      const expansion = createArtifactExpansionBudget(
        fileSize,
        this.expandedBytes,
      );
      let storedBytes = 0;
      let admitted = 0;
      const pathBytes = new Budget(this.limits.path_bytes);
      const parsed = vpkEntries(tree, header, (bytes) => {
        pathBytes.charge(bytes, () =>
          artifactReaderLimitFailure(
            "artifact_limits.vpk.path_bytes",
            this.limits.path_bytes,
            "bytes",
            { lowerBound: pathBytes.used + bytes },
            "memory",
          ),
        );
      });
      let treeEnd: number | undefined;
      let treeFailure: ArtifactReaderFailure | undefined;
      try {
        let next = parsed.next();
        for (; !next.done; next = parsed.next()) {
          if (next.value === "pause" || walked.length % 1024 === 0) {
            await setImmediate();
            this.assertOpen(signal);
          }
          if (next.value === "pause") continue;
          if (walked.length >= this.limits.entry_count)
            throw artifactReaderLimitFailure(
              "artifact_limits.vpk.entry_count",
              this.limits.entry_count,
              "count",
              { lowerBound: walked.length + 1 },
              "memory",
            );
          paths.reservePath(next.value.path);
          const entry = this.#entry(next.value, header, fileSize);
          const bytes = this.#unavailable.has(entry.adapterKey)
            ? 0
            : entry.declaredSize;
          storedBytes += bytes;
          if (admitted === walked.length && expansion.tryCharge(bytes))
            admitted += 1;
          walked.push(entry);
        }
        treeEnd = next.value;
      } catch (cause: unknown) {
        treeFailure = treeStop(cause, signal);
      }
      const expansionFailure = chargeArtifactExpansion(
        expansion,
        storedBytes - expansion.used,
        "capacity",
        treeFailure === undefined ? "exact" : "lower-bound",
      );
      const terminalFailure = expansionFailure ?? treeFailure;
      const entries = walked.slice(0, admitted);
      const archives = entries.flatMap(
        ({ formatMetadata: { storage, archive_index } }) =>
          storage === "archive" && archive_index !== null
            ? [archive_index]
            : [],
      );
      const archiveIndexes = [...new Set(archives)].sort(
        (left, right) => left - right,
      );
      const outside =
        entries.filter(({ adapterKey }) => this.#unavailable.has(adapterKey))
          .length - archives.length;
      const limitations = [
        vpkSizeLimitation(header, fileSize),
        treeFailure?.message,
        expansionFailure?.message,
        treeEnd === undefined || treeEnd === header.treeBytes
          ? undefined
          : `The directory tree ends after ${String(treeEnd)} of its ${String(header.treeBytes)} declared bytes.`,
        archives.length === 0
          ? undefined
          : `${String(archives.length)} of ${String(entries.length)} members store bytes in ${String(archiveIndexes.length)} numbered companion archives, which are not opened.`,
        outside === 0
          ? undefined
          : `${String(outside)} members extend past the end of the data section or the file.`,
      ].filter((limitation) => limitation !== undefined);
      return {
        entries,
        ...(terminalFailure === undefined ? {} : { terminalFailure }),
        coverage: {
          status: limitations.length === 0 ? "complete" : "unknown",
          limitations,
        },
        formatMetadata: {
          kind: "vpk",
          format_version: header.version,
          file_bytes: fileSize,
          header_bytes: header.headerBytes,
          tree_bytes: header.treeBytes,
          sections: header.sections,
          entry_count: entries.length,
          archive_entry_count: archives.length,
          archive_indexes: archiveIndexes,
        },
      };
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
  }

  #entry(
    entry: VpkEntry,
    header: VpkHeader,
    fileSize: number,
  ): VpkArtifactEntry {
    const { path, bytes, ranges, metadata } = entry;
    const adapterKey = `${this.format}:${String(metadata.index)}`;
    const limitation =
      ranges === null
        ? `The member's data is in companion archive ${companionName(metadata.archive_index ?? 0)}, which is not opened; ${String(metadata.preload_bytes)} preload bytes are in this file.`
        : vpkDataLimitation(entry, header, fileSize);
    if (limitation !== undefined) this.#unavailable.set(adapterKey, limitation);
    else if (ranges !== null && ranges.length > 1)
      this.#split.set(adapterKey, ranges);
    const first = limitation === undefined ? ranges?.[0] : undefined;
    return {
      path,
      kind: "file",
      declaredSize: bytes,
      compressedSize: null,
      executable: false,
      encrypted: false,
      byteOffset: first?.offset ?? null,
      ...(this.#split.has(adapterKey) && first !== undefined
        ? { byteLength: first.length }
        : {}),
      declaredIntegrity: null,
      unpacked: false,
      limitations: this.#split.has(adapterKey) ? [SPLIT_LIMITATION] : [],
      adapterKey,
      formatMetadata: metadata,
    };
  }
}
