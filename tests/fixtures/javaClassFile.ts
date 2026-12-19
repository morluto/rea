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
