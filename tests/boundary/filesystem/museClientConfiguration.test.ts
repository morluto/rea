import { HOST_PLATFORM } from "../../../src/platform/HostPlatform.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const layout = async () => {
  const root = await createTestTempDirectory("rea-muse-project-");
  const home = join(root, "home");
  const repository = join(root, "repository");
  await mkdir(join(repository, ".git"), { recursive: true });
  return { root, home, repository };
};

describe("Muse Code project overlay diagnostics (selection resolves the repository document, doctor reports it, user settings stay untouched)", () => {
  it("selects the repository .mcp.json for project scope without writing user settings", async () => {
    const { home, repository } = await layout();
    const resources = new ArtifactResourceScope();
    try {
      const targets = await resolveMcpRegistrationClients(
        {
          agents: ["muse-code"],
          global: false,
          cwd: repository,
          home,
          platform: process.platform,
          environment: {},
        },
        resources,
      );
      if (!targets.ok) throw targets.error;
      const target = targets.value[0];
      if (target === undefined)
        throw new Error("missing Muse Code project target");
      expect(target).toMatchObject({
        scope: "project",
        id: "muse-code",
        configPath: join(repository, ".mcp.json"),
      });
    } finally {
      await resources.close();
    }
    await expect(
      readFile(join(home, ".config", "muse", "settings.json"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports the repository overlay entry without changing it", async () => {
    const { home, repository } = await layout();
    const projectFile = join(repository, ".mcp.json");
    const original = JSON.stringify({
      mcpServers: {
        rea: { command: "/project/rea", args: ["mcp"] },
        other: { command: "other-server" },
      },
    });
    await writeFile(projectFile, original);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repository);
    try {
      const statuses = await readClientRegistrationStatuses(home, undefined, {
        platform: HOST_PLATFORM.platform,
        environment: {},
      });
      expect(statuses.find(({ client }) => client === "muse")).toMatchObject({
        scope: "project",
        config_path: projectFile,
      });
    } finally {
      cwd.mockRestore();
    }
    expect(await readFile(projectFile, "utf8")).toBe(original);
  });
});
