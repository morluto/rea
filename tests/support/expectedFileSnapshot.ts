import { createHash } from "node:crypto";

export const expectedFileSnapshot = (
  path: string,
  bytes: Uint8Array | string,
) => ({
  path,
  bytes: Buffer.byteLength(bytes),
  sha256: createHash("sha256").update(bytes).digest("hex"),
});
