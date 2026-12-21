import { isUtf8 } from "node:buffer";

import { hasBinaryPlistSignature } from "../../domain/apple/appleArchiveFormat.js";
import { decodeBinaryPlistText } from "../../domain/apple/binaryPlistMaterializer.js";
import { InternalInvariantError } from "../../domain/internalInvariant.js";
import { byteOrderMarkEncoding } from "../../domain/textByteOrderMark.js";

const RELEASE_EXPOSURE_PLIST_DECODE_BYTES = 16 * 1024 * 1024;
const MEMBER_ENCODING_HEADER_BYTES = 512;
const WIDE_TEXT_NUL_DIVISOR = 8;

export interface MemberText {
  readonly text: string;
  readonly complete: boolean;
}

const decodeBinaryPlistMember = (bytes: Buffer): MemberText => {
  try {
    const decoded = decodeBinaryPlistText(
      bytes,
      RELEASE_EXPOSURE_PLIST_DECODE_BYTES,
    );
    return decoded.complete
      ? decoded
      : { text: `${decoded.text}\n${bytes.toString("utf8")}`, complete: false };
  } catch (cause: unknown) {
    if (cause instanceof InternalInvariantError) throw cause;
    return { text: bytes.toString("utf8"), complete: false };
  }
};

export const declaresTextEncoding = (bytes: Buffer): boolean =>
  byteOrderMarkEncoding(bytes) !== null || hasBinaryPlistSignature(bytes);

const cachedTextDecoders = new Map<string, TextDecoder>();
export const getCachedTextDecoder = (
  encoding: string,
  fatal: boolean,
): TextDecoder => {
  const key = `${encoding}:${fatal ? "1" : "0"}`;
  let decoder = cachedTextDecoders.get(key);
  if (decoder === undefined) {
    decoder = new TextDecoder(encoding, { fatal });
    cachedTextDecoders.set(key, decoder);
  }
  return decoder;
};

export const decodeDeclaredText = (
  bytes: Buffer,
  encoding: string,
): MemberText => {
  try {
    return {
      text: getCachedTextDecoder(encoding, true).decode(bytes),
      complete: true,
    };
  } catch (cause: unknown) {
    if (!(cause instanceof TypeError)) throw cause;
    return {
      text: getCachedTextDecoder(encoding, false).decode(bytes),
      complete: false,
    };
  }
};

export const hasNonUtf8Nul = (bytes: Buffer): boolean => {
  const len = Math.min(bytes.length, MEMBER_ENCODING_HEADER_BYTES);
  let nuls = 0;
  for (let i = 0; i < len; i += 1) {
    if (bytes[i] === 0) {
      nuls += 1;
      if (nuls * WIDE_TEXT_NUL_DIVISOR >= len) return true;
    }
  }
  return nuls > 0 && !isUtf8(bytes);
};

export const decodeMemberText = (bytes: Buffer): MemberText | null => {
  const encoding = byteOrderMarkEncoding(bytes);
  if (encoding === "utf-32") return null;
  if (encoding !== null) return decodeDeclaredText(bytes, encoding);
  if (hasBinaryPlistSignature(bytes)) return decodeBinaryPlistMember(bytes);
  if (hasNonUtf8Nul(bytes)) return null;
  return { text: bytes.toString("utf8"), complete: isUtf8(bytes) };
};
