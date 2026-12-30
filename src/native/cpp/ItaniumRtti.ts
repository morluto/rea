import type { AdmitCppRecords } from "./CppRecordBudget.js";
import type { ElfPointerImage } from "../elf/ElfPointerImage.js";

const ABI_CLASSES = {
  root: "N10__cxxabiv117__class_type_infoE",
  single: "N10__cxxabiv120__si_class_type_infoE",
  multiple: "N10__cxxabiv121__vmi_class_type_infoE",
} as const;
type TypeInfoKind = keyof typeof ABI_CLASSES;

const TYPE_NAME = /^\*?[A-Za-z0-9_$.\u{80}-\u{10ffff}]+$/u;
const MAXIMUM_TYPE_NAME_BYTES = 4096;
const PURE_VIRTUAL_SYMBOL = "__cxa_pure_virtual";
const EMPTY_DESTRUCTOR_SLOTS = 2;
const VIRTUAL_BASE = 1;
const PUBLIC_BASE = 2;
const OFFSET_UNIT = 256;
const MAXIMUM_OBJECT_OFFSET = 0x7fffffff;

export interface ItaniumBase {
  readonly target: number | null;
  readonly symbol: string | null;
  readonly offset: number;
  readonly virtual: boolean;
  readonly public: boolean;
}

export interface ItaniumTypeInfo {
  readonly address: number;
  readonly typeName: string;
  readonly utf8: boolean;
  readonly bases: readonly ItaniumBase[] | null;
}

export type ItaniumSlot = number | { readonly symbol: string } | null;

export interface ItaniumVftable {
  readonly address: number;
  readonly typeInfo: number;
  readonly objectOffset: number;
  readonly slots: readonly ItaniumSlot[];
  readonly possibleSlots: {
    readonly first: number;
    readonly functions: readonly ItaniumSlot[];
  } | null;
}

type TypeInfoKindAt = (address: number) => TypeInfoKind | undefined;

const kindOfSymbol = new Map(
  Object.entries(ABI_CLASSES).map(([kind, name]) => [
    `_ZTV${name}`,
    kind as TypeInfoKind,
  ]),
);

const functionAt = (image: ElfPointerImage, address: number): ItaniumSlot => {
  const code = image.codeAt(address);
  if (code !== null) return code;
  const imported = image.importedAt(address);
  return imported?.addend === 0 && imported.symbol !== null
    ? { symbol: imported.symbol }
    : null;
};

