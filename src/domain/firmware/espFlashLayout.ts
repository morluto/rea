import { offsetText } from "./espImageStructures.js";
import type { EspBootloaderLocation } from "./espFlashBootloader.js";
import {
  ESP_PARTITION_TABLE_SECTOR_BYTES,
  espBootPartitions,
  espPartitionSubtypeName,
  espPartitionTypeName,
  espPrimaryLayoutRole,
  type EspBootPartitions,
  type EspPartition,
  type EspPartitionTable,
} from "./espPartitionTable.js";
import {
  ESP_OTA_DATA_MIN_BYTES,
  ESP_OTA_DATA_SECTOR_BYTES,
  ESP_OTA_SELECT_ENTRY_BYTES,
  decodeEspOtaRecord,
  selectEspBootPartition,
  type EspBootSelection,
  type EspOtaRecord,
} from "./espOtaData.js";

export interface EspFlashOrigin {
  readonly value: number;
  readonly source: "default" | "caller";
}

export type EspPartitionTableMethod = "default" | "caller" | "scan";

export interface EspFlashRegion {
  readonly path: string;
  readonly role: "bootloader" | "partition-table" | "partition";
  readonly flashAddress: number;
  readonly length: number;
  readonly fileOffset: number;
  readonly available: number;
  readonly availability: "empty" | "missing" | "truncated" | "complete";
  readonly partition: EspPartition | undefined;
}

export interface EspFlashPlanInput {
  readonly fileSize: number;
  readonly origin: EspFlashOrigin;
  readonly bootloader: EspBootloaderLocation | undefined;
  readonly tableAddress: number;
  readonly tableMethod: EspPartitionTableMethod;
  readonly table: EspPartitionTable;
}

export interface EspOtaRecordPlan {
  readonly index: 0 | 1;
  readonly fileOffset: number;
  readonly available: boolean;
}

export interface EspFlashPlan {
  readonly input: EspFlashPlanInput;
  readonly regions: readonly EspFlashRegion[];
  readonly gaps: readonly {
    readonly offset: number;
    readonly length: number;
  }[];
  readonly boot: EspBootPartitions;
  readonly otadata:
    | {
        readonly partition: EspPartition;
        readonly records: readonly EspOtaRecordPlan[];
      }
    | undefined;
  readonly placementLimitations: readonly string[];
  readonly limitations: readonly string[];
}

const SAFE_LABEL = /^(?=.*[A-Za-z_])[A-Za-z0-9_][A-Za-z0-9._-]{0,15}$/u;

const WINDOWS_DEVICE_NAME =
  /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/iu;

const partitionPaths = (
  partitions: readonly EspPartition[],
): ReadonlyMap<number, string> => {
  const counts = new Map<string, number>();
  for (const { label } of partitions)
    if (label !== null) {
      const folded = label.toLowerCase();
      counts.set(folded, (counts.get(folded) ?? 0) + 1);
    }
  return new Map(
    partitions.map((part) => {
      const label = part.label;
      const named =
        label !== null &&
        SAFE_LABEL.test(label) &&
        !WINDOWS_DEVICE_NAME.test(label) &&
        counts.get(label.toLowerCase()) === 1;
      return [
        part.index,
        `partitions/${named ? label : String(part.index)}.bin`,
      ];
    }),
  );
};

const region = (
  input: EspFlashPlanInput,
  fields: Omit<EspFlashRegion, "fileOffset" | "available" | "availability">,
): EspFlashRegion => {
  const fileOffset = fields.flashAddress - input.origin.value;
  const start = Math.max(0, fileOffset);
  const end = Math.min(input.fileSize, fileOffset + fields.length);
  const available = Math.max(0, end - start);
  const availability =
    fields.length === 0
      ? "empty"
      : available === 0
        ? "missing"
        : available < fields.length
          ? "truncated"
          : "complete";
  return { ...fields, fileOffset, available, availability };
};

const rangeText = (address: number, length: number): string =>
  `${offsetText(address)}-${offsetText(address + length)}`;

const partitionName = (part: EspPartition): string =>
  part.label ?? `#${String(part.index)}`;

const otadataPlan = (
  input: EspFlashPlanInput,
  partition: EspPartition,
  limitations: string[],
): NonNullable<EspFlashPlan["otadata"]> => {
  const name = partitionName(partition);
  const small = partition.size < ESP_OTA_DATA_MIN_BYTES;
  if (small)
    limitations.push(
      `The otadata partition ${name} is ${offsetText(partition.size)} bytes, smaller than the two 4 KiB sectors ESP-IDF's bootloader reads; the bootloader resets without selecting an app.`,
    );
  const records: EspOtaRecordPlan[] = [];
  for (const index of [0, 1] as const) {
    const within = index * ESP_OTA_DATA_SECTOR_BYTES;
    if (within + ESP_OTA_SELECT_ENTRY_BYTES > partition.size) continue;
    const fileOffset = partition.offset + within - input.origin.value;
    const available =
      fileOffset >= 0 &&
      fileOffset + ESP_OTA_SELECT_ENTRY_BYTES <= input.fileSize;
    if (!available)
      limitations.push(
        `otadata record ${String(index)} of partition ${name} at flash ${offsetText(partition.offset + within)} is outside the dump${small ? "." : "; the OTA selection is unknown."}`,
      );
    records.push({ index, fileOffset, available });
  }
  return { partition, records };
};

