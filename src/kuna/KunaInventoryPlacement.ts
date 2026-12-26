import { isMachoZeroFillSection } from "../domain/apple/machoSectionHeader.js";
import {
  MAX_LOAD_COMMAND_BYTES,
  readBoundedMachoLoadCommandTableHeader,
  readMachoHeaderDeclarations,
} from "../domain/apple/machoLoadCommands.js";
import { decodeMachoFixedName } from "../domain/apple/appleMachoNames.js";
import { parseFailureFromCause } from "../domain/parseFailure.js";
import { readMachoCommandNames } from "../domain/apple/machoCommandNames.js";
import type { KunaInputPrefix } from "./KunaCommand.js";
import type { KunaInventoryFunction } from "./KunaProjectFiles.js";
import { partitionPoint } from "../kernel/partitionPoint.js";

const SECTION_TYPE = 0xff;
const S_NON_LAZY_SYMBOL_POINTERS = 0x6;
const S_LAZY_SYMBOL_POINTERS = 0x7;
const S_SYMBOL_STUBS = 0x8;
const S_LAZY_DYLIB_SYMBOL_POINTERS = 0x10;
const S_ATTR_PURE_INSTRUCTIONS = 0x80000000;
const S_ATTR_SOME_INSTRUCTIONS = 0x00000400;

const IMPORT_SLOT_TYPES: ReadonlySet<number> = new Set([
  S_NON_LAZY_SYMBOL_POINTERS,
  S_LAZY_SYMBOL_POINTERS,
  S_LAZY_DYLIB_SYMBOL_POINTERS,
]);

const MAX_LAYOUT_RECORDS = 65_536;

const MACHO_HEADER_REGION = "Mach-O header and load commands";

type KunaEntryPlacement =
  | { readonly kind: "code" }
  | { readonly kind: "import-slot" }
  | {
      readonly kind: "data";
      readonly region: string;
      readonly codePossible: boolean;
    }
  | { readonly kind: "unplaced" };

interface PlacedRegion {
  readonly start: bigint;
  readonly end: bigint;
  readonly name: string;
  readonly executableFileBytes: boolean;
  readonly placement: Exclude<KunaEntryPlacement, { kind: "unplaced" }>;
}

export type KunaInventoryLayout =
  | { readonly status: "not-applicable" }
  | { readonly status: "unavailable"; readonly reason: string }
  | {
      readonly status: "mach-o";
      readonly regions: readonly PlacedRegion[];
      readonly header: { readonly start: bigint; readonly end: bigint } | null;
    };

export const KUNA_LAYOUT_NOT_APPLICABLE: KunaInventoryLayout = Object.freeze({
  status: "not-applicable",
});

const VM_PROT_EXECUTE = 0x4;

const CODE = Object.freeze({ kind: "code" } as const);
const IMPORT_SLOT = Object.freeze({ kind: "import-slot" } as const);
const UNPLACED = Object.freeze({ kind: "unplaced" } as const);

const unavailable = (reason: string): KunaInventoryLayout => ({
  status: "unavailable",
  reason,
});

export const MACHO_LOAD_COMMAND_PREFIX: KunaInputPrefix = Object.freeze({
  probeBytes: 32,
  length: (head: Buffer) => {
    const declared = readMachoHeaderDeclarations(head, head.length);
    if (!declared.ok || declared.value === null)
      return Math.min(head.length, 32);
    const { headerSize, commandBytes } = declared.value;
    return commandBytes > MAX_LOAD_COMMAND_BYTES
      ? headerSize
      : headerSize + commandBytes;
  },
});

const sectionPlacement = (
  flags: number,
  name: string,
  executableSegment: boolean,
): PlacedRegion["placement"] => {
  const type = flags & SECTION_TYPE;
  if (
    (flags & (S_ATTR_PURE_INSTRUCTIONS | S_ATTR_SOME_INSTRUCTIONS)) !== 0 ||
    type === S_SYMBOL_STUBS
  )
    return CODE;
  if (IMPORT_SLOT_TYPES.has(type)) return IMPORT_SLOT;
  return { kind: "data", region: name, codePossible: executableSegment };
};

