import { existsSync } from "node:fs";
import { mkdir, readFile, rmdir, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import { parse } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { currentClientRegistrationCommand } from "../../../src/application/ClientRegistrationIdentity.js";
import { readClientRegistrationStatuses } from "../../../src/application/ClientRegistrationStatus.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../../src/application/SetupClientConfiguration.js";
import {
  resolveSupportedClients,
  supportedClients,
} from "../../../src/application/SupportedClients.js";
import {
  runUninstall,
  systemUninstallHost,
} from "../../../src/application/Uninstall.js";
import { existingMaintenanceScope } from "../../../src/application/UpdateMaintenance.js";
import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { clearClientLocationEnvironment } from "../../fixtures/clientEnvironment.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const platform = process.platform;
const command = currentClientRegistrationCommand({ platform });
const registration = { type: "local", command, enabled: true };
const foreign = { type: "local", command: ["/opt/other/rea", "mcp"] };
const claudeEntry = { command: command[0], args: command.slice(1) };

beforeEach(clearClientLocationEnvironment);
afterEach(() => vi.unstubAllEnvs());

const mimoRow = async (home: string, environment: NodeJS.ProcessEnv = {}) => {
  const row = (await resolveSupportedClients(home, platform, environment)).find(
    ({ name }) => name === "mimo_code",
  );
  if (row === undefined) throw new Error("MiMo Code row is missing");
  return row;
};

/** A home where MiMo Code has created its global configuration folder. */
const installedHome = async (prefix: string) => {
  const home = await createTestTempDirectory(prefix);
  const directory = join(home, ".config", "mimocode");
  await mkdir(directory, { recursive: true });
  return { home, directory, target: join(directory, "mimocode.jsonc") };
};

const doctor = async (
  home: string,
  environment: NodeJS.ProcessEnv = {},
  scope?: "user",
) =>
  (
    await readClientRegistrationStatuses(home, command[1], {
      platform,
      environment,
      ...(scope === undefined ? {} : { scope }),
    })
  ).find(({ client }) => client === "mimo_code");

const uninstall = async (home: string, environment: NodeJS.ProcessEnv = {}) =>
  (
    await runUninstall(
      false,
      systemUninstallHost(home, undefined, environment, platform),
    )
  ).items;

describe("MiMo Code configuration location", () => {
  it("writes mimocode.jsonc until another global file exists, as MiMo Code's writer does", async () => {
    const { home, directory } = await installedHome("rea-mimo-default-");
    expect(await mimoRow(home)).toMatchObject({
      displayName: "MiMo Code",
      format: "mimo_code",
      configPath: join(directory, "mimocode.jsonc"),
      configPaths: ["config.json", "mimocode.json", "mimocode.jsonc"].map(
        (name) => join(directory, name),
      ),
      markerPath: directory,
    });
    await writeFile(join(directory, "config.json"), "{}");
    expect((await mimoRow(home)).configPath).toBe(
      join(directory, "config.json"),
    );
    await writeFile(join(directory, "mimocode.json"), "{}");
    expect((await mimoRow(home)).configPath).toBe(
      join(directory, "mimocode.json"),
    );
    await writeFile(join(directory, "mimocode.jsonc"), "{}");
    expect((await mimoRow(home)).configPath).toBe(
      join(directory, "mimocode.jsonc"),
    );
  });

  it("follows MIMOCODE_HOME before XDG_CONFIG_HOME", async () => {
    const home = await createTestTempDirectory("rea-mimo-home-");
    const xdg = join(home, "xdg");
    const profile = join(home, "profile");
    expect((await mimoRow(home, { XDG_CONFIG_HOME: xdg })).configPath).toBe(
      join(xdg, "mimocode", "mimocode.jsonc"),
    );
    expect(
      await mimoRow(home, { XDG_CONFIG_HOME: xdg, MIMOCODE_HOME: profile }),
    ).toMatchObject({
      configPath: join(profile, "config", "mimocode.jsonc"),
      markerPath: join(profile, "config"),
    });
    // MiMo Code treats an empty MIMOCODE_HOME as unset.
    expect((await mimoRow(home, { MIMOCODE_HOME: "" })).markerPath).toBe(
      join(home, ".config", "mimocode"),
    );
  });

  it("refuses a relative configuration home instead of guessing a folder", async () => {
    const home = await createTestTempDirectory("rea-mimo-relative-");
    for (const [variable, environment] of [
      ["MIMOCODE_HOME", { MIMOCODE_HOME: "profile" }],
      ["XDG_CONFIG_HOME", { XDG_CONFIG_HOME: "config" }],
    ] as const) {
      const row = supportedClients(home, platform, environment).find(
        ({ name }) => name === "mimo_code",
      );
      expect(row?.configPathError).toContain(`${variable} is relative`);
      expect(row).not.toHaveProperty("markerPath");
    }
  });
});

describe("MiMo Code registration lifecycle", () => {
  it("registers once in a commented mimocode.jsonc and uninstalls only REA's entry", async () => {
    const { home, target } = await installedHome("rea-mimo-lifecycle-");
    const other = { type: "local", command: ["other-server"], disabled: true };
    await writeFile(
      target,
      `{
  // MiMo Code's starter settings
  "$schema": "https://mimo.xiaomi.com/mimocode/config.json",
  "mcp": {
    // A server the user manages
    "other": { "type": "local", "command": ["other-server"], "disabled": true },
  },
}
`,
    );
    const client = await mimoRow(home);
    expect(
      (await configureClientConfiguration(client, {}, command)).status,
    ).toBe("configured");
    const text = await readFile(target, "utf8");
    expect(text).toContain("// MiMo Code's starter settings");
    expect(text).toContain("// A server the user manages");
    expect(parse(text).mcp).toEqual({ other, rea: registration });
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
    expect(await readFile(target, "utf8")).toBe(text);
    expect(await doctor(home)).toMatchObject({
      config_path: target,
      state: "aligned",
    });

    expect(await uninstall(home)).toContainEqual(
      expect.objectContaining({ name: "mimo_code", status: "removed" }),
    );
    const after = await readFile(target, "utf8");
    expect(after).toContain("// A server the user manages");
    expect(parse(after).mcp).toEqual({ other });
  });

  it("ignores the disabled key MiMo Code strips, whatever its value", async () => {
    const { home, target } = await installedHome("rea-mimo-stripped-");
    for (const disabled of ["false", true]) {
      await writeFile(
        target,
        JSON.stringify({ mcp: { rea: { ...registration, disabled } } }),
      );
      expect(await doctor(home, {}, "user")).toMatchObject({
        config_path: target,
        state: "aligned",
      });
    }
  });

  it("aligns an owned launcher with unrecognized timeout metadata", async () => {
    const { home, target } = await installedHome("rea-mimo-metadata-");
    const entry = { ...registration, startup_timeout_sec: "60" };
    await writeFile(target, JSON.stringify({ mcp: { rea: entry } }));
    expect(await doctor(home, {}, "user")).toMatchObject({ state: "aligned" });
  });

  it.each([{}, { disabled: "ignored", startup_timeout_sec: "60" }])(
    "keeps the authored serverName when re-enabling an owned launcher with %j",
    async (metadata) => {
      const { home, target } = await installedHome("rea-mimo-refresh-");
      const entry = {
        ...registration,
        serverName: "my-authored-name",
        ...metadata,
        enabled: false,
      };
      await writeFile(target, JSON.stringify({ mcp: { rea: entry } }));
      expect(
        await configureClientConfiguration(await mimoRow(home), {}, command),
      ).toMatchObject({ status: "configured" });
      const saved = await readFile(target, "utf8");
      expect(JSON.parse(saved).mcp.rea).toEqual({ ...entry, enabled: true });
      expect(
        await configureClientConfiguration(await mimoRow(home), {}, command),
      ).toMatchObject({ status: "unchanged" });
      expect(await readFile(target, "utf8")).toBe(saved);
    },
  );

  it
    .skipIf(platform === "win32")
    .each(["file", "mixed-case file", "profile"] as const)(
    "updates the user's MiMo dotfiles through a %s symlink",
    async (link) => {
      const { home, directory, target } = await installedHome(
        "rea-mimo-linked-dotfile-",
      );
      const dotfiles = join(home, "dotfiles");
      const profile = join(home, "profile");
      const storedDirectory =
        link === "profile" ? join(dotfiles, "config") : dotfiles;
      await mkdir(storedDirectory, { recursive: true });
      await mkdir(join(dotfiles, ".git"));
      const source = join(
        storedDirectory,
        link === "mixed-case file" ? "dotfiles.jsonc" : "mimocode.jsonc",
      );
      const original = JSON.stringify({ theme: "personal" });
      // On a case-insensitive volume the relative link reaches DotFiles.jsonc.
      // On a case-sensitive volume it reaches the distinct lower-case file.
      if (link === "mixed-case file")
        await writeFile(join(storedDirectory, "DotFiles.jsonc"), original);
      await writeFile(source, original);
      if (link === "profile") await symlink(dotfiles, profile, "dir");
      else await symlink(relative(directory, source), target);
      const client = await mimoRow(
        home,
        link === "profile" ? { MIMOCODE_HOME: profile } : {},
      );
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({ status: "configured" });
      const saved = await readFile(source, "utf8");
      expect(JSON.parse(saved)).toMatchObject({
        theme: "personal",
        mcp: { rea: registration },
      });
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({ status: "unchanged" });
      expect(await readFile(source, "utf8")).toBe(saved);
    },
  );

  it.skipIf(platform === "win32")(
    "updates a config directory symlink within the selected Git-managed MiMo profile",
    async () => {
      const home = await createTestTempDirectory("rea-mimo-dotfiles-profile-");
      const profile = join(home, "dotfiles");
      const directory = join(profile, "profiles", "mimo");
      await mkdir(directory, { recursive: true });
      await mkdir(join(profile, ".git"));
      await symlink("profiles/mimo", join(profile, "config"), "dir");
      const source = join(directory, "mimocode.jsonc");
      await writeFile(source, '{"theme":"personal"}');
      const client = await mimoRow(home, { MIMOCODE_HOME: profile });

      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({ status: "configured" });
      const saved = await readFile(source, "utf8");
      expect(JSON.parse(saved)).toMatchObject({
        theme: "personal",
        mcp: { rea: registration },
      });
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({ status: "unchanged" });
      expect(await readFile(source, "utf8")).toBe(saved);
    },
  );

  it.skipIf(platform === "win32")(
    "creates the first config in a symlinked MiMo profile",
    async () => {
      const home = await createTestTempDirectory("rea-mimo-first-config-");
      const dotfiles = join(home, "dotfiles");
      const profile = join(home, "profile");
      await mkdir(dotfiles);
      await symlink(dotfiles, profile, "dir");
      const client = await mimoRow(home, { MIMOCODE_HOME: profile });
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "configured",
      });
      const saved = await readFile(
        join(dotfiles, "config", "mimocode.jsonc"),
        "utf8",
      );
      expect(JSON.parse(saved).mcp.rea).toEqual(registration);
    },
  );

  it("keeps a same-name entry REA does not own", async () => {
    const { home, target } = await installedHome("rea-mimo-foreign-");
    const original = JSON.stringify({ mcp: { rea: foreign } });
    await writeFile(target, original);
    const items = await uninstall(home);
    expect(items.find(({ name }) => name === "mimo_code")?.status).not.toBe(
      "removed",
    );
    expect(await readFile(target, "utf8")).toBe(original);
  });

  it("removes REA's entries from every global file MiMo Code merges", async () => {
    const { home, directory, target } = await installedHome(
      "rea-mimo-global-layers-",
    );
    const lower = join(directory, "config.json");
    await writeFile(lower, JSON.stringify({ mcp: { rea: registration } }));
    await writeFile(target, JSON.stringify({ mcp: { rea: registration } }));
    expect(await uninstall(home)).toContainEqual(
      expect.objectContaining({ name: "mimo_code", status: "removed" }),
    );
    for (const path of [lower, target])
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ mcp: {} });
  });

  it.each([
    ["local", { ...foreign, enabled: true }],
    [
      "remote",
      { type: "remote", url: "https://example.invalid/mcp", enabled: true },
    ],
  ] as const)(
    "removes REA's lower entry when ignored fields differ from a %s override",
    async (_transport, override) => {
      const { home, directory, target } = await installedHome(
        "rea-mimo-stripped-override-",
      );
      const lower = join(directory, "config.json");
      await writeFile(
        lower,
        JSON.stringify({
          mcp: {
            rea: {
              type: "local",
              command,
              disabled: false,
              startup_timeout_sec: "60",
              serverName: "authored",
            },
          },
        }),
      );
      const kept = JSON.stringify({
        mcp: { rea: override },
      });
      await writeFile(target, kept);
      const items = (await uninstall(home)).filter(
        ({ name }) => name === "mimo_code",
      );
      expect(items).toContainEqual(
        expect.objectContaining({ status: "removed" }),
      );
      expect(items).not.toContainEqual(
        expect.objectContaining({ status: "failed" }),
      );
      expect(JSON.parse(await readFile(lower, "utf8"))).toEqual({ mcp: {} });
      expect(await readFile(target, "utf8")).toBe(kept);
    },
  );
});

