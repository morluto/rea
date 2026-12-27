export interface CoffSectionFixture {
  readonly name?: string;
  readonly data?: Buffer;
  readonly characteristics?: number;
  readonly relocations?: readonly {
    readonly address: number;
    readonly symbol: number;
    readonly type: number;
  }[];
  readonly relocationCount?: number;
}

export interface CoffSymbolFixture {
  readonly name: string;
  readonly value?: number;
  readonly section?: number;
  readonly storageClass?: number;
  readonly type?: number;
  readonly aux?: readonly Buffer[];
}

export interface CoffFixtureOptions {
  readonly machine?: number;
  readonly sections?: readonly CoffSectionFixture[];
  readonly symbols?: readonly CoffSymbolFixture[];
  readonly symbolCount?: number;
  readonly stringTableSize?: number;
  readonly omitStringTable?: boolean;
  readonly symbolTableOffset?: number;
}

const SHORT_NAME_BYTES = 8;
const CODE = 0x60000020;

export const sectionDefinitionAux = (
  fields: {
    length?: number;
    relocations?: number;
    checksum?: number;
    number?: number;
    selection?: number;
  } = {},
): Buffer => {
  const aux = Buffer.alloc(18);
  aux.writeUInt32LE(fields.length ?? 0, 0);
  aux.writeUInt16LE(fields.relocations ?? 0, 4);
  aux.writeUInt32LE(fields.checksum ?? 0, 8);
  aux.writeUInt16LE(fields.number ?? 0, 12);
  aux.writeUInt8(fields.selection ?? 0, 14);
  return aux;
};

export const coffFile = ({
  machine = 0x8664,
  sections = [{ name: ".text", data: Buffer.from([0xc3]) }],
  symbols = [],
  symbolCount,
  stringTableSize,
  omitStringTable = false,
  symbolTableOffset,
}: CoffFixtureOptions = {}): Buffer => {
  const strings: Buffer[] = [];
  let stringBytes = 4;
  const stringRef = (name: string): number => {
    const offset = stringBytes;
    const bytes = Buffer.from(`${name}\0`, "utf8");
    strings.push(bytes);
    stringBytes += bytes.length;
    return offset;
  };
  const headerBytes = 20 + sections.length * 40;
  let cursor = headerBytes;
  const placed = sections.map((section) => {
    const data = section.data ?? Buffer.alloc(0);
    const dataOffset = data.length === 0 ? 0 : cursor;
    cursor += data.length;
    const relocations = section.relocations ?? [];
    const relocationOffset = relocations.length === 0 ? 0 : cursor;
    cursor += relocations.length * 10;
    return { section, data, dataOffset, relocations, relocationOffset };
  });
  const tableOffset = symbolTableOffset ?? cursor;
  const slots = symbols.flatMap((symbol) => {
    const primary = Buffer.alloc(18);
    if (Buffer.byteLength(symbol.name) <= SHORT_NAME_BYTES)
      primary.write(symbol.name, 0, "utf8");
    else primary.writeUInt32LE(stringRef(symbol.name), 4);
    primary.writeUInt32LE(symbol.value ?? 0, 8);
    primary.writeInt16LE(symbol.section ?? 0, 12);
    primary.writeUInt16LE(symbol.type ?? 0, 14);
    primary.writeUInt8(symbol.storageClass ?? 2, 16);
    primary.writeUInt8(symbol.aux?.length ?? 0, 17);
    return [primary, ...(symbol.aux ?? [])];
  });
  const sectionHeaders = placed.map(
    ({ section, data, dataOffset, relocations, relocationOffset }) => {
      const header = Buffer.alloc(40);
      const name = section.name ?? ".text";
      if (Buffer.byteLength(name) <= SHORT_NAME_BYTES)
        header.write(name, 0, "utf8");
      else header.write(`/${stringRef(name)}`, 0, "utf8");
      header.writeUInt32LE(data.length, 16);
      header.writeUInt32LE(dataOffset, 20);
      header.writeUInt32LE(relocationOffset, 24);
      header.writeUInt16LE(section.relocationCount ?? relocations.length, 32);
      header.writeUInt32LE(section.characteristics ?? CODE, 36);
      return header;
    },
  );
  const header = Buffer.alloc(20);
  header.writeUInt16LE(machine, 0);
  header.writeUInt16LE(sections.length, 2);
  header.writeUInt32LE(0x5f000000, 4);
  header.writeUInt32LE(slots.length === 0 ? 0 : tableOffset, 8);
  header.writeUInt32LE(symbolCount ?? slots.length, 12);
  const table = Buffer.alloc(4);
  table.writeUInt32LE(stringTableSize ?? stringBytes, 0);
  return Buffer.concat([
    header,
    ...sectionHeaders,
    ...placed.flatMap(({ data, relocations }) => [
      data,
      ...relocations.map((relocation) => {
        const record = Buffer.alloc(10);
        record.writeUInt32LE(relocation.address, 0);
        record.writeUInt32LE(relocation.symbol, 4);
        record.writeUInt16LE(relocation.type, 8);
        return record;
      }),
    ]),
    ...slots,
    ...(omitStringTable ? [] : [table, ...strings]),
  ]);
};
