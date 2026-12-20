import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

export async function readFakeCommandNotes(directory: string, name: string) {
  const path = join(directory, name);
  try {
    await access(path);
  } catch {
    return [];
  }
  return (await readFile(path, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as unknown);
}
