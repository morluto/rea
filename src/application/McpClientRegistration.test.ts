import {
  globalClient,
  registerMcpClientOnHost,
  registrationSettingsFixture,
  registerMcpClientsOnHost,
} from "../../tests/fixtures/mcpRegistration.js";
import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { ok } from "../domain/result.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
let resources: ArtifactResourceScope;
beforeEach(() => {
  resources = new ArtifactResourceScope();
});
import { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";
import { mcpClientRegistrationWritten } from "./McpClientRegistration.js";
import { resolveMcpRegistrationClients } from "./McpRegistrationCatalog.js";
import { withClientConfigurationTransaction } from "./ClientConfigurationTransaction.js";

const register = (
  path: string,
  launcher: { command: string; args: readonly string[] },
  signal?: AbortSignal,
) => registerMcpClientOnHost(globalClient(path), launcher, signal, resources);
import { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";
import * as regularReads from "../process/RegularFileRead.js";

const launcher = {
  command: "/fixture/server path",
  args: ["", "a'b", "--mcp"],
};

it("registers Cline CLI in the settings file selected by its environment", async () => {
  const home = await createTestTempDirectory("rea-cline-location-");
  const cases = [
    {
      environment: {
        CLINE_MCP_SETTINGS_PATH: `  ${join(home, "selected.json")}  `,
        CLINE_DATA_DIR: join(home, "data-ignored"),
        CLINE_DIR: join(home, "dir-ignored"),
      },
      expected: join(home, "selected.json"),
    },
    {
      environment: {},
      expected: join(
        home,
        ".cline",
        "data",
        "settings",
        "cline_mcp_settings.json",
      ),
    },
    {
      environment: {
        CLINE_MCP_SETTINGS_PATH: " ",
        CLINE_DATA_DIR: ` ${join(home, "custom-data")} `,
        CLINE_DIR: join(home, "dir-ignored"),
      },
      expected: join(
        home,
        "custom-data",
        "settings",
        "cline_mcp_settings.json",
      ),
    },
    {
      environment: {
        CLINE_DATA_DIR: " ",
        CLINE_DIR: ` ${join(home, "custom-cline")} `,
      },
      expected: join(
        home,
        "custom-cline",
        "data",
        "settings",
        "cline_mcp_settings.json",
      ),
    },
    {
      environment: {
        CLINE_MCP_SETTINGS_PATH: " ",
        CLINE_DATA_DIR: " ",
        CLINE_DIR: " ",
      },
      expected: join(
        home,
        ".cline",
        "data",
        "settings",
        "cline_mcp_settings.json",
      ),
      unchanged: true,
    },
  ];
  for (const { environment, expected, unchanged } of cases) {
    const resolved = await resolveMcpRegistrationClients(
      {
        agents: ["cline-cli"],
        global: true,
        home,
        cwd: home,
        platform: process.platform,
        environment,
      },
      resources,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw resolved.error;
    const client = resolved.value[0];
    expect(client?.configPath).toBe(expected);
    if (client === undefined)
      throw new Error("Missing selected Cline CLI client");
    expect(
      await registerMcpClientOnHost(client, launcher, undefined, resources),
    ).toEqual(
      ok({
        status: unchanged ? "unchanged" : "configured",
        configPath: expected,
      }),
    );
    expect(JSON.parse(await readFile(expected, "utf8"))).toMatchObject({
      mcpServers: { rea: launcher },
    });
  }
});

it("resolves Cline CLI home using its native environment precedence", async () => {
  const cases = [
    {
      environment: { HOME: " C:\\home ", USERPROFILE: "D:\\profile" },
      expected: "C:\\home\\.cline\\data\\settings\\cline_mcp_settings.json",
    },
    {
      environment: { HOME: " ~ ", USERPROFILE: " D:\\profile " },
      expected: "D:\\profile\\.cline\\data\\settings\\cline_mcp_settings.json",
    },
    {
      environment: {
        HOME: " ",
        USERPROFILE: " ",
        HOMEDRIVE: " E: ",
        HOMEPATH: " \\users\\drive ",
      },
      expected:
        "E:\\users\\drive\\.cline\\data\\settings\\cline_mcp_settings.json",
    },
    {
      environment: { HOME: "relative-home" },
      expected:
        "C:\\working\\relative-home\\.cline\\data\\settings\\cline_mcp_settings.json",
    },
  ];
  for (const { environment, expected } of cases) {
    const resolved = await resolveMcpRegistrationClients(
      {
        agents: ["cline-cli"],
        global: true,
        home: "D:\\fallback",
        cwd: "C:\\working",
        platform: "win32",
        environment,
      },
      resources,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value[0]?.configPath).toBe(expected);
  }
});

it("uses Cline's literal fallback for an empty POSIX HOME and refuses unknown system home", async () => {
  const selection = {
    agents: ["cline-cli"],
    global: true,
    home: "/account/home",
    cwd: "/work",
    platform: "linux" as const,
  };
  const empty = await resolveMcpRegistrationClients(
    { ...selection, environment: { HOME: "" } },
    resources,
  );
  expect(empty.ok).toBe(true);
  if (!empty.ok) throw empty.error;
  expect(empty.value[0]?.configPath).toBe(
    "/work/~/.cline/data/settings/cline_mcp_settings.json",
  );
  const unknown = await resolveMcpRegistrationClients(
    { ...selection, environment: { USERPROFILE: " " } },
    resources,
  );
  expect(unknown.ok).toBe(false);
  if (unknown.ok) throw new Error("Expected unknown Cline home to be rejected");
  expect(unknown.error.message).toContain(
    "Cannot determine Cline CLI's system home",
  );
  for (const environment of [
    { HOMEDRIVE: " ", HOMEPATH: "C:\\wrong" },
    { HOME: "~" },
  ]) {
    const windowsUnknown = await resolveMcpRegistrationClients(
      {
        ...selection,
        platform: "win32",
        cwd: "C:\\work",
        home: "C:\\wrong",
        environment,
      },
      resources,
    );
    expect(windowsUnknown.ok).toBe(false);
  }
  const override = await resolveMcpRegistrationClients(
    {
      ...selection,
      environment: { USERPROFILE: " ", CLINE_DIR: "/selected/cline" },
    },
    resources,
  );
  expect(override.ok).toBe(true);
  if (!override.ok) throw override.error;
  expect(override.value[0]?.configPath).toBe(
    "/selected/cline/data/settings/cline_mcp_settings.json",
  );
});

it("selects Goose, Zed and Cline extension native settings paths for their platforms and overrides", async () => {
  const cases = [
    {
      agent: "goose",
      platform: "linux" as const,
      environment: { GOOSE_PATH_ROOT: "/isolated", XDG_CONFIG_HOME: "/custom" },
      expected: "/isolated/config/config.yaml",
    },
    {
      agent: "goose",
      platform: "darwin" as const,
      environment: { GOOSE_PATH_ROOT: "relative", XDG_CONFIG_HOME: "/custom" },
      expected: "/custom/goose/config.yaml",
    },
    {
      agent: "goose",
      platform: "linux" as const,
      environment: { XDG_CONFIG_HOME: "relative" },
      expected: "/home/user/.config/goose/config.yaml",
    },
    {
      agent: "zed",
      platform: "darwin" as const,
      environment: { XDG_CONFIG_HOME: "/custom" },
      expected: "/home/user/.config/zed/settings.json",
    },
    {
      agent: "zed",
      platform: "linux" as const,
      environment: { XDG_CONFIG_HOME: "/custom" },
      expected: "/custom/zed/settings.json",
    },
    {
      agent: "zed",
      platform: "linux" as const,
      environment: { XDG_CONFIG_HOME: "relative" },
      expected: "/home/user/.config/zed/settings.json",
    },
    {
      agent: "cline",
      platform: "linux" as const,
      environment: { VSCODE_APPDATA: "/vscode-data" },
      expected:
        "/vscode-data/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    },
    {
      agent: "cline",
      platform: "darwin" as const,
      environment: { VSCODE_PORTABLE: "/portable" },
      expected:
        "/portable/user-data/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
    },
  ];
  for (const { agent, platform, environment, expected } of cases) {
    const resolved = await resolveMcpRegistrationClients(
      {
        agents: [agent],
        global: true,
        home: "/home/user",
        cwd: "/work",
        platform,
        environment,
      },
      resources,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) throw resolved.error;
    expect(resolved.value[0]?.configPath).toBe(expected);
  }
});

it("refuses global Junie registration when known configuration disables or obscures default MCP locations", async () => {
  const home = await createTestTempDirectory("rea-junie-selection-");
  await mkdir(join(home, ".junie"));
  const config = join(home, ".junie", "config.json");
  const registration = join(home, ".junie", "mcp", "mcp.json");
  const register = async (environment: NodeJS.ProcessEnv) => {
    const selected = await resolveMcpRegistrationClients(
      {
        agents: ["junie"],
        global: true,
        home,
        cwd: home,
        platform: process.platform,
        environment,
      },
      resources,
    );
    if (!selected.ok) throw selected.error;
    const [client] = selected.value;
    if (client === undefined) throw new Error("Junie was not selected");
    return registerMcpClientOnHost(client, launcher, undefined, resources);
  };
  await writeFile(config, JSON.stringify({ "mcp-default-locations": false }));
  expect(await register({})).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("disables its default MCP") },
  });
  await expect(lstat(registration)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    await register({ JUNIE_CONFIG_DEFAULT_LOCATIONS: "false" }),
  ).toMatchObject({ ok: true });
  expect(
    await register({
      JUNIE_CONFIG_DEFAULT_LOCATIONS: "false",
      JUNIE_MCP_DEFAULT_LOCATIONS: "false",
    }),
  ).toMatchObject({ ok: false });
  expect(
    await register({ JUNIE_CONFIG_LOCATION: "/fixture/extra.json" }),
  ).toMatchObject({ ok: false });
  await writeFile(config, JSON.stringify({ "mcp-default-locations": true }));
  expect(await register({})).toMatchObject({ ok: true });
  await writeFile(config, JSON.stringify({ "mcp-default-locations": "no" }));
  expect(await register({})).toMatchObject({ ok: false });
  for (const source of [
    '{ // comment\n "mcp-default-locations": true }',
    '{ "mcp-default-locations": true, }',
    " ",
  ]) {
    await writeFile(config, source);
    expect(await register({})).toMatchObject({ ok: false });
  }
});

it("selects an absolute JUNIE_HOME and refuses a relative one before writing", async () => {
  const home = await createTestTempDirectory("rea-junie-home-");
  const select = (JUNIE_HOME: string) =>
    resolveMcpRegistrationClients(
      {
        agents: ["junie"],
        global: true,
        home,
        cwd: home,
        platform: process.platform,
        environment: { JUNIE_HOME },
      },
      resources,
    );
  const selectedHome = join(home, "selected-junie");
  const absolute = await select(selectedHome);
  if (!absolute.ok) throw absolute.error;
  expect(absolute.value[0]?.configPath).toBe(
    join(selectedHome, "mcp", "mcp.json"),
  );
  const relative = await select("selected-junie");
  expect(relative).toMatchObject({
    ok: false,
    error: {
      message:
        "JUNIE_HOME is relative, so the location Junie reads depends on its working directory. Set an absolute JUNIE_HOME before configuring Junie.",
    },
  });
  await expect(
    lstat(join(home, "selected-junie", "mcp")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});
const settingsFixture = registrationSettingsFixture("rea-amp-writer-");

afterEach(async () => {
  vi.restoreAllMocks();
  await resources.close();
});

describe("Selected argv and client metadata preservation", () => {
  it("preserves every peer and entry metadata while publishing exact argv with a private backup", async () => {
    const document = {
      "amp.mcpServers": {
        rea: {
          command: "old",
          args: ["old"],
          env: { KEEP: "value" },
          enabled: false,
          custom: [1, null],
        },
        other: { url: "http://fixture.invalid", custom: true },
        ["__proto__"]: { metadata: "preserved own key" },
      },
      theme: "dark",
      nested: { value: [false, "preserved"] },
    };
    const original = JSON.stringify(document);
    const { path, directory } = await settingsFixture(original);
    const result = await register(path, launcher);
    expect(result).toEqual(
      ok({
        status: "configured",
        configPath: path,
        backupPath: `${path}.rea.backup`,
      }),
    );
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      ...document,
      "amp.mcpServers": {
        ...document["amp.mcpServers"],
        rea: { ...document["amp.mcpServers"].rea, ...launcher },
      },
    });
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    expect((await stat(`${path}.rea.backup`)).mode & 0o777).toBe(0o600);
    expect(
      (await readdir(directory)).some((name) =>
        name.startsWith(".rea-config-"),
      ),
    ).toBe(false);
    const beforeRepeat = await stat(path);
    const contents = await readdir(directory);
    expect(await register(path, launcher)).toEqual(
      ok({ status: "unchanged", configPath: path }),
    );
    expect(await stat(path)).toMatchObject({
      ino: beforeRepeat.ino,
      mtimeMs: beforeRepeat.mtimeMs,
    });
    expect(await readdir(directory)).toEqual(contents);
  });

  it("creates absent parent directories and replaces scalar entries only when explicitly requested", async () => {
    const fixture = await settingsFixture();
    const path = join(fixture.directory, "new", "settings.json");
    expect(await register(path, launcher)).toEqual(
      ok({ status: "configured", configPath: path }),
    );
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      "amp.mcpServers": { rea: launcher },
    });
    const scalar = '{"amp.mcpServers":{"rea":false,"other":7}}';
    await writeFile(fixture.path, scalar);
    expect((await register(fixture.path, launcher)).ok).toBe(true);
    expect(
      JSON.parse(await readFile(fixture.path, "utf8"))["amp.mcpServers"],
    ).toEqual({ rea: launcher, other: 7 });
    expect(await readFile(`${fixture.path}.rea.backup`, "utf8")).toBe(scalar);
  });

  it.each([
    "{",
    "null",
    "[]",
    '{"amp.mcpServers":null}',
    '{"amp.mcpServers":[]}',
  ])(
    "refuses malformed settings %s before backups or writes",
    async (original) => {
      const { path, directory } = await settingsFixture(original);
      const result = await register(path, launcher);
      expect(result.ok).toBe(false);
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await readdir(directory)).toEqual(["settings.json"]);
    },
  );

  it("rejects an empty executable before file writes", async () => {
    const { path, directory } = await settingsFixture();
    const result = await register(path, { command: "", args: [] });
    expect(result.ok).toBe(false);
    expect(await readdir(directory)).toEqual([]);
  });

  it("retains a first backup and selects a matching recovery snapshot for later edits", async () => {
    const { path } = await settingsFixture('{"theme":"first"}');
    await register(path, launcher);
    const secondOriginal = await readFile(path, "utf8");
    const result = await register(path, { command: "next", args: [] });
    expect(result.ok && result.value.backupPath).toMatch(/\.recovery$/);
    if (!result.ok || result.value.backupPath === undefined)
      throw new Error("Missing recovery backup");
    expect(await readFile(result.value.backupPath, "utf8")).toBe(
      secondOriginal,
    );
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(
      '{"theme":"first"}',
    );
  });
  it.skipIf(process.platform === "win32")(
    "preserves an independent recovery snapshot when the first backup is a hard link",
    async () => {
      const original = '{"theme":"first"}';
      const { path } = await settingsFixture(original);
      await chmod(path, 0o644);
      await link(path, `${path}.rea.backup`);
      const result = await register(path, launcher);
      expect(result.ok && result.value.backupPath).toMatch(/\.recovery$/);
      if (!result.ok || result.value.backupPath === undefined)
        throw new Error("Missing recovery backup");
      expect((await stat(result.value.backupPath)).mode & 0o777).toBe(0o600);
      expect((await stat(`${path}.rea.backup`)).mode & 0o777).toBe(0o644);
      await writeFile(path, '{"theme":"edited"}');
      expect(await readFile(result.value.backupPath, "utf8")).toBe(original);
    },
  );
  it("refuses malformed UTF-8 and an occupied backup without replacing source facts", async () => {
    const { path, directory } = await settingsFixture();
    const invalid = Buffer.from([0x7b, 0xff, 0x7d]);
    await writeFile(path, invalid);
    expect((await register(path, launcher)).ok).toBe(false);
    expect((await readFile(path)).equals(invalid)).toBe(true);
    expect(await readdir(directory)).toEqual(["settings.json"]);
    await writeFile(path, "{}");
    await symlink(path, `${path}.rea.backup`);
    expect((await register(path, launcher)).ok).toBe(false);
    expect(await readFile(path, "utf8")).toBe("{}");
  });
});

