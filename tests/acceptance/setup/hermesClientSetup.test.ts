import {
  access,
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { userInfo } from "node:os";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";

import { PRODUCT_IDENTITY } from "../../../src/identity.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";

const ownedPackageArgsLine = `    args: [-y, ${PRODUCT_IDENTITY.packageName}, mcp]`;
let sharedHome = "";

beforeAll(async () => {
  sharedHome = (await createTestWorkspace("rea-hermes-suite-")).root;
});

beforeEach(async () => {
  for (const entry of await readdir(sharedHome))
    await rm(join(sharedHome, entry), { recursive: true, force: true });
});

afterAll(async () => {
  if (sharedHome !== "") await removeTestWorkspace(sharedHome);
});

for (const [version, keyStyle] of [
  ["1.1", "quoted"],
  ["1.2", "quoted"],
  ["1.2", "plain"],
] as const) {
  cliTest(
    `Hermes setup preserves string environment values under YAML ${version} with ${keyStyle} keys`,
    async ({ cli }) => {
      const home = sharedHome;
      const profile = join(home, "hermes");
      const config = join(profile, "config.yaml");
      const environment = {
        REA_MCP_OUTPUT_SCHEMA_PROFILE: "off",
        ON: "on",
        YES: "yes",
        NO: "no",
        SHORT_TRUE: "y",
        SHORT_FALSE: "n",
        DATE: "2026-10-14",
        TIME: "12:34:56",
        FLOAT: "1.0e-7",
        OCTAL: "0600",
        NULL_WORD: "NULL",
        NULL_MARKER: "~",
      };
      const directive = version === "1.2" ? "%YAML 1.2\n---\n" : "";
      const settings =
        directive +
        "# User settings\nnotifications: on\ndate: 2026-10-14\n" +
        "timestamp: 2026-10-14T00:00:00.123456+08:00\n";
      const original =
        settings +
        `mcp_servers:\n  rea:\n    command: npx\n${ownedPackageArgsLine}\n    env:\n` +
        Object.entries(environment)
          .map(
            ([key, value]) =>
              `      ${keyStyle === "plain" ? key : JSON.stringify(key)}: ${JSON.stringify(value)}\n`,
          )
          .join("");
      await mkdir(profile);
      await writeFile(config, original);
      const run = (arguments_: readonly string[]) =>
        cli.run({
          arguments: arguments_,
          cwd: home,
          environment: { USERPROFILE: home, HERMES_HOME: profile },
        });
      const setup = [
        "setup",
        "--client",
        "hermes",
        "--skill=false",
        "--yes",
        "--json",
      ];
      expect((await run(setup)).json).toMatchObject({ status: "ready" });
      const configured = await readFile(config, "utf8");
      expect(parse(configured, { version })).toMatchObject({
        mcp_servers: { rea: { env: environment, enabled: true } },
      });
      // Hermes's C loader applies YAML 1.1 even with the explicit directive.
      // Independently model that schema; real Hermes loader verification is
      // recorded in the PR rather than requiring Python dependencies in CI.
      if (keyStyle === "plain") {
        // The real C loader rejects these YAML 1.2 string keys as duplicate
        // boolean keys. Preserve that fallback rather than changing how
        // Hermes interprets unrelated user settings.
        for (const text of [original, configured])
          expect(() =>
            parse(text.slice(directive.length), { version: "1.1" }),
          ).toThrow("Map keys must be unique");
      } else {
        expect(
          parse(configured.slice(directive.length), { version: "1.1" }),
        ).toMatchObject({
          mcp_servers: { rea: { env: environment, enabled: true } },
        });
      }
      expect(configured.startsWith(settings)).toBe(true);
      expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
      expect(
        (await run(["doctor", "--client", "hermes", "--json"])).json,
      ).toMatchObject({
        healthy: true,
        identity: { registrations: [{ client: "hermes", state: "aligned" }] },
      });
      expect((await run(setup)).json).toMatchObject({
        status: "ready",
        appliedActions: [],
      });
      expect(await readFile(config, "utf8")).toBe(configured);
    },
  );
}

cliTest(
  "Hermes setup preserves an existing tool allowlist and client-owned policy",
  async ({ cli }) => {
    const home = sharedHome;
    const profile = join(home, "hermes");
    const config = join(profile, "config.yaml");
    const original = [
      "# Caller configuration",
      "mcp_servers:",
      "  rea: # Registration explanation",
      "    command: npx # Launcher explanation",
      ownedPackageArgsLine,
      "    env:",
      "      CALLER_SETTING: keep exactly",
      "    # Curated for this client.",
      "    tools:",
      "      include: [open_binary, binary_overview]",
      "      future_option:",
      "        selected: caller choice",
      "    future_policy:",
      "      review: required",
      "",
    ].join("\n");
    await mkdir(profile);
    await writeFile(config, original);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment: { USERPROFILE: home, HERMES_HOME: profile },
      });
    const setup = ["setup", "--client", "hermes", "--skill=false", "--json"];
    const preview = await run([...setup, "--dry-run"]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.json).toMatchObject({
      status: "planned",
      plannedActions: expect.arrayContaining([
        expect.objectContaining({ target: config }),
      ]),
    });
    expect(await readFile(config, "utf8")).toBe(original);
    await expect(access(`${config}.rea.backup`)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const applied = await run([...setup, "--yes"]);
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(applied.json).toMatchObject({
      status: "ready",
      clients: { hermes: { status: "configured" } },
    });
    const configured = await readFile(config, "utf8");
    expect(parse(configured)).toMatchObject({
      mcp_servers: {
        rea: {
          command: expect.stringMatching(/\S/u),
          args: expect.arrayContaining(["mcp"]),
          enabled: true,
          env: { CALLER_SETTING: "keep exactly" },
          tools: {
            include: ["open_binary", "binary_overview"],
            future_option: { selected: "caller choice" },
          },
          future_policy: { review: "required" },
        },
      },
    });
    expect(parse(configured)).not.toMatchObject({
      mcp_servers: { rea: { command: "rea" } },
    });
    expect(configured).toContain("# Curated for this client.");
    expect(configured).toContain("# Registration explanation");
    expect(configured).toContain("# Launcher explanation");
    expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
    expect(
      (await run(["doctor", "--client", "hermes", "--skill=false", "--json"]))
        .json,
    ).toMatchObject({
      identity: { registrations: [{ client: "hermes", state: "aligned" }] },
    });
    const repeated = await run([...setup, "--yes"]);
    expect(repeated.exitCode, repeated.stdout).toBe(0);
    expect(repeated.json).toMatchObject({
      status: "ready",
      appliedActions: [],
    });
    expect(await readFile(config, "utf8")).toBe(configured);
    expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
  },
);

