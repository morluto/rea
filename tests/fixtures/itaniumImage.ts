export type ElfFixtureMachine = "x86_64" | "aarch64" | "arm" | "x86";

export interface ItaniumFixtureBase {
  readonly type: string;
  readonly offset?: number;
  readonly virtual?: boolean;
  readonly hidden?: boolean;
  readonly imported?: boolean;
}

export type ItaniumFixtureSlot = "code" | null | { readonly symbol: string };

export interface ItaniumFixtureClass {
  readonly type: string;
  readonly bases?: readonly ItaniumFixtureBase[];
  readonly vftables?: readonly {
    readonly objectOffset?: number;
    readonly slots: readonly ItaniumFixtureSlot[];
    readonly followedByUntyped?: number;
  }[];
}

export interface ItaniumFixtureOptions {
  readonly machine?: ElfFixtureMachine;
  readonly runtime?: "imported" | "copied" | "linked";
  readonly unknownRelocation?: boolean;
  readonly executableData?: boolean;
  readonly farOffset?: number;
}

const MACHINES = {
  x86_64: { id: 62, bits: 64, relative: 8, absolute: 1, copy: 5 },
  aarch64: { id: 183, bits: 64, relative: 1027, absolute: 257, copy: 1024 },
  arm: { id: 40, bits: 32, relative: 23, absolute: 2, copy: 20 },
  x86: { id: 3, bits: 32, relative: 8, absolute: 1, copy: 5 },
} as const;

const RUNTIME = {
  root: "N10__cxxabiv117__class_type_infoE",
  single: "N10__cxxabiv120__si_class_type_infoE",
  multiple: "N10__cxxabiv121__vmi_class_type_infoE",
} as const;

const SEGMENTS = {
  read: { offset: 0, address: 0x40_0000, size: 0x4000, flags: 4 },
  code: { offset: 0x4000, address: 0x40_5000, size: 0x1000, flags: 5 },
  data: { offset: 0x5000, address: 0x40_7000, size: 0x4000, flags: 6 },
} as const;
export const ITANIUM_DATA_OFFSET = SEGMENTS.data.offset;
const COPIES = SEGMENTS.data.address + SEGMENTS.data.size;