export const readKunaMachoLayout = async (head: {
  readonly bytes: number;
  readonly prefix: Buffer;
}): Promise<KunaInventoryLayout> => {
  const { bytes, prefix } = head;
  const declared = readBoundedMachoLoadCommandTableHeader(prefix, bytes);
  if (!declared.ok) return unavailable(declared.error.message);
  if (declared.value === null) return unavailable("it has no Mach-O header");
  const { headerSize, commandBytes } = declared.value;
  let commands: Awaited<ReturnType<typeof readMachoCommandNames>>["commands"];
  try {
    ({ commands } = await readMachoCommandNames(
      (offset, size) => Promise.resolve(prefix.subarray(offset, offset + size)),
      bytes,
      MAX_LOAD_COMMAND_BYTES,
      MAX_LAYOUT_RECORDS,
      undefined,
      declared.value,
    ));
  } catch (cause: unknown) {
    const failure = parseFailureFromCause(cause);
    if (failure !== undefined) return unavailable(failure.message);
    throw cause;
  }
  const name = (field: Uint8Array) =>
    decodeMachoFixedName(
      Buffer.from(field.buffer, field.byteOffset, field.byteLength),
    );
  const regions: PlacedRegion[] = [];
  let header: { start: bigint; end: bigint } | null = null;
  for (const { segment, sections } of commands) {
    if (segment === undefined) continue;
    if (header === null && segment.fileOffset === 0n && segment.fileSize > 0n)
      header = {
        start: segment.address,
        end: segment.address + BigInt(headerSize + commandBytes),
      };
    for (const section of sections ?? []) {
      if (section.size === 0n) continue;
      const region = `${name(section.segmentName)},${name(section.name)}`;
      const executableSegment = (segment.protection & VM_PROT_EXECUTE) !== 0;
      const end = section.address + section.size;
      const delta = section.address - segment.address;
      regions.push({
        start: section.address,
        end,
        name: region,
        executableFileBytes:
          executableSegment &&
          !isMachoZeroFillSection(section.flags) &&
          delta >= 0n &&
          BigInt(section.fileOffset) === segment.fileOffset + delta &&
          delta + section.size <= segment.fileSize &&
          end <= segment.address + segment.memorySize &&
          BigInt(section.fileOffset) + section.size <= BigInt(bytes),
        placement: sectionPlacement(section.flags, region, executableSegment),
      });
    }
  }
  regions.sort((left, right) =>
    left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
  );
  for (let index = 1; index < regions.length; index += 1) {
    const previous = regions[index - 1]!;
    const current = regions[index]!;
    if (current.start < previous.end)
      return unavailable(
        `sections ${previous.name} and ${current.name} overlap`,
      );
  }
  return { status: "mach-o", regions, header };
};

const regionAt = (
  regions: readonly PlacedRegion[],
  address: bigint,
): PlacedRegion | undefined => {
  const index =
    partitionPoint(
      regions.length,
      (middle) => regions[middle]!.start <= address,
    ) - 1;
  const found = index < 0 ? undefined : regions[index];
  return found !== undefined && address < found.end ? found : undefined;
};

export const kunaExecutableInstructionRegion = (
  layout: KunaInventoryLayout,
  address: string,
): string | undefined => {
  if (layout.status !== "mach-o") return undefined;
  const start = BigInt(address);
  if (start % 4n !== 0n) return undefined;
  const region = regionAt(layout.regions, start);
  return region?.executableFileBytes === true &&
    region.placement.kind !== "import-slot" &&
    start + 4n <= region.end
    ? region.name
    : undefined;
};

const placeAddress = (
  { regions, header }: Extract<KunaInventoryLayout, { status: "mach-o" }>,
  address: bigint,
): KunaEntryPlacement => {
  const region = regionAt(regions, address);
  if (region !== undefined) return region.placement;
  if (header !== null && address >= header.start && address < header.end)
    return { kind: "data", region: MACHO_HEADER_REGION, codePossible: false };
  return UNPLACED;
};

export type KunaSelectedPlacement =
  | KunaEntryPlacement
  | { readonly kind: "unclassified"; readonly reason: string }
  | { readonly kind: "not-applicable" };

const NOT_APPLICABLE = Object.freeze({ kind: "not-applicable" } as const);

export const placeKunaEntry = (
  layout: KunaInventoryLayout,
  entry: KunaInventoryFunction,
): KunaSelectedPlacement =>
  layout.status === "mach-o"
    ? placeAddress(layout, BigInt(entry.address))
    : layout.status === "unavailable"
      ? { kind: "unclassified", reason: layout.reason }
      : NOT_APPLICABLE;

export type KunaDataPlacement = Extract<KunaEntryPlacement, { kind: "data" }>;

interface KunaInventoryPlacements {
  readonly layout: KunaInventoryLayout;
  readonly data: ReadonlyMap<KunaInventoryFunction, KunaDataPlacement>;
  readonly unplaced: ReadonlySet<KunaInventoryFunction>;
}

export const placeKunaInventory = (
  inventory: readonly KunaInventoryFunction[],
  layout: KunaInventoryLayout,
): KunaInventoryPlacements => {
  const data = new Map<KunaInventoryFunction, KunaDataPlacement>();
  const unplaced = new Set<KunaInventoryFunction>();
  if (layout.status === "mach-o")
    for (const entry of inventory) {
      const placement = placeAddress(layout, BigInt(entry.address));
      if (placement.kind === "data") data.set(entry, placement);
      else if (placement.kind === "unplaced") unplaced.add(entry);
    }
  return { layout, data, unplaced };
};

const describeRegion = (region: string): string =>
  region === MACHO_HEADER_REGION
    ? `the ${MACHO_HEADER_REGION}`
    : `${region}, a Mach-O section whose attributes declare no instructions`;

