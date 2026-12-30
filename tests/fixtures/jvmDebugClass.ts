export interface JvmFixtureLocal {
  readonly slot: number;
  readonly descriptor: "I" | "J" | "L";
  readonly startPc?: number;
  readonly length?: number;
  readonly nameIndex?: number;
}

export const jvmDebugClass = (
  options: {
    readonly maxLocals?: number;
    readonly locals?: readonly JvmFixtureLocal[] | null;
    readonly localCount?: number;
    readonly typedLocals?: readonly JvmFixtureLocal[];
    readonly linePc?: number;
    readonly additionalLines?: readonly number[];
    readonly lineCount?: number | null;
    readonly sourceExtension?: readonly number[];
    readonly trailingBytes?: number;
    readonly majorVersion?: number;
    readonly code?: readonly number[];
    readonly customAttribute?: boolean;
  } = {},
): Buffer => {
  const out: number[] = [];
  const u1 = (value: number): void => {
    out.push(value & 0xff);
  };
  const u2 = (value: number): void => {
    out.push((value >> 8) & 0xff, value & 0xff);
  };
  const u4 = (value: number): void => {
    out.push(
      (value >>> 24) & 0xff,
      (value >> 16) & 0xff,
      (value >> 8) & 0xff,
      value & 0xff,
    );
  };
  const utf8 = [
    "run",
    "(J)V",
    "Code",
    "LineNumberTable",
    "LocalVariableTable",
    "x",
    "I",
    "J",
    "Example",
  ];
  u4(0xcafebabe);
  u2(0);
  u2(options.majorVersion ?? 52);
  u2(options.customAttribute ? 21 : 20);
  for (const text of utf8) {
    u1(1);
    u2(text.length);
    for (const c of text) u1(c.charCodeAt(0));
  }
  u1(7);
  u2(9);
  u1(1);
  u2("LocalVariableTypeTable".length);
  for (const c of "LocalVariableTypeTable") u1(c.charCodeAt(0));
  u1(1);
  u2("java/lang/Object".length);
  for (const c of "java/lang/Object") u1(c.charCodeAt(0));
  u1(7);
  u2(12);
  for (const text of [
    "SourceFile",
    "src/Example.java",
    "SourceDebugExtension",
    "next",
    "Ljava/util/List<Ljava/lang/String;>;",
    "Ljava/util/List;",
    ...(options.customAttribute ? ["ExampleNote"] : []),
  ]) {
    u1(1);
    u2(text.length);
    for (const c of text) u1(c.charCodeAt(0));
  }
  u2(0x0021);
  u2(10);
  u2(13);
  u2(0);
  u2(0);
  u2(1);
  u2(0x0008);
  u2(1);
  u2(2);
  u2(1);
  const table = (
    nameIndex: number,
    rows: readonly JvmFixtureLocal[],
    count = rows.length,
  ): number[] => {
    const body: number[] = [];
    const b2 = (value: number): void => {
      body.push((value >> 8) & 0xff, value & 0xff);
    };
    b2(count);
    for (const row of rows) {
      b2(row.startPc ?? 0);
      b2(row.length ?? 1);
      b2(row.nameIndex ?? 6);
      b2(nameIndex === 11 ? 18 : { I: 7, J: 8, L: 19 }[row.descriptor]);
      b2(row.slot);
    }
    return [
      (nameIndex >> 8) & 0xff,
      nameIndex & 0xff,
      0,
      0,
      (body.length >> 8) & 0xff,
      body.length & 0xff,
      ...body,
    ];
  };
  const linePc = options.linePc ?? 0;
  const lines = [1, ...(options.additionalLines ?? [])];
  const lineBody =
    options.lineCount === null
      ? []
      : [
          0,
          options.lineCount ?? lines.length,
          ...lines.flatMap((line) => [
            (linePc >> 8) & 0xff,
            linePc & 0xff,
            0,
            line,
          ]),
        ];
  const customAttribute = options.customAttribute
    ? [0, 20, 0, 0, 0, 1, 42]
    : [];
  const subAttributes = [
    0,
    4,
    0,
    0,
    0,
    lineBody.length,
    ...lineBody,
    ...(options.locals === null
      ? []
      : table(
          5,
          options.locals ?? [{ slot: 0, descriptor: "J" }],
          options.localCount,
        )),
    ...(options.typedLocals === undefined
      ? []
      : table(11, options.typedLocals)),
    ...customAttribute,
  ];
  const bytecode = options.code ?? [0xb1];
  const code = [
    0,
    1,
    ((options.maxLocals ?? 2) >> 8) & 0xff,
    (options.maxLocals ?? 2) & 0xff,
    (bytecode.length >>> 24) & 0xff,
    (bytecode.length >> 16) & 0xff,
    (bytecode.length >> 8) & 0xff,
    bytecode.length & 0xff,
    ...bytecode,
    0,
    0,
    0,
    1 +
      (options.locals === null ? 0 : 1) +
      (options.typedLocals === undefined ? 0 : 1) +
      (options.customAttribute ? 1 : 0),
    ...subAttributes,
  ];
  u2(3);
  u4(code.length);
  out.push(...code);
  u2(
    1 +
      (options.sourceExtension === undefined ? 0 : 1) +
      (options.customAttribute ? 1 : 0),
  );
  u2(14);
  u4(2);
  u2(15);
  if (options.sourceExtension !== undefined) {
    u2(16);
    u4(options.sourceExtension.length);
    out.push(...options.sourceExtension);
  }
  out.push(...customAttribute);
  return Buffer.concat([
    Buffer.from(out),
    Buffer.alloc(options.trailingBytes ?? 0),
  ]);
};
