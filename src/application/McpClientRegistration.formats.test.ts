import {
  globalClient,
  registerMcpClientOnHost,
  registrationSettingsFixture,
} from "../../tests/fixtures/mcpRegistration.js";
import { chmod, readFile, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { registerMcpClient } from "./McpClientRegistration.js";
import { parseGooseConfigurationYaml } from "./GooseConfigurationYaml.js";
import { clientConfigurationRecordSchema } from "./ClientConfigurationValues.js";

let resources: ArtifactResourceScope;
beforeEach(() => {
  resources = new ArtifactResourceScope();
});
afterEach(async () => {
  await resources.close();
});
const launcher = {
  command: "/fixture/server path",
  args: ["", "a'b", "--mcp"],
};
const settingsFixture = registrationSettingsFixture("rea-native-registration-");

it.each([
  {
    format: "json",
    id: "cursor",
    text: '{"mcpServers":{"rea":{"url":"https://fixture.invalid","type":"http","env":{"KEEP":"1"},"enabled":false}}}',
    expected: {
      type: undefined,
      command: launcher.command,
      args: launcher.args,
      env: { KEEP: "1" },
      enabled: false,
    },
  },
  {
    format: "fx",
    id: "fx",
    text: '{"mcp":{"rea":{"url":"https://fixture.invalid","type":"http","environment":{"KEEP":"1"},"enabled":false}}}',
    expected: {
      type: "local",
      command: [launcher.command, ...launcher.args],
      environment: { KEEP: "1" },
      enabled: false,
    },
  },
  {
    format: "kilo",
    id: "kilo-code",
    text: '{"mcp":{"rea":{"url":"https://fixture.invalid","type":"remote","environment":{"KEEP":"1"},"enabled":false}}}',
    expected: {
      type: "local",
      command: [launcher.command, ...launcher.args],
      environment: { KEEP: "1" },
      enabled: false,
    },
  },
  {
    format: "zed",
    id: "zed",
    text: '{"context_servers":{"rea":{"url":"https://fixture.invalid","type":"http","env":{"KEEP":"1"},"enabled":false}}}',
    expected: {
      source: undefined,
      type: "http",
      command: launcher.command,
      args: launcher.args,
      env: { KEEP: "1" },
      enabled: false,
    },
  },
] as const)(
  "publishes native $format launcher facts without retaining obsolete remote selection",
  async ({ format, id, text, expected }) => {
    const { path } = await settingsFixture(text);
    const result = await registerMcpClientOnHost(
      globalClient(path, format, id),
      launcher,
      undefined,
      resources,
    );
    expect(result.ok ? result.value : result.error).toMatchObject({
      status: "configured",
    });
    const document = JSON.parse(await readFile(path, "utf8"));
    const key =
      format === "json"
        ? "mcpServers"
        : format === "zed"
          ? "context_servers"
          : "mcp";
    const entry = document[key].rea;
    expect(entry).not.toHaveProperty("url");
    for (const [key, value] of Object.entries(expected)) {
      if (value === undefined) expect(entry).not.toHaveProperty(key);
      else expect(entry[key]).toEqual(value);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "secures fx permissions on owned directory and staged file, including a semantic no-op",
  async () => {
    const { path, directory } = await settingsFixture(
      '{"mcp":{"rea":{"type":"local","command":["/fixture/server path","","a\'b","--mcp"],"enabled":true}}}',
    );
    await chmod(directory, 0o755);
    await chmod(path, 0o644);
    const client = {
      ...globalClient(path, "fx", "fx"),
      privateProfile: { home: tmpdir() },
    } as const;
    const result = await registerMcpClientOnHost(
      client,
      launcher,
      undefined,
      resources,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        status: "configured",
        permissions: {
          kind: "verified_posix_modes",
          directoryMode: 0o700,
          fileMode: 0o600,
        },
      },
    });
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const before = await stat(path);
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({
      ok: true,
      value: { status: "unchanged" },
    });
    expect((await stat(path)).ino).toBe(before.ino);
  },
);

it.each([
  {
    name: "V1 explicit disable",
    text: '{"mcp":{"rea":{"type":"local","command":["old"],"enabled":false,"environment":{"KEEP":"1"}}}}',
    native: false,
  },
  {
    name: "V1 disabled flag without enabled override",
    text: '{"mcp":{"rea":{"type":"local","command":["old"],"disabled":true,"environment":{"KEEP":"1"}}}}',
    native: false,
    disabledOnly: true,
  },
  {
    name: "native V2 explicit disable",
    text: '{"mcp":{"servers":{"rea":{"type":"local","command":["old"],"disabled":true,"environment":{"KEEP":"1"}}}}}',
    native: true,
  },
  {
    name: "V1 disable migrated into native V2",
    text: '{"mcp":{"rea":{"type":"local","command":["old"],"enabled":false,"environment":{"KEEP":"1"}},"servers":{"peer":{"type":"local","command":["peer"]}}}}',
    native: true,
  },
  {
    name: "V1 disabled fallback migrated into native V2",
    text: '{"mcp":{"rea":{"type":"local","command":["old"],"disabled":true,"environment":{"KEEP":"1"}},"servers":{"peer":{"type":"local","command":["peer"]}}}}',
    native: true,
  },
])(
  "retains OpenCode activation policy from $name",
  async ({ text, native, ...control }) => {
    const { path } = await settingsFixture(text);
    const result = await registerMcpClientOnHost(
      globalClient(path, "opencode", "opencode"),
      launcher,
      undefined,
      resources,
    );
    expect(result.ok ? result.value : result.error).toMatchObject({
      status: "configured",
    });
    const document = JSON.parse(await readFile(path, "utf8"));
    const entry = native ? document.mcp.servers.rea : document.mcp.rea;
    expect(entry.command).toEqual([launcher.command, ...launcher.args]);
    expect(entry.environment).toEqual({ KEEP: "1" });
    if (native) {
      expect(entry.disabled).toBe(true);
      expect(document.mcp).not.toHaveProperty("rea");
    } else if ("disabledOnly" in control) {
      expect(entry.disabled).toBe(true);
      expect(entry.enabled).not.toBe(true);
    } else expect(entry.enabled).toBe(false);
  },
);

it.each([false, true])(
  "preserves the effective OpenCode policy tokens when a native row exists=%s",
  async (native) => {
    const row = (id: string) =>
      `{"type":"local","command":["old"],"enabled":false,"future_policy":{"id":${id}}}`;
    const table = native ? `"rea":${row("9007199254740997")}` : "";
    const original = `{"mcp":{"rea":${row("9007199254740995")},"rea":${row("9007199254740993")},"servers":{${table}}}}`;
    const { path } = await settingsFixture(original);
    const client = globalClient(path, "opencode", "opencode");
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "configured" } });
    const written = await readFile(path, "utf8");
    expect(written.match(/900719925474099\d/gu)).toEqual([
      native ? "9007199254740997" : "9007199254740993",
    ]);
    const { mcp } = JSON.parse(written);
    expect(mcp).not.toHaveProperty("rea");
    expect(mcp.servers.rea.command).toEqual([
      launcher.command,
      ...launcher.args,
    ]);
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "unchanged" } });
  },
);

