import { z } from "zod";

import type { TargetFormatHint } from "../targetFormats.js";
import { ESP_PARTITION_TABLE_SECTOR_BYTES } from "./espPartitionTable.js";

export const espFlashAddressSchema = z
  .string()
  .regex(/^0[xX][0-9a-fA-F]{1,8}$/u, {
    message: "must be a hexadecimal flash address with a 0x or 0X prefix",
  });

export const parseEspFlashAddress = (text: string): number =>
  Number.parseInt(text.slice(2), 16);

export const espFlashSelectionError = (input: {
  readonly format?: TargetFormatHint | undefined;
  readonly flashOffset?: number | undefined;
  readonly partitionTableOffset?: number | undefined;
}): string | undefined => {
  if (
    (input.flashOffset !== undefined ||
      input.partitionTableOffset !== undefined) &&
    input.format !== "esp-flash-image" &&
    input.format !== "esp-app-program"
  )
    return "flash_offset and partition_table_offset apply only with format=esp-flash-image or format=esp-app-program";
  if (
    input.partitionTableOffset !== undefined &&
    input.partitionTableOffset % ESP_PARTITION_TABLE_SECTOR_BYTES !== 0
  )
    return "partition_table_offset must be a multiple of 0x1000, as ESP-IDF requires";
  return undefined;
};
