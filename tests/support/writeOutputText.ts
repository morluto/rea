import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { SafeOutputTree } from "../../src/resources/SafeOutputTree.js";

export const writeOutputText = (
  tree: SafeOutputTree,
  path: string,
  content: string | Buffer,
) => {
  const bytes = Buffer.from(content);
  return tree.write(path, Readable.from([bytes]), {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.byteLength,
  });
};
