import {
  access,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest.for(["root", "references"] as const)(
  "direct setup rejects a linked skill %s during planning before configuring a client",
  async (kind, { cli }) => {
    const directory = await createTestTempDirectory("rea-skill-preflight-");
    const selected = join(
      directory,
      ".claude/skills/reverse-engineer-anything",
    );
    const managed = join(directory, "user-managed");
    const source = resolve("skills/reverse-engineer-anything");
    await mkdir(kind === "root" ? dirname(selected) : selected, {
      recursive: true,
    });
    await cp(kind === "root" ? source : join(source, "references"), managed, {
      recursive: true,
    });
    if (kind === "references")
      await cp(join(source, "SKILL.md"), join(selected, "SKILL.md"));
    const link = kind === "root" ? selected : join(selected, "references");
    const manifest = join(kind === "root" ? managed : selected, "SKILL.md");
    const reference = join(
      kind === "root" ? join(managed, "references") : managed,
      "native-and-artifacts.md",
    );
    const originalManifest = await readFile(manifest);
    const originalReference = await readFile(reference);
    await symlink(
      managed,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );
    const run = (arguments_: readonly string[]) =>
      cli.run({
        arguments: [...arguments_, "--json"],
        cwd: directory,
        environment: { USERPROFILE: directory },
      });
    const setupArguments = [
      "setup",
      "--client",
      "claude_code",
      "--skill-client",
      "claude_code",
    ];
    const preview = await run([...setupArguments, "--dry-run"]);
    const applied = await run([...setupArguments, "--yes"]);
    const failures = [preview, applied];
    if (kind === "root") {
      const skillOnly = await run([
        "setup",
        "--skill-client",
        "claude_code",
        "--yes",
      ]);
      expect(skillOnly.stdout).toContain("symbolic link");
      failures.push(skillOnly);
    }
    const configuration = join(directory, ".claude.json");
    await expect(access(configuration)).rejects.toMatchObject({
      code: "ENOENT",
    });
    for (const result of failures) {
      expect(result.exitCode, result.stdout).toBe(1);
      expect(result.json).toMatchObject({
        status: "needs_human",
        code: "skill_install_failed",
        appliedActions: [],
      });
      expect(result.json).toMatchObject({
        remediation: expect.stringContaining(link),
      });
      expect(result.stdout).toContain("--skill=false");
    }
    const doctor = await run(["doctor", "--client", "claude_code", "--skill"]);
    expect(doctor.exitCode, doctor.stdout).toBe(1);
    expect(doctor.json).toMatchObject({
      healthy: false,
      identity: { skill: { state: "unmanaged" } },
    });
    expect(doctor.json).toMatchObject({
      identity: { skill: { remediation: expect.stringContaining(link) } },
    });
    if (kind === "root") {
      const registration = await run([
        "setup",
        "--client",
        "claude_code",
        "--skill=false",
        "--yes",
      ]);
      expect(registration.exitCode, registration.stdout).toBe(0);
      expect(registration.json).toMatchObject({ status: "ready" });
      await access(configuration);
      expect((await readdir(managed)).sort()).toEqual([
        "SKILL.md",
        "references",
      ]);
    }
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect((await readFile(manifest)).equals(originalManifest)).toBe(true);
    expect((await readFile(reference)).equals(originalReference)).toBe(true);
  },
);

cliTest(
  "uninstall reports retained references and preserves their ownership manifest",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-skill-retained-cli-");
    const selected = join(
      directory,
      ".claude/skills/reverse-engineer-anything",
    );
    const managed = join(directory, "user-managed-references");
    const source = resolve("skills/reverse-engineer-anything");
    await mkdir(selected, { recursive: true });
    await cp(join(source, "SKILL.md"), join(selected, "SKILL.md"));
    await cp(join(source, "references"), managed, { recursive: true });
    await symlink(
      managed,
      join(selected, "references"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const before = await readFile(join(managed, "native-and-artifacts.md"));
    const result = await cli.run({
      arguments: ["uninstall", "--json"],
      cwd: directory,
      environment: { USERPROFILE: directory },
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "skill",
          status: "retained",
          detail: expect.stringContaining("retained"),
        }),
      ]),
    });
    expect(
      Buffer.compare(
        await readFile(join(selected, "SKILL.md")),
        await readFile(join(source, "SKILL.md")),
      ),
    ).toBe(0);
    expect(
      Buffer.compare(
        await readFile(join(managed, "native-and-artifacts.md")),
        before,
      ),
    ).toBe(0);
    expect((await lstat(join(selected, "references"))).isSymbolicLink()).toBe(
      true,
    );
  },
);

