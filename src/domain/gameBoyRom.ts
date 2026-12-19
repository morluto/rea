import {
  GAME_BOY_HEADER_END,
  readGameBoyHeaderFacts,
} from "./gameBoyRomHeader.js";
import { err, ok, type Result } from "./result.js";

export const GAME_BOY_HEADER_SIZE = GAME_BOY_HEADER_END;
export const GAME_BOY_BANK_SIZE = 0x4000;
const SUPPORTED_MAPPERS = new Set(["none", "mbc1", "mbc2", "mbc3", "mbc5"]);

export interface GameBoyHeader {
  readonly title: string;
  readonly titleAreaHex: string;
  readonly cgbFlag: number;
  readonly cartridgeType: number;
  readonly mapper: string;
  readonly romBanks: number;
  readonly ramSizeCode: number;
  readonly logoMatches: boolean;
  readonly headerChecksumMatches: boolean;
  readonly declaredGlobalChecksum: number;
  readonly limitations: readonly string[];
}

export const parseGameBoyHeader = (
  bytes: Buffer,
  fileSize: number,
): Result<GameBoyHeader, string> => {
  if (bytes.length < GAME_BOY_HEADER_SIZE)
    return err(
      "Game Boy cartridge header is truncated (requires 0x150 bytes); boot ROMs are not cartridge images",
    );
  const facts = readGameBoyHeaderFacts(bytes);
  const sizeCode = facts.romSizeCode;
  const romBytes = facts.declaredRomBytes;
  if (romBytes === null)
    return err(`Unknown Game Boy ROM size code 0x${sizeCode.toString(16)}`);
  const romBanks = romBytes / GAME_BOY_BANK_SIZE;
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize !== romBanks * GAME_BOY_BANK_SIZE
  )
    return err(
      `Game Boy header declares ${romBanks} banks (${romBanks * GAME_BOY_BANK_SIZE} bytes), but the file has ${fileSize} bytes; truncated, padded, and copier-header images require a separately selected corrected artifact`,
    );
  const cartridgeType = facts.cartridgeType;
  const cartridge = facts.cartridge;
  if (cartridge === undefined || !SUPPORTED_MAPPERS.has(cartridge[0]))
    return err(
      `Unsupported Game Boy mapper 0x${cartridgeType.toString(16)}; this lane supports ROM, MBC1, MBC2, MBC3, and MBC5 cartridges`,
    );
  const mapper = [
    cartridge[0] === "none" ? "ROM" : cartridge[0].toUpperCase(),
    ...cartridge.slice(1).map((feature) => feature.toUpperCase()),
  ].join("+");
  if (cartridge[0] === "none" && romBanks !== 2)
    return err(
      "Unbanked Game Boy cartridges must declare exactly two ROM banks",
    );
  const cgbFlag = facts.cgbFlag;
  const titleLength = (cgbFlag & 0x80) !== 0 ? 15 : 16;
  const title = Buffer.from(facts.titleArea.subarray(0, titleLength))
    .toString("latin1")
    .replace(/\0.*$/su, "");
  const logoMatches = facts.logo === "match";
  const headerChecksumMatches = facts.computedHeader === facts.declaredHeader;
  return ok({
    title,
    titleAreaHex: Buffer.from(facts.titleArea).toString("hex"),
    cgbFlag,
    cartridgeType,
    mapper,
    romBanks,
    ramSizeCode: facts.ramSizeCode,
    logoMatches,
    headerChecksumMatches,
    declaredGlobalChecksum: facts.declaredGlobal,
    limitations: [
      ...(!logoMatches
        ? [
            "The Nintendo logo bytes differ from the standard cartridge logo; bootability is unknown.",
          ]
        : []),
      ...(!headerChecksumMatches
        ? [
            "The cartridge header checksum does not match; bootability is unknown.",
          ]
        : []),
      "The declared global checksum is retained but not verified by header inspection.",
      ...((cgbFlag & 0x80) !== 0
        ? [
            "The CGB title/manufacturer area overlaps; the full raw area is retained without inferring a manufacturer code.",
          ]
        : []),
    ],
  });
};

export const gameBoyRomBanks = (header: GameBoyHeader) =>
  Array.from({ length: header.romBanks }, (_, bank) => ({
    bank,
    block: `ROM_${bank.toString(16).padStart(3, "0")}`,
    fileOffset: bank * GAME_BOY_BANK_SIZE,
    address: bank === 0 ? 0 : 0x4000,
    size: GAME_BOY_BANK_SIZE,
    overlay: bank > 1,
  }));
