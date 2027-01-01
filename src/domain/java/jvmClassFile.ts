import { sha256Hex } from "../../kernel/sha256Hex.js";
import type {
  JvmBytecode,
  JvmClassNamePage,
  JvmMemberPage,
  JvmReferencePage,
} from "./jvmMembers.js";
import { BinaryReader, bufferView } from "../binaryContainer.js";
import type { JvmClassMetadata } from "../formatMetadata/jvmClassMetadata.js";
import { JVM_CLASS_FLAGS } from "./jvmAccessFlags.js";
import { decodeJvmModifiedUtf8, matchUtf8Constant } from "./jvmModifiedUtf8.js";
import {
  JvmDebugMetadataCollector,
  type JvmDebugAttribute,
  type JvmDebugMetadataOptions,
  type JvmDebugMethodIdentity,
} from "./jvmDebugMetadata.js";

export const MAX_JVM_CLASS_IDENTITY_BYTES = 16 * 1024 * 1024;

export const JVM_CLASS_IDENTITY_LIMIT_REASON =
  "FAT/JVM identity is unresolved because the class identity scan exceeds the 16 MiB limit";

class ClassFileCursor {
  private offset = 0;
  readonly reader: BinaryReader;

  constructor(bytes: Uint8Array) {
    const view = bufferView(bytes);
    this.reader = new BinaryReader(view, false, "JVM class");
  }

  get position(): number {
    return this.offset;
  }

  bytesAt(offset: number, size: number): Uint8Array {
    return this.reader.bytes.subarray(offset, offset + size);
  }

  get remaining(): number {
    return this.reader.bytes.length - this.offset;
  }

  u1(): number | null {
    if (!this.has(1)) return null;
    return this.reader.u8(this.offset++);
  }

  u2(): number | null {
    if (!this.has(2)) return null;
    const value = this.reader.u16(this.offset);
    this.offset += 2;
    return value;
  }

  u4(): number | null {
    if (!this.has(4)) return null;
    const value = this.reader.u32(this.offset);
    this.offset += 4;
    return value;
  }

  skip(length: number): boolean {
    if (!Number.isSafeInteger(length) || length < 0 || !this.has(length))
      return false;
    this.offset += length;
    return true;
  }

  private has(length: number): boolean {
    return length <= this.remaining;
  }
}

const readClassVersion = (cursor: ClassFileCursor) => {
  if (cursor.u4() !== 0xcafebabe) return null;
  const minor = cursor.u2();
  const major = cursor.u2();
  if (minor === null || major === null || major < 45) return null;
  return major < 56 || minor === 0 || minor === 65535 ? { major, minor } : null;
};

export const hasJvmClassHeader = (bytes: Uint8Array): boolean =>
  readClassVersion(new ClassFileCursor(bytes)) !== null;

const fixedConstantBytes: Readonly<Partial<Record<number, number>>> = {
  3: 4,
  4: 4,
  5: 8,
  6: 8,
  7: 2,
  8: 2,
  9: 4,
  10: 4,
  11: 4,
  12: 4,
  15: 3,
  16: 2,
  17: 4,
  18: 4,
  19: 2,
  20: 2,
};

const debugAttributeNames: ReadonlySet<string> = new Set([
  "SourceFile",
  "SourceDebugExtension",
  "LineNumberTable",
  "LocalVariableTable",
  "LocalVariableTypeTable",
]);

class ConstantPool {
  #debugAttributes?: Map<number, string | null | false>;

  constructor(
    private readonly reader: BinaryReader,
    readonly offsets: Uint32Array,
  ) {}

  tag(slot: number | null): number | undefined {
    const offset = slot === null ? undefined : this.offsets[slot];
    return offset ? this.reader.u8(offset) : undefined;
  }

  hasTag(slot: number | null, tag: number): boolean {
    return this.tag(slot) === tag;
  }

  u2(slot: number, at: 1 | 2 | 3 = 1): number {
    return this.reader.u16(this.offsets[slot]! + at);
  }

  readonly utf8 = (slot: number): string | null => {
    const start = this.offsets[slot]! + 3;
    return decodeJvmModifiedUtf8(
      this.reader.range(start, this.u2(slot), "JVM UTF-8 constant"),
    );
  };

