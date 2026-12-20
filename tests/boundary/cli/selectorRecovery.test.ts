import { expect, it } from "vitest";
import { HopperRemoteError } from "../../../src/hopper/HopperErrors.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { runWithAnalysisRefusalSpelling } from "../../../src/domain/analysisRefusalSpelling.js";
import { cliRefusalSpelling } from "../../../src/cli/projectCliAnalysisResult.js";
import { createCli } from "../../../src/cli.js";
import { cliCommand, cliCommands } from "../../../src/cli/commandRegistry.js";
import { redactExplicitFailure } from "../../../src/domain/explicitSensitiveFailure.js";
import { analysisClientFailureForOperation } from "../../../src/providers/AnalysisClientFailure.js";
import { analysisErrorWithCleanupFailure } from "../../../src/domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";
import { projectSessionError } from "../../../src/ghidra/GhidraSessionErrorProjection.js";
import { GhidraSessionError } from "../../../src/ghidra/GhidraSessionError.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { rm } from "node:fs/promises";
import { createIdaTarget, RecordingIdaMcp } from "../../fixtures/idaMcp.js";
import { IdaSessionClient } from "../../../src/ida/IdaSessionClient.js";

const commandProjectionContext = () => {
  const cli = createCli();
  const entry = cliCommand(cli, "decompile");
  if (entry === undefined) throw new Error("Expected decompile");
  return { operations: entry.operations, commands: cliCommands(cli) };
};

it.each(["unresolved", "symbol"] as const)(
  "renders one Hopper %s selector failure separately for MCP and CLI",
  (source) => {
    const selector =
      source === "symbol"
        ? ({ source, value: "search_procedures", address: "0x1234" } as const)
        : ({ source, value: "missing" } as const);
    const failure = new HopperRemoteError(-32602, "selector missing", {
      operation: "procedure_pseudo_code",
      diagnosticType: "selector_not_found",
      selector,
    });
    const original = projectAnalysisError(failure);
    const cli = runWithAnalysisRefusalSpelling(
      cliRefusalSpelling(commandProjectionContext()),
      () => projectAnalysisError(failure, "invocation"),
    );
    if (source === "symbol") {
      expect(cli.remediation.action).toContain(
        "Name search_procedures resolves to 0x1234",
      );
      expect(cli.remediation.action).toContain("rea xrefs");
      expect(cli.remediation.action).not.toContain("procedure_callers");
      expect(cli.remediation.action).not.toContain(" and incoming ");
      expect(cli.remediation.action).toContain("Use incoming rea ");
    } else {
      expect(cli.remediation.action).toContain("rea search --kind procedures");
      expect(cli.remediation.action).toContain("rea list-procedures");
      expect(cli.remediation.action).not.toContain("search_procedures");
    }
    expect(projectAnalysisError(failure)).toEqual(original);
    expect(JSON.stringify(cli)).not.toContain('"selectorRecovery"');
  },
);

it.each(["redact-first", "attribute-first"])(
  "keeps selector recovery through %s",
  (order) => {
    const failure = new HopperRemoteError(-32602, "missing marked-selector", {
      operation: "procedure_pseudo_code",
      requestId: 42,
      diagnosticType: "selector_not_found",
      selector: {
        source: "symbol",
        value: "marked-selector",
        address: "0x1234",
      },
    });
    const attribute = (error: typeof failure) =>
      analysisClientFailureForOperation(error, "hopper", "decompile");
    const transformed =
      order === "redact-first"
        ? analysisClientFailureForOperation(
            redactExplicitFailure(failure, ["marked-selector"]),
            "hopper",
            "decompile",
          )
        : redactExplicitFailure(attribute(failure), ["marked-selector"]);
    expect(transformed).toBeInstanceOf(HopperRemoteError);
    const mcp = projectAnalysisError(transformed);
    const cli = runWithAnalysisRefusalSpelling(
      cliRefusalSpelling(commandProjectionContext()),
      () => projectAnalysisError(transformed, "invocation"),
    );
    expect(JSON.stringify(mcp)).not.toContain("marked-selector");
    expect(JSON.stringify(cli)).not.toContain("marked-selector");
    expect(mcp.details).toMatchObject({
      operation: "decompile",
      request_id: 42,
      selector: { source: "symbol", address: "0x1234" },
    });
    expect(mcp.remediation.action).toContain("xrefs");
    expect(cli.remediation.action).toContain("rea xrefs");
  },
);

