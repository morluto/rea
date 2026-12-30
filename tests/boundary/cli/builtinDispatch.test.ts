import { CliOutcome } from "../../../src/cliLogging.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { estimateTokenCount } from "tokenx";

import {
  cliCommand,
  registerCliCommand,
} from "../../../src/cli/commandRegistry.js";
import { createCliShell } from "../../../src/cli/cliShell.js";
import { renderFailure } from "../../../src/cli/outputEnvelope.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

import { CLI_COMMAND_REGISTRATIONS } from "../../../src/cli/cliCommandRegistrations.js";

it.for([["setup", "--yes"], ["update"]])(
  "rejects JSON Lines before running %j",
  async (args) => {
    const registration = CLI_COMMAND_REGISTRATIONS.setup;
    const cli = createCliShell({
      selectedEnvironment: {},
      registrations: [{ registration, module: await registration.load() }],
    });
    const entry = cliCommand(cli, args[0]!)!;
    const run = vi
      .spyOn(entry.definition, "run")
      .mockReturnValue(new CliOutcome({ status: "complete" }));
    const reply = await serveInProcessCli(cli, [...args, "--format=jsonl"]);
    expect(run).not.toHaveBeenCalled();
    expect(reply.exitCode).toBe(1);
    expect(JSON.parse(reply.stdout)).toMatchObject({
      type: "error",
      result: { error: { code: "UNSUPPORTED_OUTPUT_COMBINATION" } },
    });
    if (args[0] === "setup") {
      await serveInProcessCli(cli, [...args, "--dry-run", "--format=jsonl"]);
      expect(run).toHaveBeenCalledOnce();
      run.mockClear();
    }
    await serveInProcessCli(cli, [...args, "--json"]);
    expect(run).toHaveBeenCalledOnce();
  },
);

it.for([
  [["config", "--set", "GHIDRA_INSTALL_DIR=/opt/ghidra"], "toon|json|yaml|md"],
  [["config", "--unset=GHIDRA_INSTALL_DIR"], "toon|json|yaml|md"],
  [["config", "--unset", "--format"], "toon|json|yaml|md"],
  [["config", "--get", "--set"], "toon|json|yaml|md|jsonl|csv|tsv"],
  [["setup", "--yes"], "toon|json|yaml|md|csv|tsv"],
  [["setup", "-y", "--dry-run=false"], "toon|json|yaml|md|csv|tsv"],
  [["setup", "--yes", "--dry-run"], "toon|json|yaml|md|jsonl|csv|tsv"],
] as const)("completes report formats for %j", async ([args, formats]) => {
  const registration =
    args[0] === "config"
      ? CLI_COMMAND_REGISTRATIONS.userConfig
      : CLI_COMMAND_REGISTRATIONS.setup;
  const cli = createCliShell({
    selectedEnvironment: { COMPLETE: "bash" },
    registrations: [{ registration, module: await registration.load() }],
  });
  const complete = async (...words: string[]) =>
    (await serveInProcessCli(cli, ["--", "rea", ...args, ...words])).stdout;
  const values = formats.split("|");
  expect(await complete("--format", "")).toBe(values.join("\v"));
  expect(await complete("--format=")).toBe(
    values.map((value) => "--format=" + value).join("\v"),
  );
  expect(await complete("--col")).toBe(
    values.includes("csv") ? "--columns" : "",
  );
});

cliTest.for([
  ["evidence-export", "toon|json|yaml|md"],
  ["evidence-report", "toon|json|yaml|md"],
  ["update", "toon|json|yaml|md|csv|tsv"],
  ["config", "toon|json|yaml|md|jsonl|csv|tsv"],
  ["setup", "toon|json|yaml|md|jsonl|csv|tsv"],
] as const)(
  "advertises the supported report formats for %s",
  async ([command, formats], { cli }) => {
    const help = await cli.run({ arguments: [command, "--help"] });
    expect(help.exitCode, help.stderr).toBe(0);
    expect(help.stdout).toContain(`--format <${formats}>`);
    const tables = formats.includes("csv");
    expect(help.stdout.includes("--columns")).toBe(tables);
    const complete = async (...words: string[]) => {
      const reply = await cli.run({
        arguments: ["--", "rea", command, ...words],
        environment: { COMPLETE: "bash" },
      });
      expect(reply.exitCode, reply.stderr).toBe(0);
      return reply.stdout;
    };
    expect(await complete("--format", "")).toBe(formats.split("|").join("\v"));
    expect(await complete("--col")).toBe(tables ? "--columns" : "");
  },
);

