import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
import type {
  ApplePefEntryMetadata,
  ApplePefMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import { applePefMetadataSchema } from "../domain/formatMetadata/firmwareMetadata.js";
import {
  PEF_LOADER_BYTES_LIMIT,
  PEF_SECTION_COUNT_LIMIT,
  inspectApplePef,
  type PefEntryFact,
} from "../domain/apple/pef.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactEntryContentUnavailable,
  artifactFixedLimitFailure,
  artifactParseFailure,
  malformedArtifact,
  type ArtifactReaderFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";

/**
 * Inventory a Classic Mac OS PEF (`Joy!peff`) container's headers, section
 * table, CFM loader tables, and stored section byte ranges. Pattern-initialized
 * data is not expanded and relocations are not applied.
 */
export class ApplePefArtifactReader extends PositionalArtifactReader<ApplePefMetadata> {
  override readonly format = "apple-pef" as const;
  readonly #outOfRange = new Map<string, string>();

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Apple PEF", admitted);
  }

  override formatMetadata(): ApplePefMetadata | undefined {
    return this.snapshotMetadata(structuredClone);
  }

  protected override contentRefusal(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure | undefined {
    const limitation = this.#outOfRange.get(entry.adapterKey);
    if (limitation !== undefined)
      return new ArtifactEntryContentUnavailable(
        `PEF section ${entry.path} extends past the end of the file`,
        limitation,
      );
    return super.contentRefusal(entry);
  }

  protected override entryEndedEarly(
    entry: PositionalArtifactEntry,
  ): ArtifactReaderFailure {
    return malformedArtifact(
      "apple-pef",
      `PEF entry ended early: ${entry.path}`,
    );
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<ApplePefMetadata>> {
    this.#outOfRange.clear();
    const { handle, initial } = await this.verifyCarrier(signal);
    let inspection;
    try {
      inspection = await inspectApplePef({
        length: initial.size,
        read: createExactArtifactRead(
          this.format,
          handle,
          initial.size,
          signal,
        ),
      });
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError) {
        if (cause.failure.kind === "limit") {
          const { name, maximum } = cause.failure.limit;
          if (name === PEF_SECTION_COUNT_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The PEF section count allowance",
                kind: "parser",
                limit: maximum,
                unit: "sections",
              },
              cause.message,
              "capacity",
              { cause },
            );
          if (name === PEF_LOADER_BYTES_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The PEF loader section read allowance",
                kind: "parser",
                limit: maximum,
                unit: "bytes",
              },
              cause.message,
              "memory",
              { cause },
            );
        }
        throw artifactParseFailure(cause, signal);
      }
      throw cause;
    }
    if (inspection.kind === "unrecognized")
      throw malformedArtifact("apple-pef", `PEF header: ${inspection.detail}`, {
        offset: 0,
        field: "header",
      });

    admitPositionalRegionBytes(
      inspection.entries.filter((entry) => entry.in_bounds),
      initial.size,
      this.expandedBytes,
    );

    const entries = inspection.entries.map((fact) => {
      const entry = entryOf(fact);
      if (!fact.in_bounds)
        this.#outOfRange.set(
          entry.adapterKey,
          fact.limitations[0] ??
            `PEF section ${fact.path} extends past the end of the file.`,
        );
      return entry;
    });

    return {
      entries,
      coverage: {
        status: inspection.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...inspection.limitations],
      },
      formatMetadata: applePefMetadataSchema.parse(inspection.facts),
    };
  }
}

const entryOf = (fact: PefEntryFact): PositionalArtifactEntry => ({
  ...positionalRegionEntry(
    { path: fact.path, offset: fact.offset, length: fact.length },
    "apple-pef",
    {
      kind: "apple-pef-entry" as const,
      role: fact.role,
      section_index: fact.section_index,
      section_kind: fact.section_kind,
      default_address: fact.default_address,
      total_size: fact.total_size,
      unpacked_size: fact.unpacked_size,
      packed_size: fact.packed_size,
      alignment_power: fact.alignment_power,
    } satisfies ApplePefEntryMetadata,
  ),
  executable: fact.executable,
  limitations: [...fact.limitations],
});
