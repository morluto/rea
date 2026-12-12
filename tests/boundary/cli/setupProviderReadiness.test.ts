import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { writeFakeKuna } from "../providers/kuna/fakeKuna.js";

cliTest.skipIf(process.platform === "win32").for(["blocked", "ready"] as const)(
  "setup dry-run reports Kuna readiness for a %s cache",
  async (cache, { cli }) => {
    const root = await createTestTempDirectory("rea-setup-provider-readiness-");
    const home = join(root, "home");
    await mkdir(home);
    const command = await writeFakeKuna(root);
    const cachePath = join(root, "cache");
    if (cache === "blocked") await writeFile(cachePath, "not a directory");
    else await mkdir(cachePath);

    const result = await cli.run({
      arguments: ["setup", "--client", "claude_code", "--dry-run", "--json"],
      environment: {
        HOME: home,
        USERPROFILE: home,
        HOPPER_LAUNCHER_PATH: join(root, "missing-hopper"),
        GHIDRA_INSTALL_DIR: join(root, "missing-ghidra"),
        REA_KUNA_COMMAND: command,
        REA_KUNA_CACHE_DIR: cachePath,
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      status: "planned",
      doctor: {
        providerInspections: expect.arrayContaining([
          expect.objectContaining({
            id: "kuna",
            // Readiness is admission; the cache is a health check.
            available: true,
            checks: expect.arrayContaining([
              expect.objectContaining({
                name: "cache",
                ok: cache === "ready",
              }),
            ]),
          }),
        ]),
      },
    });
    const summary = z
      .object({
        doctor: z.object({ availableProviders: z.array(z.string()) }),
      })
      .parse(result.json);
    expect(summary.doctor.availableProviders.includes("kuna")).toBe(
      cache === "ready",
    );
    await expect(access(join(home, ".claude.json"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

cliTest.skipIf(process.platform === "win32")(
  "setup and doctor do not execute host Java while Ghidra is unconfigured",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-setup-unconfigured-java-");
    const home = join(root, "home");
    const bin = join(root, "bin");
    const marker = join(root, "java-executed");
    await mkdir(home);
    await mkdir(bin);
    // A host JVM is unrelated to an unconfigured Ghidra provider; running it
    // exposes setup to that process's cleanup outcome.
    await writeFile(
      join(bin, "java"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${marker}'\nexit 1\n`,
      { mode: 0o755 },
    );
    const environment = {
      HOME: home,
      USERPROFILE: home,
      // The recording java shadows any host JVM in the system directories.
      PATH: `${bin}:/usr/bin:/bin`,
      HOPPER_LAUNCHER_PATH: join(root, "missing-hopper"),
    };
    const setup = await cli.run({
      arguments: ["setup", "--client", "claude_code", "--dry-run", "--json"],
      environment,
    });
    expect(setup.exitCode, setup.stdout).toBe(0);
    expect(setup.json).toMatchObject({
      status: "planned",
      doctor: {
        providerInspections: expect.arrayContaining([
          expect.objectContaining({
            id: "ghidra",
            configured: false,
            checks: [
              expect.objectContaining({
                name: "configuration",
                code: "not_configured",
              }),
            ],
          }),
        ]),
      },
    });
    const doctor = await cli.run({
      arguments: ["doctor", "--json"],
      environment,
    });
    expect(doctor.json).toMatchObject({
      providerInspections: expect.arrayContaining([
        expect.objectContaining({ id: "ghidra", configured: false }),
      ]),
    });
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

cliTest.for(["queue", "completed"] as const)(
  "setup keeps the explicitly selected Ghidra %s checkpoint mode in the client registration",
  async (checkpointMode, { cli }) => {
    const home = await createTestTempDirectory("rea-setup-checkpoint-mode-");
    const directory = join(home, "checkpoints");
    const executionMode = checkpointMode === "queue" ? "direct" : "auto";
    const result = await cli.run({
      arguments: [
        "setup",
        "--client",
        "cursor",
        "--no-skill",
        "--yes",
        "--json",
      ],
      cwd: home,
      environment: {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_DATA_HOME: join(home, ".local/share"),
        XDG_CACHE_HOME: join(home, ".cache"),
        GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
        REA_GHIDRA_CHECKPOINT_DIR: directory,
        REA_GHIDRA_CHECKPOINT_MODE: checkpointMode,
        REA_GHIDRA_EXECUTION_MODE: executionMode,
      },
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const registration = JSON.parse(
      await readFile(join(home, ".cursor/mcp.json"), "utf8"),
    );
    expect(registration).toMatchObject({
      mcpServers: {
        rea: {
          env: {
            REA_GHIDRA_CHECKPOINT_DIR: directory,
            REA_GHIDRA_CHECKPOINT_MODE: checkpointMode,
            REA_GHIDRA_EXECUTION_MODE: executionMode,
          },
        },
      },
    });
  },
);
