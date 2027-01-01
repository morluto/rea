import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

const POINTER_LIMIT = 1024;
const VERSION_PREFIX = Buffer.from("version ");
const MAX_INT64 = "9223372036854775807";
const VERSIONS = new Set([
  "version https://git-lfs.github.com/spec/v1",
  "version https://hawser.github.com/spec/v1",
  "version http://git-media.io/v/2",
]);
const OID = /^oid (sha256:[0-9a-f]{64})$/u;
const SIZE = /^size (0|[1-9][0-9]{0,18})$/u;
const EXTENSION = /^ext-([0-9])-\w[^ \r\n]* sha256:[0-9a-f]{64}$/u;

const fitsInt64 = (value: string): boolean =>
  value.length < MAX_INT64.length || value <= MAX_INT64;

interface GitLfsPointer {
  readonly oid: string;
  readonly sizeBytes: string;
}

export const couldBeGitLfsPointer = (
  prefix: Uint8Array,
  fileSize: number,
): boolean =>
  fileSize < POINTER_LIMIT &&
  fileSize >= VERSION_PREFIX.length &&
  (VERSION_PREFIX.every((byte, index) => prefix[index] === byte) ||
    prefix[0] === 0x0a ||
    (prefix[0] === 0x0d && prefix[1] === 0x0a));

export const parseGitLfsPointer = (
  prefix: Uint8Array,
  fileSize: number,
): GitLfsPointer | undefined => {
  if (prefix.length < fileSize || !couldBeGitLfsPointer(prefix, fileSize))
    return undefined;
  const text = decodeUtf8PreservingBomOrNull(prefix.subarray(0, fileSize));
  if (text === null || !text.endsWith("\n")) return undefined;
  const lines = text.split(/\r?\n/u).filter((line) => line.length > 0);
  const oid = OID.exec(lines.at(-2) ?? "")?.[1];
  const sizeBytes = SIZE.exec(lines.at(-1) ?? "")?.[1];
  if (
    lines.length < 3 ||
    !VERSIONS.has(lines[0]!) ||
    oid === undefined ||
    sizeBytes === undefined ||
    !fitsInt64(sizeBytes)
  )
    return undefined;

  const priorities = new Set<string>();
  for (const line of lines.slice(1, -2)) {
    const priority = EXTENSION.exec(line)?.[1];
    if (priority === undefined || priorities.has(priority)) return undefined;
    priorities.add(priority);
  }
  return { oid, sizeBytes };
};
