import { captureResultOutput } from "../../support/cli/capturedOutput.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { randomUUID } from "node:crypto";

import { z } from "zod";
import { parse as parseYaml } from "yaml";
import { expect, it } from "vitest";

import { parseCliJsonInput } from "../../../src/cli/cliJsonInput.js";
import { CliOutcome, logCliResult } from "../../../src/cliLogging.js";
import { silentLogger } from "../../../src/logger.js";

const runCli = async (arguments_: readonly string[]) => {
  const { output, text: readText } = captureResultOutput(arguments_);
  if (output === undefined) throw new Error("Missing CLI result output owner");
  const cli = createCommandCli(output);
  registerCliCommand(cli, "trace-application-feature", {
    args: z.object({ path: z.string() }),
    run: ({ args }) =>
      logCliResult(silentLogger, "trace-application-feature", undefined, () =>
        parseCliJsonInput(args.path, "trace-application-feature"),
      ),
  });
  let fallback = "";
  await cli.serve([...arguments_], {
    stdout: (text) => {
      if (!output.handled) fallback += text;
    },
  });
  return {
    text: readText(),
    fallback,
    output,
  };
};

const missingFileAction =
  "Check the input path and retry with a regular JSON file.";

const expectMissingInputFailureText = (text: string, path: string): void => {
  const normalizedText = text.replace(/\s+/g, " ");
  for (const value of [
    "invalid_request",
    "invalid_input",
    "trace-application-feature",
    missingFileAction,
    path,
    "read-failed",
    "ENOENT",
  ])
    expect(normalizedText).toContain(value);
  expect(normalizedText).not.toContain("tools/list");
  expect(normalizedText).not.toContain("inspect_input_contract");
};

it.each(["json", "toon", "yaml", "md"] as const)(
  "preserves the typed missing-file failure across filtered %s results",
  async (format) => {
    const formatArgs = format === "json" ? ["--json"] : ["--format", format];
    const missingPath = `./missing-evidence-${randomUUID()}.json`;
    const expectedFailure = {
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      remediation: { action: missingFileAction },
      details: {
        operation: "trace-application-feature",
        input_path: missingPath,
        input_reason: "read-failed",
        issues: [
          expect.objectContaining({
            message: expect.stringContaining("ENOENT"),
          }),
        ],
      },
    };
    for (const filter of ["missing", "code", "message"]) {
      const previousExitCode = process.exitCode;
      process.exitCode = 0;
      try {
        const result = await runCli([
          "trace-application-feature",
          missingPath,
          ...formatArgs,
          "--filter-output",
          filter,
        ]);
        expect(process.exitCode).toBe(1);
        expect(result.output.failed).toBe(false);
        expect(result.fallback).toBe("");
        expect(result.output.handled).toBe(true);
        expectMissingInputFailureText(result.text, missingPath);
        if (format === "json" || format === "yaml") {
          const document =
            format === "json"
              ? JSON.parse(result.text)
              : parseYaml(result.text);
          expect(document).toMatchObject(expectedFailure);
          expect(document).not.toHaveProperty("recovery");
        }
      } finally {
        process.exitCode = previousExitCode;
      }
    }

    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      const result = await runCli([
        "trace-application-feature",
        missingPath,
        ...formatArgs,
        "--filter-output",
        "missing",
        "--full-output",
      ]);
      expect(process.exitCode).toBe(1);
      expect(result.fallback).toBe("");
      expectMissingInputFailureText(result.text, missingPath);
      if (format === "json" || format === "yaml") {
        const document =
          format === "json" ? JSON.parse(result.text) : parseYaml(result.text);
        expect(document).toMatchObject({
          ok: false,
          error: expectedFailure,
          meta: { command: "trace-application-feature" },
        });
        expect(document).not.toHaveProperty("error.recovery");
      } else {
        if (format === "md") {
          expect(result.text).toContain("## ok\n\nfalse");
          expect(result.text).toContain("## error.code");
        } else expect(result.text).toContain("ok: false");
      }
    } finally {
      process.exitCode = previousExitCode;
    }
  },
);

it("keeps successful scalar filtering available", async () => {
  const argv = ["open-control", "--json", "--filter-output", "open"];
  const { output, text: readText } = captureResultOutput(argv);
  if (output === undefined) throw new Error("Missing CLI result output owner");
  const cli = createCommandCli(output);
  registerCliCommand(cli, "open-control", {
    run: () => new CliOutcome({ open: false }),
  });
  const previousExitCode = process.exitCode;
  process.exitCode = 0;
  try {
    await cli.serve(argv);
    expect(readText()).toBe("false\n");
    expect(process.exitCode).toBe(0);
  } finally {
    process.exitCode = previousExitCode;
  }
});