it("names the lower global file when its foreign launcher needs manual repair", async () => {
  const { home, directory, target } = await installedHome("rea-mimo-source-");
  const lower = join(directory, "config.json");
  await writeFile(lower, JSON.stringify({ mcp: { rea: foreign } }));
  await writeFile(target, "{}");
  expect((await mimoRow(home)).configPath).toBe(target);
  const row = await doctor(home, {}, "user");
  expect(row?.remediation).toContain(lower);
  expect(row?.config_path).toBe(lower);
});

it
  .skipIf(platform === "win32")
  .each(["inspect", "configure", "uninstall"] as const)(
  "%s preserves the project Claude file behind a global MiMo symlink",
  async (operation) => {
    const { home, target } = await installedHome(
      "rea-mimo-project-claude-alias-",
    );
    const project = await createTestTempDirectory("rea-mimo-claude-project-");
    const path = join(project, ".claude.json");
    const original = JSON.stringify({
      mcpServers: { rea: claudeEntry },
      ...(operation === "uninstall" ? { mcp: { rea: registration } } : {}),
    });
    await writeFile(path, original);
    await symlink(path, target);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const environment = { MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1" };
      const client = await mimoRow(home, environment);
      if (operation === "inspect") {
        expect(
          await inspectClientConfiguration(client, {}, command),
        ).toMatchObject({
          status: "invalid",
          remediation: expect.stringContaining(path),
        });
      } else if (operation === "configure") {
        expect(
          await configureClientConfiguration(client, {}, command),
        ).toMatchObject({ status: "failed" });
      } else {
        expect(await uninstall(home, environment)).toContainEqual(
          expect.objectContaining({
            name: "mimo_code",
            status: "failed",
            detail: expect.stringContaining(path),
          }),
        );
      }
      expect(await readFile(path, "utf8")).toBe(original);
      await expect(readFile(`${target}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      cwd.mockRestore();
    }
  },
);

describe("MiMo Code project configuration", () => {
  it("reports a project .mimocode entry that disables REA without editing it", async () => {
    const { home, target } = await installedHome("rea-mimo-project-");
    await writeFile(target, JSON.stringify({ mcp: { rea: registration } }));
    const project = await createTestTempDirectory("rea-mimo-project-root-");
    const projectFile = join(project, ".mimocode", "mimocode.jsonc");
    await mkdir(join(project, ".mimocode"));
    const disabled = '{ "mcp": { "rea": { "enabled": false } } }\n';
    await writeFile(projectFile, disabled);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      expect(await doctor(home)).toMatchObject({
        config_path: projectFile,
        scope: "project",
        state: "stale",
        remediation: expect.stringContaining(
          `does not modify project-scoped configuration at ${projectFile}`,
        ),
      });
      // The user file already holds REA's entry, so setup leaves both alone.
      expect(
        await configureClientConfiguration(await mimoRow(home), {}, command),
      ).toEqual({ status: "unchanged" });
    } finally {
      cwd.mockRestore();
    }
    expect(await readFile(projectFile, "utf8")).toBe(disabled);
    // A user-scope view ignores the project folder.
    expect(await doctor(home, {}, "user")).toMatchObject({
      config_path: target,
      state: "aligned",
    });
  });

  it("loads a project's mimocode.jsonc over its mimocode.json", async () => {
    const { home, target } = await installedHome("rea-mimo-project-files-");
    await writeFile(target, JSON.stringify({ mcp: { rea: registration } }));
    const project = await createTestTempDirectory("rea-mimo-project-files-");
    await writeFile(
      join(project, "mimocode.json"),
      JSON.stringify({ mcp: { rea: { enabled: false } } }),
    );
    await writeFile(
      join(project, "mimocode.jsonc"),
      JSON.stringify({ mcp: { rea: { enabled: true } } }),
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      expect(await doctor(home)).toMatchObject({
        config_path: join(project, "mimocode.jsonc"),
        scope: "project",
        state: "aligned",
      });
    } finally {
      cwd.mockRestore();
    }
  });

  it.skipIf(platform === "win32").each(["regular", "symlink"] as const)(
    "replays a project symlink to a %s user file at its native precedence",
    async (userFile) => {
      const { home, target } = await installedHome("rea-mimo-user-alias-");
      if (userFile === "symlink")
        await symlink(join(home, "user-settings.jsonc"), target);
      await writeFile(
        target,
        JSON.stringify({ mcp: { rea: { ...registration, enabled: false } } }),
      );
      const project = await createTestTempDirectory("rea-mimo-project-alias-");
      await writeFile(
        join(project, "mimocode.jsonc"),
        JSON.stringify({ mcp: { rea: { enabled: true } } }),
      );
      await mkdir(join(project, ".mimocode"));
      await symlink(target, join(project, ".mimocode", "mimocode.jsonc"));

      const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
      try {
        expect(await doctor(home)).toMatchObject({
          config_path: target,
          scope: "user",
          state: "stale",
          remediation: expect.stringContaining("Run rea setup"),
        });
        const result = await configureClientConfiguration(
          await mimoRow(home),
          {},
          command,
        );
        expect(result.status).toBe("configured");
        expect(await doctor(home)).toMatchObject({
          config_path: target,
          scope: "user",
          state: "aligned",
        });
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it("sends the repair to the user file when a project only adds the disabled key MiMo Code strips", async () => {
    const { home, target } = await installedHome("rea-mimo-project-disabled-");
    await writeFile(
      target,
      JSON.stringify({ mcp: { rea: { ...registration, enabled: false } } }),
    );
    const project = await createTestTempDirectory("rea-mimo-project-disabled-");
    const projectFile = join(project, "mimocode.json");
    await writeFile(
      projectFile,
      JSON.stringify({ mcp: { rea: { disabled: true } } }),
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const status = await doctor(home);
      expect(status).toMatchObject({
        state: "stale",
        remediation: expect.stringContaining("Run rea setup"),
      });
      expect(status?.remediation).not.toContain(projectFile);
    } finally {
      cwd.mockRestore();
    }
  });

  it("keeps user scope for the Claude Code import when the project is the home folder", async () => {
    const { home } = await installedHome("rea-mimo-project-home-");
    const claude = join(home, ".claude.json");
    await writeFile(
      claude,
      JSON.stringify({ mcpServers: { rea: claudeEntry } }),
    );
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(home);
    try {
      const status = await doctor(home);
      expect(status).toMatchObject({ config_path: claude, state: "aligned" });
      expect(status).not.toHaveProperty("scope", "project");
    } finally {
      cwd.mockRestore();
    }
  });
});

describe("MiMo Code's Claude Code import", () => {
  it("reports the rea entry MiMo Code imports from ~/.claude.json until it has its own", async () => {
    const { home, target } = await installedHome("rea-mimo-claude-");
    const claude = join(home, ".claude.json");
    await writeFile(
      claude,
      JSON.stringify({ mcpServers: { rea: claudeEntry } }),
    );
    expect(await doctor(home, {}, "user")).toMatchObject({
      config_path: claude,
      command,
      state: "aligned",
      advisory: expect.stringContaining(
        "MiMo Code imports this rea entry from Claude Code",
      ),
    });
    for (const variable of [
      "MIMOCODE_DISABLE_CLAUDE_CODE",
      "MIMOCODE_DISABLE_CLAUDE_CODE_MCP",
    ])
      expect(await doctor(home, { [variable]: "TRUE" }, "user")).toMatchObject({
        config_path: target,
        state: "missing",
      });
    // MiMo Code's own entry wins over the import.
    await writeFile(target, JSON.stringify({ mcp: { rea: registration } }));
    const own = await doctor(home, {}, "user");
    expect(own).toMatchObject({ config_path: target, state: "aligned" });
    expect(own).not.toHaveProperty("advisory");
  });

  it("asks for setup when the imported Claude Code entry is disabled", async () => {
    const { home } = await installedHome("rea-mimo-claude-disabled-");
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { rea: { ...claudeEntry, disabled: true } },
      }),
    );
    expect(await doctor(home, {}, "user")).toMatchObject({
      state: "stale",
      remediation: expect.stringMatching(
        /MiMo Code imports this rea entry from Claude Code.*Run rea setup/,
      ),
    });
  });
});

it
  .skipIf(platform === "win32")
  .each([
    "directory",
    "directory alias",
    "project file symlink",
    "sibling project",
    "global directory alias",
    "global alias to project root",
    "global alias to project subdirectory",
    "global alias to sibling config.json",
    "global alias to sibling without Git",
    "global alias to nested project",
    "global alias to nested project config.json",
  ] as const)(
  "refuses a global MiMo write into a project through a %s during setup, update and uninstall",
  async (layout) => {
    const {
      home,
      target,
      directory: globalDirectory,
    } = await installedHome("rea-mimo-project-target-");
    const nestedConfig =
      layout === "global alias to nested project config.json";
    const nestedProject =
      layout === "global alias to nested project" || nestedConfig;
    const project = nestedProject
      ? join(home, ".config", "nested-project")
      : await createTestTempDirectory("rea-mimo-project-");
    const directProjectFile =
      nestedProject ||
      layout === "global alias to project root" ||
      layout === "global alias to project subdirectory" ||
      layout === "global alias to sibling config.json" ||
      layout === "global alias to sibling without Git";
    const directory =
      layout === "global alias to project subdirectory"
        ? join(project, "packages", "component")
        : directProjectFile
          ? project
          : join(project, ".mimocode");
    const physicalDirectory =
      layout === "directory alias" ? join(home, "dotfiles") : directory;
    await mkdir(physicalDirectory, { recursive: true });
    if (directProjectFile && layout !== "global alias to sibling without Git")
      await mkdir(join(project, ".git"));
    if (layout === "directory alias")
      await symlink(physicalDirectory, directory, "dir");
    const file =
      layout === "global alias to sibling config.json" || nestedConfig
        ? "config.json"
        : "mimocode.jsonc";
    const projectEntry = join(directory, file);
    const path =
      layout === "project file symlink"
        ? join(project, "settings", "shared.json")
        : join(physicalDirectory, file);
    if (layout === "project file symlink") {
      await mkdir(join(project, "settings"));
      await symlink("../settings/shared.json", projectEntry);
    }
    const pinned = [
      "npx",
      "-y",
      `${PRODUCT_IDENTITY.packageName}@3.2.0`,
      "mcp",
    ];
    const original = JSON.stringify({
      mcp: { rea: { ...registration, command: pinned } },
    });
    await writeFile(
      join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: { rea: { command: pinned[0], args: pinned.slice(1) } },
      }),
    );
    await writeFile(path, original);
    const aliasToProject =
      layout === "global directory alias" || directProjectFile;
    if (aliasToProject) {
      await rmdir(globalDirectory);
      await symlink(directory, globalDirectory, "dir");
    } else {
      await symlink(projectEntry, target);
    }
    const workingDirectory =
      layout === "sibling project" || aliasToProject
        ? await createTestTempDirectory("rea-mimo-sibling-")
        : project;
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(workingDirectory);
    try {
      const client = await mimoRow(home);
      expect(
        await inspectClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining(path),
      });
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "failed",
        reason: "readback",
      });
      const maintenance = await existingMaintenanceScope(
        home,
        command[1] ?? "",
        {},
        { platform },
      );
      expect(maintenance.clients).toContain("claude_code");
      expect(maintenance.clients).not.toContain("mimo_code");
      expect(maintenance.unresolved).toContainEqual(
        expect.objectContaining({
          client: "mimo_code",
          state: "stale",
          remediation: expect.stringContaining(path),
        }),
      );
      expect(await uninstall(home)).toContainEqual(
        expect.objectContaining({
          name: "mimo_code",
          status: "failed",
          detail: expect.stringContaining(path),
        }),
      );
      expect(await readFile(path, "utf8")).toBe(original);
      await expect(readFile(`${path}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      cwd.mockRestore();
    }
  },
);

it.skipIf(platform === "win32")(
  "respects filesystem case when a global symlink names the project's MiMoCode.jsonc",
  async () => {
    const { home, target } = await installedHome("rea-mimo-case-user-");
    const project = await createTestTempDirectory("rea-mimo-case-project-");
    await mkdir(join(project, ".git"));
    const file = join(project, "MiMoCode.jsonc");
    const native = join(project, "mimocode.jsonc");
    const original = '{"theme":"project"}\n';
    await writeFile(file, original);
    await symlink(file, target);
    const sameEntry = existsSync(native);
    if (!sameEntry) await writeFile(native, original);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const client = await mimoRow(home);
      const preview = await inspectClientConfiguration(client, {}, command);
      const apply = await configureClientConfiguration(client, {}, command);
      if (sameEntry) {
        expect(preview.status).toBe("invalid");
        expect(apply.status).toBe("failed");
        expect(existsSync(`${file}.rea.backup`)).toBe(false);
      } else {
        expect(apply.status).toBe("configured");
        expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
          theme: "project",
          mcp: { rea: registration },
        });
      }
      expect(await readFile(native, "utf8")).toBe(original);
    } finally {
      cwd.mockRestore();
    }
  },
);

