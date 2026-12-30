import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const XTENSA_FIXTURE_TEXT = Buffer.from(
  "78563412364100a1feffa500002d0a1df000000036410022c2071df0",
  "hex",
);
const BASE = 0x40080000;
export const XTENSA_FIXTURE_SYMBOLS = {
  rea_xtensa_literal: { address: BASE, size: 4, type: "OBJECT" },
  rea_xtensa_entry: { address: BASE + 4, size: 13, type: "FUNC" },
  rea_xtensa_leaf: { address: BASE + 0x14, size: 8, type: "FUNC" },
};
export const XTENSA_FIXTURE_INSTRUCTIONS = {
  entry: BASE + 4,
  l32r: BASE + 7,
  call8: BASE + 0xa,
  retw: BASE + 0xf,
};
export const XTENSA_FIXTURE_LITERAL = 0x12345678;
export const XTENSA_FIXTURE_ADDEND = 7;
export const XTENSA_C_FIXTURE_VALUES = {
  global: "rea_xtensa_c_global",
  factor: 5,
  constant: 0x1234567,
};

export const XTENSA_CALL0_FIXTURE_TEXT = Buffer.from(
  "7856341212c1f00901c9115bc221fcffc50000ca22c811080112c1100df000007b220df0" +
    "0020004012c1f00901c911c2c20531fcffc00300ca22c811080112c1100df0",
  "hex",
);
const CALL0_BASE = 0x40100000;
export const XTENSA_CALL0_FIXTURE_SYMBOLS = {
  rea_xtensa_call0_literal: { address: CALL0_BASE, size: 4, type: "OBJECT" },
  rea_xtensa_call0_entry: { address: CALL0_BASE + 4, size: 26, type: "FUNC" },
  rea_xtensa_call0_leaf: { address: CALL0_BASE + 0x20, size: 4, type: "FUNC" },
  rea_xtensa_call0_rom_address: {
    address: CALL0_BASE + 0x24,
    size: 4,
    type: "OBJECT",
  },
  rea_xtensa_call0_rom_caller: {
    address: CALL0_BASE + 0x28,
    size: 27,
    type: "FUNC",
  },
};
export const XTENSA_CALL0_FIXTURE_INSTRUCTIONS = {
  l32r: CALL0_BASE + 0xd,
  call0: CALL0_BASE + 0x10,
  ret: CALL0_BASE + 0x1c,
  callx0: CALL0_BASE + 0x35,
};
export const XTENSA_CALL0_FIXTURE_VALUES = {
  literal: XTENSA_FIXTURE_LITERAL,
  addend: XTENSA_FIXTURE_ADDEND,
  kept: 5,
  rom: 0x40002000,
};
export const XTENSA_CALL0_C_FIXTURE_VALUES = {
  mask: 0x5a,
  factor: 5,
  constant: 0x1234567,
};

export const XTENSA_LOOP_FIXTURE_TEXT = Buffer.from(
  "3641000c047683044242001b221df000" +
    "3641007683043000133df01df0000000" +
    "3641007683024041601df00000000000" +
    "3641007683074202001b221614000c021df0",
  "hex",
);
export const XTENSA_LOOP_FIXTURE_SYMBOLS = {
  rea_xtensa_clear: { address: BASE, size: 15, type: "FUNC" },
  rea_xtensa_moved_start: { address: BASE + 0x10, size: 13, type: "FUNC" },
  rea_xtensa_absolute: { address: BASE + 0x20, size: 11, type: "FUNC" },
  rea_xtensa_find_end: { address: BASE + 0x30, size: 18, type: "FUNC" },
};
export const XTENSA_LOOP_FIXTURE_INSTRUCTIONS = {
  loop: BASE + 5,
  body: BASE + 8,
  last: BASE + 11,
  searchBody: BASE + 0x36,
  searchLast: BASE + 0x3b,
  searchExit: BASE + 0x40,
};
export const XTENSA_LOOP_FIXTURE_LEFT_ALONE = {
  rea_xtensa_moved_start: BASE + 0x13,
  rea_xtensa_absolute: BASE + 0x23,
};

