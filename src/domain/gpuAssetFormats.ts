import { matchesMagic, readUint32At } from "./binaryContainer.js";

export const DDS_MAGIC = Buffer.from("DDS ", "latin1");
export const GLB_MAGIC = Buffer.from("glTF", "latin1");
export const KTX1_IDENTIFIER = Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);
export const KTX2_IDENTIFIER = Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const isCutMagic = (
  prefix: Uint8Array,
  fileSize: number,
  magic: Uint8Array,
  minBytes: number,
): boolean =>
  fileSize >= minBytes &&
  fileSize < magic.length &&
  prefix.length === fileSize &&
  prefix.every((byte, index) => byte === magic[index]);

const CUT_FOUR_CHARACTER_MAGIC_MIN_BYTES = 2;

export const hasDdsHeader = (prefix: Uint8Array, fileSize: number): boolean =>
  isCutMagic(prefix, fileSize, DDS_MAGIC, CUT_FOUR_CHARACTER_MAGIC_MIN_BYTES) ||
  (matchesMagic(prefix, DDS_MAGIC) &&
    (prefix.length < 8 || readUint32At(prefix, 4, true) === 124));

export const hasGlbHeader = (prefix: Uint8Array, fileSize: number): boolean =>
  isCutMagic(prefix, fileSize, GLB_MAGIC, CUT_FOUR_CHARACTER_MAGIC_MIN_BYTES) ||
  (matchesMagic(prefix, GLB_MAGIC) &&
    (prefix.length < 8 || readUint32At(prefix, 4, true) === 2));

const KTX_IDENTIFIER_VERSION_BYTES = 6;

const hasKtxIdentifier = (
  prefix: Uint8Array,
  fileSize: number,
  identifier: Uint8Array,
): boolean =>
  matchesMagic(prefix, identifier) ||
  isCutMagic(prefix, fileSize, identifier, KTX_IDENTIFIER_VERSION_BYTES);

export const hasKtx1Identifier = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => hasKtxIdentifier(prefix, fileSize, KTX1_IDENTIFIER);

export const hasKtx2Identifier = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => hasKtxIdentifier(prefix, fileSize, KTX2_IDENTIFIER);
