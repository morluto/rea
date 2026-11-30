import { mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { ensureGeneratedFile } from "./generated-file.mjs";

// Identity fields follow the shared plugin manifest checked for local Cursor
// publication (name, release version, repository, skill, and icon). The
// Marketplace checkout has no dist/, so the server is the pinned npm command
// instead of the bundled launcher.
const CURSOR_PLUGIN_MANIFEST = ".cursor-plugin/plugin.json";
const CURSOR_PLUGIN_MCP = "mcp.json";
const CURSOR_PLUGIN_SKILLS = ".cursor-plugin/skills";
const CURSOR_PLUGIN_SKILL = "reverse-engineer-anything";
const CURSOR_PLUGIN_LOGO = "assets/rea-plugin.png";
const CURSOR_PLUGIN_REPOSITORY = "https://github.com/morluto/rea";
const GENERATE_COMMAND = "node scripts/generate-cursor-plugin-skill.mjs";
const INSTALL_LINK_MARKERS = ["install-mcp", "deeplink/mcp", "mcp-install"];

const failure = (code, detail) => {
  const error = new Error(`${code}: ${detail}`);
  error.code = code;
  return error;
};

const cursorServerArgs = (version) => ["-y", `rea-agents@${version}`, "mcp"];

export const hasPinnedCursorSkillFallback = (skill, packageName, version) => {
  const packagePattern = RegExp.escape(packageName);
  const token = "[^\\s`\"';&|()<>]*";
  const command = new RegExp(
    `\\bnpx[ \\t]+(?:-y|--yes)[ \\t]+${packagePattern}(?:@(${token}))?(?=$|[\\s\x60\"';&|()<>])`,
    "gu",
  );
  const fallbacks = [...skill.matchAll(command)];
  return (
    fallbacks.length > 0 && fallbacks.every((match) => match[1] === version)
  );
};

// A checkout can advance independently of the published runtime. Keep the
// local skill limited to connection recovery and delegate product guidance
// to the release that owns the tools.
const marketplaceSkill = (version) => `---
name: reverse-engineer-anything
description: Analyze native, managed, Electron/JavaScript, packaged, firmware, and browser artifacts with REA. Use REA when a question depends on a shipped artifact, decompilation, or explicitly requested runtime evidence. Skip REA for ordinary analysis of a complete source repository.
---

# REA marketplace skill

This plugin registers the REA MCP server and pins its npm package.
Use the connected server's advertised tools and schemas. For workflow
guidance, read the skill and follow its references at this release tag:

[REA release skill](https://github.com/morluto/rea/blob/rea-agents-${version}/.agents/skills/reverse-engineer-anything/SKILL.md) <!-- x-release-please-version -->

If the connected server advertises guidance tools, use those to read its
installed workflow documentation. If the release instructions are
unavailable, use only the connected catalog or the pinned CLI's help.
Keep target access, engine installation, and execution within the
operator's authorized scope.

## Connection recovery

If REA tools are missing, confirm that the plugin is enabled, then
reconnect or restart the client once. If tools remain unavailable, inspect
the client's MCP launch error, including Node and npm availability. A
plugin owns its registration. Use the client's plugin controls to repair it.

When use of the CLI is authorized, inspect the pinned CLI's available
commands before choosing one:

<!-- x-release-please-start-version -->

\`\`\`sh
npx -y rea-agents@${version} --help
\`\`\`

<!-- x-release-please-end -->

Run \`npx -y rea-agents@${version} <command>\` <!-- x-release-please-version --> from
a trusted directory outside the target project and pass absolute target
paths. For transport failures, retry a call only if it is safe to repeat
or known not to have started.
`;

const skillFrontmatter = (content) => {
  const normalized = content.replaceAll("\r\n", "\n");
  if (!normalized.startsWith("---\n")) return null;
  const closing = normalized.indexOf("\n---\n", 4);
  if (closing === -1) return null;
  const fields = {};
  for (const line of normalized.slice(4, closing).split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key !== "" && fields[key] === undefined) fields[key] = value;
  }
  return fields;
};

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
  if (typeof manifest?.description !== "string" || manifest.description === "")
    add("description");
  if (typeof manifest?.author?.name !== "string" || manifest.author.name === "")
    add("author.name");
  if (manifest?.repository !== CURSOR_PLUGIN_REPOSITORY) add("repository");
  if (typeof manifest?.license !== "string" || manifest.license === "")
    add("license");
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
  if (
    typeof frontmatter?.description !== "string" ||
    frontmatter.description === ""
  )
    add("skill.description");
  return issues;
};

/** Generate the release-pinned checkout skill, or verify the committed copy. */
export const syncCursorPluginSkill = async ({ root, check }) => {
  const outputRoot = join(root, CURSOR_PLUGIN_SKILLS, CURSOR_PLUGIN_SKILL);
  const packageVersion = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  ).version;
  if (typeof packageVersion !== "string" || packageVersion.length === 0)
    throw failure(
      "cursor_plugin_skill_inventory",
      "package.json is missing a release version for the Cursor plugin skill pin",
    );
  if (!check) {
    await rm(outputRoot, { recursive: true, force: true });
    await mkdir(outputRoot, { recursive: true });
  }
  try {
    await ensureGeneratedFile({
      path: join(outputRoot, "SKILL.md"),
      source: marketplaceSkill(packageVersion),
      check,
      generateCommand: GENERATE_COMMAND,
    });
  } catch (cause) {
    throw failure(
      "cursor_plugin_skill_stale",
      cause instanceof Error ? cause.message : String(cause),
    );
  }
  const entries = await readdir(outputRoot, { withFileTypes: true });
  if (
    entries.length !== 1 ||
    entries[0].name !== "SKILL.md" ||
    !entries[0].isFile()
  )
    throw failure(
      "cursor_plugin_skill_inventory",
      "Cursor plugin skill inventory drifted; run node scripts/generate-cursor-plugin-skill.mjs",
    );
};

/** Read the committed plugin and report structured contract issues. */
export const inspectCursorPluginBundle = async (root) => {
  const manifest = JSON.parse(
    await readFile(join(root, CURSOR_PLUGIN_MANIFEST), "utf8"),
  );
  const mcp = JSON.parse(await readFile(join(root, CURSOR_PLUGIN_MCP), "utf8"));
  const packageJson = JSON.parse(
    await readFile(join(root, "package.json"), "utf8"),
  );
  const logoExists = await stat(join(root, CURSOR_PLUGIN_LOGO))
    .then((metadata) => metadata.isFile())
    .catch((cause) => {
      if (cause?.code === "ENOENT") return false;
      throw cause;
    });
  const skillDirectory = join(root, CURSOR_PLUGIN_SKILLS);
  const skillNames = await readdir(skillDirectory);
  const skillContent = await readFile(
    join(skillDirectory, CURSOR_PLUGIN_SKILL, "SKILL.md"),
    "utf8",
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
