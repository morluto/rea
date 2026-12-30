import {
  buildManagedPeFixture,
  fatMethodBody,
  managedUserStringHeap,
} from "../../scripts/fixtures/managed/pe.mjs";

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

export interface FeatureAssemblyOptions {
  readonly unsigned?: boolean;
  readonly modifier?: boolean;
  readonly brokenUse?: boolean;
  readonly nested?: boolean;
  readonly brokenUseSignature?: boolean;
  readonly wideCallees?: { readonly count: number; readonly params: number };
  readonly coreLibrary?: boolean;
  readonly extraEnumCalls?: number;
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
    ...Array.from({ length: options.extraEnumCalls ?? 0 }, (_, index) => [
      index % 2 === 0 ? 0x16 : 0x1b,
      0x28,
      ...use,
    ]),
    ...wideCalls,
    [0x2a], // 37: ret
  ].flat();
  const bodyOf = (il: readonly number[]): Buffer =>
    il.length < 64 ? tiny(il) : fatMethodBody(Buffer.from(il));
  const mode = 1 << 2;
  const shade = (4 << 2) | 1;
  const pastLastMethod = 3 + (extraCallees?.count ?? 0);
  return buildManagedPeFixture({
    typeRefs: [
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
        namespace: options.nested === true ? "" : "Demo",
        extendsRaw: options.coreLibrary === true ? 3 << 2 : (2 << 2) | 1,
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
