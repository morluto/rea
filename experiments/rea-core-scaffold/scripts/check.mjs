import { readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const files = ["bin/rea.mjs"];
for (const folder of ["src", "src/mcp", "src/providers", "scripts", "workbench", "samples/website"]) {
  for (const entry of await readdir(path.join(root, folder), { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".mjs")) files.push(path.join(folder, entry.name));
  }
}
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { cwd: root, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
