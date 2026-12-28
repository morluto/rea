import { mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  checkOnly,
  ensureGeneratedFile,
  readNormalizedText,
  regularFilePaths,
} from "./lib/generated-file.mjs";
import {
  pinPackagedSkill,
  verifySkillToolCount,
} from "./lib/packaged-skill.mjs";
import { importVerifierSource } from "./lib/verifier-source-loader.mjs";

/** @param {{ check: boolean }} options */
export async function syncSkillMetadata({ check }) {
  const { addSkillManifestToolCount } = await importVerifierSource(
    new URL("../src/domain/skillManifest.ts", import.meta.url).href,
    import.meta.url,
  );

  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const sourceRoot = join(root, ".agents/skills/reverse-engineer-anything");
  const outputRoot = join(root, "skills/reverse-engineer-anything");
  const current = await readNormalizedText(join(sourceRoot, "SKILL.md"));
  const cacheBust = String(Date.now());
  const { loadDefaultCatalogIdentity } = await import(
    `${pathToFileURL(join(root, "dist/contracts/catalog/defaultCatalogIdentity.js")).href}?${cacheBust}`
  );
  const { PRODUCT_IDENTITY } = await import(
    `${pathToFileURL(join(root, "dist/identity.js")).href}?${cacheBust}`
  );
  const latestSpecifier = PRODUCT_IDENTITY.packageSpecifier;
  const pinnedSpecifier = PRODUCT_IDENTITY.registrationPackageSpecifier;
  const toolCount = (await loadDefaultCatalogIdentity()).counts.mcp_tools;
  const generated = addSkillManifestToolCount(current, toolCount);
  if (!generated.ok) throw generated.error;
  const source = pinPackagedSkill(
    generated.value,
    latestSpecifier,
    pinnedSpecifier,
  );
  const invalidSkillEntry = (path) =>
    `Skill bundle requires regular files or directories: ${path}`;
  const paths = await regularFilePaths(sourceRoot, invalidSkillEntry);
  if (!check) await rm(outputRoot, { recursive: true, force: true });
  for (const relativePath of paths) {
    const path = join(outputRoot, relativePath);
    if (!check) await mkdir(dirname(path), { recursive: true });
    await ensureGeneratedFile({
      path,
      source:
        relativePath === "SKILL.md"
          ? source
          : await readNormalizedText(join(sourceRoot, relativePath)),
      check,
      generateCommand: "npm run docs:generate",
    });
  }
  if (
    check &&
    JSON.stringify(await regularFilePaths(outputRoot, invalidSkillEntry)) !==
      JSON.stringify(paths)
  )
    throw new Error(
      "Generated skill file inventory drifted; run npm run docs:generate",
    );
  if (check) await verifySkillToolCount(toolCount);
}

if (import.meta.main)
  await syncSkillMetadata({ check: checkOnly("skill metadata") });