describe("Registration cancellation and mixed outcomes", () => {
  it("checks cancellation before side effects and after publication settles", async () => {
    const { path, directory } = await settingsFixture();
    const before = new AbortController();
    before.abort("before registration");
    expect(await register(path, launcher, before.signal)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(await readdir(directory)).toEqual([]);
    const after = new AbortController();
    const write = ClientConfigurationPublication.write;
    vi.spyOn(ClientConfigurationPublication, "write").mockImplementation(
      async (...args) => {
        const publication = await write(...args);
        after.abort("after publication");
        return publication;
      },
    );
    const result = await register(path, launcher, after.signal);
    expect(result.ok ? undefined : result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      diagnostics: { configured: true },
    });
    expect(mcpClientRegistrationWritten(result)).toBe(true);
    expect(
      mcpClientRegistrationWritten(
        await register(path, launcher, before.signal),
      ),
    ).toBe(false);
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
      "amp.mcpServers": { rea: launcher },
    });
    expect(await readdir(directory)).toEqual(["settings.json"]);
  });
});

describe("Registration cancellation with independent failures", () => {
  it("retains a physical readback failure and late cancellation before stopping siblings", async () => {
    const first = await settingsFixture("{}");
    const second = await settingsFixture("{}");
    const controller = new AbortController();
    const reason = { operator: "stop after readback" };
    const physical = Object.assign(new Error("readback failed"), {
      code: "EIO",
    });
    vi.spyOn(regularReads, "readRegularFileText").mockImplementationOnce(
      async () => {
        controller.abort(reason);
        throw physical;
      },
    );
    const outcomes = await registerMcpClientsOnHost(
      [globalClient(first.path), globalClient(second.path)],
      launcher,
      controller.signal,
      resources,
    );
    const firstOutcome = outcomes[0];
    if (firstOutcome?.status !== "completed" || firstOutcome.result.ok)
      throw new Error("Expected a readback failure");
    expect(firstOutcome.result.error.cause).toBe(physical);
    expect(firstOutcome.result.error.secondaryFailures).toEqual([
      expect.objectContaining({
        _tag: "AnalysisCancelledError",
        cause: reason,
      }),
    ]);
    expect(outcomes[1]).toMatchObject({ status: "not_started" });
    expect(await readFile(first.path, "utf8")).toBe("{}");
    expect(await readFile(second.path, "utf8")).toBe("{}");
  });

  it("retains cancellation and the cleanup lease when published staging cannot close", async () => {
    const first = await settingsFixture();
    const second = await settingsFixture("{}");
    const controller = new AbortController();
    const reason = { operator: "stop during staging cleanup" };
    const cleanup = new Error("staging close denied");
    const close = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockImplementation(async function (this: OwnedStagedOutput) {
        if (this.directory.startsWith(first.directory + sep)) {
          controller.abort(reason);
          throw cleanup;
        }
        throw new Error("Unexpected staging owner");
      });
    const outcomes = await registerMcpClientsOnHost(
      [globalClient(first.path), globalClient(second.path)],
      launcher,
      controller.signal,
      resources,
    );
    const firstOutcome = outcomes[0];
    if (firstOutcome?.status !== "completed" || firstOutcome.result.ok)
      throw new Error("Expected a cleanup failure");
    expect(firstOutcome.result.error).toMatchObject({
      cleanupIncomplete: true,
      diagnostics: { configured: true },
      secondaryFailures: [{ _tag: "AnalysisCancelledError", cause: reason }],
    });
    expect(firstOutcome.result.error.cleanupResources).toEqual([
      expect.stringContaining(first.directory),
    ]);
    expect(outcomes[1]).toMatchObject({ status: "not_started" });
    expect(JSON.parse(await readFile(first.path, "utf8"))).toEqual({
      "amp.mcpServers": { rea: launcher },
    });
    expect(await readFile(second.path, "utf8")).toBe("{}");
    close.mockRestore();
    await resources.close();
    expect(firstOutcome.result.error.cleanupIncomplete).toBe(false);
  });
});

