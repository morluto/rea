import { cpSync } from "node:fs";
import { copyFile, cp, mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repositoryDist = fileURLToPath(new URL("../../dist", import.meta.url));

export const prepareWindowsNativeInspectionWorkspace = async ({
  root,
  artifact,
  workspace,
}) => {
  const source = join(root, "dist");
  const destination = join(workspace, "dist");
  if (source === repositoryDist)
    cpSync(repositoryDist, destination, { recursive: true });
  else await cp(source, destination, { recursive: true });
  await writeFile(join(workspace, "package.json"), '{"type":"module"}');
  await symlink(
    resolve(root, "node_modules"),
    join(workspace, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const native = join(workspace, "native", "windows", "build");
  await mkdir(native, { recursive: true });
  for (const name of ["manifest.json", "rea-windows-x64.node"])
    await copyFile(join(artifact, name), join(native, name));
  return pathToFileURL(
    join(workspace, "dist", "windows", "WindowsNativeLoader.js"),
  ).href;
};
