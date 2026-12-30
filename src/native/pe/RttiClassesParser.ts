import type { PrefixedByteSource } from "../../domain/byteSource.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import {
  CPP_CLASS_LIMITATIONS,
  type CppClass,
  type CppVftable,
  type InspectCppClassesInput,
  type RttiClasses,
} from "../../domain/native/cppClasses.js";
import { readMsvcTypeName } from "../../domain/native/msvcTypeName.js";
import {
  cppRecordBudget,
  type AdmitCppRecords,
} from "../cpp/CppRecordBudget.js";
import {
  readRttiBases,
  readRttiLocator,
  readRttiTypeName,
  type RttiBase,
  type RttiLocator,
} from "./MsvcRtti.js";
import { PeBaseRelocations } from "./PeBaseRelocations.js";
import { resolvePeCodeTarget, type PeCodeTarget } from "./PeCodeStub.js";
import {
  isPeImportSlot,
  NO_PE_IMPORTS,
  peImportTarget,
  readPeImportSlots,
} from "./PeImportSlots.js";
import type { PeCodeSections, PeSectionBytes } from "./PeSectionBytes.js";

const TYPE_NAME_PREFIX = 0x413f2e;
const CLASS_TAGS = { U: "struct", V: "class", T: "union" } as const;

interface Vftable {
  readonly rva: number;
  readonly locator: RttiLocator;
  readonly slots: readonly number[];
}

interface Descriptor {
  readonly rva: number;
  readonly typeName: string;
  readonly utf8: boolean;
  readonly vftables: Vftable[];
  hierarchy: "not-found" | "unreadable" | readonly RttiBase[];
}

type Descriptors = ReadonlyMap<number, Descriptor>;

const collectDescriptors = async (
  sections: PeSectionBytes,
  admit: AdmitCppRecords,
  signal: AbortSignal | undefined,
): Promise<Descriptors> => {
  const descriptors = new Map<number, Descriptor>();
  const { pointerBytes } = sections;
  await sections.eachPointerSlot(signal, (section, offset) => {
    if ((section.reader.u32(offset) & 0xffffff) !== TYPE_NAME_PREFIX) return;
    const rva = section.start + offset - 2 * pointerBytes;
    const typeInfo = sections.pointer(rva);
    if (
      typeInfo === null ||
      sections.sectionAt(typeInfo) === undefined ||
      !sections.isNull(rva + pointerBytes)
    )
      return;
    const encoded = readRttiTypeName(sections, rva);
    if (encoded === null) return;
    admit();
    descriptors.set(rva, {
      rva,
      typeName: encoded.text,
      utf8: encoded.utf8,
      vftables: [],
      hierarchy: "not-found",
    });
  });
  return descriptors;
};

const collectVftables = async (
  sections: PeSectionBytes,
  relocations: PeBaseRelocations | null,
  descriptors: Descriptors,
  admit: AdmitCppRecords,
  signal: AbortSignal | undefined,
): Promise<void> => {
  if (descriptors.size === 0) return;
  const { pointerBytes } = sections;
  const pointerAt = (rva: number): number | null =>
    relocations?.has(rva) === false ? null : sections.pointer(rva);
  const locatorAt = (rva: number): RttiLocator | null => {
    const target = pointerAt(rva);
    const locator = target === null ? null : readRttiLocator(sections, target);
    return locator !== null && descriptors.has(locator.descriptorRva)
      ? locator
      : null;
  };
  const functionAt = (rva: number): number | null => {
    const target = pointerAt(rva);
    return target !== null &&
      sections.executable(target) &&
      locatorAt(rva) === null
      ? target
      : null;
  };
  await sections.eachPointerSlot(signal, (section, offset) => {
    if (sections.pointerIn(section, offset) === null) return;
    const field = section.start + offset;
    const locator = locatorAt(field);
    if (locator === null) return;
    const slots: number[] = [];
    let slot = functionAt(field + pointerBytes);
    while (slot !== null) {
      admit();
      slots.push(slot);
      slot = functionAt(field + (slots.length + 1) * pointerBytes);
    }
    if (slots.length === 0) return;
    admit();
    descriptors
      .get(locator.descriptorRva)!
      .vftables.push({ rva: field + pointerBytes, locator, slots });
  });
};

const readHierarchies = (
  sections: PeSectionBytes,
  descriptors: Descriptors,
  admit: AdmitCppRecords,
): void => {
  const pending = [...descriptors.values()].flatMap(({ rva, vftables }) =>
    vftables
      .slice(0, 1)
      .map(({ locator }) => ({ rva, hierarchyRva: locator.hierarchyRva })),
  );
  for (const { rva, hierarchyRva } of pending) {
    const descriptor = descriptors.get(rva)!;
    if (descriptor.hierarchy !== "not-found") continue;
    const bases = readRttiBases(sections, rva, hierarchyRva, admit);
    descriptor.hierarchy =
      bases?.every((base) => descriptors.has(base.descriptorRva)) === true
        ? bases
        : "unreadable";
    for (const base of bases ?? [])
      if (
        base.hierarchyRva !== null &&
        descriptors.get(base.descriptorRva)?.hierarchy === "not-found"
      )
        pending.push({
          rva: base.descriptorRva,
          hierarchyRva: base.hierarchyRva,
        });
  }
};

interface NamedClass {
  readonly index: number;
  readonly descriptor: Descriptor;
  readonly tag: CppClass["tag"];
  readonly name: string;
  readonly decoded: boolean;
}

const nameClass = (descriptor: Descriptor, index: number): NamedClass => {
  const { typeName } = descriptor;
  const name = readMsvcTypeName(typeName)?.name;
  return {
    index,
    descriptor,
    tag: CLASS_TAGS[typeName.charAt(3) as keyof typeof CLASS_TAGS],
    name: name ?? typeName,
    decoded: name !== undefined,
  };
};

