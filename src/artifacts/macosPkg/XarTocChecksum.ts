import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";

import { MACOS_PKG_FORMAT } from "../../domain/macosPkgFormat.js";
import { readArtifactFileBytes } from "../ArtifactFileRange.js";
import type { XarToc } from "./XarToc.js";

const DIGEST_BYTES: ReadonlyMap<string, number> = new Map([
  ["md5", 16],
  ["sha1", 20],
  ["sha256", 32],
  ["sha512", 64],
]);

export const xarTocChecksumFailure = async ({
  handle,
  fileSize,
  heapOffset,
  compressedToc,
  checksum,
  signal,
}: {
  readonly handle: Pick<FileHandle, "read">;
  readonly fileSize: number;
  readonly heapOffset: number;
  readonly compressedToc: Uint8Array;
  readonly checksum: XarToc["checksum"];
  readonly signal: AbortSignal | undefined;
}): Promise<string | undefined> => {
  if (checksum === null) return undefined;
  if (checksum.state === "invalid_extent")
    return "The XAR TOC checksum could not be checked because its heap offset or size is missing or invalid.";
  const { algorithm, offset, size } = checksum;
  if (
    DIGEST_BYTES.get(algorithm) !== size ||
    offset > fileSize - heapOffset - size
  )
    return `The XAR TOC checksum could not be checked: it declares style ${JSON.stringify(algorithm)} with ${String(size)} bytes at heap offset ${String(offset)}.`;
  const stored = await readArtifactFileBytes(
    MACOS_PKG_FORMAT,
    handle,
    heapOffset + offset,
    size,
    fileSize,
    signal,
  );
  const computed = createHash(algorithm).update(compressedToc).digest();
  return stored.equals(computed)
    ? undefined
    : `The stored XAR TOC ${algorithm} checksum ${stored.toString("hex")} does not match the computed ${computed.toString("hex")}; the table of contents may be damaged or altered.`;
};
