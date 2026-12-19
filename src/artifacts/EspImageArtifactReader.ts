import type {
  Esp8266ImageMetadata,
  EspImageMetadata,
} from "../domain/formatMetadata/firmwareMetadata.js";
import { espChipForId } from "../domain/firmware/espChips.js";
import {
  espFlashDumpOrigin,
  type EspFlashDumpOrigin,
} from "../domain/firmware/espFlashLocation.js";
import {
  createEsp8266ImageDecoder,
  createEspImageDecoder,
  type EspImageDecoder,
  type EspImageFailure,
} from "../domain/firmware/espImage.js";
import {
  ESP_IMAGE_LIMITATIONS,
  type EspImage,
} from "../domain/firmware/espImageFacts.js";
import {
  ESP_SIGNATURE_BLOCK_BYTES,
  offsetText,
} from "../domain/firmware/espImageStructures.js";
import {
  ArtifactReaderFailure,
  readArtifactFileChunks,
  malformedArtifactFor,
  truncatedArtifactFor,
} from "../resources/index.js";
import { readEspFlashRange } from "./EspFlashRegionReads.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
  type PositionalArtifactEntry,
} from "./PositionalArtifactReader.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";

type EspImageReaderFormat = "esp-image" | "esp8266-image";
type EspImageReaderMetadata = EspImageMetadata | Esp8266ImageMetadata;

const espImageLabel = (format: EspImageReaderFormat): string =>
  format === "esp8266-image" ? "ESP8266 image" : "ESP image";

export class EspImageArtifactReader extends PositionalArtifactReader<EspImageReaderMetadata> {
  override readonly format: EspImageReaderFormat;
  #metadata: EspImageReaderMetadata | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    format: EspImageReaderFormat = "esp-image",
  ) {
    super(path, espImageLabel(format), admitted);
    this.format = format;
  }

  override formatMetadata(): EspImageReaderMetadata | undefined {
    return structuredClone(this.#metadata);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries> {
    const image = await this.#decode(signal);
    const entries: PositionalArtifactEntry[] = [];
    for (const segment of image.segments) {
      const { index, data_len } = segment.metadata;
      const entry = {
        path: `segment-${String(index).padStart(2, "0")}.bin`,
        kind: "file" as const,
        declaredSize: segment.availableLength,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: segment.dataOffset,
        declaredIntegrity: null,
        unpacked: false,
        limitations:
          segment.availableLength < data_len
            ? [
                ESP_IMAGE_LIMITATIONS.segmentEntryTruncated(
                  index,
                  data_len,
                  segment.availableLength,
                ),
              ]
            : [],
        adapterKey: `esp-image:segment:${String(index)}`,
        formatMetadata: { ...segment.metadata },
      } satisfies PositionalArtifactEntry;
      entries.push(entry);
    }
    for (const block of image.signatureBlocks) {
      const entry = {
        path: `signature-block-${String(block.metadata.index)}.bin`,
        kind: "file" as const,
        declaredSize: ESP_SIGNATURE_BLOCK_BYTES,
        compressedSize: null,
        executable: false,
        encrypted: false,
        byteOffset: block.offset,
        declaredIntegrity: null,
        unpacked: false,
        limitations: [],
        adapterKey: `esp-image:signature-block:${String(block.metadata.index)}`,
        formatMetadata: { ...block.metadata },
      } satisfies PositionalArtifactEntry;
      entries.push(entry);
    }
    const limitations = [...image.limitations];
    const { metadata } = image;
    if (metadata.kind === "esp8266-image") this.#metadata = metadata;
    else {
      const dump = await this.#flashDump(metadata, signal);
      this.#metadata = {
        ...metadata,
        flash_dump:
          dump === undefined
            ? null
            : {
                flash_offset: dump.flashOffset,
                table_file_offset: dump.tableFileOffset,
              },
      };
      if (dump !== undefined)
        limitations.push(flashDumpLimitation(metadata, dump));
    }
    return {
      entries,
      coverage: { status: image.coverage, limitations },
    };
  }

  async #flashDump(
    metadata: EspImageMetadata,
    signal?: AbortSignal,
  ): Promise<EspFlashDumpOrigin | undefined> {
    const chip = espChipForId(metadata.header.chip_id);
    if (
      chip === undefined ||
      chip.romBootloaderOffset === 0 ||
      metadata.descriptor?.kind === "app"
    )
      return undefined;
    this.assertOpen(signal);
    const { handle, initial } = await this.verifyCarrier(signal);
    const context = { handle, fileSize: initial.size, signal };
    return espFlashDumpOrigin(
      (position, length) => readEspFlashRange(context, position, length),
      initial.size,
      { chip, fileOffset: 0, end: metadata.image_end ?? initial.size },
    );
  }

  async #decode(
    signal?: AbortSignal,
  ): Promise<EspImage<EspImageReaderMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const decoder: EspImageDecoder<EspImageReaderMetadata> =
      this.format === "esp8266-image"
        ? createEsp8266ImageDecoder(initial.size)
        : createEspImageDecoder(initial.size);
    if (initial.size > 0)
      for await (const chunk of readArtifactFileChunks(
        handle,
        { end: initial.size - 1, signal },
        () => `${espImageLabel(this.format)} read cancelled`,
      ) as AsyncIterable<Buffer>) {
        this.assertOpen(signal);
        decoder.write(chunk);
        if (decoder.satisfied) break;
      }
    await this.verifyCarrier(signal);
    const image = decoder.finish();
    if (!image.ok) throw espImageReaderFailure(image.error, this.format);
    return image.value;
  }
}

const flashDumpLimitation = (
  metadata: EspImageMetadata,
  dump: EspFlashDumpOrigin,
): string =>
  `This file looks like a flash dump read from flash ${offsetText(dump.flashOffset)}, not one ESP image: its ${metadata.chip?.target ?? "ESP"} image at file offset 0 is where the ROM loads the bootloader from ${offsetText(dump.flashOffset)}, and a partition table sits at file offset ${offsetText(dump.tableFileOffset)}, which is flash 0x8000 from that origin. Reopen it with format esp-flash-image and flash_offset ${offsetText(dump.flashOffset)}.`;

export const espImageReaderFailure = (
  failure: EspImageFailure,
  format: EspImageReaderFormat,
): ArtifactReaderFailure => {
  if (failure.kind === "unsupported")
    return new ArtifactReaderFailure("unavailable", failure.message);
  if (failure.kind === "truncated")
    return truncatedArtifactFor(format, espImageLabel(format))(
      failure.message,
      { offset: 0, field: "header", ...failure.extent },
    );
  return malformedArtifactFor(format, espImageLabel(format))(failure.message);
};
