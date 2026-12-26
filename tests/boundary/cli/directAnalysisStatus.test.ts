import { createCommandCli } from "../../support/cli/commandCli.js";
import { createCatalogIdentity } from "../../../src/contracts/catalog/catalogIdentity.js";
import { contractsForToolFamilies } from "../../../src/contracts/toolFamilies.js";
import { promptsForToolFamilies } from "../../../src/contracts/promptToolFamilyScope.js";
import { expect, it, vi } from "vitest";

import { closedAfterTest } from "../../support/closedAfterTest.js";
import { runSessionStatus } from "../../../src/application/DirectAnalysisStatus.js";
import { registerUtilityCommands } from "../../../src/cli/utilityCommands.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";
import { ConfigurationError } from "../../../src/domain/configurationErrors.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { err, ok } from "../../../src/domain/result.js";
import { silentLogger } from "../../../src/logger.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { observed } from "../../fixtures/analysisExecution.js";

const createStatusSession = () =>
  createTestBinarySession(() => ({
    close: async () => ok(null),
    execute: async () => observed(null),
  }));

const createStatusCli = (
  session: ReturnType<typeof createStatusSession>,
  readConfiguration = () => parseConfig({}),
) => {
  const cli = createCommandCli();
  registerUtilityCommands(
    cli,
    silentLogger,
    {},
    {
      runSessionStatus: () =>
        runSessionStatus({
          readConfiguration,
          createBinarySession: () => session,
        }),
      runProviderAnalysis: () => {
        throw new Error("Unexpected provider request");
      },
    },
  );
  return cli;
};

it("keeps configuration failures typed until the status command renders them", async () => {
  const readConfiguration = () => parseConfig({ REA_LOG_LEVEL: "invalid" });
  const result = await runSessionStatus({
    readConfiguration,
    createBinarySession: () => {
      throw new Error("Unexpected status session");
    },
  });
  if (result.ok) throw new Error("Expected invalid configuration");
  expect(result.error).toBeInstanceOf(ConfigurationError);
  const session = closedAfterTest(createStatusSession());
  const { exitCode, stdout } = await serveInProcessCli(
    createStatusCli(session, readConfiguration),
    ["capabilities", "--json"],
  );
  expect(exitCode).toBe(1);
  expect(JSON.parse(stdout)).toMatchObject({
    error: { code: "configuration_invalid", retryable: false },
  });
});

it.each(["capabilities", "providers"])(
  "keeps successful %s status even when it describes an error",
  async (command) => {
    const session = createStatusSession();
    const error = {
      code: "target_unavailable",
      category: "unavailable",
      message: "The original target is unavailable.",
      retryable: false,
      remediation: { action: "Check the original target." },
    };
    const status = vi.spyOn(session, "status").mockResolvedValueOnce({
      open: false,
      capabilities: [],
      error,
    });
    try {
      const { exitCode, stdout } = await serveInProcessCli(
        createStatusCli(session),
        [command, "--json", "--full-output"],
      );
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({
        ok: true,
        data: { error, server_identity: expect.any(Object) },
      });
    } finally {
      status.mockRestore();
      await session.close();
    }
  },
);

it.each(["capabilities", "providers"])(
  "reports failed %s finalization with the completed status",
  async (command) => {
    const session = createStatusSession();
    const cleanup = new ProviderCleanupError(
      "fixture",
      ["retained profile reader"],
      { reason: "profile reader close failed" },
      { remediationAction: "Retry the retained profile reader cleanup." },
    );
    const close = vi
      .spyOn(session, "close")
      .mockResolvedValueOnce(err(cleanup));
    const cli = createStatusCli(session);
    try {
      const { exitCode, stdout } = await serveInProcessCli(cli, [
        command,
        "--json",
      ]);
      expect(exitCode).toBe(1);
      const output: unknown = JSON.parse(stdout);
      expect(output).toMatchObject({
        code: "cleanup_incomplete",
        remediation: { action: "Retry the retained profile reader cleanup." },
        details: {
          resources: ["retained profile reader"],
          partial_observation: {
            capabilities: expect.any(Array),
            server_identity: expect.any(Object),
          },
        },
      });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      close.mockRestore();
      await session.close();
    }
  },
);