cliTest(
  "completes spaced and inline --format values for --update",
  async ({ cli }) => {
    const formats = ["toon", "json", "yaml", "md", "csv", "tsv"];
    for (const inline of [false, true]) {
      const reply = await cli.run({
        arguments: [
          "--",
          "rea",
          "--update",
          ...(inline ? ["--format="] : ["--format", ""]),
        ],
        environment: { COMPLETE: "bash" },
      });
      expect(reply.exitCode, reply.stderr).toBe(0);
      expect(reply.stdout.split("\v")).toEqual(
        inline ? formats.map((format) => "--format=" + format) : formats,
      );
    }
  },
);

const shell = () =>
  createCliShell({
    selectedEnvironment: {},
    registrations: [
      {
        module: {},
        registration: {
          analysis: false,
          load: async () => ({}),
          register: (_module, { cli }) => {
            registerCliCommand(cli, "fixture", {
              options: z.object({ value: z.string().optional() }),
              run: ({ options }) =>
                new CliOutcome({
                  selected: options.value,
                  "--mcp": "preserved",
                }),
            });
          },
        },
      },
    ],
  });

it.for([
  {
    prefix: [],
    command: "rea",
    missing: "command",
    example: "rea <command> --schema",
  },
  {
    prefix: ["mcp"],
    command: "rea mcp",
    missing: "subcommand",
    example: "rea mcp add --schema",
  },
])(
  "reports a missing $missing for $command --schema",
  async ({ prefix, command, missing, example }) => {
    const run = (...args: string[]) =>
      serveInProcessCli(shell(), [...prefix, "--schema", ...args]);
    const error = {
      code: "PARSE_ERROR",
      message: expect.stringContaining(example),
    };
    const plain = await run();
    expect(plain.exitCode).toBe(1);
    expect(plain.stdout).toContain(`--schema requires a ${missing}`);
    const json = await run("--json");
    expect(json.exitCode).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject(error);
    const full = await run("--full-output", "--json");
    expect(full.exitCode).toBe(1);
    expect(JSON.parse(full.stdout)).toMatchObject({
      ok: false,
      error,
      meta: { command },
    });
    const lines = await run("--format=jsonl");
    expect(lines.exitCode).toBe(1);
    expect(JSON.parse(lines.stdout)).toMatchObject({
      type: "error",
      result: error,
    });
    const help = await run("--help");
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain(`Usage: ${command} <command>`);
  },
);

it.for([
  ["fixture", "--mcp", "--help", "--json"],
  ["fixture", "--mcp", "--schema", "--json"],
  ["mcp", "add", "--mcp", "--json"],
  ["unknown", "--mcp", "--json"],
])("returns MCP startup guidance for %j", async (arguments_) => {
  const reply = await serveInProcessCli(shell(), arguments_);
  expect(reply.exitCode).toBe(1);
  expect(JSON.parse(reply.stdout)).toMatchObject({
    code: "MCP_MODE_REMOVED",
    message: expect.stringContaining("rea mcp"),
    cta: { commands: [{ command: "rea mcp" }] },
  });
});

it("preserves an option value spelled like the retired flag", async () => {
  const reply = await serveInProcessCli(shell(), [
    "fixture",
    "--value=--mcp",
    "--json",
  ]);
  expect(reply.exitCode).toBe(0);
  expect(JSON.parse(reply.stdout)).toEqual({
    selected: "--mcp",
    "--mcp": "preserved",
  });
});

