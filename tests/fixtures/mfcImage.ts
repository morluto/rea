const TEXT_RVA = 0x1000;
const RDATA_RVA = 0x2000;
const DATA_RVA = 0x4000;
const HEADER_BYTES = 0x400;
const SECTIONS = [
  { name: ".text", rva: TEXT_RVA, bytes: 0x1000, flags: 0x60000020 },
  { name: ".rdata", rva: RDATA_RVA, bytes: 0x2000, flags: 0x40000040 },
  { name: ".data", rva: DATA_RVA, bytes: 0x1000, flags: 0xc0000040 },
] as const;

export type MfcMachine = "x86" | "x64" | "arm64";

export interface MfcFixtureVftable {
  readonly type?: string;
  readonly serialize?: number | "import" | "thunk";
  readonly thunkedGetter?: boolean;
}

export interface MfcFixtureClass {
  readonly name: string;
  readonly size?: number;
  readonly schema?: number;
  readonly create?: boolean;
  readonly base?:
    | string
    | { readonly ordinal: number; readonly loaded?: true }
    | { readonly returns: null }
    | { readonly rva: number };
  readonly vftables?: readonly MfcFixtureVftable[];
}

export interface MfcFixtureOptions {
  readonly machine?: MfcMachine;
  readonly getters?: boolean;
  readonly machineNumber?: number;
}

const MACHINES = { x86: 0x14c, x64: 0x8664, arm64: 0xaa64 } as const;