cliTest(
  "Hermes setup, doctor and uninstall use the expanded profile and its personal skill",
  async ({ cli }) => {
    const home = sharedHome;
    const profile = join(home, "profile");
    const config = join(profile, "config.yaml");
    const skill = join(profile, "skills/reverse-engineer-anything/SKILL.md");
    const original =
      "# user settings\nmodel: custom\nmcp_servers:\n  other:\n    command: other-server\n";
    await mkdir(profile);
    await writeFile(config, original);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment: {
          USERPROFILE: home,
          REA_CLIENT_PROFILE_HOME: home,
          HERMES_HOME: " ${REA_CLIENT_PROFILE_HOME}/profile ",
        },
      });
    const planned = await run([
      "setup",
      "--client",
      "hermes",
      "--dry-run",
      "--json",
    ]);
    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.json).toMatchObject({
      status: "planned",
      plannedActions: expect.arrayContaining([
        expect.objectContaining({ target: config }),
        expect.objectContaining({
          target: join(profile, "skills/reverse-engineer-anything"),
        }),
      ]),
    });
    expect(await readFile(config, "utf8")).toBe(original);
    await expect(access(skill)).rejects.toMatchObject({ code: "ENOENT" });
    const applied = await run([
      "setup",
      "--client",
      "hermes",
      "--yes",
      "--json",
    ]);
    expect(applied.exitCode, applied.stdout).toBe(0);
    expect(applied.json).toMatchObject({ status: "ready" });
    expect(parse(await readFile(config, "utf8"))).toMatchObject({
      model: "custom",
      mcp_servers: {
        other: { command: "other-server" },
        rea: { enabled: true },
      },
    });
    expect(await readFile(config + ".rea.backup", "utf8")).toBe(original);
    expect(await readFile(skill, "utf8")).toContain(
      "reverse-engineer-anything",
    );
    await expect(
      access(join(home, ".agents/skills/reverse-engineer-anything/SKILL.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const doctor = await run([
      "doctor",
      "--client",
      "hermes",
      "--skill",
      "--json",
    ]);
    expect(doctor.exitCode, doctor.stdout).toBe(0);
    expect(doctor.json).toMatchObject({
      healthy: true,
      identity: { skill: { state: "aligned" } },
    });
    const repeat = await run([
      "setup",
      "--client",
      "hermes",
      "--yes",
      "--json",
    ]);
    expect(repeat.json).toMatchObject({ status: "ready", appliedActions: [] });
    const uninstall = await run(["uninstall", "--json"]);
    expect(uninstall.exitCode, uninstall.stdout).toBe(0);
    expect(parse(await readFile(config, "utf8"))).toEqual(parse(original));
    await expect(access(skill)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

for (const selection of ["default", "custom", "suffix", "explicit"] as const) {
  cliTest(
    `Hermes ${selection} sticky-profile selection preserves the root configuration`,
    async ({ cli }) => {
      const home = sharedHome;
      const suffix = selection === "suffix" ? "-dev" : "";
      const native =
        process.platform === "win32"
          ? join(home, "AppData", "Local", `hermes${suffix}`)
          : join(home, `.hermes${suffix}`);
      const root = selection === "custom" ? join(home, "custom root") : native;
      const profile = join(
        root,
        "profiles",
        selection === "explicit" ? "other" : "coder",
      );
      await mkdir(profile, { recursive: true });
      const original =
        "# profile settings\nmodel: custom\nmcp_servers:\n  other:\n    command: other-server\n";
      const config = join(profile, "config.yaml");
      const rootConfig = join(root, "config.yaml");
      await writeFile(config, original);
      await writeFile(rootConfig, "model: root-model\n");
      await writeFile(join(root, "active_profile"), "\uFEFFCoDeR\r\n");
      const run = (args: readonly string[]) =>
        cli.run({
          arguments: args,
          cwd: home,
          environment: {
            USERPROFILE: home,
            LOCALAPPDATA: join(home, "AppData", "Local"),
            HERMES_DATA_DIR_SUFFIX: suffix,
            HERMES_HOME:
              selection === "explicit"
                ? profile
                : selection === "custom"
                  ? root
                  : undefined,
          },
        });
      const plan = await run([
        "setup",
        "--client",
        "hermes",
        "--dry-run",
        "--json",
      ]);
      expect(plan.exitCode, plan.stdout).toBe(0);
      expect(plan.json).toMatchObject({
        status: "planned",
        plannedActions: expect.arrayContaining([
          expect.objectContaining({ target: config }),
          expect.objectContaining({
            target: join(profile, "skills", "reverse-engineer-anything"),
          }),
        ]),
      });
      const applied = await run([
        "setup",
        "--client",
        "hermes",
        "--yes",
        "--json",
      ]);
      expect(applied.exitCode, applied.stdout).toBe(0);
      expect(parse(await readFile(config, "utf8"))).toMatchObject({
        mcp_servers: {
          rea: { enabled: true },
          other: { command: "other-server" },
        },
      });
      expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
      const skill = join(
        profile,
        "skills",
        "reverse-engineer-anything",
        "SKILL.md",
      );
      expect(await readFile(skill, "utf8")).toContain(
        "name: reverse-engineer-anything",
      );
      if (selection === "custom") {
        const doctor = await run([
          "doctor",
          "--client",
          "hermes",
          "--skill",
          "--json",
        ]);
        expect(doctor.exitCode, doctor.stdout).toBe(0);
        expect(doctor.json).toMatchObject({
          healthy: true,
          identity: {
            skill: { state: "aligned" },
            registrations: expect.arrayContaining([
              expect.objectContaining({
                client: "hermes",
                config_path: config,
                state: "aligned",
              }),
            ]),
          },
        });
        expect(
          (await run(["setup", "--client", "hermes", "--yes", "--json"])).json,
        ).toMatchObject({ appliedActions: [] });
        expect((await run(["uninstall", "--json"])).exitCode).toBe(0);
        expect(parse(await readFile(config, "utf8"))).toEqual(parse(original));
        await expect(access(skill)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(await readFile(rootConfig, "utf8")).toBe("model: root-model\n");
      await expect(access(`${rootConfig}.rea.backup`)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        access(join(root, "skills", "reverse-engineer-anything")),
      ).rejects.toMatchObject({ code: "ENOENT" });
    },
  );
}
for (const selection of [
  "missing-native",
  "selected",
  "nested-selected",
  "default-native",
  "symlink",
  "unselected",
  "missing-nested",
] as const) {
  cliTest(
    `Hermes nested homes resolve selection from the override root: ${selection}`,
    async ({ cli }) => {
      const home = sharedHome;
      const native =
        process.platform === "win32"
          ? join(home, "AppData", "Local", "hermes")
          : join(home, ".hermes");
      if (selection === "symlink") {
        const physicalRoot = join(home, "hermes-data");
        await mkdir(physicalRoot);
        await mkdir(dirname(native), { recursive: true });
        await symlink(
          physicalRoot,
          native,
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const root = join(native, "sub");
      const otherConfig = join(root, "profiles", "other", "config.yaml");
      await mkdir(join(root, "profiles", "other"), { recursive: true });
      await writeFile(otherConfig, "model: other\n");
      if (selection === "unselected") {
        // No selection file: the override root itself is the home.
      } else if (selection === "missing-nested") {
        await writeFile(join(root, "active_profile"), "ghost");
      } else {
        await writeFile(join(root, "active_profile"), "other");
      }
      await writeFile(join(root, "config.yaml"), "model: nested-root\n");
      if (selection !== "default-native")
        await writeFile(join(native, "active_profile"), "coder");
      if (selection === "missing-native" || selection === "nested-selected") {
        await mkdir(join(root, "profiles", "coder"), { recursive: true });
        await writeFile(
          join(root, "profiles", "coder", "config.yaml"),
          "model: nested-coder\n",
        );
      }
      const profile = join(native, "profiles", "coder");
      if (selection !== "missing-native" && selection !== "default-native") {
        await mkdir(profile, { recursive: true });
        await writeFile(join(profile, "config.yaml"), "model: native-coder\n");
      }
      const plan = await cli.run({
        arguments: ["setup", "--client", "hermes", "--dry-run", "--json"],
        cwd: home,
        environment: {
          USERPROFILE: home,
          LOCALAPPDATA: join(home, "AppData", "Local"),
          HERMES_HOME: root,
        },
      });
      if (selection === "missing-nested") {
        expect(plan.exitCode).toBe(1);
        expect(plan.json).toMatchObject({
          status: "needs_human",
          plannedActions: [],
          appliedActions: [],
          remediation: expect.stringContaining('Hermes profile "ghost"'),
        });
      } else {
        const selected =
          selection === "unselected" ? root : join(root, "profiles", "other");
        expect(plan.exitCode, plan.stdout).toBe(0);
        expect(plan.json).toMatchObject({
          status: "planned",
          plannedActions: expect.arrayContaining([
            expect.objectContaining({ target: join(selected, "config.yaml") }),
            expect.objectContaining({
              target: join(selected, "skills", "reverse-engineer-anything"),
            }),
          ]),
          appliedActions: [],
        });
      }
      expect(await readFile(otherConfig, "utf8")).toBe("model: other\n");
      expect(await readFile(join(root, "config.yaml"), "utf8")).toBe(
        "model: nested-root\n",
      );
      if (selection === "missing-nested")
        expect(await readFile(join(root, "active_profile"), "utf8")).toBe(
          "ghost",
        );
      else if (selection !== "unselected")
        expect(await readFile(join(root, "active_profile"), "utf8")).toBe(
          "other",
        );
      if (selection !== "default-native")
        expect(await readFile(join(native, "active_profile"), "utf8")).toBe(
          "coder",
        );
      if (selection !== "missing-native" && selection !== "default-native")
        expect(await readFile(join(profile, "config.yaml"), "utf8")).toBe(
          "model: native-coder\n",
        );
      if (selection === "missing-native" || selection === "nested-selected")
        expect(
          await readFile(
            join(root, "profiles", "coder", "config.yaml"),
            "utf8",
          ),
        ).toBe("model: nested-coder\n");
      for (const directory of [
        native,
        root,
        profile,
        join(root, "profiles", "coder"),
        join(root, "profiles", "other"),
      ]) {
        await expect(
          access(join(directory, "config.yaml.rea.backup")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(access(join(directory, "skills"))).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    },
  );
}

for (const layout of ["symlinked-default", "escaping-prefix"] as const) {
  cliTest(
    `Hermes preview resolves existing ancestors for missing and existing overrides: ${layout}`,
    async ({ cli }) => {
      const home = sharedHome;
      const native =
        process.platform === "win32"
          ? join(home, "AppData", "Local", "hermes")
          : join(home, ".hermes");
      const physical = join(home, "hermes-data");
      await mkdir(physical);
      await mkdir(dirname(native), { recursive: true });
      const linkType = process.platform === "win32" ? "junction" : "dir";
      let root: string;
      if (layout === "symlinked-default") {
        await symlink(physical, native, linkType);
        root = join(native, "new");
      } else {
        await mkdir(native);
        await symlink(physical, join(native, "link"), linkType);
        root = join(native, "link", "new");
      }
      const profile = join(native, "profiles", "coder");
      const config = join(profile, "config.yaml");
      await mkdir(profile, { recursive: true });
      await writeFile(config, "model: native-coder\n");
      await writeFile(join(native, "active_profile"), "coder");
      for (const exists of [false, true]) {
        if (exists) await mkdir(root);
        // Model C: the override root owns its selection, so a symlinked
        // default home no longer redirects the plan to the native profile.
        const selected = root;
        const plan = await cli.run({
          arguments: ["setup", "--client", "hermes", "--dry-run", "--json"],
          cwd: home,
          environment: {
            USERPROFILE: home,
            LOCALAPPDATA: join(home, "AppData", "Local"),
            HERMES_HOME: root,
          },
        });
        expect(plan.exitCode, plan.stdout).toBe(0);
        expect(plan.json).toMatchObject({
          status: "planned",
          plannedActions: expect.arrayContaining([
            expect.objectContaining({
              id: "configure_client:hermes",
              kind: "configure_client",
              target: join(selected, "config.yaml"),
              operation: "create",
            }),
            expect.objectContaining({
              id: "install_skill:hermes",
              kind: "install_skill",
              target: join(selected, "skills", "reverse-engineer-anything"),
              operation: "install",
            }),
          ]),
          appliedActions: [],
        });
        expect(plan.json).not.toMatchObject({
          plannedActions: expect.arrayContaining([
            expect.objectContaining({ backupPath: expect.any(String) }),
          ]),
        });
        if (!exists)
          await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
        for (const directory of [native, root, profile]) {
          await expect(access(join(directory, "skills"))).rejects.toMatchObject(
            { code: "ENOENT" },
          );
          await expect(
            access(join(directory, "config.yaml.rea.backup")),
          ).rejects.toMatchObject({ code: "ENOENT" });
        }
        await expect(access(join(root, "config.yaml"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect(await readFile(config, "utf8")).toBe("model: native-coder\n");
        expect(await readFile(join(native, "active_profile"), "utf8")).toBe(
          "coder",
        );
      }
    },
  );
}

for (const name of ["missing", "deleted", "ghost", "../escape", "root"]) {
  cliTest(
    `Hermes rejects unusable sticky profile ${name} without writing a fallback home`,
    async ({ cli }) => {
      const home = sharedHome;
      const root = join(home, "hermes root");
      await mkdir(root);
      await writeFile(join(root, "active_profile"), name);
      const config = join(root, "profiles", name, "config.yaml");
      const deletionDirectory = join(root, "profiles", ".deleted");
      const tombstone = join(deletionDirectory, name);
      const original =
        "model: custom\nmcp_servers: {rea: {command: rea, args: [mcp]}}\n";
      if (name === "deleted" || name === "ghost") {
        await mkdir(join(root, "profiles", name), { recursive: true });
        if (name === "deleted") {
          await writeFile(config, original);
          await mkdir(deletionDirectory);
          await writeFile(tombstone, "deleted\n");
        }
      }
      const run = (args: readonly string[]) =>
        cli.run({
          arguments: args,
          cwd: home,
          environment: { USERPROFILE: home, HERMES_HOME: root },
        });
      const setup = ["setup", "--client", "hermes", "--yes", "--json"];
      const rejected = await run(setup);
      expect(rejected.exitCode).not.toBe(0);
      expect(rejected.json).toMatchObject({
        status: "needs_human",
        plannedActions: [],
        appliedActions: [],
        remediation: expect.stringContaining("Hermes profile"),
      });
      await expect(access(join(root, "config.yaml"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(access(join(root, "skills"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      if (
        name === "deleted" &&
        process.platform !== "win32" &&
        process.getuid?.() !== 0
      ) {
        await chmod(deletionDirectory, 0o000);
        try {
          await expect(access(tombstone)).rejects.toMatchObject({
            code: "EACCES",
          });
          const unavailable = await run(setup);
          expect(await readFile(config, "utf8")).toBe(original);
          await expect(access(`${config}.rea.backup`)).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(unavailable.exitCode).not.toBe(0);
          expect(unavailable.json).toMatchObject({
            status: "needs_human",
            plannedActions: [],
            appliedActions: [],
            remediation: expect.stringContaining(tombstone),
          });

          const removal = await run(["uninstall", "--json"]);
          expect(await readFile(config, "utf8")).toBe(original);
          await expect(access(`${config}.rea.backup`)).rejects.toMatchObject({
            code: "ENOENT",
          });
          expect(removal.exitCode).not.toBe(0);
          expect(removal.json).toMatchObject({
            status: "failed",
            items: expect.arrayContaining([
              expect.objectContaining({
                name: "hermes",
                status: "failed",
                configuration_path: tombstone,
              }),
            ]),
          });
        } finally {
          await chmod(deletionDirectory, 0o700);
        }
      }
      if (name !== "missing") return;
      const doctor = await run(["doctor", "--client", "hermes", "--json"]);
      expect(doctor.exitCode).not.toBe(0);
      expect(doctor.json).toMatchObject({
        identity: {
          registrations: expect.arrayContaining([
            expect.objectContaining({
              client: "hermes",
              state: "unknown",
              command: [],
              command_identity: "unknown",
              remediation: expect.stringContaining("Hermes profile"),
            }),
          ]),
        },
      });
      const unrelated = await run([
        "setup",
        "--client",
        "codex",
        "--yes",
        "--json",
      ]);
      expect(unrelated.exitCode, unrelated.stdout).toBe(0);
    },
  );
}

cliTest.skipIf(process.platform === "win32")(
  "Hermes named-user home aligns setup, doctor, skill and uninstall despite an isolated HOME",
  async ({ cli }) => {
    const account = userInfo();
    const accountHome = await realpath(account.homedir);
    // Keep the unexpanded tilde path inside the fixture even after its ".." segments.
    const home = join(sharedHome, relative("/", accountHome));
    await mkdir(home, { recursive: true });
    const temporary = await createTestTempDirectory(
      "rea-hermes-named-profile-",
    );
    const suffix = relative(accountHome, temporary);
    // Exercise the real named-account lookup without requiring a writable
    // account home. Resolve parent traversal from its physical directory while
    // keeping the named home's expanded spelling, including parent segments.
    const profile = `${account.homedir.replace(/\/+$/u, "")}/${suffix}`;
    const override = `~${account.username}//${suffix}`;
    const literalProfile = join(home, override);
    expect(literalProfile).not.toBe(temporary);
    const config = `${profile}/config.yaml`;
    const skill = `${profile}/skills/reverse-engineer-anything/SKILL.md`;
    const original =
      "# owned fixture\nmodel: custom\nmcp_servers:\n  other:\n    command: other-server\n";
    await writeFile(config, original);
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment: {
          USERPROFILE: home,
          HERMES_HOME: "$REA_HERMES_PROFILE",
          REA_HERMES_PROFILE: override,
        },
      });
    const planned = await run([
      "setup",
      "--client",
      "hermes",
      "--dry-run",
      "--json",
    ]);
    expect(planned.exitCode, planned.stdout).toBe(0);
    expect(planned.json).toMatchObject({
      status: "planned",
      plannedActions: expect.arrayContaining([
        expect.objectContaining({ target: config }),
        expect.objectContaining({
          target: `${profile}/skills/reverse-engineer-anything`,
        }),
      ]),
    });
    expect(await readFile(config, "utf8")).toBe(original);
    await expect(access(skill)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      (await run(["setup", "--client", "hermes", "--yes", "--json"])).json,
    ).toMatchObject({ status: "ready" });
    expect(parse(await readFile(config, "utf8"))).toMatchObject({
      model: "custom",
      mcp_servers: {
        other: { command: "other-server" },
        rea: { enabled: true },
      },
    });
    expect(await readFile(`${config}.rea.backup`, "utf8")).toBe(original);
    expect(await readFile(skill, "utf8")).toContain(
      "name: reverse-engineer-anything",
    );
    expect(
      (await run(["doctor", "--client", "hermes", "--skill", "--json"])).json,
    ).toMatchObject({
      healthy: true,
      identity: { skill: { state: "aligned" } },
    });
    expect(
      (await run(["setup", "--client", "hermes", "--yes", "--json"])).json,
    ).toMatchObject({ status: "ready", appliedActions: [] });
    expect((await run(["uninstall", "--json"])).exitCode).toBe(0);
    expect(parse(await readFile(config, "utf8"))).toEqual(parse(original));
    await expect(access(skill)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(literalProfile)).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

cliTest(
  "Hermes unresolved named home refuses setup before writes and remains diagnostic in doctor",
  async ({ cli }) => {
    const home = sharedHome;
    const override = `~${userInfo().username}-other/profile`;
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: arguments_,
        cwd: home,
        environment: { USERPROFILE: home, HERMES_HOME: override },
      });
    const setup = await run(["setup", "--client", "hermes", "--yes", "--json"]);
    expect(setup.exitCode).not.toBe(0);
    expect(setup.json).toMatchObject({
      status: "needs_human",
      plannedActions: [],
      appliedActions: [],
      remediation: expect.stringContaining("absolute HERMES_HOME"),
    });
    const doctor = await run([
      "doctor",
      "--client",
      "hermes",
      "--skill",
      "--json",
    ]);
    expect(doctor.exitCode).not.toBe(0);
    expect(doctor.json).toMatchObject({
      identity: {
        registrations: expect.arrayContaining([
          expect.objectContaining({
            client: "hermes",
            state: "unknown",
            command: [],
            command_identity: "unknown",
            remediation: expect.stringContaining("absolute HERMES_HOME"),
          }),
        ]),
      },
      scope_checks: expect.arrayContaining([
        expect.objectContaining({
          name: "registration:hermes",
          ok: false,
          classification: "unknown",
        }),
      ]),
    });
    await expect(access(join(home, override))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(
      access(join(home, ".agents/skills/reverse-engineer-anything")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);
