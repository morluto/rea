import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  cursorMarketplaceInstallLinkIssues,
  cursorPluginBundleIssues,
  inspectCursorPluginBundle,
  syncCursorPluginSkill,
} from "../../scripts/lib/cursor-plugin-bundle.mjs";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

const repositoryRoot = process.cwd();

const authoredSkill = async (
  root: string,
  files: Readonly<Record<string, string>>,
) => {
  // The shipped specifier is pinned from package.json, so the fixture owns one.
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "rea-agents", version: "9.9.9" }),
  );
  for (const [path, content] of Object.entries(files)) {
    const target = join(root, ".agents/skills/reverse-engineer-anything", path);
    await mkdir(join(target, ".."), { recursive: true });
    await writeFile(target, content);
  }
};

describe("Cursor Marketplace plugin", () => {
  it("ships the skill and the pinned npm server from the package version", async () => {
    const inspected = await inspectCursorPluginBundle(repositoryRoot);
    expect(inspected.issues).toEqual([]);
    expect(inspected.packageVersion).toBe(inspected.manifest.version);
    expect(inspected.mcp.mcpServers.rea).toEqual({
      command: "npx",
      args: ["-y", `rea-agents@${inspected.packageVersion}`, "mcp"],
    });
  });

  it("keeps the committed skill synchronized with the authored skill", async () => {
    await expect(
      syncCursorPluginSkill({ root: repositoryRoot, check: true }),
    ).resolves.toBeUndefined();
  });

  it("pins each analysis occurrence independently of setup wording", async () => {
    const root = await createTestTempDirectory("rea-cursor-plugin-pin-");
    await authoredSkill(root, {
      "SKILL.md": [
        "---",
        "name: reverse-engineer-anything",
        "description: Use REA",
        "---",
        "",
        "Run `npx rea-agents@latest setup` to update.",
        "For setup notes, use `npx -y rea-agents@latest analyze-javascript-application setup --json`.",
        "Run `npx rea-agents@latest setup`; then `npx rea-agents@latest inspect-artifact setup.bin`.",
        "Use `npx -y rea-agents@latest` when no CLI is installed.",
        "Keep other-package@latest and not-rea-agents@latest unrelated.",
        "",
      ].join("\n"),
    });
    await syncCursorPluginSkill({ root, check: false });
    const shipped = await readFile(
      join(root, ".cursor-plugin/skills/reverse-engineer-anything/SKILL.md"),
      "utf8",
    );
    expect(shipped.match(/rea-agents@latest setup/gu)).toHaveLength(2);
    expect(shipped).toContain(
      "rea-agents@9.9.9 analyze-javascript-application setup",
    );
    expect(shipped).toContain("rea-agents@9.9.9 inspect-artifact setup.bin");
    expect(shipped).toContain("npx -y rea-agents@9.9.9`");
    expect(shipped).toContain("other-package@latest");
    expect(shipped).toContain("not-rea-agents@latest");
    await expect(
      syncCursorPluginSkill({ root, check: true }),
    ).resolves.toBeUndefined();
  });

  it("does not publish an MCP-only Cursor install link", async () => {
    const documents = await Promise.all(
      [
        "README.md",
        "docs/getting-started/installation.md",
        ".cursor-plugin/plugin.json",
        "mcp.json",
      ].map(async (path) => ({
        path,
        text: await readFile(join(repositoryRoot, path), "utf8"),
      })),
    );
    expect(cursorMarketplaceInstallLinkIssues(documents)).toEqual([]);
  });

  it("reports each drifted manifest field without accepting a partial server", () => {
    const aligned = {
      manifest: {
        name: "rea",
        version: "6.8.0",
        description: "Reverse engineer anything",
        author: { name: "morluto" },
        repository: "https://github.com/morluto/rea",
        license: "MIT",
        keywords: ["rea"],
        skills: ".cursor-plugin/skills",
        logo: "assets/rea-plugin.png",
      },
      mcp: {
        mcpServers: {
          rea: {
            command: "npx",
            args: ["-y", "rea-agents@6.8.0", "mcp"],
          },
        },
      },
      packageVersion: "6.8.0",
      logoExists: true,
      skillNames: ["reverse-engineer-anything"],
      skillFrontmatter: {
        name: "reverse-engineer-anything",
        description: "Use REA",
      },
    };
    expect(cursorPluginBundleIssues(aligned)).toEqual([]);
    expect(
      cursorPluginBundleIssues({
        ...aligned,
        skillContent:
          "Setup notes: npx rea-agents@latest inspect-artifact setup.bin",
      }).map(({ field }) => field),
    ).toEqual(["skill.specifier"]);
    expect(
      cursorPluginBundleIssues({
        ...aligned,
        skillContent: "npx rea-agents@latest setup; other-package@latest",
      }),
    ).toEqual([]);

    expect(
      cursorPluginBundleIssues({
        ...aligned,
        manifest: { ...aligned.manifest, name: "other", mcpServers: {} },
        mcp: {
          mcpServers: {
            rea: { command: "node", args: ["dist/mcp/main.js"] },
          },
        },
        logoExists: false,
        skillNames: ["rea-tool-design", "reverse-engineer-anything"],
      }).map(({ field }) => field),
    ).toEqual([
      "name",
      "mcpServers",
      "logo.file",
      "mcp.args",
      "skills.entries",
    ]);
  });

  it("fails closed when the synced skill is missing, edited, or extended", async () => {
    const root = await createTestTempDirectory("rea-cursor-plugin-skill-");
    await authoredSkill(root, {
      "SKILL.md":
        "---\nname: reverse-engineer-anything\ndescription: Use REA\n---\n\n# REA\n",
      "references/guide.md": "# Guide\n",
    });
    await syncCursorPluginSkill({ root, check: false });
    const skill = join(
      root,
      ".cursor-plugin/skills/reverse-engineer-anything/SKILL.md",
    );
    expect(await readFile(skill, "utf8")).toBe(
      "---\nname: reverse-engineer-anything\ndescription: Use REA\n---\n\n# REA\n",
    );
    await expect(
      syncCursorPluginSkill({ root, check: true }),
    ).resolves.toBeUndefined();
    await writeFile(skill, "edited\n");
    await expect(
      syncCursorPluginSkill({ root, check: true }),
    ).rejects.toMatchObject({ code: "cursor_plugin_skill_stale" });
    await syncCursorPluginSkill({ root, check: false });
    await writeFile(
      join(
        root,
        ".cursor-plugin/skills/reverse-engineer-anything/references/extra.md",
      ),
      "extra\n",
    );
    await expect(
      syncCursorPluginSkill({ root, check: true }),
    ).rejects.toMatchObject({ code: "cursor_plugin_skill_inventory" });
  });
});
