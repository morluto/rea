import {
  addGameBoyGlobalChecksum,
  gameBoyHeaderChecksum,
  registerGameBoyTestLogo,
} from "./gameBoyRomHeader.js";
import { gbaComplementCheck, registerGbaTestLogo } from "./gbaRomHeader.js";

/**
 * Synthetic Game Boy and GBA images. The logo areas carry test patterns, not
 * the boot logos; importing this module registers those patterns so the
 * parsers treat them as matching. Field offsets are written out from Pan Docs
 * and GBATEK rather than taken from the parsers, so a misplaced read in a
 * parser shows up as a wrong value. Checksums use the production functions;
 * the checksum vectors in handheldRom.test.ts pin those functions on their
 * own. No commercial ROM bytes are used.
 */

const pattern = (length: number, seed: number): Buffer => {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index++)
    bytes[index] = (seed + index * 7) & 0xff;
  return bytes;
};

export const GAME_BOY_TEST_LOGO = pattern(48, 0x31);
registerGameBoyTestLogo(GAME_BOY_TEST_LOGO);

export const GBA_TEST_LOGO = pattern(156, 0x5a);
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
  GAME_BOY_TEST_LOGO.copy(rom, 0x104);
  if (options.breakLogoAt !== undefined)
    for (let index = options.breakLogoAt; index < 48; index++)
      rom.writeUInt8(rom.readUInt8(0x104 + index) ^ 0xff, 0x104 + index);
  rom.fill(0, 0x134, 0x144);
  rom.write(options.title ?? "REA TEST", 0x134, "latin1");
  if (options.manufacturerCode !== undefined)
    rom.write(options.manufacturerCode, 0x13f, "latin1");
  // A DMG title may use 0x143, so the flag is written only when given.
  if (options.cgbFlag !== undefined) rom[0x143] = options.cgbFlag;
  rom.write(options.newLicensee ?? "01", 0x144, "latin1");
  rom[0x146] = options.sgbFlag ?? 0x00;
  rom[0x147] = options.cartridgeType ?? 0x00;
  rom[0x148] = romSizeCode;
  rom[0x149] = options.ramSizeCode ?? 0x00;
  rom[0x14a] = 0x01;
  rom[0x14b] = options.oldLicensee ?? 0x33;
  rom[0x14c] = 0x02;
  for (let offset = 0x150; offset < rom.length; offset++)
    rom[offset] = offset & 0xff;
  rom[0x14d] =
    (gameBoyHeaderChecksum(rom) ^ (options.badHeaderChecksum ? 0x5a : 0)) &
    0xff;
  const sum =
    addGameBoyGlobalChecksum(0, rom, 0) ^ (options.badGlobalChecksum ? 1 : 0);
  rom.writeUInt16BE(sum, 0x14e);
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
    0x00,
  );
  const logo = Buffer.from(GBA_TEST_LOGO);
  if (options.breakLogo) logo.writeUInt8(logo.readUInt8(0) ^ 0xff, 0);
  logo.copy(rom, 0x04);
  rom.write(options.title ?? "REA TEST", 0xa0, "latin1");
  rom.write(options.gameCode ?? "AREE", 0xac, "latin1");
  rom.write(options.makerCode ?? "01", 0xb0, "latin1");
  rom[0xb2] = options.fixedValue ?? 0x96;
  rom[0xbc] = 0x01;
  rom[0xbd] =
    (gbaComplementCheck(rom) ^ (options.badComplement ? 0x33 : 0)) & 0xff;
  rom.writeUInt32LE(options.ramEntryWord ?? 0xea00_0006, 0xc0);
  rom[0xc4] = 0x03;
  rom[0xc5] = 0x01;
  rom.writeUInt32LE(0xea00_0010, 0xe0);
  for (let offset = 0xe4; offset < rom.length; offset++)
    rom[offset] = offset & 0xff;
  return length < 0xe4 ? rom.subarray(0, length) : rom;
};
