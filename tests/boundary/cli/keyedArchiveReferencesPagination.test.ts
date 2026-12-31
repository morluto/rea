import { expect, it } from "vitest";
import { CliOutcome } from "../../../src/cliLogging.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { captureResultOutput } from "../../support/cli/capturedOutput.js";

const runRows = async (
  value: unknown,
  flags: readonly string[],
): Promise<string> => {
  const args = ["rows", ...flags];
  const { output, text: capturedText } = captureResultOutput(args);
  if (output === undefined) throw new Error("Missing CLI output owner");
  const cli = createCommandCli(output);
  registerCliCommand(cli, "rows", { run: () => new CliOutcome(value) });
  let fallback = "";
  await cli.serve(args, {
    exit: (code) => {
      expect(code).toBe(0);
    },
    stdout: (text) => {
      if (!output.handled) fallback += text;
    },
  });
  expect(fallback).toBe("");
  expect(output.handled).toBe(true);
  expect(output.failed).toBe(false);
  return capturedText();
};

const exportColumn = async (
  report: unknown,
  format: "csv" | "tsv",
  table: string,
  column: string,
) => {
  const output = await runRows(report, [
    "--format",
    format,
    "--filter-output",
    `normalized_result.${table}`,
    "--columns",
    column,
  ]);
  const [line, ...rows] = output.trimEnd().split(/\r?\n/u);
  expect(line).toMatch(/^# rea-delimited-v1 /u);
  return {
    rows,
    pagination: JSON.parse(line!.slice("# rea-delimited-v1 ".length))
      .pagination,
  };
};

it.each(["csv", "tsv"] as const)(
  "keeps the keyed archive object cursor off %s reference rows",
  async (format) => {
    const report = {
      operation: "inspect_keyed_archive",
      normalized_result: {
        objects: [{ id: 1, kind: "scalar" }],
        references: [
          { source: null, target: 1, status: "resolved" },
          { source: 1, target: 2, status: "unresolved" },
        ],
        offset: 0,
        next_offset: 1,
        truncated: true,
      },
    };
    expect(await exportColumn(report, format, "references", "status")).toEqual({
      rows: ["status", "resolved", "unresolved"],
      pagination: {},
    });
    expect(await exportColumn(report, format, "objects", "kind")).toEqual({
      rows: ["kind", "scalar"],
      pagination: { offset: 0, next_offset: 1, truncated: true },
    });
  },
);
