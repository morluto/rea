import { CPU, machoImage } from "../../artifacts/apple/MachoImage.fixture.js";
import { name16 } from "./MachoName.fixture.js";

export const MACHO_UNWIND_TEXT_BASE = 0x100000000n;
export const MACHO_UNWIND_SECTION_OFFSET = 0x2000;
export const MACHO_UNWIND_EH_FRAME_BYTES = 0x100;
const EH_FRAME_OFFSET = 0x3000;
const MINIMUM_TEXT_BYTES = 0x4000;
const HEADER_BYTES = 28;

export type UnwindFixtureFunction = readonly [
  functionOffset: number,
  encoding: number,
];

export interface UnwindFixturePage {
  readonly kind?: "regular" | "compressed";
  readonly rawKind?: number;
  readonly functionOffset?: number;
  readonly functions: readonly UnwindFixtureFunction[];
  readonly lsda?: readonly (readonly [number, number])[];
  readonly missing?: boolean;
  readonly entryCount?: number;
  readonly entryPageOffset?: number;
  readonly encodingsCount?: number;
  readonly encodingSlot?: number;
}

export interface UnwindInfoFixture {
  readonly version?: number;
  readonly common?: readonly number[];
  readonly personalities?: readonly number[];
  readonly pages: readonly UnwindFixturePage[];
  readonly end: number;
}

const words = (values: readonly number[]): Buffer => {
  const bytes = Buffer.alloc(values.length * 4);
  for (const [index, value] of values.entries())
    bytes.writeUInt32LE(value, index * 4);
  return bytes;
};

const pageStart = (page: UnwindFixturePage): number =>
  page.functionOffset ?? page.functions[0]?.[0] ?? 0;

const regularPage = (page: UnwindFixturePage): Buffer => {
  const header = Buffer.alloc(8);
  header.writeUInt32LE(page.rawKind ?? 2, 0);
  header.writeUInt16LE(page.entryPageOffset ?? 8, 4);
  header.writeUInt16LE(page.entryCount ?? page.functions.length, 6);
  return Buffer.concat([header, words(page.functions.flat())]);
};

const compressedPage = (
  page: UnwindFixturePage,
  common: readonly number[],
): Buffer => {
  const encodings = [
    ...new Set(page.functions.map(([, encoding]) => encoding)),
  ].filter((encoding) => !common.includes(encoding));
  const table = [...common, ...encodings];
  const entries = page.functions.map(
    ([offset, encoding]) =>
      (page.encodingSlot ?? table.indexOf(encoding)) * 0x1000000 +
      (offset - pageStart(page)),
  );
  const header = Buffer.alloc(12);
  header.writeUInt32LE(page.rawKind ?? 3, 0);
  header.writeUInt16LE(page.entryPageOffset ?? 12, 4);
  header.writeUInt16LE(page.entryCount ?? entries.length, 6);
  header.writeUInt16LE(12 + entries.length * 4, 8);
  header.writeUInt16LE(page.encodingsCount ?? encodings.length, 10);
  return Buffer.concat([header, words(entries), words(encodings)]);
};

export const unwindInfoSection = (fixture: UnwindInfoFixture): Buffer => {
  const common = fixture.common ?? [];
  const personalities = fixture.personalities ?? [];
  const personalityOffset = HEADER_BYTES + common.length * 4;
  const indexOffset = personalityOffset + personalities.length * 4;
  const indexCount = fixture.pages.length + 1;
  const lsdaStart = indexOffset + indexCount * 12;
  const lsda = fixture.pages.flatMap((page) => [...(page.lsda ?? [])]);
  const bodies = fixture.pages.map((page) =>
    page.kind === "regular" ? regularPage(page) : compressedPage(page, common),
  );
  let pageOffset = lsdaStart + lsda.length * 8;
  let lsdaOffset = lsdaStart;
  const index: number[] = [];
  for (const [at, page] of fixture.pages.entries()) {
    index.push(
      pageStart(page),
      page.missing === true ? 0 : pageOffset,
      lsdaOffset,
    );
    pageOffset += bodies[at]!.length;
    lsdaOffset += (page.lsda?.length ?? 0) * 8;
  }
  index.push(fixture.end, 0, lsdaOffset);
  return Buffer.concat([
    words([
      fixture.version ?? 1,
      HEADER_BYTES,
      common.length,
      personalityOffset,
      personalities.length,
      indexOffset,
      indexCount,
    ]),
    words(common),
    words(personalities),
    words(index),
    words(lsda.flat()),
    ...bodies,
  ]);
};