it.skipIf(platform === "win32").each([
  { flag: "MIMOCODE_DISABLE_PROJECT_CONFIG", subdirectory: "." },
  { flag: "MIMOCODE_DISABLE_GIT", subdirectory: "src" },
])(
  "protects a linked project file when $flag disables discovery",
  async ({ flag, subdirectory }) => {
    const { home, target } = await installedHome(
      "rea-mimo-disabled-discovery-",
    );
    const project = await createTestTempDirectory("rea-mimo-project-");
    const projectFile = join(project, "mimocode.jsonc");
    const original = '{"theme":"project"}\n';
    await mkdir(join(project, ".git"));
    await mkdir(join(project, "src"));
    await writeFile(projectFile, original);
    await symlink(projectFile, target);
    const cwd = vi
      .spyOn(process, "cwd")
      .mockReturnValue(join(project, subdirectory));
    try {
      const client = await mimoRow(home, { [flag]: "1" });
      const preview = await inspectClientConfiguration(client, {}, command);
      const applied = await configureClientConfiguration(client, {}, command);
      expect({
        preview: preview.status,
        apply: applied.status,
        contents: await readFile(projectFile, "utf8"),
      }).toEqual({
        preview: "invalid",
        apply: "failed",
        contents: original,
      });
      await expect(readFile(`${projectFile}.rea.backup`)).rejects.toMatchObject(
        { code: "ENOENT" },
      );
    } finally {
      cwd.mockRestore();
    }
  },
);

