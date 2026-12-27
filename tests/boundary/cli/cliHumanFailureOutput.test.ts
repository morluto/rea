import { join } from "node:path";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  captureOutput,
  captureResultOutput,
  failingDestination,
} from "../../support/cli/capturedOutput.js";

import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { parseCliJsonInput } from "../../../src/cli/cliJsonInput.js";
import { parseCliOutputArguments } from "../../../src/cli/cliOutput.js";
import { createCliResultOutput } from "../../../src/cli/cliResultOutput.js";
import { registerCliCommand } from "../../../src/cli/commandRegistry.js";
import {
  CliOutcome,
  cliFailureOutcome,
  cliOutcomeFromResult,
  logCliOutcome,
} from "../../../src/cliLogging.js";
import {
  AnalysisInputError,
  unsupportedTarget,
} from "../../../src/domain/analysisErrorCore.js";
import {
  projectAnalysisError,
  type AnalysisErrorProjection,
} from "../../../src/domain/analysisErrorProjection.js";
import { BinaryTargetError } from "../../../src/domain/configurationErrors.js";
import { silentLogger } from "../../../src/logger.js";
import { createCommandCli } from "../../support/cli/commandCli.js";

const CLI_ISSUE_REPORT_URL = "https://github.com/morluto/rea/issues";

const unsupportedTargetProjection = (): AnalysisErrorProjection =>
  projectAnalysisError(
    unsupportedTarget(
      "inspect-target",
      "/tmp/sample.bin",
      "fixture",
      "Container format is unsupported.",
    ),
    "invocation",
  );

const targetUnavailableProjection = (): AnalysisErrorProjection =>
  projectAnalysisError(
    new BinaryTargetError("/tmp/missing.bin", "missing", {
      remediationAction: "Verify the target path exists and is readable.",
    }),
    "invocation",
  );

const fileFormatRejectedProjection = (): AnalysisErrorProjection => ({
  code: "invalid_request",
  category: "invalid_input",
  message: "The target format was rejected by the loader.",
  retryable: false,
  remediation: {
    action: "Check the file header and retry with a supported artifact.",
  },
  details: {
    path: "/tmp/unknown.bin",
    reason: "file_format_rejected",
  },
});

const executionFailureProjection = (
  message = "The analysis backend failed unexpectedly.",
  action = "Retry with --format json for full diagnostics.",
  details?: AnalysisErrorProjection["details"],
): AnalysisErrorProjection => ({
  code: "execution_failure",
  category: "execution_failure",
  message,
  retryable: false,
  remediation: { action },
  ...(details === undefined ? {} : { details }),
});

const ordinaryInputProjection = (): AnalysisErrorProjection =>
  projectAnalysisError(
    new AnalysisInputError("inspect-target", {
      userMessage: "The --limit option must be a positive integer.",
      remediationAction: "Pass a positive integer for --limit.",
    }),
    "invocation",
  );

const captureFailureOutput = (argv: readonly string[], terminal: boolean) => {
  const { output, text } = captureResultOutput(argv, terminal);
  if (output === undefined) throw new Error("Missing CLI result output");
  return { output, text };
};

const inspectTargetMetadata = (duration: string) => ({
  command: "inspect-target",
  duration,
});