export interface UnwindImageOptions {
  readonly cpu?: { readonly type: number; readonly subtype: number };
  readonly sectionName?: string;
  readonly sectionBytes?: number;
  readonly duplicate?: boolean;
  readonly textFileOffset?: number;
  readonly textFileBytes?: number;
  readonly sectionAddressShift?: number;
  readonly cryptid?: number;
  readonly cryptPad?: number;
}

const section64 = (
  name: string,
  size: number,
  offset: number,
  addressShift = 0,
): Buffer => {
  const bytes = Buffer.alloc(80);
  name16(name).copy(bytes, 0);
  name16("__TEXT").copy(bytes, 16);
  bytes.writeBigUInt64LE(
    MACHO_UNWIND_TEXT_BASE + BigInt(offset + addressShift),
    32,
  );
  bytes.writeBigUInt64LE(BigInt(size), 40);
  bytes.writeUInt32LE(offset, 48);
  return bytes;
};

const textSegment = (
  sections: readonly Buffer[],
  memoryBytes: number,
  fileOffset: number,
  fileBytes: number,
): Buffer => {
  const segment = Buffer.alloc(72);
  segment.writeUInt32LE(0x19, 0);
  segment.writeUInt32LE(72 + sections.length * 80, 4);
  name16("__TEXT").copy(segment, 8);
  segment.writeBigUInt64LE(MACHO_UNWIND_TEXT_BASE, 24);
  segment.writeBigUInt64LE(BigInt(memoryBytes), 32);
  segment.writeBigUInt64LE(BigInt(fileOffset), 40);
  segment.writeBigUInt64LE(BigInt(fileBytes), 48);
  segment.writeUInt32LE(5, 56);
  segment.writeUInt32LE(5, 60);
  segment.writeUInt32LE(sections.length, 64);
  return Buffer.concat([segment, ...sections]);
};

const encryptionCommand = (cryptid: number, pad = 0): Buffer =>
  words([0x2c, 24, 0x1000, 0x2000, cryptid, pad]);

export const machoUnwindImage = (
  unwind: Buffer,
  options: UnwindImageOptions = {},
): Buffer => {
  const textBytes = Math.max(
    MINIMUM_TEXT_BYTES,
    MACHO_UNWIND_SECTION_OFFSET + unwind.length,
  );
  const section = section64(
    options.sectionName ?? "__unwind_info",
    options.sectionBytes ?? unwind.length,
    MACHO_UNWIND_SECTION_OFFSET,
    options.sectionAddressShift,
  );
  const image = machoImage({
    cpu: options.cpu ?? CPU.arm64,
    commands: [
      textSegment(
        [
          section,
          ...(options.duplicate === true ? [section] : []),
          section64("__eh_frame", MACHO_UNWIND_EH_FRAME_BYTES, EH_FRAME_OFFSET),
        ],
        textBytes,
        options.textFileOffset ?? 0,
        options.textFileBytes ?? textBytes,
      ),
      ...(options.cryptid === undefined
        ? []
        : [encryptionCommand(options.cryptid, options.cryptPad)]),
    ],
  });
  const file = Buffer.alloc(textBytes);
  file.set(image);
  unwind.copy(file, MACHO_UNWIND_SECTION_OFFSET);
  return file;
};

export const ARM64_UNWIND = {
  common: [0x04000000, 0x54000000],
  personalities: [0x3f00],
  pages: [
    {
      functions: [
        [0x1000, 0x04000000],
        [0x1040, 0x54000000],
        [0x10c0, 0x02001000],
      ],
      lsda: [[0x1040, 0x3800]],
    },
    {
      kind: "regular",
      functions: [
        [0x1100, 0x03000040],
        [0x1180, 0x84000001],
        [0x11c0, 0x00000000],
      ],
    },
  ],
  end: 0x1200,
} as const satisfies UnwindInfoFixture;

export const X64_UNWIND = {
  personalities: [0x3f00, 0x3f08],
  pages: [
    {
      functions: [
        [0x1000, 0x61020021],
        [0x1080, 0x020e1800],
        [0x10c0, 0x03044400],
        [0x1100, 0x04000018],
      ],
      lsda: [
        [0x1000, 0x3800],
        [0x1100, 0x3820],
      ],
    },
  ],
  end: 0x1140,
} as const satisfies UnwindInfoFixture;

export const arm64UnwindImage = (options: UnwindImageOptions = {}): Buffer =>
  machoUnwindImage(unwindInfoSection(ARM64_UNWIND), options);

export const x64UnwindImage = (options: UnwindImageOptions = {}): Buffer =>
  machoUnwindImage(unwindInfoSection(X64_UNWIND), {
    cpu: CPU.x86_64,
    ...options,
  });
