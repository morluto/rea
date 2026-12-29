import { mkdir, writeFile } from "node:fs/promises";

import { canonicalSchemas } from "../../tests/fixtures/canonicalSchemaSource.ts";
import { completeDetailCommands } from "../lib/complete-evidence.mjs";

await mkdir(".cache", { recursive: true });
await writeFile(
  ".cache/ci-fast-test-data.json",
  JSON.stringify({
    cliDetailCommands: await completeDetailCommands(),
    schemas: [...canonicalSchemas()],
  }),
);
