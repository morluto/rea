import { setImmediate } from "node:timers/promises";

import {
  BinaryFormatFailure,
  BinaryReader,
  BinaryResourceFailure,
  createFileMappingIndex,
} from "../../domain/binaryContainer.js";
import { bufferByteSource } from "../../domain/byteSource.js";
import { hexLiteral } from "../../domain/hexLiteral.js";
import {
  MFC_RUNTIME_CLASS_LIMITATIONS,
  type InspectMfcRuntimeClassesInput,
  type MfcRuntimeClass,
  type MfcRuntimeClasses,
} from "../../domain/native/mfcRuntimeClasses.js";
import { peImageBaseHex, peVa } from "../../domain/native/peAddressSpace.js";
import {
  peDeclaredFileMappings,
  readPeImage,
  type PeImage,
} from "../../domain/native/peImage.js";
import { PE_IMPORT_BUDGETS } from "../../domain/native/peImports.js";
import { peSubjectArchitecture } from "../../domain/peMachine.js";
import { peSectionVirtualExtent } from "../../domain/peSectionHeader.js";
import { assertArtifactReadActive } from "../../resources/index.js";
import { parsePeImportsFromHandle } from "./PeImportParser.js";

const MAXIMUM_NAME_BYTES = 2048;
const MAXIMUM_RELATIVE_JUMPS = 4;
const GETTER_BYTES = 8;
const SLOTS_PER_YIELD = 65536;
const NOT_SERIALIZABLE = 0xffff;
const VERSIONABLE_SCHEMA = 0x80000000;
const UNDEFINED_SCHEMA_BITS = 0x7fff0000;
const IDENTIFIER = /^[A-Za-z_]\w*$/u;
const MFC_LIBRARY = /^mfc[a-z]?\d{2,3}u?d?\.dll$/iu;
const CLASS_IMPORT_SYMBOL = {
  "imported-getter":
    /^\?GetThisClass@([A-Za-z_]\w*)@(?:[A-Za-z_]\w*@)*@S[AG]P(?:A|EA)UCRuntimeClass@@XZ$/u,
  "imported-record":
    /^\?class([A-Za-z_]\w*)@\1@(?:[A-Za-z_]\w*@)*@2UCRuntimeClass@@[AB]$/u,
} as const;
const RETURN = 0xc3;
const GETTER_FORMS = {
  32: [
    { kind: "relative-jump", opcode: [0xe9], returns: false },
    { kind: "record", opcode: [0xb8], returns: true },
    { kind: "imported-record", opcode: [0xa1], returns: true },
    { kind: "imported-getter", opcode: [0xff, 0x25], returns: false },
  ],
  64: [
    { kind: "relative-jump", opcode: [0xe9], returns: false },
    { kind: "record", opcode: [0x48, 0x8d, 0x05], returns: true },
    { kind: "imported-record", opcode: [0x48, 0x8b, 0x05], returns: true },
    { kind: "imported-getter", opcode: [0xff, 0x25], returns: false },
    { kind: "imported-getter", opcode: [0x48, 0xff, 0x25], returns: false },
  ],
} as const;

interface RuntimeClassRecord {
  readonly rva: number;
  readonly offset: number;
  readonly nameRva: number;
  readonly size: number;
  readonly schema: number;
  readonly create: number | null;
  readonly base: number | null;
  readonly holdsAddress: boolean;
}

interface ImportSlot {
  readonly dll: string;
  readonly symbol: string | null;
  readonly ordinal: number | null;
}

type Records = ReadonlyMap<number, RuntimeClassRecord>;
type BaseLink =
  | { readonly link: "direct" | "getter"; readonly parent: RuntimeClassRecord }
  | ({ readonly link: "import"; readonly name: string | null } & ImportSlot)
  | null;