const convertFunctions = [
  ["rea_xtensa_trunc", "5002fa" + "00209a"],
  ["rea_xtensa_trunc_eighths", "5002fa" + "30209a"],
  ["rea_xtensa_round", "5002fa" + "00208a"],
  ["rea_xtensa_floor", "5002fa" + "0020aa"],
  ["rea_xtensa_ceil", "5002fa" + "0020ba"],
  ["rea_xtensa_utrunc", "5002fa" + "0020ea"],
  ["rea_xtensa_utrunc_largest_scale", "5002fa" + "f020ea"],
  ["rea_xtensa_sign_bits", "20e240"],
];
const CONVERT_STRIDE = 16;
const convertText = (function_) =>
  Buffer.concat(
    convertFunctions.map(([, body]) => {
      const padded = Buffer.alloc(CONVERT_STRIDE);
      Buffer.from(function_(body), "hex").copy(padded);
      return padded;
    }),
  );
const bigEndianFields = (body) => body.replace(/(.)(.)/gu, "$2$1");
export const XTENSA_CONVERT_FIXTURE_TEXT = convertText(
  (body) => `364100${body}1df0`,
);
export const XTENSA_CONVERT_BIG_ENDIAN_FIXTURE_TEXT = convertText(
  (body) => `6c1004${bigEndianFields(body)}d10f`,
);
export const XTENSA_CONVERT_FIXTURE_SYMBOLS = Object.fromEntries(
  convertFunctions.map(([name, body], index) => [
    name,
    {
      address: BASE + index * CONVERT_STRIDE,
      size: 5 + body.length / 2,
      type: "FUNC",
    },
  ]),
);

const TEXT_OFFSET = 0x1000;
const descriptorText = (abi) => `USE_ABSOLUTE_LITERALS=0\nABI=${abi}\n`;

const writer =
  (bytes, size, bigEndian = false) =>
  (value, at) =>
    bigEndian
      ? bytes.writeUIntBE(value, at, size)
      : bytes.writeUIntLE(value, at, size);

const xtensaInfo = (abi, bigEndian) => {
  const name = Buffer.from("Xtensa_Info\0", "latin1");
  const descriptor = Buffer.alloc(32);
  descriptor.write(descriptorText(abi), "latin1");
  const header = Buffer.alloc(12);
  const word = writer(header, 4, bigEndian);
  word(name.length, 0);
  word(descriptor.length, 4);
  word(1, 8);
  return Buffer.concat([header, name, descriptor]);
};

const align = (value, alignment) => Math.ceil(value / alignment) * alignment;

const strings = (names) => {
  const offsets = {};
  const parts = [Buffer.alloc(1)];
  let length = 1;
  for (const name of names) {
    offsets[name] = length;
    const bytes = Buffer.from(`${name}\0`, "latin1");
    parts.push(bytes);
    length += bytes.length;
  }
  return { bytes: Buffer.concat(parts), offsets };
};

const WINDOWED = {
  text: XTENSA_FIXTURE_TEXT,
  base: BASE,
  symbols: XTENSA_FIXTURE_SYMBOLS,
  entry: "rea_xtensa_entry",
  abi: "0",
};
const CALL0 = {
  text: XTENSA_CALL0_FIXTURE_TEXT,
  base: CALL0_BASE,
  symbols: XTENSA_CALL0_FIXTURE_SYMBOLS,
  entry: "rea_xtensa_call0_entry",
  abi: "1",
};

const LOOP = {
  text: XTENSA_LOOP_FIXTURE_TEXT,
  base: BASE,
  symbols: XTENSA_LOOP_FIXTURE_SYMBOLS,
  entry: "rea_xtensa_clear",
  abi: "0",
};

