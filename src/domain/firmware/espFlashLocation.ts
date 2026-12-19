import { ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  ESP_BOOTLOADER_PROBE_BYTES,
  espBootloaderProbeOffsets,
  espImageSegmentsEnd,
  locateEspBootloader,
} from "./espFlashBootloader.js";
import type { EspFlashPlanInput } from "./espFlashLayout.js";
import type { EspChip } from "./espChips.js";
import { ESP8266_REFUSAL } from "./espImage.js";
import { offsetText } from "./espImageStructures.js";
import {
  ESP_PARTITION_TABLE_DEFAULT_OFFSET,
  ESP_PARTITION_TABLE_MAX_BYTES,
  ESP_PARTITION_TABLE_SECTOR_BYTES,
  decodeEspPartitionTable,
  type EspPartitionTable,
} from "./espPartitionTable.js";

export interface EspFlashSelection {
  readonly flashOffset?: number | undefined;
  readonly partitionTableOffset?: number | undefined;
}

export interface EspFlashLocation extends Pick<
  EspFlashPlanInput,
  "origin" | "bootloader" | "tableAddress" | "tableMethod" | "table"
> {
  readonly limitations: readonly string[];
}

export type EspFlashRead = (
  position: number,
  length: number,
) => Promise<Uint8Array>;

const SCAN_CHUNK_BYTES = 0x1_0000;
const MAGIC_LOW = 0xaa;
const MAGIC_HIGH = 0x50;

type EspFlashLocationFailure = string | ParseFailureError<"truncated">;

const tableAt = async (
  read: EspFlashRead,
  fileOffset: number,
): Promise<Result<EspPartitionTable, EspFlashLocationFailure>> => {
  const decoded = decodeEspPartitionTable(
    await read(fileOffset, ESP_PARTITION_TABLE_MAX_BYTES),
  );
  if (decoded.ok || typeof decoded.error === "string") return decoded;
  const failure = decoded.error.failure;
  if (failure.offset === undefined) return decoded;
  const offset = fileOffset + failure.offset;
  return err(
    new ParseFailureError<"truncated">({
      ...failure,
      offset,
      detail: `ESP flash partition table entry at file offset ${String(offset)} is truncated`,
    }),
  );
};

export interface EspFlashDumpOrigin {
  readonly flashOffset: number;
  readonly tableFileOffset: number;
}

export const espFlashDumpOrigin = async (
  read: EspFlashRead,
  fileSize: number,
  image: {
    readonly chip: EspChip;
    readonly fileOffset: number;
    readonly end: number;
  },
): Promise<EspFlashDumpOrigin | undefined> => {
  const flashOffset = image.chip.romBootloaderOffset - image.fileOffset;
  const tableFileOffset = ESP_PARTITION_TABLE_DEFAULT_OFFSET - flashOffset;
  if (
    flashOffset <= 0 ||
    tableFileOffset < image.end ||
    tableFileOffset >= fileSize
  )
    return undefined;
  return (await tableAt(read, tableFileOffset)).ok
    ? { flashOffset, tableFileOffset }
    : undefined;
};

const scanForTable = async (
  read: EspFlashRead,
  {
    fileSize,
    origin,
    start,
  }: { fileSize: number; origin: number; start: number },
  signal?: AbortSignal,
): Promise<{ address: number; table: EspPartitionTable } | undefined> => {
  const sector = ESP_PARTITION_TABLE_SECTOR_BYTES;
  const boundary = (sector - (origin % sector)) % sector;
  let position =
    start <= boundary
      ? boundary
      : boundary + Math.ceil((start - boundary) / sector) * sector;
  let chunkStart = position;
  let bytes: Uint8Array = new Uint8Array(0);
  for (; position < fileSize; position += sector) {
    if (position - chunkStart + 2 > bytes.length) {
      signal?.throwIfAborted();
      chunkStart = position;
      bytes = await read(position, SCAN_CHUNK_BYTES);
    }
    const at = position - chunkStart;
    if (bytes[at] !== MAGIC_LOW || bytes[at + 1] !== MAGIC_HIGH) continue;
    const decoded = await tableAt(read, position);
    if (decoded.ok && decoded.value.md5.status === "valid")
      return { address: origin + position, table: decoded.value };
  }
  return undefined;
};

