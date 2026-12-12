import { access, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

import { syncBundledPluginSkill } from "./plugin-skill-sync.mjs";

export const ANTIGRAVITY_PLUGIN_MANIFEST = ".antigravity-plugin/plugin.json";
export const ANTIGRAVITY_PLUGIN_README = ".antigravity-plugin/README.md";
export const ANTIGRAVITY_PLUGIN_MCP = "mcp_config.json";
export const ANTIGRAVITY_PLUGIN_LAUNCHER =
  "scripts/antigravity-mcp-launcher.mjs";
export const ANTIGRAVITY_PLUGIN_AGENT = "agents/rea-analyst.md";
export const ANTIGRAVITY_PLUGIN_SKILLS = ".antigravity-plugin/skills";

const SKILL_DIRECTORY = "reverse-engineer-anything";
const AUTHORED_SKILL = join(".agents", "skills", SKILL_DIRECTORY);
const BUNDLED_SKILL = join(ANTIGRAVITY_PLUGIN_SKILLS, SKILL_DIRECTORY);
const GENERATE_COMMAND = "node scripts/generate-antigravity-plugin-skill.mjs";
const EXPECTED_SCHEMA = "https://antigravity.google/schemas/v1/plugin.json";
const EXPECTED_LOGO = "assets/rea-plugin.png";
const EXPECTED_LAUNCHER_ARG =
  "${PLUGIN_ROOT}/scripts/antigravity-mcp-launcher.mjs";
const MINIMUM_TIMEOUT_SECONDS = 450;

const ALLOWED_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

const EXPECTED_AGENT_TOOLS = [
  "read_file",
  "run_command",
  "call_mcp_tool",
  "list_resources",
  "read_resource",
];

const RELEASE_PLEASE_VERSION_BLOCK =
  /<!-- x-release-please-start-version -->[\s\S]*?<!-- x-release-please-end -->/gu;

const fileExists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

const isNonemptyString = (value) =>
  typeof value === "string" && value.trim() !== "";

const manifestIssues = (manifest, packageVersion, hasLogoFile) => {
  if (manifest === null || typeof manifest !== "object") {
    return [
      `${ANTIGRAVITY_PLUGIN_MANIFEST} must be a JSON object matching ${EXPECTED_SCHEMA}`,
    ];
  }
  const issues = [];
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_KEYS.has(key)) {
      issues.push(
        `${ANTIGRAVITY_PLUGIN_MANIFEST} contains unsupported schema key "${key}"`,
      );
    }
  }
  const exactChecks = [
    ["$schema", EXPECTED_SCHEMA, `set "$schema" to "${EXPECTED_SCHEMA}"`],
    ["name", "rea", 'set "name" to "rea"'],
    ["displayName", "REA", 'set "displayName" to "REA"'],
    [
      "skills",
      ANTIGRAVITY_PLUGIN_SKILLS,
      `point "skills" at "${ANTIGRAVITY_PLUGIN_SKILLS}"`,
    ],
    ["license", "MIT", 'declare license "MIT"'],
  ];
  for (const [key, expected, detail] of exactChecks) {
    if (manifest[key] !== expected) {
      issues.push(`${ANTIGRAVITY_PLUGIN_MANIFEST} must ${detail}`);
    }
  }
  if (manifest.version !== packageVersion) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MANIFEST} version (${String(manifest.version)}) must match package.json (${packageVersion})`,
    );
  }
  if (!isNonemptyString(manifest.description)) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MANIFEST} must define a non-empty description`,
    );
  }
  if (manifest.logo !== EXPECTED_LOGO || !hasLogoFile) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MANIFEST} must point "logo" at an existing "${EXPECTED_LOGO}"`,
    );
  }
  const prompts = manifest.suggestedPrompts;
  if (
    !Array.isArray(prompts) ||
    prompts.length === 0 ||
    prompts.length > 3 ||
    prompts.some((prompt) => !isNonemptyString(prompt))
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MANIFEST} must define 1 to 3 non-empty suggestedPrompts`,
    );
  }
  return issues;
};

