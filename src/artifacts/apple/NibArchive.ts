import { BinaryReader } from "../../domain/binaryContainer.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { hasNibArchiveMagicPrefix } from "../../domain/apple/appleArchiveFormat.js";
import { isInterfaceBuilderConnectionClass } from "../../domain/apple/interfaceBuilderKeyedArchive.js";
import {
  malformedInput,
  truncatedInput,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import {
  InterfaceBuilderDecodeBudget,
  interfaceBuilderDecodeBudgetExceeded,
} from "./InterfaceBuilderDecodeBudget.js";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";
import { isRecord } from "../../kernel/isRecord.js";
import { trimTrailing } from "../../kernel/trimEdges.js";

export const trimTrailingNul = (value: string): string =>
  trimTrailing(value, (character) => character === "\0");

export const nibObjectReference = (
  value: JsonValue | undefined,
): number | null => {
  const reference = isRecord(value) ? value.$nib_object_ref : undefined;
  return typeof reference === "number" ? reference : null;
};

export const nibDataBase64 = (value: JsonValue | undefined): string | null => {
  const encoded = isRecord(value) ? value.$nib_data_base64 : undefined;
  return typeof encoded === "string" ? encoded : null;
};

const DEFAULT_DECODE_BUDGET_BYTES = 128 * 1024 * 1024;
const MINIMUM_OBJECT_ROW_BYTES = 3;
const MINIMUM_KEY_ROW_BYTES = 1;
const MINIMUM_CLASS_ROW_BYTES = 2;
const MINIMUM_VALUE_ROW_BYTES = 2;

interface NibObjectRecord {
  readonly class_index: number;
  readonly value_start: number;
  readonly value_count: number;
}

interface NibValueRecord {
  readonly key_index: number;
  readonly value: JsonValue;
}

export interface NibArchiveDocument {
  readonly format_version: number;
  readonly coder_version: number;
  readonly object_count: number;
  readonly connection_object_count: number;
  readonly objects: readonly {
    readonly id: number;
    readonly class_name: string;
    readonly values: Readonly<Record<string, JsonValue>>;
    readonly repeated_values?: Readonly<Record<string, readonly JsonValue[]>>;
  }[];
  readonly classes: readonly string[];
  readonly limitations: readonly string[];
}

export const nibCollectionMembers = (
  object: NibArchiveDocument["objects"][number] | undefined,
): readonly JsonValue[] | undefined => {
  if (
    object === undefined ||
    !/^(?:NS|NSMutable)(?:Array|Set)$/u.test(trimTrailingNul(object.class_name))
  )
    return undefined;
  const keys = ["UINibEncoderEmptyKey", "NS.objects"];
  const populated = keys.filter(
    (key) =>
      Object.hasOwn(object.values, key) ||
      Object.hasOwn(object.repeated_values ?? {}, key),
  );
  if (populated.length > 1) return undefined;
  const key = populated[0];
  if (key === undefined) return [];
  return object.repeated_values?.[key] ?? [object.values[key]!];
};

const NIB_ARCHIVE_HEADER_BYTES = 50;

const malformedNib = (detail: string, site?: { cause: unknown }) =>
  malformedInput("nib-archive", `NIBArchive ${detail}`, site);

export const decodeNibArchive = (
  bytes: Buffer,
  budget = new InterfaceBuilderDecodeBudget(DEFAULT_DECODE_BUDGET_BYTES),
): NibArchiveDocument => {
  if (!hasNibArchiveMagicPrefix(bytes)) throw malformedNib("magic is invalid");
  if (bytes.length < NIB_ARCHIVE_HEADER_BYTES)
    throw truncatedInput("nib-archive", "NIBArchive header is truncated", {
      offset: 0,
      field: "header",
      extent: {
        availableBytes: bytes.length,
        requiredBytes: NIB_ARCHIVE_HEADER_BYTES,
      },
    });

  const header = new BinaryReader(bytes, true, "nib-archive");
  const formatVersion = header.u32(10);
  const coderVersion = header.u32(14);
  if (formatVersion !== 1)
    throw unsupportedInput(
      "nib-archive",
      `Unsupported NIBArchive format version ${formatVersion}`,
      { undecodedContent: true },
    );

  const objectCount = readCount(header, 18, "object", MINIMUM_OBJECT_ROW_BYTES);
  const objectsOffset = readOffset(header, 22, "object");
  const keyCount = readCount(header, 26, "key", MINIMUM_KEY_ROW_BYTES);
  const keysOffset = readOffset(header, 30, "key");
  const valueCount = readCount(header, 34, "value", MINIMUM_VALUE_ROW_BYTES);
  const valuesOffset = readOffset(header, 38, "value");
  const classCount = readCount(header, 42, "class", MINIMUM_CLASS_ROW_BYTES);
  const classesOffset = readOffset(header, 46, "class");

  assertOrderedOffsets(bytes.length, [
    objectsOffset,
    keysOffset,
    valuesOffset,
    classesOffset,
  ]);
  assertTableExtent(
    "object",
    objectCount,
    MINIMUM_OBJECT_ROW_BYTES,
    objectsOffset,
    keysOffset - objectsOffset,
  );
  assertTableExtent(
    "key",
    keyCount,
    MINIMUM_KEY_ROW_BYTES,
    keysOffset,
    valuesOffset - keysOffset,
  );
  assertTableExtent(
    "value",
    valueCount,
    MINIMUM_VALUE_ROW_BYTES,
    valuesOffset,
    classesOffset - valuesOffset,
  );
  assertTableExtent(
    "class",
    classCount,
    MINIMUM_CLASS_ROW_BYTES,
    classesOffset,
    bytes.length - classesOffset,
  );
  const objectRecords = readObjects(
    bytes,
    objectsOffset,
    keysOffset,
    objectCount,
    valueCount,
    classCount,
    budget,
  );
  const keys = parseNames(
    bytes,
    keysOffset,
    valuesOffset,
    keyCount,
    budget,
    "key",
  );
  const classes = parseNames(
    bytes,
    classesOffset,
    bytes.length,
    classCount,
    budget,
    "class",
  );
  const neededValues = valueIndexes(objectRecords, valueCount);
  const values = parseValues(
    header,
    valuesOffset,
    classesOffset,
    valueCount,
    keyCount,
    neededValues,
    budget,
  );
  for (const { value } of values.values()) {
    const reference = nibObjectReference(value);
    if (reference !== null && reference >= objectCount)
      throw malformedNib("object reference is outside the object table");
  }
  const objects = objectRecords.flatMap((object, id) => {
    const className = classes[object.class_index];
    if (className === undefined) return [];
    const fields: Record<string, JsonValue> = {};
    const repeated: Record<string, JsonValue[]> = {};
    for (
      let index = object.value_start;
      index < object.value_start + object.value_count;
      index += 1
    ) {
      const value = values.get(index);
      if (value === undefined) continue;
      const key = keys[value.key_index];
      if (key === undefined) continue;
      if (Object.hasOwn(repeated, key)) {
        budget.reserve(
          16,
          "NIBArchive repeated fields exceed the decode budget",
        );
        repeated[key]!.push(value.value);
      } else if (Object.hasOwn(fields, key)) {
        budget.reserve(
          96,
          "NIBArchive repeated fields exceed the decode budget",
        );
        Object.defineProperty(repeated, key, {
          value: [fields[key]!, value.value],
          enumerable: true,
          configurable: true,
          writable: true,
        });
        delete fields[key];
      } else
        Object.defineProperty(fields, key, {
          value: value.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
    }
    return [
      {
        id,
        class_name: className,
        values: fields,
        ...(Object.keys(repeated).length === 0
          ? {}
          : { repeated_values: repeated }),
      },
    ];
  });
  let connectionObjectCount = 0;
  for (const object of objects)
    if (isInterfaceBuilderConnectionClass(object.class_name))
      connectionObjectCount += 1;

  return {
    format_version: formatVersion,
    coder_version: coderVersion,
    object_count: objectCount,
    connection_object_count: connectionObjectCount,
    objects,
    classes,
    limitations: [
      "NIBArchive class extensions and unsupported value encodings are retained as unavailable fields.",
      "NIBArchive object relationships are decoded from serialized references; runtime object creation and execution are not performed.",
    ],
  };
};

const readObjects = (
  bytes: Buffer,
  start: number,
  end: number,
  objectCount: number,
  valueCount: number,
  classCount: number,
  budget: InterfaceBuilderDecodeBudget,
): NibObjectRecord[] => {
  const maxBytes = budget.remainingBytes;
  const objectBytes = objectCount * 96;
  if (objectBytes > maxBytes)
    throw interfaceBuilderDecodeBudgetExceeded(
      "nib-archive",
      "NIBArchive object count exceeds the aggregate Interface Builder decode budget",
      maxBytes,
    );
  const visitObjectRecords = (
    visit: (classIndex: number, valueStart: number, fieldCount: number) => void,
  ): void => {
    const cursor = { offset: start };
    for (let index = 0; index < objectCount; index += 1) {
      const rowEnd = tableRowEnd(
        end,
        objectCount,
        index,
        MINIMUM_OBJECT_ROW_BYTES,
      );
      const classIndex = readVarint(bytes, cursor, rowEnd);
      const valueStart = readVarint(bytes, cursor, rowEnd);
      const fieldCount = readVarint(bytes, cursor, rowEnd);
      if (
        classIndex >= classCount ||
        valueStart > valueCount ||
        fieldCount > valueCount - valueStart
      )
        throw malformedNib(`object ${index} references an invalid table range`);
      visit(classIndex, valueStart, fieldCount);
    }
  };

  let projectedFields = 0;
  visitObjectRecords((_classIndex, _valueStart, fieldCount) => {
    projectedFields += fieldCount;
    if (
      !Number.isSafeInteger(projectedFields) ||
      projectedFields * 96 > maxBytes - objectBytes
    )
      throw interfaceBuilderDecodeBudgetExceeded(
        "nib-archive",
        "NIBArchive projected field ranges exceed the aggregate Interface Builder decode budget",
        maxBytes,
      );
  });
  budget.reserve(
    objectBytes + projectedFields * 96,
    "NIBArchive object and projected field counts exceed the aggregate Interface Builder decode budget",
  );
  const output: NibObjectRecord[] = [];
  visitObjectRecords((classIndex, valueStart, fieldCount) => {
    output.push({
      class_index: classIndex,
      value_start: valueStart,
      value_count: fieldCount,
    });
  });
  return output;
};

const parseNames = (
  bytes: Buffer,
  start: number,
  end: number,
  count: number,
  budget: InterfaceBuilderDecodeBudget,
  kind: "key" | "class",
): string[] => {
  const cursor = { offset: start };
  const output: string[] = [];
  const classNames = kind === "class";
  const minimumRowBytes = classNames
    ? MINIMUM_CLASS_ROW_BYTES
    : MINIMUM_KEY_ROW_BYTES;
  for (let index = 0; index < count; index += 1) {
    const rowEnd = tableRowEnd(end, count, index, minimumRowBytes);
    const length = readVarint(bytes, cursor, rowEnd);
    if (classNames) {
      const extraCount = readVarint(bytes, cursor, rowEnd);
      if (extraCount > 16)
        throw malformedNib(`class ${index} has too many extension values`);
      cursor.offset = checkedEnd(
        cursor.offset,
        extraCount * 4,
        rowEnd,
        `class ${index} extensions`,
      );
    }
    const label = `${kind} ${index}`;
    const next = checkedEnd(cursor.offset, length, rowEnd, label);
    budget.reserve(
      32 + length * 2,
      classNames
        ? "NIBArchive class names exceed the aggregate Interface Builder decode budget"
        : "NIBArchive key strings exceed the aggregate Interface Builder decode budget",
    );
    const name = decodeUtf8(bytes, cursor.offset, next, label);
    cursor.offset = next;
    output.push(classNames ? trimTrailingNul(name) : name);
  }
  return output;
};

const parseValues = (
  reader: BinaryReader,
  start: number,
  end: number,
  count: number,
  keyCount: number,
  needed: ReadonlySet<number>,
  budget: InterfaceBuilderDecodeBudget,
): Map<number, NibValueRecord> => {
  const { bytes } = reader;
  const cursor = { offset: start };
  const output = new Map<number, NibValueRecord>();
  for (let index = 0; index < count; index += 1) {
    const rowEnd = tableRowEnd(end, count, index, MINIMUM_VALUE_ROW_BYTES);
    const keyIndex = readVarint(bytes, cursor, rowEnd);
    if (keyIndex >= keyCount)
      throw malformedNib(`value ${index} references an invalid key`);
    checkedEnd(cursor.offset, 1, rowEnd, `value ${index} type`);
    const type = bytes[cursor.offset++]!;
    const layout = nibValueLayouts[type];
    if (layout === undefined)
      throw unsupportedInput(
        "nib-archive",
        `NIBArchive value ${index} has unsupported type ${type}`,
        { undecodedContent: true },
      );
    const length = layout.width ?? readVarint(bytes, cursor, rowEnd);
    const payloadStart = cursor.offset;
    cursor.offset = checkedEnd(payloadStart, length, rowEnd, `value ${index}`);
    if (!needed.has(index)) continue;

    budget.reserve(
      64,
      "NIBArchive decoded values exceed the aggregate Interface Builder decode budget",
    );
    if (layout.width === null)
      budget.reserve(
        32 + 4 * Math.ceil(length / 3),
        `NIBArchive data value ${index} exceeds the aggregate Interface Builder decode budget`,
      );
    output.set(index, {
      key_index: keyIndex,
      value: layout.decode(reader, payloadStart, length),
    });
  }
  return output;
};

const nibValueLayouts: readonly {
  readonly width: number | null;
  readonly decode: (
    reader: BinaryReader,
    offset: number,
    length: number,
  ) => JsonValue;
}[] = [
  { width: 1, decode: (reader, offset) => reader.i8(offset) },
  { width: 2, decode: (reader, offset) => reader.i16(offset) },
  { width: 4, decode: (reader, offset) => reader.i32(offset) },
  {
    width: 8,
    decode: (reader, offset) => {
      const value = reader.i64(offset);
      return value <= BigInt(Number.MAX_SAFE_INTEGER) &&
        value >= BigInt(Number.MIN_SAFE_INTEGER)
        ? Number(value)
        : value.toString();
    },
  },
  { width: 0, decode: () => false },
  { width: 0, decode: () => true },
  { width: 4, decode: (reader, offset) => reader.f32(offset) },
  { width: 8, decode: (reader, offset) => reader.f64(offset) },
  {
    width: null,
    decode: (reader, offset, length) => ({
      $nib_data_base64: reader
        .range(offset, length, "NIBArchive data")
        .toString("base64"),
    }),
  },
  { width: 0, decode: () => null },
  {
    width: 4,
    decode: (reader, offset) => ({ $nib_object_ref: reader.u32(offset) }),
  },
];

const valueIndexes = (
  objects: readonly NibObjectRecord[],
  total: number,
): ReadonlySet<number> => {
  const indexes = new Set<number>();
  for (const object of objects)
    for (
      let index = object.value_start;
      index < object.value_start + object.value_count;
      index += 1
    )
      indexes.add(index);
  if (indexes.size > total)
    throw malformedNib("object value ranges exceed the value table");
  return indexes;
};

const tableRowEnd = (
  tableEnd: number,
  count: number,
  index: number,
  minimumRowBytes: number,
): number => tableEnd - (count - index - 1) * minimumRowBytes;

const assertTableExtent = (
  label: string,
  count: number,
  minimumRowBytes: number,
  tableOffset: number,
  availableBytes: number,
): void => {
  if (count > Math.floor(availableBytes / minimumRowBytes)) {
    const requiredBytes = count * minimumRowBytes;
    throw truncatedInput(
      "nib-archive",
      `NIBArchive ${label} table cannot contain its declared records`,
      {
        offset: tableOffset,
        field: `${label} table`,
        ...(Number.isSafeInteger(requiredBytes)
          ? { extent: { availableBytes, requiredBytes } }
          : {}),
      },
    );
  }
};

const readCount = (
  header: BinaryReader,
  offset: number,
  label: string,
  minimumRowBytes: number,
): number => {
  const count = header.u32(offset);
  if (count > header.bytes.length) {
    const requiredBytes = NIB_ARCHIVE_HEADER_BYTES + count * minimumRowBytes;
    throw truncatedInput(
      "nib-archive",
      `NIBArchive ${label} count ${String(count)} exceeds the ${String(header.bytes.length)}-byte archive`,
      {
        offset,
        field: `${label} table count`,
        ...(Number.isSafeInteger(requiredBytes)
          ? { extent: { availableBytes: header.bytes.length, requiredBytes } }
          : {}),
      },
    );
  }
  return count;
};

const readOffset = (
  header: BinaryReader,
  offset: number,
  label: string,
): number => {
  const value = header.u32(offset);
  if (value < NIB_ARCHIVE_HEADER_BYTES)
    throw malformedNib(`${label} table offset is invalid`);
  if (value > header.bytes.length)
    throw truncatedInput(
      "nib-archive",
      `NIBArchive ${label} table offset ${String(value)} lies past the ${String(header.bytes.length)}-byte archive`,
      {
        offset,
        field: `${label} table offset`,
        extent: { availableBytes: header.bytes.length, requiredBytes: value },
      },
    );
  return value;
};

const decodeUtf8 = (
  bytes: Buffer,
  start: number,
  end: number,
  label: string,
): string => {
  try {
    return decodeStrictUtf8(bytes.subarray(start, end), "preserve");
  } catch (cause: unknown) {
    throw malformedNib(`${label} is not valid UTF-8`, { cause });
  }
};

const readVarint = (
  bytes: Buffer,
  cursor: { offset: number },
  end: number,
): number => {
  let value = 0;
  let shift = 0;
  for (let index = 0; index < 5; index += 1) {
    checkedEnd(cursor.offset, 1, end, "variable integer");
    const byte = bytes[cursor.offset++] ?? 0;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) !== 0) {
      if (value > 0x7fff_ffff)
        throw malformedNib("variable integer is out of range");
      return value;
    }
    shift += 7;
  }
  throw malformedNib("variable integer is too long");
};

const checkedEnd = (
  start: number,
  length: number,
  limit: number,
  label: string,
): number => {
  if (!Number.isSafeInteger(length) || length < 0 || start + length > limit) {
    const availableBytes = Math.max(0, limit - start);
    throw truncatedInput(
      "nib-archive",
      `NIBArchive ${label} exceeds its table`,
      {
        offset: start,
        field: label,
        ...(Number.isSafeInteger(length) &&
        length >= 0 &&
        availableBytes < length
          ? { extent: { availableBytes, requiredBytes: length } }
          : {}),
      },
    );
  }
  return start + length;
};

const assertOrderedOffsets = (length: number, offsets: readonly number[]) => {
  let previous = NIB_ARCHIVE_HEADER_BYTES;
  for (const offset of offsets) {
    if (offset < previous || offset > length)
      throw malformedNib("table offsets are out of order");
    previous = offset;
  }
};
