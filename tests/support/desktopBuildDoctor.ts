import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

export const program = (path: string, body: string) =>
  writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });

export const buildHost = async (prefix: string) => {
  const root = await createTestTempDirectory(prefix);
  const bin = join(root, "bin");
  const home = join(root, "home");
  await mkdir(bin);
  await mkdir(home);
  await program(join(bin, "ps"), "exit 0");
  return { root, bin, home };
};

export const registeredEmptyRunner = async () => {
  const { root, bin, home } = await buildHost("rea-desktop-empty-runner-");
  const runner = join(bin, "agent-env");
  await program(runner, 'echo "agent-env 0.9.1485"');
  const environment = {
    HOME: home,
    USERPROFILE: home,
    PATH: bin,
    XDG_CACHE_HOME: join(root, "cache"),
  };
  await writeFile(
    join(home, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: process.execPath,
          args: ["/opt/rea/scripts/rea.mjs", "mcp"],
          env: { REA_AGENT_ENV_COMMAND: "" },
        },
      },
    }),
  );
  return { environment, runner };
};