it.each([
  { name: "empty entry", entry: "{}", enabled: true, envs: {} },
  {
    name: "explicit policy",
    entry: '{ enabled: false, timeout: 15, envs: { KEEP: "1" } }',
    enabled: false,
    envs: { KEEP: "1" },
  },
  {
    name: "native leading-zero string through the environment alias",
    entry: "{ enabled: false, env: { KEEP: 0123 } }",
    enabled: false,
    envs: { KEEP: "0123" },
  },
])(
  "retains native Goose defaults and explicit policy for $name",
  async ({ entry, enabled, envs }) => {
    const { path } = await settingsFixture(
      `extensions:\n  rea: ${entry}\nfeature: on\n`,
    );
    expect(
      await registerMcpClientOnHost(
        globalClient(path, "goose", "goose"),
        launcher,
        undefined,
        resources,
      ),
    ).toMatchObject({ ok: true });
    const document = clientConfigurationRecordSchema.parse(
      parseGooseConfigurationYaml(await readFile(path, "utf8")),
    );
    expect(document.feature).toBe("on");
    expect(document.extensions).toMatchObject({
      rea: {
        name: "rea",
        type: "stdio",
        cmd: launcher.command,
        args: launcher.args,
        enabled,
        envs,
      },
    });
    expect(document.extensions).not.toHaveProperty("rea.env");
  },
);

