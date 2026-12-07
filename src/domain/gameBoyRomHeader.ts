import { hexBytes } from "../kernel/byteToHex.js";
import { BinaryReader } from "./binaryContainer.js";
import { sha256Hex as sha256 } from "../kernel/sha256Hex.js";
import type {
  GameBoyRomEntryMetadata,
  GameBoyRomMetadata,
} from "./formatMetadata/handheldRomMetadata.js";
import { malformedInput, truncatedInput } from "./parseFailure.js";

export type { GameBoyRomMetadata };

/**
 * Game Boy and Game Boy Color cartridge image. The header occupies
 * 0x100..0x150: entry code at 0x100, the boot logo at 0x104, title at 0x134,
 * CGB flag at 0x143, new licensee code at 0x144, SGB flag at 0x146, cartridge
 * type at 0x147, ROM and RAM size codes at 0x148 and 0x149, destination at
 * 0x14A, old licensee code at 0x14B, version at 0x14C, header checksum at
 * 0x14D and the big-endian global checksum at 0x14E (Pan Docs, "The
 * Cartridge Header"). Nothing here is executed, decompressed or patched.
 */
export const GAME_BOY_FORMAT = "game-boy-rom";

export const GAME_BOY_HEADER_OFFSET = 0x100;
/** First byte after the cartridge header. */
export const GAME_BOY_HEADER_END = 0x150;
export const GAME_BOY_LOGO_OFFSET = 0x104;
export const GAME_BOY_LOGO_BYTES = 48;
/** The Game Boy Color boot ROM compares only this many logo bytes. */
export const GAME_BOY_LOGO_TOP_HALF_BYTES = 24;
/** Bytes a prefix needs before the logo can claim the format. */
export const GAME_BOY_RECOGNITION_BYTES =
  GAME_BOY_LOGO_OFFSET + GAME_BOY_LOGO_TOP_HALF_BYTES;

export const GAME_BOY_FIELD = {
  title: [0x134, 0x144],
  manufacturerCode: [0x13f, 0x143],
  cgbFlag: 0x143,
  newLicensee: [0x144, 0x146],
  sgbFlag: 0x146,
  cartridgeType: 0x147,
  romSize: 0x148,
  ramSize: 0x149,
  destination: 0x14a,
  oldLicensee: 0x14b,
  version: 0x14c,
  headerChecksum: 0x14d,
  globalChecksum: 0x14e,
} as const;

/**
 * SHA-256 of the 48-byte boot logo the DMG boot ROM compares, and of its
 * first 24 bytes, which the CGB boot ROM compares. Digests keep the logo
 * itself out of the source.
 */
const LOGO_SHA256 =
  "daf4cabdc852baa0291849203f0b41fd0b4ecd58e0d7aff4a509f5de4d7f9a2e";
const LOGO_TOP_HALF_SHA256 =
  "bb66a9cb4abb502bbc966828af0f70be5e61cb9eeb5e5ae37f78b0c6660e1b08";

export const GAME_BOY_HEADER_ENTRY = "header.bin";
export const GAME_BOY_PROGRAM_ENTRY = "program.bin";

type Mapper = NonNullable<GameBoyRomMetadata["mapper"]>;
type Feature = GameBoyRomMetadata["features"][number];

/** Cartridge type byte at 0x147 (Pan Docs table). */
const CARTRIDGE_TYPES: Readonly<
  Record<number, readonly [Mapper, ...Feature[]]>
