import { crc32 } from "node:zlib";

import type { espFlashImageMetadataSchema } from "../formatMetadata/firmwareMetadata.js";
import type { ReadonlySchemaOutput } from "../formatMetadata/primitives.js";

import { hex, u32 } from "./espImageStructures.js";
import type { EspBootPartitions } from "./espPartitionTable.js";

export const ESP_OTA_DATA_SECTOR_BYTES = 0x1000;
export const ESP_OTA_DATA_MIN_BYTES = 2 * ESP_OTA_DATA_SECTOR_BYTES;
export const ESP_OTA_SELECT_ENTRY_BYTES = 32;
const UNSET = 0xffff_ffff;

type EspFlashReport = ReadonlySchemaOutput<typeof espFlashImageMetadataSchema>;
export type EspOtaRecord = NonNullable<
  EspFlashReport["otadata"]
>["records"][number];
export type EspOtaStateName = NonNullable<EspOtaRecord["state_name"]>;
export type EspBootSelection = EspFlashReport["boot_selection"];
export type EspBootSelectionBasis = EspBootSelection["basis"];

const STATE_NAMES: Readonly<Record<number, EspOtaStateName>> = {
  0x0: "new",
  0x1: "pending-verify",
  0x2: "valid",
  0x3: "invalid",
  0x4: "aborted",
  [UNSET]: "undefined",
};

export const decodeEspOtaRecord = (
  bytes: Uint8Array,
  index: 0 | 1,
): EspOtaRecord => {
  const sequence = bytes.subarray(0, 4);
  const otaSeq = u32(bytes, 0);
  const state = u32(bytes, 24);
  const crc = u32(bytes, 28);
  const crcMatches = crc32(sequence, UNSET) >>> 0 === crc;
  return {
    index,
    ota_seq: otaSeq,
    seq_label: hex(bytes.subarray(4, 24)),
    ota_state: state,
    state_name: STATE_NAMES[state] ?? null,
    crc,
    crc_matches: crcMatches,
    valid: otaSeq !== UNSET && state !== 0x3 && state !== 0x4 && crcMatches,
  };
};

const RECORDS_ASSUMPTION =
  "Records are used as written: the bootloader may first mark a pending-verify record aborted when app rollback is enabled.";
const BOOT_ASSUMPTIONS = [
  "Anti-rollback, which compares the app's secure_version with eFuse, is not applied.",
  "The selected app is not checked for a loadable image; the bootloader falls back to other partitions when it fails to load or is not declared.",
  "Factory-reset and test-app GPIO holds and a wake from deep sleep, which can override the selection, are not applied.",
] as const;

const unusable = ({ ota_seq, ota_state }: EspOtaRecord): boolean =>
  ota_seq === UNSET || ota_state === 0x3 || ota_state === 0x4;

export const selectEspBootPartition = (
  boot: EspBootPartitions,
  otadata:
    | {
        readonly offset: number;
        readonly size: number;
        readonly records: readonly EspOtaRecord[];
      }
    | undefined,
  tableRejected = false,
): EspBootSelection => {
  const selection = (
    basis: EspBootSelectionBasis,
    fields: Partial<
      Pick<EspBootSelection, "active_record" | "slot" | "partition_index">
    > = {},
  ): EspBootSelection => ({
    basis,
    active_record: null,
    slot: null,
    partition_index: null,
    ...fields,
    assumptions:
      basis === "none" || basis === "unknown"
        ? []
        : basis === "no-otadata"
          ? [...BOOT_ASSUMPTIONS]
          : [RECORDS_ASSUMPTION, ...BOOT_ASSUMPTIONS],
    running_partition: "unknown",
  });
  const factoryIndex = { partition_index: boot.factory?.index ?? null };
  if (tableRejected) return selection("none");
  if (otadata === undefined || otadata.offset === 0)
    return selection("no-otadata", factoryIndex);
  const { records, size } = otadata;
  if (size < ESP_OTA_DATA_MIN_BYTES) return selection("none");
  const factory = selection("factory-fallback", factoryIndex);
  const fallback =
    boot.factory !== undefined
      ? factory
      : selection("ota_0-fallback", {
          slot: 0,
          partition_index: boot.otaSlots.get(0)?.index ?? null,
        });
  if (boot.otaAppCount === 0) return fallback;
  if (records.length < 2) return selection("unknown");
  if (records.every(unusable)) return fallback;
  const valid = records.filter(({ valid }) => valid);
  const [first, second] = valid;
  const active =
    first !== undefined &&
    second !== undefined &&
    second.ota_seq > first.ota_seq
      ? second
      : first;
  if (active === undefined) return factory;
  const slot = ((active.ota_seq - 1) >>> 0) % boot.otaAppCount;
  return selection("otadata", {
    active_record: active.index,
    slot,
    partition_index: boot.otaSlots.get(slot)?.index ?? null,
  });
};
