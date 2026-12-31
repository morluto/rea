import { mkdir, writeFile } from "node:fs/promises";
import { zstdCompressSync } from "node:zlib";

import { tsImport } from "tsx/esm/api";

import { completeDetailCommands } from "../lib/complete-evidence.mjs";

const { canonicalSchemas } = await tsImport(
  new URL("../../tests/fixtures/canonicalSchemaSource.ts", import.meta.url)
    .href,
  import.meta.url,
);

await mkdir(".cache", { recursive: true });
const data = {
  cliDetailCommands: await completeDetailCommands(),
  schemas: [...canonicalSchemas()],
};
await writeFile(
  ".cache/ci-fast-test-data.json.zst",
  zstdCompressSync(JSON.stringify(data)),
);