it.runIf(process.platform === "win32")(
  "reports native Windows mode requests without claiming ACL verification",
  async () => {
    const { path } = await settingsFixture("{}");
    const client = {
      ...globalClient(path, "fx", "fx"),
      privateProfile: { home: tmpdir() },
    } as const;
    const result = await registerMcpClientOnHost(
      client,
      launcher,
      undefined,
      resources,
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        permissions: {
          kind: "requested_windows_modes",
          requestedDirectoryMode: 0o700,
          requestedFileMode: 0o600,
          aclVerification: "unavailable",
        },
      },
    });
    const published = await readFile(path, "utf8");
    expect(JSON.parse(published).mcpServers.rea.command).toEqual([
      launcher.command,
      ...launcher.args,
    ]);
    const before = await stat(path);
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "unchanged" } });
    expect(await readFile(path, "utf8")).toBe(published);
    expect((await stat(path)).ino).toBe(before.ino);
  },
);

const copilotProject = (path: string, directory: string) => ({
  ...globalClient(path, "copilot_cli_project", "github-copilot-cli"),
  scope: "project" as const,
  projectRoot: directory,
  readOnlyConfigPaths: [],
});
const oldCopilotEntry = {
  type: "stdio",
  command: "npx",
  args: ["-y", "rea-agents@5.0.0", "mcp"],
  tools: ["keep"],
};
const newCopilotLauncher = {
  command: "npx",
  args: ["-y", "rea-agents@latest", "mcp"],
};
it.each([
  { form: "bare", extra: {}, wrapped: false, tool: "bare" },
  {
    form: "inactive bare",
    extra: { mcpServers: {} },
    wrapped: true,
    tool: "bare",
  },
  {
    form: "both owned",
    extra: { mcpServers: { rea: oldCopilotEntry } },
    wrapped: true,
    tool: "keep",
  },
])(
  "keeps one owned registration in a mixed Copilot project with $form entries",
  async ({ extra, wrapped, tool }) => {
    const siblings = { peer: null, $schema: "project.json" };
    const original = JSON.stringify({
      ...siblings,
      rea: { ...oldCopilotEntry, tools: ["bare"] },
      ...extra,
    });
    const { path, directory } = await settingsFixture(original);
    const register = () =>
      registerMcpClientOnHost(
        copilotProject(path, directory),
        newCopilotLauncher,
        undefined,
        resources,
      );
    expect(await register()).toMatchObject({
      ok: true,
      value: { status: "configured" },
    });
    const rea = { ...oldCopilotEntry, ...newCopilotLauncher, tools: [tool] };
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...siblings,
      ...(wrapped ? { mcpServers: { rea } } : { rea }),
    });
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    expect(await register()).toMatchObject({
      ok: true,
      value: { status: "unchanged" },
    });
  },
);

it("leaves a foreign duplicate behind an owned Copilot project entry untouched", async () => {
  const owned = JSON.stringify(oldCopilotEntry);
  const original = `{"rea":{"command":"foreign"},"rea":${owned},"mcpServers":{"rea":${owned}}}`;
  const { path, directory } = await settingsFixture(original);
  const result = await registerMcpClientOnHost(
    copilotProject(path, directory),
    newCopilotLauncher,
    undefined,
    resources,
  );
  expect(result).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("ownership") },
  });
  expect(await readFile(path, "utf8")).toBe(original);
});

