import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkOnly, ensureGeneratedFile } from "./lib/generated-file.mjs";
import {
  createProductCatalog,
  serializeProductCatalog,
} from "./lib/product-catalog.mjs";

const check = checkOnly("product catalog");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const catalog = await createProductCatalog(root);
const path = join(root, "docs/public/product-catalog.json");
if (!check) await mkdir(dirname(path), { recursive: true });
await ensureGeneratedFile({
  path,
  source: await serializeProductCatalog(catalog),
  check,
  generateCommand: "npm run docs:generate",
});