> = {
  0x00: ["none"],
  0x01: ["mbc1"],
  0x02: ["mbc1", "ram"],
  0x03: ["mbc1", "ram", "battery"],
  0x05: ["mbc2"],
  0x06: ["mbc2", "battery"],
  0x08: ["none", "ram"],
  0x09: ["none", "ram", "battery"],
  0x0b: ["mmm01"],
  0x0c: ["mmm01", "ram"],
  0x0d: ["mmm01", "ram", "battery"],
  0x0f: ["mbc3", "timer", "battery"],
  0x10: ["mbc3", "timer", "ram", "battery"],
  0x11: ["mbc3"],
  0x12: ["mbc3", "ram"],
  0x13: ["mbc3", "ram", "battery"],
  0x15: ["mbc4"],
  0x16: ["mbc4", "ram"],
  0x17: ["mbc4", "ram", "battery"],
  0x19: ["mbc5"],
  0x1a: ["mbc5", "ram"],
  0x1b: ["mbc5", "ram", "battery"],
  0x1c: ["mbc5", "rumble"],
  0x1d: ["mbc5", "rumble", "ram"],
  0x1e: ["mbc5", "rumble", "ram", "battery"],
  0x20: ["mbc6"],
  0x22: ["mbc7", "sensor", "rumble", "ram", "battery"],
  0xfc: ["pocket-camera"],
  0xfd: ["tama5"],
  0xfe: ["huc3"],
  0xff: ["huc1", "ram", "battery"],
};

/** RAM size byte at 0x149 (Pan Docs table). */
const RAM_BYTES: Readonly<Record<number, number>> = {
  0x00: 0,
  0x01: 2 * 1024,
  0x02: 8 * 1024,
  0x03: 32 * 1024,
  0x04: 128 * 1024,
  0x05: 64 * 1024,
};

/** ROM size byte 0x00..0x08 declares 32 KiB << code. */
const MAX_ROM_SIZE_CODE = 0x08;

/** Documented special ROM size codes: 72, 80 and 96 banks of 16 KiB. */
const SPECIAL_ROM_BYTES: Readonly<Record<number, number>> = {
  0x52: 72 * 16 * 1024,
  0x53: 80 * 16 * 1024,
  0x54: 96 * 16 * 1024,
};

export const gameBoyDeclaredRomBytes = (sizeCode: number): number | null =>
  sizeCode <= MAX_ROM_SIZE_CODE
    ? 0x8000 << sizeCode
    : (SPECIAL_ROM_BYTES[sizeCode] ?? null);

const testLogos = new Set<string>();
const testTopHalves = new Set<string>();

/**
 * Accept a synthetic 48-byte logo in tests, so fixtures need not carry the
 * boot logo. A pattern that equals the published logo, or either half of it,
 * is refused. Production readers do not call this.
 */
export const registerGameBoyTestLogo = (logo: Uint8Array): void => {
  if (logo.length !== GAME_BOY_LOGO_BYTES)
    throw new Error(`test logo must be ${String(GAME_BOY_LOGO_BYTES)} bytes`);
  const full = sha256(logo);
  const top = sha256(logo.subarray(0, GAME_BOY_LOGO_TOP_HALF_BYTES));
  if (full === LOGO_SHA256 || top === LOGO_TOP_HALF_SHA256)
    throw new Error("test logo collides with the published boot logo");
  testLogos.add(full);
  testTopHalves.add(top);
};

export const hex = (value: number, digits: number): string =>
  `0x${value.toString(16).padStart(digits, "0")}`;

/** Printable ASCII before the first NUL; any other byte renders as `?`. */
export const handheldText = (bytes: Uint8Array): string => {
  let text = "";
  for (const byte of bytes) {
    if (byte === 0) break;
    text += byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : "?";
  }
  return text;
};

export const gameBoyLogoStatus = (
  prefix: Uint8Array,
): GameBoyRomMetadata["nintendo_logo"] => {
  const logo = prefix.subarray(
    GAME_BOY_LOGO_OFFSET,
    GAME_BOY_LOGO_OFFSET + GAME_BOY_LOGO_BYTES,
  );
  if (logo.length === GAME_BOY_LOGO_BYTES) {
    const full = sha256(logo);
    if (full === LOGO_SHA256 || testLogos.has(full)) return "match";
  }
  const top = sha256(logo.subarray(0, GAME_BOY_LOGO_TOP_HALF_BYTES));
  return top === LOGO_TOP_HALF_SHA256 || testTopHalves.has(top)
    ? "top-half"
    : "mismatch";
};

