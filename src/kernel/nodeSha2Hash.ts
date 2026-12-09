import { createHash } from "node:crypto";

/** An incremental Node SHA-2 digest with a plain Uint8Array result. */
export const nodeSha2Hash = (algorithm: "sha256" | "sha512") => {
  const hash = createHash(algorithm);
  return {
    update: (data: Uint8Array): void => {
      hash.update(data);
    },
    digest: () => new Uint8Array(hash.digest()),
  };
};
