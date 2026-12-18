import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";

export const sha256File = async (
  path: string,
  signal?: AbortSignal,
): Promise<string> => {
  const hash = createHash("sha256");
  if (signal === undefined) await pipeline(createReadStream(path), hash);
  else await pipeline(createReadStream(path), hash, { signal });
  return hash.digest("hex");
};