describe("Registration cancellation and sibling outcomes", () => {
  it("cancels queued registration after the existing transaction settles", async () => {
    const { path } = await settingsFixture("{}");
    const transaction = phaseGate();
    const first = withClientConfigurationTransaction(path, () =>
      transaction.hold(),
    );
    try {
      await transaction.reached(first, "registration transaction");
      const controller = new AbortController();
      const queued = register(path, launcher, controller.signal);
      controller.abort("queued cancellation");
      transaction.release();
      await first;
      expect(await queued).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisCancelledError" },
      });
      expect(await readFile(path, "utf8")).toBe("{}");
    } finally {
      transaction.release();
      await first;
    }
  });

  it("keeps successful siblings after ordinary failures and marks work not started after cancellation", async () => {
    const bad = await settingsFixture("null");
    const good = await settingsFixture("{}");
    const clients = [
      globalClient(bad.path),
      globalClient(good.path, "json", "cursor"),
    ];
    const outcomes = await registerMcpClientsOnHost(
      clients,
      launcher,
      undefined,
      resources,
    );
    expect(outcomes).toMatchObject([
      { status: "completed", result: { ok: false } },
      {
        status: "completed",
        result: { ok: true, value: { status: "configured" } },
      },
    ]);
    const controller = new AbortController();
    controller.abort("before batch");
    const cancelled = await registerMcpClientsOnHost(
      clients,
      launcher,
      controller.signal,
      resources,
    );
    expect(cancelled).toMatchObject([
      {
        status: "completed",
        result: { ok: false, error: { _tag: "AnalysisCancelledError" } },
      },
      { status: "not_started" },
    ]);
    expect(await readFile(bad.path, "utf8")).toBe("null");
    const late = new AbortController();
    const write = ClientConfigurationPublication.write;
    vi.spyOn(ClientConfigurationPublication, "write").mockImplementation(
      async (...args) => {
        const publication = await write(...args);
        late.abort("published first sibling");
        return publication;
      },
    );
    const partial = await registerMcpClientsOnHost(
      [clients[1]!, clients[0]!],
      { command: "next", args: [] },
      late.signal,
      resources,
    );
    expect(partial).toMatchObject([
      {
        status: "completed",
        result: {
          ok: false,
          error: {
            _tag: "AnalysisCancelledError",
            diagnostics: { configured: true },
          },
        },
      },
      { status: "not_started" },
    ]);
    expect(
      JSON.parse(await readFile(good.path, "utf8")).mcpServers.rea.command,
    ).toBe("next");
  });
});

