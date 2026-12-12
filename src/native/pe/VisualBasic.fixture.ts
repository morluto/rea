/**
 * Hand-authored VB5/VB6 PE32 images, independent of the production decoder.
 * One read-write-execute section holds the imports, the entry stub and every
 * VB structure; tests corrupt bytes through the returned file offsets.
 */

export interface VbFixtureControl {
  readonly name: string;
  /** Data1 of the type GUID; the rest is the intrinsic-control suffix. */
  readonly guid?: number | null;
  readonly id: number;
  readonly eventSlots?: number;
}

export interface VbFixtureObject {
  readonly name: string;
  readonly flags: number;
  /** Public method names; null leaves a slot without a name pointer. */
  readonly methodNames?: readonly (string | null)[];
  /** Method table entries: P-code methods in a P-code build. */
  readonly methods?: number;
  /** Reach P-code descriptors through a `mov edx, imm32` stub. */
  readonly stubs?: boolean;
  readonly controls?: readonly VbFixtureControl[];
  readonly events?: number;
}

export interface VbFixtureOptions {
  readonly pcode?: boolean;
  readonly runtimeDll?: string;
  /** Import the runtime entry by name (the default) or by this ordinal. */
  readonly runtimeFunction?: string | number;
  readonly objects?: readonly VbFixtureObject[];
  readonly forms?: number;
  readonly projectName?: string;
  readonly machine?: number;
  /** Where the import descriptor's FirstThunk and the entry thunk's `jmp [IAT]` point instead of the real slot. */
  readonly iatSlotRva?: number;
  /** A second import descriptor that shares the runtime's FirstThunk and claims its slot. */
  readonly sharedSlotImport?: {
    readonly dll: string;
    readonly function: string;
  };
  /** The optional header's ImageBase; every VA the fixture writes is based on it. */
  readonly imageBase?: number;
}

export const VB_FIXTURE_IMAGE_BASE = 0x400000;
const SECTION_RVA = 0x1000;
const HEADER_BYTES = 0x400;
const PE_OFFSET = 0x80;
const OPTIONAL = PE_OFFSET + 24;
const OPTIONAL_BYTES = 224;
const INTRINSIC_GUID_SUFFIX = Buffer.from("9966cf11b70c00aa0060d393", "hex");

export const DEFAULT_VB_FIXTURE_OBJECTS: readonly VbFixtureObject[] = [
  {
    name: "frmMain",
    flags: 0x18083,
    methodNames: ["cmdGo_Click", null],
    methods: 1,
    events: 3,
    controls: [
      { name: "cmdGo", guid: 0x33ad4ef2, id: 1, eventSlots: 17 },
      { name: "Form", guid: 0x33ad4f3a, id: 0xffff, eventSlots: 31 },
    ],
  },
  { name: "modMain", flags: 0x18001, methods: 1 },
  {
    name: "clsThing",
    flags: 0x118003,
    methodNames: ["Run"],
    methods: 1,
    stubs: true,
  },
];

/** File offset of a fixture RVA. */
export const vbFixtureOffset = (rva: number): number =>
  rva - SECTION_RVA + HEADER_BYTES;

export interface VbFixtureObjectLayout {
  readonly descriptor: number;
  readonly info: number;
  readonly optional: number | null;
  readonly methodTable: number | null;
  readonly procedures: readonly number[];
  readonly controls: readonly number[];
}