const linkedRuntimeVftables = async (
  image: ElfPointerImage,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<number, TypeInfoKind>> => {
  const { wordBytes } = image;
  const names = new Map(
    Object.entries(ABI_CLASSES).flatMap(([kind, name]) =>
      image
        .addressesOfTypeName(name)
        .map((address) => [address, kind as TypeInfoKind] as const),
    ),
  );
  const records = new Map<number, TypeInfoKind>();
  const vftables = new Map<number, TypeInfoKind>();
  if (names.size === 0) return vftables;
  await image.eachPointer(signal, (address) => {
    const kind = names.get(image.pointerAt(address) ?? 0);
    if (kind !== undefined) records.set(address - wordBytes, kind);
  });
  await image.eachPointer(signal, (address) => {
    const kind = records.get(image.pointerAt(address) ?? 0);
    if (kind !== undefined && functionAt(image, address + wordBytes) !== null)
      vftables.set(address + wordBytes, kind);
  });
  return vftables;
};

export const findTypeInfoKinds = async (
  image: ElfPointerImage,
  signal: AbortSignal | undefined,
): Promise<TypeInfoKindAt> => {
  const prefixBytes = 2 * image.wordBytes;
  const linked = await linkedRuntimeVftables(image, signal);
  return (address) => {
    const imported = image.importedAt(address);
    if (imported !== undefined)
      return imported.addend === prefixBytes && imported.symbol !== null
        ? kindOfSymbol.get(imported.symbol)
        : undefined;
    const target = image.pointerAt(address);
    if (target === null) return undefined;
    const copied = image.symbolCopiedTo(target - prefixBytes);
    return copied === undefined ? linked.get(target) : kindOfSymbol.get(copied);
  };
};

const baseAt = (
  image: ElfPointerImage,
  field: number,
  offset: number,
  flags: number,
): ItaniumBase => {
  const target = image.pointerAt(field);
  const symbol =
    target === null
      ? image.importedAt(field)?.symbol
      : image.symbolCopiedTo(target);
  return {
    target,
    symbol: symbol?.startsWith("_ZTI") === true ? symbol.slice(4) : null,
    offset,
    virtual: (flags & VIRTUAL_BASE) !== 0,
    public: (flags & PUBLIC_BASE) !== 0,
  };
};

const readBases = (
  image: ElfPointerImage,
  kind: TypeInfoKind,
  fields: number,
  admit: AdmitCppRecords,
): readonly ItaniumBase[] | null => {
  if (kind === "root") return [];
  if (kind === "single") {
    admit();
    return [baseAt(image, fields, 0, PUBLIC_BASE)];
  }
  const entryBytes = 2 * image.wordBytes;
  const count = image.u32(fields + 4);
  const table = fields + 8;
  if (
    count === null ||
    count === 0 ||
    image.offsetOf(table, count * entryBytes) === null
  )
    return null;
  admit(count);
  const bases = Array.from({ length: count }, (_, index) => {
    const field = table + index * entryBytes;
    const packed = image.integerAt(field + image.wordBytes);
    if (packed === null || !Number.isSafeInteger(packed)) return null;
    const flags = ((packed % OFFSET_UNIT) + OFFSET_UNIT) % OFFSET_UNIT;
    return baseAt(image, field, (packed - flags) / OFFSET_UNIT, flags);
  });
  return bases.every((base) => base !== null) ? bases : null;
};

export const readItaniumTypeInfo = (
  image: ElfPointerImage,
  address: number,
  kind: TypeInfoKind,
  admit: AdmitCppRecords,
): ItaniumTypeInfo | null => {
  const { wordBytes } = image;
  const name = image.pointerAt(address + wordBytes);
  const encoded =
    name === null ? null : image.text(name, MAXIMUM_TYPE_NAME_BYTES);
  if (encoded === null || !TYPE_NAME.test(encoded.text)) return null;
  admit();
  return {
    address,
    typeName: encoded.text,
    utf8: encoded.utf8,
    bases: readBases(image, kind, address + 2 * wordBytes, admit),
  };
};

const functionsFrom = (
  image: ElfPointerImage,
  address: number,
  admit: AdmitCppRecords,
): readonly ItaniumSlot[] => {
  const slots: ItaniumSlot[] = [];
  let slot = functionAt(image, address);
  while (slot !== null) {
    admit();
    slots.push(slot);
    slot = functionAt(image, address + slots.length * image.wordBytes);
  }
  return slots;
};

const isPureVirtual = (slot: ItaniumSlot): boolean =>
  slot !== null &&
  typeof slot === "object" &&
  slot.symbol === PURE_VIRTUAL_SYMBOL;

const emptySlotsAt = (image: ElfPointerImage, address: number): number => {
  let empty = 0;
  while (image.integerAt(address + empty * image.wordBytes) === 0) empty += 1;
  return empty;
};

const readSlots = (
  image: ElfPointerImage,
  address: number,
  admit: AdmitCppRecords,
): Pick<ItaniumVftable, "slots" | "possibleSlots"> => {
  const { wordBytes } = image;
  const slots = functionsFrom(image, address, admit);
  const gap = address + slots.length * wordBytes;
  const empty = emptySlotsAt(image, gap);
  const functions =
    empty === 0 ? [] : functionsFrom(image, gap + empty * wordBytes, admit);
  if (functions.length === 0) return { slots, possibleSlots: null };
  if (
    empty === EMPTY_DESTRUCTOR_SLOTS &&
    (slots.length === 0 || [slots, functions].flat().some(isPureVirtual))
  ) {
    admit(empty);
    return { slots: [...slots, null, null, ...functions], possibleSlots: null };
  }
  return { slots, possibleSlots: { first: slots.length + empty, functions } };
};

export const readItaniumVftable = (
  image: ElfPointerImage,
  field: number,
  isTypeInfo: (address: number) => boolean,
  admit: AdmitCppRecords,
): ItaniumVftable | null => {
  const typeInfo = image.pointerAt(field);
  if (typeInfo === null || !isTypeInfo(typeInfo)) return null;
  const { wordBytes } = image;
  const offsetToTop = image.integerAt(field - wordBytes);
  if (
    offsetToTop === null ||
    offsetToTop > 0 ||
    offsetToTop < -MAXIMUM_OBJECT_OFFSET
  )
    return null;
  const address = field + wordBytes;
  const { slots, possibleSlots } = readSlots(image, address, admit);
  if (slots.length === 0) return null;
  admit();
  return {
    address,
    typeInfo,
    objectOffset: Math.abs(offsetToTop),
    slots,
    possibleSlots,
  };
};
