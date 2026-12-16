import { gunzipSync, gzipSync, inflateRawSync, type Zlib } from "node:zlib";

import { err, ok, type Result } from "../result.js";
import { detectStateFormat, type DesktopStateFormat } from "./stateFormats.js";
import {
  DESKTOP_VIEW_DEFAULTS,
  desktopViewByteDisplay,
  type DesktopViewPolicy,
} from "./desktopViewPolicy.js";

/** RFC 1952's operating system byte for an unknown one, so a recompressed file is the same whichever host made it. */
const UNKNOWN_OS = 0xff;
/** RFC 1952's header flags for a header CRC, an extra field, a file name and a comment. */
const FHCRC = 0x02;
const FEXTRA = 0x04;
const FNAME = 0x08;
const FCOMMENT = 0x10;
const NOT_READ_INSIDE: Partial<Record<DesktopStateFormat, string>> = {
  sqlite: "a SQLite database",
  dconf: "a dconf database",
};

export type StateCompression = "gzip";

export const UNREADABLE_GZIP = "not a readable gzip stream";

export const isGzip = (bytes: Uint8Array): boolean =>
  bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 0x08;

export const gunzipWithConsumedBytes = (
  bytes: Uint8Array,
  limit: number,
): Result<
  { readonly bytes: Buffer; readonly consumedBytes: number },
  "too_large" | "unreadable"
> => {
  try {
    const output = gunzipSync(bytes, {
      maxOutputLength: limit,
      info: true,
    }) as unknown as { readonly buffer: Buffer; readonly engine: Zlib };
    return ok({
      bytes: output.buffer,
      consumedBytes: output.engine.bytesWritten,
    });
  } catch (error: unknown) {
    return err(
      (error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE"
        ? "too_large"
        : "unreadable",
    );
  }
};

export const gunzip = (
  bytes: Uint8Array,
  limit: number,
): Result<Buffer, "too_large" | "unreadable"> => {
  const output = gunzipWithConsumedBytes(bytes, limit);
  return output.ok ? ok(output.value.bytes) : output;
};

const pastZero = (bytes: Uint8Array, start: number): number => {
  const zero = bytes.indexOf(0, start);
  return zero === -1 ? bytes.length : zero + 1;
};

export const hasExtraField = (bytes: Uint8Array): boolean => {
  for (let start = 0; isGzip(bytes.subarray(start));) {
    const flags = bytes[start + 3] ?? 0;
    if ((flags & FEXTRA) !== 0) return true;
    let data = start + 10;
    if ((flags & FNAME) !== 0) data = pastZero(bytes, data);
    if ((flags & FCOMMENT) !== 0) data = pastZero(bytes, data);
    if ((flags & FHCRC) !== 0) data += 2;
    const { engine } = inflateRawSync(bytes.subarray(data), {
      info: true,
    }) as unknown as { readonly engine: Zlib };
    start = data + engine.bytesWritten + 8;
  }
  return false;
};

const readLimit = (
  size: number,
  policy: DesktopViewPolicy = DESKTOP_VIEW_DEFAULTS,
): number => Math.min(policy.zip_entry_bytes, policy.zip_ratio * size);

const gzipAt = (bytes: Uint8Array, level: number): Buffer => {
  const compressed = gzipSync(bytes, { level });
  compressed[9] = UNKNOWN_OS;
  return compressed;
};

export const gzipDeterministic = (document: Uint8Array): Buffer => {
  const deflated = gzipAt(document, 1);
  return document.length > readLimit(deflated.length) &&
    document.length <= DESKTOP_VIEW_DEFAULTS.zip_entry_bytes
    ? gzipAt(document, 0)
    : deflated;
};

export type StateDocument =
  | {
      readonly format: DesktopStateFormat;
      readonly bytes: Uint8Array;
      readonly compression?: StateCompression;
    }
  | {
      readonly format: DesktopStateFormat | null;
      readonly compression: StateCompression;
      readonly error: string;
    };

const tooLarge = (size: number, policy: DesktopViewPolicy): string =>
  policy.zip_ratio * size < policy.zip_entry_bytes
    ? `expands more than ${String(policy.zip_ratio)} times, so it is not read`
    : `larger than the ${desktopViewByteDisplay(policy.zip_entry_bytes)} a compressed document's view reads`;

export const openStateDocument = (
  path: string,
  bytes: Uint8Array,
  policy: DesktopViewPolicy = DESKTOP_VIEW_DEFAULTS,
): StateDocument => {
  if (!isGzip(bytes))
    return { format: detectStateFormat(path, bytes, policy), bytes };
  const inner = gunzip(bytes, readLimit(bytes.length, policy));
  if (!inner.ok)
    return {
      format: null,
      compression: "gzip",
      error:
        inner.error === "too_large"
          ? tooLarge(bytes.length, policy)
          : UNREADABLE_GZIP,
    };
  const format = detectStateFormat(path, inner.value, policy);
  const inside = NOT_READ_INSIDE[format];
  return inside === undefined
    ? { format, bytes: inner.value, compression: "gzip" }
    : {
        format,
        compression: "gzip",
        error: `${inside} inside a gzip file is not read`,
      };
};

export const compressionOf = (
  document: StateDocument,
): { readonly compression?: StateCompression } =>
  document.compression === undefined
    ? {}
    : { compression: document.compression };
