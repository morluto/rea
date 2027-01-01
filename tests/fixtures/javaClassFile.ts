const utf8 = (value: string): Buffer => {
  const bytes = Buffer.from(value, "utf8");
  const entry = Buffer.alloc(3 + bytes.length);
  entry[0] = 1;
  entry.writeUInt16BE(bytes.length, 1);
  bytes.copy(entry, 3);
  return entry;
};

export const javaClassFile = (
  extraUtf8Bytes = 0,
  fatCpuLookalike = false,
): Buffer => {
  const constants = [
    Buffer.from([7, 0, 2]),
    utf8("Hello"),
    Buffer.from([7, 0, 4]),
    utf8("java/lang/Object"),
    ...(fatCpuLookalike ? [utf8("x"), Buffer.from([3, 0, 0, 0, 7])] : []),
    ...(extraUtf8Bytes === 0 ? [] : [utf8("x".repeat(extraUtf8Bytes))]),
  ];
  const headerAndPool = Buffer.alloc(10);
  headerAndPool.writeUInt32BE(0xcafebabe, 0);
  headerAndPool.writeUInt16BE(0, 4);
  headerAndPool.writeUInt16BE(65, 6);
  headerAndPool.writeUInt16BE(constants.length + 1, 8);
  const classBody = Buffer.alloc(14);
  [0x21, 1, 3, 0, 0, 0, 0].forEach((value, index) =>
    classBody.writeUInt16BE(value, index * 2),
  );
  return Buffer.concat([headerAndPool, ...constants, classBody]);
};

export const javaClassFileWithSize = (size: number): Buffer => {
  const header = javaClassFile(0, true);
  const bytes = Buffer.alloc(size);
  header.copy(bytes);
  bytes.writeUInt16BE(1, header.length - 2);
  bytes.writeUInt16BE(5, header.length);
  bytes.writeUInt32BE(size - header.length - 6, header.length + 2);
  return bytes;
};

const declarationFixture = (
  constants: readonly Buffer[],
  structure: readonly number[],
): Buffer => {
  const base = javaClassFile();
  const header = Buffer.from(base.subarray(0, 10));
  const extraSlots = constants.reduce(
    (slots, entry) => slots + (entry[0] === 5 || entry[0] === 6 ? 2 : 1),
    0,
  );
  header.writeUInt16BE(header.readUInt16BE(8) + extraSlots, 8);
  const body = Buffer.alloc(structure.length * 2);
  structure.forEach((value, index) => body.writeUInt16BE(value, index * 2));
  return Buffer.concat([header, base.subarray(10, -14), ...constants, body]);
};

export const javaClassFileWithInterfaces = (): Buffer =>
  declarationFixture(
    [
      utf8("sample/Reader"),
      Buffer.from([7, 0, 5]),
      utf8("sample/Unused"),
      Buffer.from([7, 0, 7]),
      utf8("java/lang/AutoCloseable"),
      Buffer.from([7, 0, 9]),
      utf8("[Lsample/Reader;"),
      Buffer.from([5, 0, 0, 0, 0, 0, 0, 0, 1]),
      Buffer.from([7, 0, 11]),
      Buffer.from([7, 0, 11]),
      utf8("sample/Literal"),
      Buffer.from([8, 0, 16]),
    ],
    [0x0421, 1, 3, 2, 10, 6, 0, 0, 0],
  );

export const javaClassFileWithOverloads = (): Buffer =>
  declarationFixture(
    [utf8("read"), utf8("()I"), utf8("Read"), utf8("(I)I")],
    [
      0x0421, 1, 3, 0, 0, 3, 0x0401, 5, 6, 0, 0x0401, 7, 6, 0, 0x0401, 5, 8, 0,
      0,
    ],
  );

export const javaClassFileWithDeclarations = (): Buffer => {
  const constants = [
    Buffer.alloc(9, 0).fill(5, 0, 1),
    utf8("java/lang/Cloneable"),
    Buffer.from([7, 0, 7]),
    utf8("field"),
    utf8("J"),
    utf8("first"),
    utf8("()V"),
    utf8("Deprecated"),
    utf8("Synthetic"),
    utf8("second"),
    utf8("FixtureAttributeA"),
    utf8("FixtureAttributeB"),
  ];
  const structure = [
    0x0421, 1, 3, 1, 8, 2, 1, 9, 10, 1, 14, 0, 0, 1, 2, 10, 0, 3, 0x0401, 11,
    12, 1, 13, 0, 0, 0x0401, 15, 12, 0, 0x0401, 2, 12, 0, 4, 13, 0, 0, 14, 0, 0,
    16, 0, 0, 17, 0, 0,
  ];
  return declarationFixture(constants, structure);
};

export const javaClassFileWithCode = (): Buffer => {
  const valid = [7, 0, 22, 1, 0, 0, 2, 0x08ac, 0, 1, 11, 0, 2, 0];
  const short = [7, 0, 14, 1, 0, 0, 9, 0x08ac, 0, 0];
  return declarationFixture(
    [
      utf8("value"),
      utf8("()I"),
      utf8("Code"),
      utf8("nativeValue"),
      utf8("broken"),
      utf8("duplicate"),
      utf8("LineNumberTable"),
    ],
    [
      0x21,
      1,
      3,
      0,
      0,
      4,
      0x0009,
      9,
      6,
      1,
      ...short,
      0x0009,
      5,
      6,
      1,
      ...valid,
      0x0109,
      8,
      6,
      0,
      0x0009,
      10,
      6,
      2,
      ...valid,
      ...valid,
      0,
    ],
  );
};

export const javaClassFileWithSizedCode = (
  length: number,
  count = 1,
): Buffer => {
  const header = declarationFixture(
    [
      utf8("()V"),
      utf8("Code"),
      ...Array.from({ length: count }, (_, i) => utf8(`method${i}`)),
    ],
    [0x21, 1, 3, 0, 0, count],
  );
  const methods = Array.from({ length: count }, (_, i) => {
    const method = Buffer.alloc(26 + length);
    [0x0009, 7 + i, 5, 1, 6].forEach((value, index) =>
      method.writeUInt16BE(value, index * 2),
    );
    method.writeUInt32BE(12 + length, 10);
    method.writeUInt32BE(length, 18);
    if (length > 0) method[22 + length - 1] = 0xb1;
    return method;
  });
  return Buffer.concat([header, ...methods, Buffer.alloc(2)]);
};

export const javaClassFileWithReferences = (): Buffer =>
  declarationFixture(
    [
      Buffer.from([5, 0, 0, 0, 0, 0, 0, 0, 1]),
      Buffer.from([10, 0, 13, 0, 14]),
      Buffer.from([9, 0, 13, 0, 15]),
      Buffer.from([11, 0, 16, 0, 14]),
      Buffer.from([10, 0, 13, 0, 17]),
      Buffer.from([10, 0, 13, 0, 14]),
      Buffer.from([15, 5, 0, 7]),
      Buffer.from([7, 0, 18]),
      Buffer.from([12, 0, 19, 0, 20]),
      Buffer.from([12, 0, 21, 0, 22]),
      Buffer.from([7, 0, 23]),
      Buffer.from([12, 0, 19, 0, 24]),
      utf8("sample/Targets"),
      utf8("read"),
      utf8("()I"),
      utf8("size"),
      utf8("I"),
      utf8("sample/Reader"),
      utf8("(I)I"),
    ],
    [0x21, 1, 3, 0, 0, 0, 0],
  );