const CONVERT = {
  text: XTENSA_CONVERT_FIXTURE_TEXT,
  base: BASE,
  symbols: XTENSA_CONVERT_FIXTURE_SYMBOLS,
  entry: "rea_xtensa_trunc",
  abi: "0",
};

export function xtensaFixtureBytes() {
  return layoutFixture(WINDOWED);
}

export function xtensaCall0FixtureBytes() {
  return layoutFixture(CALL0);
}

function layoutFixture({ text, base, symbols, entry, abi, bigEndian }) {
  const info = xtensaInfo(abi, bigEndian);
  const symbolNames = Object.keys(symbols);
  const strtab = strings(symbolNames);
  const shstrtab = strings([
    ".text",
    ".xtensa.info",
    ".symtab",
    ".strtab",
    ".shstrtab",
  ]);
  const symtab = Buffer.alloc(16 * (symbolNames.length + 1));
  const symbolWord = writer(symtab, 4, bigEndian);
  const symbolHalf = writer(symtab, 2, bigEndian);
  symbolNames.forEach((name, index) => {
    const { address, size, type } = symbols[name];
    const at = 16 * (index + 1);
    symbolWord(strtab.offsets[name], at);
    symbolWord(address, at + 4);
    symbolWord(size, at + 8);
    symtab[at + 12] = (1 << 4) | (type === "FUNC" ? 2 : 1); // STB_GLOBAL
    symbolHalf(1, at + 14);
  });
  const infoOffset = TEXT_OFFSET + text.length;
  const symtabOffset = align(infoOffset + info.length, 4);
  const strtabOffset = symtabOffset + symtab.length;
  const shstrtabOffset = strtabOffset + strtab.bytes.length;
  const sectionOffset = align(shstrtabOffset + shstrtab.bytes.length, 4);
  const sections = [
    null,
    [".text", 1, 6, base, TEXT_OFFSET, text.length, 0, 0, 4, 0],
    [".xtensa.info", 7, 0, 0, infoOffset, info.length, 0, 0, 1, 0],
    [".symtab", 2, 0, 0, symtabOffset, symtab.length, 4, 1, 4, 16],
    [".strtab", 3, 0, 0, strtabOffset, strtab.bytes.length, 0, 0, 1, 0],
    [".shstrtab", 3, 0, 0, shstrtabOffset, shstrtab.bytes.length, 0, 0, 1, 0],
  ];
  const bytes = Buffer.alloc(sectionOffset + 40 * sections.length);
  const word = writer(bytes, 4, bigEndian);
  const half = writer(bytes, 2, bigEndian);
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 1, bigEndian === true ? 2 : 1, 1]);
  half(2, 16); // ET_EXEC
  half(94, 18); // EM_XTENSA
  word(1, 20);
  word(symbols[entry].address, 24);
  word(52, 28);
  word(sectionOffset, 32);
  word(0x300, 36); // EF_XTENSA_XT_INSN | EF_XTENSA_XT_LIT
  half(52, 40);
  half(32, 42);
  half(1, 44);
  half(40, 46);
  half(sections.length, 48);
  half(sections.length - 1, 50);
  for (const [index, value] of [
    1,
    TEXT_OFFSET,
    base,
    base,
    text.length,
    text.length,
    5,
    0x1000,
  ].entries())
    word(value, 52 + 4 * index);
  text.copy(bytes, TEXT_OFFSET);
  info.copy(bytes, infoOffset);
  symtab.copy(bytes, symtabOffset);
  strtab.bytes.copy(bytes, strtabOffset);
  shstrtab.bytes.copy(bytes, shstrtabOffset);
  sections.forEach((section, index) => {
    if (section === null) return;
    const [name, ...fields] = section;
    const at = sectionOffset + 40 * index;
    word(shstrtab.offsets[name], at);
    fields.forEach((value, field) => word(value, at + 4 * (field + 1)));
  });
  return bytes;
}

