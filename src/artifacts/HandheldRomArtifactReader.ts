import { admitPositionalRegionBytes } from "./artifactExpansionAdmission.js";
import {
  addGameBoyGlobalChecksum,
  GAME_BOY_FORMAT,
  GAME_BOY_HEADER_END,
  gameBoyRomRegions,
  parseGameBoyRom,
  type GameBoyRomImage,
} from "../domain/gameBoyRomHeader.js";
import {
  GBA_FORMAT,
  GBA_HEADER_BYTES,
  GBA_MULTIBOOT_HEADER_END,
  gbaRomRegions,
  parseGbaRom,
  type GbaRomImage,
} from "../domain/gbaRomHeader.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const CHECKSUM_CHUNK_BYTES = 1024 * 1024;

type ExactRead = ReturnType<typeof createExactArtifactRead>;

abstract class HandheldRomArtifactReader<
  Image extends GameBoyRomImage | GbaRomImage,
> extends PositionalArtifactReader<Image["metadata"]> {
  constructor(
    path: string,
    label: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, label, admitted);
  }

  protected abstract readonly headerEnd: number;

  protected abstract memberRegions(
    fileSize: number,
  ): readonly { readonly length: number }[];

  protected abstract parse(
    read: ExactRead,
    fileSize: number,
    signal?: AbortSignal,
  ): Promise<Image>;

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<Image["metadata"]>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    if (fileSize >= this.headerEnd) this.#admitMembers(fileSize);
    let image: Image;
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

  #admitMembers(fileSize: number): void {
    admitPositionalRegionBytes(
      this.memberRegions(fileSize),
      fileSize,
      this.expandedBytes,
    );
  }
}

export class GameBoyRomArtifactReader extends HandheldRomArtifactReader<GameBoyRomImage> {
  override readonly format = GAME_BOY_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "Game Boy ROM", admitted, expandedBytes);
  }

  protected override readonly headerEnd = GAME_BOY_HEADER_END;

  protected override memberRegions(fileSize: number) {
    return gameBoyRomRegions(fileSize);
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

export class GbaRomArtifactReader extends HandheldRomArtifactReader<GbaRomImage> {
  override readonly format = GBA_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    super(path, "Game Boy Advance ROM", admitted, expandedBytes);
  }

  protected override readonly headerEnd = GBA_HEADER_BYTES;

  protected override memberRegions(fileSize: number) {
    return gbaRomRegions(fileSize);
  }

  protected override async parse(read: ExactRead, fileSize: number) {
    return parseGbaRom(
      await read(0, Math.min(fileSize, GBA_MULTIBOOT_HEADER_END)),
      fileSize,
    );
  }
}
