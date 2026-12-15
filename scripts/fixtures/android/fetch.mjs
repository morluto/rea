import { downloadFixture } from "../../lib/fixture-download.mjs";
import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JADX_RELEASE } from "../../../src/android/JadxRelease.ts";
import fixture from "./apidemos.json" with { type: "json" };

const args = process.argv.slice(2);
if (args.length > 1)
  throw new Error("Usage: npm run fixtures:android -- [DIRECTORY]");
const directory = resolve(
  args[0] ??
    fileURLToPath(
      new URL("../../../_reference/apk-integration/", import.meta.url),
    ),
);
await mkdir(directory, { recursive: true });
for (const item of [
  {
    url: JADX_RELEASE.url,
    sha256: JADX_RELEASE.sha256,
    filename: `jadx-headless-mcp-${JADX_RELEASE.version}-all.jar`,
  },
  fixture,
])
  await downloadFixture({
    url: item.url,
    path: join(directory, item.filename),
    sha256: item.sha256,
    timeoutMs: 120_000,
  });
