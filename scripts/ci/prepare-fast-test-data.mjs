import { mkdir, writeFile } from "node:fs/promises";

import { tsImport } from "tsx/esm/api";

import { completeDetailCommands } from "../lib/complete-evidence.mjs";

const { canonicalSchemas } = await tsImport(
  new URL("../../tests/fixtures/canonicalSchemaSource.ts", import.meta.url)
    .href,
  import.meta.url,
);

await mkdir(".cache", { recursive: true });
await writeFile(
  ".cache/ci-fast-test-data.json",
  JSON.stringify({
    cliDetailCommands: await completeDetailCommands(),
    schemas: [...canonicalSchemas()],
  }),
);
