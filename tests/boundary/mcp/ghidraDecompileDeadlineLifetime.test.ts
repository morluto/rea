import { access } from "node:fs/promises";

import { expect, it } from "vitest";
import { z } from "zod";

import { AnalysisProviderRegistry } from "../../../src/application/binary/AnalysisProviderRegistry.js";
import { composeBinarySession } from "../../../src/application/binary/BinarySessionComposition.js";
import { runDirectAnalysis } from "../../../src/application/DirectAnalysis.js";
import type { DirectAnalysisDependencies } from "../../../src/application/DirectAnalysisDependencies.js";
import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { analysisCliErrorEnvelopeSchema } from "../../../src/contracts/errorSchemas.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { GhidraClient } from "../../../src/ghidra/GhidraClient.js";
import { ghidraProfileInstallationHost } from "../../../src/ghidra/GhidraInstallation.fixture.js";
import { GhidraProvider } from "../../../src/ghidra/GhidraProvider.js";
import { silentLogger } from "../../../src/logger.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { waitFor } from "../../support/testWait.js";
import { GhidraFixtureLauncher } from "../providers/ghidra/ghidraClient.fixture.js";

const environment = {
  GHIDRA_INSTALL_DIR: "/fixture/ghidra",
  REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS: "1",
  REA_GHIDRA_CANCEL_GRACE_MS: "100",
};
const BRIDGE_MESSAGE =
  "Ghidra decompilation of 0x1000 exceeded the 1-second configured decompilation limit (ghidra.decompile_timeout_seconds; launch seed REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS)";
const GHIDRA_SESSION_RETAINED = "The Ghidra session remains usable.";

const ghidraSession = (launcher: GhidraFixtureLauncher) => {
  const config = parseConfig(environment);
  if (!config.ok) throw config.error;
  return composeBinarySession(
    new AnalysisProviderRegistry([
      new GhidraProvider(
        config.value,
        silentLogger,
        {},
        ghidraProfileInstallationHost,
        (options) =>
          new GhidraClient({
            ...options,
            platform: process.platform,
            launcher,
          }),
      ),
    ]),
  );
};

const expectReleased = async (launcher: GhidraFixtureLauncher) => {
  expect(launcher.processes.length).toBeGreaterThan(0);
  for (const root of launcher.runtimeRoots)
    await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
  for (const child of launcher.processes)
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
};

const cliFailure = z.object({
  message: z.string(),
  remediation: z.object({ action: z.string() }),
});

const enforcedLimit = {
  setting: "ghidra.decompile_timeout_seconds",
  effective_value: 1,
  unit: "seconds",
  minimum: 1,
  maximum: 2_147_483,
  agent_editable: true,
  update_mode: "runtime",
  pending_restart: false,
};
const invocationLimit = {
  ...enforcedLimit,
  applies_at: "next_invocation",
  scope: "rea-invocation",
  environment: "REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS",
};

const runId = z.object({
  result: z.object({ analysis_run: z.object({ run_id: z.string() }) }),
});

it("tells a finished CLI invocation to rerun with the launch setting, not to reuse its released session", async () => {
  const launcher = new GhidraFixtureLauncher("decompile_timed_out");
  const create = () => ghidraSession(launcher);
  const dependencies: DirectAnalysisDependencies = {
    readConfiguration: () => parseConfig(environment),
    createBinarySession: create,
    createNativeDispatchBinarySession: create,
    createArtifactBinarySession: create,
    createNativeBinarySession: create,
    createManagedBinarySession: create,
  };
  const projected = analysisCliErrorEnvelopeSchema.parse(
    projectCliAnalysisResult(
      await runDirectAnalysis(
        dependencies,
        process.execPath,
        "procedure_pseudo_code",
        { procedure: "fixture_main" },
        { providerId: "ghidra" },
      ),
    ),
  );
  await expectReleased(launcher);
  expect(projected).toMatchObject({
    error: "Analysis failed",
    code: "provider_timeout",
    category: "timeout",
    retryable: true,
    recovery: { kind: "inspect_timeout_state", timeout_ms: 1000 },
    remediation: {
      action: expect.stringContaining("REA_GHIDRA_DECOMPILE_TIMEOUT_SECONDS"),
    },
    details: {
      diagnostics: { remote_code: "decompile_timed_out" },
      limit: invocationLimit,
      related_operations: ["analyze_function"],
    },
  });
  const { message, remediation } = cliFailure.parse(projected);
  expect(remediation.action).not.toMatch(
    /update_analysis_settings|rea function/u,
  );
  expect(message.startsWith(BRIDGE_MESSAGE)).toBe(true);
  expect(message).not.toContain(GHIDRA_SESSION_RETAINED);
});

