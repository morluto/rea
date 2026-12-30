import { createCli } from "../../../src/cli.js";
import { CliOutcome } from "../../../src/cliLogging.js";
import {
  cliCommand,
  registerCliCommand,
} from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { estimateTokenCount } from "tokenx";
import { expect, it } from "vitest";

import {
  cliArgumentFailure,
  renderCliCommandFailure,
} from "../../../src/cli/argumentErrors.js";
import {
  parseCliArgv,
  parseRegisteredCliArguments,
} from "../../../src/cli/argvParser.js";
import { readCliOutputArguments } from "../../../src/cli/cliOutput.js";
import type { CallToAction } from "../../../src/cli/outputEnvelope.js";
import { parseCliGlobalArguments } from "../../../src/cliBuiltinArguments.js";
import { serveCli } from "./cliServeHarness.js";

const render = (flags: readonly string[], cta?: CallToAction): string => {
  const cli = createCommandCli();
  registerCliCommand(cli, "doctor", {
    run: () => new CliOutcome(undefined),
  });
  return renderCliCommandFailure(
    cliArgumentFailure(cli.name, "doctor", {
      kind: "parse",
      message: "Unknown flag: --bogus",
    }),
    {
      cli: cli.name,
      entry: cliCommand(cli, "doctor")!,
      duration: "1ms",
      stdoutIsTerminal: false,
      controls: readCliOutputArguments(parseCliGlobalArguments([...flags])),
      cta,
    },
  );
};

const cta: CallToAction = {
  description: "Inspect the declared flags.",
  commands: [{ command: "rea doctor --help" }],
};

it("counts the argument failure exactly as it would be printed", () => {
  for (const format of ["json", "yaml", "toon", "md"])
    for (const extra of [[], ["--full-output"]])
      for (const action of [undefined, cta]) {
        const flags = ["--format", format, ...extra];
        const printed = render(flags, action);
        const counted = render([...flags, "--token-count"], action);
        expect(counted).toBe(`${estimateTokenCount(printed)}\n`);
      }
});

it("counts the full-output envelope rather than the bare failure", () => {
  const bare = render(["--format", "json", "--token-count"]);
  const full = render(["--format", "json", "--full-output", "--token-count"]);
  expect(JSON.parse(render(["--format", "json", "--full-output"]))).toEqual({
    ok: false,
    error: {
      code: "PARSE_ERROR",
      message: "Unknown flag: --bogus",
      retryable: false,
    },
    meta: { command: "doctor", duration: "1ms" },
  });
  expect(Number(full)).toBeGreaterThan(Number(bare));
});

it("counts the emitted YAML argument validation failure", async () => {
  const args = ["analyze", "--format", "yaml"];
  const emitted = await serveCli(args);
  expect(emitted.exitCode).toBe(1);
  expect(emitted.stdout).toContain("VALIDATION_ERROR");

  const counted = await serveCli([...args, "--token-count"]);
  expect(counted).toEqual({
    exitCode: 1,
    stdout: `${estimateTokenCount(emitted.stdout)}\n`,
  });
});

it("keeps JSON Lines argument failures as error records", () => {
  expect(render(["--format", "jsonl", "--token-count"])).toBe(
    render(["--format", "jsonl"]),
  );
});

it.for([
  { label: "default output", flags: [] },
  { label: "--jsonl", flags: ["--jsonl"] },
])(
  "keeps batch validation errors in one JSONL record on a terminal with $label",
  ({ flags }) => {
    const cli = createCli({});
    const entry = cliCommand(cli, "batch")!;
    const global = parseRegisteredCliArguments(cli, [
      "batch",
      "-",
      "--timeout-ms",
      "0",
      ...flags,
    ]);
    const parsed = parseCliArgv(global.command.slice(1), entry.definition);
    if (parsed.ok) throw new Error("Expected batch to reject a zero timeout");
    const failure = cliArgumentFailure(cli.name, entry.name, parsed.error);
    expect(failure.fieldErrors).toMatchObject([{ path: "timeoutMs" }]);
    const output = renderCliCommandFailure(failure, {
      cli: cli.name,
      entry,
      duration: "1ms",
      stdoutIsTerminal: true,
      controls: readCliOutputArguments(global),
    });

    expect(output).toMatch(/^[^\r\n]+\n$/u);
    expect(JSON.parse(output)).toEqual({
      $rea: "jsonl/v1",
      type: "error",
      ok: false,
      result: failure,
    });
  },
);

it("respects token windows on terminal argument validation errors", () => {
  const cli = createCli({});
  const entry = cliCommand(cli, "analyze")!;
  const parsed = parseCliArgv([], entry.definition);
  if (parsed.ok) throw new Error("Expected analyze to require a path");
  const failure = cliArgumentFailure(cli.name, entry.name, parsed.error);
  const terminal = (...flags: string[]) =>
    renderCliCommandFailure(failure, {
      cli: cli.name,
      entry,
      duration: "1ms",
      stdoutIsTerminal: true,
      controls: readCliOutputArguments(
        parseRegisteredCliArguments(cli, ["analyze", ...flags]),
      ),
    });
  expect(terminal()).toContain("See below for usage.");
  expect(terminal("--token-limit", "1")).toContain("showing tokens 0–1 of");
  expect(terminal("--token-offset", "1")).toContain("showing tokens 1–");
  expect(terminal("--token-offset", "0")).toBe(terminal("--format", "toon"));
  for (const flags of [
    ["--token-limit", "0"],
    ["--token-offset", "3", "--token-limit", "8"],
    ["--token-offset", "9999"],
    ["--token-limit", "9999"],
  ]) {
    expect(terminal(...flags)).toBe(terminal("--format", "toon", ...flags));
  }
});
