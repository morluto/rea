import { boundedList } from "../boundedList.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  formatHexAddress,
  isMmioRegionKind,
  mmioAttributionBasis,
  type FirmwareMmioAccess,
  type FirmwareMmioPeripheralGroup,
} from "./firmwareMmio.js";

const DISTINCT_ADDRESS_DISPLAY_COUNT = 16;
const SAMPLE_ADDRESS_DISPLAY_COUNT = 6;
const BASE_GROUP_JSON_BYTES = 320;
const PAGE_MASK = ~0xfffn;

interface GroupAccumulator {
  readonly groupKey: string;
  baseAddress: bigint;
  readonly first: FirmwareMmioAccess;
  // not-an-allowance: observed accesses in this peripheral group
  accessCount: number;
  // not-an-allowance: observed loads in this peripheral group
  loadCount: number;
  // not-an-allowance: observed stores in this peripheral group
  storeCount: number;
  // not-an-allowance: observed address materializations in this peripheral group
  materializationCount: number;
  readonly addresses: Set<bigint>;
  readonly registerNames: Set<string>;
  readonly samples: string[];
}

/** Group key and base of one MMIO access: SVD peripheral, architectural block, or 4 KiB page. */
export const mmioGroupIdentity = (access: {
  readonly address: bigint;
  readonly peripheralName: string | null;
  readonly peripheralBase: bigint | null;
  readonly architecturalBlock: string | null;
}): { readonly key: string; readonly base: bigint } => {
  if (access.peripheralName !== null && access.peripheralBase !== null) {
    return { key: `svd:${access.peripheralName}`, base: access.peripheralBase };
  }
  const page = access.address & PAGE_MASK;
  if (access.architecturalBlock !== null) {
    return { key: `block:${access.architecturalBlock}`, base: page };
  }
  return { key: `page:${formatHexAddress(page)}`, base: page };
};

const groupIdentity = (access: FirmwareMmioAccess) =>
  mmioGroupIdentity({
    address: BigInt(access.address),
    peripheralName: access.peripheral_name,
    peripheralBase:
      access.peripheral_base === null ? null : BigInt(access.peripheral_base),
    architecturalBlock: access.architectural_block,
  });

const groupBytes = (
  groupKey: string,
  shownAddresses: number,
  samples: number,
  registerNames: readonly string[],
): number => {
  let bytes =
    BASE_GROUP_JSON_BYTES +
    Buffer.byteLength(groupKey, "utf8") * 2 +
    (shownAddresses + samples) * 22;
  for (const name of registerNames) {
    bytes += Buffer.byteLength(name, "utf8") + 3;
  }
  return bytes;
};

/** Upper bound of one group's representation bytes when no register names are bound. */
export const maxUnnamedGroupBytes = (groupKey: string): number =>
  groupBytes(
    groupKey,
    DISTINCT_ADDRESS_DISPLAY_COUNT,
    SAMPLE_ADDRESS_DISPLAY_COUNT,
    [],
  );

const compareBigints = (a: bigint, b: bigint): number =>
  a < b ? -1 : a > b ? 1 : 0;

/**
 * Group MMIO accesses by CMSIS-SVD peripheral, architectural block, or 4 KiB
 * page. `charge` receives each group's estimated UTF-8 representation bytes.
 */
export const buildMmioPeripheralGroups = (
  accesses: readonly FirmwareMmioAccess[],
  charge: (bytes: number) => void,
): FirmwareMmioPeripheralGroup[] => {
  const byKey = new Map<string, GroupAccumulator>();
  for (const access of accesses) {
    if (!isMmioRegionKind(access.region_kind)) continue;
    const identity = groupIdentity(access);
    let group = byKey.get(identity.key);
    if (group === undefined) {
      group = {
        groupKey: identity.key,
        baseAddress: identity.base,
        first: access,
        accessCount: 0,
        loadCount: 0,
        storeCount: 0,
        materializationCount: 0,
        addresses: new Set(),
        registerNames: new Set(),
        samples: [],
      };
      byKey.set(identity.key, group);
    } else if (identity.base < group.baseAddress) {
      group.baseAddress = identity.base;
    }
    group.accessCount += 1;
    if (access.access_kind === "load") group.loadCount += 1;
    else if (access.access_kind === "store") group.storeCount += 1;
    else group.materializationCount += 1;
    group.addresses.add(BigInt(access.address));
    if (access.register_name !== null) {
      group.registerNames.add(access.register_name);
    }
    if (group.samples.length < SAMPLE_ADDRESS_DISPLAY_COUNT) {
      group.samples.push(access.instruction_address);
    }
  }

  const groups: FirmwareMmioPeripheralGroup[] = [];
  for (const group of byKey.values()) {
    const distinct = [...group.addresses].sort(compareBigints);
    const shown = boundedList(
      distinct,
      DISTINCT_ADDRESS_DISPLAY_COUNT,
    ).items.map(formatHexAddress);
    const registerNames = [...group.registerNames].sort(
      compareUnicodeCodePoints,
    );
    charge(
      groupBytes(
        group.groupKey,
        shown.length,
        group.samples.length,
        registerNames,
      ),
    );
    groups.push({
      base_address: formatHexAddress(group.baseAddress),
      region_kind: group.first.region_kind,
      basis: mmioAttributionBasis(
        group.first.region_kind,
        group.first.region_kind === "svd_peripheral" ||
          group.first.peripheral_name !== null,
      ),
      peripheral_name: group.first.peripheral_name,
      architectural_block: group.first.architectural_block,
      access_count: group.accessCount,
      load_count: group.loadCount,
      store_count: group.storeCount,
      materialization_count: group.materializationCount,
      distinct_address_count: distinct.length,
      distinct_addresses: shown,
      register_names: registerNames,
      sample_instruction_addresses: group.samples,
    });
  }
  groups.sort(
    (a, b) =>
      b.access_count - a.access_count ||
      compareBigints(BigInt(a.base_address), BigInt(b.base_address)) ||
      compareUnicodeCodePoints(
        a.peripheral_name ?? a.architectural_block ?? "",
        b.peripheral_name ?? b.architectural_block ?? "",
      ),
  );
  return groups;
};
