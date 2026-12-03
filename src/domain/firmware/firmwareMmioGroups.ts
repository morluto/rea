import { boundedList } from "../boundedList.js";
import { compareUnicodeCodePoints } from "../unicodeCodePointOrder.js";
import {
  formatHexAddress,
  isMmioRegionKind,
  mmioAttributionBasis,
  type FirmwareMmioAccess,
  type FirmwareMmioRegionKind,
  type FirmwareMmioPeripheralGroup,
} from "./firmwareMmio.js";

const DISTINCT_ADDRESS_DISPLAY_COUNT = 16;
const SAMPLE_ADDRESS_DISPLAY_COUNT = 6;
const BASE_GROUP_JSON_BYTES = 320;
const PAGE_MASK = ~0xfffn;

interface GroupAccumulator {
  readonly nameBytes: number;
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

/**
 * Grouping identity of one MMIO access: SVD peripheral, architectural block,
 * or 4 KiB page of one region kind, since a page can hold SVD-covered and
 * convention-classified addresses.
 */
export type MmioGroupIdentity =
  | {
      readonly kind: "svd" | "block";
      readonly name: string;
      readonly base: bigint;
    }
  | {
      readonly kind: "page";
      readonly base: bigint;
      readonly regionKind: FirmwareMmioRegionKind;
    };

export const mmioGroupIdentity = (access: {
  readonly address: bigint;
  readonly peripheralName: string | null;
  readonly peripheralBase: bigint | null;
  readonly architecturalBlock: string | null;
  readonly regionKind: FirmwareMmioRegionKind;
}): MmioGroupIdentity => {
  if (access.peripheralName !== null && access.peripheralBase !== null) {
    return {
      kind: "svd",
      name: access.peripheralName,
      base: access.peripheralBase,
    };
  }
  const page = access.address & PAGE_MASK;
  return access.architecturalBlock === null
    ? { kind: "page", base: page, regionKind: access.regionKind }
    : { kind: "block", name: access.architecturalBlock, base: page };
};

/**
 * Groups keyed by identity without building a string key per access, so a
 * long peripheral name is hashed once per string rather than copied per access.
 */
export class MmioGroupIndex<T> {
  readonly #named = { svd: new Map<string, T>(), block: new Map<string, T>() };
  readonly #pages = new Map<FirmwareMmioRegionKind, Map<bigint, T>>();

  get(identity: MmioGroupIdentity): T | undefined {
    return identity.kind === "page"
      ? this.#pages.get(identity.regionKind)?.get(identity.base)
      : this.#named[identity.kind].get(identity.name);
  }

  set(identity: MmioGroupIdentity, value: T): void {
    if (identity.kind === "page") {
      let pages = this.#pages.get(identity.regionKind);
      if (pages === undefined) {
        pages = new Map();
        this.#pages.set(identity.regionKind, pages);
      }
      pages.set(identity.base, value);
    } else this.#named[identity.kind].set(identity.name, value);
  }

  values(): T[] {
    return [
      ...this.#named.svd.values(),
      ...this.#named.block.values(),
      ...[...this.#pages.values()].flatMap((pages) => [...pages.values()]),
    ];
  }
}

/** UTF-8 bytes of the identifying name a group repeats in its row. */
export const mmioGroupNameBytes = (identity: MmioGroupIdentity): number =>
  identity.kind === "page" ? 0 : Buffer.byteLength(identity.name, "utf8");

const groupAccess = (access: FirmwareMmioAccess) =>
  mmioGroupIdentity({
    address: BigInt(access.address),
    peripheralName: access.peripheral_name,
    peripheralBase:
      access.peripheral_base === null ? null : BigInt(access.peripheral_base),
    architecturalBlock: access.architectural_block,
    regionKind: access.region_kind,
  });

const groupBytes = (
  nameBytes: number,
  shownAddresses: number,
  samples: number,
  registerNames: readonly string[],
): number => {
  let bytes =
    BASE_GROUP_JSON_BYTES + nameBytes * 2 + (shownAddresses + samples) * 22;
  for (const name of registerNames) {
    bytes += Buffer.byteLength(name, "utf8") + 3;
  }
  return bytes;
};

/** Upper bound of one group's representation bytes when no register names are bound. */
export const maxUnnamedGroupBytes = (nameBytes: number): number =>
  groupBytes(
    nameBytes,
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
  const index = new MmioGroupIndex<GroupAccumulator>();
  for (const access of accesses) {
    if (!isMmioRegionKind(access.region_kind)) continue;
    const identity = groupAccess(access);
    let group = index.get(identity);
    if (group === undefined) {
      group = {
        nameBytes: mmioGroupNameBytes(identity),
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
      index.set(identity, group);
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
  for (const group of index.values()) {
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
        group.nameBytes,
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
        a.peripheral_name ?? a.architectural_block ?? a.region_kind,
        b.peripheral_name ?? b.architectural_block ?? b.region_kind,
      ),
  );
  return groups;
};