  debugAttributeName(slot: number): string | null | false {
    const attributes = (this.#debugAttributes ??= new Map());
    const cached = attributes.get(slot);
    if (cached !== undefined) return cached;
    const name = this.utf8(slot);
    const result =
      name === null || debugAttributeNames.has(name) ? name : false;
    attributes.set(slot, result);
    return result;
  }

  readonly debugUtf8 = (slot: number): string | null =>
    this.hasTag(slot, 1) ? this.utf8(slot) : null;

  readonly debugUtf8MaxJsonBytes = (slot: number): number =>
    this.hasTag(slot, 1) ? 2 + this.u2(slot) * 6 : 4;

  className(slot: number): string | null {
    return slot === 0 ? null : this.utf8(this.u2(slot));
  }

  validReference(slot: number, major: number): boolean {
    const tag = this.tag(slot);
    switch (tag) {
      case 7:
      case 8:
        return this.hasTag(this.u2(slot), 1);
      case 16:
        return major >= 51 && this.hasTag(this.u2(slot), 1);
      case 19:
      case 20:
        return major >= 53 && this.hasTag(this.u2(slot), 1);
      case 12:
        return (
          this.hasTag(this.u2(slot), 1) && this.hasTag(this.u2(slot, 3), 1)
        );
      case 15:
        return validMethodHandle(
          this,
          this.reader.u8(this.offsets[slot]! + 1),
          this.u2(slot, 2),
          major,
        );
      case 17:
      case 18:
        return (
          major >= (tag === 17 ? 55 : 51) && this.hasTag(this.u2(slot, 3), 12)
        );
      default:
        return (
          memberReferenceKind(tag) === null ||
          (this.hasTag(this.u2(slot), 7) && this.hasTag(this.u2(slot, 3), 12))
        );
    }
  }
}

const readConstantPool = (
  cursor: ClassFileCursor,
  major: number,
): ConstantPool | null => {
  const count = cursor.u2();
  if (count === null || count === 0 || (count - 1) * 3 + 14 > cursor.remaining)
    return null;
  const offsets = new Uint32Array(count);
  for (let slot = 1; slot < count; slot += 1) {
    offsets[slot] = cursor.position;
    const tag = cursor.u1();
    if (tag === null) return null;
    const size = tag === 1 ? cursor.u2() : fixedConstantBytes[tag];
    if (size === null || size === undefined || !cursor.skip(size)) return null;
    if (tag === 5 || tag === 6) {
      slot += 1;
      if (slot >= count) return null;
    }
  }
  const pool = new ConstantPool(cursor.reader, offsets);
  for (let slot = 1; slot < count; slot += 1)
    if (!pool.validReference(slot, major)) return null;
  return pool;
};

const memberReferenceKind = (tag: number | undefined) => {
  switch (tag) {
    case 9:
      return "field";
    case 10:
      return "method";
    case 11:
      return "interface-method";
    default:
      return null;
  }
};

const validMethodHandle = (
  pool: ConstantPool,
  kind: number,
  reference: number,
  major: number,
): boolean => {
  if (kind < 1 || kind > 9 || major < 51) return false;
  if (kind <= 4) return pool.hasTag(reference, 9);
  if (kind === 5 || kind === 8) return pool.hasTag(reference, 10);
  if (kind === 6 || kind === 7)
    return (
      pool.hasTag(reference, 10) || (major >= 52 && pool.hasTag(reference, 11))
    );
  return pool.hasTag(reference, 11);
};

const readAttributes = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  count: number,
  visit?: (name: number, offset: number, length: number) => void,
): boolean => {
  for (let index = 0; index < count; index += 1) {
    const name = cursor.u2();
    const length = cursor.u4();
    if (
      name === null ||
      !pool.hasTag(name, 1) ||
      length === null ||
      !cursor.skip(length)
    )
      return false;
    visit?.(name, cursor.position - length, length);
  }
  return true;
};

const validExceptionTable = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  count: number,
  codeLength: number,
): boolean => {
  if (count * 8 > cursor.remaining) return false;
  for (let index = 0; index < count; index += 1) {
    const startPc = cursor.u2();
    const endPc = cursor.u2();
    const handlerPc = cursor.u2();
    const catchType = cursor.u2();
    if (
      startPc === null ||
      endPc === null ||
      handlerPc === null ||
      catchType === null ||
      startPc >= endPc ||
      endPc > codeLength ||
      handlerPc >= codeLength ||
      (catchType !== 0 && !pool.hasTag(catchType, 7))
    )
      return false;
  }
  return true;
};

