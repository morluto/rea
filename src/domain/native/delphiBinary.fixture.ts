import { peResourceFixture } from "../pe/peResources.fixture.js";

/** A class the fixture lays out as a VMT with RTTI, independent of the reader. */
export interface FixtureClass {
  readonly name: string;
  /** A class of this fixture, or an import cell that holds no VMT. */
  readonly parent?: string | "import";
  readonly instanceSize?: number;
  readonly unit?: string;
  readonly methods?: readonly string[];
  readonly fields?: readonly {
    readonly name: string;
    readonly offset: number;
    readonly class?: string;
  }[];
}

/** Slots between the self-pointer and the class reference. */
export type FixtureLayout = 19 | 22 | 25;

export const FIXTURE_IMAGE_BASE = 0x400000;

/** Slot offsets the fixture writes, from System.pas, separate from the reader's table. */
const slots = (pointer: number, layout: FixtureLayout) => {
  const first = layout;
  const at = (slot: number) => -(first - slot) * pointer;
  return {
    selfPtr: at(0),
    typeInfo: at(4),
    fieldTable: at(5),
    methodTable: at(6),
    className: at(8),
    instanceSize: at(9),
    parent: at(10),
    header: first * pointer,
  };
};

/**
 * Code-section bytes holding one VMT per class, with name, method table,
 * field table, class reference cell and TTypeInfo. Offsets are relative to
 * `sectionRva` in an image based at FIXTURE_IMAGE_BASE.
 */
export const delphiCodeSection = (
  classes: readonly FixtureClass[],
  sectionRva: number,
  pointer: 4 | 8,
  layout: FixtureLayout = pointer === 8 ? 25 : 22,
) => {
  const slot = slots(pointer, layout);
  const bytes = Buffer.alloc(0x100000);
  let cursor = 0x10;
  const allocate = (size: number) => {
    cursor = Math.ceil(cursor / pointer) * pointer;
    const at = cursor;
    cursor += size;
    return at;
  };
  const va = (at: number) => FIXTURE_IMAGE_BASE + sectionRva + at;
  const writePointer = (at: number, value: number) => {
    if (pointer === 4) bytes.writeUInt32LE(value, at);
    else bytes.writeBigUInt64LE(BigInt(value), at);
  };
  const writeShort = (at: number, text: string) => {
    const raw = Buffer.from(text, "utf8");
    bytes[at] = raw.length;
    raw.copy(bytes, at + 1);
    return 1 + raw.length;
  };
  // A RET the published methods point to.
  const code = allocate(16);
  bytes[code] = 0xc3;
  const placed = new Map<string, { vmt: number; cell: number }>();
  for (const entry of classes) {
    const start = allocate(slot.header + 4 * pointer);
    const vmt = start + slot.header;
    const cell = allocate(pointer);
    placed.set(entry.name, { vmt, cell });
  }
  const importCell = allocate(pointer);
  writePointer(importCell, 0x7fff0000);
  for (const entry of classes) {
    const { vmt, cell } = placed.get(entry.name)!;
    writePointer(cell, va(vmt));
    writePointer(vmt + slot.selfPtr, va(vmt));
    const name = allocate(256);
    writeShort(name, entry.name);
    writePointer(vmt + slot.className, va(name));
    bytes.writeInt32LE(
      entry.instanceSize ?? pointer * 2,
      vmt + slot.instanceSize,
    );
    if (entry.parent !== undefined)
      writePointer(
        vmt + slot.parent,
        va(
          entry.parent === "import"
            ? importCell
            : placed.get(entry.parent)!.cell,
        ),
      );
    for (let index = 0; index < 4; index += 1)
      writePointer(vmt + index * pointer, va(code));
    if (entry.methods !== undefined) {
      const table = allocate(2 + entry.methods.length * (2 + pointer + 64));
      bytes.writeUInt16LE(entry.methods.length, table);
      let at = table + 2;
      for (const method of entry.methods) {
        writePointer(at + 2, va(code));
        const size = 2 + pointer + writeShort(at + 2 + pointer, method);
        bytes.writeUInt16LE(size, at);
        at += size;
      }
      writePointer(vmt + slot.methodTable, va(table));
    }
    if (entry.fields !== undefined) {
      const types = [
        ...new Set(entry.fields.flatMap((field) => field.class ?? [])),
      ];
      const classTab = allocate(2 + types.length * pointer);
      bytes.writeUInt16LE(types.length, classTab);
      types.forEach((type, index) =>
        writePointer(
          classTab + 2 + index * pointer,
          va(placed.get(type)!.cell),
        ),
      );
      const table = allocate(2 + pointer + entry.fields.length * 80);
      bytes.writeUInt16LE(entry.fields.length, table);
      writePointer(table + 2, va(classTab));
      let at = table + 2 + pointer;
      for (const field of entry.fields) {
        bytes.writeUInt32LE(field.offset, at);
        bytes.writeUInt16LE(
          field.class === undefined ? 0xffff : types.indexOf(field.class),
          at + 4,
        );
        at += 6 + writeShort(at + 6, field.name);
      }
      writePointer(vmt + slot.fieldTable, va(table));
    }
    if (entry.unit !== undefined) {
      const info = allocate(1 + 256 + 2 * pointer + 2 + 256);
      bytes[info] = 7;
      const data = info + 1 + writeShort(info + 1, entry.name);
      writePointer(data, va(vmt));
      writeShort(data + 2 * pointer + 2, entry.unit);
      writePointer(vmt + slot.typeInfo, va(info));
    }
  }
  return {
    bytes: bytes.subarray(0, Math.ceil(cursor / 512) * 512),
    vmtRva: (name: string) => sectionRva + placed.get(name)!.vmt,
  };
};

