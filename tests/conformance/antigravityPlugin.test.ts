import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  antigravityPluginBundleIssues,
  inspectAntigravityPluginBundle,
  parseAgentFrontmatter,
  syncAntigravityPluginSkill,
} from "../../scripts/lib/antigravity-plugin-bundle.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const repositoryRoot = resolve(
  fileURLToPath(new URL(".", import.meta.url)),
  "..",
  "..",
);

const readJson = async (relativePath: string) =>
  JSON.parse(await readFile(join(repositoryRoot, relativePath), "utf8"));

const validBundleFixture = () => ({
  packageVersion: "7.0.0",
  manifest: {
    $schema: "https://antigravity.google/schemas/v1/plugin.json",
    name: "rea",
    displayName: "REA",
    version: "7.0.0",
    description: "Reverse engineer anything with agents.",
    logo: "assets/rea-plugin.png",
    skills: ".antigravity-plugin/skills",
    suggestedPrompts: ["Explain this binary."],
    license: "MIT",
  },
  mcpConfig: {
    mcpServers: {
      rea: {
        command: "node",
        args: ["${PLUGIN_ROOT}/scripts/antigravity-mcp-launcher.mjs", "7.0.0"],
        timeoutSeconds: 450,
      },
    },
  },
  rootFiles: ["mcp_config.json", "package.json"],
  hasLogoFile: true,
  hasReadmeFile: true,
  readmeText: [
    "<!-- x-release-please-start-version -->",
    "",
    "```bash",
    "npx -y rea-agents@7.0.0 doctor --json",
    "```",
    "",
    "<!-- x-release-please-end -->",
  ].join("\n"),
  hasLauncherFile: true,
  agentFrontmatter: parseAgentFrontmatter(
    [
      "---",
      'name: "rea-analyst"',
      "inheritMcp: true",
      "inheritCustomizations: true",
      "tools: [read_file, run_command, call_mcp_tool, list_resources, read_resource]",
      "---",
      "# Analyst",
      "",
    ].join("\n"),
  ),
});

describe("Antigravity plugin bundle", () => {
  it("ships the manifest, mcp_config.json, launcher, skill, agent, and logo", async () => {
    const { issues, manifest, mcpConfig } =
      await inspectAntigravityPluginBundle(repositoryRoot);
    const packageJson = (await readJson("package.json")) as {
      readonly version: string;
    };

    expect(issues).toEqual([]);
    expect(manifest).toMatchObject({
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: "rea",
      displayName: "REA",
      version: packageJson.version,
      logo: "assets/rea-plugin.png",
      skills: ".antigravity-plugin/skills",
      license: "MIT",
    });
    expect(mcpConfig).toEqual({
      mcpServers: {
        rea: {
          command: "node",
          args: [
            "${PLUGIN_ROOT}/scripts/antigravity-mcp-launcher.mjs",
            packageJson.version,
          ],
          timeoutSeconds: 450,
        },
      },
    });
  });

  it("keeps the committed Antigravity skill identical to the authored skill", async () => {
    await expect(
      syncAntigravityPluginSkill({ root: repositoryRoot, check: true }),
    ).resolves.toBeUndefined();
  });

  it("reports drifted manifest, README, server, root, and agent metadata", () => {
    const valid = validBundleFixture();
    expect(antigravityPluginBundleIssues(valid)).toEqual([]);

    const issues = antigravityPluginBundleIssues({
      ...valid,
      manifest: {
        ...valid.manifest,
        version: "6.9.0",
        extraField: true,
      },
      readmeText: "Run `npx -y rea-agents@6.9.0 doctor --json`",
      mcpConfig: {
        variables: { bad: {} },
        mcpServers: {
          rea: {
            command: "npx",
            args: ["-y", "rea-agents@latest"],
            timeoutSeconds: 30,
          },
        },
      },
      rootFiles: ["plugin.json", "mcp_config.json"],
      hasLogoFile: false,
      hasReadmeFile: false,
      hasLauncherFile: false,
      agentFrontmatter: {
        name: "other",
        inheritMcp: false,
        inheritCustomizations: false,
        tools: ["read_file"],
        skills: ["skills/reverse-engineer-anything"],
      },
    });

    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringContaining('unsupported schema key "extraField"'),
        expect.stringContaining("must match package.json (7.0.0)"),
        expect.stringContaining("Missing Antigravity plugin guide"),
        expect.stringContaining("Missing Antigravity MCP launcher"),
        expect.stringContaining("must not contain plugin.json"),
        expect.stringContaining("timeoutSeconds must be an integer >= 450"),
        expect.stringContaining('must not declare "variables" at the root'),
        expect.stringContaining('must include tool "call_mcp_tool"'),
        expect.stringContaining(
          "must not reference non-tracked skills/reverse-engineer-anything",
        ),
      ]),
    );

    const readmeDriftIssues = antigravityPluginBundleIssues({
      ...valid,
      readmeText: "Run `npx -y rea-agents@6.9.0 doctor --json`",
    });
    expect(readmeDriftIssues).toEqual(
      expect.arrayContaining([
        expect.stringContaining("must pin rea-agents@7.0.0"),
        expect.stringContaining("Release Please version markers"),
      ]),
    );
  });
});

