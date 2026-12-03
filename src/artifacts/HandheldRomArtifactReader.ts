import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  addGameBoyGlobalChecksum,
  GAME_BOY_FORMAT,
  GAME_BOY_HEADER_END,
  parseGameBoyRom,
  type GameBoyRomMetadata,
} from "../domain/gameBoyRomHeader.js";
import {
  GBA_FORMAT,
  GBA_MULTIBOOT_HEADER_END,
  parseGbaRom,
  type GbaRomMetadata,
} from "../domain/gbaRomHeader.js";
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

// The Game Boy global checksum sums the whole file in bounded reads.
const CHECKSUM_CHUNK_BYTES = 1024 * 1024;

interface HandheldImage<Metadata> {
  readonly metadata: Metadata;
  readonly limitations: readonly string[];
  readonly entries: readonly {
    readonly path: string;
    readonly offset: number;
    readonly length: number;
    readonly metadata: Parameters<typeof positionalRegionEntry>[2];
  }[];
}

type ExactRead = ReturnType<typeof createExactArtifactRead>;

/**
 * Shared shape of the Game Boy and Game Boy Advance readers: header facts
 * from the domain parser, and members that are stored ranges of the file.
 * Nothing is decrypted, decompressed or executed; checksum and logo
 * disagreements stay limitations.
 */
abstract class HandheldRomArtifactReader<
  Metadata extends GameBoyRomMetadata | GbaRomMetadata,
> extends PositionalArtifactReader<Metadata> {
  constructor(
    path: string,
    label: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, label, admitted);
  }

  formatMetadata(): Metadata | undefined {
    const metadata = this.preparedFormatMetadata;
    return metadata === undefined ? undefined : structuredClone(metadata);
  }

  protected abstract parse(
    read: ExactRead,
    fileSize: number,
    signal?: AbortSignal,
  ): Promise<HandheldImage<Metadata>>;

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Metadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    let image: HandheldImage<Metadata>;
    try {
      image = await this.parse(
        createExactArtifactRead(this.format, handle, fileSize, signal),
        fileSize,
        signal,
      );
      this.assertOpen(signal);
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
    // The program member repeats the header range; each is hashed separately.
    const expansionBudget =
      this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize);
    let declared = 0n;
    for (const region of image.entries) declared += BigInt(region.length);
    if (declared > BigInt(expansionBudget))
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expansionBudget,
        "bytes",
        declared,
        "memory",
      );
    return {
      entries: image.entries.map((region) =>
        positionalRegionEntry(region, this.format, region.metadata),
      ),
      coverage: {
        status: image.limitations.length === 0 ? "complete" : "unknown",
        limitations: [...image.limitations],
      },
      formatMetadata: image.metadata,
    };
  }
}

/**
 * Game Boy and Game Boy Color cartridge ROM. `header.bin` is 0x100..0x150 and
 * `program.bin` is the whole file. The global checksum is summed over the
 * file in bounded reads.
 */
export class GameBoyRomArtifactReader extends HandheldRomArtifactReader<GameBoyRomMetadata> {
  override readonly format = GAME_BOY_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "Game Boy ROM", admitted, expandedBytes);
  }

  protected override async parse(
    read: ExactRead,
    fileSize: number,
    signal?: AbortSignal,
  ) {
    const header = await read(0, Math.min(fileSize, GAME_BOY_HEADER_END));
    let sum = 0;
    if (fileSize >= GAME_BOY_HEADER_END)
      for (let offset = 0; offset < fileSize; offset += CHECKSUM_CHUNK_BYTES) {
        this.assertOpen(signal);
        const length = Math.min(CHECKSUM_CHUNK_BYTES, fileSize - offset);
        sum = addGameBoyGlobalChecksum(sum, await read(offset, length), offset);
      }
    return parseGameBoyRom(header, fileSize, sum);
  }
}

/**
 * Game Boy Advance cartridge ROM. `header.bin` is 0x00..0xC0 and
 * `program.bin` is the whole file.
 */
export class GbaRomArtifactReader extends HandheldRomArtifactReader<GbaRomMetadata> {
  override readonly format = GBA_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "Game Boy Advance ROM", admitted, expandedBytes);
  }

  protected override async parse(read: ExactRead, fileSize: number) {
    return parseGbaRom(
      await read(0, Math.min(fileSize, GBA_MULTIBOOT_HEADER_END)),
      fileSize,
    );
  }
}
