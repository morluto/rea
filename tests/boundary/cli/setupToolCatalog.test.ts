import { access, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { expect } from "vitest";
import { TOOL_FAMILY_IDS } from "../../../src/contracts/toolFamilyIds.js";
import { parseDshCordisDocument } from "../../../src/application/DshCordisPatch.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.for(["codex", "cursor"] as const)(
  "plans, preserves and reverses an explicit catalog selection for %s",
  async (client, { cli }) => {
    const home = await createTestTempDirectory("rea-setup-catalog-");
    const config = join(
      home,
      client === "codex" ? ".codex/config.toml" : ".cursor/mcp.json",
    );
    const original =
      client === "codex"
        ? 'model = "caller-choice"\n[features]\nmcp_tool_list_changed = false\n'
        : JSON.stringify({ caller_choice: true });
    await mkdir(dirname(config), { recursive: true });
    await writeFile(config, original);
    const environment = {
      HOME: home,
      USERPROFILE: home,
      CODEX_HOME: join(home, ".codex"),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local/share"),
      XDG_CACHE_HOME: join(home, ".cache"),
      REA_MCP_TOOL_CATALOG_PROFILE: undefined,
    };
    const setup = (approval: string, ...profiles: (string | undefined)[]) =>
      cli.run({
        arguments: [
          "setup",
          "--client",
          client,
          "--no-skill",
          approval,
          "--json",
          ...profiles.flatMap((profile) =>
            profile === undefined ? [] : ["--tool-catalog-profile", profile],
          ),
        ],
        cwd: home,
        environment,
      });
    const parse = (text: string) =>
      client === "codex" ? parseToml(text) : JSON.parse(text);
    const setting =
      client === "codex"
        ? "mcp_servers.rea.env.REA_MCP_TOOL_CATALOG_PROFILE"
        : "mcpServers.rea.env.REA_MCP_TOOL_CATALOG_PROFILE";
    const backup = `${config}.rea.backup`;
    const planned = await setup("--dry-run", "hot-cold");
    expect(planned.exitCode, planned.stderr).toBe(0);
    expect(planned.json).toMatchObject({
      status: "planned",
      plannedActions: [
        expect.objectContaining({
          detail: expect.stringContaining(
            "REA_MCP_TOOL_CATALOG_PROFILE=hot-cold",
          ),
        }),
      ],
    });
    expect(await readFile(config, "utf8")).toBe(original);
    await expect(access(backup)).rejects.toMatchObject({ code: "ENOENT" });

    const applied = await setup("--yes", "hot-cold");
    expect(applied.exitCode, applied.stderr).toBe(0);
    const saved = await readFile(config, "utf8");
    expect(parse(saved)).toHaveProperty(setting, "hot-cold");
    expect(parse(saved)).toMatchObject(parse(original));
    expect(await readFile(backup, "utf8")).toBe(original);
    for (const profile of ["hot-cold", undefined]) {
      const repeated = await setup("--yes", profile);
      expect(repeated.exitCode, repeated.stderr).toBe(0);
      expect(repeated.json).toMatchObject({
        status: "ready",
        plannedActions: [],
        appliedActions: [],
      });
      expect(await readFile(config, "utf8")).toBe(saved);
    }
    const restored = await setup("--yes", "full");
    expect(restored.exitCode, restored.stderr).toBe(0);
    const full = await readFile(config, "utf8");
    expect(parse(full)).toHaveProperty(setting, "full");
    expect(parse(full)).toMatchObject(parse(original));
    const files = await readdir(dirname(config));
    const invalid = await setup("--yes", "auto");
    expect(invalid.exitCode).not.toBe(0);
    expect(invalid.json).toMatchObject({ code: "VALIDATION_ERROR" });
    const repeated = await setup("--yes", "auto", "hot-cold");
    expect(repeated.exitCode).not.toBe(0);
    expect(repeated.json).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await readFile(config, "utf8")).toBe(full);
    expect(await readdir(dirname(config))).toEqual(files);
  },
);

