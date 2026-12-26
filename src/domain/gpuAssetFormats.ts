import { matchesMagic, readUint32At } from "./binaryContainer.js";

export const DDS_MAGIC = Buffer.from("DDS ", "latin1");
export const GLB_MAGIC = Buffer.from("glTF", "latin1");
export const KTX1_IDENTIFIER = Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);
export const KTX2_IDENTIFIER = Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const hasDdsHeader = (prefix: Uint8Array): boolean =>
  matchesMagic(prefix, DDS_MAGIC) &&
  (prefix.length < 8 || readUint32At(prefix, 4, true) === 124);

const endsInsideMagic = (
  prefix: Uint8Array,
  fileSize: number,
  magic: Uint8Array,
): boolean =>
  prefix.length > 0 &&
  prefix.length === fileSize &&
  prefix.length < magic.length &&
  prefix.every((byte, index) => byte === magic[index]);

export const endsInsideDdsMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => endsInsideMagic(prefix, fileSize, DDS_MAGIC);

export const hasGlbHeader = (prefix: Uint8Array): boolean =>
  prefix.length >= GLB_MAGIC.length &&
  matchesMagic(prefix, GLB_MAGIC) &&
  (prefix.length < 8 || readUint32At(prefix, 4, true) === 2);

export const endsInsideGlbMagic = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => endsInsideMagic(prefix, fileSize, GLB_MAGIC);

const KTX_IDENTIFIER_VERSION_BYTES = 6;

const hasKtxIdentifier = (
  prefix: Uint8Array,
  fileSize: number,
  identifier: Uint8Array,
): boolean =>
  matchesMagic(prefix, identifier) ||
  (fileSize >= KTX_IDENTIFIER_VERSION_BYTES &&
    fileSize < identifier.length &&
    prefix.length === fileSize &&
    prefix.every((byte, index) => byte === identifier[index]));

export const hasKtx1Identifier = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => hasKtxIdentifier(prefix, fileSize, KTX1_IDENTIFIER);

export const hasKtx2Identifier = (
  prefix: Uint8Array,
  fileSize: number,
): boolean => hasKtxIdentifier(prefix, fileSize, KTX2_IDENTIFIER);
