import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

const put = async (
  path: string,
  document: Record<string, unknown> | string,
) => {
  await mkdir(dirname(path), { recursive: true });
  const text =
    typeof document === "string" ? document : JSON.stringify(document);
  await writeFile(path, text);
  return text;
};

const uninstallProject = (
  cli: TestCli,
  project: string,
  environment: NodeJS.ProcessEnv,
  cwd: string,
) =>
  cli.run({
    arguments: ["uninstall", "--project", project, "--json"],
    environment,
    cwd,
  });

const projectRegistration = {
  command: "npx",
  args: ["-y", "rea-agents", "mcp"],
};
const piRegistration = { ...projectRegistration, enabled: false };
const openCodeRegistration = {
  type: "local",
  command: ["npx", "-y", "rea-agents", "mcp"],
};
const openCodePeer = { type: "local", command: ["unrelated", "mcp"] };

for (const distinctAlias of [false, true]) {
  cliTest.skipIf(distinctAlias && process.platform === "win32")(
    distinctAlias
      ? "project uninstall still refuses distinct paths to the same configuration file"
      : "project uninstall edits a configuration in a selected .opencode directory once",
    async ({ cli }) => {
      const root = await createTestTempDirectory(
        "rea-project-path-occurrences-",
      );
      const project = join(root, ".opencode");
      const path = join(project, "opencode.json");
      const alias = join(project, "opencode.jsonc");
      const original = await put(path, {
        mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
      });
      if (distinctAlias) await symlink(path, alias);
      const environment = await registrationEnvironment(join(root, "home"));
      const result = await uninstallProject(cli, project, environment, root);
      if (distinctAlias) {
        expect(result.exitCode, result.stdout).toBe(1);
        expect(result.json).toMatchObject({
          status: "failed",
          items: expect.arrayContaining([
            expect.objectContaining({
              name: "opencode",
              detail: expect.stringContaining(
                "Multiple selected configuration paths alias",
              ),
            }),
          ]),
        });
        expect(await readFile(path, "utf8")).toBe(original);
        await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      expect(result.exitCode, result.stdout).toBe(0);
      expect(result.json).toMatchObject({
        status: "complete",
        items: expect.arrayContaining([
          expect.objectContaining({
            name: "opencode",
            status: "removed",
            configuration_path: path,
          }),
        ]),
      });
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
        mcp: { servers: { peer: openCodePeer } },
      });
      expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    },
  );
}

cliTest(
  "uninstall selects an explicit project, including disabled owned rows, while leaving ancestor and user files intact",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-project-uninstall-");
    const home = join(root, "home");
    const parent = join(root, "workspace");
    const project = join(parent, "selected");
    const piPath = join(project, ".pi", "mcp.json");
    const openCodePath = join(project, "opencode.jsonc");
    const sharedPath = join(project, ".mcp.json");
    const mastraPath = join(project, ".mastracode", "mcp.json");
    const environment = await registrationEnvironment(home);
    const piUser = join(home, ".pi", "agent", "mcp.json");
    const userOriginal = await put(piUser, {
      mcpServers: { peer: { command: "unrelated" } },
    });
    await put(join(home, ".pi", "agent", "trust.json"), { [project]: true });
    const ancestor = join(parent, "opencode.json");
    const ancestorOriginal = await put(ancestor, {
      mcp: { servers: { ancestor: openCodePeer } },
    });
    const piOriginal = await put(piPath, {
      mcpServers: { rea: piRegistration, peer: { command: "unrelated" } },
    });
    const openCodeOriginal = await put(openCodePath, {
      mcp: { servers: { rea: openCodeRegistration, peer: openCodePeer } },
    });
    const sharedPeer = { command: "unrelated" };
    const sharedOriginal = await put(sharedPath, {
      mcpServers: { rea: projectRegistration, peer: sharedPeer },
    });
    const mastraOriginal = await put(mastraPath, {
      mcpServers: { rea: projectRegistration },
    });
    const run = (cwd: string, ...arguments_: string[]) =>
      cli.run({
        arguments: ["uninstall", ...arguments_, "--json"],
        environment,
        cwd,
      });

    const ordinary = await run(project);
    expect(ordinary.exitCode, ordinary.stdout).toBe(0);
    expect(await readFile(piPath, "utf8")).toBe(piOriginal);
    expect(await readFile(openCodePath, "utf8")).toBe(openCodeOriginal);
    expect(await readFile(sharedPath, "utf8")).toBe(sharedOriginal);

    const incompatible = await run(root, "--project", project, "--purge-data");
    expect(incompatible.exitCode, incompatible.stdout).toBe(1);
    expect(await readFile(piPath, "utf8")).toBe(piOriginal);

    const selected = await run(root, "--project", project);
    expect(selected.exitCode, selected.stdout).toBe(0);
    expect(selected.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "pi",
          status: "removed",
          configuration_path: piPath,
        }),
        expect.objectContaining({
          name: "opencode",
          status: "removed",
          configuration_path: openCodePath,
        }),
        expect.objectContaining({
          name: "copilot_cli",
          status: "removed",
          configuration_path: sharedPath,
        }),
      ]),
    });
    expect(JSON.parse(await readFile(piPath, "utf8"))).toEqual({
      mcpServers: { peer: { command: "unrelated" } },
    });
    expect(JSON.parse(await readFile(openCodePath, "utf8"))).toEqual({
      mcp: { servers: { peer: openCodePeer } },
    });
    expect(JSON.parse(await readFile(sharedPath, "utf8"))).toEqual({
      mcpServers: { peer: sharedPeer },
    });
    expect(await readFile(`${piPath}.rea.backup`, "utf8")).toBe(piOriginal);
    expect(await readFile(`${openCodePath}.rea.backup`, "utf8")).toBe(
      openCodeOriginal,
    );
    expect(await readFile(`${sharedPath}.rea.backup`, "utf8")).toBe(
      sharedOriginal,
    );
    expect(await readFile(ancestor, "utf8")).toBe(ancestorOriginal);
    expect(await readFile(piUser, "utf8")).toBe(userOriginal);
    expect(await readFile(mastraPath, "utf8")).toBe(mastraOriginal);
    await expect(readFile(`${mastraPath}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);
