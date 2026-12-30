import { sha256 } from "../support/sha256.js";

export const fixtureArtifact = (path: string, bytes: Uint8Array) => ({
  path,
  sha256: sha256(bytes),
  bytes: bytes.length,
});
