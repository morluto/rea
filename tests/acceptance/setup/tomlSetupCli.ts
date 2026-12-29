import { join } from "node:path";
import { expect } from "vitest";

import { childHomeEnvironment } from "../../support/cli/childHome.js";
import type { CliResult, TestCli } from "../../support/cli/cliFixture.js";

const expectReply = async (
  command: Promise<CliResult>,
  expected: Record<string, unknown>,
) => {
  const result = await command;
  expect(result.exitCode, result.stdout).toBe(0);
  expect(result.json).toMatchObject(expected);
};

export const tomlSetupCli = (
  cli: TestCli,
  home: string,
  clients: readonly string[],
  environment: { GROK_HOME?: string } = {},
) => {
  const run = (args: readonly string[]) =>
    cli.run({
      arguments: args,
      cwd: home,
      environment: {
        ...childHomeEnvironment(home),
        CODEX_HOME: join(home, ".codex"),
        ...environment,
        XDG_CONFIG_HOME: join(home, ".config"),
        TMPDIR: home,
      },
    });
  const setup = (flag: "--dry-run" | "--yes") =>
    run([
      "setup",
      ...clients.flatMap((client) => ["--client", client]),
      "--skill=false",
      "--json",
      flag,
    ]);

  return {
    expectPreview: () => expectReply(setup("--dry-run"), { status: "planned" }),
    apply: () => setup("--yes"),
    expectNoNewActions: () =>
      expectReply(setup("--yes"), { status: "ready", appliedActions: [] }),
    expectUninstallComplete: () =>
      expectReply(run(["uninstall", "--json"]), { status: "complete" }),
  };
};
