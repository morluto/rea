import { access, readFile, writeFile } from "node:fs/promises";

import { expect } from "vitest";

import { readClientRegistrationStatuses } from "../../src/application/ClientRegistrationStatus.js";
import {
  configureClientConfiguration,
  inspectClientConfiguration,
} from "../../src/application/SetupClientConfiguration.js";
import { systemUninstallHost } from "../../src/application/Uninstall.js";

type Client = Parameters<typeof configureClientConfiguration>[0];

export const clientRegistrationStatus = async (home: string, client: string) =>
  (
    await readClientRegistrationStatuses(home, undefined, {
      platform: process.platform,
      environment: {},
    })
  ).find(({ client: name }) => name === client);

export const clientConfigurationFile = (
  home: string,
  client: Client,
  command: readonly string[],
) => {
  const backup = `${client.configPath}.rea.backup`;
  return {
    home,
    client,
    write: (text: string) => writeFile(client.configPath, text),
    read: () => readFile(client.configPath, "utf8"),
    readBackup: () => readFile(backup, "utf8"),
    expectNoBackup: () =>
      expect(access(backup)).rejects.toMatchObject({ code: "ENOENT" }),
    inspect: () => inspectClientConfiguration(client, {}, command),
    setup: (environment: Readonly<Record<string, string>> = {}) =>
      configureClientConfiguration(client, environment, command),
    uninstall: () => systemUninstallHost(home).removeClient(client),
    status: () => clientRegistrationStatus(home, client.name),
  };
};