describe("Client registration publication recovery", () => {
  it("restores original bytes when owned readback fails", async () => {
    const original = '{"theme":"keep"}';
    const { path, directory } = await settingsFixture(original);
    vi.spyOn(regularReads, "readRegularFileText").mockRejectedValueOnce(
      new Error("fixture readback denied"),
    );
    const result = await register(path, launcher);
    expect(result.ok).toBe(false);
    expect(await readFile(path, "utf8")).toBe(original);
    expect(await readFile(`${path}.rea.backup`, "utf8")).toBe(original);
    expect(
      (await readdir(directory)).some((name) =>
        name.startsWith(".rea-config-"),
      ),
    ).toBe(false);
  });

  it("preserves an external replacement instead of rolling it back", async () => {
    const { path } = await settingsFixture('{"theme":"keep"}');
    const external = '{"theme":"external"}';
    const write = ClientConfigurationPublication.write;
    vi.spyOn(ClientConfigurationPublication, "write").mockImplementation(
      async (...args) => {
        const publication = await write(...args);
        await writeFile(path, external);
        return publication;
      },
    );
    expect((await register(path, launcher)).ok).toBe(false);
    expect(await readFile(path, "utf8")).toBe(external);
  });

  it("retains failed staging cleanup after projection while a later layered sibling settles", async () => {
    const first = await settingsFixture();
    const second = await settingsFixture("{}");
    const lower = join(second.directory, "lower.json");
    await writeFile(
      lower,
      '{"mcp":{"peer":{"type":"local","command":["peer"]}}}',
    );
    const originalClose = OwnedStagedOutput.prototype.close;
    const close = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockImplementation(async function (this: OwnedStagedOutput) {
        if (this.directory.startsWith(first.directory + sep))
          throw new Error("fixture first staging cleanup denied");
        return originalClose.call(this);
      });
    const originalRun = resources.run.bind(resources);
    let activeAdmission = false;
    let nestedAdmissions = 0;
    const admission = vi
      .spyOn(resources, "run")
      .mockImplementation(
        async <Value>(operation: () => Promise<Value>): Promise<Value> => {
          if (activeAdmission) {
            nestedAdmissions++;
            throw new Error(
              "A retained caller scope must not be admitted recursively",
            );
          }
          activeAdmission = true;
          try {
            return await originalRun(operation);
          } finally {
            activeAdmission = false;
          }
        },
      );
    try {
      let projected: readonly string[];
      {
        const clients = [
          globalClient(first.path),
          {
            ...globalClient(second.path, "kilo", "kilo-code"),
            configPaths: [lower, second.path],
          },
        ];
        const outcomes = await resources.run(() =>
          registerMcpClientsOnHost(clients, launcher, undefined, resources),
        );
        expect(outcomes).toMatchObject([
          {
            status: "completed",
            result: { ok: false, error: { cleanupIncomplete: true } },
          },
          {
            status: "completed",
            result: { ok: true, value: { status: "configured" } },
          },
        ]);
        projected = outcomes.map((outcome) =>
          outcome.status === "not_started"
            ? "not_started"
            : outcome.result.ok
              ? outcome.result.value.status
              : outcome.result.error._tag,
        );
      }
      expect(projected).toEqual(["ConfigurationError", "configured"]);
      expect(nestedAdmissions).toBe(0);
      expect(resources.hasPending).toBe(true);
      await expect(resources.close()).rejects.toBeDefined();
      expect(resources.hasPending).toBe(true);
      close.mockRestore();
      await resources.close();
      expect(resources.hasPending).toBe(false);
      expect(await readdir(first.directory)).toEqual(["settings.json"]);
      expect(
        JSON.parse(await readFile(second.path, "utf8")).mcp.rea.command,
      ).toEqual([launcher.command, ...launcher.args]);
    } finally {
      close.mockRestore();
      admission.mockRestore();
    }
  });

  it("resolves an owned configuration symlink to its selected file", async () => {
    const { path, directory } = await settingsFixture("{}");
    const alias = join(directory, "alias.json");
    await symlink(path, alias);
    const result = await register(alias, launcher);
    expect(result.ok).toBe(true);
    expect(
      JSON.parse(await readFile(path, "utf8"))["amp.mcpServers"].rea,
    ).toEqual(launcher);
    expect(await readFile(alias, "utf8")).toBe(await readFile(path, "utf8"));
  });
});

