import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Install the runner Node and portable scripts in an owned test workspace. */
export async function prepareLauncherProbe(root: string, source: string) {
  await mkdir(join(root, "runtime"));
  await mkdir(join(root, "app/scripts"), { recursive: true });
  await copyFile(process.execPath, join(root, "runtime/node.exe"));
  await copyFile("scripts/lib/portable-launcher.ps1", join(root, "rea.ps1"));
  await copyFile(
    "scripts/lib/portable-node-bootstrap.mjs",
    join(root, "runtime/launch.mjs"),
  );
  await writeFile(join(root, "app/scripts/rea.mjs"), source, "utf8");
}