it("preserves a consumed output value instead of treating it as an MCP flag", async () => {
  const reply = await serveInProcessCli(shell(), [
    "fixture",
    "--filter-output",
    "--mcp",
    "--json",
  ]);
  expect(reply.exitCode).toBe(0);
  expect(JSON.parse(reply.stdout)).toBe("preserved");
});

cliTest("refuses per-command MCP through the public CLI", async ({ cli }) => {
  for (const arguments_ of [
    ["doctor", "--mcp", "--json"],
    ["mcp", "doctor", "--mcp", "--json"],
    ["--mcp", "extra", "--json"],
  ]) {
    const reply = await cli.run({ arguments: arguments_ });
    expect(reply.exitCode, JSON.stringify(arguments_)).toBe(1);
    expect(reply.json).toMatchObject({
      code: "MCP_MODE_REMOVED",
      cta: { commands: [{ command: "rea mcp" }] },
    });
  }
});

cliTest.skipIf(process.platform === "win32")(
  "keeps retired MCP diagnostics useful on a terminal",
  async ({ cli }) => {
    const reply = await cli.run({
      arguments: ["doctor", "--mcp"],
      terminal: true,
    });
    expect(reply.exitCode).toBe(1);
    expect(reply.stdout).toContain("Error (MCP_MODE_REMOVED)");
    expect(reply.stdout).toContain("rea mcp");
  },
);

it.for([false, true])(
  "counts the selected refusal document including recovery and envelope (%s)",
  (fullOutput) => {
    const render = (tokenCount: boolean) =>
      renderFailure(
        { code: "MCP_MODE_REMOVED", message: "Use rea mcp" },
        { command: "doctor", duration: "0ms" },
        {
          description: "Suggested command:",
          commands: [{ command: "rea mcp" }],
        },
        {
          format: "json",
          human: false,
          fullOutput,
          tokenCount,
          tokenLimit: undefined,
          tokenOffset: undefined,
        },
        false,
      );
    expect(Number(render(true))).toBe(estimateTokenCount(render(false)));
  },
);

cliTest.skipIf(process.platform === "win32")(
  "applies token controls to terminal MCP refusals",
  async ({ cli }) => {
    const count = await cli.run({
      arguments: ["doctor", "--mcp", "--token-count"],
      terminal: true,
    });
    expect(count.exitCode).toBe(1);
    expect(count.stdout.trim()).toMatch(/^\d+$/u);
    const window = await cli.run({
      arguments: ["doctor", "--mcp", "--token-limit", "0"],
      terminal: true,
    });
    expect(window.exitCode).toBe(1);
    expect(window.stdout).toMatch(/\[truncated: showing tokens 0–0 of \d+\]/u);
    expect(window.stdout).not.toContain("Per-command");
  },
);

cliTest(
  "redacts retired MCP diagnostics before token windows",
  async ({ cli }) => {
    const sensitive = "--mcp has been removed. Use";
    const run = (declarations: readonly string[]) =>
      cli.run({
        arguments: [
          "analyze-javascript-application",
          "--mcp",
          ...declarations,
          "--token-limit",
          String(
            estimateTokenCount(
              'code: MCP_MODE_REMOVED\nmessage: "Per-command [REDACTED]',
            ),
          ),
        ],
      });
    const control = await run([]);
    const redacted = await run([`--sensitive-value=${sensitive}`]);
    for (const reply of [control, redacted]) {
      expect(reply.exitCode).toBe(1);
      expect(reply.stdout).toContain("MCP_MODE_REMOVED");
      expect(reply.stdout).toContain("[truncated:");
    }
    expect(control.stdout).toContain("--mcp");
    expect(control.stdout).not.toContain(sensitive);
    expect(redacted.stdout).not.toContain("--mcp");
    expect(redacted.stdout).toContain("[REDACTED]");
  },
);

