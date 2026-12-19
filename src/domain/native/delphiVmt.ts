import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  BinaryMappingFailure,
  BinaryReader,
  createFileMappingIndex,
  type FileMappingIndex,
} from "../binaryContainer.js";
import type { FileMapping, ZeroFillMapping } from "../virtualFileMapping.js";

const le = (bytes: Buffer) => new BinaryReader(bytes, true, "pe");

export const DELPHI_VMT_LAYOUTS = [
  {
    id: "win32-22-slot",
    pointerBytes: 4,
    selfPtr: -88,
    intfTable: -84,
    autoTable: -80,
    initTable: -76,
    typeInfo: -72,
    fieldTable: -68,
    methodTable: -64,
    dynamicTable: -60,
    className: -56,
    instanceSize: -52,
    parent: -48,
  },
  {
    id: "win32-19-slot",
    pointerBytes: 4,
    selfPtr: -76,
    intfTable: -72,
    autoTable: -68,
    initTable: -64,
    typeInfo: -60,
    fieldTable: -56,
    methodTable: -52,
    dynamicTable: -48,
    className: -44,
    instanceSize: -40,
    parent: -36,
  },
  {
    id: "win64-25-slot",
    pointerBytes: 8,
    selfPtr: -200,
    intfTable: -192,
    autoTable: -184,
    initTable: -176,
    typeInfo: -168,
    fieldTable: -160,
    methodTable: -152,
    dynamicTable: -144,
    className: -136,
    instanceSize: -128,
    parent: -120,
  },
  {
    id: "win64-22-slot",
    pointerBytes: 8,
    selfPtr: -176,
    intfTable: -168,
    autoTable: -160,
    initTable: -152,
    typeInfo: -144,
    fieldTable: -136,
    methodTable: -128,
    dynamicTable: -120,
    className: -112,
    instanceSize: -104,
    parent: -96,
  },
] as const;
export const DELPHI_VMT_LAYOUT_IDS = [
  "win32-22-slot",
  "win32-19-slot",
  "win64-25-slot",
  "win64-22-slot",
] as const satisfies readonly (typeof DELPHI_VMT_LAYOUTS)[number]["id"][];
type VmtLayout = (typeof DELPHI_VMT_LAYOUTS)[number];
type VmtLayoutId = VmtLayout["id"];

const TK_CLASS = 7;
const MAX_INSTANCE_SIZE = 0x40000000;
const SCAN_YIELD_BYTES = 4 * 1024 * 1024;
const CLASS_YIELD_INTERVAL = 1024;
const NAME_PUNCTUATION: ReadonlySet<number> = new Set(
  [..."_.<>,@$:&`[]"].map((character) => character.charCodeAt(0)),
);
const NAME_START_PUNCTUATION: ReadonlySet<number> = new Set(
  [..."_@"].map((character) => character.charCodeAt(0)),
);

const uint = z.number().int().min(0).max(0xffffffff);
const tableStatus = z.enum(["absent", "decoded", "malformed", "stopped"]);

export const delphiClassSchema = z.strictObject({
  name: z.string().min(1),
  layout: z.enum(DELPHI_VMT_LAYOUT_IDS),
  vmt_rva: uint,
  vmt_offset: uint,
  instance_size: uint,
  parent: z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("resolved"),
      name: z.string().min(1),
      vmt_rva: uint,
    }),
    z.strictObject({ status: z.literal("unresolved"), cell_rva: uint }),
    z.strictObject({ status: z.literal("none") }),
  ]),
  unit_name: z.string().nullable(),
  published_methods: z.array(z.strictObject({ name: z.string(), rva: uint })),
  published_fields: z.array(
    z.strictObject({
      name: z.string(),
      offset: uint,
      class_name: z.string().nullable(),
    }),
  ),
  tables: z.strictObject({
    methods: tableStatus,
    fields: tableStatus,
  }),
});
export type DelphiClass = z.infer<typeof delphiClassSchema>;

export interface DelphiImageSegment {
  readonly name: string;
  readonly rva: number;
  readonly fileOffset: number;
  readonly bytes: Buffer;
}

export interface DelphiVmtScan {
  readonly layouts: VmtLayoutId[];
  readonly classes: DelphiClass[];
  readonly candidates: number;
  readonly rejected: number;
  readonly stopReason: "max_classes" | "max_published_members" | null;
}

export interface DelphiScanImage {
  readonly image_base: bigint;
  readonly bits: 32 | 64;
  readonly mappings: readonly FileMapping[];
  readonly zero_fills: readonly ZeroFillMapping[];
}

class ImageView {
  readonly #byOffset: readonly DelphiImageSegment[];
  readonly #widest: readonly DelphiImageSegment[];
  readonly #index: FileMappingIndex;

