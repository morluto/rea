import { readWithoutFifoWriter } from "../../fixtures/fifoInput.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createCommandCli } from "../../support/cli/commandCli.js";
import { cliCommand } from "../../../src/cli/commandRegistry.js";
import {
  access,
  mkdir,
  readdir,
  readlink,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";

// distinct-adapter: CLI exercises process interrupts and export cleanup. MCP retains script bytes and accepts retained captures or summaries.

import pino from "pino";
import { expect, it, vi } from "vitest";

import { registerWebScriptCommands } from "../../../src/cli/webScriptCommands.js";
import * as webScriptExport from "../../../src/application/WebScriptExportService.js";
import { cliCommandFor } from "../../../src/contracts/cliCommandNames.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { err, ok } from "../../../src/domain/result.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  scriptCaptureEvidenceFixture,
  scriptScenarioFixture,
} from "../../fixtures/webScriptCapture.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const registeredExportCommand = () => {
  const cli = createCommandCli();
  registerWebScriptCommands(cli, pino({ enabled: false }));
  return cliCommand(cli, cliCommandFor("export_web_scripts"))!.definition;
};

it("forwards an interrupt into the export workflow and reports cancellation", async () => {
  const command = registeredExportCommand();
  const exported = vi
    .spyOn(webScriptExport, "exportWebScripts")
    .mockImplementation(async (_input, _resources, options) => {
      process.emit("SIGINT");
      return err(
        new AnalysisCancelledError("export_web_scripts", {
          cause: options?.signal?.reason,
        }),
      );
    });
  const previousExitCode = process.exitCode;
  try {
    const { value: output } = await command.run({
      structuredOutput: false,
      stdoutIsTerminal: false,
      options: {},
      args: {
        capturePath: "/unused/capture.json",
        outputDirectory: "/unused/out",
      },
    });
    expect(exported.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(output).toMatchObject({ code: "cancelled" });
    expect(process.exitCode).toBe(130);
  } finally {
    exported.mockRestore();
    process.exitCode = previousExitCode;
  }
});

it.each(["cleanup failure", "cancellation during cleanup"] as const)(
  "retains exported Evidence on %s",
  async (outcome) => {
    const command = registeredExportCommand();
    const evidence = scriptCaptureEvidenceFixture();
    const exported = vi
      .spyOn(webScriptExport, "exportWebScripts")
      .mockResolvedValue(ok(evidence));
    const close = vi
      .spyOn(ArtifactResourceScope.prototype, "close")
      .mockImplementation(async () => {
        if (outcome === "cleanup failure") throw new Error("close denied");
        process.emit("SIGINT");
      });
    const previousExitCode = process.exitCode;
    try {
      const { value: output } = await command.run({
        structuredOutput: false,
        stdoutIsTerminal: false,
        options: {},
        args: {
          capturePath: "/unused/capture.json",
          outputDirectory: "/unused/out",
        },
      });
      expect(close).toHaveBeenCalledOnce();
      expect(output).toMatchObject({
        error: "Script export failed",
        code:
          outcome === "cleanup failure" ? "cleanup_incomplete" : "cancelled",
        details: { partial_observation: evidence },
      });
    } finally {
      exported.mockRestore();
      close.mockRestore();
      process.exitCode = previousExitCode;
    }
  },
);

it("closes export resources when the operation throws", async () => {
  const command = registeredExportCommand();
  const exported = vi
    .spyOn(webScriptExport, "exportWebScripts")
    .mockRejectedValue(new Error("unexpected export failure"));
  const close = vi
    .spyOn(ArtifactResourceScope.prototype, "close")
    .mockResolvedValue();
  try {
    const { value: output } = await command.run({
      structuredOutput: false,
      stdoutIsTerminal: false,
      options: {},
      args: {
        capturePath: "/unused/capture.json",
        outputDirectory: "/unused/out",
      },
    });
    expect(close).toHaveBeenCalledOnce();
    expect(output).toMatchObject({
      error: "Script export failed",
      details: { operation: "export_web_scripts" },
    });
  } finally {
    exported.mockRestore();
    close.mockRestore();
  }
});

cliTest(
  "refuses a non-regular capture through CLI and stdio MCP before publishing output",
  async ({ cli, processes }) => {
    const root = await createTestTempDirectory("rea-script-selection-");
    const outputDirectory = join(root, "export");
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const kinds =
      process.platform === "win32" ? ["directory"] : ["directory", "fifo"];
    for (const kind of kinds) {
      const capturePath = join(root, kind);
      if (kind === "fifo") {
        const created = await processes.run("mkfifo", [capturePath]);
        expect(created.exitCode).toBe(0);
      } else await mkdir(capturePath);
      const refusal = (parameter: string) => ({
        code: "invalid_request",
        details: {
          operation: "export_web_scripts",
          issues: [
            {
              path: [parameter],
              reason: "invalid_value",
              message: expect.stringContaining(
                kind === "fifo"
                  ? `regular file: ${capturePath}`
                  : `directory, not a file: ${capturePath}`,
              ),
            },
          ],
        },
      });
      const response = await cli.run({
        arguments: [
          "export-web-scripts",
          capturePath,
          outputDirectory,
          "--json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(response.exitCode).toBe(1);
      expect(response.signal).toBeNull();
      expect(response.json).toMatchObject({
        error: "Script export failed",
        ...refusal("capturePath"),
      });
      await expect(access(outputDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });

      const request = async () => {
        const result = await call("export_web_scripts", {
          capture_path: capturePath,
          output_directory: outputDirectory,
        });
        expect(parseMcpToolError(result).error).toMatchObject(
          refusal("capture_path"),
        );
      };
      if (kind === "fifo") {
        const outcome = await readWithoutFifoWriter(capturePath, request);
        expect(outcome.state).toBe("completed");
      } else await request();
      await expect(access(outputDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
  },
);

cliTest(
  "preserves an existing output directory and its link through CLI and stdio MCP refusals",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-script-export-existing-");
    const capturePath = join(root, "capture.json");
    await writeFile(capturePath, JSON.stringify(scriptScenarioFixture()));
    const retained = join(root, "retained");
    await mkdir(retained);
    await writeFile(join(retained, "marker.txt"), "keep");
    const link = join(root, "output-link");
    await symlink(
      retained,
      link,
      process.platform === "win32" ? "junction" : "dir",
    );

    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const originalTarget = await readlink(link);
    const refusal = (parameter: string) => ({
      code: "invalid_request",
      category: "invalid_input",
      remediation: {
        action: expect.stringContaining("Choose a different destination path"),
      },
      details: {
        operation: "export_web_scripts",
        issues: [
          {
            path: [parameter],
            reason: "invalid_value",
            message: "Output root already exists",
          },
        ],
      },
    });
    for (const outputDirectory of [retained, link]) {
      const response = await cli.run({
        arguments: [
          "export-web-scripts",
          capturePath,
          outputDirectory,
          "--json",
        ],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(response.exitCode).toBe(1);
      expect(response.json).toMatchObject(refusal("outputDirectory"));
      expect(await readlink(link)).toBe(originalTarget);
      const mcp = await call("export_web_scripts", {
        capture_path: capturePath,
        output_directory: outputDirectory,
      });
      expect(parseMcpToolError(mcp).error).toMatchObject(
        refusal("output_directory"),
      );
      expect(await readlink(link)).toBe(originalTarget);
      expect(await readdir(retained)).toEqual(["marker.txt"]);
      expect(await readFile(join(retained, "marker.txt"), "utf8")).toBe("keep");
    }
  },
);