export const buildMfcImage = (
  classes: readonly MfcFixtureClass[],
  {
    machine = "x64",
    getters = false,
    machineNumber = MACHINES[machine],
  }: MfcFixtureOptions = {},
) => {
  const width = machine === "x86" ? 4 : 8;
  const imageBase = machine === "x86" ? 0x400000n : 0x180000000n;
  const bytes = Buffer.alloc(HEADER_BYTES + 0x4000);
  const at = (rva: number): number => HEADER_BYTES + rva - TEXT_RVA;
  const pointer = (rva: number, target: number): void => {
    const value = imageBase + BigInt(target);
    if (width === 8) bytes.writeBigUInt64LE(value, at(rva));
    else bytes.writeUInt32LE(Number(value), at(rva));
  };
  const cursors = { text: TEXT_RVA + 0x10, rdata: RDATA_RVA, data: DATA_RVA };
  const take = (
    section: keyof typeof cursors,
    size: number,
    alignment = 8,
  ): number => {
    const rva = Math.ceil(cursors[section] / alignment) * alignment;
    cursors[section] = rva + size;
    return rva;
  };
  const text = (value: string): number => {
    const rva = take("rdata", value.length + 1);
    bytes.write(`${value}\0`, at(rva), "latin1");
    return rva;
  };
  const adrp = (rva: number, target: number, register: number): number => {
    const pages =
      (Math.floor(target / 0x1000) - Math.floor(rva / 0x1000)) >>> 0;
    return (
      (0x90000000 | ((pages & 3) << 29) | ((pages >> 2) << 5) | register) >>> 0
    );
  };
  const code = (...words: readonly number[]): Buffer => {
    const words32 = Buffer.alloc(words.length * 4);
    words.forEach((word, index) =>
      words32.writeUInt32LE(word >>> 0, index * 4),
    );
    return words32;
  };
  const relative = (
    prefix: readonly number[],
    rva: number,
    target: number,
    suffix: readonly number[] = [],
  ): Buffer => {
    const displacement = Buffer.alloc(4);
    displacement.writeInt32LE(target - (rva + prefix.length + 4));
    return Buffer.concat([
      Buffer.from(prefix),
      displacement,
      Buffer.from(suffix),
    ]);
  };
  const absolute = (
    prefix: readonly number[],
    target: number,
    suffix: readonly number[] = [],
  ): Buffer => {
    const address = Buffer.alloc(4);
    address.writeUInt32LE(Number(imageBase) + target);
    return Buffer.concat([Buffer.from(prefix), address, Buffer.from(suffix)]);
  };
  const emit = (body: (rva: number) => Buffer): number => {
    const rva = take("text", 16, 16);
    body(rva).copy(bytes, at(rva));
    return rva;
  };
  const returning = (target: number): number =>
    emit((rva) =>
      machine === "arm64"
        ? code(
            adrp(rva, target, 8),
            0x91000000 | ((target & 0xfff) << 10) | (8 << 5),
            0xd65f03c0,
          )
        : machine === "x64"
          ? relative([0x48, 0x8d, 0x05], rva, target, [0xc3])
          : absolute([0xb8], target, [0xc3]),
    );
  const importing = (slot: number): number =>
    emit((rva) =>
      machine === "arm64"
        ? code(
            adrp(rva, slot, 16),
            0xf9400000 | (((slot & 0xfff) / 8) << 10) | (16 << 5) | 16,
            0xd61f0000 | (16 << 5),
          )
        : machine === "x64"
          ? relative([0x48, 0xff, 0x25], rva, slot)
          : absolute([0xff, 0x25], slot),
    );
  const loading = (slot: number): number =>
    emit((rva) =>
      machine === "arm64"
        ? code(
            adrp(rva, slot, 8),
            0xf9400000 | (((slot & 0xfff) / 8) << 10) | (8 << 5),
            0xd65f03c0,
          )
        : machine === "x64"
          ? relative([0x48, 0x8b, 0x05], rva, slot, [0xc3])
          : absolute([0xa1], slot, [0xc3]),
    );
  const returningNull = (): number =>
    emit(() =>
      machine === "arm64"
        ? code(0xd2800000, 0xd65f03c0)
        : Buffer.from([0x33, 0xc0, 0xc3]),
    );
  const jumping = (target: number): number =>
    emit((rva) =>
      machine === "arm64"
        ? code(0x14000000 | (((target - rva) / 4) & 0x3ffffff))
        : relative([0xe9], rva, target),
    );
  const plain = (): number =>
    emit(() =>
      machine === "arm64" ? code(0xd503201f, 0xd65f03c0) : Buffer.from([0xc3]),
    );

  const ordinals = [
    ...new Set([
      1,
      ...classes.flatMap(({ base }) =>
        typeof base === "object" && "ordinal" in base ? [base.ordinal] : [],
      ),
    ]),
  ];
  const lookup = take("rdata", (ordinals.length + 1) * width);
  const slots = take("rdata", (ordinals.length + 1) * width);
  const importSlot = (ordinal: number): number =>
    slots + ordinals.indexOf(ordinal) * width;
  ordinals.forEach((ordinal, index) => {
    for (const table of [lookup, slots]) {
      const entry = at(table + index * width);
      if (width === 8)
        bytes.writeBigUInt64LE((1n << 63n) | BigInt(ordinal), entry);
      else bytes.writeUInt32LE((0x80000000 | ordinal) >>> 0, entry);
    }
  });
  const descriptor = take("rdata", 40);
  const module = text("mfc140u.dll");
  bytes.writeUInt32LE(lookup, at(descriptor));
  bytes.writeUInt32LE(module, at(descriptor + 12));
  bytes.writeUInt32LE(slots, at(descriptor + 16));

  const destructor = plain();
  const defaultSerialize = plain();
  const records = new Map(
    classes.map(({ name }) => [name, take("data", 5 * width + 8)]),
  );
  const names = new Map(classes.map(({ name }) => [name, text(name)]));
  const vftables = new Map<string, number[]>();
  const serializers = new Map<string, number>();

  for (const {
    name,
    size = 64,
    schema = 0xffff,
    create,
    base,
    ...entry
  } of classes) {
    const record = records.get(name)!;
    pointer(record, names.get(name)!);
    bytes.writeUInt32LE(size, at(record + width));
    bytes.writeUInt32LE(schema, at(record + width + 4));
    if (create === true) pointer(record + width + 8, plain());
    const baseField = record + 2 * width + 8;
    if (typeof base === "string")
      pointer(
        baseField,
        getters ? returning(records.get(base)!) : records.get(base)!,
      );
    else if (base !== undefined && "ordinal" in base) {
      const slot = importSlot(base.ordinal);
      pointer(
        baseField,
        base.loaded === true ? loading(slot) : importing(slot),
      );
    } else if (base !== undefined)
      pointer(baseField, "rva" in base ? base.rva : returningNull());
    const getter = returning(record);
    for (const vftable of entry.vftables ?? []) {
      const { type, serialize, thunkedGetter } = vftable;
      const locator = take("rdata", 24 + 4 * width);
      const table = take("rdata", width * 4) + width;
      if (type !== undefined) {
        const typeDescriptor = take("data", 2 * width + type.length + 1);
        bytes.write(`${type}\0`, at(typeDescriptor + 2 * width), "latin1");
        bytes.writeUInt32LE(width === 8 ? 1 : 0, at(locator));
        if (width === 8) bytes.writeUInt32LE(typeDescriptor, at(locator + 12));
        else pointer(locator + 12, typeDescriptor);
        pointer(table - width, locator);
      }
      const own = serialize === undefined ? defaultSerialize : plain();
      if (serialize !== undefined && serialize !== "import")
        serializers.set(name, own);
      pointer(table, thunkedGetter === true ? jumping(getter) : getter);
      pointer(table + width, destructor);
      pointer(
        table + 2 * width,
        serialize === "import"
          ? importing(importSlot(1))
          : serialize === "thunk"
            ? jumping(own)
            : own,
      );
      vftables.set(name, [...(vftables.get(name) ?? []), table]);
    }
  }

  bytes.write("MZ", 0, "latin1");
  bytes.writeUInt32LE(0x80, 0x3c);
  bytes.write("PE\0\0", 0x80, "latin1");
  bytes.writeUInt16LE(machineNumber, 0x84);
  bytes.writeUInt16LE(SECTIONS.length, 0x86);
  const fixed = width === 8 ? 112 : 96;
  bytes.writeUInt16LE(fixed + 128, 0x94);
  const optional = 0x98;
  bytes.writeUInt16LE(width === 8 ? 0x20b : 0x10b, optional);
  if (width === 8) bytes.writeBigUInt64LE(imageBase, optional + 24);
  else bytes.writeUInt32LE(Number(imageBase), optional + 28);
  bytes.writeUInt32LE(0x1000, optional + 32);
  bytes.writeUInt32LE(0x200, optional + 36);
  bytes.writeUInt32LE(0x5000, optional + 56);
  bytes.writeUInt32LE(HEADER_BYTES, optional + 60);
  bytes.writeUInt32LE(16, optional + fixed - 4);
  bytes.writeUInt32LE(descriptor, optional + fixed + 8);
  bytes.writeUInt32LE(40, optional + fixed + 12);
  SECTIONS.forEach((section, index) => {
    const header = optional + fixed + 128 + index * 40;
    bytes.write(section.name, header, "latin1");
    bytes.writeUInt32LE(section.bytes, header + 8);
    bytes.writeUInt32LE(section.rva, header + 12);
    bytes.writeUInt32LE(section.bytes, header + 16);
    bytes.writeUInt32LE(at(section.rva), header + 20);
    bytes.writeUInt32LE(section.flags, header + 36);
  });
  return {
    bytes,
    defaultSerialize,
    fileOffset: at,
    names,
    records,
    serializers,
    vftables,
    width,
  };
};
