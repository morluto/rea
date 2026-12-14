import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";

/** Git LFS pointer files occupy fewer than 1024 bytes. */
const POINTER_LIMIT = 1024;
const MAX_INT64 = "9223372036854775807";
const VERSIONS = new Set([
  "version https://git-lfs.github.com/spec/v1",
  "version https://hawser.github.com/spec/v1",
  "version http://git-media.io/v/2",
]);
const OID = /^oid (sha256:[0-9a-f]{64})$/u;
const SIZE = /^size (0|[1-9][0-9]{0,18})$/u;
const EXTENSION = /^ext-(0|[1-9][0-9]{0,18})-[a-z0-9.-]+ sha256:[0-9a-f]{64}$/u;

const fitsInt64 = (value: string): boolean =>
  value.length < MAX_INT64.length || value <= MAX_INT64;

interface GitLfsPointer {
  readonly oid: string;
  /** Decimal text preserves the exact byte count beyond JSON's safe integers. */
  readonly sizeBytes: string;
}

/** Recognize an entire v1 pointer. The caller may supply a larger file prefix. */
export const parseGitLfsPointer = (
  prefix: Uint8Array,
  fileSize: number,
): GitLfsPointer | undefined => {
  if (fileSize === 0 || fileSize >= POINTER_LIMIT || prefix.length < fileSize)
    return undefined;
  const text = decodeUtf8PreservingBomOrNull(prefix.subarray(0, fileSize));
  if (text === null || !text.endsWith("\n")) return undefined;
  const lines = text.slice(0, -1).split("\n");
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
    if (
      priority === undefined ||
      !fitsInt64(priority) ||
      priorities.has(priority)
    )
      return undefined;
    priorities.add(priority);
  }
  return { oid, sizeBytes };
};