it("keeps same-session and runtime-update guidance for a continuing MCP connection", async () => {
  const launcher = new GhidraFixtureLauncher("decompile_timed_out");
  const harness = await createApplicationMcpHarness({
    session: ghidraSession(launcher),
    serverOptions: { logger: silentLogger },
    clientIdentity: { name: "ghidra-decompile-deadline", version: "1" },
  });
  const tool = (name: string, arguments_: Record<string, string> = {}) =>
    harness.client.callTool({ name, arguments: arguments_ });
  try {
    const opened = await tool("open_binary", {
      path: process.execPath,
      provider_id: "ghidra",
    });
    expect(opened.isError).not.toBe(true);
    const timedOut = parseMcpToolError(
      await tool("procedure_pseudo_code", { procedure: "fixture_main" }),
    ).error;
    expect(timedOut).toMatchObject({
      code: "provider_timeout",
      retryable: true,
      recovery: { kind: "inspect_timeout_state", timeout_ms: 1000 },
      remediation: {
        action: expect.stringContaining("update_analysis_settings"),
      },
      details: {
        related_operations: ["analyze_function"],
        limit: {
          ...enforcedLimit,
          applies_at: "next_operation",
          scope: "rea-runtime",
        },
      },
    });
    expect(timedOut.remediation.action).toContain(
      "next operation on this Program",
    );
    expect(timedOut.remediation.action).not.toContain("rea function");
    expect(timedOut.details?.limit).not.toHaveProperty("environment");
    expect(timedOut.message.startsWith(BRIDGE_MESSAGE)).toBe(true);
    expect(timedOut.message.endsWith(` ${GHIDRA_SESSION_RETAINED}`)).toBe(true);
    const status = (await tool("binary_session")).structuredContent;
    expect(status).not.toHaveProperty(
      "result.analysis_run.provider_session_resets",
    );
    const run = runId.parse(status).result.analysis_run.run_id;
    const address = await tool("procedure_address", {
      procedure: "fixture_main",
    });
    expect(address.isError, JSON.stringify(address)).not.toBe(true);
    expect(parseEvidence(address.structuredContent).normalized_result).toBe(
      "0x1000",
    );
    expect(
      runId.parse((await tool("binary_session")).structuredContent).result
        .analysis_run.run_id,
    ).toBe(run);
    expect(launcher.processes).toHaveLength(1);
  } finally {
    await harness.close();
    await expectReleased(launcher);
  }
});

it("reports a forced Program reset on the same open target after an unanswered MCP cancellation", async () => {
  const launcher = new GhidraFixtureLauncher("hang_tools");
  const harness = await createApplicationMcpHarness({
    session: ghidraSession(launcher),
    serverOptions: { logger: silentLogger },
    clientIdentity: { name: "ghidra-cancel", version: "1" },
  });
  const open = async () => {
    const reply = await harness.client.callTool({
      name: "open_binary",
      arguments: { path: process.execPath, provider_id: "ghidra" },
    });
    expect(reply.isError).not.toBe(true);
  };
  const status = async (detail = "summary") =>
    (
      await harness.client.callTool({
        name: "binary_session",
        arguments: { detail },
      })
    ).structuredContent;
  try {
    await open();
    const before = await status();
    const run = runId.parse(before).result.analysis_run.run_id;
    expect(before).not.toHaveProperty(
      "result.analysis_run.provider_session_resets",
    );
    for (const count of [1, 2]) {
      const controller = new AbortController();
      const pending = harness.client.callTool(
        {
          name: "procedure_pseudo_code",
          arguments: { procedure: "fixture_main" },
        },
        { signal: controller.signal },
      );
      await waitFor(() =>
        expect(
          launcher.requests.filter(
            (method) => method === "procedure_pseudo_code",
          ),
        ).toHaveLength(count),
      );
      controller.abort();
      await expect(pending).rejects.toThrow(/abort/iu);
      await waitFor(() => expectReleased(launcher));
      expect(launcher.processes).toHaveLength(count);
      expect(await status(count === 1 ? "summary" : "complete")).toMatchObject({
        result: {
          open: true,
          analysis_run: {
            run_id: run,
            provider_session_resets: [
              {
                provider_id: "ghidra",
                reason: "active_request_cancelled",
                count,
                remediation: expect.stringContaining("unsaved"),
              },
            ],
          },
        },
      });
    }
    await harness.client.callTool({ name: "close_binary", arguments: {} });
    await open();
    const reopened = await status();
    expect(runId.parse(reopened).result.analysis_run.run_id).not.toBe(run);
    expect(reopened).not.toHaveProperty(
      "result.analysis_run.provider_session_resets",
    );
  } finally {
    await harness.close();
    await expectReleased(launcher);
  }
});