it.each(["exposed", "import only", "shadowed"] as const)(
  "checks the current project's Claude launcher before purge when the import is %s",
  async (scenario) => {
    const { home, target } = await installedHome("rea-mimo-project-purge-");
    const project = await createTestTempDirectory("rea-mimo-project-");
    const claude = join(project, ".claude.json");
    const imported = JSON.stringify({ mcpServers: { rea: claudeEntry } });
    const native = JSON.stringify({ mcp: { rea: registration } });
    const shadow = join(project, "mimocode.jsonc");
    const override = JSON.stringify({ mcp: { rea: foreign } });
    await writeFile(claude, imported);
    if (scenario !== "import only") await writeFile(target, native);
    if (scenario === "shadowed") await writeFile(shadow, override);
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    try {
      const purgeData = vi.fn(async () => []);
      const host = systemUninstallHost(home, undefined, {}, platform);
      const result = await runUninstall(true, { ...host, purgeData });
      if (scenario === "shadowed") {
        expect(result.status).toBe("complete");
        expect(purgeData).toHaveBeenCalledOnce();
        expect(await readFile(shadow, "utf8")).toBe(override);
      } else {
        expect(result.items).toContainEqual(
          expect.objectContaining({
            name: "mimo_code",
            status: "failed",
            detail: expect.stringContaining(claude),
          }),
        );
        expect(purgeData).not.toHaveBeenCalled();
        if (scenario === "exposed")
          expect(await readFile(target, "utf8")).toBe(native);
      }
      expect(await readFile(claude, "utf8")).toBe(imported);
    } finally {
      cwd.mockRestore();
    }
  },
);

