import { integerWriter } from "../BinaryInteger.fixture.js";

export interface ElfFixtureSection {
  readonly name: string;
  readonly type: number;
  readonly body: Buffer;
  readonly flags?: number;
  readonly align?: number;
}

/** Build a fixture with the section table before the packed section bodies. */
export const elfSectionTableFixture = (
  sections: readonly ElfFixtureSection[],
  options: {
    readonly bits: 32 | 64;
    readonly little: boolean;
    readonly type: number;
    readonly machine: number;
    readonly sectionNames?: boolean;
    readonly trailer?: Buffer;
  },
): Buffer => {
  const { bits, little, type, machine, sectionNames, trailer } = options;
  const labels = new Set([...sections.map(({ name }) => name), ".shstrtab"]);
  const nameOffsets = new Map<string, number>();
  const nameParts = [Buffer.alloc(1)];
  let nameOffset = 1;
  for (const label of labels) {
    const encoded = Buffer.from(`${label}\0`, "latin1");
    nameOffsets.set(label, nameOffset);
    nameParts.push(encoded);
    nameOffset += encoded.length;
  }
  const names = Buffer.concat(nameParts);
  const wide = bits === 64;
  const headerSize = wide ? 64 : 52;
  const entrySize = wide ? 64 : 40;
  const sectionCount = sections.length + 2;
  let cursor = headerSize + sectionCount * entrySize;
  const placed = sections.map((section) => {
    const offset = cursor;
    cursor += section.body.length;
    return { section, offset };
  });
  const namesOffset = cursor;
  const trailerOffset = namesOffset + names.length;
  const bytes = Buffer.alloc(trailerOffset + (trailer?.length ?? 0));
  const { u16, u32, ptr } = integerWriter(bytes, bits, little);
  bytes.writeUInt32LE(0x464c457f, 0);
  bytes[4] = wide ? 2 : 1;
  bytes[5] = little ? 1 : 2;
  bytes[6] = 1;
  u16(16, type);
  u16(18, machine);
  u32(20, 1);
  u16(wide ? 52 : 40, headerSize);
  u16(wide ? 54 : 42, wide ? 56 : 32);
  ptr(wide ? 40 : 32, headerSize);
  u16(wide ? 58 : 46, entrySize);
  u16(wide ? 60 : 48, sectionCount);
  u16(wide ? 62 : 50, sectionNames === false ? 0 : sectionCount - 1);
  const writeSection = (
    index: number,
    offset: number,
    { name, type, body, flags = 0, align = 1 }: ElfFixtureSection,
  ): void => {
    const at = headerSize + index * entrySize;
    u32(at, nameOffsets.get(name) ?? 0);
    u32(at + 4, type);
    ptr(at + 8, flags);
    ptr(at + (wide ? 24 : 16), offset);
    ptr(at + (wide ? 32 : 20), body.length);
    ptr(at + (wide ? 48 : 32), align);
    body.copy(bytes, offset);
  };
  placed.forEach(({ section, offset }, index) =>
    writeSection(index + 1, offset, section),
  );
  writeSection(sectionCount - 1, namesOffset, {
    name: ".shstrtab",
    type: 3,
    body: names,
  });
  trailer?.copy(bytes, trailerOffset);
  return bytes;
};
