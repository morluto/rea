import type { PeSectionBytes, PeText } from "./PeSectionBytes.js";

const MAXIMUM_TYPE_NAME_BYTES = 4096;
const CLASS_TYPE_NAME = /^\.\?A[UVT][!-~\u{80}-\u{10ffff}]+@$/u;
const LOCATOR_BYTES = { 4: 20, 8: 24 } as const;
const BASE_DESCRIPTOR_BYTES = 24;
const NOT_VISIBLE = 0x1;
const NON_PUBLIC_BASE = 0x4;
const HAS_HIERARCHY = 0x40;

export interface RttiLocator {
  readonly rva: number;
  readonly objectOffset: number;
  readonly constructorDisplacement: number;
  readonly descriptorRva: number;
  readonly hierarchyRva: number;
}

export interface RttiBase {
  readonly descriptorRva: number;
  readonly hierarchyRva: number | null;
  readonly depth: number;
  readonly offset: number;
  readonly virtualBase: {
    readonly pointerOffset: number;
    readonly tableOffset: number;
  } | null;
  readonly accessible: boolean;
}

const reference = (sections: PeSectionBytes, rva: number): number | null =>
  sections.pointerBytes === 8 ? sections.u32(rva) : sections.pointer(rva);

export const readRttiTypeName = (
  sections: PeSectionBytes,
  descriptorRva: number,
): PeText | null => {
  const name = sections.cString(
    descriptorRva + 2 * sections.pointerBytes,
    MAXIMUM_TYPE_NAME_BYTES,
  );
  return name !== null && CLASS_TYPE_NAME.test(name.text) ? name : null;
};

export const readRttiLocator = (
  sections: PeSectionBytes,
  rva: number,
): RttiLocator | null => {
  const wide = sections.pointerBytes === 8;
  if (
    sections.u32(rva) !== (wide ? 1 : 0) ||
    sections.sectionAt(rva, LOCATOR_BYTES[sections.pointerBytes]) ===
      undefined ||
    (wide && sections.u32(rva + 20) !== rva)
  )
    return null;
  const descriptorRva = reference(sections, rva + 12);
  const hierarchyRva = reference(sections, rva + 16);
  return descriptorRva === null || hierarchyRva === null
    ? null
    : {
        rva,
        objectOffset: sections.u32(rva + 4)!,
        constructorDisplacement: sections.u32(rva + 8)!,
        descriptorRva,
        hierarchyRva,
      };
};

export const readRttiBases = (
  sections: PeSectionBytes,
  descriptorRva: number,
  hierarchyRva: number,
  admit: (records: number) => void,
): readonly RttiBase[] | null => {
  const count = sections.u32(hierarchyRva + 8);
  const array = reference(sections, hierarchyRva + 12);
  if (
    sections.u32(hierarchyRva) !== 0 ||
    count === null ||
    count === 0 ||
    array === null ||
    sections.sectionAt(array, count * 4) === undefined
  )
    return null;
  admit(count);
  const bases: RttiBase[] = [];
  const ends: number[] = [];
  for (let index = 0; index < count; index++) {
    const rva = reference(sections, array + index * 4);
    if (
      rva === null ||
      sections.sectionAt(rva, BASE_DESCRIPTOR_BYTES) === undefined
    )
      return null;
    const base = reference(sections, rva);
    const end = index + 1 + sections.u32(rva + 4)!;
    while (ends.length > 0 && ends.at(-1)! <= index) ends.pop();
    if (base === null || end > (ends.at(-1) ?? count)) return null;
    if (index === 0) {
      if (base !== descriptorRva || end !== count) return null;
    } else {
      const pointerOffset = sections.i32(rva + 12)!;
      const attributes = sections.u32(rva + 20)!;
      bases.push({
        descriptorRva: base,
        hierarchyRva:
          (attributes & HAS_HIERARCHY) === 0
            ? null
            : reference(sections, rva + 24),
        depth: ends.length,
        offset: sections.i32(rva + 8)!,
        virtualBase:
          pointerOffset === -1
            ? null
            : { pointerOffset, tableOffset: sections.i32(rva + 16)! },
        accessible: (attributes & (NOT_VISIBLE | NON_PUBLIC_BASE)) === 0,
      });
    }
    ends.push(end);
  }
  return bases;
};
