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

export const MAX_JVM_CLASS_IDENTITY_BYTES = 16 * 1024 * 1024;

export const JVM_CLASS_IDENTITY_LIMIT_REASON =
  "FAT/JVM identity is unresolved because the class identity scan exceeds the 16 MiB limit";

class ClassFileCursor {
  private offset = 0;
  private readonly reader: BinaryReader;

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

interface ConstantPool {
  readonly tags: (number | null)[];
  readonly first: (number | null)[];
  readonly second: (number | null)[];
}

const readConstantPool = (
  cursor: ClassFileCursor,
  count: number,
  offsets?: Uint32Array,
): ConstantPool | null => {
  if ((count - 1) * 3 + 14 > cursor.remaining) return null;
  const pool: ConstantPool = {
    tags: Array.from({ length: count }, () => null),
    first: Array.from({ length: count }, () => null),
    second: Array.from({ length: count }, () => null),
  };
  for (let index = 1; index < count; index += 1) {
    if (offsets) offsets[index] = cursor.position;
    const tag = cursor.u1();
    if (tag === null) return null;
    if (!readConstant(cursor, tag, index, pool)) return null;
    if (tag === 5 || tag === 6) index += 1;
  }
  return pool;
};

const readConstant = (
  cursor: ClassFileCursor,
  tag: number,
  index: number,
  pool: ConstantPool,
): boolean => {
  switch (tag) {
    case 1: {
      const length = cursor.u2();
      if (length === null) return false;
      pool.first[index] = cursor.position;
      pool.second[index] = length;
      if (!cursor.skip(length)) return false;
      break;
    }
    case 3:
    case 4:
      if (cursor.u4() === null) return false;
      break;
    case 5:
    case 6:
      if (index + 1 >= pool.tags.length || !cursor.skip(8)) return false;
      break;
    case 7:
    case 8:
    case 16:
    case 19:
    case 20:
      pool.first[index] = cursor.u2();
      if (pool.first[index] === null) return false;
      break;
    case 9:
    case 10:
    case 11:
    case 12:
    case 15:
    case 17:
    case 18:
      pool.first[index] = tag === 15 ? cursor.u1() : cursor.u2();
      pool.second[index] = cursor.u2();
      if (pool.first[index] === null || pool.second[index] === null)
        return false;
      break;
    default:
      return false;
  }
  pool.tags[index] = tag;
  return true;
};

const poolHasTag = (
  pool: ConstantPool,
  index: number | null,
  ...tags: number[]
): boolean =>
  index !== null &&
  Number.isInteger(index) &&
  index > 0 &&
  tags.includes(pool.tags[index] ?? -1);

const memberReferenceKind = (tag: number | null | undefined) => {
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

const hasValidPoolReferences = (pool: ConstantPool, major: number): boolean => {
  for (let index = 1; index < pool.tags.length; index += 1) {
    const tag = pool.tags[index] ?? null;
    const first = pool.first[index] ?? null;
    const second = pool.second[index] ?? null;
    if ([7, 8, 16, 19, 20].includes(tag ?? -1)) {
      if (!poolHasTag(pool, first, 1)) return false;
      if (
        (tag === 16 && major < 51) ||
        ((tag === 19 || tag === 20) && major < 53)
      )
        return false;
    } else if (memberReferenceKind(tag) !== null) {
      if (!poolHasTag(pool, first, 7) || !poolHasTag(pool, second, 12))
        return false;
    } else if (tag === 12) {
      if (!poolHasTag(pool, first, 1) || !poolHasTag(pool, second, 1))
        return false;
    } else if (tag === 15 && !validMethodHandle(pool, first, second, major)) {
      return false;
    } else if (tag === 17 || tag === 18) {
      if (!poolHasTag(pool, second, 12) || major < (tag === 17 ? 55 : 51))
        return false;
    }
  }
  return true;
};

const validMethodHandle = (
  pool: ConstantPool,
  kind: number | null,
  reference: number | null,
  major: number,
): boolean => {
  if (kind === null || kind < 1 || kind > 9 || major < 51) return false;
  if (kind <= 4) return poolHasTag(pool, reference, 9);
  if (kind === 5 || kind === 8) return poolHasTag(pool, reference, 10);
  if (kind === 6 || kind === 7)
    return poolHasTag(pool, reference, ...(major >= 52 ? [10, 11] : [10]));
  return poolHasTag(pool, reference, 11);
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
      !poolHasTag(pool, name, 1) ||
      length === null ||
      !cursor.skip(length)
    )
      return false;
    visit?.(name, cursor.position - length, length);
  }
  return true;
};

const codeBody = (
  body: Uint8Array,
  offset: number,
  pool: ConstantPool,
): JvmBytecode => {
  const invalid = { status: "unavailable", reason: "malformed-code" } as const;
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
    return invalid;
  const exceptions = cursor.u2();
  if (exceptions === null || !cursor.skip(exceptions * 8)) return invalid;
  const attributes = cursor.u2();
  if (
    attributes === null ||
    !readAttributes(cursor, pool, attributes) ||
    cursor.remaining !== 0
  )
    return invalid;
  const code = cursor.bytesAt(start, length);
  return {
    status: "present",
    byte_offset: offset + start,
    byte_length: length,
    max_stack: stack,
    max_locals: locals,
    exception_count: exceptions,
    attribute_count: attributes,
    sha256: sha256Hex(code),
    bytes_hex: bufferView(code).toString("hex"),
  };
};

const readMethodCode = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  count: number,
  isCode: (index: number) => boolean | null,
): JvmBytecode | null => {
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
  return codeBody(
    cursor.bytesAt(selected.offset, selected.length),
    selected.offset,
    pool,
  );
};

