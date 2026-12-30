import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const historyDirectory = join(process.cwd(), ".cache/ci-test-history");

export async function writeTestHistory(directory, files) {
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "test-results.json"),
    JSON.stringify({ version: 1, success: true, files }),
  );
}