export const visualBasicFixture = (options: VbFixtureOptions = {}) => {
  const pcode = options.pcode ?? false;
  const objects = options.objects ?? DEFAULT_VB_FIXTURE_OBJECTS;
  const section = Buffer.alloc(0x40000);
  let cursor = 0;
  const allocate = (size: number, alignment = 4): number => {
    cursor = Math.ceil(cursor / alignment) * alignment;
    const at = cursor;
    cursor += size;
    return SECTION_RVA + at;
  };
  const at = (rva: number) => rva - SECTION_RVA;
  const imageBase = options.imageBase ?? VB_FIXTURE_IMAGE_BASE;
  const va = (rva: number) => imageBase + rva;
  const u32 = (rva: number, value: number) =>
    section.writeUInt32LE(value >>> 0, at(rva));
  const u16 = (rva: number, value: number) =>
    section.writeUInt16LE(value, at(rva));
  const cstring = (text: string): number => {
    const rva = allocate(text.length + 1, 1);
    section.write(text, at(rva), "latin1");
    return rva;
  };

  // Imports: one descriptor, its lookup and address tables, and the name.
  const shared = options.sharedSlotImport;
  const descriptors = allocate(shared === undefined ? 40 : 60);
  const lookup = allocate(8);
  const iat = allocate(8);
  const runtimeFunction = options.runtimeFunction ?? "ThunRTMain";
  let thunkData: number;
  if (typeof runtimeFunction === "number")
    thunkData = 0x80000000 + runtimeFunction;
  else {
    thunkData = allocate(2 + runtimeFunction.length + 1, 2);
    section.write(runtimeFunction, at(thunkData) + 2, "latin1");
  }
  const dllName = cstring(options.runtimeDll ?? "MSVBVM60.DLL");
  u32(descriptors, lookup);
  u32(descriptors + 12, dllName);
  const iatSlot = options.iatSlotRva ?? iat;
  u32(descriptors + 16, iatSlot);
  u32(lookup, thunkData);
  u32(iat, thunkData);
  if (shared !== undefined) {
    const sharedLookup = allocate(8);
    const hintName = allocate(2 + shared.function.length + 1, 2);
    section.write(shared.function, at(hintName) + 2, "latin1");
    u32(sharedLookup, hintName);
    u32(descriptors + 20, sharedLookup);
    u32(descriptors + 32, cstring(shared.dll));
    u32(descriptors + 36, iatSlot);
  }

  const thunk = allocate(6);
  section[at(thunk)] = 0xff;
  section[at(thunk) + 1] = 0x25;
  u32(thunk + 2, va(iatSlot));

  const header = allocate(0x68);
  const entry = allocate(10);
  section[at(entry)] = 0x68;
  u32(entry + 1, va(header));
  section[at(entry) + 5] = 0xe8;
  section.writeInt32LE(thunk - (entry + 10), at(entry) + 6);

  const strings = Buffer.from(
    `Demo project\0Demo\0\0${options.projectName ?? "DemoProject"}\0`,
    "latin1",
  );
  const stringsRva = allocate(strings.length, 1);
  strings.copy(section, at(stringsRva));
  const relative = (index: number) => stringsRva - header + index;

  const projectInfo = allocate(0x23c);
  const objectTable = allocate(0x54);
  const descriptorArray = allocate(objects.length * 0x30);
  const forms = options.forms ?? 1;
  const guiTable = allocate(forms * 0x50);

  section.write("VB5!", at(header), "latin1");
  u16(header + 0x04, 9782);
  section.write("*", at(header) + 0x06, "latin1");
  section.write("~", at(header) + 0x14, "latin1");
  u16(header + 0x22, 10);
  u32(header + 0x24, 1033);
  u32(header + 0x30, va(projectInfo));
  u32(header + 0x3c, 8);
  u32(header + 0x40, 1);
  u16(header + 0x44, forms);
  u32(header + 0x48, 0xe9);
  u32(header + 0x4c, va(guiTable));
  u32(header + 0x58, relative(0));
  u32(header + 0x5c, relative(13));
  u32(header + 0x60, 0);
  u32(header + 0x64, relative(19));

  u32(projectInfo, 500);
  u32(projectInfo + 0x04, va(objectTable));
  u32(projectInfo + 0x0c, va(entry));
  u32(projectInfo + 0x10, va(entry + 10));
  u32(projectInfo + 0x20, pcode ? 0 : va(0x30000));

  u16(objectTable + 0x2a, objects.length);
  u16(objectTable + 0x2c, objects.length);
  u16(objectTable + 0x2e, objects.length);
  u32(objectTable + 0x30, va(descriptorArray));
  u32(objectTable + 0x40, va(cstring(options.projectName ?? "DemoProject")));

  const layouts: VbFixtureObjectLayout[] = objects.map((object, index) => {
    const descriptor = descriptorArray + index * 0x30;
    const optionalInfo = (object.flags & 0x02) !== 0;
    const info = allocate(0x38 + (optionalInfo ? 0x40 : 0));
    u32(descriptor, va(info));
    u32(descriptor + 0x04, 0xffffffff);
    u32(descriptor + 0x18, va(cstring(object.name)));
    const names = object.methodNames ?? [];
    u32(descriptor + 0x1c, names.length);
    if (names.length > 0) {
      const table = allocate(names.length * 4);
      names.forEach((name, slot) =>
        u32(table + slot * 4, name === null ? 0 : va(cstring(name))),
      );
      u32(descriptor + 0x20, va(table));
    }
    u32(descriptor + 0x24, 0xffff);
    u32(descriptor + 0x28, object.flags);

    u16(info, 1);
    u16(info + 0x02, index);
    u32(info + 0x04, va(objectTable));
    u32(info + 0x18, va(descriptor));
    u32(info + 0x1c, va(projectInfo));
    const constants = allocate(4);
    u32(info + 0x34, va(constants));
    const count = object.methods ?? 0;
    u16(info + 0x20, count);
    let methodTable: number | null = null;
    const procedures: number[] = [];
    if (count > 0) {
      methodTable = allocate(count * 4);
      u32(info + 0x24, va(methodTable));
      for (let slot = 0; slot < count; slot += 1) {
        if (!pcode) continue;
        const code = allocate(4, 1);
        section.writeUInt32LE(0x13fcf4f4, at(code));
        const procedure = allocate(0x18);
        procedures.push(procedure);
        u32(procedure, va(info));
        u16(procedure + 0x04, 8);
        u16(procedure + 0x06, 0x20);
        u16(procedure + 0x08, 4);
        u16(procedure + 0x0a, 0x18);
        if (object.stubs === true) {
          const stub = allocate(10, 1);
          section[at(stub)] = 0xba;
          u32(stub + 1, va(procedure));
          u32(methodTable + slot * 4, va(stub));
        } else u32(methodTable + slot * 4, va(procedure));
      }
    }
    const controls: number[] = [];
    let optional: number | null = null;
    if (optionalInfo) {
      optional = info + 0x38;
      const list = object.controls ?? [];
      u32(optional + 0x20, list.length);
      u16(optional + 0x28, object.events ?? 0);
      if (list.length > 0) {
        const array = allocate(list.length * 0x28);
        u32(optional + 0x24, va(array));
        list.forEach((control, slot) => {
          const record = array + slot * 0x28;
          controls.push(record);
          u16(record, 0x40);
          u16(record + 0x02, control.eventSlots ?? 0);
          if (control.guid !== null && control.guid !== undefined) {
            const guid = allocate(16);
            u32(guid, control.guid);
            u16(guid + 4, 0x6699);
            INTRINSIC_GUID_SUFFIX.subarray(2).copy(section, at(guid) + 6);
            u32(record + 0x08, va(guid));
          }
          u16(record + 0x0c, control.id);
          u32(record + 0x20, va(cstring(control.name)));
        });
      }
    }
    return {
      descriptor,
      info,
      optional,
      methodTable,
      procedures,
      controls,
    };
  });

  const formData: number[] = [];
  for (let index = 0; index < forms; index += 1) {
    const entryRva = guiTable + index * 0x50;
    const data = allocate(16);
    formData.push(data);
    section.writeUInt32LE(0x0031ccff, at(data));
    u32(entryRva, 0x50);
    u32(entryRva + 0x04, 0x12345678 + index);
    u32(entryRva + 0x28, 0x400);
    u32(entryRva + 0x40, 16);
    u32(entryRva + 0x48, va(data));
  }

  const rawBytes = Math.ceil(cursor / 0x200) * 0x200;
  const bytes = Buffer.alloc(HEADER_BYTES + rawBytes);
  bytes.writeUInt16LE(0x5a4d, 0);
  bytes.writeUInt32LE(PE_OFFSET, 60);
  bytes.writeUInt32LE(0x4550, PE_OFFSET);
  bytes.writeUInt16LE(options.machine ?? 0x14c, PE_OFFSET + 4);
  bytes.writeUInt16LE(1, PE_OFFSET + 6);
  bytes.writeUInt16LE(OPTIONAL_BYTES, PE_OFFSET + 20);
  bytes.writeUInt16LE(0x102, PE_OFFSET + 22);
  bytes.writeUInt16LE(0x10b, OPTIONAL);
  bytes.writeUInt32LE(entry, OPTIONAL + 16);
  bytes.writeUInt32LE(imageBase, OPTIONAL + 28);
  bytes.writeUInt32LE(0x1000, OPTIONAL + 32);
  bytes.writeUInt32LE(0x200, OPTIONAL + 36);
  bytes.writeUInt32LE(
    SECTION_RVA + Math.ceil(rawBytes / 0x1000) * 0x1000,
    OPTIONAL + 56,
  );
  bytes.writeUInt32LE(HEADER_BYTES, OPTIONAL + 60);
  bytes.writeUInt16LE(2, OPTIONAL + 68);
  bytes.writeUInt32LE(16, OPTIONAL + 92);
  bytes.writeUInt32LE(descriptors, OPTIONAL + 96 + 8);
  bytes.writeUInt32LE(40, OPTIONAL + 96 + 12);
  const sectionAt = OPTIONAL + OPTIONAL_BYTES;
  bytes.write(".text", sectionAt, "ascii");
  bytes.writeUInt32LE(cursor, sectionAt + 8);
  bytes.writeUInt32LE(SECTION_RVA, sectionAt + 12);
  bytes.writeUInt32LE(rawBytes, sectionAt + 16);
  bytes.writeUInt32LE(HEADER_BYTES, sectionAt + 20);
  bytes.writeUInt32LE(0xe0000020, sectionAt + 36);
  section.copy(bytes, HEADER_BYTES, 0, rawBytes);
  return {
    bytes,
    entry,
    descriptors,
    thunk,
    iat,
    header,
    projectInfo,
    objectTable,
    guiTable,
    formData,
    objects: layouts,
  };
};