cliTest(
  "refuses bare CSV/TSV discovery requests through the public CLI without suggesting row flags",
  async ({ cli }) => {
    for (const [arguments_, flag, format] of [
      [["--llms", "--format", "csv"], "--llms", "csv"],
      [["--llms-full", "--format", "tsv"], "--llms-full", "tsv"],
      [["doctor", "--schema", "--format", "csv"], "--schema", "csv"],
      [["mcp", "add", "--schema", "--format", "csv"], "--schema", "csv"],
      [["mcp", "add", "--schema", "--format", "tsv"], "--schema", "tsv"],
    ] as const) {
      const reply = await cli.run({ arguments: arguments_ });
      expect(reply.exitCode).toBe(1);
      expect(reply.json).toMatchObject({
        ok: false,
        error: {
          code: "UNSUPPORTED_OUTPUT_COMBINATION",
          message: expect.stringMatching(
            new RegExp(`${flag}.*--format ${format}`, "u"),
          ),
        },
      });
      expect(reply.stdout).not.toContain("--filter-output");
      if (arguments_[0] === "mcp") {
        expect(reply.stdout).not.toContain("jsonl");
        expect(reply.stdout).toContain("--format json");
      }
    }
  },
);

cliTest.for([
  {
    flag: "--schema",
    path: "options.type",
    expected: { options: { type: "object" } },
  },
  {
    flag: "--llms",
    path: "commands[0].name",
    expected: { commands: [{ name: "config" }] },
  },
  {
    flag: "--llms-full",
    path: "commands[0].name",
    expected: { commands: [{ name: "config" }] },
  },
])(
  "filters $flag before counting discovery output",
  async ({ flag, path, expected }, { cli }) => {
    const run = (...flags: string[]) =>
      cli.run({
        arguments: [
          "config",
          flag,
          "--json",
          "--filter-output",
          path,
          ...flags,
        ],
      });
    const selected = await run();
    expect(selected.exitCode, selected.stderr).toBe(0);
    expect(selected.json).toEqual(expected);
    const counted = await run("--token-count");
    expect(counted.exitCode, counted.stderr).toBe(0);
    expect(counted.stdout).toBe(`${estimateTokenCount(selected.stdout)}\n`);
  },
);

cliTest(
  "keeps discovery filter errors separate from absent fields",
  async ({ cli }) => {
    const run = (path: string, format = "json", ...flags: string[]) =>
      cli.run({
        arguments: [
          "config",
          "--llms",
          "--format",
          format,
          "--filter-output",
          path,
          ...flags,
        ],
      });
    expect(await run("missing")).toMatchObject({ exitCode: 0, stdout: "{}\n" });
    const conflict = "commands[0],commands.length";
    const error = { code: "INVALID_OUTPUT_FILTER" };
    expect(await run(conflict)).toMatchObject({ exitCode: 1, json: { error } });
    const lines = await run(conflict, "jsonl");
    expect(lines.exitCode).toBe(1);
    expect(JSON.parse(lines.stdout)).toMatchObject({
      type: "error",
      result: { error },
    });
    const page = await run("commands[0].name", "toon", "--token-limit", "1");
    expect(page.exitCode, page.stderr).toBe(0);
    const total = estimateTokenCount("commands[1]{name}:\n  config\n");
    expect(page.stdout).toContain(
      `[truncated: showing tokens 0–1 of ${total}]`,
    );
  },
);

it.for([false, true])(
  "clamps dispatcher refusal token windows at the end (%s)",
  (fullOutput) => {
    const output = renderFailure(
      { code: "COMMAND_NOT_FOUND", message: "Unknown command" },
      { command: "fixture", duration: "0ms" },
      undefined,
      {
        format: "json",
        human: false,
        fullOutput,
        tokenCount: false,
        tokenLimit: 5,
        tokenOffset: 1000,
      },
      false,
    );
    expect(output).toMatch(/\[truncated: showing tokens (\d+)–\1 of \1\]/u);
    expect(output).not.toContain("nextOffset");
    expect(output).not.toContain("Unknown command");
  },
);
