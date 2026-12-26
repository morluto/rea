import { createHash } from "node:crypto";

import type { AndroidBootParse } from "./AndroidBootImageFormat.js";

const READ_CHUNK_BYTES = 1024 * 1024;
const SHA1_HEX_LENGTH = 40;

const DIGESTED_ROLES = [
  { role: "kernel", sinceVersion: 0 },
  { role: "ramdisk", sinceVersion: 0 },
  { role: "second", sinceVersion: 0 },
  { role: "recovery-dtbo", sinceVersion: 1 },
  { role: "dtb", sinceVersion: 2 },
] as const;

export const androidBootDigestLimitations = async (
  header: Pick<
    AndroidBootParse,
    "headerDigestHex" | "headerVersion" | "components"
  >,
  read: (offset: number, length: number) => Promise<Buffer>,
): Promise<readonly string[]> => {
  const stored = header.headerDigestHex;
  if (stored === null || /^0+$/u.test(stored)) return [];
  const algorithm = /^0+$/u.test(stored.slice(SHA1_HEX_LENGTH))
    ? "sha1"
    : "sha256";
  const hash = createHash(algorithm);
  for (const { role, sinceVersion } of DIGESTED_ROLES) {
    if (header.headerVersion < sinceVersion) continue;
    const component = header.components.find((plan) => plan.role === role);
    const size = component?.size ?? 0;
    for (let done = 0; done < size; done += READ_CHUNK_BYTES)
      hash.update(
        await read(
          (component?.offset ?? 0) + done,
          Math.min(READ_CHUNK_BYTES, size - done),
        ),
      );
    const sizeField = Buffer.alloc(4);
    sizeField.writeUInt32LE(size);
    hash.update(sizeField);
  }
  const computed = hash.digest("hex");
  const declared = stored.slice(0, computed.length);
  return computed === declared
    ? []
    : [
        `The stored Android boot header digest ${declared} does not match the ${algorithm} digest ${computed} computed from the image components; a component or the digest may be damaged or altered.`,
      ];
};
