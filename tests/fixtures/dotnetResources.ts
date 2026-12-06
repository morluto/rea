import { dotnetResourceNameHash } from "../../src/domain/managed/dotnetResources.js";

/**
 * Write .NET resource sets as System.Resources.ResourceWriter does: names in
 * ordinal order, hash and position tables sorted by hash, the hash table
 * aligned to 8 bytes with "PAD". With the default reader and set type names,
 * the bytes equal .NET Framework 4.x ResourceWriter output for the same
 * values.
 */

export const NET_FRAMEWORK_RESOURCE_READER =
  "System.Resources.ResourceReader, mscorlib, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089";
export const RUNTIME_RESOURCE_SET = "System.Resources.RuntimeResourceSet";

export interface DotnetResourceFixtureValue {
  /** Version 2 type code, or a user type name for a serialized value. */
  readonly type: number | { readonly userType: string };
  readonly payload: Buffer;
}

const int7 = (value: number): Buffer => {
  const bytes: number[] = [];
  let remaining = value >>> 0;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining >>>= 7;
  }
  bytes.push(remaining);
  return Buffer.from(bytes);
};

const int32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};

/** A BinaryWriter string: 7-bit byte length, then UTF-8. */
const binaryString = (text: string): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  return Buffer.concat([int7(bytes.length), bytes]);
};

const fixed = (size: number, write: (bytes: Buffer) => void): Buffer => {
  const bytes = Buffer.alloc(size);
  write(bytes);
  return bytes;
};

export const resourceNull = (): DotnetResourceFixtureValue => ({
  type: 0x00,
  payload: Buffer.alloc(0),
});
export const resourceString = (text: string): DotnetResourceFixtureValue => ({
  type: 0x01,
  payload: binaryString(text),
});
export const resourceBoolean = (
  value: boolean,
): DotnetResourceFixtureValue => ({
  type: 0x02,
  payload: Buffer.of(value ? 1 : 0),
});
export const resourceChar = (unit: number): DotnetResourceFixtureValue => ({
  type: 0x03,
  payload: fixed(2, (bytes) => bytes.writeUInt16LE(unit)),
});
export const resourceInt32 = (value: number): DotnetResourceFixtureValue => ({
  type: 0x08,
  payload: int32(value),
});
export const resourceInt64 = (value: bigint): DotnetResourceFixtureValue => ({
  type: 0x0a,
  payload: fixed(8, (bytes) => bytes.writeBigInt64LE(value)),
});
export const resourceUInt64 = (value: bigint): DotnetResourceFixtureValue => ({
  type: 0x0b,
  payload: fixed(8, (bytes) => bytes.writeBigUInt64LE(value)),
});
export const resourceSingle = (value: number): DotnetResourceFixtureValue => ({
  type: 0x0c,
  payload: fixed(4, (bytes) => bytes.writeFloatLE(value)),
});
export const resourceDouble = (value: number): DotnetResourceFixtureValue => ({
  type: 0x0d,
  payload: fixed(8, (bytes) => bytes.writeDoubleLE(value)),
});

/** System.Decimal from its unscaled integer and scale. */
export const resourceDecimal = (
  unscaled: bigint,
  scale: number,
): DotnetResourceFixtureValue => {
  const magnitude = unscaled < 0n ? -unscaled : unscaled;
  return {
    type: 0x0e,
    payload: fixed(16, (bytes) => {
      bytes.writeUInt32LE(Number(magnitude & 0xffff_ffffn), 0);
      bytes.writeUInt32LE(Number((magnitude >> 32n) & 0xffff_ffffn), 4);
      bytes.writeUInt32LE(Number((magnitude >> 64n) & 0xffff_ffffn), 8);
      bytes.writeUInt32LE(
        ((scale << 16) | (unscaled < 0n ? 0x8000_0000 : 0)) >>> 0,
        12,
      );
    }),
  };
};

/** DateTime.ToBinary(): ticks with the kind in the top two bits. */
export const resourceDateTime = (
  ticks: bigint,
  kind: 0 | 1 | 2,
): DotnetResourceFixtureValue => ({
  type: 0x0f,
  payload: fixed(8, (bytes) =>
    bytes.writeBigUInt64LE((BigInt(kind) << 62n) | ticks),
  ),
});
export const resourceTimeSpan = (
  ticks: bigint,
): DotnetResourceFixtureValue => ({
  type: 0x10,
  payload: fixed(8, (bytes) => bytes.writeBigInt64LE(ticks)),
});
export const resourceBytes = (bytes: Buffer): DotnetResourceFixtureValue => ({
  type: 0x20,
  payload: Buffer.concat([int32(bytes.length), bytes]),
});
export const resourceStream = (bytes: Buffer): DotnetResourceFixtureValue => ({
  type: 0x21,
  payload: Buffer.concat([int32(bytes.length), bytes]),
});
export const resourceSerialized = (
  userType: string,
  bytes: Buffer,
): DotnetResourceFixtureValue => ({ type: { userType }, payload: bytes });

export interface DotnetResourcesFixtureOptions {
  readonly readerType?: string;
  readonly resourceSetType?: string;
}

/** Ordinal UTF-16 code unit order, as String.CompareOrdinal. */
const ordinal = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const dotnetResourcesFile = (
  resources: Readonly<Record<string, DotnetResourceFixtureValue>>,
  options: DotnetResourcesFixtureOptions = {},
): Buffer => {
  const managerBody = Buffer.concat([
    binaryString(options.readerType ?? NET_FRAMEWORK_RESOURCE_READER),
    binaryString(options.resourceSetType ?? RUNTIME_RESOURCE_SET),
  ]);
  const names = Object.keys(resources).sort(ordinal);
  const typeNames: string[] = [];
  const nameSection: Buffer[] = [];
  const dataSection: Buffer[] = [];
  let nameLength = 0;
  let dataLength = 0;
  const table = names.map((name) => {
    const value = resources[name]!;
    let code: number;
    if (typeof value.type === "number") code = value.type;
    else {
      let index = typeNames.indexOf(value.type.userType);
      if (index === -1) index = typeNames.push(value.type.userType) - 1;
      code = 0x40 + index;
    }
    const encodedName = Buffer.from(name, "utf16le");
    const record = Buffer.concat([
      int7(encodedName.length),
      encodedName,
      int32(dataLength),
    ]);
    const data = Buffer.concat([int7(code), value.payload]);
    const entry = { hash: dotnetResourceNameHash(name), position: nameLength };
    nameSection.push(record);
    dataSection.push(data);
    nameLength += record.length;
    dataLength += data.length;
    return entry;
  });
  // Array.Sort(keys, items) is not stable, but distinct names rarely share a hash.
  table.sort((left, right) => left.hash - right.hash);

  const head = Buffer.concat([
    int32(0xbeefcace | 0),
    int32(1),
    int32(managerBody.length),
    managerBody,
    int32(2),
    int32(names.length),
    int32(typeNames.length),
    ...typeNames.map(binaryString),
  ]);
  const padding = Buffer.from(
    Array.from({ length: (8 - (head.length % 8)) % 8 }, (_, index) =>
      "PAD".charCodeAt(index % 3),
    ),
  );
  const tables = Buffer.concat([
    ...table.map(({ hash }) => int32(hash)),
    ...table.map(({ position }) => int32(position)),
  ]);
  const dataSectionOffset =
    head.length + padding.length + tables.length + 4 + nameLength;
  return Buffer.concat([
    head,
    padding,
    tables,
    int32(dataSectionOffset),
    ...nameSection,
    ...dataSection,
  ]);
};