const readCodeBody = (
  body: Uint8Array,
  offset: number,
  pool: ConstantPool,
  visitAttribute?: (name: number, offset: number, length: number) => void,
) => {
  const cursor = new ClassFileCursor(body);
  const stack = cursor.u2();
  const locals = cursor.u2();
  const length = cursor.u4();
  const start = cursor.position;
  if (
    stack === null ||
    locals === null ||
    length === null ||
    length === 0 ||
    length > 65_535 ||
    !cursor.skip(length)
  )
    return null;
  const exceptions = cursor.u2();
  if (
    exceptions === null ||
    !validExceptionTable(cursor, pool, exceptions, length)
  )
    return null;
  const attributes = cursor.u2();
  const complete =
    attributes !== null &&
    readAttributes(
      cursor,
      pool,
      attributes,
      visitAttribute === undefined
        ? undefined
        : (name, at, size) => visitAttribute(name, offset + at, size),
    ) &&
    cursor.remaining === 0;
  return {
    complete,
    byte_offset: offset + start,
    byte_length: length,
    max_stack: stack,
    max_locals: locals,
    exception_count: exceptions,
    attribute_count: attributes,
    bytes: cursor.bytesAt(start, length),
  };
};

type MethodCodeLocation =
  | {
      readonly status: "present";
      readonly offset: number;
      readonly length: number;
    }
  | { readonly status: "absent" }
  | {
      readonly status: "unavailable";
      readonly reason: "duplicate-code" | "unreadable-attribute-name";
    };

const locateMethodCode = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  count: number,
  isCode: (index: number) => boolean | null,
): MethodCodeLocation | null => {
  let selected: { offset: number; length: number } | undefined;
  let duplicate = false;
  let unknown = false;
  const complete = readAttributes(
    cursor,
    pool,
    count,
    (index, offset, length) => {
      const match = isCode(index);
      if (match === null) unknown = true;
      else if (match) {
        if (selected === undefined) selected = { offset, length };
        else duplicate = true;
      }
    },
  );
  if (!complete) return null;
  if (duplicate) return { status: "unavailable", reason: "duplicate-code" };
  if (unknown)
    return { status: "unavailable", reason: "unreadable-attribute-name" };
  if (selected === undefined) return { status: "absent" };
  return { status: "present", ...selected };
};

const projectMethodCode = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  location: MethodCodeLocation,
): JvmBytecode => {
  if (location.status !== "present") return location;
  const { offset, length } = location;
  const body = readCodeBody(cursor.bytesAt(offset, length), offset, pool);
  if (body === null || !body.complete || body.attribute_count === null)
    return { status: "unavailable", reason: "malformed-code" };
  const {
    bytes,
    byte_offset,
    byte_length,
    max_stack,
    max_locals,
    exception_count,
    attribute_count,
  } = body;
  return {
    status: "present",
    byte_offset,
    byte_length,
    max_stack,
    max_locals,
    exception_count,
    attribute_count,
    sha256: sha256Hex(bytes),
    bytes_hex: bufferView(bytes).toString("hex"),
  };
};

function* readDebugMethodCodeSteps(
  cursor: ClassFileCursor,
  pool: ConstantPool,
  location: MethodCodeLocation,
  member: JvmDebugMethodIdentity,
  debug: JvmDebugMetadataCollector,
  major: number,
): Generator<void> {
  if (location.status !== "present") {
    yield* debug.addMethodSteps(member, location.status, null, pool, major);
    return;
  }
  const { offset, length } = location;
  const attributes: JvmDebugAttribute[] = [];
  let unreadableName = false;
  const body = readCodeBody(
    cursor.bytesAt(offset, length),
    offset,
    pool,
    (index, start, size) => {
      const name = pool.debugAttributeName(index);
      if (name === null) unreadableName = true;
      if (
        name === "LineNumberTable" ||
        name === "LocalVariableTable" ||
        name === "LocalVariableTypeTable"
      )
        attributes.push({
          name,
          byteOffset: start,
          info: cursor.bytesAt(start, size),
        });
    },
  );
  yield* debug.addMethodSteps(
    member,
    "present",
    body === null
      ? null
      : { ...body, complete: body.complete && !unreadableName, attributes },
    pool,
    major,
  );
}