describe("Antigravity agent YAML frontmatter parser", () => {
  it("parses quoted scalars, flow arrays, and block scalars, and rejects invalid YAML", () => {
    expect(
      parseAgentFrontmatter(
        [
          "---",
          'name: "rea-analyst"',
          "description: >-",
          "  Multi-line",
          "  description.",
          "inheritMcp: true",
          "inheritCustomizations: true",
          "tools: [read_file, run_command, call_mcp_tool, list_resources, read_resource]",
          "---",
          "# Body",
        ].join("\n"),
      ),
    ).toEqual({
      name: "rea-analyst",
      description: "Multi-line description.",
      inheritMcp: true,
      inheritCustomizations: true,
      tools: [
        "read_file",
        "run_command",
        "call_mcp_tool",
        "list_resources",
        "read_resource",
      ],
    });

    expect(parseAgentFrontmatter("---\nbad: [unclosed\n---\n")).toBeUndefined();
    expect(
      parseAgentFrontmatter("---\n- not-a-mapping\n---\n"),
    ).toBeUndefined();
    expect(parseAgentFrontmatter("# no frontmatter\n")).toBeUndefined();
  });
});

describe("Antigravity skill sync", () => {
  it("fails closed when the synced Antigravity skill is missing, edited, or extended", async () => {
    const root = await createTestTempDirectory("rea-antigravity-skill-");
    const authored = join(root, ".agents/skills/reverse-engineer-anything");
    const bundled = join(
      root,
      ".antigravity-plugin/skills/reverse-engineer-anything",
    );
    await mkdir(join(authored, "references"), { recursive: true });
    await writeFile(
      join(authored, "SKILL.md"),
      "name: reverse-engineer-anything\n",
    );
    await writeFile(join(authored, "references/guide.md"), "guide\n");

    await syncAntigravityPluginSkill({ root, check: false });
    await expect(
      syncAntigravityPluginSkill({ root, check: true }),
    ).resolves.toBeUndefined();

    await writeFile(join(bundled, "SKILL.md"), "edited\n");
    await expect(
      syncAntigravityPluginSkill({ root, check: true }),
    ).rejects.toMatchObject({ code: "antigravity_plugin_skill_stale" });

    await syncAntigravityPluginSkill({ root, check: false });
    await writeFile(join(bundled, "references/extra.md"), "extra\n");
    await expect(
      syncAntigravityPluginSkill({ root, check: true }),
    ).rejects.toMatchObject({ code: "antigravity_plugin_skill_inventory" });

    await rm(bundled, { recursive: true, force: true });
    await expect(
      syncAntigravityPluginSkill({ root, check: true }),
    ).rejects.toMatchObject({ code: "antigravity_plugin_skill_stale" });
  });
});
