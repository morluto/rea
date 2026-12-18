export interface FlatBufferFixtureOptions {
  readonly identifier?: string | null;
  readonly fields?: readonly FlatBufferFixtureField[];
}

export type FlatBufferFixtureField =
  | { readonly kind: "absent" }
  | { readonly kind: "scalar"; readonly value: number }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "scalar-vector"; readonly values: readonly number[] }
  | {
      readonly kind: "table";
      readonly fields: readonly FlatBufferFixtureField[];
    }
  | {
      readonly kind: "table-vector";
      readonly tables: readonly (readonly FlatBufferFixtureField[])[];
    };

export const flatBufferFixture = (
  options: FlatBufferFixtureOptions = {},
): Buffer => {
  const bytes: number[] = Array.from({ length: 8 }, () => 0);
  const writeU16 = (offset: number, value: number): void => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
  };
  const writeU32 = (offset: number, value: number): void => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
  };
  const alignTo = (alignment: number): number => {
    while (bytes.length % alignment !== 0) bytes.push(0);
    return bytes.length;
  };
  const allocate = (size: number, alignment = 4): number => {
    const offset = alignTo(alignment);
    for (let index = 0; index < size; index += 1) bytes.push(0);
    return offset;
  };
  const placeString = (value: string): number => {
    const data = Buffer.from(value, "utf8");
    const offset = allocate(4 + data.length + 1, 4);
    writeU32(offset, data.length);
    for (let index = 0; index < data.length; index += 1)
      bytes[offset + 4 + index] = data[index] ?? 0;
    bytes[offset + 4 + data.length] = 0;
    return offset;
  };
  const placeScalarVector = (values: readonly number[]): number => {
    const offset = allocate(4 + values.length * 4, 4);
    writeU32(offset, values.length);
    values.forEach((value, index) => {
      writeU32(offset + 4 + index * 4, value >>> 0);
    });
    return offset;
  };
  const writeTable = (fields: readonly FlatBufferFixtureField[]): number => {
    const vtableBytes = 4 + fields.length * 2;
    const tableBytes = 4 + fields.length * 4;
    const vtableOffset = allocate(vtableBytes, 4);
    const tableOffset = allocate(tableBytes, 4);
    writeU16(vtableOffset, vtableBytes);
    writeU16(vtableOffset + 2, tableBytes);
    writeU32(tableOffset, tableOffset - vtableOffset);
    fields.forEach((field, index) => {
      const relativeOffset = 4 + index * 4;
      writeU16(
        vtableOffset + 4 + index * 2,
        field.kind === "absent" ? 0 : relativeOffset,
      );
      const fieldPosition = tableOffset + relativeOffset;
      switch (field.kind) {
        case "absent":
          break;
        case "scalar":
          writeU32(fieldPosition, field.value >>> 0);
          break;
        case "string": {
          const stringOffset = placeString(field.value);
          writeU32(fieldPosition, stringOffset - fieldPosition);
          break;
        }
        case "scalar-vector": {
          const vectorOffset = placeScalarVector(field.values);
          writeU32(fieldPosition, vectorOffset - fieldPosition);
          break;
        }
        case "table": {
          const childOffset = writeTable(field.fields);
          writeU32(fieldPosition, childOffset - fieldPosition);
          break;
        }
        case "table-vector": {
          const vectorOffset = allocate(4 + field.tables.length * 4, 4);
          writeU32(vectorOffset, field.tables.length);
          field.tables.forEach((tableFields, tableIndex) => {
            const childOffset = writeTable(tableFields);
            const elementPosition = vectorOffset + 4 + tableIndex * 4;
            writeU32(elementPosition, childOffset - elementPosition);
          });
          writeU32(fieldPosition, vectorOffset - fieldPosition);
          break;
        }
      }
    });
    return tableOffset;
  };
  const rootOffset = writeTable(
    options.fields ?? [{ kind: "scalar", value: 1 }],
  );
  writeU32(0, rootOffset);
  const identifier = options.identifier;
  if (identifier !== undefined && identifier !== null) {
    if (identifier.length !== 4)
      throw new RangeError("A FlatBuffer file identifier is four bytes long.");
    for (let index = 0; index < 4; index += 1)
      bytes[4 + index] = identifier.charCodeAt(index) & 0xff;
  }
  return Buffer.from(bytes);
};