const mcpConfigIssues = (mcpConfig, packageVersion) => {
  const issues = [];
  const reaServer = mcpConfig?.mcpServers?.rea;
  const expectedArgs = [EXPECTED_LAUNCHER_ARG, packageVersion];
  if (
    reaServer?.command !== "node" ||
    !Array.isArray(reaServer.args) ||
    reaServer.args.length !== expectedArgs.length ||
    reaServer.args.some((argument, index) => argument !== expectedArgs[index])
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MCP} must run node ${expectedArgs.join(" ")}`,
    );
  }
  if (
    typeof reaServer?.timeoutSeconds !== "number" ||
    !Number.isInteger(reaServer.timeoutSeconds) ||
    reaServer.timeoutSeconds < MINIMUM_TIMEOUT_SECONDS
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MCP} mcpServers.rea.timeoutSeconds must be an integer >= ${MINIMUM_TIMEOUT_SECONDS}`,
    );
  }
  if ("variables" in (mcpConfig ?? {})) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_MCP} must not declare "variables" at the root level`,
    );
  }
  return issues;
};

const readmeIssues = (readmeText, packageVersion) => {
  if (typeof readmeText !== "string" || readmeText.trim() === "") {
    return [`Missing Antigravity plugin guide at ${ANTIGRAVITY_PLUGIN_README}`];
  }
  const issues = [];
  if (readmeText.includes("rea-agents@latest")) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_README} must pin an exact version instead of rea-agents@latest`,
    );
  }
  const pinnedMatches = [...readmeText.matchAll(/rea-agents@([^\s"`]+)/gu)].map(
    (match) => match[1],
  );
  if (
    pinnedMatches.length === 0 ||
    pinnedMatches.some((pin) => pin !== packageVersion)
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_README} must pin rea-agents@${packageVersion} matching package.json`,
    );
  }
  const blocks = [...readmeText.matchAll(RELEASE_PLEASE_VERSION_BLOCK)].map(
    (match) => match[0],
  );
  if (
    blocks.length === 0 ||
    blocks.some(
      (block) =>
        ![...block.matchAll(/rea-agents@([^\s"`]+)/gu)].some(
          (match) => match[1] === packageVersion,
        ),
    )
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_README} must wrap pinned commands with Release Please version markers`,
    );
  }
  return issues;
};

const agentIssues = (agentFrontmatter) => {
  if (agentFrontmatter === undefined) {
    return [
      `Missing or invalid agent frontmatter at ${ANTIGRAVITY_PLUGIN_AGENT}`,
    ];
  }
  const issues = [];
  if (agentFrontmatter.name !== "rea-analyst") {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_AGENT} must set frontmatter name to "rea-analyst"`,
    );
  }
  if (agentFrontmatter.inheritMcp !== true) {
    issues.push(`${ANTIGRAVITY_PLUGIN_AGENT} must set inheritMcp: true`);
  }
  if (agentFrontmatter.inheritCustomizations !== true) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_AGENT} must set inheritCustomizations: true`,
    );
  }
  const tools = Array.isArray(agentFrontmatter.tools)
    ? agentFrontmatter.tools
    : [];
  for (const requiredTool of EXPECTED_AGENT_TOOLS) {
    if (!tools.includes(requiredTool)) {
      issues.push(
        `${ANTIGRAVITY_PLUGIN_AGENT} must include tool "${requiredTool}"`,
      );
    }
  }
  if (
    Array.isArray(agentFrontmatter.skills) &&
    agentFrontmatter.skills.includes("skills/reverse-engineer-anything")
  ) {
    issues.push(
      `${ANTIGRAVITY_PLUGIN_AGENT} must not reference non-tracked skills/reverse-engineer-anything`,
    );
  }
  return issues;
};

/** Parse YAML frontmatter metadata from a Markdown agent definition using `yaml`. */
export function parseAgentFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/gu, "\n");
  const match = /^---\n([\s\S]*?\n)?---(?:\n|$)/u.exec(normalized);
  if (match === null) return undefined;

  let parsed;
  try {
    parsed = parseYaml(match[1] ?? "");
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed;
}

/** Validate Antigravity plugin manifest, MCP config, README pins, agent, and bundled files. */
export function antigravityPluginBundleIssues({
  packageVersion,
  manifest,
  mcpConfig,
  rootFiles,
  hasLogoFile,
  hasReadmeFile,
  readmeText,
  hasLauncherFile,
  agentFrontmatter,
}) {
  const issues = manifestIssues(manifest, packageVersion, hasLogoFile);
  if (manifest === null || typeof manifest !== "object") return issues;

  if (!hasReadmeFile) {
    issues.push(
      `Missing Antigravity plugin guide at ${ANTIGRAVITY_PLUGIN_README}`,
    );
  } else if (readmeText !== undefined) {
    issues.push(...readmeIssues(readmeText, packageVersion));
  }
  if (!hasLauncherFile) {
    issues.push(
      `Missing Antigravity MCP launcher at ${ANTIGRAVITY_PLUGIN_LAUNCHER}`,
    );
  }
  if (rootFiles.includes("plugin.json")) {
    issues.push(
      `Repository root must not contain plugin.json alongside ${ANTIGRAVITY_PLUGIN_MANIFEST}`,
    );
  }

  return [
    ...issues,
    ...mcpConfigIssues(mcpConfig, packageVersion),
    ...agentIssues(agentFrontmatter),
  ];
}

/** Sync or check the Antigravity bundled skill copy under `.antigravity-plugin/skills`. */
export async function syncAntigravityPluginSkill({
  root = process.cwd(),
  check = false,
} = {}) {
  return syncBundledPluginSkill({
    root,
    sourceSkillPath: AUTHORED_SKILL,
    outputSkillPath: BUNDLED_SKILL,
    pluginLabel: "Antigravity",
    codePrefix: "antigravity_plugin_skill",
    generateCommand: GENERATE_COMMAND,
    check,
  });
}

/** Validate the full Antigravity plugin bundle in `root`. */
export async function inspectAntigravityPluginBundle(root = process.cwd()) {
  const packageJson = JSON.parse(
    await readFile(resolve(root, "package.json"), "utf8"),
  );
  const manifest = JSON.parse(
    await readFile(resolve(root, ANTIGRAVITY_PLUGIN_MANIFEST), "utf8"),
  );
  const mcpConfig = JSON.parse(
    await readFile(resolve(root, ANTIGRAVITY_PLUGIN_MCP), "utf8"),
  );
  const rootEntries = await readdir(root);
  const hasLogoFile =
    typeof manifest?.logo === "string" &&
    (await fileExists(resolve(root, manifest.logo)));
  const readmePath = resolve(root, ANTIGRAVITY_PLUGIN_README);
  const hasReadmeFile = await fileExists(readmePath);
  const readmeText = hasReadmeFile
    ? await readFile(readmePath, "utf8")
    : undefined;
  const hasLauncherFile = await fileExists(
    resolve(root, ANTIGRAVITY_PLUGIN_LAUNCHER),
  );
  const agentPath = resolve(root, ANTIGRAVITY_PLUGIN_AGENT);
  const agentFrontmatter = (await fileExists(agentPath))
    ? parseAgentFrontmatter(await readFile(agentPath, "utf8"))
    : undefined;

  const issues = antigravityPluginBundleIssues({
    packageVersion: packageJson.version,
    manifest,
    mcpConfig,
    rootFiles: rootEntries,
    hasLogoFile,
    hasReadmeFile,
    readmeText,
    hasLauncherFile,
    agentFrontmatter,
  });

  try {
    await syncAntigravityPluginSkill({ root, check: true });
  } catch (cause) {
    issues.push(cause instanceof Error ? cause.message : String(cause));
  }

  return { issues, manifest, mcpConfig };
}