export const buildItaniumImage = (
  classes: readonly ItaniumFixtureClass[],
  {
    machine = "x86_64",
    runtime = "imported",
    unknownRelocation = false,
    executableData = false,
    farOffset,
  }: ItaniumFixtureOptions = {},
) => {
  const { id, bits, relative, absolute, copy } = MACHINES[machine];
  const wide = bits === 64;
  const width = wide ? 8 : 4;
  const fixed = runtime === "copied";
  const bytes = Buffer.alloc(SEGMENTS.data.offset + SEGMENTS.data.size);
  const used = { read: 0x200, code: 0, data: 0 };
  const take = (
    name: keyof typeof SEGMENTS,
    size: number,
    alignment: number = width,
  ): number => {
    const start = Math.ceil(used[name] / alignment) * alignment;
    used[name] = start + size;
    if (used[name] > SEGMENTS[name].size)
      throw new Error(`The ${name} segment of the fixture is full`);
    return SEGMENTS[name].address + start;
  };
  const at = (address: number): number => {
    const segment = Object.values(SEGMENTS).find(
      (row) => address >= row.address && address < row.address + row.size,
    );
    if (segment === undefined) throw new Error("Unmapped fixture address");
    return segment.offset + address - segment.address;
  };
  const word = (address: number, value: number): void => {
    if (wide) bytes.writeBigInt64LE(BigInt(value), at(address));
    else bytes.writeInt32LE(value | 0, at(address));
  };
  const text = (value: string): number => {
    const encoded = Buffer.from(`${value}\0`);
    const address = take("read", encoded.length, 1);
    encoded.copy(bytes, at(address));
    return address;
  };

  const symbols: string[] = [];
  const symbolIndex = (name: string): number => {
    if (!symbols.includes(name)) symbols.push(name);
    return symbols.indexOf(name) + 1;
  };
  const relocations: {
    readonly address: number;
    readonly type: number;
    readonly symbol: number;
    readonly addend: number;
  }[] = [];
  const pointer = (address: number, target: number): void => {
    if (fixed || !wide) word(address, target);
    if (!fixed)
      relocations.push({ address, type: relative, symbol: 0, addend: target });
  };
  const imported = (address: number, name: string, addend = 0): void => {
    if (!wide) word(address, addend);
    relocations.push({
      address,
      type: absolute,
      symbol: symbolIndex(name),
      addend,
    });
  };
  const copied = new Map<string, number>();
  const copiedSymbol = (name: string): number => {
    const known = copied.get(name);
    if (known !== undefined) return known;
    const address = COPIES + copied.size * 0x80;
    copied.set(name, address);
    relocations.push({
      address,
      type: copy,
      symbol: symbolIndex(name),
      addend: 0,
    });
    return address;
  };
  const code = (): number => take("code", 16) + (machine === "arm" ? 1 : 0);

  const typeInfos = new Map<string, number>();
  const linkedVftables = new Map<string, number>();
  const writeTypeInfo = (
    { type, bases = [] }: ItaniumFixtureClass,
    address: number,
  ): void => {
    const [only] = bases;
    const kind =
      only === undefined
        ? "root"
        : bases.length === 1 &&
            only.offset === undefined &&
            only.virtual !== true &&
            only.hidden !== true
          ? "single"
          : "multiple";
    const symbol = `_ZTV${RUNTIME[kind]}`;
    if (runtime === "linked")
      pointer(address, linkedVftables.get(RUNTIME[kind])!);
    else if (runtime === "copied")
      pointer(address, copiedSymbol(symbol) + 2 * width);
    else imported(address, symbol, 2 * width);
    pointer(address + width, text(type));
    const base = (field: number, row: ItaniumFixtureBase): void => {
      if (row.imported !== true) pointer(field, typeInfos.get(row.type)!);
      else if (fixed) pointer(field, copiedSymbol(`_ZTI${row.type}`));
      else imported(field, `_ZTI${row.type}`);
    };
    const fields = address + 2 * width;
    if (kind === "single") base(fields, only!);
    if (kind !== "multiple") return;
    bytes.writeUInt32LE(bases.length, at(fields + 4));
    bases.forEach((row, index) => {
      const field = fields + 8 + index * 2 * width;
      base(field, row);
      word(
        field + width,
        (row.offset ?? 0) * 256 +
          (row.virtual === true ? 1 : 0) +
          (row.hidden === true ? 0 : 2),
      );
    });
  };
  const vftables: {
    readonly type: string;
    readonly address: number;
    readonly slots: readonly (number | null)[];
  }[] = [];
  const writeVftables = ({
    type,
    vftables: tables = [],
  }: ItaniumFixtureClass): void => {
    for (const { objectOffset = 0, slots, followedByUntyped = 0 } of tables) {
      const start = take(
        "data",
        (slots.length + 2 + (followedByUntyped > 0 ? 2 : 0)) * width +
          followedByUntyped * width,
      );
      word(start, -objectOffset);
      pointer(start + width, typeInfos.get(type)!);
      const address = start + 2 * width;
      const functions = slots.map((slot, index) => {
        if (slot === null) return null;
        const field = address + index * width;
        if (slot !== "code") {
          imported(field, slot.symbol);
          return null;
        }
        const body = code();
        pointer(field, body);
        return body;
      });
      for (let index = 0; index < followedByUntyped; index += 1)
        pointer(address + (slots.length + 2 + index) * width, code());
      vftables.push({ type, address, slots: functions });
      take("data", 2 * width);
    }
  };

  const linked: readonly ItaniumFixtureClass[] =
    runtime === "linked"
      ? Object.values(RUNTIME).map((type) => ({
          type,
          vftables: [{ slots: ["code"] }],
        }))
      : [];
  const all = [...linked, ...classes];
  for (const { type, bases = [] } of all)
    typeInfos.set(type, take("data", (4 + 2 * bases.length) * width + 8));
  for (const row of linked) {
    writeVftables(row);
    linkedVftables.set(row.type, vftables.at(-1)!.address);
  }
  for (const row of all) writeTypeInfo(row, typeInfos.get(row.type)!);
  for (const row of classes) writeVftables(row);
  if (unknownRelocation)
    relocations.push({
      address: take("data", width),
      type: 0xee,
      symbol: 0,
      addend: 0,
    });

  const names = symbols.map(text);
  const strings = Math.min(...names, SEGMENTS.read.address + used.read);
  const symbolBytes = wide ? 24 : 16;
  const symbolTable = take("read", (symbols.length + 1) * symbolBytes);
  names.forEach((name, index) => {
    const row = at(symbolTable + (index + 1) * symbolBytes);
    bytes.writeUInt32LE(name - strings, row);
    const address = copied.get(symbols[index]!);
    bytes[row + (wide ? 4 : 12)] = 0x11;
    if (address === undefined) return;
    bytes.writeUInt16LE(1, row + (wide ? 6 : 14));
    if (wide) {
      bytes.writeBigUInt64LE(BigInt(address), row + 8);
      bytes.writeBigUInt64LE(0x40n, row + 16);
    } else {
      bytes.writeUInt32LE(address, row + 4);
      bytes.writeUInt32LE(0x40, row + 8);
    }
  });
  const relocationBytes = wide ? 24 : 8;
  const table = take("read", relocations.length * relocationBytes);
  relocations.forEach(({ address, type, symbol, addend }, index) => {
    const row = table + index * relocationBytes;
    word(row, address);
    if (wide) {
      bytes.writeUInt32LE(type, at(row + 8));
      bytes.writeUInt32LE(symbol, at(row + 12));
      word(row + 16, addend);
    } else word(row + 4, symbol * 256 + type);
  });
  const symbolCount = symbols.length + 1;
  const hash = take("read", (3 + symbolCount) * 4);
  bytes.writeUInt32LE(1, at(hash));
  bytes.writeUInt32LE(symbolCount, at(hash + 4));
  const dynamicRows = [
    [4, hash],
    [5, strings],
    [6, symbolTable],
    [10, SEGMENTS.read.size],
    [11, symbolBytes],
    [wide ? 7 : 17, table],
    [wide ? 8 : 18, relocations.length * relocationBytes],
    [wide ? 9 : 19, relocationBytes],
    [0, 0],
  ] as const;
  const dynamic = take("data", dynamicRows.length * 2 * width);
  dynamicRows.forEach(([tag, value], index) => {
    word(dynamic + index * 2 * width, tag);
    word(dynamic + (index * 2 + 1) * width, value);
  });

  const headerBytes = wide ? 64 : 52;
  const programBytes = wide ? 56 : 32;
  bytes.set([0x7f, 0x45, 0x4c, 0x46, wide ? 2 : 1, 1, 1]);
  bytes.writeUInt16LE(fixed ? 2 : 3, 16);
  bytes.writeUInt16LE(id, 18);
  bytes.writeUInt32LE(1, 20);
  bytes.writeUInt32LE(headerBytes, wide ? 32 : 28);
  const sizes = wide ? 52 : 40;
  bytes.writeUInt16LE(headerBytes, sizes);
  bytes.writeUInt16LE(programBytes, sizes + 2);
  bytes.writeUInt16LE(4, sizes + 4);
  const programs = [
    ...Object.values(SEGMENTS).map((segment) => ({ type: 1, ...segment })),
    {
      type: 2,
      offset: at(dynamic),
      address: dynamic,
      size: dynamicRows.length * 2 * width,
      flags: 6,
    },
  ];
  programs.forEach(({ type, offset, address, size, flags }, index) => {
    const row = headerBytes + index * programBytes;
    const memorySize =
      type === 1 && address === SEGMENTS.data.address ? size + 0x1000 : size;
    const moved =
      farOffset !== undefined && offset >= ITANIUM_DATA_OFFSET
        ? offset - ITANIUM_DATA_OFFSET + farOffset
        : offset;
    const access = executableData ? flags | 1 : flags;
    bytes.writeUInt32LE(type, row);
    const fields = wide
      ? [moved, address, address, size, memorySize, 0x1000]
      : [moved, address, address, size, memorySize, access, 0x1000];
    bytes.writeUInt32LE(access, wide ? row + 4 : row + 24);
    fields.forEach((value, field) => {
      if (wide) bytes.writeBigUInt64LE(BigInt(value), row + 8 + field * 8);
      else bytes.writeUInt32LE(value, row + 4 + field * 4);
    });
  });
  return { bytes, fileOffset: at, typeInfos, vftables, width };
};
