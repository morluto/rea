import { downloadFixture } from "../../lib/fixture-download.mjs";
import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import fixture from "./pipeline.json" with { type: "json" };

const args = process.argv.slice(2);
if (args.length > 1)
  throw new Error("Usage: npm run fixtures:harmony -- [DIRECTORY]");
const directory = resolve(
  args[0] ??
    fileURLToPath(
      new URL("../../../_reference/harmony-integration/", import.meta.url),
    ),
);
await mkdir(directory, { recursive: true });
await downloadFixture({
  url: fixture.url,
  path: join(directory, fixture.filename),
  sha256: fixture.sha256,
  bytes: fixture.bytes,
  timeoutMs: 300_000,
});