export const planEspFlashLayout = (input: EspFlashPlanInput): EspFlashPlan => {
  const placementLimitations: string[] = [...input.table.limitations];
  const limitations: string[] = [];
  const regions: EspFlashRegion[] = [];
  const tableEnd = input.tableAddress + ESP_PARTITION_TABLE_SECTOR_BYTES;
  const { bootloader } = input;
  if (bootloader !== undefined) {
    if (bootloader.flashAddress < input.tableAddress)
      regions.push(
        region(input, {
          path: "bootloader.bin",
          role: "bootloader",
          flashAddress: bootloader.flashAddress,
          length: input.tableAddress - bootloader.flashAddress,
          partition: undefined,
        }),
      );
    else
      placementLimitations.push(
        `The partition table at ${offsetText(input.tableAddress)} does not follow the bootloader at ${offsetText(bootloader.flashAddress)}; the bootloader region is not described.`,
      );
  }
  regions.push(
    region(input, {
      path: "partition-table.bin",
      role: "partition-table",
      flashAddress: input.tableAddress,
      length: ESP_PARTITION_TABLE_SECTOR_BYTES,
      partition: undefined,
    }),
  );
  const paths = partitionPaths(input.table.partitions);
  for (const part of input.table.partitions) {
    const placed = region(input, {
      path: paths.get(part.index) ?? `partitions/${String(part.index)}.bin`,
      role: "partition",
      flashAddress: part.offset,
      length: part.size,
      partition: part,
    });
    const name = partitionName(part);
    if (part.offset < tableEnd && espPrimaryLayoutRole(part) === undefined)
      placementLimitations.push(
        `Partition ${name} at ${offsetText(part.offset)} starts before the end of the partition table at ${offsetText(tableEnd)}; gen_esp32part.py rejects such a table.`,
      );
    if (placed.availability === "empty")
      limitations.push(
        `Partition ${name} at ${offsetText(part.offset)} declares zero bytes.`,
      );
    else if (placed.fileOffset < 0)
      limitations.push(
        `Partition ${name} at ${offsetText(part.offset)} begins before the dump's first byte at flash ${offsetText(input.origin.value)}; it is not read.`,
      );
    else if (placed.availability === "missing")
      limitations.push(
        `Partition ${name} at ${rangeText(part.offset, part.size)} lies outside the dump, which ends at flash ${offsetText(input.origin.value + input.fileSize)}.`,
      );
    else if (placed.availability === "truncated")
      limitations.push(
        `Partition ${name} at ${rangeText(part.offset, part.size)} is truncated: the dump holds ${String(placed.available)} of its ${String(part.size)} bytes.`,
      );
    if (placed.availability === "empty" || placed.fileOffset >= 0)
      regions.push(placed);
  }
  placementLimitations.push(...overlaps(regions));
  const boot = espBootPartitions(input.table.partitions);
  limitations.push(...boot.limitations);
  return {
    input,
    regions,
    gaps: gapsBetween(regions, input.fileSize),
    boot,
    otadata:
      boot.otadata === undefined
        ? undefined
        : otadataPlan(input, boot.otadata, limitations),
    placementLimitations,
    limitations: [...placementLimitations, ...limitations],
  };
};

const regionEnd = ({ flashAddress, length }: EspFlashRegion): number =>
  flashAddress + length;

const declaresRegion = (
  first: EspFlashRegion,
  second: EspFlashRegion,
): boolean => {
  const [region, entry] =
    first.partition === undefined ? [first, second] : [second, first];
  return (
    region.partition === undefined &&
    entry.partition !== undefined &&
    espPrimaryLayoutRole(entry.partition) === region.role &&
    region.flashAddress === entry.flashAddress &&
    region.length === entry.length
  );
};

const overlaps = (regions: readonly EspFlashRegion[]): string[] => {
  const ordered = [...regions].sort(
    (left, right) => left.flashAddress - right.flashAddress,
  );
  const found: string[] = [];
  let furthest: EspFlashRegion | undefined;
  for (const current of ordered) {
    if (current.availability === "empty") continue;
    if (
      furthest !== undefined &&
      current.flashAddress < regionEnd(furthest) &&
      !declaresRegion(furthest, current)
    )
      found.push(
        `${current.path} at ${offsetText(current.flashAddress)} overlaps ${furthest.path}, which ends at ${offsetText(regionEnd(furthest))}.`,
      );
    if (furthest === undefined || regionEnd(current) > regionEnd(furthest))
      furthest = current;
  }
  return found;
};

