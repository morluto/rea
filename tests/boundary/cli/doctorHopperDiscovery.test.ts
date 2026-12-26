import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const unbundledLauncherChecks =
  process.platform === "darwin"
    ? [
        expect.objectContaining({
          name: "hopper-python",
          ok: false,
          classification: "unknown",
          detail: expect.stringContaining("not inside an application bundle"),
        }),
      ]
    : [];

cliTest.skipIf(!["darwin", "linux"].includes(process.platform))(
  "reports invalid Hopper startup timeouts without launching the discovered engine",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-doctor-hopper-timeout-");
    const launcher = join(home, "hopper");
    const marker = join(home, "launched");
    await writeFile(launcher, `#!/bin/sh\nprintf launched > '${marker}'\n`);
    await chmod(launcher, 0o700);

    for (const [timeout, accepted] of [
      ["0", false],
      ["120000", true],
    ] as const) {
      const environment = {
        ...(process.platform === "linux"
          ? {
              NODE_OPTIONS: `--import=${new URL("../../fixtures/hopperRejectionFeed.mjs", import.meta.url).href}`,
            }
          : {}),
        HOME: home,
        HOPPER_LAUNCHER_PATH: launcher,
        REA_HOPPER_STARTUP_TIMEOUT_MS: timeout,
        GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
      };
      const providers = await cli.run({
        arguments: ["providers", "--json"],
        environment,
      });
      expect(providers.exitCode).toBe(0);
      const doctor = await cli.run({
        arguments: ["doctor", "--provider", "hopper", "--json"],
        environment,
      });
      expect(doctor.exitCode).toBe(1);
      expect(doctor.json).toMatchObject({
        healthy: false,
        native_analysis: {
          available_providers: expect.not.arrayContaining(["hopper"]),
          target_support: "not_checked",
        },
        scope_checks: expect.arrayContaining([
          expect.objectContaining({
            name: "hopper-startup-timeout",
            ok: accepted,
            classification: accepted ? "healthy" : "config_drift",
            detail: expect.stringContaining("REA_HOPPER_STARTUP_TIMEOUT_MS"),
          }),
          ...unbundledLauncherChecks,
        ]),
      });
    }
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

cliTest.skipIf(!["darwin", "linux"].includes(process.platform))(
  "reports native configuration that blocks the selected engine",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-doctor-native-config-");
    const shared = {
      HOME: home,
      USERPROFILE: home,
      GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
      HOPPER_LAUNCHER_PATH: join(home, "missing-hopper"),
    };
    const invalid = await cli.run({
      arguments: ["doctor", "--provider", "hopper", "--json"],
      environment: {
        ...shared,
        REA_ANALYSIS_PROVIDER: "Hopper",
        REA_GHIDRA_STARTUP_TIMEOUT_MS: "abc",
      },
    });
    expect(invalid.exitCode, invalid.stderr).toBe(1);
    expect(invalid.json).toMatchObject({
      healthy: false,
      native_analysis: {
        status: "blocked",
        blocking_checks: ["runtime-configuration:REA_ANALYSIS_PROVIDER"],
      },
      scope_checks: expect.arrayContaining([
        expect.objectContaining({
          name: "runtime-configuration:REA_ANALYSIS_PROVIDER",
          ok: false,
          classification: "config_drift",
        }),
        expect.objectContaining({
          name: "runtime-configuration:REA_GHIDRA_STARTUP_TIMEOUT_MS",
          ok: false,
          classification: "config_drift",
        }),
      ]),
    });

    const jebOnly = await cli.run({
      arguments: ["doctor", "--provider", "hopper", "--json"],
      environment: { ...shared, REA_JEB_MCP_TIMEOUT_MS: "abc" },
    });
    const checks = (jebOnly.json as { checks?: { name: string }[] } | undefined)
      ?.checks;
    expect(
      checks?.some((check) => check.name.startsWith("runtime-configuration:")),
    ).toBe(false);
  },
);

cliTest(
  "reports MCP startup failures for a selected client",
  async ({ cli }) => {
    const doctor = await cli.run({
      arguments: ["--json", "doctor", "--client", "codex"],
      environment: { REA_GHIDRA_STARTUP_TIMEOUT_MS: "abc" },
    });
    expect(doctor.exitCode, doctor.stderr).toBe(1);
    expect(doctor.stderr).toBe("");
    expect(doctor.json).toMatchObject({
      healthy: false,
      scope: { mode: "explicit", clients: ["codex"], providers: [] },
      scope_checks: expect.arrayContaining([
        expect.objectContaining({
          name: "runtime-configuration:REA_GHIDRA_STARTUP_TIMEOUT_MS",
          ok: false,
        }),
      ]),
    });
  },
);

