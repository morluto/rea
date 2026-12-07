import { mkdir, readdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import { ensureGeneratedFile, readNormalizedText } from "./generated-file.mjs";

const skillError = (code, detail) => {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
};

/** Collect normalized POSIX relative file paths within a skill directory. */
export async function collectRelativeFilePaths(
  directory,
  codePrefix = "plugin_skill",
  prefix = "",
) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (cause) {
    if (cause?.code === "ENOENT") return null;
    throw cause;
  }

  entries.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  const paths = [];
  for (const entry of entries) {
    const relativePath = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      paths.push(
        ...(await collectRelativeFilePaths(
          join(directory, entry.name),
          codePrefix,
          relativePath,
        )),
      );
    } else if (entry.isFile()) {
      paths.push(relativePath);
    } else {
      throw skillError(
        `${codePrefix}_inventory`,
        `Skill bundle requires regular files or directories: ${relativePath}`,
      );
    }
  }
  return paths;
}

/**
 * Copy an authored skill into a plugin bundle tree, or fail when drifted.
 * Uses LF-normalized reads and `ensureGeneratedFile` for cross-OS determinism.
 */
export async function syncBundledPluginSkill({
  root = process.cwd(),
  sourceSkillPath,
  outputSkillPath,
  pluginLabel,
  codePrefix,
  generateCommand,
  check = false,
}) {
  const sourceRoot = join(root, sourceSkillPath);
  const outputRoot = join(root, outputSkillPath);
  const sourcePaths = await collectRelativeFilePaths(sourceRoot, codePrefix);
  if (sourcePaths === null) {
    throw skillError(
      `${codePrefix}_inventory`,
      `Authored skill is missing: ${sourceSkillPath}`,
    );
  }

  if (!check) await rm(outputRoot, { recursive: true, force: true });
  for (const relativePath of sourcePaths) {
    const source = await readNormalizedText(join(sourceRoot, relativePath));
    if (!check) {
      await mkdir(dirname(join(outputRoot, relativePath)), { recursive: true });
    }
    try {
      await ensureGeneratedFile({
        path: join(outputRoot, relativePath),
        source,
        check,
        generateCommand,
      });
    } catch (cause) {
      throw skillError(
        `${codePrefix}_stale`,
        cause instanceof Error ? cause.message : String(cause),
      );
    }
  }

  const outputPaths = await collectRelativeFilePaths(outputRoot, codePrefix);
  if (
    outputPaths === null ||
    JSON.stringify(outputPaths) !== JSON.stringify(sourcePaths)
  ) {
    throw skillError(
      `${codePrefix}_inventory`,
      `${pluginLabel} plugin skill inventory drifted; run ${generateCommand}`,
    );
  }
}

/** Standard CLI entrypoint for plugin skill sync scripts. */
export async function runSkillSyncCli({ argv = process.argv.slice(2), sync }) {
  const check = argv.includes("--check");
  if (argv.some((argument) => argument !== "--check")) {
    throw new Error(
      `Unsupported argument(s): ${argv.filter((argument) => argument !== "--check").join(" ")}`,
    );
  }
  await sync({ root: process.cwd(), check });
}
