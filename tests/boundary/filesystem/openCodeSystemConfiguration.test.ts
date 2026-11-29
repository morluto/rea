import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { readEffectiveClientRegistrationConfiguration } from "../../../src/application/ClientConfigurationFiles.js";
import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  clientRefreshRefusal,
  configureClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { resolveMcpRegistrationClients } from "../../../src/application/McpRegistrationCatalog.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { registerMcpClientsOnHost } from "../../fixtures/mcpRegistration.js";
import { resolveSupportedClients } from "../../../src/application/SupportedClients.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const platform = process.platform;
const command = currentClientRegistrationCommand({ platform });
const registration = (launcher: readonly string[]) =>
  JSON.stringify({
    mcp: { rea: { type: "local", command: launcher, enabled: true } },
  });

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

/** A current user registration beneath a system directory with its own files. */
const layers = async (system: Record<string, string>) => {
  const home = await createTestTempDirectory("rea-opencode-system-");
  const user = join(home, ".config", "opencode", "opencode.json");
  await mkdir(join(home, ".config", "opencode"), { recursive: true });
  await writeFile(user, registration(command));
  const directory = join(home, "system");
  await mkdir(directory);
  for (const [name, content] of Object.entries(system))
    await writeFile(join(directory, name), content);
  const systemPaths = { openCodeSystemDirectory: directory };
  const row = (
    await resolveSupportedClients(home, platform, {}, systemPaths)
  ).find(({ name }) => name === "opencode");
  if (row === undefined) throw new Error("OpenCode row is missing");
  const status = async () =>
    (
      await readClientRegistrationStatuses(home, command[1], {
        platform,
        environment: {},
        systemPaths,
        scope: "user",
      })
    ).find(({ client }) => client === "opencode");
  return { home, user, directory, row, status, systemPaths };
};

it.each(["opencode.json", "opencode.jsonc"])(
  "reports the system %s entry OpenCode runs instead of the user row",
  async (name) => {
    const { directory, status } = await layers({
      [name]: registration(["/opt/other/node", "server.js"]),
    });
    const reported = await status();
    expect(reported?.config_path).toBe(join(directory, name));
    expect(reported?.state).not.toBe("aligned");
  },
);

it("keeps reporting the user row when the system files omit REA", async () => {
  const { user, status } = await layers({
    "opencode.json": JSON.stringify({ mcp: {} }),
  });
  expect(await status()).toMatchObject({ config_path: user, state: "aligned" });
});

it("refuses a setup write the system entry would override, editing neither", async () => {
  const content = registration(["/opt/other/node", "server.js"]);
  const { user, directory, row } = await layers({ "opencode.json": content });
  const before = await readFile(user, "utf8");
  expect(
    await clientRefreshRefusal(row, {}, command, {
      platform,
      currentCommandPath: command[1] ?? "",
    }),
  ).toMatchObject({
    alignment: "refused",
    remediation: expect.stringContaining(join(directory, "opencode.json")),
  });
  await configureClientConfiguration(row, {}, command).catch(() => undefined);
  expect(await readFile(user, "utf8")).toBe(before);
  expect(await readFile(join(directory, "opencode.json"), "utf8")).toBe(
    content,
  );
});

it("refuses a setup write that an owned but different system entry overrides", async () => {
  const { directory, row } = await layers({
    "opencode.json": JSON.stringify({
      mcp: { rea: { type: "local", command, enabled: false } },
    }),
  });
  expect(
    await clientRefreshRefusal(row, {}, command, {
      platform,
      currentCommandPath: command[1] ?? "",
    }),
  ).toMatchObject({
    alignment: "refused",
    remediation: expect.stringContaining(
      `${join(directory, "opencode.json")} overrides REA's rea registration`,
    ),
  });
});

it("reports the system entry uninstall cannot remove, leaving that file", async () => {
  const content = registration(command);
  const { home, directory, systemPaths } = await layers({
    "opencode.json": content,
  });
  const result = await runUninstall(
    false,
    systemUninstallHost(home, undefined, {}, platform, systemPaths),
  );
  const opencode = result.items.find(({ name }) => name === "opencode");
  expect(opencode?.status).toBe("failed");
  expect(JSON.stringify(opencode)).toContain(join(directory, "opencode.json"));
  expect(await readFile(join(directory, "opencode.json"), "utf8")).toBe(
    content,
  );
});

it("applies the system entry above a project entry", async () => {
  const { home, directory, row } = await layers({
    "opencode.json": registration(["/system/node", "server.js"]),
  });
  const project = join(home, "project");
  await mkdir(join(project, ".git"), { recursive: true });
  await writeFile(
    join(project, "opencode.json"),
    registration(["/project/node", "server.js"]),
  );
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
    { projectDirectory: project },
  );
  expect(effective).toMatchObject({
    ok: true,
    value: {
      overridingConfigPath: join(directory, "opencode.json"),
      document: {
        servers: { rea: { command: ["/system/node", "server.js"] } },
      },
    },
  });
});

it("leaves OpenCode unresolved when a system file cannot be parsed", async () => {
  const { directory, row } = await layers({ "opencode.json": "{" });
  expect(row.configPathError).toContain(join(directory, "opencode.json"));
});

it("keeps the system files as separate layers under native replacement", async () => {
  const { home, user, row } = await layers({
    "opencode.json": JSON.stringify({
      mcp: { rea: { type: "local", command, environment: { OLD: "1" } } },
    }),
    "opencode.jsonc": registration(command),
  });
  await writeFile(user, JSON.stringify({ mcp: { servers: {} } }));
  const effective = await readEffectiveClientRegistrationConfiguration(
    row,
    undefined,
    platform,
  );
  if (!effective.ok) throw new Error(effective.error.detail);
  expect(effective.value.document?.servers.rea).not.toHaveProperty(
    "environment",
  );
  expect(home).toBeTruthy();
});

it.each(["OPENCODE_CONFIG", "a user symlink"])(
  "refuses a write target that is a system file through %s",
  async (route) => {
    const { home, user, directory, systemPaths } = await layers({
      "opencode.json": "{}",
    });
    const system = join(directory, "opencode.json");
    if (route === "a user symlink") {
      await rm(user);
      await symlink(system, user);
    }
    const row = (
      await resolveSupportedClients(
        home,
        platform,
        route === "OPENCODE_CONFIG" ? { OPENCODE_CONFIG: system } : {},
        systemPaths,
      )
    ).find(({ name }) => name === "opencode");
    expect(row?.configPathError).toContain("system configuration");
  },
);

it("refuses a project registration the system entry would override", async () => {
  const { home, systemPaths } = await layers({
    "opencode.json": registration(["/system/node", "server.js"]),
  });
  const project = join(home, "project");
  await mkdir(join(project, ".git"), { recursive: true });
  const resources = new ArtifactResourceScope();
  const selected = await resolveMcpRegistrationClients(
    {
      agents: ["opencode"],
      global: false,
      cwd: project,
      home,
      platform,
      environment: {},
      systemPaths,
    },
    resources,
  );
  if (!selected.ok) throw selected.error;
  const [outcome] = await registerMcpClientsOnHost(
    selected.value,
    { command: command[0] ?? "", args: command.slice(1) },
    undefined,
    resources,
  );
  if (outcome?.status !== "completed") throw new Error("OpenCode did not run");
  if (outcome.result.ok) throw new Error("The system launcher was ignored");
  expect(outcome.result.error.message).toContain(
    "higher-priority configuration",
  );
});
