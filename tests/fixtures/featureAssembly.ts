import {
  buildManagedPeFixture,
  fatMethodBody,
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
export interface FeatureAssemblyOptions {
  /** Mode is `: uint` with Advanced = 0xffffffff, pushed as ldc.i4.m1. */
  readonly unsigned?: boolean;
  /** Use(Mode)'s parameter carries a modopt before its type. */
  readonly modifier?: boolean;
  /** Use's body header is malformed. */
  readonly brokenUse?: boolean;
  /** Mode is nested in Program. */
  readonly nested?: boolean;
  /** Use's signature names a missing TypeDef row. */
  readonly brokenUseSignature?: boolean;
  /** Extra distinct non-enum callees with many parameters called from Main. */
  readonly wideCallees?: { readonly count: number; readonly params: number };
  /**
   * As in a core library, System.Enum and its base System.ValueType are
   * TypeDefs, and Mode extends System.Enum.
   */
  readonly coreLibrary?: boolean;
}

export const featureAssembly = (
  options: FeatureAssemblyOptions = {},
): Buffer => {
  const { offsets } = managedUserStringHeap(USER_STRINGS);
  const literal = (index: number) => token(0x7000_0000 | offsets[index]!);
  const use = token(0x0600_0001);
  const extraCallees = options.wideCallees;
  const wideCalls =
    extraCallees === undefined
      ? []
      : Array.from({ length: extraCallees.count }, (_, index) => [
          0x28,
          ...token(0x0600_0003 + index),
        ]);
  // One instruction per row, with its IL offset.
  const main = [
    [options.unsigned === true ? 0x15 : 0x1b], // 0: ldc.i4.5, or ldc.i4.m1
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
    ...wideCalls,
    [0x2a], // 37: ret
  ].flat();
  const bodyOf = (il: readonly number[]): Buffer =>
    il.length < 64 ? tiny(il) : fatMethodBody(Buffer.from(il));
  // TypeDefOrRef coded indexes: TypeDef row n is n << 2, TypeRef row n is (n << 2) | 1.
  const mode = 1 << 2;
  const shade = (4 << 2) | 1;
  // The MethodDef row after Use, Main and the extra callees.
  const pastLastMethod = 3 + (extraCallees?.count ?? 0);
  return buildManagedPeFixture({
    typeRefs: [
      // A core library defines System.Enum and System.ValueType, so in that case
      // this row is an unused reference that keeps the later rows' numbers.
      options.coreLibrary === true
        ? { name: "Unused", namespace: "External" }
        : { name: "Enum", namespace: "System" },
      { name: "Object", namespace: "System" },
      { name: "Shade", namespace: "External" },
      { name: "Painter", namespace: "External" },
    ],
    types: [
      {
        name: "Mode",
        // A nested type has no namespace of its own.
        namespace: options.nested === true ? "" : "Demo",
        // System.Enum: TypeRef row 2, or TypeDef row 3 in a core library.
        extendsRaw: options.coreLibrary === true ? 3 << 2 : (2 << 2) | 1,
        // Sealed; public, or nested public.
        flags: options.nested === true ? 0x0000_0102 : 0x0000_0101,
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
      ...(options.coreLibrary === true
        ? [
            // System.Enum (row 3) extends System.ValueType (row 4), which
            // extends System.Object. Both lists start past their last row, so
            // neither type owns members.
            {
              name: "Enum",
              namespace: "System",
              extendsRaw: 4 << 2,
              fieldList: 4,
              methodList: pastLastMethod,
            },
            {
              name: "ValueType",
              namespace: "System",
              extendsRaw: (3 << 2) | 1,
              fieldList: 4,
              methodList: pastLastMethod,
            },
          ]
        : []),
    ],
    fields: [
      {
        name: "value__",
        flags: 0x0606,
        signature: Buffer.from([0x06, options.unsigned === true ? 0x09 : 0x08]),
      },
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
      {
        typeCode: options.unsigned === true ? 0x09 : 0x08,
        parentRaw: 2 << 2,
        value: Buffer.alloc(4),
      },
      {
        typeCode: options.unsigned === true ? 0x09 : 0x08,
        parentRaw: 3 << 2,
        value: Buffer.from(
          options.unsigned === true ? [255, 255, 255, 255] : [5, 0, 0, 0],
        ),
      },
    ],
    methods: [
      {
        name: "Use",
        // modopt(System.Object) is TypeRef row 3; TypeDef row 99 does not exist.
        signature: Buffer.from(
          options.brokenUseSignature === true
            ? [0x00, 0x01, 0x01, 0x11, 0x81, 0x8c]
            : options.modifier === true
              ? [0x00, 0x01, 0x01, 0x20, (3 << 2) | 1, 0x11, mode]
              : [0x00, 0x01, 0x01, 0x11, mode],
        ),
        body: options.brokenUse === true ? Buffer.from([0x00]) : tiny([0x2a]),
      },
      { name: "Main", body: bodyOf(main) },
      ...(extraCallees === undefined
        ? []
        : Array.from({ length: extraCallees.count }, (_, index) => ({
            name: `W${String(index)}`,
            signature: Buffer.from([
              0x00,
              extraCallees.params,
              0x01,
              ...Array.from({ length: extraCallees.params }, () => 0x08),
            ]),
            body: tiny([0x2a]),
          }))),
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
    ...(options.nested === true ? { nestedClasses: [[1, 2] as const] } : {}),
  });
};