cliTest.skipIf(!["darwin", "linux"].includes(process.platform))(
  "retains a configured Hopper path in host diagnostics without launching it",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-doctor-hopper-home-");
    const launcher = `${home}/bin/../bin/hopper`;
    const launchMarker = join(home, "hopper-was-launched");
    await mkdir(join(home, "bin"), { recursive: true });
    await writeFile(
      launcher,
      '#!/bin/sh\nprintf launched > "$REA_HOPPER_TEST_MARKER"\nexit 99\n',
    );
    await chmod(launcher, 0o700);
    const loaderMarker = join(home, "loader-checked-launcher");
    if (process.platform === "linux") {
      const loader = join(home, "bin", "ldd");
      await writeFile(
        loader,
        [
          "#!/bin/sh",
          'test "$#" -eq 1 || exit 87',
          'test "$1" = "$HOPPER_LAUNCHER_PATH" || exit 88',
          'printf "%s" "$1" > "$REA_HOPPER_LDD_TEST_MARKER"',
          'printf "%s\\n" "libc.so.6 => /fixture/libc.so.6 (0x1)"',
          "",
        ].join("\n"),
      );
      await chmod(loader, 0o700);
    }

    const environment = {
      ...(process.platform === "linux"
        ? {
            PATH: [join(home, "bin"), process.env.PATH ?? ""].join(delimiter),
            REA_HOPPER_LDD_TEST_MARKER: loaderMarker,
            NODE_OPTIONS: `--import=${new URL("../../fixtures/hopperRejectionFeed.mjs", import.meta.url).href}`,
          }
        : {}),
      HOME: home,
      USERPROFILE: home,
      HOPPER_LAUNCHER_PATH: launcher,
      REA_HOPPER_TEST_MARKER: launchMarker,
      GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
    };
    const result = await cli.run({
      arguments: ["doctor", "--provider", "hopper", "--json"],
      cwd: home,
      environment,
    });

    expect(result.signal).toBeNull();
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      healthy: false,
      environment_healthy: false,
      hopperPath: launcher,
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: "hopper",
          ok: true,
          detail: launcher,
          classification: "healthy",
        }),
        ...(process.platform === "linux"
          ? [
              expect.objectContaining({
                name: "hopper-version",
                ok: false,
                detail: launcher,
                classification: "config_drift",
                remediation: expect.stringContaining("HOPPER_LAUNCHER_PATH"),
              }),
            ]
          : []),
        ...unbundledLauncherChecks,
      ]),
    });
    const audit = await cli.run({
      arguments: ["doctor", "--json"],
      cwd: home,
      environment,
    });
    const configured = z
      .object({
        configured_scope: z.object({
          providers: z.array(z.string()),
          healthy: z.boolean(),
          argv: z.array(z.string()),
          failing_checks: z.array(z.object({ name: z.string() })),
        }),
      })
      .parse(audit.json).configured_scope;
    expect(configured.providers).toEqual(
      expect.arrayContaining(["ghidra", "hopper"]),
    );
    expect(configured.healthy).toBe(false);
    const commandIndex = configured.argv.indexOf("doctor");
    expect(commandIndex).toBeGreaterThanOrEqual(0);
    const scoped = await cli.run({
      arguments: [...configured.argv.slice(commandIndex), "--json"],
      cwd: home,
      environment,
    });
    expect(scoped.exitCode).toBe(1);
    const explicit = z
      .object({
        healthy: z.boolean(),
        scope_checks: z.array(z.object({ name: z.string(), ok: z.boolean() })),
      })
      .parse(scoped.json);
    expect(explicit.healthy).toBe(configured.healthy);
    expect(
      explicit.scope_checks
        .filter((check) => !check.ok)
        .map((check) => check.name)
        .sort(),
    ).toEqual(configured.failing_checks.map((check) => check.name).sort());
    await expect(access(launchMarker)).rejects.toMatchObject({
      code: "ENOENT",
    });
    if (process.platform === "linux")
      expect(await readFile(loaderMarker, "utf8")).toBe(launcher);
  },
);

cliTest.skipIf(!["darwin", "linux"].includes(process.platform))(
  "checks the saved client settings over the shell without changing the registration",
  async ({ cli }) => {
    const home = await createTestTempDirectory("rea-doctor-client-");
    await mkdir(join(home, ".cursor"));
    const config = join(home, ".cursor", "mcp.json");
    const launcher = fileURLToPath(
      new URL("../../../scripts/rea.mjs", import.meta.url),
    );
    for (const [saved, shell, healthy] of [
      ["warn", "verbose", true],
      ["verbose", "warn", false],
    ] as const) {
      const file = JSON.stringify({
        mcpServers: {
          rea: {
            command: process.execPath,
            args: [launcher, "mcp"],
            env: { REA_LOG_LEVEL: saved },
          },
        },
      });
      await writeFile(config, file);
      const result = await cli.run({
        arguments: ["doctor", "--client", "cursor", "--json"],
        cwd: home,
        environment: {
          HOME: home,
          USERPROFILE: home,
          XDG_CONFIG_HOME: join(home, ".config"),
          GHIDRA_INSTALL_DIR: join(home, "missing-ghidra"),
          HOPPER_LAUNCHER_PATH: join(home, "missing-hopper"),
          REA_LOG_LEVEL: shell,
        },
      });
      expect(result.exitCode, result.stderr).toBe(healthy ? 0 : 1);
      expect(result.json).toMatchObject({
        healthy,
        native_analysis: {
          blocking_checks: [],
          ...(healthy ? {} : { status: "unknown", available_providers: [] }),
        },
      });
      expect(await readFile(config, "utf8")).toBe(file);
    }
  },
);