cliTest(
  "standalone --skill installs the shared copy even with a registered client",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-shared-skill-");
    const run = (args: readonly string[]) =>
      cli.run({
        arguments: ["setup", ...args, "--json"],
        cwd: directory,
        environment: { USERPROFILE: directory },
      });
    const registered = await run([
      "--client",
      "claude_code",
      "--skill=false",
      "--yes",
    ]);
    expect(registered.exitCode, registered.stderr).toBe(0);
    const shared = join(directory, ".agents/skills/reverse-engineer-anything");
    const preview = await run(["--skill", "--dry-run"]);
    expect(preview.json).toMatchObject({
      status: "planned",
      plannedActions: [{ kind: "install_skill", target: shared }],
    });
    const installed = await run(["--skill", "--yes"]);
    expect(installed.json).toMatchObject({
      status: "ready",
      doctor: { scope: { clients: [], skill_clients: ["shared"] } },
    });
    await access(join(shared, "SKILL.md"));
    await expect(
      access(join(directory, ".claude/skills/reverse-engineer-anything")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

cliTest.for([
  ["--tool-families", "session"],
  ["--tool-pack", "web"],
  ["--tool-catalog-profile", "hot-cold"],
] as const)(
  "--skill %s keeps a registered client in scope",
  async (toolOption, { cli }) => {
    const home = await createTestTempDirectory("rea-skill-tool-options-");
    const profile = join(home, ".qwen");
    const environment = { USERPROFILE: home, QWEN_HOME: profile };
    const run = (args: readonly string[]) =>
      cli.run({ arguments: ["setup", ...args, "--json"], environment });
    const registered = await run([
      "--client",
      "qwen_code",
      "--skill=false",
      "--yes",
    ]);
    expect(registered.exitCode, registered.stderr).toBe(0);
    const settings = await readFile(join(profile, "settings.json"), "utf8");

    const standalone = await run(["--skill", "--dry-run"]);
    expect(standalone.json).toMatchObject({
      status: "planned",
      plannedActions: [{ kind: "install_skill" }],
    });

    const selected = await run(["--skill", ...toolOption, "--dry-run"]);
    expect(selected.exitCode, selected.stderr).toBe(0);
    expect(selected.json).toMatchObject({
      plannedActions: expect.arrayContaining([
        expect.objectContaining({ id: "configure_client:qwen_code" }),
      ]),
    });
    expect(await readFile(join(profile, "settings.json"), "utf8")).toBe(
      settings,
    );
  },
);

cliTest(
  "skill-only setup verifies its selected client copy on install, rerun and repair",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-selected-skill-");
    const selected = join(
      directory,
      ".claude/skills/reverse-engineer-anything",
    );
    const shared = join(directory, ".agents/skills/reverse-engineer-anything");
    const run = (args: readonly string[]) =>
      cli.run({
        arguments: [...args, "--json"],
        cwd: directory,
        environment: { USERPROFILE: directory },
      });
    const preview = await run([
      "setup",
      "--skill-client",
      "claude_code",
      "--dry-run",
    ]);
    expect(preview.exitCode, preview.stdout).toBe(0);
    expect(preview.json).toMatchObject({
      status: "planned",
      doctor: {
        scope: {
          clients: [],
          skill: true,
          skill_clients: ["claude_code"],
        },
      },
    });
    const registered = await run([
      "setup",
      "--client",
      "claude_code",
      "--skill=false",
      "--yes",
    ]);
    expect(registered.exitCode, registered.stderr).toBe(0);
    const configuration = join(directory, ".claude.json");
    const before = await readFile(configuration, "utf8");
    const args = ["setup", "--skill-client", "claude_code", "--yes"];
    const installed = await run(args);
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect(installed.json).toMatchObject({
      status: "ready",
      appliedActions: ["installed_skill"],
      doctor: {
        healthy: true,
        scope: { clients: [], skill: true, skill_clients: ["claude_code"] },
        identity: { skill: { state: "aligned" } },
      },
    });
    const bundle = resolve("skills/reverse-engineer-anything");
    const assertAligned = async () => {
      for (const entry of await readdir(bundle, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        const path = relative(bundle, join(entry.parentPath, entry.name));
        expect(
          Buffer.compare(
            await readFile(join(selected, path)),
            await readFile(join(bundle, path)),
          ),
        ).toBe(0);
      }
    };
    await assertAligned();
    const repeated = await run(args);
    expect(repeated.exitCode, repeated.stdout).toBe(0);
    expect(repeated.json).toMatchObject({
      status: "ready",
      appliedActions: [],
    });

    await writeFile(
      join(selected, "references/native-and-artifacts.md"),
      "damaged selected copy\n",
    );
    const damaged = await run(["doctor", "--client", "claude_code", "--skill"]);
    expect(damaged.json).toMatchObject({
      healthy: false,
      identity: { skill: { state: "stale" } },
    });
    const repaired = await run(args);
    expect(repaired.exitCode, repaired.stdout).toBe(0);
    expect(repaired.json).toMatchObject({
      status: "ready",
      appliedActions: ["installed_skill"],
    });
    await assertAligned();
    await expect(access(shared)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(configuration, "utf8")).toBe(before);

    const sharedControl = await run([
      "setup",
      "--skill-client",
      "shared",
      "--yes",
    ]);
    expect(sharedControl.exitCode, sharedControl.stdout).toBe(0);
    expect(sharedControl.json).toMatchObject({ status: "ready" });
    await access(join(shared, "SKILL.md"));
  },
);

cliTest(
  "setup installs and repairs the VB6 guide and uninstall removes it without touching user files",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-vb6-skill-");
    const selected = join(
      directory,
      ".claude/skills/reverse-engineer-anything",
    );
    const reference = "references/vb6-native-ocx.md";
    const guide = join(selected, reference);
    const expected = await readFile(
      resolve("skills/reverse-engineer-anything", reference),
    );
    const run = (args: readonly string[]) =>
      cli.run({
        arguments: [...args, "--json"],
        cwd: directory,
        environment: { HOME: directory, USERPROFILE: directory },
      });
    const setup = ["setup", "--skill-client", "claude_code", "--yes"];

    const installed = await run(setup);
    expect(installed.exitCode, installed.stdout).toBe(0);
    expect((await readFile(guide)).equals(expected)).toBe(true);
    const repeated = await run(setup);
    expect(repeated.exitCode, repeated.stdout).toBe(0);
    expect(repeated.json).toMatchObject({ appliedActions: [] });

    await writeFile(guide, "damaged guide\n");
    const repaired = await run(setup);
    expect(repaired.exitCode, repaired.stdout).toBe(0);
    expect((await readFile(guide)).equals(expected)).toBe(true);
    expect(await readFile(`${guide}.rea.backup`, "utf8")).toBe(
      "damaged guide\n",
    );
    const notes = join(selected, "notes.md");
    await writeFile(notes, "user notes\n");
    const uninstalled = await run(["uninstall"]);
    expect(uninstalled.exitCode, uninstalled.stdout).toBe(0);
    await expect(access(guide)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(notes, "utf8")).toBe("user notes\n");
    expect(await readFile(`${guide}.rea.backup`, "utf8")).toBe(
      "damaged guide\n",
    );
  },
);

cliTest(
  "setup keeps registration and skill readiness selections independent",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-independent-skill-");
    const result = await cli.run({
      arguments: [
        "setup",
        "--client",
        "codex",
        "--skill-client",
        "claude_code",
        "--yes",
        "--json",
      ],
      cwd: directory,
      environment: { USERPROFILE: directory },
    });
    expect(result.exitCode, result.stdout).toBe(0);
    expect(result.json).toMatchObject({
      status: "ready",
      doctor: {
        healthy: true,
        scope: {
          clients: ["codex"],
          skill_clients: ["claude_code"],
          skill: true,
        },
        identity: { skill: { state: "aligned" } },
      },
    });
    await access(join(directory, ".codex/config.toml"));
    await access(
      join(directory, ".claude/skills/reverse-engineer-anything/SKILL.md"),
    );
    await expect(access(join(directory, ".claude.json"))).rejects.toMatchObject(
      { code: "ENOENT" },
    );
    await expect(
      access(join(directory, ".agents/skills/reverse-engineer-anything")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);