const readMembers = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  page?: JvmMemberPage,
): number | null => {
  const readText = (index: number) => utf8Constant(cursor, pool, index);
  const codeMatch = page?.includeBytecode
    ? matchUtf8Constant("Code")
    : undefined;
  const isCode = codeMatch && ((index: number) => codeMatch(index, readText));
  const count = cursor.u2();
  if (count === null) return null;
  for (let index = 0; index < count; index += 1) {
    const start = cursor.position;
    const access = cursor.u2();
    const name = cursor.u2();
    const descriptor = cursor.u2();
    const attributes = cursor.u2();
    if (
      access === null ||
      name === null ||
      descriptor === null ||
      !poolHasTag(pool, name, 1) ||
      !poolHasTag(pool, descriptor, 1) ||
      attributes === null
    )
      return null;
    const selected = page?.select(name, descriptor, readText);
    let bytecode: JvmBytecode | undefined;
    if (selected && isCode) {
      const body = readMethodCode(cursor, pool, attributes, isCode);
      if (body === null) return null;
      bytecode = body;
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
      readText,
    );
  }
  return count;
};

const utf8Constant = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  name: number,
): string | null => {
  const offset = pool.first[name] ?? null;
  const length = pool.second[name] ?? null;
  return offset === null || length === null
    ? null
    : decodeJvmModifiedUtf8(cursor.bytesAt(offset, length));
};

const className = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  reference: number,
): string | null => {
  const name = pool.first[reference] ?? null;
  return name === null ? null : utf8Constant(cursor, pool, name);
};

const readMemberReferences = (
  cursor: ClassFileCursor,
  pool: ConstantPool,
  offsets: Uint32Array,
  page: JvmReferencePage,
): void => {
  const read = (index: number) => utf8Constant(cursor, pool, index);
  let index = 0;
  for (let slot = 1; slot < pool.tags.length; slot += 1) {
    const kind = memberReferenceKind(pool.tags[slot]);
    if (kind === null) continue;
    const owner = pool.first[slot]!;
    const ownerName = pool.first[owner]!;
    const pair = pool.second[slot]!;
    const name = pool.first[pair]!;
    const descriptor = pool.second[pair]!;
    if (page.select(name, descriptor, read, ownerName))
      page.add(
        {
          index,
          kind,
          constant_pool_index: slot,
          byte_offset: offsets[slot]!,
          byte_length: 5,
          class_index: owner,
          owner_index: ownerName,
          name_and_type_index: pair,
          name_index: name,
          descriptor_index: descriptor,
        },
        read,
      );
    index += 1;
  }
};

export const parseJvmClassMetadata = (
  bytes: Uint8Array,
  page?: JvmMemberPage | JvmReferencePage | JvmClassNamePage,
): JvmClassMetadata | null => {
  const cursor = new ClassFileCursor(bytes);
  const version = readClassVersion(cursor);
  if (version === null) return null;
  const poolCount = cursor.u2();
  if (poolCount === null || poolCount === 0) return null;
  const offsets =
    page?.table === "references" || page?.table === "class_constants"
      ? new Uint32Array(poolCount)
      : undefined;
  const pool = readConstantPool(cursor, poolCount, offsets);
  if (pool === null || !hasValidPoolReferences(pool, version.major))
    return null;
  if (offsets && page?.table === "references")
    readMemberReferences(cursor, pool, offsets, page);
  const readName = (index: number) => utf8Constant(cursor, pool, index);
  if (offsets && page?.table === "class_constants") {
    let index = 0;
    for (let slot = 1; slot < poolCount; slot += 1) {
      if (pool.tags[slot] !== 7) continue;
      page.add(
        {
          index,
          byte_offset: offsets[slot]!,
          byte_length: 3,
          class_index: slot,
          name_index: pool.first[slot]!,
        },
        readName,
      );
      index += 1;
    }
  }
  const accessFlags = cursor.u2();
  if (accessFlags === null) return null;
  const thisClass = cursor.u2();
  const superClass = cursor.u2();
  if (
    thisClass === null ||
    !poolHasTag(pool, thisClass, 7) ||
    superClass === null ||
    (superClass !== 0 && !poolHasTag(pool, superClass, 7))
  )
    return null;
  const interfaces = cursor.u2();
  if (interfaces === null) return null;
  for (let index = 0; index < interfaces; index += 1) {
    const offset = cursor.position;
    const reference = cursor.u2();
    if (reference === null || !poolHasTag(pool, reference, 7)) return null;
    if (page?.table === "interfaces")
      page.add(
        {
          index,
          byte_offset: offset,
          byte_length: 2,
          class_index: reference,
          name_index: pool.first[reference]!,
        },
        readName,
      );
  }
  const fields = readMembers(
    cursor,
    pool,
    page?.table === "fields" ? page : undefined,
  );
  if (fields === null) return null;
  const methods = readMembers(
    cursor,
    pool,
    page?.table === "methods" ? page : undefined,
  );
  if (methods === null) return null;
  const attributes = cursor.u2();
  if (
    attributes === null ||
    !readAttributes(cursor, pool, attributes) ||
    cursor.remaining !== 0
  )
    return null;
  return {
    kind: "jvm-class",
    internal_name: className(cursor, pool, thisClass),
    this_class_index: thisClass,
    super_class_index: superClass,
    super_internal_name: className(cursor, pool, superClass),
    major_version: version.major,
    minor_version: version.minor,
    access_flags: accessFlags,
    access_flag_names: JVM_CLASS_FLAGS.filter(
      ([bit]) => (accessFlags & bit) !== 0,
    ).map(([, name]) => name),
    constant_pool_slots: poolCount - 1,
    interface_count: interfaces,
    field_count: fields,
    method_count: methods,
    attribute_count: attributes,
  };
};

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