it("reads selector recovery from the same error after cleanup completes", () => {
  const primary = new HopperRemoteError(-32602, "selector missing", {
    operation: "procedure_pseudo_code",
    diagnosticType: "selector_not_found",
  });
  const cleanup = new ProviderCleanupError(
    "hopper",
    ["bridge"],
    {},
    { operation: "close_binary", remediationAction: "Retry bridge cleanup." },
  );
  const composed = analysisErrorWithCleanupFailure(
    primary,
    cleanup,
  ).bindCleanupDependencies([cleanup]);
  expect(projectAnalysisError(composed).remediation.action).toBe(
    "Retry bridge cleanup.",
  );
  expect(projectAnalysisError(composed).code).toBe("cleanup_incomplete");
  releaseOwnedCleanup(cleanup);
  const cli = runWithAnalysisRefusalSpelling(
    cliRefusalSpelling(commandProjectionContext()),
    () => projectAnalysisError(composed, "invocation"),
  );
  expect(cli.code).toBe("invalid_request");
  expect(cli.remediation.action).toContain("rea search --kind procedures");
  expect(projectAnalysisError(composed).remediation.action).toContain(
    "search_procedures",
  );
});

it("renders Ghidra selector recovery without losing existing-project caveats", () => {
  const config = parseConfig({});
  if (!config.ok) throw config.error;
  const failure = projectSessionError(
    "procedure_pseudo_code",
    GhidraSessionError.create(
      "remote",
      "Unknown Ghidra procedure: missing",
      {},
      { remoteCode: "procedure_not_found" },
    ),
    {
      limits: config.value,
      programName: "fixture",
      source: "existing-project",
    },
    undefined,
    { procedure: "missing" },
  );
  const original = projectAnalysisError(failure);
  const cli = runWithAnalysisRefusalSpelling(
    cliRefusalSpelling(commandProjectionContext()),
    () => projectAnalysisError(failure, "invocation"),
  );
  expect(cli.remediation.action).toContain("rea search --kind procedures");
  expect(cli.remediation.action).not.toContain("search_procedures");
  for (const projected of [original, cli]) {
    expect(projected.remediation.action).toContain(
      "previous analysis completeness is unknown",
    );
    expect(projected.remediation.action).toContain(
      "REA_GHIDRA_PROJECT_PATH and REA_GHIDRA_PROGRAM_NAME",
    );
    expect(projected.remediation.action).toContain(
      "excludes the selected project's annotations",
    );
  }
  expect(projectAnalysisError(failure)).toEqual(original);
});

it("renders IDA selector misses from the public session client", async () => {
  const { root, target } = await createIdaTarget();
  const producer = new RecordingIdaMcp(target, "headless");
  producer.overrideCall = (name, args) =>
    name === "lookup_funcs"
      ? [
          {
            query: Array.isArray(args.queries) ? String(args.queries[0]) : "",
            fn: null,
            error: "Not found",
          },
        ]
      : undefined;
  const client = new IdaSessionClient(
    {
      command: "fixture",
      args: [],
      env: {},
      mode: "headless",
      protocol: "modern",
      timeoutMs: 1000,
      workspaceRoot: root,
    },
    target,
    producer,
  );
  try {
    const result = await client.execute("procedure_pseudo_code", {
      procedure: "missing",
    });
    if (result.ok) throw new Error("Expected selector miss");
    const original = projectAnalysisError(result.error);
    const cli = runWithAnalysisRefusalSpelling(
      cliRefusalSpelling(commandProjectionContext()),
      () => projectAnalysisError(result.error, "invocation"),
    );
    expect(original.remediation.action).toContain("search_procedures");
    expect(cli.remediation.action).toContain("rea search --kind procedures");
    expect(cli.remediation.action).toContain(
      "presence in the artifact unknown",
    );
    expect(projectAnalysisError(result.error)).toEqual(original);
  } finally {
    expect((await client.close()).ok).toBe(true);
    await rm(root, { recursive: true, force: true });
  }
});