function* readMemberSteps(
  cursor: ClassFileCursor,
  pool: ConstantPool,
  page?: JvmMemberPage,
  debug?: JvmDebugMetadataCollector,
  major = 0,
): Generator<void, number | null> {
  const codeMatch =
    page?.includeBytecode || debug !== undefined
      ? matchUtf8Constant("Code")
      : undefined;
  const isCode = codeMatch && ((index: number) => codeMatch(index, pool.utf8));
  const count = cursor.u2();
  if (count === null) return null;
  for (let index = 0; index < count; index += 1) {
    if (debug?.checkpoint()) yield;
    const start = cursor.position;
    const access = cursor.u2();
    const name = cursor.u2();
    const descriptor = cursor.u2();
    const attributes = cursor.u2();
    if (
      access === null ||
      name === null ||
      descriptor === null ||
      !pool.hasTag(name, 1) ||
      !pool.hasTag(descriptor, 1) ||
      attributes === null
    )
      return null;
    const selected = page?.select(name, descriptor, pool.utf8);
    const debugSelected = debug?.select(name, descriptor, pool);
    let bytecode: JvmBytecode | undefined;
    if ((selected || debugSelected) && isCode) {
      const location = locateMethodCode(cursor, pool, attributes, isCode);
      if (location === null) return null;
      if (selected) bytecode = projectMethodCode(cursor, pool, location);
      if (debugSelected && debug !== undefined)
        yield* readDebugMethodCodeSteps(
          cursor,
          pool,
          location,
          {
            index,
            byte_offset: start,
            byte_length: cursor.position - start,
            access_flags: access,
            name_index: name,
            descriptor_index: descriptor,
          },
          debug,
          major,
        );
    } else if (!readAttributes(cursor, pool, attributes)) return null;
    if (!selected) continue;
    page?.add(
      {
        index,
        byte_offset: start,
        byte_length: cursor.position - start,
        access_flags: access,
        name_index: name,
        descriptor_index: descriptor,
        attribute_count: attributes,
        ...(bytecode === undefined ? {} : { bytecode }),
      },
      pool.utf8,
    );
  }
  return count;
}

const readMemberReferences = (
  pool: ConstantPool,
  page: JvmReferencePage,
): void => {
  let index = 0;
  for (let slot = 1; slot < pool.offsets.length; slot += 1) {
    const kind = memberReferenceKind(pool.tag(slot));
    if (kind === null) continue;
    const owner = pool.u2(slot);
    const ownerName = pool.u2(owner);
    const pair = pool.u2(slot, 3);
    const name = pool.u2(pair);
    const descriptor = pool.u2(pair, 3);
    if (page.select(name, descriptor, pool.utf8, ownerName))
      page.add(
        {
          index,
          kind,
          constant_pool_index: slot,
          byte_offset: pool.offsets[slot]!,
          byte_length: 5,
          class_index: owner,
          owner_index: ownerName,
          name_and_type_index: pair,
          name_index: name,
          descriptor_index: descriptor,
        },
        pool.utf8,
      );
    index += 1;
  }
};

const readClassConstants = (
  pool: ConstantPool,
  page: JvmClassNamePage,
): void => {
  let index = 0;
  for (let slot = 1; slot < pool.offsets.length; slot += 1) {
    if (!pool.hasTag(slot, 7)) continue;
    page.add(
      {
        index,
        byte_offset: pool.offsets[slot]!,
        byte_length: 3,
        class_index: slot,
        name_index: pool.u2(slot),
      },
      pool.utf8,
    );
    index += 1;
  }
};

const readClassDeclaration = (cursor: ClassFileCursor, pool: ConstantPool) => {
  const accessFlags = cursor.u2();
  if (accessFlags === null) return null;
  const thisClass = cursor.u2();
  const superClass = cursor.u2();
  if (
    thisClass === null ||
    !pool.hasTag(thisClass, 7) ||
    superClass === null ||
    (superClass !== 0 && !pool.hasTag(superClass, 7))
  )
    return null;
  return { accessFlags, thisClass, superClass };
};