const createImageView = (bytes: Buffer, image: PeImage) => {
  const reader = new BinaryReader(bytes, true, "pe");
  const files = createFileMappingIndex(
    peDeclaredFileMappings(image),
    image.zero_fills,
  );
  const code = createFileMappingIndex(image.executable_mappings ?? []);
  const wide = image.bits === 64;
  const baseHigh = Number(image.image_base >> 32n);
  const baseLow = Number(image.image_base & 0xffffffffn);
  let imageEnd = 0;
  for (const { virtual_address, virtual_size, raw_size } of image.sections)
    imageEnd = Math.max(
      imageEnd,
      virtual_address + peSectionVirtualExtent(virtual_size, raw_size),
    );
  const imageRva = (low: number, high: number): number | undefined => {
    const rva = (high - baseHigh) * 0x100000000 + low - baseLow;
    return rva >= 0 && rva < imageEnd ? rva : undefined;
  };
  const span = (index: typeof files, rva: number, maximum: number) => {
    const mapped = index.prefix(image.image_base + BigInt(rva), maximum);
    return mapped === null
      ? null
      : bytes.subarray(mapped.offset, mapped.offset + mapped.size);
  };
  return {
    width: image.bits / 8,
    va: (rva: number) => peVa(image.image_base, rva),
    u32: (offset: number) => reader.u32(offset),
    pointer: (offset: number): number | null | undefined => {
      const low = reader.u32(offset);
      const high = wide ? reader.u32(offset + 4) : 0;
      return low === 0 && high === 0 ? null : imageRva(low, high);
    },
    isCode: (rva: number) => span(code, rva, 1) !== null,
    identifier: (rva: number): string | null => {
      const text = span(files, rva, MAXIMUM_NAME_BYTES);
      const end = text?.indexOf(0) ?? -1;
      const name = text?.toString("latin1", 0, Math.max(end, 0)) ?? "";
      return IDENTIFIER.test(name) ? name : null;
    },
    getter: (rva: number) => {
      let at = rva;
      for (let jumps = 0; jumps <= MAXIMUM_RELATIVE_JUMPS; jumps++) {
        const stub = span(code, at, GETTER_BYTES);
        if (stub === null) return null;
        const form = GETTER_FORMS[image.bits].find(
          ({ opcode, returns }) =>
            stub.length >= opcode.length + 4 &&
            opcode.every((byte, index) => stub[index] === byte) &&
            (!returns || stub[opcode.length + 4] === RETURN),
        );
        if (form === undefined) return null;
        const { kind, opcode } = form;
        const operand = new BinaryReader(stub, true, "pe");
        const target =
          wide || kind === "relative-jump"
            ? at + opcode.length + 4 + operand.i32(opcode.length)
            : imageRva(operand.u32(opcode.length), 0);
        if (target === undefined) return null;
        if (kind !== "relative-jump") return { kind, target };
        at = target;
      }
      return null;
    },
  };
};
type ImageView = ReturnType<typeof createImageView>;

const recordAt = (
  view: ImageView,
  offset: number,
  rva: number,
): RuntimeClassRecord | null => {
  const { width } = view;
  const nameRva = view.pointer(offset);
  if (nameRva === null || nameRva === undefined) return null;
  const size = view.u32(offset + width);
  const schema = view.u32(offset + width + 4);
  const create = view.pointer(offset + width + 8);
  const base = view.pointer(offset + 2 * width + 8);
  if (
    size < width ||
    size > 0x7fffffff ||
    (schema & UNDEFINED_SCHEMA_BITS) !== 0 ||
    create === undefined ||
    base === undefined ||
    view.pointer(offset + 3 * width + 8) !== null ||
    (create === null ? schema !== NOT_SERIALIZABLE : !view.isCode(create))
  )
    return null;
  const name = view.identifier(nameRva);
  if (
    name === null ||
    (base === null && (name !== "CObject" || size !== width || create !== null))
  )
    return null;
  return {
    rva,
    offset,
    nameRva,
    size,
    schema,
    create,
    base,
    holdsAddress: typeof view.pointer(offset + width) === "number",
  };
};

const scanRecords = async (
  view: ImageView,
  { sections }: PeImage,
  input: InspectMfcRuntimeClassesInput,
  signal: AbortSignal | undefined,
): Promise<Records> => {
  const { max_file_bytes, max_records } = input;
  const scanned = sections.reduce((total, { size }) => total + size, 0);
  if (scanned > max_file_bytes)
    throw new BinaryResourceFailure(
      "search",
      max_file_bytes,
      `PE sections map ${String(scanned)} bytes to scan, above max_file_bytes (${String(max_file_bytes)})`,
      "max_file_bytes",
      "bytes",
      scanned,
    );
  const recordBytes = 4 * view.width + 8;
  const records = new Map<number, RuntimeClassRecord>();
  let slots = 0;
  for (const { offset, size, virtual_address } of sections)
    for (let at = 0; at + recordBytes <= size; at += view.width) {
      if (++slots % SLOTS_PER_YIELD === 0) {
        await setImmediate();
        assertArtifactReadActive(signal);
      }
      const rva = virtual_address + at;
      const record = recordAt(view, offset + at, rva);
      if (record === null) continue;
      records.set(rva, record);
      if (records.size > max_records)
        throw new BinaryResourceFailure(
          "search",
          max_records,
          `More records look like CRuntimeClass than max_records allows (${String(max_records)})`,
          "max_records",
          "entries",
        );
    }
  return records;
};

