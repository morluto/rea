import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  CHROMIUM_PAK_FORMAT,
  CHROMIUM_PAK_RESOURCE_PROBE_BYTES,
  chromiumPakCompression,
  chromiumPakNeedsWholeResource,
  chromiumPakTablesBytes,
  parseChromiumPak,
  type ChromiumPakMetadata,
} from "../domain/chromiumPak.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

/** Version 5 header bytes; a version 4 header is shorter. */
const HEADER_PROBE_BYTES = 12;

/**
 * Chromium resource pack. Header and table facts come from the domain parser;
 * each resource and each alias is a stored range named by its ID. Resource
 * codecs are named from their leading bytes and nothing is decompressed.
 */
export class ChromiumPakArtifactReader extends PositionalArtifactReader<ChromiumPakMetadata> {
  override readonly format = CHROMIUM_PAK_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Chromium resource pack", admitted);
  }

  formatMetadata(): ChromiumPakMetadata | undefined {
    return this.snapshotMetadata(structuredClone);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<ChromiumPakMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    let layout: ReturnType<typeof parseChromiumPak>;
    try {
      const header = await read(0, Math.min(fileSize, HEADER_PROBE_BYTES));
      const tablesBytes = chromiumPakTablesBytes(header);
      // Tables past the end of the file are reported from the header alone.
      layout = parseChromiumPak(
        tablesBytes <= fileSize ? await read(0, tablesBytes) : header,
        fileSize,
      );
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    // Aliases serve their resource's bytes again; every entry is charged.
    const expansionBudget =
      this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize);
    let declared = 0n;
    for (const region of layout.entries) declared += BigInt(region.length);
    if (declared > BigInt(expansionBudget))
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expansionBudget,
        "bytes",
        declared,
        "memory",
      );
    const codecs = new Map<number, ReturnType<typeof chromiumPakCompression>>();
    for (const region of layout.entries) {
      if (codecs.has(region.resourceIndex)) continue;
      let head = await read(
        region.offset,
        Math.min(region.length, CHROMIUM_PAK_RESOURCE_PROBE_BYTES),
      );
      if (head.length < region.length && chromiumPakNeedsWholeResource(head))
        head = await read(region.offset, region.length);
      this.assertOpen(signal);
      codecs.set(region.resourceIndex, chromiumPakCompression(head));
    }
    return {
      entries: layout.entries.map((region, index) => ({
        ...positionalRegionEntry(region, this.format, {
          kind: "chromium-pak-entry",
          resource_id: region.resourceId,
          resource_index: region.resourceIndex,
          alias_of: region.aliasOf,
          ...codecs.get(region.resourceIndex)!,
        }),
        // IDs can repeat in a pack Chromium still loads; the position cannot.
        adapterKey: `${this.format}:${String(index)}`,
      })),
      coverage: {
        status: layout.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...layout.limitations],
      },
      formatMetadata: layout.metadata,
    };
  }
}