type DfmValue =
  | number
  | string
  | boolean
  | { ident: string }
  | { set: readonly string[] }
  | { binary: Buffer }
  | { list: readonly DfmValue[] }
  | { collection: readonly (readonly [string, DfmValue][])[] }
  | { utf8: string }
  | { wide: string }
  | { double: number };

export interface FixtureDfmObject {
  readonly className: string;
  readonly name: string;
  readonly inherited?: boolean;
  readonly properties?: readonly (readonly [string, DfmValue])[];
  readonly children?: readonly FixtureDfmObject[];
}

const shortString = (text: string) => {
  const raw = Buffer.from(text, "utf8");
  return Buffer.concat([Buffer.from([raw.length]), raw]);
};
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};

const dfmValue = (value: DfmValue): Buffer => {
  if (typeof value === "number") {
    if (value >= -128 && value < 128) return Buffer.from([2, value & 0xff]);
    const bytes = Buffer.alloc(5);
    bytes[0] = 4;
    bytes.writeInt32LE(value, 1);
    return bytes;
  }
  if (typeof value === "string")
    return Buffer.concat([Buffer.from([6]), shortString(value)]);
  if (typeof value === "boolean") return Buffer.from([value ? 9 : 8]);
  if ("ident" in value)
    return Buffer.concat([Buffer.from([7]), shortString(value.ident)]);
  if ("set" in value)
    return Buffer.concat([
      Buffer.from([11]),
      ...value.set.map(shortString),
      Buffer.from([0]),
    ]);
  if ("binary" in value)
    return Buffer.concat([
      Buffer.from([10]),
      u32(value.binary.length),
      value.binary,
    ]);
  if ("list" in value)
    return Buffer.concat([
      Buffer.from([1]),
      ...value.list.map(dfmValue),
      Buffer.from([0]),
    ]);
  if ("utf8" in value) {
    const raw = Buffer.from(value.utf8, "utf8");
    return Buffer.concat([Buffer.from([20]), u32(raw.length), raw]);
  }
  if ("wide" in value)
    return Buffer.concat([
      Buffer.from([18]),
      u32(value.wide.length),
      Buffer.from(value.wide, "utf16le"),
    ]);
  if ("double" in value) {
    const bytes = Buffer.alloc(9);
    bytes[0] = 21;
    bytes.writeDoubleLE(value.double, 1);
    return bytes;
  }
  return Buffer.concat([
    Buffer.from([14]),
    ...value.collection.map((item) =>
      Buffer.concat([
        Buffer.from([1]),
        ...item.map(([name, inner]) =>
          Buffer.concat([shortString(name), dfmValue(inner)]),
        ),
        Buffer.from([0]),
      ]),
    ),
    Buffer.from([0]),
  ]);
};