it.each([false, true])(
  "preserves effective Copilot policy tokens with an existing wrapped entry=%s",
  async (wrapped) => {
    const row = (id: string) =>
      `${JSON.stringify(oldCopilotEntry).slice(0, -1)},"metadata":{"id":${id},"scale":1e+03}}`;
    const table = wrapped ? `"rea":${row("9007199254740997")}` : "";
    const original = `{"rea":${row("9007199254740995")},"rea":${row("9007199254740993")},"mcpServers":{${table}}}`;
    const { path, directory } = await settingsFixture(original);
    const register = () =>
      registerMcpClientOnHost(
        copilotProject(path, directory),
        newCopilotLauncher,
        undefined,
        resources,
      );
    expect(await register()).toMatchObject({
      ok: true,
      value: { status: "configured" },
    });
    const written = await readFile(path, "utf8");
    expect(written.match(/900719925474099\d/gu)).toEqual([
      wrapped ? "9007199254740997" : "9007199254740993",
    ]);
    expect(written).toContain("1e+03");
    const document = JSON.parse(written);
    expect(document).not.toHaveProperty("rea");
    expect(document.mcpServers.rea).toMatchObject(newCopilotLauncher);
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    expect(await register()).toMatchObject({
      ok: true,
      value: { status: "unchanged" },
    });
  },
);

it.each([
  { rea: { command: "old" }, peer: null },
  { $schema: "project.json", rea: { url: "https://fixture.invalid" } },
  { rea: { command: "old" }, mcpServers: {} },
  { rea: { type: "stdio" } },
  { rea: { type: "stdio" }, mcpServers: { rea: oldCopilotEntry } },
  { rea: oldCopilotEntry, mcpServers: { rea: { command: "other" } } },
  { rea: { command: "old" }, mcpServers: { rea: oldCopilotEntry } },
])(
  "leaves mixed Copilot entries with unverified ownership untouched",
  async (document) => {
    const original = JSON.stringify(document);
    const { path, directory } = await settingsFixture(original);
    const result = await registerMcpClientOnHost(
      copilotProject(path, directory),
      launcher,
      undefined,
      resources,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("ownership") },
    });
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.each([
  { format: "copilot_cli_project", scope: "project" },
  { format: "copilot_cli", scope: "global" },
] as const)(
  "rewrites admitted $scope Copilot JSONC to strict JSON even when its launcher already matches",
  async ({ format, scope }) => {
    const entry = {
      type: "stdio",
      command: launcher.command,
      args: launcher.args,
      env: { KEEP: "1" },
      tools: ["fixture"],
    };
    const original = `{\n// retained settings need native strict JSON\n"mcpServers":{"rea":${JSON.stringify(entry)},},\n}\n`;
    const { path, directory } = await settingsFixture(original);
    const registration = globalClient(path, format, "github-copilot-cli");
    const client =
      scope === "project"
        ? {
            ...registration,
            scope,
            projectRoot: directory,
            readOnlyConfigPaths: [],
          }
        : { ...registration, scope };
    const first = await registerMcpClientOnHost(
      client,
      launcher,
      undefined,
      resources,
    );
    expect(first).toMatchObject({ ok: true, value: { status: "configured" } });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      mcpServers: { rea: entry },
    });
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    const beforeRepeat = await stat(path);
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "unchanged" } });
    expect((await stat(path)).ino).toBe(beforeRepeat.ino);
  },
);

it.skipIf(process.platform === "win32")(
  "refuses to make the home folder private through a linked profile path",
  async () => {
    const { path, directory } = await settingsFixture("{}");
    await chmod(directory, 0o755);
    const links = await createTestTempDirectory("rea-private-profile-link-");
    await symlink(dirname(directory), join(links, "parent"));
    const linked = join(links, "parent", basename(directory), basename(path));
    const result = await registerMcpClientOnHost(
      {
        ...globalClient(linked, "fx", "fx"),
        privateProfile: { home: directory },
      },
      launcher,
      undefined,
      resources,
    );
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("home folder") },
    });
    expect((await stat(directory)).mode & 0o777).toBe(0o755);
    expect(await readFile(path, "utf8")).toBe("{}");
  },
);

it.skipIf(process.platform === "win32")(
  "retains the private directory close owner during a semantic no-op",
  async () => {
    const { path } = await settingsFixture("{}");
    const client = {
      ...globalClient(path, "fx", "fx"),
      privateProfile: { home: tmpdir() },
    } as const;
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true });
    const originalClose = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(async function (this: OwnedFileHandle) {
        if ((await this.handle.stat()).isDirectory())
          throw new Error("fixture private directory close denied");
        return originalClose.call(this);
      });
    try {
      const result = await registerMcpClientOnHost(
        client,
        launcher,
        undefined,
        resources,
      );
      expect(result).toMatchObject({
        ok: false,
        error: { cleanupIncomplete: true },
      });
      expect(resources.hasPending).toBe(true);
      await expect(resources.close()).rejects.toBeDefined();
      expect(resources.hasPending).toBe(true);
    } finally {
      close.mockRestore();
    }
    await resources.close();
    expect(resources.hasPending).toBe(false);
  },
);