describe("MiMo Code setup with a Claude Code import", () => {
  it.each(["disabled", "above the Git root"] as const)(
    "keeps the project's Claude launcher when native project settings are %s",
    async (scenario) => {
      const { home, target } = await installedHome("rea-mimo-discovery-");
      const parent = await createTestTempDirectory("rea-mimo-parent-");
      const project = join(parent, "project");
      await mkdir(join(project, ".git"), { recursive: true });
      const environment =
        scenario === "disabled" ? { MIMOCODE_DISABLE_PROJECT_CONFIG: "1" } : {};
      const file = join(
        scenario === "disabled" ? project : parent,
        "mimocode.jsonc",
      );
      await writeFile(
        file,
        JSON.stringify({ mcp: { rea: { ...registration, enabled: false } } }),
      );
      const claude = join(project, ".claude.json");
      const original = JSON.stringify({
        mcpServers: { rea: { command: "/opt/my-custom-mcp", args: [] } },
      });
      await writeFile(claude, original);
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
      try {
        const client = await mimoRow(home, environment);
        expect(
          await configureClientConfiguration(client, {}, command),
        ).toMatchObject({
          status: "failed",
          reason: "registration_ownership",
          detail: expect.stringContaining(claude),
        });
        await expect(readFile(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(claude, "utf8")).toBe(original);
        expect(await doctor(home, environment)).toMatchObject({
          config_path: claude,
        });
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it.each([
    ["foreign", { command: "/opt/other/rea", args: ["mcp"] }],
    ["owned", claudeEntry],
  ] as const)(
    "refuses to hide the current project's %s imported Claude launcher",
    async (ownership, entry) => {
      const { home, target } = await installedHome("rea-mimo-project-import-");
      const project = await createTestTempDirectory("rea-mimo-project-");
      const claude = join(project, ".claude.json");
      const original = JSON.stringify({ mcpServers: { rea: entry } });
      await writeFile(claude, original);
      const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
      try {
        const client = await mimoRow(home);
        if (ownership === "owned") {
          const status = await doctor(home);
          expect(status).toMatchObject({
            config_path: claude,
            scope: "project",
            state: "aligned",
          });
          expect(status?.advisory).not.toContain("gives it its own entry");
        }
        const preview = await inspectClientConfiguration(client, {}, command);
        const apply = await configureClientConfiguration(client, {}, command);
        expect({ preview, apply }).toMatchObject({
          preview: {
            status: "invalid",
            remediation: expect.stringContaining(claude),
          },
          apply: {
            status: "failed",
            reason: "registration_ownership",
            detail: expect.stringContaining(claude),
          },
        });
        await expect(readFile(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(claude, "utf8")).toBe(original);
        // A native project row still wins after the user creates a global one.
        const native = join(project, "mimocode.jsonc");
        const projectEntry = JSON.stringify({ mcp: { rea: foreign } });
        await writeFile(native, projectEntry);
        expect(await inspectClientConfiguration(client, {}, command)).toEqual({
          status: "create",
        });
        expect(
          (await configureClientConfiguration(client, {}, command)).status,
        ).toBe("configured");
        expect(await readFile(native, "utf8")).toBe(projectEntry);
        expect(await readFile(claude, "utf8")).toBe(original);
      } finally {
        cwd.mockRestore();
      }
    },
  );

  it("refuses setup that would replace an imported Claude Code entry REA does not own", async () => {
    const { home, target } = await installedHome("rea-mimo-claude-setup-");
    const claude = join(home, ".claude.json");
    await writeFile(
      claude,
      JSON.stringify({
        mcpServers: { rea: { command: "/opt/other/rea", args: ["mcp"] } },
      }),
    );
    const client = await mimoRow(home);
    expect(await inspectClientConfiguration(client, {}, command)).toMatchObject(
      { status: "invalid", remediation: expect.stringContaining(claude) },
    );
    expect(
      await configureClientConfiguration(client, {}, command),
    ).toMatchObject({
      status: "failed",
      reason: "registration_ownership",
      detail: expect.stringContaining(claude),
    });
    await expect(readFile(target, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect((await doctor(home, {}, "user"))?.remediation).not.toContain(
      "gives it its own entry",
    );
    const unimported = await mimoRow(home, {
      MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1",
    });
    expect(await inspectClientConfiguration(unimported, {}, command)).toEqual({
      status: "create",
    });
    await writeFile(
      claude,
      JSON.stringify({ mcpServers: { rea: claudeEntry } }),
    );
    expect(
      (await configureClientConfiguration(client, {}, command)).status,
    ).toBe("configured");
  });

  it.skipIf(platform === "win32").each([false, true])(
    "refuses setup through a symlink to the Claude file (imports disabled: %s)",
    async (disabled) => {
      const { home, target } = await installedHome("rea-mimo-aliased-target-");
      const claude = join(home, ".claude.json");
      const original = JSON.stringify({
        mcpServers: disabled ? {} : { rea: claudeEntry },
      });
      await writeFile(claude, original);
      await symlink(claude, target);
      const client = await mimoRow(home, {
        MIMOCODE_DISABLE_CLAUDE_CODE_MCP: disabled ? "1" : "0",
      });
      const preview = await inspectClientConfiguration(client, {}, command);
      const apply = await configureClientConfiguration(client, {}, command);
      expect(await readFile(claude, "utf8")).toBe(original);
      expect(preview).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining(claude),
      });
      expect(apply.status).toBe("failed");
      await expect(readFile(`${target}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.each([false, true])(
    "combines imported language and selected compiler before preview and apply (existing native file: %s)",
    async (exists) => {
      const { home, target } = await installedHome("rea-mimo-import-compiler-");
      if (exists) await writeFile(target, "{}");
      const client = await mimoRow(home);
      const imported = join(home, ".claude.json");
      const language = { REA_GHIDRA_LANGUAGE_ID: "x86:LE:64:default" };
      const compiler = { REA_GHIDRA_COMPILER_SPEC_ID: "gcc" };
      const original = JSON.stringify({
        mcpServers: { rea: { ...claudeEntry, env: language } },
      });
      await writeFile(imported, original);
      expect(
        (await inspectClientConfiguration(client, compiler, command)).status,
      ).toBe(exists ? "update" : "create");
      expect(
        (await configureClientConfiguration(client, compiler, command)).status,
      ).toBe("configured");
      expect(parse(await readFile(target, "utf8")).mcp.rea.environment).toEqual(
        { ...language, ...compiler },
      );
      expect(await readFile(imported, "utf8")).toBe(original);
    },
  );

  it("keeps the settings of REA's imported Claude Code entry when setup gives MiMo Code its own", async () => {
    const { home, target } = await installedHome("rea-mimo-claude-settings-");
    const environment = {
      REA_ANALYSIS_PROVIDER: "auto",
      REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "600",
    };
    const claude = join(home, ".claude.json");
    const original = JSON.stringify({
      mcpServers: { rea: { ...claudeEntry, disabled: true, env: environment } },
    });
    await writeFile(claude, original);
    expect(
      (await configureClientConfiguration(await mimoRow(home), {}, command))
        .status,
    ).toBe("configured");
    expect(parse(await readFile(target, "utf8")).mcp.rea).toEqual({
      ...registration,
      environment,
    });
    expect(await readFile(claude, "utf8")).toBe(original);
    expect(await doctor(home, {}, "user")).toMatchObject({
      config_path: target,
      state: "aligned",
    });
  });

  it.each(["missing", "existing"] as const)(
    "rejects an invalid imported environment when the native file is %s",
    async (targetState) => {
      const { home, target } = await installedHome("rea-mimo-import-preview-");
      const claude = join(home, ".claude.json");
      const original = JSON.stringify({
        mcpServers: {
          rea: { ...claudeEntry, env: { REA_ANALYSIS_PROVIDER: "Auto" } },
        },
      });
      await writeFile(claude, original);
      if (targetState === "existing") await writeFile(target, "{}");

      const client = await mimoRow(home);
      expect(
        await inspectClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "invalid",
        remediation: expect.stringContaining("REA_ANALYSIS_PROVIDER"),
      });
      expect(
        await configureClientConfiguration(client, {}, command),
      ).toMatchObject({
        status: "failed",
      });
      expect(await readFile(claude, "utf8")).toBe(original);
      if (targetState === "existing")
        expect(await readFile(target, "utf8")).toBe("{}");
      else
        await expect(readFile(target, "utf8")).rejects.toMatchObject({
          code: "ENOENT",
        });
    },
  );
});

describe("MiMo Code uninstall with a Claude Code import", () => {
  it.skipIf(platform === "win32")(
    "preserves an owned MiMo row in a symlink to the Claude file when imports are disabled",
    async () => {
      const { home, target } = await installedHome("rea-mimo-uninstall-alias-");
      const claude = join(home, ".claude.json");
      const original = JSON.stringify({
        mcpServers: {},
        mcp: { rea: registration },
      });
      await writeFile(claude, original);
      await symlink(claude, target);
      const items = await uninstall(home, {
        MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1",
      });
      expect(await readFile(claude, "utf8")).toBe(original);
      expect(items).toContainEqual(
        expect.objectContaining({
          name: "mimo_code",
          status: "failed",
          detail: expect.stringContaining(claude),
        }),
      );
      await expect(readFile(`${target}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it("keeps the native registration if Claude retains a replacement after preflight", async () => {
    const { home, target } = await installedHome("rea-mimo-replaced-import-");
    const claude = join(home, ".claude.json");
    const native = JSON.stringify({ mcp: { rea: registration } });
    const replacement = JSON.stringify({
      mcpServers: { rea: { command: "/opt/other/rea", args: ["mcp"] } },
    });
    await writeFile(target, native);
    await writeFile(
      claude,
      JSON.stringify({ mcpServers: { rea: claudeEntry } }),
    );
    const host = systemUninstallHost(home, undefined, {}, platform);
    const purgeData = vi.fn(async () => []);
    const result = await runUninstall(true, {
      ...host,
      purgeData,
      removeClient: async (client) => {
        if (client.name === "claude_code") await writeFile(claude, replacement);
        return host.removeClient(client);
      },
    });
    expect(result.status).toBe("failed");
    expect(purgeData).not.toHaveBeenCalled();
    expect(await readFile(target, "utf8")).toBe(native);
    expect(await readFile(claude, "utf8")).toBe(replacement);
  });
  it.each([false, true])(
    "blocks purge when only an owned Claude import remains (existing native file: %s)",
    async (exists) => {
      const { home, target } = await installedHome("rea-mimo-only-import-");
      if (exists) await writeFile(target, "{}");
      const path = join(home, ".claude.json");
      const environment = { CLAUDE_CONFIG_DIR: join(home, "other-profile") };
      const host = systemUninstallHost(home, undefined, environment, platform);
      const purgeData = vi.fn(async () => []);
      const original = JSON.stringify({ mcpServers: { rea: claudeEntry } });
      await writeFile(path, original);
      const result = await runUninstall(true, { ...host, purgeData });
      expect(result.status).toBe("failed");
      expect(
        result.items.filter(
          ({ name, status }) => name === "mimo_code" && status === "failed",
        ),
      ).toEqual([
        expect.objectContaining({ detail: expect.stringContaining(path) }),
      ]);
      expect(purgeData).not.toHaveBeenCalled();
      expect(await readFile(path, "utf8")).toBe(original);
    },
  );

  it.each([false, true])(
    "rechecks an import enabled after preflight before purge (empty native file: %s)",
    async (exists) => {
      const { home, target } = await installedHome("rea-mimo-import-purge-");
      if (exists) await writeFile(target, "{}");
      const path = join(home, ".claude.json");
      await writeFile(
        path,
        JSON.stringify({
          mcpServers: { rea: { ...claudeEntry, disabled: true } },
        }),
      );
      const active = JSON.stringify({ mcpServers: { rea: claudeEntry } });
      const host = systemUninstallHost(
        home,
        undefined,
        { CLAUDE_CONFIG_DIR: join(home, "other-profile") },
        platform,
      );
      const purgeData = vi.fn(async () => []);
      const result = await runUninstall(true, {
        ...host,
        purgeData,
        removeClient: async (client) => {
          if (client.name === "mimo_code") await writeFile(path, active);
          return host.removeClient(client);
        },
      });
      expect(result.items).toContainEqual(
        expect.objectContaining({
          name: "mimo_code",
          status: "failed",
          detail: expect.stringContaining(path),
        }),
      );
      expect(purgeData).not.toHaveBeenCalled();
      expect(await readFile(path, "utf8")).toBe(active);
    },
  );

  it.each([
    "disabled",
    "foreign",
    "shadowed",
    "opted-out",
    "absent-client",
  ] as const)(
    "leaves an existing Claude entry alone when the import is %s",
    async (state) => {
      const home = await createTestTempDirectory("rea-mimo-kept-import-");
      const directory = join(home, ".config", "mimocode");
      if (state !== "absent-client")
        await mkdir(directory, { recursive: true });
      if (state === "shadowed")
        await writeFile(
          join(directory, "mimocode.json"),
          JSON.stringify({ mcp: { rea: foreign } }),
        );
      const path = join(home, ".claude.json");
      const entry =
        state === "foreign"
          ? { command: "/opt/other/rea", args: ["mcp"] }
          : { ...claudeEntry, disabled: state === "disabled" };
      const original = JSON.stringify({ mcpServers: { rea: entry } });
      await writeFile(path, original);
      const items = await uninstall(home, {
        CLAUDE_CONFIG_DIR: join(home, "other-profile"),
        ...(state === "opted-out"
          ? { MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1" }
          : {}),
      });
      expect(items.filter(({ status }) => status === "failed")).toEqual([]);
      expect(await readFile(path, "utf8")).toBe(original);
    },
  );

  it("refuses to uninstall when removal would let MiMo Code import a Claude Code entry REA keeps", async () => {
    const { home, target } = await installedHome("rea-mimo-claude-expose-");
    const owned = JSON.stringify({ mcp: { rea: registration } });
    await writeFile(target, owned);
    const claude = join(home, ".claude.json");
    const kept = JSON.stringify({
      mcpServers: { rea: { command: "/opt/other/rea", args: ["mcp"] } },
    });
    await writeFile(claude, kept);
    const mimo = (await uninstall(home)).find(
      ({ name }) => name === "mimo_code",
    );
    expect(mimo).toMatchObject({
      status: "failed",
      detail: expect.stringContaining(claude),
    });
    expect(await readFile(target, "utf8")).toBe(owned);
    expect(await readFile(claude, "utf8")).toBe(kept);
    // Without the import, nothing takes REA's place.
    expect(
      await uninstall(home, { MIMOCODE_DISABLE_CLAUDE_CODE_MCP: "1" }),
    ).toContainEqual(
      expect.objectContaining({ name: "mimo_code", status: "removed" }),
    );
  });

  it("uninstalls both entries when the Claude Code entry is REA's own", async () => {
    const { home, target } = await installedHome("rea-mimo-claude-owned-");
    await writeFile(target, JSON.stringify({ mcp: { rea: registration } }));
    const claude = join(home, ".claude.json");
    await writeFile(
      claude,
      JSON.stringify({ mcpServers: { rea: claudeEntry } }),
    );
    const items = await uninstall(home, {
      CLAUDE_CONFIG_DIR: relative(process.cwd(), home),
    });
    for (const name of ["mimo_code", "claude_code"])
      expect(items).toContainEqual(
        expect.objectContaining({ name, status: "removed" }),
      );
    expect(JSON.parse(await readFile(claude, "utf8"))).toEqual({
      mcpServers: {},
    });
  });
});

describe("Update maintenance of MiMo Code's Claude Code import", () => {
  const pinned = JSON.stringify({
    mcpServers: {
      rea: {
        command: "npx",
        args: ["-y", `${PRODUCT_IDENTITY.packageName}@3.2.0`, "mcp"],
      },
    },
  });

  it("leaves an imported registration to Claude Code's own update maintenance", async () => {
    const { home } = await installedHome("rea-mimo-claude-update-");
    await writeFile(join(home, ".claude.json"), pinned);
    const scope = await existingMaintenanceScope(
      home,
      command[1] ?? "",
      { CLAUDE_CONFIG_DIR: relative(process.cwd(), home) },
      {
        platform,
      },
    );
    expect(scope.clients).toContain("claude_code");
    expect(scope.clients).not.toContain("mimo_code");
    expect(scope).not.toHaveProperty("unresolved");
  });

  it("reports an imported entry update cannot refresh when Claude Code reads another file", async () => {
    const { home } = await installedHome("rea-mimo-claude-config-dir-");
    const imported = join(home, ".claude.json");
    await writeFile(imported, pinned);
    const scope = await existingMaintenanceScope(
      home,
      command[1] ?? "",
      { CLAUDE_CONFIG_DIR: join(home, "claude-profile") },
      { platform },
    );
    expect(scope.clients).not.toContain("mimo_code");
    expect(scope.unresolved).toContainEqual(
      expect.objectContaining({
        client: "mimo_code",
        config_path: imported,
        state: "stale",
        remediation: expect.stringContaining("rea setup --client mimo_code"),
      }),
    );
  });

  it("reports the stale import when managed Claude Code cannot refresh its user file", async () => {
    const { home, target } = await installedHome("rea-mimo-managed-claude-");
    const imported = join(home, ".claude.json");
    await writeFile(imported, pinned);
    await writeFile(join(home, "managed-mcp.json"), '{"mcpServers":{}}');
    const scope = await existingMaintenanceScope(
      home,
      command[1] ?? "",
      {},
      { platform, systemPaths: { claudeCodeManagedDirectory: home } },
    );
    expect(scope.clients).not.toContain("claude_code");
    expect(scope.clients).not.toContain("mimo_code");
    expect(scope.unresolved).toContainEqual(
      expect.objectContaining({
        client: "mimo_code",
        config_path: imported,
        state: "stale",
        remediation: expect.stringContaining("rea setup --client mimo_code"),
      }),
    );
    expect(await readFile(imported, "utf8")).toBe(pinned);
    await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports an imported entry whose environment REA rejects as invalid", async () => {
    const { home } = await installedHome("rea-mimo-claude-environment-");
    const imported = join(home, ".claude.json");
    await writeFile(
      imported,
      JSON.stringify({
        mcpServers: {
          rea: { ...claudeEntry, env: { REA_ANALYSIS_PROVIDER: "Auto" } },
        },
      }),
    );
    const invalid = {
      client: "mimo_code",
      config_path: imported,
      command_identity: "owned",
      state: "invalid",
      remediation: expect.stringMatching(
        /^MiMo Code imports this rea entry from Claude Code.*REA_ANALYSIS_PROVIDER/,
      ),
    };
    expect(await doctor(home, {}, "user")).toMatchObject(invalid);
    const scope = await existingMaintenanceScope(
      home,
      command[1] ?? "",
      { CLAUDE_CONFIG_DIR: join(home, "claude-profile") },
      { platform },
    );
    expect(scope.unresolved).toContainEqual(expect.objectContaining(invalid));
  });
});
