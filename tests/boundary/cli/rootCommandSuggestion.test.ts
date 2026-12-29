import { expect, it } from "vitest";

import { suggestRootCommand } from "../../../src/cli/rootCommandSuggestion.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const COMMANDS = [
  "doctor",
  "inspect-native-initializers",
  "install-adb-package",
  "remove-adb-forward",
  "setup",
  "start-adb-app",
  "uninstall",
  "update",
];

it.each([
  ["install", "setup"],
  ["Init", "setup"],
  ["start", "setup"],
  ["status", "doctor"],
  ["upgrade", "update"],
  ["remove", "uninstall"],
])("reads %s as a request about REA itself", (word, name) => {
  expect(suggestRootCommand(word, COMMANDS)).toEqual({
    name,
    keepsArguments: false,
  });
});

it("still completes longer names and corrects spelling", () => {
  expect(suggestRootCommand("install-adb", COMMANDS)).toEqual({
    name: "install-adb-package",
    keepsArguments: true,
  });
  expect(suggestRootCommand("setpu", COMMANDS)).toEqual({
    name: "setup",
    keepsArguments: true,
  });
  expect(suggestRootCommand("install", ["install-adb-package"])).toEqual({
    name: "install-adb-package",
    keepsArguments: true,
  });
});

const suggestedCommands = (stdout: string): readonly string[] =>
  (
    JSON.parse(stdout) as {
      readonly cta: { readonly commands: readonly { command: string }[] };
    }
  ).cta.commands.map(({ command }) => command);

cliTest(
  "suggests a command that works for someone who used npx",
  async ({ cli }) => {
    const npx = { npm_command: "exec" };
    const guessed = await cli.run({
      arguments: ["remove", "codex", "--yes", "--json"],
      environment: npx,
    });
    expect(guessed.exitCode).toBe(1);
    expect(suggestedCommands(guessed.stdout)).toEqual([
      "npx rea-agents uninstall",
      "npx rea-agents --help",
    ]);
    const misspelled = await cli.run({
      arguments: ["setpu", "--client", "codex", "--json"],
      environment: npx,
    });
    expect(suggestedCommands(misspelled.stdout)).toEqual([
      "npx rea-agents setup --client codex --json",
      "npx rea-agents --help",
    ]);
  },
);

cliTest("lists the setup commands before the others", async ({ cli }) => {
  const { stdout } = await cli.run({
    arguments: [],
    environment: { npm_command: "exec" },
  });
  const [first, commands] = [
    "\nSet up and maintain REA:\n",
    "\nCommands:\n",
  ].map((heading) => stdout.indexOf(heading));
  expect(first).toBeGreaterThan(0);
  expect(commands).toBeGreaterThan(first!);
  expect(stdout.slice(first, commands).match(/^ {2}\S+/gmu)).toEqual([
    "  setup",
    "  doctor",
    "  update",
    "  uninstall",
  ]);
  expect(stdout.slice(commands)).not.toMatch(/^ {2}setup /mu);
  expect(stdout.trimEnd().split("\n").at(-1)).toBe(
    "New to REA? Run `npx rea-agents setup` to connect it to your AI agent.",
  );
});