export const locateEspFlashLayout = async (
  fileSize: number,
  read: EspFlashRead,
  selection: EspFlashSelection,
  {
    explicit,
    signal,
  }: { readonly explicit: boolean; readonly signal?: AbortSignal },
): Promise<Result<EspFlashLocation, EspFlashLocationFailure>> => {
  const origin: EspFlashLocation["origin"] =
    selection.flashOffset === undefined
      ? { value: 0, source: "default" }
      : { value: selection.flashOffset, source: "caller" };
  const probes = await Promise.all(
    espBootloaderProbeOffsets(origin.value, fileSize).map(
      async ({ flashAddress, fileOffset }) => ({
        flashAddress,
        fileOffset,
        prefix: await read(fileOffset, ESP_BOOTLOADER_PROBE_BYTES),
        available: fileSize - fileOffset,
      }),
    ),
  );
  const bootloader = locateEspBootloader(probes);
  const unconfirmed =
    bootloader.location === undefined &&
    bootloader.misplacedImage === undefined &&
    origin.source === "default"
      ? [
          `No bootloader at a ROM offset confirms that the dump starts at flash ${offsetText(origin.value)}; each partition's file offset assumes it. Pass flash_offset if the dump starts elsewhere.`,
        ]
      : [];
  const located = (
    tableAddress: number,
    tableMethod: EspFlashLocation["tableMethod"],
    table: EspPartitionTable,
  ): Result<EspFlashLocation, EspFlashLocationFailure> =>
    ok({
      origin,
      bootloader: bootloader.location,
      tableAddress,
      tableMethod,
      table,
      limitations: [...bootloader.limitations, ...unconfirmed],
    });
  const fileOffsetOf = (address: number): number => address - origin.value;
  if (selection.partitionTableOffset !== undefined) {
    const address = selection.partitionTableOffset;
    if (fileOffsetOf(address) < 0 || fileOffsetOf(address) >= fileSize)
      return err(
        `the partition table offset ${offsetText(address)} is outside the dump, which holds flash ${offsetText(origin.value)}-${offsetText(origin.value + fileSize)}`,
      );
    const decoded = await tableAt(read, fileOffsetOf(address));
    if (decoded.ok) return located(address, "caller", decoded.value);
    return err(
      typeof decoded.error === "string"
        ? `no partition table at the given offset ${offsetText(address)}: ${decoded.error}`
        : decoded.error,
    );
  }
  if (bootloader.location === undefined && bootloader.esp8266)
    return err(ESP8266_REFUSAL);
  const misplaced = bootloader.misplacedImage;
  if (bootloader.location === undefined && misplaced !== undefined) {
    const implied = await espFlashDumpOrigin(read, fileSize, {
      ...misplaced,
      end: await espImageSegmentsEnd(read, misplaced.fileOffset, fileSize),
    });
    return err(
      `${bootloader.limitations.join(" ")} ${
        implied === undefined
          ? "Pass the flash_offset where the dump starts, or partition_table_offset"
          : `A partition table at file offset ${offsetText(implied.tableFileOffset)} shows the dump was read from flash ${offsetText(implied.flashOffset)}; pass flash_offset ${offsetText(implied.flashOffset)}`
      }`,
    );
  }
  const imageEnd =
    bootloader.location === undefined
      ? 0
      : await espImageSegmentsEnd(
          read,
          bootloader.location.fileOffset,
          fileSize,
        );
  const defaultOffset = fileOffsetOf(ESP_PARTITION_TABLE_DEFAULT_OFFSET);
  let defaultTruncation: ParseFailureError<"truncated"> | undefined;
  if (defaultOffset >= imageEnd && defaultOffset < fileSize) {
    const decoded = await tableAt(read, defaultOffset);
    if (decoded.ok)
      return located(
        ESP_PARTITION_TABLE_DEFAULT_OFFSET,
        "default",
        decoded.value,
      );
    if (typeof decoded.error !== "string") defaultTruncation = decoded.error;
  }
  if (bootloader.location === undefined && !explicit)
    return err(
      defaultTruncation ??
        [
          `no partition table at ${offsetText(ESP_PARTITION_TABLE_DEFAULT_OFFSET)} and no bootloader at a ROM offset`,
          ...bootloader.limitations,
        ].join("; "),
    );
  const scanned = await scanForTable(
    read,
    { fileSize, origin: origin.value, start: imageEnd },
    signal,
  );
  return scanned === undefined
    ? err(
        defaultTruncation ??
          `no partition table at ${offsetText(ESP_PARTITION_TABLE_DEFAULT_OFFSET)} or in any 0x1000-aligned flash sector${bootloader.location === undefined ? "" : " after the bootloader image"} with a verified MD5; flash encryption is one cause`,
      )
    : located(scanned.address, "scan", scanned.table);
};