cliTest.for(["codex", "cursor"] as const)(
  "keeps the full catalog by default for %s without a verified refresh selection",
  async (client, { cli }) => {
    const home = await createTestTempDirectory("rea-setup-default-catalog-");
    const result = await cli.run({
      arguments: ["setup", "--client", client, "--no-skill", "--yes", "--json"],
      cwd: home,
      environment: {
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local/share"),
        XDG_CACHE_HOME: join(home, ".cache"),
        REA_MCP_TOOL_CATALOG_PROFILE: undefined,
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const path = join(
      home,
      client === "codex" ? ".codex/config.toml" : ".cursor/mcp.json",
    );
    const text = await readFile(path, "utf8");
    const parsed = client === "codex" ? parseToml(text) : JSON.parse(text);
    expect(parsed).not.toHaveProperty(
      client === "codex"
        ? "mcp_servers.rea.env.REA_MCP_TOOL_CATALOG_PROFILE"
        : "mcpServers.rea.env.REA_MCP_TOOL_CATALOG_PROFILE",
    );
  },
);

cliTest(
  "keeps DeepSeek Harness upfront by default and restores it by explicit selection",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-dsh-catalog-");
    const dshHome = join(home, "harness");
    const config = join(dshHome, "cordis.patch.yml");
    const original =
      "- id: agent-default-model\n  config:\n    model: caller-choice\n";
    await mkdir(dshHome);
    await writeFile(config, original);
    const setup = (approval: string, profile?: string) =>
      cli.run({
        arguments: [
          "setup",
          "--client",
          "dsh",
          "--no-skill",
          approval,
          "--json",
          ...(profile === undefined ? [] : ["--tool-catalog-profile", profile]),
        ],
        cwd: home,
        environment: {
          HOME: home,
          USERPROFILE: home,
          DSH_HOME: dshHome,
          REA_MCP_TOOL_CATALOG_PROFILE: undefined,
        },
      });
    const read = () => readFile(config, "utf8");
    const setting = "env.REA_MCP_TOOL_CATALOG_PROFILE";

    const upfront = await setup("--yes");
    expect(upfront.exitCode, upfront.stderr).toBe(0);
    const initial = await read();
    const registration = parseDshCordisDocument(initial).servers.rea;
    expect(registration).toMatchObject({ transport: "stdio" });
    expect(registration).not.toHaveProperty(setting);
    expect(initial).toContain(original);

    const preview = await setup("--dry-run", "hot-cold");
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.json).toMatchObject({
      plannedActions: [
        expect.objectContaining({
          detail: expect.stringContaining(
            "REA_MCP_TOOL_CATALOG_PROFILE=hot-cold",
          ),
        }),
      ],
    });
    expect(await read()).toBe(initial);

    const optedIn = await setup("--yes", "hot-cold");
    expect(optedIn.exitCode, optedIn.stderr).toBe(0);
    const saved = await read();
    expect(parseDshCordisDocument(saved).servers.rea).toHaveProperty(
      setting,
      "hot-cold",
    );
    const repeated = await setup("--yes");
    expect(repeated.exitCode, repeated.stderr).toBe(0);
    expect(repeated.json).toMatchObject({ appliedActions: [] });
    expect(await read()).toBe(saved);

    const restored = await setup("--yes", "full");
    expect(restored.exitCode, restored.stderr).toBe(0);
    const full = await read();
    expect(parseDshCordisDocument(full).servers.rea).toHaveProperty(
      setting,
      "full",
    );
    expect(full).toContain(original);
  },
);

cliTest(
  "loads tools on demand in DSH without narrowing the server or changing other clients",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-dsh-loading-");
    const dsh = join(home, ".dsh", "cordis.patch.yml");
    const cursor = join(home, ".cursor", "mcp.json");
    const run = (...args: string[]) =>
      cli.run({
        arguments: ["setup", "--json", "--no-skill", ...args],
        cwd: home,
        environment: {
          HOME: home,
          USERPROFILE: home,
          DSH_HOME: dirname(dsh),
          REA_MCP_TOOL_CATALOG_PROFILE: undefined,
        },
      });
    const option = "--dsh-tool-loading";
    const clients = ["--client", "dsh", "--client", "cursor"];
    const hot = ["--tool-catalog-profile", "hot-cold"];
    for (const args of [
      ["--client", "cursor", option, "on-demand"],
      [...clients, option, "on-demand", ...hot],
      [...clients, option, "unknown"],
    ]) {
      expect((await run("--yes", ...args)).exitCode).not.toBe(0);
    }
    for (const config of [cursor, dsh])
      await expect(access(config)).rejects.toMatchObject({ code: "ENOENT" });

    const initial = await run(
      "--yes",
      ...clients,
      ...hot,
      "--tool-families",
      "session",
    );
    expect(initial.exitCode, initial.stderr).toBe(0);
    const saved = await readFile(cursor, "utf8");
    const read = () => readFile(dsh, "utf8");
    const original = await read();
    expect(original).not.toContain("toolLoading");
    const onDemand = [...clients, option, "on-demand"];
    const preview = await run("--dry-run", ...onDemand);
    expect(preview.json).toMatchObject({
      plannedActions: [
        expect.objectContaining({
          id: "configure_client:dsh",
          detail: expect.stringMatching(
            /toolLoading to on-demand\..*full catalog.*selected tool families.*Restart DSH/u,
          ),
        }),
      ],
    });
    expect(await read()).toBe(original);
    const enabled = await run("--yes", ...onDemand);
    expect(enabled.exitCode, enabled.stderr).toBe(0);
    const updated = await read();
    expect(parseDshCordisDocument(updated).servers.rea).toMatchObject({
      toolLoading: "on-demand",
      env: {
        REA_MCP_TOOL_CATALOG_PROFILE: "full",
        REA_MCP_TOOL_FAMILIES: "session",
      },
    });
    expect(await readFile(cursor, "utf8")).toBe(saved);
    for (const args of [onDemand, clients]) {
      const repeat = await run("--yes", ...args);
      expect(repeat.json).toMatchObject({
        status: "ready",
        appliedActions: [],
      });
      expect(await read()).toBe(updated);
    }
    const conflict = await run("--yes", ...clients, ...hot);
    expect(conflict.exitCode).not.toBe(0);
    expect(conflict.json).toMatchObject({
      appliedActions: [],
      remediation: expect.stringContaining("--dsh-tool-loading eager"),
    });
    expect(await read()).toBe(updated);
    const eager = [...clients, option, "eager"];
    const restorePlan = await run("--dry-run", ...eager);
    expect(restorePlan.json).toMatchObject({
      plannedActions: [
        expect.objectContaining({
          id: "configure_client:dsh",
          detail: expect.stringMatching(
            /toolLoading to eager\..*up front.*Restart DSH/u,
          ),
        }),
      ],
    });
    expect(await read()).toBe(updated);
    const restored = await run("--yes", ...eager);
    expect(restored.exitCode, restored.stderr).toBe(0);
    expect(parseDshCordisDocument(await read()).servers.rea).toMatchObject({
      toolLoading: "eager",
      env: { REA_MCP_TOOL_CATALOG_PROFILE: "full" },
    });
  },
);

