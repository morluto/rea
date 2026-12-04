import { parse as parseToml } from "smol-toml";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { configureClientConfiguration } from "../../../src/application/SetupClientConfiguration.js";
import { CURRENT_ENTRYPOINT_PATH } from "../../../src/process/CurrentEntrypointPath.js";
import {
  ownedPackageCommand,
  ownedPackageRegistration,
} from "../../fixtures/ownedPackageRegistration.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { supportedClientRegistrationProfile } from "../../fixtures/clientRegistrationProfile.js";

it.each([90, 120])(
  "preserves caller-selected Grok startup timeout %s when refreshing its launcher",
  async (timeout) => {
    if (CURRENT_ENTRYPOINT_PATH === undefined)
      throw new Error("Missing owned fixture entrypoint.");
    const command = [process.execPath, CURRENT_ENTRYPOINT_PATH, "mcp"];
    const directory = await createTestTempDirectory("rea-grok-refresh-");
    const configPath = join(directory, "config.toml");
    const source = `[mcp_servers.rea]\ncommand = "npx"\nargs = ["-y", "rea-agents@6.1.0", "mcp"]\nstartup_timeout_sec = ${timeout}\ncustom_policy = "caller"\n\n[mcp_servers.rea.env]\nPATH = "/caller/bin:/usr/bin"\nCUSTOM = "preserved"\n`;
    await writeFile(configPath, source);
    const client = {
      name: "grok_build",
      registrationProfile: supportedClientRegistrationProfile("grok_build"),
      configPath,
      format: "grok",
    } as const;
    expect(
      await configureClientConfiguration(client, {}, command),
      await configureClientConfiguration(client, {}, ownedPackageCommand),
    ).toMatchObject({ status: "configured" });
    const refreshed = await readFile(configPath, "utf8");
    expect(parseToml(refreshed, { integersAsBigInt: true })).toEqual({
      mcp_servers: {
        rea: {
          command: process.execPath,
          args: [CURRENT_ENTRYPOINT_PATH, "mcp"],
          ...ownedPackageRegistration,
          startup_timeout_sec: BigInt(timeout),
          custom_policy: "caller",
          env: { PATH: "/caller/bin:/usr/bin", CUSTOM: "preserved" },
        },
      },
    });
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(source);
    expect(await configureClientConfiguration(client, {}, command)).toEqual({
      status: "unchanged",
    });
    expect(
      await configureClientConfiguration(client, {}, ownedPackageCommand),
    ).toEqual({ status: "unchanged" });
    expect(await readFile(configPath, "utf8")).toBe(refreshed);
    expect(await readFile(`${configPath}.rea.backup`, "utf8")).toBe(source);
  },
);