const readImportSlots = async (
  bytes: Buffer,
  artifact: MfcRuntimeClasses["artifact"],
  input: InspectMfcRuntimeClassesInput,
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<number, ImportSlot>> => {
  const slots = new Map<number, ImportSlot>();
  try {
    const { imports, delay_imports } = await parsePeImportsFromHandle(
      bufferByteSource(bytes),
      artifact,
      {
        ...input,
        max_dlls: PE_IMPORT_BUDGETS.max_dlls.maximum,
        max_functions: PE_IMPORT_BUDGETS.max_functions.maximum,
        max_text_bytes: PE_IMPORT_BUDGETS.max_text_bytes.default_value,
      },
      signal,
    );
    for (const { name: dll, functions } of [...imports, ...delay_imports])
      if (dll !== null)
        for (const { iat_rva, name: symbol, ordinal } of functions)
          slots.set(iat_rva, { dll, symbol, ordinal });
  } catch (cause) {
    if (!(cause instanceof BinaryResourceFailure)) throw cause;
  }
  return slots;
};

const baseLink = (
  view: ImageView,
  records: Records,
  slots: ReadonlyMap<number, ImportSlot>,
  { base }: RuntimeClassRecord,
): BaseLink | undefined => {
  if (base === null) return null;
  const direct = records.get(base);
  if (direct !== undefined) return { link: "direct", parent: direct };
  const getter = view.getter(base);
  if (getter === null) return undefined;
  const { kind, target } = getter;
  if (kind === "record") {
    const parent = records.get(target);
    return parent === undefined ? undefined : { link: "getter", parent };
  }
  const slot = slots.get(target);
  if (slot === undefined) return undefined;
  const name =
    slot.ordinal !== null && MFC_LIBRARY.test(slot.dll)
      ? null
      : CLASS_IMPORT_SYMBOL[kind].exec(slot.symbol ?? "")?.[1];
  return name === undefined ? undefined : { link: "import", name, ...slot };
};

const proveClasses = (
  records: Records,
  linkOf: (record: RuntimeClassRecord) => BaseLink | undefined,
) => {
  const proven = new Map<RuntimeClassRecord, BaseLink>();
  const derived = new Map<
    RuntimeClassRecord,
    [RuntimeClassRecord, BaseLink][]
  >();
  let candidates = 0;
  for (const record of records.values()) {
    const link = linkOf(record);
    if (link !== undefined || !record.holdsAddress) candidates++;
    if (link === undefined || record.holdsAddress) continue;
    if (link === null || link.link === "import") proven.set(record, link);
    else {
      const siblings = derived.get(link.parent) ?? [];
      siblings.push([record, link]);
      derived.set(link.parent, siblings);
    }
  }
  for (const parent of proven.keys())
    for (const [record, link] of derived.get(parent) ?? [])
      if (record.size >= parent.size) proven.set(record, link);
  return { proven, unresolved: candidates - proven.size };
};

const describeClass = (
  view: ImageView,
  { rva, offset, nameRva, size, schema, create }: RuntimeClassRecord,
  base: BaseLink,
): MfcRuntimeClass => ({
  address: view.va(rva),
  file_offset: offset,
  name: view.identifier(nameRva)!,
  name_address: view.va(nameRva),
  object_size: size,
  schema:
    schema === NOT_SERIALIZABLE
      ? null
      : {
          number: schema & 0xffff,
          versionable: schema >= VERSIONABLE_SCHEMA,
        },
  create_object: create === null ? null : view.va(create),
  base:
    base === null || base.link === "import"
      ? base
      : {
          link: base.link,
          name: view.identifier(base.parent.nameRva)!,
          address: view.va(base.parent.rva),
        },
});

export const parseMfcRuntimeClasses = async (
  bytes: Buffer,
  artifact: MfcRuntimeClasses["artifact"],
  input: InspectMfcRuntimeClassesInput,
  signal?: AbortSignal,
): Promise<MfcRuntimeClasses> => {
  assertArtifactReadActive(signal);
  const image = readPeImage(bytes);
  const format = image.bits === 64 ? "pe32-plus" : "pe32";
  const architecture = peSubjectArchitecture(image.pe_machine, format);
  if (architecture !== "x86" && architecture !== "x86_64")
    throw new BinaryFormatFailure(
      "unsupported",
      `MFC runtime-class records are decoded for x86 and x64 images, not for PE machine ${hexLiteral(image.pe_machine)}`,
      { format: "pe" },
    );
  const view = createImageView(bytes, image);
  const records = await scanRecords(view, image, input, signal);
  const slots = await readImportSlots(bytes, artifact, input, signal);
  const { proven, unresolved } = proveClasses(records, (record) =>
    baseLink(view, records, slots, record),
  );
  const classes = [...proven].sort(([left], [right]) => left.rva - right.rva);
  const serializable = classes.filter(
    ([{ schema }]) => schema !== NOT_SERIALIZABLE,
  );
  const selected = input.kind === "all" ? classes : serializable;
  const page = selected.slice(input.offset, input.offset + input.limit);
  const end = input.offset + page.length;
  return {
    artifact,
    format,
    machine: image.pe_machine,
    image_base: peImageBaseHex(image.image_base),
    coverage: {
      status: unresolved === 0 ? "complete" : "partial",
      classes: classes.length,
      serializable_classes: serializable.length,
      unresolved_records: unresolved,
    },
    page: {
      kind: input.kind,
      offset: input.offset,
      limit: input.limit,
      returned: page.length,
      total: selected.length,
      next_offset: end < selected.length ? end : null,
    },
    classes: page.map(([record, base]) => describeClass(view, record, base)),
    limitations: [
      MFC_RUNTIME_CLASS_LIMITATIONS.scope,
      ...(unresolved === 0 ? [] : [MFC_RUNTIME_CLASS_LIMITATIONS.unresolved]),
    ],
  };
};