const executableDataNote = (placement: KunaDataPlacement): string =>
  placement.codePossible
    ? " Its segment is executable, so that declaration alone does not prove the bytes are not code."
    : "";

export const kunaDataEntryMessage = (
  entry: KunaInventoryFunction,
  placement: KunaDataPlacement,
): string =>
  placement.codePossible
    ? `${entry.name} (${entry.address}) lies in ${describeRegion(placement.region)}, so REA's Kuna lane does not treat it as a procedure.${executableDataNote(placement)} address_name and xrefs accept its address.`
    : `${entry.name} (${entry.address}) lies in ${describeRegion(placement.region)}, so it is data that Kuna lists, not a procedure. address_name and xrefs accept its address.`;

export const kunaDataEntriesMessage = (
  selector: string,
  entries: readonly {
    readonly entry: KunaInventoryFunction;
    readonly placement: KunaDataPlacement;
  }[],
): string => {
  const addresses = entries.map(({ entry }) => entry.address).join(", ");
  return entries.some(({ placement }) => placement.codePossible)
    ? `${selector} names ${String(entries.length)} Kuna entries that lie in Mach-O data regions (${addresses}), so REA's Kuna lane treats none of them as a procedure. At least one lies in an executable segment, where a section declaration alone does not prove the bytes are not code. address_name and xrefs accept their addresses.`
    : `${selector} names ${String(entries.length)} Kuna entries that lie in Mach-O data regions (${addresses}); they are data, not procedures.`;
};

export const kunaDataEntryRemediation = (
  placement: KunaDataPlacement,
): string => dataRemediation("the data address", "it", placement.codePossible);

export const kunaDataEntriesRemediation = (
  placements: readonly KunaDataPlacement[],
): string =>
  dataRemediation(
    "the data addresses",
    "one",
    placements.some(({ codePossible }) => codePossible),
  );

const dataRemediation = (
  addresses: string,
  target: string,
  codePossible: boolean,
): string =>
  `Inspect ${addresses} with address_name or xrefs, or select a procedure entry from list_procedures.${
    codePossible
      ? ` To decode ${target} as code, open the target with the Ghidra provider.`
      : ""
  } Do not repeat the unchanged call.`;

export const kunaDataNameLimitation = (
  entry: KunaInventoryFunction,
  placement: KunaDataPlacement,
): string =>
  placement.codePossible
    ? `Kuna lists ${entry.name} in its function inventory, but ${entry.address} lies in ${describeRegion(placement.region)}, so REA treats the name as a data label.${executableDataNote(placement)}`
    : `Kuna lists ${entry.name} in its function inventory, but ${entry.address} lies in ${describeRegion(placement.region)}, so the name labels data.`;

export const kunaEntryLimitations = (
  layout: KunaInventoryLayout,
  placement: KunaSelectedPlacement,
): readonly string[] =>
  placement.kind === "unplaced" || placement.kind === "unclassified"
    ? kunaInventoryLimitations(
        layout,
        [],
        placement.kind === "unplaced" ? 1 : 0,
      )
    : [];

export const kunaInventoryLimitations = (
  layout: KunaInventoryLayout,
  omitted: readonly KunaDataPlacement[],
  unplaced: number,
): readonly string[] => {
  if (layout.status === "unavailable")
    return [
      `REA could not read the target's Mach-O section table (${layout.reason}), so Kuna's inventory is kept unclassified and may include data symbols.`,
    ];
  const limitations: string[] = [];
  if (omitted.length > 0) {
    const counts = new Map<string, number>();
    for (const { region } of omitted)
      counts.set(region, (counts.get(region) ?? 0) + 1);
    const one = omitted.length === 1;
    const entries = one ? "it" : "them";
    const omission = omitted.some(({ codePossible }) => codePossible)
      ? `REA leaves ${entries} out of the procedure inventory. For entries in sections mapped by executable segments, the absence of instruction flags leaves code status uncertain.`
      : `REA classifies ${entries} as data and leaves ${entries} out of the procedure inventory.`;
    limitations.push(
      `Kuna's inventory also lists ${String(omitted.length)} ${one ? "entry" : "entries"} in Mach-O data regions (${[
        ...counts,
      ]
        .map(([region, count]) => `${region}: ${String(count)}`)
        .join(
          "; ",
        )}): the header, or sections whose attributes declare no instructions. ${omission} address_name and xrefs still accept ${one ? "its address" : "their addresses"}.`,
    );
  }
  if (unplaced > 0) {
    const one = unplaced === 1;
    limitations.push(
      `${String(unplaced)} Kuna inventory ${one ? "entry lies" : "entries lie"} outside every Mach-O section and the header, so REA cannot tell whether ${one ? "it is" : "they are"} code or data and keeps ${one ? "it" : "them"}.`,
    );
  }
  return limitations;
};
