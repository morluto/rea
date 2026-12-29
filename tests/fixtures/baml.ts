import {
  WPF_BAML_KNOWN_PROPERTIES,
  WPF_BAML_KNOWN_TYPES,
} from "../../src/domain/managed/wpfBamlKnownTypes.js";
import {
  encodeUleb,
  int16LE as i16,
  int32LE,
} from "../../src/native/BinaryInteger.fixture.js";

const int7 = (value: number): Buffer => encodeUleb(value >>> 0);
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

export const bamlHeader = (readerMinor = 96): Buffer =>
  Buffer.concat([
    int32LE(12),
    Buffer.from("MSBAML", "utf16le"),
    ...[readerMinor, 96, 96].flatMap((minor) => [i16(0), i16(minor)]),
  ]);

export const baml = {
  documentStart: () => fixed(1, u8(0), int32LE(-1), u8(0)),
  documentEnd: () => fixed(2),
  elementStart: (typeId: number) => fixed(3, i16(typeId), u8(0)),
  elementEnd: () => fixed(4),
  property: (attributeId: number, value: string) =>
    variable(5, i16(attributeId), text(value)),
  propertyCustom: (attributeId: number, serializerId: number, data: Buffer) =>
    variable(6, i16(attributeId), i16(serializerId), data),
  complexStart: (attributeId: number) => fixed(7, i16(attributeId)),
  complexEnd: () => fixed(8),
  literalContent: (value: string, coordinates: Buffer) =>
    variable(15, text(value), coordinates),
  text: (value: string) => variable(16, text(value)),
  textWithConverter: (value: string, converterId: Buffer) =>
    variable(17, text(value), converterId),
  routedEvent: (attributeId: number, handler: string) =>
    variable(18, i16(attributeId), text(handler)),
  clrEvent: (attributeId: number, handler: string) =>
    variable(19, i16(attributeId), text(handler)),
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
  deferable: (...content: Buffer[]) => {
    const body = Buffer.concat(content);
    return Buffer.concat([fixed(37, int32LE(body.length)), body]);
  },
  keyString: (valueId: number, valuePosition: number) =>
    variable(38, i16(valueId), int32LE(valuePosition), u8(1), u8(0)),
  keyType: (typeId: number, valuePosition: number) =>
    fixed(39, i16(typeId), u8(0), int32LE(valuePosition), u8(1), u8(0)),
  keyElementStart: (typeId: number, valuePosition: number) =>
    fixed(40, i16(typeId), u8(0), int32LE(valuePosition), u8(1), u8(0)),
  keyElementEnd: () => fixed(41),
  constructorParametersStart: () => fixed(42),
  constructorParametersEnd: () => fixed(43),
  connectionId: (id: number) => fixed(45, int32LE(id)),
  staticResourceStart: (typeId: number) => fixed(48, i16(typeId), u8(0)),
  staticResourceEnd: () => fixed(49),
  staticResourceId: (index: number) => fixed(50, i16(index)),
  optimizedStaticResource: (flags: number, valueId: number) =>
    fixed(55, u8(flags), i16(valueId)),
  propertyWithStaticResourceId: (attributeId: number, index: number) =>
    fixed(56, i16(attributeId), i16(index)),
  raw: (bytes: Buffer) => bytes,
};

export const bamlDocument = (...records: Buffer[]): Buffer =>
  Buffer.concat([
    bamlHeader(),
    baml.documentStart(),
    ...records,
    baml.documentEnd(),
  ]);

export const knownType = (fullName: string): number => {
  const index = WPF_BAML_KNOWN_TYPES.findIndex(([name]) => name === fullName);
  if (index < 0) throw new Error(`no known type ${fullName}`);
  return -(index + 1);
};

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

export const knownSerializer = (fullName: string): number =>
  -knownType(fullName);
