import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { readConfigurationFile } from "../../../src/application/ClientConfigurationFiles.js";
import { readClientPolicyBlock } from "../../../src/application/GeminiClientSettings.js";
import type { SetupClient } from "../../../src/application/SupportedClients.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fixture = async () => {
  const home = await createTestTempDirectory("rea-gemini-policy-sources-");
  const configPath = join(home, ".gemini", "settings.json");
  await mkdir(dirname(configPath), { recursive: true });
  const client: SetupClient = {
    name: "gemini_cli",
    registrationProfile: supportedClientRegistrationProfile("gemini_cli"),
    configPath,
    format: "json",
    geminiSettings: {
      defaultsPath: join(home, "defaults.json"),
      systemPath: join(home, "system.json"),
      workspaceDirectory: home,
      trustedFoldersPath: join(home, "trust.json"),
      platform: process.platform,
    },
  };
  return {
    client,
    configPath,
    systemPath: join(home, "system.json"),
    defaultsPath: join(home, "defaults.json"),
    trustedFoldersPath: join(home, "trust.json"),
    enablementPath: join(home, ".gemini", "mcp-server-enablement.json"),
  };
};

it("keeps observed user absence until the caller reads a new configuration", async () => {
  const { client, configPath } = await fixture();
  const absent = await readConfigurationFile(configPath, "json");
  expect(absent).toEqual({ ok: true, value: undefined });
  if (!absent.ok) throw absent.error;

  await writeFile(configPath, JSON.stringify({ mcp: { excluded: ["rea"] } }));
  expect(await readClientPolicyBlock(client, absent.value)).toEqual({
    ok: true,
    value: undefined,
  });

  const current = await readConfigurationFile(configPath, "json");
  if (!current.ok) throw current.error;
  expect(await readClientPolicyBlock(client, current.value)).toMatchObject({
    ok: true,
    value: expect.stringContaining("mcp.excluded"),
  });
});

it("preserves the parsed user policy when its source disappears", async () => {
  const { client, configPath } = await fixture();
  await writeFile(configPath, JSON.stringify({ mcp: { excluded: ["rea"] } }));
  const observed = await readConfigurationFile(configPath, "json");
  if (!observed.ok) throw observed.error;
  await rm(configPath);

  expect(await readClientPolicyBlock(client, observed.value)).toMatchObject({
    ok: true,
    value: expect.stringContaining(configPath),
  });
});

it("still reads independent system policy when the user file was absent", async () => {
  const { client, configPath, systemPath } = await fixture();
  const absent = await readConfigurationFile(configPath, "json");
  if (!absent.ok) throw absent.error;
  await writeFile(systemPath, JSON.stringify({ mcp: { excluded: ["rea"] } }));

  expect(await readClientPolicyBlock(client, absent.value)).toMatchObject({
    ok: true,
    value: expect.stringContaining(systemPath),
  });
  await writeFile(systemPath, "{ invalid settings");
  expect(await readClientPolicyBlock(client, absent.value)).toMatchObject({
    ok: false,
    error: { kind: "malformed", path: systemPath },
  });
});

it.each([{ enabled: false }, { enabled: 0 }])(
  "reports the user registration Gemini keeps disabled as %j",
  async (state) => {
    const { client, enablementPath } = await fixture();
    await writeFile(enablementPath, JSON.stringify({ rea: state }));

    const block = await readClientPolicyBlock(client, undefined);
    expect(block).toMatchObject({
      ok: true,
      value: expect.stringContaining(enablementPath),
    });
    expect(block).toMatchObject({
      value: expect.stringContaining("gemini mcp enable rea"),
    });
  },
);

it.each([
  {},
  { other: { enabled: false } },
  { Rea: { enabled: false } },
  { rea: { enabled: true } },
  { rea: { enabled: null } },
  { rea: {} },
  { rea: null },
])("accepts the server enablement state %j", async (state) => {
  const { client, enablementPath } = await fixture();
  await writeFile(enablementPath, JSON.stringify(state));

  expect(await readClientPolicyBlock(client, undefined)).toEqual({
    ok: true,
    value: undefined,
  });
});

it.each(["{ invalid", "[]", "null"])(
  "rejects the server enablement file %j that stops Gemini loading MCP servers",
  async (text) => {
    const { client, enablementPath } = await fixture();
    await writeFile(enablementPath, text);

    expect(await readClientPolicyBlock(client, undefined)).toMatchObject({
      ok: false,
      error: { kind: "malformed", path: enablementPath },
    });
  },
);

it("reports settings policy before the disabled server state", async () => {
  const { client, systemPath, enablementPath } = await fixture();
  await writeFile(systemPath, JSON.stringify({ mcp: { excluded: ["rea"] } }));
  await writeFile(enablementPath, JSON.stringify({ rea: { enabled: false } }));

  expect(await readClientPolicyBlock(client, undefined)).toMatchObject({
    ok: true,
    value: expect.stringContaining("mcp.excluded"),
  });
});

