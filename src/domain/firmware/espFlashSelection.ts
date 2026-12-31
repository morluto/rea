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

export const validateEspFlashSelection = (
  value: {
    readonly format?: TargetFormatHint | undefined;
    readonly flash_offset?: string | undefined;
    readonly partition_table_offset?: string | undefined;
  },
  context: z.RefinementCtx,
): void => {
  const flash = espFlashSelectionError({
    format: value.format,
    flashOffset:
      value.flash_offset === undefined
        ? undefined
        : parseEspFlashAddress(value.flash_offset),
    partitionTableOffset:
      value.partition_table_offset === undefined
        ? undefined
        : parseEspFlashAddress(value.partition_table_offset),
  });
  if (flash !== undefined)
    context.addIssue({
      code: "custom",
      path: [
        value.partition_table_offset === undefined
          ? "flash_offset"
          : "partition_table_offset",
      ],
      message: flash,
    });
};

export const espFlashSelectionError = (input: {
  readonly format?: TargetFormatHint | undefined;
  readonly flashOffset?: number | undefined;
  readonly partitionTableOffset?: number | undefined;
}): string | undefined => {
  if (
    (input.flashOffset !== undefined ||
      input.partitionTableOffset !== undefined) &&
    input.format !== "esp-flash-image"
  )
    return "flash_offset and partition_table_offset apply only with format=esp-flash-image";
  if (
    input.partitionTableOffset !== undefined &&
    input.partitionTableOffset % ESP_PARTITION_TABLE_SECTOR_BYTES !== 0
  )
    return "partition_table_offset must be a multiple of 0x1000, as ESP-IDF requires";
  return undefined;
};
