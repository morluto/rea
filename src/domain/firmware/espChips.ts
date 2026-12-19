export const ESP_CHIP_TABLE_SOURCE = "ESP-IDF v6.1";

export type EspChipIsa = "xtensa" | "riscv";

interface EspAddressRange {
  readonly low: number;
  readonly high: number;
}

export interface EspChip {
  readonly chipId: number;
  readonly target: string;
  readonly isa: EspChipIsa;
  readonly romBootloaderOffset: number;
  readonly cache32BitAddressMap: boolean;
  readonly mapped: readonly EspAddressRange[];
  readonly pageSizedMapping?: {
    readonly low: number;
    readonly pageSizes: readonly number[];
  };
}

const range = (low: number, high: number): EspAddressRange => ({ low, high });

const C6_H2_PAGE_SIZES = [0x2000, 0x4000, 0x8000, 0x1_0000] as const;

const CHIPS: readonly EspChip[] = [
  {
    chipId: 0x0000,
    target: "esp32",
    isa: "xtensa",
    romBootloaderOffset: 0x1000,
    cache32BitAddressMap: false,
    mapped: [range(0x400d_0000, 0x4040_0000), range(0x3f40_0000, 0x3f80_0000)],
  },
  {
    chipId: 0x0002,
    target: "esp32s2",
    isa: "xtensa",
    romBootloaderOffset: 0x1000,
    cache32BitAddressMap: false,
    mapped: [range(0x4008_0000, 0x4080_0000), range(0x3f00_0000, 0x3ff8_0000)],
  },
  {
    chipId: 0x0005,
    target: "esp32c3",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: false,
    mapped: [range(0x4200_0000, 0x4280_0000), range(0x3c00_0000, 0x3c80_0000)],
  },
  {
    chipId: 0x0009,
    target: "esp32s3",
    isa: "xtensa",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: true,
    mapped: [range(0x4200_0000, 0x4400_0000), range(0x3c00_0000, 0x3e00_0000)],
  },
  {
    chipId: 0x000c,
    target: "esp32c2",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: false,
    mapped: [range(0x4200_0000, 0x4240_0000), range(0x3c00_0000, 0x3c40_0000)],
  },
  {
    chipId: 0x000d,
    target: "esp32c6",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: false,
    mapped: [],
    pageSizedMapping: { low: 0x4200_0000, pageSizes: C6_H2_PAGE_SIZES },
  },
  {
    chipId: 0x0010,
    target: "esp32h2",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: false,
    mapped: [],
    pageSizedMapping: { low: 0x4200_0000, pageSizes: C6_H2_PAGE_SIZES },
  },
  {
    chipId: 0x0012,
    target: "esp32p4",
    isa: "riscv",
    romBootloaderOffset: 0x2000,
    cache32BitAddressMap: true,
    mapped: [range(0x4000_0000, 0x4400_0000), range(0x4800_0000, 0x4c00_0000)],
  },
  {
    chipId: 0x0014,
    target: "esp32c61",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: true,
    mapped: [range(0x4200_0000, 0x4400_0000)],
  },
  {
    chipId: 0x0017,
    target: "esp32c5",
    isa: "riscv",
    romBootloaderOffset: 0x2000,
    cache32BitAddressMap: true,
    mapped: [range(0x4200_0000, 0x4400_0000)],
  },
  {
    chipId: 0x0019,
    target: "esp32h21",
    isa: "riscv",
    romBootloaderOffset: 0x0,
    cache32BitAddressMap: false,
    mapped: [range(0x4200_0000, 0x4300_0000)],
  },
  {
    chipId: 0x001c,
    target: "esp32h4",
    isa: "riscv",
    romBootloaderOffset: 0x2000,
    cache32BitAddressMap: true,
    mapped: [range(0x4200_0000, 0x4400_0000)],
  },
  {
    chipId: 0x0020,
    target: "esp32s31",
    isa: "riscv",
    romBootloaderOffset: 0x2000,
    cache32BitAddressMap: true,
    mapped: [range(0x4000_0000, 0x4400_0000), range(0x5000_0000, 0x5400_0000)],
  },
];

const BY_ID = new Map(CHIPS.map((chip) => [chip.chipId, chip]));

export const espChipForId = (chipId: number): EspChip | undefined =>
  BY_ID.get(chipId);

export const ESP_ROM_BOOTLOADER_OFFSETS: readonly number[] = [
  ...new Set(CHIPS.map(({ romBootloaderOffset }) => romBootloaderOffset)),
].sort((left, right) => left - right);

const SIXTEEN_MIB = 0x100_0000;

export const espSegmentLengthLimit = (chip: EspChip): number | undefined =>
  chip.cache32BitAddressMap ? undefined : SIXTEEN_MIB;

const RESERVED_ADDRESS_LIMIT = 0x1000_0000;

export type EspSegmentClassification =
  | "mapped"
  | "loaded"
  | "not-loaded"
  | "unknown";

export const classifyEspSegment = (
  chip: EspChip | undefined,
  address: number,
): EspSegmentClassification => {
  if (chip === undefined) return "unknown";
  const mapped = isMapped(chip, address);
  if (mapped === undefined) return "unknown";
  if (mapped) return "mapped";
  return address < RESERVED_ADDRESS_LIMIT ? "not-loaded" : "loaded";
};

export const espPageSizedMappingAmbiguity = (
  chip: EspChip,
): EspAddressRange | undefined => {
  const paged = chip.pageSizedMapping;
  return paged === undefined
    ? undefined
    : range(
        pageSizedHigh(paged.low, Math.min(...paged.pageSizes)),
        pageSizedHigh(paged.low, Math.max(...paged.pageSizes)),
      );
};

const isMapped = (chip: EspChip, address: number): boolean | undefined => {
  if (chip.mapped.some(({ low, high }) => address >= low && address < high))
    return true;
  const paged = chip.pageSizedMapping;
  if (paged === undefined || address < paged.low) return false;
  if (address < pageSizedHigh(paged.low, Math.min(...paged.pageSizes)))
    return true;
  return address < pageSizedHigh(paged.low, Math.max(...paged.pageSizes))
    ? undefined
    : false;
};

const pageSizedHigh = (low: number, pageSize: number): number =>
  low + pageSize * 256;