const truncatedHeader = (fileSize: number) =>
  truncatedInput(
    GAME_BOY_FORMAT,
    `Game Boy cartridge header ends at ${hex(GAME_BOY_HEADER_END, 3)}; the file ends at offset ${hex(fileSize, 3)}.`,
    {
      offset: fileSize,
      field: "header",
      extent: {
        availableBytes: fileSize,
        requiredBytes: GAME_BOY_HEADER_END,
      },
    },
  );

export type GameBoyRomClaim =
  | { readonly state: "recognized" }
  | { readonly state: "refused"; readonly reason: string };

/**
 * Claim a Game Boy image when at least the first 24 logo bytes, the half every
 * boot ROM compares, match. A file that ends before the header does is
 * refused with the offset where it ends.
 */
export const gameBoyRomRecognition = (
  prefix: Uint8Array,
  fileSize: number,
): GameBoyRomClaim | undefined => {
  if (prefix.length < GAME_BOY_RECOGNITION_BYTES) return undefined;
  if (gameBoyLogoStatus(prefix) === "mismatch") return undefined;
  if (fileSize < GAME_BOY_HEADER_END)
    return {
      state: "refused",
      reason: truncatedHeader(fileSize).message.replace(/\.$/u, ""),
    };
  return { state: "recognized" };
};

/** Header checksum over 0x134..0x14C: `x = x - byte - 1`, low eight bits. */
export const gameBoyHeaderChecksum = (header: Uint8Array): number => {
  let sum = 0;
  for (let offset = 0x134; offset <= 0x14c; offset++)
    sum = (sum - (header[offset] ?? 0) - 1) & 0xff;
  return sum;
};

/**
 * Add one chunk at `chunkOffset` to the running global checksum: the 16-bit
 * sum of every byte except the two checksum bytes at 0x14E and 0x14F.
 */
export const addGameBoyGlobalChecksum = (
  sum: number,
  chunk: Uint8Array,
  chunkOffset: number,
): number => {
  let total = sum;
  for (let index = 0; index < chunk.length; index++) {
    const position = chunkOffset + index;
    if (
      position === GAME_BOY_FIELD.globalChecksum ||
      position === GAME_BOY_FIELD.globalChecksum + 1
    )
      continue;
    total += chunk[index] ?? 0;
  }
  return total & 0xffff;
};

const entryJumpTarget = (reader: BinaryReader): number | null => {
  // JP a16 is C3 lo hi; headers usually put a NOP (00) first.
  const first = reader.u8(GAME_BOY_HEADER_OFFSET);
  const at =
    first === 0xc3
      ? GAME_BOY_HEADER_OFFSET
      : first === 0x00 && reader.u8(GAME_BOY_HEADER_OFFSET + 1) === 0xc3
        ? GAME_BOY_HEADER_OFFSET + 1
        : -1;
  return at < 0 ? null : reader.u16(at + 1);
};

const cgbMode = (flag: number): GameBoyRomMetadata["cgb"] => {
  if (flag === 0x80) return "compatible";
  if (flag === 0xc0) return "required";
  return (flag & 0x80) === 0 ? "none" : "other";
};

const manufacturerCode = (
  header: Uint8Array,
  cgbFlag: number,
): string | null => {
  if ((cgbFlag & 0x80) === 0) return null;
  const [start, end] = GAME_BOY_FIELD.manufacturerCode;
  const bytes = header.subarray(start, end);
  const code = String.fromCharCode(...bytes);
  return /^[0-9A-Z]{4}$/u.test(code) ? code : null;
};

/** A listed stored range. */
export interface GameBoyRomRegion {
  readonly path: string;
  readonly offset: number;
  readonly length: number;
  readonly metadata: GameBoyRomEntryMetadata;
}