cliTest(
  "previews, saves and reverses a tool pack without losing client settings",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-setup-pack-");
    const config = join(home, ".cursor/mcp.json");
    await mkdir(dirname(config), { recursive: true });
    const original = JSON.stringify({ caller_choice: true });
    await writeFile(config, original);
    const setup = (...args: string[]) =>
      cli.run({
        arguments: [
          "setup",
          "--client",
          "cursor",
          "--no-skill",
          "--json",
          ...args,
        ],
        cwd: home,
        environment: {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          XDG_DATA_HOME: join(home, ".local/share"),
          XDG_CACHE_HOME: join(home, ".cache"),
          REA_MCP_TOOL_FAMILIES: undefined,
          REA_MCP_TOOL_CATALOG_PROFILE: undefined,
        },
      });
    for (const invalid of [
      ["--tool-pack", "missing"],
      ["--tool-pack", "choose"],
      ["--tool-pack", "web", "--tool-families", "session"],
    ]) {
      const result = await setup("--yes", ...invalid);
      expect(result.exitCode).not.toBe(0);
      expect(await readFile(config, "utf8")).toBe(original);
    }
    const plan = await setup("--dry-run", "--tool-pack", "web");
    expect(plan.exitCode, plan.stderr).toBe(0);
    expect(plan.json).toMatchObject({
      status: "planned",
      plannedActions: [
        expect.objectContaining({
          detail: expect.stringContaining(
            "REA_MCP_TOOL_FAMILIES=browser,electron,javascript-runtime,session",
          ),
        }),
      ],
    });
    expect(await readFile(config, "utf8")).toBe(original);
    const saved = await setup(
      "--yes",
      "--tool-pack",
      "web",
      "--tool-catalog-profile",
      "hot-cold",
    );
    expect(saved.exitCode, saved.stderr).toBe(0);
    const read = async () => JSON.parse(await readFile(config, "utf8"));
    const registration = (families: string) => ({
      caller_choice: true,
      mcpServers: {
        rea: {
          env: {
            REA_MCP_TOOL_FAMILIES: families,
            REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
          },
        },
      },
    });
    expect(await read()).toMatchObject(
      registration("browser,electron,javascript-runtime,session"),
    );
    expect(await readFile(config + ".rea.backup", "utf8")).toBe(original);
    for (const args of [[], ["--tool-pack", "web"]]) {
      const repeat = await setup("--yes", ...args);
      expect(repeat.json).toMatchObject({
        status: "ready",
        appliedActions: [],
        plannedActions: [],
      });
    }
    for (const [pack, families] of [
      ["evidence", "application,session"],
      ["files", "artifact,session"],
      ["native", "native,session"],
    ] as const) {
      const switched = await setup("--yes", "--tool-pack", pack);
      expect(switched.exitCode, switched.stderr).toBe(0);
      expect(await read()).toMatchObject(registration(families));
    }
    const narrow = "managed,session,views";
    const scoped = await setup("--yes", "--tool-families", narrow);
    expect(scoped.exitCode, scoped.stderr).toBe(0);
    expect(await read()).toMatchObject(registration(narrow));
    const repeated = await setup("--yes", "--tool-families", narrow);
    expect(repeated.json).toMatchObject({
      status: "ready",
      appliedActions: [],
      plannedActions: [],
    });
    const reset = await setup("--yes", "--tool-pack", "all");
    expect(reset.exitCode, reset.stderr).toBe(0);
    expect(await read()).toMatchObject(registration(TOOL_FAMILY_IDS.join(",")));
  },
);
