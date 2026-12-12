import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

import { readNormalizedText } from "./generated-file.mjs";
import { syncBundledPluginSkill } from "./plugin-skill-sync.mjs";

// Identity fields follow the shared plugin manifest checked for local Cursor
// publication (name, release version, repository, skill, and icon). The
// Marketplace checkout has no dist/, so the server is the pinned npm command
// instead of the bundled launcher.
const CURSOR_PLUGIN_MANIFEST = ".cursor-plugin/plugin.json";
const CURSOR_PLUGIN_MCP = "mcp.json";
const AUTHORED_SKILL_DIRECTORY = ".agents/skills/reverse-engineer-anything";
const CURSOR_PLUGIN_SKILLS = ".cursor-plugin/skills";
const CURSOR_PLUGIN_SKILL = "reverse-engineer-anything";
const CURSOR_PLUGIN_LOGO = "assets/rea-plugin.png";
const CURSOR_PLUGIN_REPOSITORY = "https://github.com/morluto/rea";
const GENERATE_COMMAND = "node scripts/generate-cursor-plugin-skill.mjs";
const INSTALL_LINK_MARKERS = ["install-mcp", "deeplink/mcp", "mcp-install"];

const cursorServerArgs = (version) => ["-y", `rea-agents@${version}`, "mcp"];

const skillFrontmatter = (content) => {
  if (!content.startsWith("---\n")) return null;
  const closing = content.indexOf("\n---\n", 4);
  if (closing === -1) return null;
  const fields = {};
  for (const line of content.slice(4, closing).split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key !== "" && fields[key] === undefined) fields[key] = value;
  }
  return fields;
};

const isNonemptyString = (value) => typeof value === "string" && value !== "";

/**
 * Structured differences between the Cursor plugin declaration and the
 * package version it must launch. Empty means the manifest, server pin,
 * logo, and skill frontmatter agree.
 */
export const cursorPluginBundleIssues = ({
  manifest,
  mcp,
  packageVersion,
  logoExists,
  skillNames,
  skillFrontmatter: frontmatter,
}) => {
  const issues = [];
  const add = (field) => issues.push({ field });
  if (manifest?.name !== "rea") add("name");
  if (manifest?.version !== packageVersion) add("version");
  if (!isNonemptyString(manifest?.description)) add("description");
  if (!isNonemptyString(manifest?.author?.name)) add("author.name");
  if (manifest?.repository !== CURSOR_PLUGIN_REPOSITORY) add("repository");
  if (!isNonemptyString(manifest?.license)) add("license");
  if (
    !Array.isArray(manifest?.keywords) ||
    manifest.keywords.length === 0 ||
    manifest.keywords.some((keyword) => typeof keyword !== "string")
  )
    add("keywords");
  if (manifest?.skills !== CURSOR_PLUGIN_SKILLS) add("skills");
  if (manifest?.logo !== CURSOR_PLUGIN_LOGO) add("logo");
  if (Object.hasOwn(manifest ?? {}, "mcpServers")) add("mcpServers");
  if (logoExists !== true) add("logo.file");
  const server = mcp?.mcpServers?.rea;
  if (
    server?.command !== "npx" ||
    JSON.stringify(server?.args) !==
      JSON.stringify(cursorServerArgs(packageVersion))
  )
    add("mcp.args");
  if (
    !Array.isArray(skillNames) ||
    skillNames.length !== 1 ||
    skillNames[0] !== CURSOR_PLUGIN_SKILL
  )
    add("skills.entries");
  if (frontmatter?.name !== CURSOR_PLUGIN_SKILL) add("skill.name");
  if (!isNonemptyString(frontmatter?.description)) add("skill.description");
  return issues;
};

/** Copy the authored skill into the Marketplace plugin tree, or fail when it drifted. */
export const syncCursorPluginSkill = async ({
  root = process.cwd(),
  check = false,
} = {}) =>
  syncBundledPluginSkill({
    root,
    sourceSkillPath: AUTHORED_SKILL_DIRECTORY,
    outputSkillPath: join(CURSOR_PLUGIN_SKILLS, CURSOR_PLUGIN_SKILL),
    pluginLabel: "Cursor",
    codePrefix: "cursor_plugin_skill",
    generateCommand: GENERATE_COMMAND,
    check,
  });

/** Read the committed plugin and report structured contract issues. */
export const inspectCursorPluginBundle = async (root) => {
  const readJson = async (relativePath) =>
    JSON.parse(await readFile(join(root, relativePath), "utf8"));
  const manifest = await readJson(CURSOR_PLUGIN_MANIFEST);
  const mcp = await readJson(CURSOR_PLUGIN_MCP);
  const packageJson = await readJson("package.json");
  const logoExists = await stat(join(root, CURSOR_PLUGIN_LOGO))
    .then((metadata) => metadata.isFile())
    .catch((cause) => {
      if (cause?.code === "ENOENT") return false;
      throw cause;
    });
  const skillDirectory = join(root, CURSOR_PLUGIN_SKILLS);
  const skillNames = await readdir(skillDirectory);
  const skillContent = await readNormalizedText(
    join(skillDirectory, CURSOR_PLUGIN_SKILL, "SKILL.md"),
  );
  return {
    manifest,
    mcp,
    packageVersion: packageJson.version,
    issues: cursorPluginBundleIssues({
      manifest,
      mcp,
      packageVersion: packageJson.version,
      logoExists,
      skillNames,
      skillFrontmatter: skillFrontmatter(skillContent),
    }),
  };
};

/** MCP-only install links omit the skill, so Marketplace docs must not carry them. */
export const cursorMarketplaceInstallLinkIssues = (documents) =>
  documents.flatMap(({ path, text }) =>
    INSTALL_LINK_MARKERS.filter((marker) => text.includes(marker)).map(
      (marker) => ({ path, marker }),
    ),
  );