const gapsBetween = (
  regions: readonly EspFlashRegion[],
  fileSize: number,
): { offset: number; length: number }[] => {
  const covered = regions
    .map(({ fileOffset, available }) => ({
      start: Math.max(0, fileOffset),
      end: Math.max(0, fileOffset) + available,
    }))
    .filter(({ end, start }) => end > start)
    .sort((left, right) => left.start - right.start);
  const gaps: { offset: number; length: number }[] = [];
  let cursor = 0;
  for (const { start, end } of covered) {
    if (start > cursor) gaps.push({ offset: cursor, length: start - cursor });
    cursor = Math.max(cursor, end);
  }
  if (fileSize > cursor)
    gaps.push({ offset: cursor, length: fileSize - cursor });
  return gaps;
};

export interface EspFlashOtaFacts {
  readonly partition_index: number;
  readonly records: readonly EspOtaRecord[];
}

export interface EspFlashReads {
  readonly otadataRecords: readonly (Uint8Array | undefined)[];
  readonly gapFirstUnerased: readonly (number | undefined)[];
}

export interface EspFlashLayoutFacts {
  readonly otadata: EspFlashOtaFacts | null;
  readonly boot_selection: EspBootSelection;
  readonly undescribed: readonly { offset: number; length: number }[];
  readonly coverage: "complete" | "unknown";
  readonly limitations: readonly string[];
}

export const finishEspFlashLayout = (
  plan: EspFlashPlan,
  reads: EspFlashReads,
): EspFlashLayoutFacts => {
  const limitations = [...plan.limitations];
  const undescribed: { offset: number; length: number }[] = [];
  plan.gaps.forEach((gap, index) => {
    const first = reads.gapFirstUnerased[index];
    if (first !== undefined)
      undescribed.push({
        offset: first,
        length: gap.offset + gap.length - first,
      });
  });
  const total = undescribed.reduce((sum, { length }) => sum + length, 0);
  if (undescribed.length > 0)
    limitations.push(
      `${String(undescribed.length)} range(s) of the dump, ${String(total)} bytes in all, lie outside the bootloader region, the partition table and every partition and are not described; each runs from a byte that is not erased flash to the end of its gap.`,
    );
  const otadata =
    plan.otadata === undefined
      ? null
      : otaFacts(plan.otadata, reads.otadataRecords);
  const unplaced = plan.input.table.partitions.some(
    (part) => !plan.regions.some(({ partition }) => partition === part),
  );
  const bootloaderPlaced = plan.regions.some(
    ({ role }) => role === "bootloader",
  );
  return {
    otadata,
    boot_selection: selectEspBootPartition(
      plan.boot,
      plan.otadata === undefined || otadata === null
        ? undefined
        : {
            offset: plan.otadata.partition.offset,
            size: plan.otadata.partition.size,
            records: otadata.records,
          },
      plan.input.table.md5.status === "invalid",
    ),
    undescribed,
    coverage:
      undescribed.length > 0 || !bootloaderPlaced || unplaced
        ? "unknown"
        : "complete",
    limitations,
  };
};

const otaFacts = (
  otadata: NonNullable<EspFlashPlan["otadata"]>,
  bytes: readonly (Uint8Array | undefined)[],
): EspFlashOtaFacts => ({
  partition_index: otadata.partition.index,
  records: otadata.records.flatMap(({ index, available }, position) => {
    const read = bytes[position];
    return available &&
      read !== undefined &&
      read.length >= ESP_OTA_SELECT_ENTRY_BYTES
      ? [decodeEspOtaRecord(read, index)]
      : [];
  }),
});

export interface EspFlashWrittenExtent {
  readonly offset: number | null;
  readonly end: number | null;
  readonly bytes: number;
}

export const espFlashPartitionFacts = (
  part: EspPartition,
  written?: EspFlashWrittenExtent,
) => ({
  kind: "esp-flash-partition" as const,
  index: part.index,
  label: part.label,
  label_hex: part.labelHex,
  type: part.type,
  subtype: part.subtype,
  type_name: espPartitionTypeName(part.type),
  subtype_name: espPartitionSubtypeName(part.type, part.subtype),
  flash_address: part.offset,
  size: part.size,
  encrypted: part.encrypted,
  readonly: part.readonly,
  unknown_flags: part.unknownFlags,
  written_offset: written?.offset ?? null,
  written_end: written?.end ?? null,
  written_bytes: written?.bytes ?? null,
});

export const espErasedSlotLimitation = (
  path: string,
  written: EspFlashWrittenExtent,
): string | undefined =>
  written.offset === null || written.end === null
    ? undefined
    : `${path} begins with erased flash, so ESP-IDF's bootloader finds no app in it, but ${String(written.bytes)} of its bytes from offset ${offsetText(written.offset)} to ${offsetText(written.end)} are not erased flash; they are not read as an image.`;
