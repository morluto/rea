import { createHash } from "node:crypto";

export const nodeSha2Hash = (algorithm: "sha256" | "sha512") => {
  const hash = createHash(algorithm);
  return {
    update: (data: Uint8Array): void => {
      hash.update(data);
    },
    digest: () => new Uint8Array(hash.digest()),
  };
};