export interface GameBoyRomImage {
  readonly metadata: GameBoyRomMetadata;
  readonly limitations: readonly string[];
  readonly entries: readonly GameBoyRomRegion[];
}

/** The members of a ROM of `fileSize` bytes; the layout depends only on it. */
export const gameBoyRomRegions = (
  fileSize: number,
): readonly GameBoyRomRegion[] => [
  {
    path: GAME_BOY_HEADER_ENTRY,
    offset: GAME_BOY_HEADER_OFFSET,
    length: GAME_BOY_HEADER_END - GAME_BOY_HEADER_OFFSET,
    metadata: { kind: "game-boy-rom-entry", role: "header" },
  },
  {
    path: GAME_BOY_PROGRAM_ENTRY,
    offset: 0,
    length: fileSize,
    metadata: { kind: "game-boy-rom-entry", role: "program" },
  },
];

/**
 * Interpret a cartridge header. `header` holds at least the first 0x150 bytes;
 * `globalSum` is {@link addGameBoyGlobalChecksum} over the whole file.
 * Checksum, logo and size disagreements are reported as limitations, not
 * refusals.
 */
export const parseGameBoyRom = (
  header: Uint8Array,
  fileSize: number,
  globalSum: number,
): GameBoyRomImage => {
  if (fileSize < GAME_BOY_HEADER_END) throw truncatedHeader(fileSize);
  if (header.length < GAME_BOY_HEADER_END)
    throw malformedInput(
      GAME_BOY_FORMAT,
      `The header needs ${String(GAME_BOY_HEADER_END)} leading bytes; ${String(header.length)} were supplied.`,
      { offset: 0, field: "header" },
    );
  const limitations: string[] = [];
  // The length was checked above, so every header read stays in range.
  const reader = new BinaryReader(
    Buffer.from(header.buffer, header.byteOffset, header.byteLength),
    true,
    GAME_BOY_FORMAT,
  );
  const byte = (offset: number): number => reader.u8(offset);

  const nintendoLogo = gameBoyLogoStatus(header);
  if (nintendoLogo === "top-half")
    limitations.push(
      "Logo bytes 0x11C..0x134 differ from the boot logo. The Game Boy Color boot ROM compares only 0x104..0x11C; the original Game Boy compares all 48 bytes.",
    );
  else if (nintendoLogo === "mismatch")
    limitations.push(
      "Logo bytes 0x104..0x134 differ from the boot logo the boot ROM compares.",
    );

  const cgbFlag = byte(GAME_BOY_FIELD.cgbFlag);
  const manufacturer = manufacturerCode(header, cgbFlag);
  const [titleStart, titleEnd] = GAME_BOY_FIELD.title;
  const titleSpanEnd =
    manufacturer !== null
      ? GAME_BOY_FIELD.manufacturerCode[0]
      : (cgbFlag & 0x80) !== 0
        ? GAME_BOY_FIELD.cgbFlag
        : titleEnd;

  const typeByte = byte(GAME_BOY_FIELD.cartridgeType);
  const type = CARTRIDGE_TYPES[typeByte];
  if (type === undefined)
    limitations.push(
      `Cartridge type ${hex(typeByte, 2)} is outside the documented table, so the mapper is unknown.`,
    );

  const romSizeCode = byte(GAME_BOY_FIELD.romSize);
  const declaredRomBytes = gameBoyDeclaredRomBytes(romSizeCode);
  if (declaredRomBytes === null)
    limitations.push(
      `ROM size code ${hex(romSizeCode, 2)} is outside the documented table, so the declared ROM size is unknown.`,
    );
  else if (fileSize < declaredRomBytes)
    limitations.push(
      `The header declares ${String(declaredRomBytes)} ROM bytes; the file ends at offset ${hex(fileSize, 1)}, ${String(declaredRomBytes - fileSize)} bytes short.`,
    );
  else if (fileSize > declaredRomBytes)
    limitations.push(
      `The header declares ${String(declaredRomBytes)} ROM bytes; the ${String(fileSize - declaredRomBytes)} bytes from offset ${hex(declaredRomBytes, 1)} to the end of the file are outside it.`,
    );

  const ramSizeCode = byte(GAME_BOY_FIELD.ramSize);
  const declaredRamBytes = RAM_BYTES[ramSizeCode] ?? null;
  if (declaredRamBytes === null)
    limitations.push(
      `RAM size code ${hex(ramSizeCode, 2)} has no documented size, so the declared RAM size is unknown.`,
    );

  const destinationCode = byte(GAME_BOY_FIELD.destination);
  const oldLicensee = byte(GAME_BOY_FIELD.oldLicensee);
  const sgbFlag = byte(GAME_BOY_FIELD.sgbFlag);

  const declaredHeader = byte(GAME_BOY_FIELD.headerChecksum);
  const computedHeader = gameBoyHeaderChecksum(header);
  if (declaredHeader !== computedHeader)
    limitations.push(
      `Declared header checksum ${hex(declaredHeader, 2)} differs from computed ${hex(computedHeader, 2)} over 0x134..0x14C.`,
    );
  const declaredGlobal =
    (byte(GAME_BOY_FIELD.globalChecksum) << 8) |
    byte(GAME_BOY_FIELD.globalChecksum + 1);
  const computedGlobal = globalSum & 0xffff;
  if (declaredGlobal !== computedGlobal)
    limitations.push(
      `Declared global checksum ${hex(declaredGlobal, 4)} differs from the computed 16-bit sum ${hex(computedGlobal, 4)} of the file's bytes outside 0x14E..0x150.`,
    );

  const [licenseeStart, licenseeEnd] = GAME_BOY_FIELD.newLicensee;
  const metadata = {
    kind: "game-boy-rom",
    rom_bytes: fileSize,
    entry_hex: hexBytes(
      header.subarray(GAME_BOY_HEADER_OFFSET, GAME_BOY_LOGO_OFFSET),
    ),
    entry_jump_target: entryJumpTarget(reader),
    nintendo_logo: nintendoLogo,
    title_raw_hex: hexBytes(header.subarray(titleStart, titleEnd)),
    title: handheldText(header.subarray(titleStart, titleSpanEnd)),
    manufacturer_code: manufacturer,
    cgb_flag: cgbFlag,
    cgb: cgbMode(cgbFlag),
    sgb_flag: sgbFlag,
    sgb_supported: sgbFlag === 0x03 && oldLicensee === 0x33,
    cartridge_type: typeByte,
    mapper: type?.[0] ?? null,
    features: type === undefined ? [] : (type.slice(1) as Feature[]),
    rom_size_code: romSizeCode,
    declared_rom_bytes: declaredRomBytes,
    ram_size_code: ramSizeCode,
    declared_ram_bytes: declaredRamBytes,
    destination_code: destinationCode,
    destination:
      destinationCode === 0
        ? "japan"
        : destinationCode === 1
          ? "overseas"
          : null,
    old_licensee_code: oldLicensee,
    new_licensee_code: Array.from(
      header.subarray(licenseeStart, licenseeEnd),
      (value) =>
        value >= 0x20 && value <= 0x7e ? String.fromCharCode(value) : "?",
    ).join(""),
    version: byte(GAME_BOY_FIELD.version),
    header_checksum: {
      status: declaredHeader === computedHeader ? "match" : "mismatch",
      declared: declaredHeader,
      computed: computedHeader,
    },
    global_checksum: {
      status: declaredGlobal === computedGlobal ? "match" : "mismatch",
      declared: declaredGlobal,
      computed: computedGlobal,
    },
  } satisfies GameBoyRomMetadata;

  return { metadata, limitations, entries: gameBoyRomRegions(fileSize) };
};