it("accepts a system registration whose Windows environment names differ only in case", async () => {
  const { client, systemPath } = await fixture();
  const settings = client.geminiSettings;
  if (settings === undefined) throw new Error("Gemini settings are missing");
  const windows: SetupClient = {
    ...client,
    geminiSettings: { ...settings, platform: "win32" },
  };
  const entry = (env: Record<string, string>) => ({
    command: "node",
    args: ["cli.js", "mcp"],
    env,
  });
  await writeFile(
    systemPath,
    JSON.stringify({ mcpServers: { rea: entry({ Path: "C:\\bin" }) } }),
  );
  expect(
    await readClientPolicyBlock(windows, undefined, entry({ PATH: "C:\\bin" })),
  ).toEqual({ ok: true, value: undefined });
  expect(
    await readClientPolicyBlock(client, undefined, entry({ PATH: "C:\\bin" })),
  ).toMatchObject({ ok: true, value: expect.stringContaining("overrides") });
});

it.each([
  {
    system: { allowed: ["rea", "other"] },
    defaults: { allowed: ["other"] },
    user: { allowed: ["rea", "other"] },
    block: "mcp.allowed",
  },
  {
    system: { allowed: ["rea", "other"] },
    defaults: { allowed: ["rea"] },
    user: { allowed: ["rea", "other"] },
  },
  {
    system: { allowed: ["rea", "other"] },
    defaults: { allowed: [] },
    user: { allowed: ["rea", "other"] },
  },
  {
    system: { allowed: ["REA", "other"] },
    defaults: { allowed: ["rea", "other"] },
  },
  {
    system: { allowed: ["rea", "other"] },
    defaults: { allowed: ["REA", "other"] },
  },
  { system: { allowed: [" REA "] }, defaults: {} },
  { system: { excluded: [" REA "] }, defaults: {}, block: "mcp.excluded" },
])(
  "combines normalized names across system $system, default $defaults and user $user policy",
  async ({ system, defaults, user, block }) => {
    const { client, configPath, systemPath, defaultsPath } = await fixture();
    await writeFile(systemPath, JSON.stringify({ mcp: system }));
    await writeFile(defaultsPath, JSON.stringify({ mcp: defaults }));
    if (user !== undefined)
      await writeFile(configPath, JSON.stringify({ mcp: user }));
    const document = await readConfigurationFile(configPath, "json");
    if (!document.ok) throw document.error;

    expect(await readClientPolicyBlock(client, document.value)).toEqual({
      ok: true,
      value: block === undefined ? undefined : expect.stringContaining(block),
    });
  },
);

it("reads workspace policy only with valid trust rules or folder trust disabled", async () => {
  const { client, configPath, trustedFoldersPath } = await fixture();
  const settings = client.geminiSettings;
  if (settings === undefined) throw new Error("Gemini settings are missing");
  const project = join(settings.workspaceDirectory, "project");
  const inProject: SetupClient = {
    ...client,
    geminiSettings: { ...settings, workspaceDirectory: project },
  };
  await mkdir(join(project, ".gemini"), { recursive: true });
  await writeFile(
    join(project, ".gemini/settings.json"),
    JSON.stringify({ mcp: { excluded: ["rea"] } }),
  );
  expect(await readClientPolicyBlock(inProject, undefined)).toEqual({
    ok: true,
    value: undefined,
  });
  await writeFile(trustedFoldersPath, JSON.stringify({ [project]: "INVALID" }));
  expect(await readClientPolicyBlock(inProject, undefined)).toMatchObject({
    ok: false,
    error: { kind: "malformed", path: trustedFoldersPath },
  });

  await writeFile(
    configPath,
    JSON.stringify({ security: { folderTrust: { enabled: false } } }),
  );
  const user = await readConfigurationFile(configPath, "json");
  if (!user.ok) throw user.error;
  expect(await readClientPolicyBlock(inProject, user.value)).toMatchObject({
    ok: true,
    value: expect.stringContaining("mcp.excluded"),
  });
});

it.each([
  ...["/", "/."].flatMap((suffix) =>
    [false, true].map((trusted) => ({
      name: `the final rule for one normalized path (${suffix}, ${trusted})`,
      trusted,
      rules: (project: string) => [
        [`${project}${suffix}`, trusted ? "DO_NOT_TRUST" : "TRUST_FOLDER"],
        [project, trusted ? "TRUST_FOLDER" : "DO_NOT_TRUST"],
      ],
    })),
  ),
  ...["__proto__", "ordinary"].map((child) => ({
    name: `the relative TRUST_PARENT rule ${child}`,
    trusted: true,
    rules: () => [[child, "TRUST_PARENT"]],
  })),
  {
    name: "the more specific TRUST_PARENT key",
    trusted: true,
    rules: (project: string) => [
      [project, "DO_NOT_TRUST"],
      [join(project, "child"), "TRUST_PARENT"],
    ],
  },
])("honors $name", async ({ trusted, rules }) => {
  const { client, trustedFoldersPath } = await fixture();
  const project = await createTestTempDirectory("rea-gemini-trust-");
  const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
  onTestFinished(() => cwd.mockRestore());
  await mkdir(join(project, ".gemini"));
  await writeFile(
    join(project, ".gemini", "settings.json"),
    JSON.stringify({ mcp: { excluded: ["rea"] } }),
  );
  await writeFile(
    trustedFoldersPath,
    JSON.stringify(Object.fromEntries(rules(project))),
  );
  expect(
    await readClientPolicyBlock(
      {
        ...client,
        geminiSettings: {
          ...client.geminiSettings!,
          workspaceDirectory: project,
        },
      },
      undefined,
    ),
  ).toEqual({
    ok: true,
    value: trusted ? expect.stringContaining("mcp.excluded") : undefined,
  });
});
