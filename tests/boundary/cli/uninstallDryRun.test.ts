import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { expect } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { registrationEnvironment } from "../../support/cli/registrationEnvironment.js";

cliTest(
  "previews owned registrations, skills and optional data without writes",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-uninstall-preview-");
    const environment = await registrationEnvironment(home);
    const registration = join(home, ".claude.json");
    const skill = join(
      home,
      ".agents",
      "skills",
      "reverse-engineer-anything",
      "SKILL.md",
    );
    const cache = join(home, ".rea", "cache");
    const peer = { command: "other-server" };
    const original = JSON.stringify({
      mcpServers: {
        rea: { command: "npx", args: ["-y", "rea-agents@1.0.0", "mcp"] },
        peer,
      },
    });
    const files = new Map([
      [registration, original],
      [skill, "---\nname: reverse-engineer-anything\n---\n"],
      [join(dirname(skill), "notes.md"), "user notes"],
      [join(cache, "sentinel"), "cached data"],
    ]);
    for (const [path, text] of files) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
    const before = (await readdir(home, { recursive: true })).sort();
    const run = (...flags: string[]) =>
      cli.run({
        arguments: ["uninstall", ...flags, "--json"],
        environment,
        cwd: home,
        freshProcess: true,
      });
    const normal = await run("--dry-run");
    expect(normal.exitCode, normal.stderr).toBe(0);
    expect(normal.json).toMatchObject({
      status: "planned",
      items: expect.not.arrayContaining([
        expect.objectContaining({ name: "cache" }),
      ]),
    });
    const preview = await run("--dry-run", "--purge-data");
    expect(preview.exitCode, preview.stderr).toBe(0);
    expect(preview.json).toMatchObject({
      status: "planned",
      items: expect.arrayContaining([
        expect.objectContaining({
          name: "claude_code",
          status: "would_remove",
          configuration_path: registration,
        }),
        expect.objectContaining({
          name: "skill",
          status: "would_remove",
          actions: expect.arrayContaining([
            {
              path: skill,
              status: "would_remove",
              detail: expect.any(String),
            },
          ]),
        }),
        expect.objectContaining({
          name: "cache",
          status: "would_remove",
          path: cache,
        }),
        expect.objectContaining({
          name: "analysis_engine",
          status: "retained",
        }),
      ]),
    });
    expect((await readdir(home, { recursive: true })).sort()).toEqual(before);
    for (const [path, text] of files)
      expect(await readFile(path, "utf8")).toBe(text);

    // A preview is not permission to apply a stale plan.
    await writeFile(registration, "{ broken");
    const blocked = await run("--dry-run", "--purge-data");
    expect(blocked.exitCode).toBe(1);
    expect(blocked.json).toMatchObject({ status: "failed" });
    expect(await readFile(join(cache, "sentinel"), "utf8")).toBe("cached data");
    expect((await readdir(home, { recursive: true })).sort()).toEqual(before);

    // Check the plan against an actual removal in the isolated home.
    await writeFile(registration, original);
    const applied = await run("--purge-data");
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(applied.json).toMatchObject({
      status: "complete",
      items: expect.arrayContaining(
        ["claude_code", "skill", "cache"].map((name) =>
          expect.objectContaining({ name, status: "removed" }),
        ),
      ),
    });
    expect(JSON.parse(await readFile(registration, "utf8"))).toEqual({
      mcpServers: { peer },
    });
    await expect(readFile(skill)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(cache, "sentinel"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readFile(join(dirname(skill), "notes.md"), "utf8")).toBe(
      "user notes",
    );
  },
);