describe("CLI human-TTY failure rendering", () => {
  it("shows the command's full help after a terminal validation error", async () => {
    const argv = ["fixture", "--client", "unknown"];
    const { output } = captureFailureOutput(argv, true);
    const cli = createCommandCli(output);
    registerCliCommand(cli, "fixture", {
      options: z.object({ client: z.enum(["cursor", "vscode"]) }),
      run: () => {
        throw new Error("Unexpected command execution");
      },
    });
    let help = "";
    await cli.serve(["fixture", "--help"], {
      stdout: (text) => {
        help += text;
      },
    });
    let failure = "";
    let status;
    await cli.serve(argv, {
      stdout: (text) => {
        failure += text;
      },
      exit: (code) => {
        status = code;
      },
    });
    expect(status).toBe(1);
    expect(help).toContain("csv|tsv");
    expect(help).toContain("--columns");
    expect(help).toContain("--timings");
    expect(failure).toMatch(/^Error: invalid value for --client:/u);
    expect(failure.endsWith(help)).toBe(true);
  });

  it("renders concise human text with CLI-only issue hint for unsupported_target on a TTY", async () => {
    const projection = unsupportedTargetProjection();
    expect(projection.code).toBe("unsupported_target");

    const { output, text } = captureFailureOutput(["inspect-target"], true);

    const cli = createCommandCli(output);
    registerCliCommand(cli, "inspect-target", {
      args: z.object({}),
      run: () =>
        logCliOutcome(silentLogger, "inspect-target", async () =>
          cliFailureOutcome(projection),
        ),
    });

    const previousExitCode = process.exitCode;
    process.exitCode = 0;
    try {
      await cli.serve(["inspect-target"]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }

    expect(output.handled).toBe(true);
    expect(output.failed).toBe(false);
    const rendered = text();
    expect(rendered).toContain(
      `Error (${projection.code}): ${projection.message}`,
    );
    expect(rendered).toContain(`Next step: ${projection.remediation.action}`);
    expect(rendered).toContain(CLI_ISSUE_REPORT_URL);
    expect(rendered).not.toContain("retryable:");
    expect(rendered).not.toContain("category:");
    expect(rendered.endsWith("\n")).toBe(true);
  });

  it.each([
    { name: "target_unavailable", projection: targetUnavailableProjection },
    {
      name: "details.reason === file_format_rejected",
      projection: fileFormatRejectedProjection,
    },
    { name: "execution_failure", projection: executionFailureProjection },
  ])(
    "appends the CLI-only issue hint in TTY human mode for $name",
    async ({ projection: build }) => {
      const projection = build();
      const { output, text } = captureFailureOutput(["inspect-target"], true);

      expect(
        await output.write(
          cliFailureOutcome(projection),
          inspectTargetMetadata("2ms"),
        ),
      ).toBe(true);
      expect(output.handled).toBe(true);
      expect(output.failed).toBe(false);
      const rendered = text();
      expect(rendered).toContain(
        `Error (${projection.code}): ${projection.message}`,
      );
      expect(rendered).toContain(`Next step: ${projection.remediation.action}`);
      expect(rendered).toContain(CLI_ISSUE_REPORT_URL);
    },
  );

  it("omits the GitHub issue URL for ordinary expected input errors in TTY human mode", async () => {
    const projection = ordinaryInputProjection();
    expect(projection.code).toBe("invalid_request");

    const { output, text } = captureFailureOutput(["inspect-target"], true);

    expect(
      await output.write(
        cliFailureOutcome(projection),
        inspectTargetMetadata("1ms"),
      ),
    ).toBe(true);
    const rendered = text();
    expect(rendered).toContain(
      `Error (${projection.code}): ${projection.message}`,
    );
    expect(rendered).toContain(`Next step: ${projection.remediation.action}`);
    expect(rendered).not.toContain(CLI_ISSUE_REPORT_URL);
    expect(rendered).not.toContain("retryable:");
  });

  it("keeps piped (non-TTY) stdout as machine-readable TOON without human prose or issue URL", async () => {
    const projection = unsupportedTargetProjection();
    const { output, text } = captureFailureOutput(["inspect-target"], false);

    expect(
      await output.write(
        cliFailureOutcome(projection),
        inspectTargetMetadata("1ms"),
      ),
    ).toBe(true);
    const rendered = text();
    expect(rendered).toContain("code: unsupported_target");
    expect(rendered).toContain("category: unsupported_target");
    expect(rendered).not.toContain("Error (unsupported_target):");
    expect(rendered).not.toContain(CLI_ISSUE_REPORT_URL);
  });

  it.each([
    { name: "--json", args: ["--json"] },
    { name: "--format json", args: ["--format", "json"] },
    { name: "--format yaml", args: ["--format", "yaml"] },
    { name: "--format toon", args: ["--format", "toon"] },
    { name: "--format jsonl", args: ["--format", "jsonl"] },
    { name: "--format md", args: ["--format", "md"] },
    {
      name: "--format csv",
      args: ["--format", "csv", "--filter-output", "rows", "--columns", "id"],
    },
    {
      name: "--format tsv",
      args: ["--format", "tsv", "--filter-output", "rows", "--columns", "id"],
    },
    { name: "--full-output", args: ["--full-output"] },
    { name: "--token-count", args: ["--token-count"] },
    { name: "--token-limit", args: ["--token-limit", "50"] },
    { name: "--token-offset", args: ["--token-offset", "0"] },
    { name: "--filter-output", args: ["--filter-output", "code"] },
  ])(
    "bypasses human rendering and emits no issue URL on a TTY when $name is passed",
    async ({ args }) => {
      const projection = unsupportedTargetProjection();
      const { destination, text } = captureOutput(true);
      const parsed = parseCliOutputArguments(["inspect-target", ...args]);
      expect(parsed.validation.ok).toBe(true);
      const output = createCliResultOutput(parsed, destination);
      if (output === undefined) throw new Error("Missing CLI result output");

      expect(
        await output.write(
          cliFailureOutcome(projection),
          inspectTargetMetadata("1ms"),
        ),
      ).toBe(true);
      expect(output.handled).toBe(true);
      expect(output.failed).toBe(false);

      const rendered = text();
      expect(rendered).not.toContain("Error (unsupported_target):");
      expect(rendered).not.toContain(CLI_ISSUE_REPORT_URL);

      if (parsed.format === "json") {
        expect(JSON.parse(rendered)).toMatchObject({
          code: "unsupported_target",
        });
      } else if (parsed.format === "yaml") {
        expect(parseYaml(rendered)).toMatchObject({
          code: "unsupported_target",
        });
      }
    },
  );

  it("retains handled and failed destination ownership when a TTY write fails", async () => {
    const cause = Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    const destination = failingDestination(cause);
    Object.defineProperty(destination, "isTTY", { value: true });

    const output = createCliResultOutput(
      parseCliOutputArguments(["inspect-target"]),
      destination,
    );
    if (output === undefined) throw new Error("Missing CLI result output");

    await expect(
      output.write(
        cliFailureOutcome(unsupportedTargetProjection()),
        inspectTargetMetadata("1ms"),
      ),
    ).rejects.toBe(cause);
    expect(output.handled).toBe(true);
    expect(output.failed).toBe(true);
  });

  it("does not misclassify an unhealthy completed report as an AnalysisErrorProjection on a TTY", async () => {
    const { output, text } = captureFailureOutput(["doctor"], true);

    expect(
      await output.write(
        new CliOutcome(
          { healthy: false, summary: "missing provider" },
          { kind: "completedReport" },
        ),
        { command: "doctor", duration: "1ms" },
      ),
    ).toBe(true);
    const rendered = text();
    expect(rendered).toContain("healthy: false");
    expect(rendered).not.toContain("Error (");
    expect(rendered).not.toContain(CLI_ISSUE_REPORT_URL);
  });

  it("re-evaluates the human presentation gate across begin() invocations", async () => {
    const projection = unsupportedTargetProjection();
    const { output, text } = captureFailureOutput(
      ["inspect-target", "--json"],
      true,
    );

    output.begin(parseCliOutputArguments(["inspect-target"]));
    expect(
      await output.write(
        cliFailureOutcome(projection),
        inspectTargetMetadata("1ms"),
      ),
    ).toBe(true);
    expect(text()).toContain(CLI_ISSUE_REPORT_URL);
  });

  it.each([
    {
      name: "cancelled failure with details.partial_observation",
      projection: (): AnalysisErrorProjection => ({
        code: "cancelled",
        category: "cancelled",
        message: "JavaScript application analysis was cancelled.",
        retryable: true,
        remediation: {
          action:
            "Reuse partial_observation Evidence from this result or retry.",
        },
        details: {
          partial_observation: {
            operation: "analyze_javascript_application",
            parsed_sources: ["app.js"],
          },
        },
      }),
      expectedToken: "partial_observation:",
      expectedValue: "app.js",
    },
    {
      name: "failure with details.completed_observation",
      projection: () =>
        executionFailureProjection(
          "A follow-up step failed after source analysis completed.",
          "Inspect completed_observation before retrying.",
          {
            completed_observation: {
              operation: "inspect_target",
              digest: "sha256:abc123",
            },
          },
        ),
      expectedToken: "completed_observation:",
      expectedValue: "sha256:abc123",
    },
    {
      name: "failure with details.argument_observations",
      projection: () =>
        executionFailureProjection(
          "Comparison failed after reading the first argument.",
          "Inspect argument_observations before retrying.",
          {
            argument_observations: [
              { argument: "before", observation: { path: "/tmp/before.bin" } },
            ],
          },
        ),
      expectedToken: "argument_observations",
      expectedValue: "/tmp/before.bin",
    },
    {
      name: "failure with details.captured_output",
      projection: () =>
        executionFailureProjection(
          "The native backend exited with status 2.",
          "Review captured_output for backend diagnostics.",
          {
            captured_output: {
              stderr: "loader: unsupported relocation 0x42",
            },
          },
        ),
      expectedToken: "captured_output:",
      expectedValue: "unsupported relocation 0x42",
    },
    {
      name: "cleanup_incomplete failure with remaining resources",
      projection: (): AnalysisErrorProjection => ({
        code: "cleanup_incomplete",
        category: "execution_failure",
        message: "Temporary staging directory could not be removed.",
        retryable: false,
        remediation: {
          action: "Review the reported resources before retrying.",
        },
        details: {
          cleanup: "incomplete",
          resources: ["/tmp/rea-staging-42"],
        },
      }),
      expectedToken: "resources",
      expectedValue: "/tmp/rea-staging-42",
    },
    {
      name: "failure with published evidence_bundle receipt",
      projection: () =>
        executionFailureProjection(
          "Analysis stopped after publishing partial evidence.",
          "Inspect the published evidence bundle.",
          {
            diagnostics: {
              evidence_bundle: {
                path: "/tmp/partial-evidence.json",
                bytes: 512,
              },
            },
          },
        ),
      expectedToken: "evidence_bundle:",
      expectedValue: "/tmp/partial-evidence.json",
    },
    {
      name: "failure with secondary_failures carrying partial_observation",
      projection: () =>
        executionFailureProjection(
          "Multiple operations failed.",
          "Inspect secondary_failures for retained partial results.",
          {
            secondary_failures: [
              {
                code: "cancelled",
                category: "cancelled",
                message: "Secondary step cancelled.",
                retryable: true,
                remediation: { action: "Reuse partial_observation." },
                details: {
                  partial_observation: { parsed_sources: ["worker.js"] },
                },
              },
            ],
          },
        ),
      expectedToken: "partial_observation:",
      expectedValue: "worker.js",
    },
  ])(
    "preserves complete structured output on a TTY for $name",
    async ({ projection: build, expectedToken, expectedValue }) => {
      const projection = build();
      const { output, text } = captureFailureOutput(
        ["analyze-javascript-application"],
        true,
      );

      expect(
        await output.write(cliFailureOutcome(projection), {
          command: "analyze-javascript-application",
          duration: "12ms",
        }),
      ).toBe(true);
      expect(output.handled).toBe(true);
      expect(output.failed).toBe(false);

      const rendered = text();
      expect(rendered).toContain(`code: ${projection.code}`);
      expect(rendered).toContain(expectedToken);
      expect(rendered).toContain(expectedValue);
      expect(rendered).not.toContain(`Error (${projection.code}):`);
      expect(rendered).not.toContain(CLI_ISSUE_REPORT_URL);
    },
  );
});

it.each(["ENOENT", "EISDIR"])(
  "shows the JSON file failure and a path correction on a terminal for %s",
  async (code) => {
    const root = await createTestTempDirectory("rea-cli-json-tty-");
    const path = code === "ENOENT" ? join(root, "missing.json") : root;
    const command = "inspect-analysis-view";
    const outcome = cliOutcomeFromResult(
      await parseCliJsonInput(path, "inspect_analysis_view"),
    );
    const { output, text } = captureFailureOutput([command, path], true);
    await output.write(outcome, { command, duration: "1ms" });
    expect(text()).toContain("Error (invalid_request):");
    expect(text()).toContain(`(${code})`);
    expect(text()).toMatch(/Next step: .*regular JSON file/u);
    expect(outcome.value).toMatchObject({
      input_path: path,
      input_reason: "read-failed",
      details: { issues: [{ message: expect.stringContaining(code) }] },
    });
    expect(outcome.value).not.toHaveProperty("recovery");
  },
);