const dfmObject = (object: FixtureDfmObject): Buffer =>
  Buffer.concat([
    object.inherited === true ? Buffer.from([0xf1]) : Buffer.alloc(0),
    shortString(object.className),
    shortString(object.name),
    ...(object.properties ?? []).map(([name, value]) =>
      Buffer.concat([shortString(name), dfmValue(value)]),
    ),
    Buffer.from([0]),
    ...(object.children ?? []).map(dfmObject),
    Buffer.from([0]),
  ]);

/** A binary `TPF0` form stream as the Delphi IDE writes it. */
export const dfmStream = (root: FixtureDfmObject): Buffer =>
  Buffer.concat([Buffer.from("TPF0", "latin1"), dfmObject(root)]);

/** FPC tag 21 stores UTF-16 text where Delphi stores a double. */
export const lazarusUnicodeDfm = (withFollowingProperty = true): Buffer =>
  Buffer.concat([
    Buffer.from("TPF0"),
    shortString("TForm1"),
    shortString("Form1"),
    shortString("Before"),
    Buffer.from([2, 7]),
    shortString("Caption"),
    Buffer.from([21, 2, 0, 0, 0, 65, 0, 66, 0]),
    ...(withFollowingProperty
      ? [shortString("After"), Buffer.from([2, 8])]
      : []),
    Buffer.from([0, 0]),
  ]);

/** A PACKAGEINFO payload: flags, required packages and contained units. */
export const packageInfoPayload = (
  flags: number,
  requires: readonly string[],
  units: readonly string[],
): Buffer => {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(flags >>> 0, 0);
  header.writeInt32LE(requires.length, 4);
  return Buffer.concat([
    header,
    ...requires.map((name) =>
      Buffer.concat([Buffer.from([0]), Buffer.from(`${name}\0`)]),
    ),
    u32(units.length),
    ...units.map((name) =>
      Buffer.concat([Buffer.from([0, 0]), Buffer.from(`${name}\0`)]),
    ),
  ]);
};

/** Delphi4-produced executable flags using observed module encoding 3. */
export const PF_DELPHI_EXE = 0xcc000000;

/**
 * A PE image with an RT_RCDATA resource section and, after it, a code
 * section holding `classes` as VMTs.
 */
export const delphiPeFixture = ({
  plus = false,
  classes = [],
  resources = [],
  layout,
}: {
  readonly plus?: boolean;
  readonly classes?: readonly FixtureClass[];
  readonly resources?: readonly {
    readonly name: string | number;
    /** The RT_RCDATA language; entries sharing a name are one resource. */
    readonly language?: number;
    readonly payload: Buffer;
  }[];
  readonly layout?: FixtureLayout;
}) => {
  const image = peResourceFixture(
    plus,
    resources.map(({ name, language = 0, payload }) => ({
      type: 10,
      name,
      language,
      payload,
    })),
    Math.max(
      65536,
      resources.reduce(
        (total, { payload }) => total + payload.length + 4096,
        0,
      ),
    ),
  );
  const pe = image.bytes.readUInt32LE(60);
  const optional = pe + 24;
  if (plus)
    image.bytes.writeBigUInt64LE(BigInt(FIXTURE_IMAGE_BASE), optional + 24);
  else image.bytes.writeUInt32LE(FIXTURE_IMAGE_BASE, optional + 28);
  const resourceRva = image.bytes.readUInt32LE(image.sectionAt + 12);
  const resourceRaw = image.bytes.readUInt32LE(image.sectionAt + 16);
  const codeRva = Math.ceil((resourceRva + resourceRaw) / 0x1000) * 0x1000;
  const code = delphiCodeSection(
    classes,
    codeRva,
    plus ? 8 : 4,
    layout ?? (plus ? 25 : 22),
  );
  image.bytes.writeUInt16LE(2, pe + 6);
  const header = image.sectionAt + 40;
  image.bytes.write("CODE", header, "ascii");
  image.bytes.writeUInt32LE(code.bytes.length, header + 8);
  image.bytes.writeUInt32LE(codeRva, header + 12);
  image.bytes.writeUInt32LE(code.bytes.length, header + 16);
  image.bytes.writeUInt32LE(image.bytes.length, header + 20);
  image.bytes.writeUInt32LE(0x60000020, header + 36);
  return {
    bytes: Buffer.concat([image.bytes, code.bytes]),
    vmtRva: code.vmtRva,
    codeOffset: image.bytes.length,
    codeRva,
  };
};
