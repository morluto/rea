import { peImportFixtureOffset, peImportImage } from "./peImports.js";

export const MFC_CODE_RVA = 0x1000;
export const MFC_DATA_RVA = 0x2000;
const SECTION_BYTES = 0x1000;
const SPLIT_FILE_GAP = 0x1200;
const NAMES_RVA = 0x2800;

const MFC_FIXTURE_IMPORTS = {
  dlls: [
    { name: "MFC42.DLL", functions: [{ ordinal: 815 }] },
    { name: "mfcshapes.dll", functions: [{ ordinal: 7 }] },
  ],
  delayDlls: [
    {
      name: "SHAPES.dll",
      functions: [
        { name: "?GetThisClass@CShapeView@@SGPAUCRuntimeClass@@XZ" },
        { name: "?GetThisClass@CShapeView@@SAPEAUCRuntimeClass@@XZ" },
        { name: "?classCShapeView@CShapeView@@2UCRuntimeClass@@B" },
        { name: "?Draw@CShapeView@@QAEXXZ" },
      ],
    },
  ],
} as const;
const IAT_FIELDS = { "MFC42.DLL": 16, "mfcshapes.dll": 36, "SHAPES.dll": 72 };

export interface MfcFixtureRecord {
  readonly at: number;
  readonly name: string;
  readonly size: number;
  readonly schema?: number;
  readonly create?: number;
  readonly base?: number;
  readonly next?: number;
}

export type MfcFixtureCode = readonly [
  at: number,
  opcode: readonly number[],
  target?: number,
  tail?: readonly number[],
];

export const mfcFixtureBase = (bits: 32 | 64): bigint =>
  bits === 64 ? 0x140000000n : 0x10000000n;

export const mfcFixtureOffset = (rva: number): number =>
  peImportFixtureOffset(rva) + (rva < MFC_DATA_RVA ? 0 : SPLIT_FILE_GAP);

export const mfcImportSlot = (
  bits: 32 | 64,
  dll: keyof typeof IAT_FIELDS,
  entry: number,
): number =>
  peImportImage({ bits, ...MFC_FIXTURE_IMPORTS }).readUInt32LE(
    peImportFixtureOffset(MFC_CODE_RVA) + IAT_FIELDS[dll],
  ) +
  entry * (bits / 8);

export const mfcRuntimeClassImage = (
  bits: 32 | 64,
  records: readonly MfcFixtureRecord[],
  code: readonly MfcFixtureCode[] = [],
  moreData = Buffer.alloc(0),
): Buffer => {
  const bytes = Buffer.concat([
    peImportImage({
      bits,
      ...MFC_FIXTURE_IMPORTS,
      sectionBytes: 2 * SECTION_BYTES,
      splitAt: SECTION_BYTES,
    }),
    moreData,
  ]);
  const width = bits / 8;
  const base = mfcFixtureBase(bits);
  const firstSection = 152 + (bits === 64 ? 112 : 96) + 16 * 8;
  bytes.writeUInt32LE(0x60000020, firstSection + 36);
  for (const sizeField of [firstSection + 48, firstSection + 56])
    bytes.writeUInt32LE(SECTION_BYTES + moreData.length, sizeField);
  if (bits === 64) bytes.writeBigUInt64LE(base, 176);
  const pointer = (rva: number | undefined, at: number): void => {
    const value = rva === undefined ? 0n : base + BigInt(rva);
    if (bits === 64) bytes.writeBigUInt64LE(value, at);
    else bytes.writeUInt32LE(Number(value), at);
  };
  let names = NAMES_RVA;
  for (const record of records) {
    const at = mfcFixtureOffset(record.at);
    pointer(names, at);
    bytes.writeUInt32LE(record.size, at + width);
    bytes.writeUInt32LE(record.schema ?? 0xffff, at + width + 4);
    pointer(record.create, at + width + 8);
    pointer(record.base, at + 2 * width + 8);
    pointer(record.next, at + 3 * width + 8);
    bytes.write(`${record.name}\0`, mfcFixtureOffset(names), "latin1");
    names += record.name.length + 1;
  }
  for (const [rva, opcode, target, tail = []] of code) {
    const at = mfcFixtureOffset(rva);
    Buffer.from(opcode).copy(bytes, at);
    if (target === undefined) continue;
    const operand = at + opcode.length;
    if (bits === 64 || opcode[0] === 0xe9)
      bytes.writeInt32LE(target - (rva + opcode.length + 4), operand);
    else bytes.writeUInt32LE(Number(base) + target, operand);
    Buffer.from(tail).copy(bytes, operand + 4);
  }
  return bytes;
};
