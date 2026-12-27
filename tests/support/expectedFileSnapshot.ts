import { sha256 } from "./sha256.js";

export const expectedFileSnapshot = (
  path: string,
  bytes: Uint8Array | string,
) => ({
  path,
  bytes: Buffer.byteLength(bytes),
  sha256: sha256(bytes),
});