const infoDigitOffset = (bytes, key) => {
  const prefix = Buffer.from("USE_ABSOLUTE_LITERALS=0\nABI=", "latin1");
  const at = bytes.indexOf(prefix);
  if (at < 0 || bytes.lastIndexOf(prefix) !== at)
    throw new Error("Expected exactly one Xtensa_Info descriptor");
  return key === "ABI"
    ? at + prefix.length
    : at + "USE_ABSOLUTE_LITERALS=".length;
};

const INFO_SECTION_NAME = Buffer.from(".xtensa.info\0", "latin1");
const RENAMED_INFO_SECTION = Buffer.from(".rea.renamed\0", "latin1");

export function mutateXtensaFixture(bytes, change) {
  const copy = Buffer.from(bytes);
  if (change.renameInfoSection === true) {
    const at = copy.indexOf(INFO_SECTION_NAME);
    if (at < 0 || copy.indexOf(INFO_SECTION_NAME, at + 1) >= 0)
      throw new Error("Expected one .xtensa.info section name");
    RENAMED_INFO_SECTION.copy(copy, at);
  }
  if (change.abi !== undefined)
    copy.write(change.abi, infoDigitOffset(copy, "ABI"), "latin1");
  if (change.literals !== undefined)
    copy.write(
      change.literals,
      infoDigitOffset(copy, "USE_ABSOLUTE_LITERALS"),
      "latin1",
    );
  return copy;
}

const writeFixture = async (directory, name, bytes) => {
  const path = join(directory, name);
  await writeFile(path, bytes);
  return {
    path,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

export function writeXtensaFixture(directory) {
  return writeFixture(directory, "xtensa-windowed.elf", xtensaFixtureBytes());
}

export function writeXtensaLoopFixture(directory) {
  return writeFixture(directory, "xtensa-loop.elf", layoutFixture(LOOP));
}

export function writeXtensaConvertFixture(directory) {
  return writeFixture(directory, "xtensa-convert.elf", layoutFixture(CONVERT));
}

export function writeXtensaConvertBigEndianFixture(directory) {
  return writeFixture(
    directory,
    "xtensa-convert-big-endian.elf",
    layoutFixture({
      ...CONVERT,
      text: XTENSA_CONVERT_BIG_ENDIAN_FIXTURE_TEXT,
      bigEndian: true,
    }),
  );
}

export function writeXtensaCall0Fixture(directory) {
  return writeFixture(directory, "xtensa-call0.elf", xtensaCall0FixtureBytes());
}

export function buildXtensaCFixture(directory, compiler, commands) {
  return buildCFixture(directory, compiler, commands, {
    source: "xtensa.c",
    output: "xtensa-c.elf",
    entry: "rea_xtensa_c_entry",
    flags: [],
  });
}

export function buildXtensaCall0CFixture(
  directory,
  compiler,
  commands,
  flags,
  output,
) {
  return buildCFixture(directory, compiler, commands, {
    source: "xtensa-call0.c",
    output,
    entry: "rea_xtensa_call0_c_entry",
    flags,
  });
}

async function buildCFixture(directory, compiler, commands, fixture) {
  const source = fileURLToPath(
    new URL(`../c/${fixture.source}`, import.meta.url),
  );
  const path = join(directory, fixture.output);
  const args = [
    ...fixture.flags,
    "-O1",
    "-g",
    "-nostdlib",
    "-static",
    `-Wl,-e,${fixture.entry}`,
    "-Wl,--build-id=none",
    source,
    "-o",
    path,
  ];
  const options = { timeout: 60000, maxBuffer: 1024 * 1024 };
  const version = await commands.exec(compiler, ["--version"], options);
  await commands.exec(compiler, args, options);
  const bytes = await readFile(path);
  return {
    path,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    toolchain: {
      compiler: { command: compiler, version: version.stdout.split("\n")[0] },
      arguments: args,
    },
    source_sha256: createHash("sha256")
      .update(await readFile(source))
      .digest("hex"),
  };
}