it("refuses a semantic no-op when the admitted file was replaced with identical bytes", async () => {
  const original = JSON.stringify({ "amp.mcpServers": { rea: launcher } });
  const { path } = await settingsFixture(original);
  const read = regularReads.readRegularFileTextSnapshot;
  let reads = 0;
  let replaced = false;
  vi.spyOn(regularReads, "readRegularFileTextSnapshot").mockImplementation(
    async (...args) => {
      if (++reads === 2) {
        await writeFile(`${path}.replacement`, original);
        await rename(`${path}.replacement`, path);
        replaced = true;
      }
      return read(...args);
    },
  );
  expect(await register(path, launcher)).toMatchObject({ ok: false });
  expect(replaced).toBe(true);
  expect(await readFile(path, "utf8")).toBe(original);
});

it("adds the schema version and canonicalizes a Muse legacy selector through MCP registration", async () => {
  const home = await createTestTempDirectory("rea-muse-legacy-registration-");
  const path = join(home, "settings.json");
  const original = {
    mcpServers: {
      peer: { command: "peer" },
      rea: {
        command: "old",
        transport: "stdio",
        env: { KEEP: "1" },
        cwd: "/fixture",
        required: false,
      },
    },
  };
  await writeFile(path, JSON.stringify(original));
  const result = await registerMcpClientOnHost(
    globalClient(path, "muse", "muse-code"),
    { command: "rea", args: ["mcp"] },
    undefined,
    resources,
  );
  expect(result.ok).toBe(true);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    ...original,
    schema_version: 1,
    mcpServers: {
      ...original.mcpServers,
      rea: {
        command: "rea",
        args: ["mcp"],
        type: "stdio",
        env: { KEEP: "1" },
        cwd: "/fixture",
        required: false,
      },
    },
  });
});
