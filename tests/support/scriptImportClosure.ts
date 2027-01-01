import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readImportClosureSpecifiers } from "../../scripts/lib/import-specifiers.mjs";
import { packageImportTarget } from "../../scripts/lib/module-boundaries.mjs";
import { typeScriptSourcePath } from "../../scripts/lib/verifier-source-loader.mjs";

const REPOSITORY = fileURLToPath(new URL("../../", import.meta.url));

const PARSED = /\.(?:[cm]?js|[cm]?ts)$/u;

const NOT_SOURCE = /^(?:(?:dist|node_modules)\/|package\.json$)/u;

const repositoryFile = (root: string, path: string): string => {
  const selected = relative(root, path);
  if (
    selected === "" ||
    selected === ".." ||
    selected.startsWith(`..${sep}`) ||
    isAbsolute(selected)
  )
    throw new Error(`Import target ${path} is outside ${root}`);
  return selected.split(sep).join("/");
};

const loadTarget = (
  root: string,
  importer: URL,
  specifier: string,
): string | undefined => {
  if (specifier.startsWith("#")) return packageImportTarget(root, specifier);
  if (specifier.startsWith("file:")) return fileURLToPath(specifier);
  if (isAbsolute(specifier)) return resolve(specifier);
  if (specifier.startsWith("./") || specifier.startsWith("../"))
    return fileURLToPath(new URL(specifier, importer));
  return undefined;
};

const loadedFile = (root: string, target: string, importer: string): string => {
  const path = resolve(root, target);
  const file = repositoryFile(root, path);
  if (existsSync(path)) return file;
  const source = typeScriptSourcePath(path);
  if (source !== undefined && existsSync(source))
    return repositoryFile(root, source);
  throw new Error(`${importer} imports ${target}, which does not exist`);
};

export const scriptImportClosure = async (
  entries: readonly string[],
  root = REPOSITORY,
): Promise<readonly string[]> => {
  const visited = new Set<string>();
  const pending = [...entries];
  for (let file = pending.shift(); file !== undefined; file = pending.shift()) {
    if (visited.has(file)) continue;
    visited.add(file);
    if (!PARSED.test(file)) continue;
    const source = await readFile(join(root, file), "utf8");
    const importer = pathToFileURL(join(root, file));
    const { imports, verifierSources } = readImportClosureSpecifiers(source);
    const targets = [
      ...imports
        .filter(({ typeOnly }) => !typeOnly)
        .map(({ specifier }) => loadTarget(root, importer, specifier)),
      ...verifierSources.map(({ specifier }) =>
        fileURLToPath(new URL(specifier, importer)),
      ),
    ]
      .filter((target): target is string => target !== undefined)
      .map((target) => repositoryFile(root, target));
    for (const target of targets)
      if (!NOT_SOURCE.test(target))
        pending.push(loadedFile(root, target, file));
  }
  return [...visited];
};

export const releaseVerifierSources = (
  entries: readonly string[],
): Promise<readonly string[]> =>
  scriptImportClosure([
    "scripts/prepare.mjs",
    "scripts/verify-release-artifact.mjs",
    "scripts/verify-published-package.mjs",
    "bridge/process/ProcessRunTokenReader.swift",
    "bridge/process/ProcessRunTokenReaderMain.swift",
    ...entries,
  ]);

export const copyScriptsWithImports = async (
  entries: readonly string[],
  destination: string,
  root = REPOSITORY,
): Promise<readonly string[]> => {
  const files = await scriptImportClosure(entries, root);
  for (const file of files) {
    await mkdir(dirname(join(destination, file)), { recursive: true });
    await copyFile(join(root, file), join(destination, file));
  }
  return files;
};