export const parseRttiClassesFromHandle = async (
  source: PrefixedByteSource,
  artifact: RttiClasses["artifact"],
  { pe, sections }: PeCodeSections,
  input: InspectCppClassesInput,
  signal?: AbortSignal,
): Promise<RttiClasses> => {
  const admit = cppRecordBudget(input.max_records);
  const descriptors = await collectDescriptors(sections, admit, signal);
  const relocations = await PeBaseRelocations.load(source, {
    pe,
    sections,
  });
  await collectVftables(sections, relocations, descriptors, admit, signal);
  readHierarchies(sections, descriptors, admit);

  const classes = [...descriptors.values()]
    .sort((left, right) => left.rva - right.rva)
    .map(nameClass);
  const byDescriptor = new Map(classes.map((row) => [row.descriptor.rva, row]));
  const target = (slot: number): PeCodeTarget =>
    resolvePeCodeTarget(sections, pe.pe_machine, slot);
  const { name: text = "" } = input;
  const wanted =
    input.function_address === undefined
      ? undefined
      : Number(input.function_address);
  const selected = classes.filter(
    ({ name, descriptor }) =>
      name.includes(text) &&
      (wanted === undefined ||
        descriptor.vftables.some(({ slots }) =>
          slots.some((slot) => slot === wanted || target(slot).rva === wanted),
        )),
  );
  const page = selected.slice(input.offset, input.offset + input.limit);
  const next = input.offset + page.length;

  const targets = new Map(
    input.slots
      ? page.flatMap(({ descriptor }) =>
          descriptor.vftables.map(
            ({ rva, slots }) => [rva, slots.map(target)] as const,
          ),
        )
      : [],
  );
  const imports = [...targets.values()].some((slots) =>
    slots.some(({ importSlotRva }) => importSlotRva !== null),
  )
    ? await readPeImportSlots(source, artifact, signal)
    : NO_PE_IMPORTS;
  let importsKnown = true;
  const slotFacts = (
    rva: number,
  ): Pick<CppVftable, "slots" | "imported_slots"> => {
    const found = targets.get(rva);
    if (found === undefined) return {};
    const imported = found.flatMap(({ importSlotRva }, slot) => {
      if (importSlotRva === null || !isPeImportSlot(imports, importSlotRva))
        return [];
      importsKnown &&= imports.slots.has(importSlotRva);
      return [{ slot, ...peImportTarget(imports, importSlotRva) }];
    });
    return {
      slots: found.map((slot) => hex(slot.rva)),
      ...(imported.length === 0 ? {} : { imported_slots: imported }),
    };
  };

  const rows = page.map(({ index, tag, name, descriptor }): CppClass => {
    const { hierarchy } = descriptor;
    return {
      index,
      tag,
      name,
      type_name: descriptor.typeName,
      type_descriptor_rva: hex(descriptor.rva),
      hierarchy: typeof hierarchy === "string" ? hierarchy : "read",
      bases:
        typeof hierarchy === "string"
          ? []
          : hierarchy.map((base) => {
              const { index: baseIndex, name: baseName } = byDescriptor.get(
                base.descriptorRva,
              )!;
              return {
                index: baseIndex,
                name: baseName,
                depth: base.depth,
                offset: base.offset,
                virtual:
                  base.virtualBase === null
                    ? null
                    : {
                        vbtable_pointer_offset: base.virtualBase.pointerOffset,
                        vbtable_offset: base.virtualBase.tableOffset,
                      },
                accessible: base.accessible,
              };
            }),
      vftables: descriptor.vftables.map(({ rva, locator, slots }) => ({
        rva: hex(rva),
        locator_rva: hex(locator.rva),
        object_offset: locator.objectOffset,
        constructor_displacement: locator.constructorDisplacement,
        slot_count: slots.length,
        ...slotFacts(rva),
      })),
    };
  });

  const count = (matches: (row: Descriptor) => boolean): number =>
    classes.filter(({ descriptor }) => matches(descriptor)).length;
  const unreadable = count(({ hierarchy }) => hierarchy === "unreadable");
  return {
    source: "msvc-rtti",
    artifact,
    format: pe.bits === 64 ? "pe32-plus" : "pe32",
    machine: pe.pe_machine,
    image_base: hex(pe.image_base),
    address_space: "rva",
    coverage: {
      status:
        unreadable === 0 && importsKnown && !sections.overlapping
          ? "complete"
          : "partial",
      total_classes: classes.length,
      classes_with_vftable: count(({ vftables }) => vftables.length > 0),
      unknown_hierarchies: count(
        ({ hierarchy }) => typeof hierarchy === "string",
      ),
      vftables: classes.reduce(
        (total, { descriptor }) => total + descriptor.vftables.length,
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
    limitations: [
      CPP_CLASS_LIMITATIONS.scope,
      ...(classes.length === 0
        ? [CPP_CLASS_LIMITATIONS.none]
        : [
            CPP_CLASS_LIMITATIONS.slots,
            ...(relocations === null ? [CPP_CLASS_LIMITATIONS.fixed] : []),
          ]),
      ...(classes.every(({ decoded }) => decoded)
        ? []
        : [CPP_CLASS_LIMITATIONS.names]),
      ...(classes.every(({ descriptor }) => descriptor.utf8)
        ? []
        : [CPP_CLASS_LIMITATIONS.encoding]),
      ...(unreadable === 0 ? [] : [CPP_CLASS_LIMITATIONS.hierarchy]),
      ...(importsKnown ? [] : [CPP_CLASS_LIMITATIONS.imports]),
      ...(sections.overlapping ? [CPP_CLASS_LIMITATIONS.overlap] : []),
    ],
  };
};
