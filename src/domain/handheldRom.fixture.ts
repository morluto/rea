import {
  GAME_BOY_FIELD,
  GAME_BOY_LOGO_BYTES,
  GAME_BOY_LOGO_OFFSET,
  addGameBoyGlobalChecksum,
  gameBoyHeaderChecksum,
  registerGameBoyTestLogo,
} from "./gameBoyRomHeader.js";
import {
  GBA_FIELD,
  GBA_FIXED_VALUE,
  gbaComplementCheck,
  registerGbaTestLogo,
} from "./gbaRomHeader.js";

/**
 * Synthetic Game Boy and GBA images. The logo areas carry test patterns, not
 * the boot logos; importing this module registers those patterns so the
 * parsers treat them as matching. No commercial ROM bytes are used.
 */

const pattern = (length: number, seed: number): Buffer => {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index++)
    bytes[index] = (seed + index * 7) & 0xff;
  return bytes;
};

export const GAME_BOY_TEST_LOGO = pattern(GAME_BOY_LOGO_BYTES, 0x31);
registerGameBoyTestLogo(GAME_BOY_TEST_LOGO);

export const GBA_TEST_LOGO = pattern(
  GBA_FIELD.logo[1] - GBA_FIELD.logo[0],
  0x5a,
);
registerGbaTestLogo(GBA_TEST_LOGO);

export interface GameBoyRomFixtureOptions {
  /** File length; defaults to the declared ROM size. */
  readonly length?: number;
  readonly romSizeCode?: number;
  readonly ramSizeCode?: number;
  readonly cartridgeType?: number;
  readonly cgbFlag?: number;
  /** Bytes at 0x134..0x143, or 0x134..0x13F when a manufacturer code is set. */
  readonly title?: string;
  readonly manufacturerCode?: string;
  readonly sgbFlag?: number;
  readonly oldLicensee?: number;
  readonly newLicensee?: string;
  /** Overwrite logo bytes from this index on (0..47) to break the match. */
  readonly breakLogoAt?: number;
  /** Store a wrong header checksum. */
  readonly badHeaderChecksum?: boolean;
  /** Store a wrong global checksum. */
  readonly badGlobalChecksum?: boolean;
}

/** A Game Boy image whose header and global checksums match unless told not to. */
export const gameBoyRom = (options: GameBoyRomFixtureOptions = {}): Buffer => {
  const romSizeCode = options.romSizeCode ?? 0x00;
  const declared = romSizeCode <= 8 ? 0x8000 << romSizeCode : 0x8000;
  const length = options.length ?? declared;
  const rom = Buffer.alloc(Math.max(length, 0x150), 0xff);
  // NOP; JP 0x0150
  rom.set([0x00, 0xc3, 0x50, 0x01], 0x100);
  GAME_BOY_TEST_LOGO.copy(rom, GAME_BOY_LOGO_OFFSET);
  if (options.breakLogoAt !== undefined)
    for (let index = options.breakLogoAt; index < GAME_BOY_LOGO_BYTES; index++)
      rom.writeUInt8(
        rom.readUInt8(GAME_BOY_LOGO_OFFSET + index) ^ 0xff,
        GAME_BOY_LOGO_OFFSET + index,
      );
  rom.fill(0, 0x134, 0x144);
  rom.write(options.title ?? "REA TEST", 0x134, "latin1");
  if (options.manufacturerCode !== undefined)
    rom.write(options.manufacturerCode, 0x13f, "latin1");
  // A DMG title may use 0x143, so the flag is written only when given.
  if (options.cgbFlag !== undefined)
    rom[GAME_BOY_FIELD.cgbFlag] = options.cgbFlag;
  rom.write(options.newLicensee ?? "01", 0x144, "latin1");
  rom[GAME_BOY_FIELD.sgbFlag] = options.sgbFlag ?? 0x00;
  rom[GAME_BOY_FIELD.cartridgeType] = options.cartridgeType ?? 0x00;
  rom[GAME_BOY_FIELD.romSize] = romSizeCode;
  rom[GAME_BOY_FIELD.ramSize] = options.ramSizeCode ?? 0x00;
  rom[GAME_BOY_FIELD.destination] = 0x01;
  rom[GAME_BOY_FIELD.oldLicensee] = options.oldLicensee ?? 0x33;
  rom[GAME_BOY_FIELD.version] = 0x02;
  for (let offset = 0x150; offset < rom.length; offset++)
    rom[offset] = offset & 0xff;
  rom[GAME_BOY_FIELD.headerChecksum] =
    (gameBoyHeaderChecksum(rom) ^ (options.badHeaderChecksum ? 0x5a : 0)) &
    0xff;
  const sum =
    addGameBoyGlobalChecksum(0, rom, 0) ^ (options.badGlobalChecksum ? 1 : 0);
  rom.writeUInt16BE(sum, GAME_BOY_FIELD.globalChecksum);
  return length < 0x150 ? rom.subarray(0, length) : rom;
};

export interface GbaRomFixtureOptions {
  readonly length?: number;
  /** ARM `B` offset in words from the entry word plus 8. */
  readonly entryWords?: number;
  readonly entryWord?: number;
  readonly title?: string;
  readonly gameCode?: string;
  readonly makerCode?: string;
  readonly fixedValue?: number;
  readonly breakLogo?: boolean;
  readonly badComplement?: boolean;
  /** Word stored at 0xC0; an ARM `B` by default. */
  readonly ramEntryWord?: number;
}

/** A GBA image whose complement check matches unless told not to. */
export const gbaRom = (options: GbaRomFixtureOptions = {}): Buffer => {
  const length = options.length ?? 0x1000;
  const rom = Buffer.alloc(Math.max(length, 0xe4), 0x00);
  rom.writeUInt32LE(
    options.entryWord ?? (0xea00_0000 | (options.entryWords ?? 0x2e)) >>> 0,
    GBA_FIELD.entry,
  );
  const logo = Buffer.from(GBA_TEST_LOGO);
  if (options.breakLogo) logo.writeUInt8(logo.readUInt8(0) ^ 0xff, 0);
  logo.copy(rom, GBA_FIELD.logo[0]);
  rom.write(options.title ?? "REA TEST", GBA_FIELD.title[0], "latin1");
  rom.write(options.gameCode ?? "AREE", GBA_FIELD.gameCode[0], "latin1");
  rom.write(options.makerCode ?? "01", GBA_FIELD.makerCode[0], "latin1");
  rom[GBA_FIELD.fixedValue] = options.fixedValue ?? GBA_FIXED_VALUE;
  rom[GBA_FIELD.softwareVersion] = 0x01;
  rom[GBA_FIELD.complement] =
    (gbaComplementCheck(rom) ^ (options.badComplement ? 0x33 : 0)) & 0xff;
  rom.writeUInt32LE(options.ramEntryWord ?? 0xea00_0006, GBA_FIELD.ramEntry);
  rom[GBA_FIELD.bootMode] = 0x03;
  rom[GBA_FIELD.slaveId] = 0x01;
  rom.writeUInt32LE(0xea00_0010, GBA_FIELD.joybusEntry);
  for (let offset = 0xe4; offset < rom.length; offset++)
    rom[offset] = offset & 0xff;
  return length < 0xe4 ? rom.subarray(0, length) : rom;
};
