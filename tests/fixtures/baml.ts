import {
  WPF_BAML_KNOWN_PROPERTIES,
  WPF_BAML_KNOWN_TYPES,
} from "../../src/domain/managed/wpfBamlKnownTypes.js";

/**
 * A BAML 0.96 writer for tests, following dotnet/wpf BamlRecords.cs: fixed
 * records are a type byte and their fields; variable records follow the type
 * byte with a 7-bit size that counts its own bytes. Strings are a 7-bit byte
 * length and UTF-8.
 */

const int7 = (value: number): Buffer => {
  const bytes: number[] = [];
  let left = value >>> 0;
  while (left >= 0x80) {
    bytes.push((left & 0x7f) | 0x80);
    left >>>= 7;
  }
  bytes.push(left);
  return Buffer.from(bytes);
};
const i16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16LE(value);
  return bytes;
};
const i32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};
const u8 = (value: number): Buffer => Buffer.of(value);
const text = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([int7(bytes.length), bytes]);
};

const fixed = (type: number, ...fields: Buffer[]): Buffer =>
  Buffer.concat([u8(type), ...fields]);
const variable = (type: number, ...fields: Buffer[]): Buffer => {
  const data = Buffer.concat(fields);
  let sizeBytes = 1;
  while (int7(data.length + sizeBytes).length !== sizeBytes) sizeBytes += 1;
  return Buffer.concat([u8(type), int7(data.length + sizeBytes), data]);
};

/** The FormatVersion header: "MSBAML" and reader, updater, writer 0.96. */
export const bamlHeader = (readerMinor = 96): Buffer =>
  Buffer.concat([
    i32(12),
    Buffer.from("MSBAML", "utf16le"),
    ...[readerMinor, 96, 96].flatMap((minor) => [i16(0), i16(minor)]),
  ]);

export const baml = {
  documentStart: () => fixed(1, u8(0), i32(-1), u8(0)),
  documentEnd: () => fixed(2),
  elementStart: (typeId: number) => fixed(3, i16(typeId), u8(0)),
  elementEnd: () => fixed(4),
  property: (attributeId: number, value: string) =>
    variable(5, i16(attributeId), text(value)),
  propertyCustom: (attributeId: number, serializerId: number, data: Buffer) =>
    variable(6, i16(attributeId), i16(serializerId), data),
  complexStart: (attributeId: number) => fixed(7, i16(attributeId)),
  complexEnd: () => fixed(8),
  text: (value: string) => variable(16, text(value)),
  xmlns: (prefix: string, namespace: string, assemblyIds: number[]) =>
    variable(
      20,
      text(prefix),
      text(namespace),
      i16(assemblyIds.length),
      ...assemblyIds.map(i16),
    ),
  defAttribute: (value: string, nameId: number) =>
    variable(25, text(value), i16(nameId)),
  piMapping: (xmlNamespace: string, clrNamespace: string, assemblyId: number) =>
    variable(27, text(xmlNamespace), text(clrNamespace), i16(assemblyId)),
  assemblyInfo: (id: number, name: string) => variable(28, i16(id), text(name)),
  typeInfo: (id: number, assemblyId: number, name: string) =>
    variable(29, i16(id), i16(assemblyId), text(name)),
  attributeInfo: (
    id: number,
    ownerTypeId: number,
    usage: number,
    name: string,
  ) => variable(31, i16(id), i16(ownerTypeId), u8(usage), text(name)),
  stringInfo: (id: number, value: string) => variable(32, i16(id), text(value)),
  propertyTypeReference: (attributeId: number, typeId: number) =>
    fixed(34, i16(attributeId), i16(typeId)),
  propertyWithExtension: (
    attributeId: number,
    extension: number,
    valueId: number,
  ) => fixed(35, i16(attributeId), i16(extension), i16(valueId)),
  propertyWithConverter: (
    attributeId: number,
    value: string,
    converterId: number,
  ) => variable(36, i16(attributeId), text(value), i16(converterId)),
  /** DeferableContentStart and the content it covers. */
  deferable: (...content: Buffer[]) => {
    const body = Buffer.concat(content);
    return Buffer.concat([fixed(37, i32(body.length)), body]);
  },
  keyString: (valueId: number, valuePosition: number) =>
    variable(38, i16(valueId), i32(valuePosition), u8(1), u8(0)),
  keyType: (typeId: number, valuePosition: number) =>
    fixed(39, i16(typeId), u8(0), i32(valuePosition), u8(1), u8(0)),
  constructorParametersStart: () => fixed(42),
  constructorParametersEnd: () => fixed(43),
  connectionId: (id: number) => fixed(45, i32(id)),
  optimizedStaticResource: (flags: number, valueId: number) =>
    fixed(55, u8(flags), i16(valueId)),
  propertyWithStaticResourceId: (attributeId: number, index: number) =>
    fixed(56, i16(attributeId), i16(index)),
  raw: (bytes: Buffer) => bytes,
};

/** A complete document: header, DocumentStart, the records and DocumentEnd. */
export const bamlDocument = (...records: Buffer[]): Buffer =>
  Buffer.concat([
    bamlHeader(),
    baml.documentStart(),
    ...records,
    baml.documentEnd(),
  ]);

/** A WPF known type as BAML stores it: the negative of its table position. */
export const knownType = (fullName: string): number => {
  const index = WPF_BAML_KNOWN_TYPES.findIndex(([name]) => name === fullName);
  if (index < 0) throw new Error(`no known type ${fullName}`);
  return -(index + 1);
};

/** A WPF known property, as `Owner.Name` with the owner's short name. */
export const knownProperty = (ownerAndName: string): number => {
  const index = WPF_BAML_KNOWN_PROPERTIES.findIndex((property) => {
    if (property === null) return false;
    const owner = WPF_BAML_KNOWN_TYPES[property[0] - 1]?.[0] ?? "";
    return (
      `${owner.slice(owner.lastIndexOf(".") + 1)}.${property[1]}` ===
      ownerAndName
    );
  });
  if (index < 0) throw new Error(`no known property ${ownerAndName}`);
  return -(index + 1);
};

/** A known type's positive ID, as PropertyCustom serializers and extensions store it. */
export const knownSerializer = (fullName: string): number =>
  -knownType(fullName);
