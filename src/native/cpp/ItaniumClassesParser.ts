import type { ByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  CPP_CLASS_LIMITATIONS,
  type InspectCppClassesInput,
  type ItaniumClass,
  type ItaniumClasses,
} from "../../domain/native/cppClasses.js";
import { readItaniumTypeName } from "../../domain/native/itaniumTypeName.js";
import { ElfPointerImage } from "../elf/ElfPointerImage.js";
import { cppRecordBudget, type AdmitCppRecords } from "./CppRecordBudget.js";
import {
  findTypeInfoKinds,
  readItaniumTypeInfo,
  readItaniumVftable,
  type ItaniumBase,
  type ItaniumSlot,
  type ItaniumTypeInfo,
  type ItaniumVftable,
} from "./ItaniumRtti.js";

interface Class extends ItaniumTypeInfo {
  readonly index: number;
  readonly name: string;
  readonly decoded: boolean;
  readonly vftables: ItaniumVftable[];
}

const readableName = (encoded: string): string =>
  readItaniumTypeName(encoded) ?? encoded;

const collectClasses = async (
  image: ElfPointerImage,
  admit: AdmitCppRecords,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<number, Class>> => {
  const kindAt = await findTypeInfoKinds(image, signal);
  const found: ItaniumTypeInfo[] = [];
  await image.eachPointer(signal, (address) => {
    const kind = kindAt(address);
    const info =
      kind === undefined
        ? null
        : readItaniumTypeInfo(image, address, kind, admit);
    if (info !== null) found.push(info);
  });
  const classes = new Map(
    found
      .sort((left, right) => left.address - right.address)
      .map((info, index): [number, Class] => {
        const name = readItaniumTypeName(info.typeName);
        return [
          info.address,
          {
            ...info,
            index,
            name: name ?? info.typeName.replace(/^\*/u, ""),
            decoded: name !== null,
            vftables: [],
          },
        ];
      }),
  );
  if (classes.size === 0) return classes;
  await image.eachPointer(signal, (address) => {
    const vftable = readItaniumVftable(
      image,
      address,
      (target) => classes.has(target),
      admit,
    );
    if (vftable !== null) classes.get(vftable.typeInfo)!.vftables.push(vftable);
  });
  return classes;
};

const baseFacts = (
  { target, symbol, offset, virtual, public: accessible }: ItaniumBase,
  classes: ReadonlyMap<number, Class>,
): ItaniumClass["bases"][number] | null => {
  const known = target === null ? undefined : classes.get(target);
  if (known === undefined && symbol === null) return null;
  return {
    index: known?.index ?? null,
    name: known?.name ?? readableName(symbol!),
    offset: virtual ? null : offset,
    virtual: virtual ? { vftable_offset: offset } : null,
    accessible,
  };
};

const slotAddresses = (slots: readonly ItaniumSlot[]): (string | null)[] =>
  slots.map((slot) => (typeof slot === "number" ? hex(slot) : null));

const vftableFacts = (
  { address, objectOffset, slots, possibleSlots }: ItaniumVftable,
  listed: boolean,
): ItaniumClass["vftables"][number] => {
  const imported = slots.flatMap((slot, index) =>
    slot !== null && typeof slot === "object"
      ? [{ slot: index, symbol: slot.symbol }]
      : [],
  );
  return {
    address: hex(address),
    object_offset: objectOffset,
    slot_count: slots.length,
    ...(possibleSlots === null
      ? {}
      : {
          possible_slots: {
            first: possibleSlots.first,
            count: possibleSlots.functions.length,
            ...(listed
              ? { slots: slotAddresses(possibleSlots.functions) }
              : {}),
          },
        }),
    ...(listed
      ? {
          slots: slotAddresses(slots),
          ...(imported.length === 0 ? {} : { imported_slots: imported }),
        }
      : {}),
  };
};

export const parseItaniumClassesFromHandle = async (
  source: ByteSource,
  artifact: ItaniumClasses["artifact"],
  operation: string,
  input: InspectCppClassesInput,
  signal?: AbortSignal,
): Promise<ItaniumClasses> => {
  const admit = cppRecordBudget(input.max_records);
  const image = await ElfPointerImage.load(source, operation, admit, signal);
  const byAddress = await collectClasses(image, admit, signal);
  const classes = [...byAddress.values()];

  const { name: text = "", function_address: address } = input;
  const wanted =
    address === undefined ? undefined : image.codeAddress(Number(address));
  const selected = classes.filter(
    ({ name, vftables }) =>
      name.includes(text) &&
      (wanted === undefined ||
        vftables.some(
          ({ slots, possibleSlots }) =>
            slots.includes(wanted) ||
            possibleSlots?.functions.includes(wanted) === true,
        )),
  );
  const page = selected.slice(input.offset, input.offset + input.limit);
  const next = input.offset + page.length;
  const unreadable = new Set(
    classes
      .filter(
        ({ bases }) =>
          bases?.every((base) => baseFacts(base, byAddress) !== null) !== true,
      )
      .map(({ index }) => index),
  );
  const rows = page.map((row): ItaniumClass => {
    const known = !unreadable.has(row.index);
    return {
      index: row.index,
      name: row.name,
      type_name: row.typeName,
      type_info_address: hex(row.address),
      hierarchy: known ? "read" : "unreadable",
      bases: known ? row.bases!.map((base) => baseFacts(base, byAddress)!) : [],
      vftables: row.vftables.map((vftable) =>
        vftableFacts(vftable, input.slots),
      ),
    };
  });

  const { container, issues } = image;
  const openEnded = classes.some(({ vftables }) =>
    vftables.some(({ possibleSlots }) => possibleSlots !== null),
  );
  const limitations = [
    [true, CPP_CLASS_LIMITATIONS.elf_scope],
    [classes.length === 0, CPP_CLASS_LIMITATIONS.elf_none],
    [classes.length > 0, CPP_CLASS_LIMITATIONS.elf_slots],
    [openEnded, CPP_CLASS_LIMITATIONS.elf_possible_slots],
    [image.fixed && classes.length > 0, CPP_CLASS_LIMITATIONS.fixed],
    [classes.some(({ decoded }) => !decoded), CPP_CLASS_LIMITATIONS.names],
    [classes.some(({ utf8 }) => !utf8), CPP_CLASS_LIMITATIONS.encoding],
    [unreadable.size > 0, CPP_CLASS_LIMITATIONS.hierarchy],
    [issues.length > 0, CPP_CLASS_LIMITATIONS.elf_relocations],
  ] as const;
  return {
    source: "itanium-rtti",
    artifact,
    format: "elf",
    bits: container.bits,
    byte_order: container.byte_order,
    machine: container.elf.machine,
    address_space: "virtual",
    coverage: {
      status:
        unreadable.size === 0 && issues.length === 0 && !openEnded
          ? "complete"
          : "partial",
      total_classes: classes.length,
      classes_with_vftable: classes.filter(
        ({ vftables }) => vftables.length > 0,
      ).length,
      unknown_hierarchies: unreadable.size,
      vftables: classes.reduce(
        (total, { vftables }) => total + vftables.length,
        0,
      ),
    },
    page: {
      kind: "rtti",
      offset: input.offset,
      limit: input.limit,
      returned: page.length,
      total: selected.length,
      next_offset: next < selected.length ? next : null,
    },
    classes: rows,
    limitations: limitations.flatMap(([applies, limitation]) =>
      applies ? [limitation] : [],
    ),
  };
};