it.each(["mcp", "mcpServers"])(
  "preserves Fx peers and selected metadata in a sole %s profile table",
  async (key) => {
    const previous = {
      type: "local",
      command: ["old", "old-argument"],
      environment: { KEEP: "1" },
      enabled: false,
      custom: { retained: true },
    };
    const original = {
      [key]: { rea: previous, peer: { command: "peer" } },
      theme: "dark",
    };
    const { path } = await settingsFixture(JSON.stringify(original));
    const result = await registerMcpClientOnHost(
      globalClient(path, "fx", "fx"),
      launcher,
      undefined,
      resources,
    );
    expect(result).toMatchObject({ ok: true, value: { status: "configured" } });
    const document = JSON.parse(await readFile(path, "utf8"));
    expect(document).toEqual({
      ...original,
      [key]: {
        peer: { command: "peer" },
        rea: { ...previous, command: [launcher.command, ...launcher.args] },
      },
    });
    const nativeServers = document.mcp ?? document.mcpServers;
    expect(nativeServers.peer).toEqual({ command: "peer" });
    expect(nativeServers.rea.environment).toEqual({ KEEP: "1" });
    expect(nativeServers.rea.enabled).toBe(false);
    expect(nativeServers.rea.command).toEqual([
      launcher.command,
      ...launcher.args,
    ]);
    const before = await stat(path);
    expect(
      await registerMcpClientOnHost(
        globalClient(path, "fx", "fx"),
        launcher,
        undefined,
        resources,
      ),
    ).toMatchObject({ ok: true, value: { status: "unchanged" } });
    expect((await stat(path)).ino).toBe(before.ino);
  },
);

it("creates Fx registrations in the native writer's mcpServers profile table", async () => {
  const { path } = await settingsFixture("{}");
  expect(
    await registerMcpClientOnHost(
      globalClient(path, "fx", "fx"),
      launcher,
      undefined,
      resources,
    ),
  ).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    mcpServers: {
      rea: {
        type: "local",
        command: [launcher.command, ...launcher.args],
        enabled: true,
      },
    },
  });
});

it.each([
  { mcp: {}, mcpServers: {} },
  {
    mcp: { legacy: { command: "legacy" } },
    mcpServers: { peer: { command: "peer" } },
  },
])(
  "refuses ambiguous Fx profile tables before backup or publication",
  async (document) => {
    const original = JSON.stringify(document);
    const { path } = await settingsFixture(original);
    const result = await registerMcpClientOnHost(
      globalClient(path, "fx", "fx"),
      launcher,
      undefined,
      resources,
    );
    expect(result.ok).toBe(false);
    if (result.ok)
      throw new Error("Expected ambiguous native profile admission to fail");
    expect(result.error.message).toContain("mcp");
    expect(result.error.message).toContain("mcpServers");
    expect(await readFile(path, "utf8")).toBe(original);
    await expect(readFile(`${path}.rea.backup`, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it.each(["mcp", "mcpServers"])(
  "rewrites Fx %s JSONC to native JSON even when the launcher already matches",
  async (key) => {
    const entry = {
      type: "local",
      command: [launcher.command, ...launcher.args],
      enabled: false,
      environment: { KEEP: "1" },
    };
    const original = `{\n// retained source needs strict Fx JSON\n"${key}":{"rea":${JSON.stringify(entry)},"peer":{"command":"peer"},},\n"theme":"dark",\n}\n`;
    const { path } = await settingsFixture(original);
    const client = globalClient(path, "fx", "fx");
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "configured" } });
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      [key]: { rea: entry, peer: { command: "peer" } },
      theme: "dark",
    });
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    const beforeRepeat = await stat(path);
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toMatchObject({ ok: true, value: { status: "unchanged" } });
    expect((await stat(path)).ino).toBe(beforeRepeat.ino);
  },
);
