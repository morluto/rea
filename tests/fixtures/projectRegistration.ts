import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  effectiveClientServer,
  type ClientConfigurationDocument,
} from "../../src/application/ClientConfigurationDocument.js";
import { readEffectiveClientRegistrationConfiguration } from "../../src/application/ClientConfigurationFiles.js";
import type { SetupClient } from "../../src/application/SupportedClients.js";

export const writeProjectConfiguration = async (
  path: string,
  configuration: unknown,
) => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(configuration));
};

export const projectServer = (
  document: ClientConfigurationDocument | undefined,
  name = "rea",
) =>
  document === undefined ? undefined : effectiveClientServer(document, name);

export const readProjectRegistration = (
  client: SetupClient,
  projectDirectory: string,
  mode?: "ownership",
) =>
  readEffectiveClientRegistrationConfiguration(
    client,
    undefined,
    process.platform,
    {
      projectDirectory,
      ...(mode === undefined ? {} : { mode }),
    },
  );

export const stdioServer = (command: string, env?: Record<string, string>) => ({
  command,
  args: ["mcp"],
  ...(env === undefined ? {} : { env }),
});
