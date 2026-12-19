import {
  ESP_ROM_BOOTLOADER_OFFSETS,
  espChipForId,
  type EspChip,
} from "./espChips.js";
import { ESP_IMAGE_HEADER_BYTES, recognizeEspImage } from "./espImage.js";
import {
  ESP_IMAGE_SEGMENT_HEADER_BYTES,
  offsetText,
  u16,
  u32,
} from "./espImageStructures.js";

export const ESP_BOOTLOADER_PROBE_BYTES = 32;

export interface EspBootloaderProbe {
  readonly flashAddress: number;
  readonly fileOffset: number;
  readonly prefix: Uint8Array;
  readonly available: number;
}

export interface EspBootloaderLocation {
  readonly flashAddress: number;
  readonly fileOffset: number;
  readonly chip: EspChip;
}

export interface EspBootloaderSearch {
  readonly location: EspBootloaderLocation | undefined;
  readonly limitations: readonly string[];
  readonly misplacedImage:
    | { readonly chip: EspChip; readonly fileOffset: number }
    | undefined;
  readonly esp8266: boolean;
}

export const locateEspBootloader = (
  probes: readonly EspBootloaderProbe[],
): EspBootloaderSearch => {
  const limitations: string[] = [];
  let misplacedImage: EspBootloaderSearch["misplacedImage"];
  let esp8266 = false;
  for (const probe of probes) {
    const recognized = recognizeEspImage(probe.prefix, probe.available);
    if (recognized === "esp8266") esp8266 = true;
    if (recognized !== "esp-image") continue;
    const chipId = u16(probe.prefix, 12);
    const chip = espChipForId(chipId);
    if (chip?.romBootloaderOffset === probe.flashAddress)
      return {
        location: {
          flashAddress: probe.flashAddress,
          fileOffset: probe.fileOffset,
          chip,
        },
        limitations: [],
        misplacedImage: undefined,
        esp8266: false,
      };
    if (chip !== undefined)
      misplacedImage ??= { chip, fileOffset: probe.fileOffset };
    limitations.push(
      chip === undefined
        ? `An ESP image at flash ${offsetText(probe.flashAddress)} has chip_id 0x${chipId.toString(16).padStart(4, "0")}, which is not in the chip table; it is not read as the bootloader.`
        : `An ${chip.target} image is at flash ${offsetText(probe.flashAddress)}, but its ROM loads the bootloader from ${offsetText(chip.romBootloaderOffset)}; the dump may not start at flash ${offsetText(probe.flashAddress - probe.fileOffset)}.`,
    );
  }
  return {
    location: undefined,
    limitations,
    misplacedImage,
    esp8266,
  };
};

export const espImageSegmentsEnd = async (
  read: (position: number, length: number) => Promise<Uint8Array>,
  fileOffset: number,
  fileSize: number,
): Promise<number> => {
  const header = await read(fileOffset, ESP_IMAGE_HEADER_BYTES);
  if (header.length < ESP_IMAGE_HEADER_BYTES) return fileSize;
  let cursor = fileOffset + ESP_IMAGE_HEADER_BYTES;
  for (let index = 0; index < (header[1] ?? 0); index += 1) {
    const segment = await read(cursor, ESP_IMAGE_SEGMENT_HEADER_BYTES);
    if (segment.length < ESP_IMAGE_SEGMENT_HEADER_BYTES) return fileSize;
    cursor += ESP_IMAGE_SEGMENT_HEADER_BYTES + u32(segment, 4);
    if (cursor >= fileSize) return fileSize;
  }
  return cursor;
};

export const espBootloaderProbeOffsets = (
  flashOffset: number,
  fileSize: number,
): readonly { readonly flashAddress: number; readonly fileOffset: number }[] =>
  ESP_ROM_BOOTLOADER_OFFSETS.map((flashAddress) => ({
    flashAddress,
    fileOffset: flashAddress - flashOffset,
  })).filter(({ fileOffset }) => fileOffset >= 0 && fileOffset < fileSize);
