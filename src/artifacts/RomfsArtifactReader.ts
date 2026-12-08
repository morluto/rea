import { setImmediate } from "node:timers/promises";

import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { Budget } from "../domain/budget.js";
import {
  inventoryRomfsImage,
  ROMFS_DIRECTORY_DEPTH_LIMIT,
  ROMFS_FORMAT,
  ROMFS_NAME_BYTES_LIMIT,
  ROMFS_PATH_BYTES_LIMIT,
  ROMFS_SYMLINK_TARGET_BYTES_LIMIT,
  ROMFS_VISITED_ENTRIES_LIMIT,
  type RomfsEntry,
  type RomfsParseFailure,
  type RomfsParseOptions,
} from "../domain/firmware/romfs.js";
import type {
  RomfsEntryMetadata,
  RomfsMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  type ArtifactEntry,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalParseFailure,
  type PositionalArtifactEntries,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";

type RomfsReaderEntry = ArtifactEntry & {
  readonly formatMetadata: RomfsEntryMetadata;
};

export type RomfsReaderLimitOverrides = Partial<
  Pick<
    RomfsParseOptions,
    "maxDirectoryDepth" | "maxVisitedEntries" | "maxNameBytes" | "maxPathBytes"
  >
>;

/**
 * Inventory and extract Linux romfs (`-rom1fs-`) filesystem images offline.
 * Superblock and per-header word-sum checksums are verified, directories are
 * walked with cycle and depth bounds, symlinks retain stored targets without
 * following them, special nodes are reported as omissions, and regular files
 * are served as carrier byte ranges.
 */
export class RomfsArtifactReader extends PositionalArtifactReader<
  RomfsMetadata,
  RomfsReaderEntry
> {
  override readonly format = ROMFS_FORMAT;
  readonly #expandedBytes: number | undefined;
  readonly #limitOverrides: RomfsReaderLimitOverrides | undefined;
  readonly #truncatedEntries = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
    limitOverrides?: RomfsReaderLimitOverrides,
  ) {
    super(path, "romfs image", admitted);
    this.#expandedBytes = expandedBytes;
    this.#limitOverrides = limitOverrides;
  }

  formatMetadata(): RomfsMetadata | undefined {
    return this.snapshotMetadata((metadata) => ({
      ...metadata,
      superblock_checksum: { ...metadata.superblock_checksum },
    }));
  }

  protected override contentRefusal(
    entry: RomfsReaderEntry,
  ): ArtifactReaderFailure | undefined {
    if (entry.kind !== "file")
      return new ArtifactReaderFailure(
        "path",
        `romfs entry is not a regular file: ${entry.path}`,
      );
    const truncatedReason = this.#truncatedEntries.get(entry.adapterKey);
    if (truncatedReason !== undefined)
      return new ArtifactEntryContentUnavailable(
        `romfs file ${entry.path} cannot be read: ${truncatedReason}`,
        truncatedReason,
      );
    return super.contentRefusal(entry);
  }

  protected override entryEndedEarly(
    entry: RomfsReaderEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      ROMFS_FORMAT,
      `romfs entry ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<RomfsMetadata, RomfsReaderEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const parsed = await inventoryRomfsImage(fileSize, {
      read: (offset, length) =>
        readArtifactFileBytes(
          ROMFS_FORMAT,
          handle,
          offset,
          length,
          fileSize,
          signal,
        ),
      checkpoint: async (yieldControl) => {
        if (yieldControl) await setImmediate();
        this.assertOpen(signal);
      },
      ...this.#limitOverrides,
    });
    if (!parsed.ok) throw mapRomfsFailure(parsed.error, signal);

    const image = parsed.value;
    const declaredBytes = new Budget(
      this.#expandedBytes ??
        artifactExpansionBudgetBytes(
          Math.min(fileSize, image.metadata.full_size),
        ),
    );
    this.#truncatedEntries.clear();
    const entries: RomfsReaderEntry[] = [];
    const limitations = [...image.limitations];
    // A walk stopped by a parser bound publishes its established prefix and
    // then reports the bound. A malformed pointer stays a limitation with
    // unknown coverage, so its reason is not relabelled as a limit; but when
    // hardlink target resolution then spent the path budget, that budget is
    // the effective limit and is reported as the terminal failure.
    let terminalFailure =
      image.stoppedBy?.failure.kind === "limit"
        ? asReaderFailure(mapRomfsFailure(image.stoppedBy, signal))
        : image.targetResolutionLimit !== undefined
          ? asReaderFailure(
              mapRomfsFailure(image.targetResolutionLimit, signal),
            )
          : undefined;
    for (const item of image.entries) {
      const adapterKey = `romfs:${String(item.headerOffset)}`;
      if (item.kind === "file") {
        if (item.truncated) {
          this.#truncatedEntries.set(
            adapterKey,
            item.truncation?.message ??
              "romfs file data extends past available image bytes.",
          );
        } else if (item.size !== null && !declaredBytes.tryCharge(item.size)) {
          // Report the whole image's need so a retry at that value admits it;
          // an incomplete walk leaves the complete need unknown.
          terminalFailure = artifactReaderLimitFailure(
            "artifact_limits.expanded_bytes",
            declaredBytes.maximum,
            "bytes",
            image.complete && image.stoppedBy === undefined
              ? romfsDeclaredFileBytes(image.entries)
              : undefined,
          );
          limitations.push(terminalFailure.message);
          break;
        }
      }
      entries.push(toReaderEntry(item, adapterKey));
    }

    return {
      entries,
      omissions: image.omissions,
      coverage: {
        status:
          image.complete && terminalFailure === undefined
            ? "complete"
            : "unknown",
        limitations,
      },
      formatMetadata: image.metadata,
      ...(terminalFailure === undefined ? {} : { terminalFailure }),
    };
  }
}

const toReaderEntry = (
  item: RomfsEntry,
  adapterKey: string,
): RomfsReaderEntry => ({
  path: item.path,
  sourcePath: item.sourcePath,
  kind: item.kind,
  declaredSize: item.size,
  compressedSize: null,
  executable: item.executable,
  encrypted: false,
  byteOffset: item.dataOffset,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [...item.limitations],
  adapterKey,
  ...(item.linkTarget === undefined ? {} : { linkTarget: item.linkTarget }),
  formatMetadata: item.metadata,
});

const romfsDeclaredFileBytes = (entries: readonly RomfsEntry[]): number => {
  let total = 0;
  for (const item of entries)
    if (item.kind === "file" && !item.truncated && item.size !== null)
      total += item.size;
  return total;
};

const asReaderFailure = (failure: Error): ArtifactReaderFailure =>
  failure instanceof ArtifactReaderFailure
    ? failure
    : new ArtifactReaderFailure("limit", failure.message, { cause: failure });

const ROMFS_ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> =
  new Map([
    [
      ROMFS_DIRECTORY_DEPTH_LIMIT,
      {
        fixedAllowance: {
          name: "The romfs directory depth allowance",
          unit: "levels",
        },
        boundary: "capacity",
      },
    ],
    [
      ROMFS_VISITED_ENTRIES_LIMIT,
      {
        fixedAllowance: {
          name: "The romfs entry count allowance",
          unit: "entries",
        },
        boundary: "capacity",
      },
    ],
    [
      ROMFS_NAME_BYTES_LIMIT,
      {
        fixedAllowance: {
          name: "The romfs filename byte allowance",
          unit: "bytes",
        },
        boundary: "memory",
      },
    ],
    [
      ROMFS_PATH_BYTES_LIMIT,
      {
        fixedAllowance: {
          name: "The romfs expanded path allowance",
          unit: "bytes",
        },
        boundary: "memory",
      },
    ],
    [
      ROMFS_SYMLINK_TARGET_BYTES_LIMIT,
      {
        fixedAllowance: {
          name: "The romfs symlink target byte allowance",
          unit: "bytes",
        },
        boundary: "memory",
      },
    ],
  ]);

const mapRomfsFailure = (
  failure: RomfsParseFailure,
  signal?: AbortSignal,
): Error => {
  const mapped = positionalParseFailure(failure, ROMFS_ALLOWANCES, signal);
  return mapped instanceof Error ? mapped : failure;
};
