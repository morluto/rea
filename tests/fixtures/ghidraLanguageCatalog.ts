import { createHash } from "node:crypto";

import type { GhidraCatalogLanguage } from "../../src/ghidra/GhidraLanguageCatalog.js";

export const catalogLanguage = (
  id: string,
  ldefsPath: string,
  bytes: Uint8Array | string,
  compilers: GhidraCatalogLanguage["compilers"] = [],
): GhidraCatalogLanguage => ({
  id,
  size: null,
  slaFile: null,
  processorSpec: null,
  compilers,
  ldefsPath,
  ldefsSha256: createHash("sha256").update(bytes).digest("hex"),
});