it.each([false, true])(
  "keeps status failure when final cleanup also fails: %s",
  async (cleanupFails) => {
    const session = createStatusSession();
    const failure = new Error("status observation failed");
    const cleanup = new ProviderCleanupError("fixture", ["reader"], {});
    const status = vi.spyOn(session, "status").mockRejectedValueOnce(failure);
    const close = vi
      .spyOn(session, "close")
      .mockResolvedValueOnce(cleanupFails ? err(cleanup) : ok(null));
    try {
      const result = runSessionStatus({
        readConfiguration: () => parseConfig({}),
        createBinarySession: () => session,
      });
      if (cleanupFails)
        await expect(result).rejects.toMatchObject({
          cause: failure,
          errors: [failure, cleanup],
        });
      else await expect(result).rejects.toBe(failure);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      status.mockRestore();
      close.mockRestore();
      await session.close();
    }
  },
);

it.each(["capabilities", "providers"])(
  "reports the configured family scope through %s",
  async (command) => {
    const session = createStatusSession();
    const families = new Set(["session"]);
    const expected = createCatalogIdentity({
      contracts: contractsForToolFamilies(families),
      promptContracts: promptsForToolFamilies(families),
      outputSchemaProfile: "compact",
    });
    const cli = createStatusCli(session, () =>
      parseConfig({
        REA_MCP_TOOL_FAMILIES: " session,session ",
        REA_MCP_OUTPUT_SCHEMA_PROFILE: "compact",
      }),
    );
    let stdout = "";
    await cli.serve([command, "--json"], {
      env: {},
      stdout: (text) => {
        stdout += text;
      },
      exit: () => {},
    });
    expect(JSON.parse(stdout)).toMatchObject({
      server_identity: { catalog: expected },
    });
  },
);

it.each(["capabilities", "providers"])(
  "exposes each candidate's selection source and rejections through %s",
  async (command) => {
    const session = createStatusSession();
    const status = vi.spyOn(session, "status").mockResolvedValueOnce({
      open: false,
      capabilities: [],
      analysis_provider_binding: null,
      analysis_provider_candidates: [
        {
          provider: { id: "fixture", name: "Fixture", version: "1" },
          availability: {
            status: "available",
            code: null,
            reason: null,
            diagnostics: {},
          },
          target_support: {
            status: "unknown",
            code: null,
            reason: "No target is open.",
            diagnostics: {},
          },
          selected: true,
          selection_source: "auto-single-candidate",
          rejections: [],
          capabilities: [],
        },
        {
          provider: { id: "other", name: "Other", version: null },
          availability: {
            status: "unavailable",
            code: "not_configured",
            reason: "OTHER_HOME is not set.",
            remediation: "Set OTHER_HOME.",
            diagnostics: { checks: [] },
          },
          target_support: {
            status: "unknown",
            code: null,
            reason: "No target is open.",
            diagnostics: {},
          },
          selected: false,
          selection_source: null,
          rejections: [
            {
              provider_id: "other",
              origin: "availability",
              code: "not_configured",
              reason: "OTHER_HOME is not set.",
              remediation: "Set OTHER_HOME.",
              diagnostics: { checks: [] },
            },
          ],
          capabilities: [],
        },
      ],
    });
    const cli = createStatusCli(session);
    let stdout = "";
    try {
      await cli.serve([command, "--json"], {
        env: {},
        stdout: (text) => {
          stdout += text;
        },
        exit: () => {},
      });
      expect(JSON.parse(stdout)).toMatchObject({
        analysis_provider_candidates: [
          {
            provider: { id: "fixture" },
            selection_source: "auto-single-candidate",
            rejections: [],
          },
          {
            provider: { id: "other" },
            selection_source: null,
            rejections: [
              {
                provider_id: "other",
                origin: "availability",
                code: "not_configured",
                reason: "OTHER_HOME is not set.",
                remediation: "Set OTHER_HOME.",
              },
            ],
          },
        ],
      });
    } finally {
      status.mockRestore();
      await session.close();
    }
  },
);