const readInterfaces = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  page?: JvmClassNamePage,
): number | null => {
  const count = cursor.u2();
  if (count === null) return null;
  for (let index = 0; index < count; index += 1) {
    const offset = cursor.position;
    const reference = cursor.u2();
    if (reference === null || !pool.hasTag(reference, 7)) return null;
    page?.add(
      {
        index,
        byte_offset: offset,
        byte_length: 2,
        class_index: reference,
        name_index: pool.u2(reference),
      },
      pool.utf8,
    );
  }
  return count;
};

function* parseJvmClassStructureSteps(
  bytes: Uint8Array,
  page?: JvmMemberPage | JvmReferencePage | JvmClassNamePage,
  debug?: JvmDebugMetadataCollector,
): Generator<void, JvmClassMetadata | null> {
  const cursor = new ClassFileCursor(bytes);
  const version = readClassVersion(cursor);
  if (version === null) return null;
  const pool = readConstantPool(cursor, version.major);
  if (pool === null) return null;
  if (page?.table === "references") readMemberReferences(pool, page);
  if (page?.table === "class_constants") readClassConstants(pool, page);
  const declaration = readClassDeclaration(cursor, pool);
  if (declaration === null) return null;
  const { accessFlags, thisClass, superClass } = declaration;
  const interfaces = readInterfaces(
    cursor,
    pool,
    page?.table === "interfaces" ? page : undefined,
  );
  if (interfaces === null) return null;
  const fields = yield* readMemberSteps(
    cursor,
    pool,
    page?.table === "fields" ? page : undefined,
  );
  if (fields === null) return null;
  const methods = yield* readMemberSteps(
    cursor,
    pool,
    page?.table === "methods" ? page : undefined,
    debug,
    version.major,
  );
  if (methods === null) return null;
  const attributes = cursor.u2();
  if (
    attributes === null ||
    !readAttributes(
      cursor,
      pool,
      attributes,
      debug === undefined
        ? undefined
        : (index, offset, length) => {
            const name = pool.debugAttributeName(index);
            if (name === null) debug.recordUnreadableClassAttribute();
            if (name === "SourceFile" || name === "SourceDebugExtension")
              debug.addClassAttribute(
                {
                  name,
                  byteOffset: offset,
                  info: cursor.bytesAt(offset, length),
                },
                pool,
              );
          },
    ) ||
    cursor.remaining !== 0
  )
    return null;
  return {
    kind: "jvm-class",
    internal_name: pool.className(thisClass),
    this_class_index: thisClass,
    super_class_index: superClass,
    super_internal_name: pool.className(superClass),
    major_version: version.major,
    minor_version: version.minor,
    access_flags: accessFlags,
    access_flag_names: JVM_CLASS_FLAGS.filter(
      ([bit]) => (accessFlags & bit) !== 0,
    ).map(([, name]) => name),
    constant_pool_slots: pool.offsets.length - 1,
    interface_count: interfaces,
    field_count: fields,
    method_count: methods,
    attribute_count: attributes,
  };
}

export const parseJvmClassMetadata = (
  bytes: Uint8Array,
  page?: JvmMemberPage | JvmReferencePage | JvmClassNamePage,
): JvmClassMetadata | null => {
  const steps = parseJvmClassStructureSteps(bytes, page);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};

export function* readJvmClassDebugMetadataSteps(
  bytes: Uint8Array,
  options: JvmDebugMetadataOptions,
): Generator<void, ReturnType<JvmDebugMetadataCollector["result"]> | null> {
  if (bytes.byteLength > MAX_JVM_CLASS_IDENTITY_BYTES) return null;
  const debug = new JvmDebugMetadataCollector(options);
  const metadata = yield* parseJvmClassStructureSteps(bytes, undefined, debug);
  return metadata === null ? null : debug.result(metadata);
}

export const isJvmClassFile = (bytes: Uint8Array): boolean =>
  parseJvmClassMetadata(bytes) !== null;

export const readJvmClassIdentity = async (
  prefix: Uint8Array,
  fileSize: number,
  read: (offset: number, length: number) => Promise<Uint8Array>,
): Promise<JvmClassMetadata | null> => {
  if (fileSize > MAX_JVM_CLASS_IDENTITY_BYTES || !hasJvmClassHeader(prefix))
    return null;
  const bytes =
    prefix.byteLength === fileSize ? prefix : await read(0, fileSize);
  return bytes.byteLength === fileSize ? parseJvmClassMetadata(bytes) : null;
};
