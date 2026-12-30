import { nulTerminatedBytes as cStringBytes } from "../nulTerminatedBytes.js";
import { createHash } from "node:crypto";

import { truncatedInput, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import { cString, hex, offsetText, u16, u32 } from "./espImageStructures.js";

export const ESP_PARTITION_TABLE_DEFAULT_OFFSET = 0x8000;
export const ESP_PARTITION_TABLE_SECTOR_BYTES = 0x1000;
export const ESP_PARTITION_TABLE_MAX_BYTES = 0xc00;
const ENTRY_BYTES = 32;
const MAX_ENTRIES = ESP_PARTITION_TABLE_MAX_BYTES / ENTRY_BYTES;
const PARTITION_MAGIC = 0x50aa;
const MD5_MAGIC = 0xebeb;
const END_MAGIC = 0xffff;
const END_TYPE = 0xff;
const MD5_DIGEST_OFFSET = 16;
const KNOWN_FLAGS = 0b11;

export interface EspPartition {
  readonly index: number;
  readonly entryOffset: number;
  readonly type: number;
  readonly subtype: number;
  readonly offset: number;
  readonly size: number;
  readonly label: string | null;
  readonly labelHex: string | null;
  readonly encrypted: boolean;
  readonly readonly: boolean;
  readonly unknownFlags: number;
}

export interface EspPartitionTableMd5 {
  readonly status: "valid" | "invalid" | "absent";
  readonly entryOffset: number | null;
  readonly entriesAfterChecksum: number;
  readonly stored: string | null;
  readonly computed: string | null;
}

export interface EspPartitionTable {
  readonly partitions: readonly EspPartition[];
  readonly md5: EspPartitionTableMd5;
  readonly length: number;
  readonly limitations: readonly string[];
}

const partition = (
  entry: Uint8Array,
  index: number,
  entryOffset: number,
): EspPartition => {
  const flags = u32(entry, 28);
  const labelBytes = entry.subarray(12, 28);
  const label = cString(labelBytes);
  return {
    index,
    entryOffset,
    type: entry[2] ?? 0,
    subtype: entry[3] ?? 0,
    offset: u32(entry, 4),
    size: u32(entry, 8),
    label,
    labelHex: label === null ? hex(cStringBytes(labelBytes)) : null,
    encrypted: (flags & 1) !== 0,
    readonly: (flags & 2) !== 0,
    unknownFlags: (flags & ~KNOWN_FLAGS) >>> 0,
  };
};

export const decodeEspPartitionTable = (
  bytes: Uint8Array,
): Result<EspPartitionTable, string | ParseFailureError<"truncated">> => {
  const partitions: EspPartition[] = [];
  const limitations: string[] = [];
  let md5: EspPartitionTableMd5 = {
    status: "absent",
    entryOffset: null,
    entriesAfterChecksum: 0,
    stored: null,
    computed: null,
  };
  let partitionsAfterMd5 = 0;
  for (let slot = 0; slot < MAX_ENTRIES; slot += 1) {
    const at = slot * ENTRY_BYTES;
    const entry = bytes.subarray(at, at + ENTRY_BYTES);
    if (entry.length === 0)
      return err(
        `the bytes end at table-relative offset ${offsetText(at)} before entry ${String(slot)}, with no terminating entry`,
      );
    if (entry.length < ENTRY_BYTES) {
      const detail = `the bytes end at ${offsetText(at + entry.length)}, inside entry ${String(slot)}`;
      return err(
        bytes.length >= 2 && u16(bytes, 0) === PARTITION_MAGIC
          ? truncatedInput("esp-flash-image", detail, {
              offset: at,
              field: "partition_table",
              extent: {
                availableBytes: entry.length,
                requiredBytes: ENTRY_BYTES,
              },
            })
          : detail,
      );
    }
    const magic = u16(entry, 0);
    if (magic === PARTITION_MAGIC) {
      if (md5.entryOffset !== null) partitionsAfterMd5 += 1;
      const label = entry.subarray(12, 28);
      const end = label.indexOf(0);
      if (end !== -1) {
        const tail = label.subarray(end + 1);
        const extra = tail.findIndex((byte) => byte !== 0 && byte !== 0xff);
        if (extra !== -1)
          limitations.push(
            `Partition entry ${String(slot)} has data after its label terminator at table-relative offset ${offsetText(at + 12 + end + 1 + extra)}. The displayed label stops at the first NUL.`,
          );
      }
      partitions.push(partition(entry, partitions.length, at));
      continue;
    }
    if (magic === MD5_MAGIC) {
      const computed = createHash("md5")
        .update(bytes.subarray(0, at))
        .digest("hex");
      const stored = hex(entry.subarray(MD5_DIGEST_OFFSET, ENTRY_BYTES));
      if (md5.status !== "absent") {
        limitations.push(
          `The partition table has a second MD5 entry at ${offsetText(at)}; ESP-IDF allows one and rejects the table.`,
        );
        md5 = { ...md5, status: "invalid" };
        continue;
      }
      md5 = {
        status: stored === computed ? "valid" : "invalid",
        entryOffset: at,
        entriesAfterChecksum: 0,
        stored,
        computed,
      };
      if (stored !== computed)
        limitations.push(
          `The partition table MD5 at ${offsetText(at)} does not match the entries before it; ESP-IDF's bootloader rejects the table.`,
        );
      continue;
    }
    const terminator =
      magic === END_MAGIC && entry[2] === END_TYPE && entry[3] === END_TYPE;
    if (terminator && partitions.length > 0) {
      const reported: EspPartitionTableMd5 = {
        ...md5,
        entriesAfterChecksum: partitionsAfterMd5,
      };
      if (reported.entryOffset !== null && reported.entriesAfterChecksum > 0)
        limitations.push(
          `${String(reported.entriesAfterChecksum)} partition entries after the MD5 record at table-relative offset ${offsetText(reported.entryOffset)} are outside its checksum coverage.`,
        );
      return ok({
        partitions,
        md5: reported,
        length: at + ENTRY_BYTES,
        limitations,
      });
    }
    return err(
      slot === 0 && magic === END_MAGIC
        ? "the first entry is empty"
        : terminator
          ? `entry ${String(slot)} at ${offsetText(at)} ends the table before any partition entry`
          : `entry ${String(slot)} at ${offsetText(at)} has magic ${offsetText(magic)}, not a partition, MD5 or terminating entry`,
    );
  }
  return err(
    `no terminating entry within ${String(MAX_ENTRIES)} entries (${offsetText(ESP_PARTITION_TABLE_MAX_BYTES)} bytes)`,
  );
};

const TYPE_NAMES: Readonly<Record<number, string>> = {
  0x00: "app",
  0x01: "data",
  0x02: "bootloader",
  0x03: "partition_table",
};

const SUBTYPE_NAMES: Readonly<
  Record<number, Readonly<Record<number, string>>>
> = {
  0x00: {
    0x00: "factory",
    0x20: "test",
    ...Object.fromEntries(
      Array.from({ length: 16 }, (_, slot) => [
        0x10 + slot,
        `ota_${String(slot)}`,
      ]),
    ),
    0x30: "tee_0",
    0x31: "tee_1",
  },
  0x01: {
    0x00: "ota",
    0x01: "phy",
    0x02: "nvs",
    0x03: "coredump",
    0x04: "nvs_keys",
    0x05: "efuse",
    0x06: "undefined",
    0x80: "esphttpd",
    0x81: "fat",
    0x82: "spiffs",
    0x83: "littlefs",
    0x90: "tee_ota",
  },
  0x02: { 0x00: "primary", 0x01: "ota", 0x02: "recovery" },
  0x03: { 0x00: "primary", 0x01: "ota" },
};

export const espPartitionTypeName = (type: number): string | null =>
  TYPE_NAMES[type] ?? null;

export const espPartitionSubtypeName = (
  type: number,
  subtype: number,
): string | null => SUBTYPE_NAMES[type]?.[subtype] ?? null;

const APP_TYPE = 0x00;
const OTA_DATA_SUBTYPE = 0x00;
const DATA_TYPE = 0x01;
const BOOTLOADER_TYPE = 0x02;
const PARTITION_TABLE_TYPE = 0x03;
const PRIMARY_SUBTYPE = 0x00;
const OTA_APP_SUBTYPE_FLAG = 0x10;
const OTA_APP_SUBTYPE_MASK = 0x0f;

export const espOtaAppSlot = (part: EspPartition): number | null =>
  part.type === APP_TYPE &&
  (part.subtype & ~OTA_APP_SUBTYPE_MASK) === OTA_APP_SUBTYPE_FLAG
    ? part.subtype & OTA_APP_SUBTYPE_MASK
    : null;

const isEspFactoryApp = (part: EspPartition): boolean =>
  part.type === APP_TYPE && part.subtype === 0x00;

const isEspOtaData = (part: EspPartition): boolean =>
  part.type === DATA_TYPE && part.subtype === OTA_DATA_SUBTYPE;

export const isEspAppPartition = (part: EspPartition): boolean =>
  part.type === APP_TYPE;

export const espPrimaryLayoutRole = (
  part: EspPartition,
): "bootloader" | "partition-table" | undefined => {
  if (part.subtype !== PRIMARY_SUBTYPE) return undefined;
  if (part.type === BOOTLOADER_TYPE) return "bootloader";
  return part.type === PARTITION_TABLE_TYPE ? "partition-table" : undefined;
};

export interface EspBootPartitions {
  readonly factory: EspPartition | undefined;
  readonly otadata: EspPartition | undefined;
  readonly otaSlots: ReadonlyMap<number, EspPartition>;
  readonly otaAppCount: number;
  readonly limitations: readonly string[];
}

export const espBootPartitions = (
  partitions: readonly EspPartition[],
): EspBootPartitions => {
  let factory: EspPartition | undefined;
  let otadata: EspPartition | undefined;
  let otaAppCount = 0;
  const otaSlots = new Map<number, EspPartition>();
  const roles = new Map<string, EspPartition[]>();
  for (const part of partitions) {
    const slot = espOtaAppSlot(part);
    const role = isEspFactoryApp(part)
      ? "factory"
      : isEspOtaData(part)
        ? "otadata"
        : slot === null
          ? undefined
          : `ota_${String(slot)}`;
    if (role === undefined) continue;
    roles.set(role, [...(roles.get(role) ?? []), part]);
    if (role === "factory") factory = part;
    else if (role === "otadata") otadata = part;
    else if (slot !== null) {
      otaSlots.set(slot, part);
      otaAppCount += 1;
    }
  }
  const limitations = [...roles].flatMap(([role, parts]) =>
    parts.length < 2
      ? []
      : [
          `The table declares ${role} ${String(parts.length)} times (partitions ${parts.map(({ index }) => `#${String(index)}`).join(", ")}); ESP-IDF's bootloader uses the last.`,
        ],
  );
  return { factory, otadata, otaSlots, otaAppCount, limitations };
};
