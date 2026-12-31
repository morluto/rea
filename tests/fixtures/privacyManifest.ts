import { plist } from "./provisioningProfile.js";

export const MACHO_PLATFORM = {
  macos: 1,
  ios: 2,
  catalyst: 6,
  watchosSimulator: 9,
} as const;

const HEADER_BYTES = 32;
const BUILD_VERSION_BYTES = 24;
const SYMTAB_BYTES = 24;
const SYMBOL_BYTES = 16;

export interface ImportingMachoOptions {
  readonly platforms?: readonly number[];
  readonly defined?: readonly string[];
  readonly symtab?: "present" | "absent" | "beyond-file";
}

export const importingMacho = (
  imports: readonly string[],
  {
    platforms = [MACHO_PLATFORM.ios],
    defined = [],
    symtab = "present",
  }: ImportingMachoOptions = {},
): Buffer => {
  const names = [...imports, ...defined];
  const commandBytes =
    platforms.length * BUILD_VERSION_BYTES +
    (symtab === "absent" ? 0 : SYMTAB_BYTES);
  const symbolsAt = HEADER_BYTES + commandBytes;
  const stringsAt = symbolsAt + names.length * SYMBOL_BYTES;
  const strings = Buffer.from(`\0${names.map((name) => `${name}\0`).join("")}`);
  const bytes = Buffer.alloc(stringsAt + strings.length);
  strings.copy(bytes, stringsAt);
  [
    0xfeedfacf,
    0x0100000c,
    0,
    2,
    platforms.length + (symtab === "absent" ? 0 : 1),
    commandBytes,
  ].forEach((word, index) => bytes.writeUInt32LE(word, index * 4));
  let at = HEADER_BYTES;
  for (const platform of platforms) {
    [0x32, BUILD_VERSION_BYTES, platform, 0x110000, 0x110000, 0].forEach(
      (word, index) => bytes.writeUInt32LE(word, at + index * 4),
    );
    at += BUILD_VERSION_BYTES;
  }
  if (symtab !== "absent")
    [
      2,
      SYMTAB_BYTES,
      symtab === "present" ? symbolsAt : bytes.length,
      names.length,
      stringsAt,
      strings.length,
    ].forEach((word, index) => bytes.writeUInt32LE(word, at + index * 4));
  let nameAt = 1;
  names.forEach((name, index) => {
    const entry = symbolsAt + index * SYMBOL_BYTES;
    const isDefined = index >= imports.length;
    bytes.writeUInt32LE(nameAt, entry);
    bytes[entry + 4] = isDefined ? 0x0f : 0x01;
    bytes.writeBigUInt64LE(isDefined ? 0x1000n : 0n, entry + 8);
    nameAt += name.length + 1;
  });
  return bytes;
};

export const accessedApi = (
  category: string,
  reasons: readonly string[],
  extra = "",
): string =>
  `<dict><key>NSPrivacyAccessedAPIType</key><string>NSPrivacyAccessedAPICategory${category}</string><key>NSPrivacyAccessedAPITypeReasons</key><array>${reasons.map((reason) => `<string>${reason}</string>`).join("")}</array>${extra}</dict>`;

export const accessedApis = (...entries: readonly string[]): string =>
  plist(
    `<key>NSPrivacyAccessedAPITypes</key><array>${entries.join("")}</array>`,
  );
