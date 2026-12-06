import {
  buildManagedPeFixture,
  managedUserStringHeap,
} from "../../scripts/fixtures/managed/pe.mjs";

/** The GUID literal the fixture's Main loads, as written. */
export const FIXTURE_GUID = "{44ECA225-98F6-489C-B97A-03163E83CE7E}";
const USER_STRINGS = [FIXTURE_GUID, "not a guid"];

const tiny = (il: readonly number[]): Buffer =>
  Buffer.from([(il.length << 2) | 2, ...il]);
const token = (value: number): number[] => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  value >>> 24,
];

/**
 * Demo.Mode (an enum: Simple = 0, Advanced = 5) and Demo.Program, whose Main
 * passes Mode.Advanced to Use(Mode), passes 2 and Mode.Simple to the external
 * External.Painter.Paint(External.Shade, Demo.Mode), loads a GUID literal and
 * another string, and calls Use with a value merged from two branches.
 */
export const featureAssembly = (): Buffer => {
  const { offsets } = managedUserStringHeap(USER_STRINGS);
  const literal = (index: number) => token(0x7000_0000 | offsets[index]!);
  const use = token(0x0600_0001);
  // One instruction per row, with its IL offset.
  const main = [
    [0x1b], // 0: ldc.i4.5
    [0x28, ...use], // 1: call Use(Mode)
    [0x18], // 6: ldc.i4.2
    [0x16], // 7: ldc.i4.0
    [0x28, ...token(0x0a00_0002)], // 8: call Painter.Paint(Shade, Mode)
    [0x72, ...literal(0)], // 13: ldstr GUID
    [0x26], // 18: pop
    [0x72, ...literal(1)], // 19: ldstr "not a guid"
    [0x26], // 24: pop
    [0x17], // 25: ldc.i4.1
    [0x2d, 0x03], // 26: brtrue.s 31
    [0x16], // 28: ldc.i4.0
    [0x2b, 0x01], // 29: br.s 32
    [0x1b], // 31: ldc.i4.5
    [0x28, ...use], // 32: call Use(Mode), a join: not attributed
    [0x2a], // 37: ret
  ].flat();
  // TypeDefOrRef coded indexes: TypeDef row n is n << 2, TypeRef row n is (n << 2) | 1.
  const mode = 1 << 2;
  const shade = (4 << 2) | 1;
  return buildManagedPeFixture({
    typeRefs: [
      { name: "Enum", namespace: "System" },
      { name: "Object", namespace: "System" },
      { name: "Shade", namespace: "External" },
      { name: "Painter", namespace: "External" },
    ],
    types: [
      {
        name: "Mode",
        namespace: "Demo",
        extendsRaw: (2 << 2) | 1,
        flags: 0x0000_0101,
        fieldList: 1,
        methodList: 1,
      },
      {
        name: "Program",
        namespace: "Demo",
        extendsRaw: (3 << 2) | 1,
        fieldList: 4,
        methodList: 1,
      },
    ],
    fields: [
      { name: "value__", flags: 0x0606, signature: Buffer.from([0x06, 0x08]) },
      {
        name: "Simple",
        flags: 0x8056,
        signature: Buffer.from([0x06, 0x11, mode]),
      },
      {
        name: "Advanced",
        flags: 0x8056,
        signature: Buffer.from([0x06, 0x11, mode]),
      },
    ],
    // HasConstant coded indexes: Field row n is n << 2.
    constants: [
      { typeCode: 0x08, parentRaw: 2 << 2, value: Buffer.alloc(4) },
      { typeCode: 0x08, parentRaw: 3 << 2, value: Buffer.from([5, 0, 0, 0]) },
    ],
    methods: [
      {
        name: "Use",
        signature: Buffer.from([0x00, 0x01, 0x01, 0x11, mode]),
        body: tiny([0x2a]),
      },
      { name: "Main", body: tiny(main) },
    ],
    // MemberRefParent coded index: TypeRef row n is (n << 3) | 1.
    memberRefs: [
      {
        parentRaw: (5 << 3) | 1,
        name: "Paint",
        signature: Buffer.from([0x00, 0x02, 0x01, 0x11, shade, 0x11, mode]),
      },
    ],
    userStrings: USER_STRINGS,
  });
};