  constructor(
    segments: readonly DelphiImageSegment[],
    image: DelphiScanImage,
    readonly base: number,
    readonly pointerBytes: 4 | 8,
  ) {
    this.#index = createFileMappingIndex(image.mappings, image.zero_fills);
    const byOffset = [...segments].sort(
      (left, right) => left.fileOffset - right.fileOffset,
    );
    const widest: DelphiImageSegment[] = [];
    for (const segment of byOffset) {
      const previous = widest.at(-1);
      widest.push(
        previous !== undefined &&
          previous.fileOffset + previous.bytes.length >=
            segment.fileOffset + segment.bytes.length
          ? previous
          : segment,
      );
    }
    this.#byOffset = byOffset;
    this.#widest = widest;
  }

  #buffer(
    offset: number,
    length: number,
  ): { readonly segment: DelphiImageSegment; readonly at: number } | undefined {
    let low = 0;
    let high = this.#byOffset.length - 1;
    if (high < 0 || (this.#byOffset[0]?.fileOffset ?? 0) > offset)
      return undefined;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if ((this.#byOffset[middle]?.fileOffset ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    const segment = this.#widest[low];
    if (
      segment === undefined ||
      offset + length > segment.fileOffset + segment.bytes.length
    )
      return undefined;
    return { segment, at: offset - segment.fileOffset };
  }

  #locate(
    rva: number,
    length: number,
  ): { readonly segment: DelphiImageSegment; readonly at: number } | undefined {
    if (!Number.isSafeInteger(rva) || rva < 0) return undefined;
    let offset: number | undefined;
    try {
      offset = this.#index.tryOffset(BigInt(this.base + rva), length);
    } catch (cause: unknown) {
      if (cause instanceof BinaryMappingFailure) return undefined;
      throw cause;
    }
    return offset === undefined ? undefined : this.#buffer(offset, length);
  }

  bytes(rva: number, length: number): Buffer | undefined {
    if (length === 0) return this.#locate(rva, 1) && Buffer.alloc(0);
    const found = this.#locate(rva, length);
    return found?.segment.bytes.subarray(found.at, found.at + length);
  }

  u16(rva: number): number | undefined {
    const field = this.bytes(rva, 2);
    return field === undefined ? undefined : le(field).u16(0);
  }

  i32(rva: number): number | undefined {
    const field = this.bytes(rva, 4);
    return field === undefined ? undefined : le(field).i32(0);
  }

  fileOffset(rva: number): number | undefined {
    const found = this.#locate(rva, 1);
    return found === undefined
      ? undefined
      : found.segment.fileOffset + found.at;
  }

  pointer(rva: number): number | undefined {
    const slot = this.bytes(rva, this.pointerBytes);
    if (slot === undefined) return undefined;
    return readPointer(slot, 0, this.pointerBytes);
  }

  target(va: number, length = 1): number | undefined {
    const rva = va - this.base;
    return rva >= 0 &&
      rva <= 0xffffffff &&
      this.bytes(rva, length) !== undefined
      ? rva
      : undefined;
  }

  shortString(rva: number): string | undefined {
    const length = this.bytes(rva, 1)?.[0];
    if (length === undefined) return undefined;
    const raw = this.bytes(rva + 1, length);
    return raw === undefined
      ? undefined
      : (decodeUtf8PreservingBomOrNull(raw) ?? undefined);
  }
}

const readPointer = (
  bytes: Buffer,
  at: number,
  pointerBytes: 4 | 8,
): number | undefined => {
  const reader = le(bytes);
  if (pointerBytes === 4) return reader.u32(at);
  const high = reader.u32(at + 4);
  return high >= 0x200000 ? undefined : high * 0x100000000 + reader.u32(at);
};

export const isDelphiName = (name: string): boolean => {
  if (name.length === 0) return false;
  for (let index = 0; index < name.length; index += 1) {
    const code = name.charCodeAt(index);
    if (code >= 0x80) continue;
    const letter =
      (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    const digit = code >= 0x30 && code <= 0x39;
    if (
      index === 0
        ? letter || NAME_START_PUNCTUATION.has(code)
        : letter || digit || NAME_PUNCTUATION.has(code)
    )
      continue;
    return false;
  }
  return true;
};

interface ValidatedVmt {
  readonly layout: VmtLayout;
  readonly rva: number;
  readonly fileOffset: number;
  readonly name: string;
  readonly instanceSize: number;
  readonly parentCell: number | null;
  readonly typeInfo: number;
  readonly fieldTable: number;
  readonly methodTable: number;
}

const validateVmt = (
  view: ImageView,
  layout: VmtLayout,
  rva: number,
): ValidatedVmt | undefined => {
  const slot = (offset: number) => view.pointer(rva + offset);
  if (slot(layout.selfPtr) !== view.base + rva) return undefined;
  const fileOffset = view.fileOffset(rva);
  if (fileOffset === undefined) return undefined;
  const nameVa = slot(layout.className);
  const nameRva = nameVa === undefined ? undefined : view.target(nameVa);
  const name = nameRva === undefined ? undefined : view.shortString(nameRva);
  if (name === undefined || !isDelphiName(name)) return undefined;
  const size = view.i32(rva + layout.instanceSize);
  if (
    size === undefined ||
    size < layout.pointerBytes ||
    size > MAX_INSTANCE_SIZE
  )
    return undefined;
  const optional = (offset: number): number | undefined | null => {
    const va = slot(offset);
    if (va === undefined) return undefined;
    if (va === 0) return null;
    return view.target(va);
  };
  const tables = [
    layout.intfTable,
    layout.autoTable,
    layout.initTable,
    layout.typeInfo,
    layout.fieldTable,
    layout.methodTable,
    layout.dynamicTable,
  ].map(optional);
  if (tables.some((table) => table === undefined)) return undefined;
  const parentVa = slot(layout.parent);
  if (parentVa === undefined) return undefined;
  let parentCell: number | null = null;
  if (parentVa === 0) {
    if (name !== "TObject") return undefined;
  } else {
    const cell = view.target(parentVa, layout.pointerBytes);
    if (cell === undefined) return undefined;
    parentCell = cell;
  }
  const table = (offset: number) => optional(offset) ?? 0;
  return {
    layout,
    rva,
    fileOffset,
    name,
    instanceSize: size,
    parentCell,
    typeInfo: table(layout.typeInfo),
    fieldTable: table(layout.fieldTable),
    methodTable: table(layout.methodTable),
  };
};

export const scanDelphiVmts = async (
  segments: readonly DelphiImageSegment[],
  image: DelphiScanImage,
  maxClasses: number,
  maxMembers: number,
  signal?: AbortSignal,
): Promise<DelphiVmtScan> => {
  const imageBase = image.image_base;
  const pointerBytes = image.bits === 64 ? 8 : 4;
  const layouts = DELPHI_VMT_LAYOUTS.filter(
    (layout) => layout.pointerBytes === pointerBytes,
  );
  const empty: DelphiVmtScan = {
    layouts: [],
    classes: [],
    candidates: 0,
    rejected: 0,
    stopReason: null,
  };
  if (imageBase > BigInt(Number.MAX_SAFE_INTEGER - 0xffffffff)) return empty;
  const view = new ImageView(segments, image, Number(imageBase), pointerBytes);
  const found: ValidatedVmt[] = [];
  const ordered = [...segments].sort((left, right) => left.rva - right.rva);
  const examinedTo = new Map<number, number>();
  const yieldSlots = SCAN_YIELD_BYTES / pointerBytes;
  let slots = 0;
  let candidates = 0;
  let stopped = false;
  scan: for (const segment of ordered) {
    const { bytes } = segment;
    const alignment = segment.rva % pointerBytes;
    const done = examinedTo.get(alignment) ?? 0;
    const first = done <= segment.rva ? 0 : done - segment.rva;
    const end = segment.rva + bytes.length - (bytes.length % pointerBytes);
    if (end > done) examinedTo.set(alignment, end);
    for (
      let at = first;
      at + pointerBytes <= bytes.length;
      at += pointerBytes
    ) {
      if (slots % yieldSlots === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      slots += 1;
      const va = readPointer(bytes, at, pointerBytes);
      if (va === undefined) continue;
      const distance = va - view.base - (segment.rva + at);
      for (const layout of layouts) {
        if (distance !== -layout.selfPtr) continue;
        const classRva = segment.rva + at + distance;
        candidates += 1;
        const vmt = validateVmt(view, layout, classRva);
        if (vmt === undefined) continue;
        if (found.length === maxClasses) {
          stopped = true;
          break scan;
        }
        found.push(vmt);
      }
    }
  }
  const byVa = new Map(found.map((vmt) => [view.base + vmt.rva, vmt]));
  const classOf = (cellRva: number): ValidatedVmt | undefined => {
    const va = view.pointer(cellRva);
    return va === undefined ? undefined : byVa.get(va);
  };
  const members = { remaining: maxMembers };
  const classes: DelphiClass[] = [];
  for (const [index, vmt] of found
    .sort((left, right) => left.rva - right.rva)
    .entries()) {
    if (index % CLASS_YIELD_INTERVAL === 0) {
      await setImmediate();
      signal?.throwIfAborted();
    }
    const parent =
      vmt.parentCell === null ? undefined : classOf(vmt.parentCell);
    const methods = publishedMethods(view, vmt.methodTable, members);
    const fields = publishedFields(view, vmt.fieldTable, classOf, members);
    classes.push({
      name: vmt.name,
      layout: vmt.layout.id,
      vmt_rva: vmt.rva,
      vmt_offset: vmt.fileOffset,
      instance_size: vmt.instanceSize,
      parent:
        vmt.parentCell === null
          ? { status: "none" }
          : parent === undefined
            ? { status: "unresolved", cell_rva: vmt.parentCell }
            : { status: "resolved", name: parent.name, vmt_rva: parent.rva },
      unit_name: unitName(view, vmt),
      published_methods: methods.entries,
      published_fields: fields.entries,
      tables: { methods: methods.status, fields: fields.status },
    });
  }
  const membersStopped = classes.some(
    (entry) =>
      entry.tables.methods === "stopped" || entry.tables.fields === "stopped",
  );
  return {
    layouts: DELPHI_VMT_LAYOUT_IDS.filter((id) =>
      found.some((vmt) => vmt.layout.id === id),
    ),
    classes,
    candidates,
    rejected: candidates - found.length - (stopped ? 1 : 0),
    stopReason: stopped
      ? "max_classes"
      : membersStopped
        ? "max_published_members"
        : null,
  };
};

type TableStatus = DelphiClass["tables"]["methods"];
interface MemberAllowance {
  remaining: number;
}

const publishedMethods = (
  view: ImageView,
  table: number,
  members: MemberAllowance,
): { entries: DelphiClass["published_methods"]; status: TableStatus } => {
  if (table === 0) return { entries: [], status: "absent" };
  const pointer = view.pointerBytes;
  const count = view.u16(table);
  if (count === undefined) return { entries: [], status: "malformed" };
  const entries: DelphiClass["published_methods"] = [];
  let at = table + 2;
  for (let index = 0; index < count; index += 1) {
    if (members.remaining === 0) return { entries, status: "stopped" };
    const size = view.u16(at);
    const va = view.pointer(at + 2);
    const name = view.shortString(at + 2 + pointer);
    if (
      size === undefined ||
      va === undefined ||
      name === undefined ||
      !isDelphiName(name) ||
      size < 2 + pointer + 1 + Buffer.byteLength(name) ||
      view.bytes(at, size) === undefined
    )
      return { entries, status: "malformed" };
    const rva = view.target(va);
    if (rva === undefined) return { entries, status: "malformed" };
    members.remaining -= 1;
    entries.push({ name, rva });
    at += size;
  }
  return { entries, status: "decoded" };
};

const publishedFields = (
  view: ImageView,
  table: number,
  classOf: (cellRva: number) => ValidatedVmt | undefined,
  members: MemberAllowance,
): { entries: DelphiClass["published_fields"]; status: TableStatus } => {
  if (table === 0) return { entries: [], status: "absent" };
  const pointer = view.pointerBytes;
  const count = view.u16(table);
  const classTabVa = view.pointer(table + 2);
  if (count === undefined || classTabVa === undefined)
    return { entries: [], status: "malformed" };
  const classTab = classTabVa === 0 ? undefined : view.target(classTabVa, 2);
  const classCount = classTab === undefined ? 0 : (view.u16(classTab) ?? 0);
  if (
    classTabVa !== 0 &&
    (classTab === undefined ||
      view.bytes(classTab, 2 + classCount * pointer) === undefined)
  )
    return { entries: [], status: "malformed" };
  const fieldClass = (typeIndex: number): string | null => {
    if (classTab === undefined || typeIndex >= classCount) return null;
    const cellVa = view.pointer(classTab + 2 + typeIndex * pointer);
    const cell =
      cellVa === undefined || cellVa === 0
        ? undefined
        : view.target(cellVa, pointer);
    return cell === undefined ? null : (classOf(cell)?.name ?? null);
  };
  const entries: DelphiClass["published_fields"] = [];
  let at = table + 2 + pointer;
  for (let index = 0; index < count; index += 1) {
    if (members.remaining === 0) return { entries, status: "stopped" };
    const header = view.bytes(at, 6);
    const name = view.shortString(at + 6);
    if (header === undefined || name === undefined || !isDelphiName(name))
      return { entries, status: "malformed" };
    members.remaining -= 1;
    entries.push({
      name,
      offset: le(header).u32(0),
      class_name: fieldClass(le(header).u16(4)),
    });
    at += 6 + 1 + Buffer.byteLength(name);
  }
  return { entries, status: "decoded" };
};

const unitName = (view: ImageView, vmt: ValidatedVmt): string | null => {
  if (vmt.typeInfo === 0) return null;
  if (view.bytes(vmt.typeInfo, 1)?.[0] !== TK_CLASS) return null;
  const name = view.shortString(vmt.typeInfo + 1);
  if (name !== vmt.name) return null;
  const data = vmt.typeInfo + 2 + Buffer.byteLength(name);
  if (view.pointer(data) !== view.base + vmt.rva) return null;
  const unit = view.shortString(data + 2 * view.pointerBytes + 2);
  return unit !== undefined && isDelphiName(unit) ? unit : null;
};
