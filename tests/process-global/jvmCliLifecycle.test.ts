import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  inspectAnalysisViewValidated,
  summarizeOverBudgetEvidence,
} from "../../src/application/analysisView/AnalysisViewService.js";
import { summarizeDeliveredEvidence } from "../../src/application/analysisView/DeliveredAnalysisView.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import type { JvmRequest } from "../../src/domain/jvm/jvmAnalysis.js";
import { jvmFixtureExecution } from "../fixtures/jvmExecution.js";
import { createCommandCli } from "../support/cli/commandCli.js";
import { afterEach, expect, it, vi } from "vitest";
import {
  createAnalysisExecution,
  type RequestAnalysisPort,
} from "../../src/ports/AnalysisProvider.js";

import { registerJvmCommands } from "../../src/cli/jvmCommands.js";
import { AnalysisOutputError } from "../../src/domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../../src/domain/providerCleanupError.js";
import { err, ok } from "../../src/domain/result.js";
import { silentLogger } from "../../src/logger.js";

const host = vi.hoisted(() => ({
  listeners: new Map<string, () => void>(),
  exitCode: undefined as number | string | null | undefined,
  on(signal: string, listener: () => void) {
    this.listeners.set(signal, listener);
  },
  off(signal: string, listener: () => void) {
    if (this.listeners.get(signal) === listener) this.listeners.delete(signal);
  },
}));

vi.mock("../../src/cli/commandCancellation.js", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../src/cli/commandCancellation.js")
    >();
  return {
    ...original,
    withCommandCancellation: <Value>(
      operation: (signal: AbortSignal) => Promise<Value>,
    ) => original.withCommandCancellation(operation, host),
  };
});

const originalExitCode = process.exitCode;
afterEach(() => {
  process.exitCode = originalExitCode;
  host.listeners.clear();
  host.exitCode = undefined;
});

it.each([false, true])(
  "retains %s operation outcome when final CLI cleanup also fails",
  async (succeeded) => {
    const operation = "inspect_jvm_decompiler";
    const captured = {
      stdout: "",
      stderr: "invalid provider output",
      exit_code: 7,
      truncated: false,
    };
    const client = {
      command: "/tools/vineflower",
      command_source: "environment",
      version: "1.12.0",
    };
    const provider: RequestAnalysisPort<JvmRequest> = {
      async inspectAvailability() {
        return {
          status: "available",
          code: null,
          reason: null,
          diagnostics: {},
        };
      },
      async execute() {
        return succeeded
          ? ok(
              createAnalysisExecution(
                { client },
                { id: "vineflower", name: "Vineflower", version: "1.12.0" },
              ),
            )
          : err(
              new AnalysisOutputError(operation, "primary failure", {
                capturedOutput: captured,
              }),
            );
      },
      async close() {
        throw new ProviderCleanupError(
          "vineflower",
          ["/owned/workspace"],
          { reason: "close failed" },
          { operation },
        );
      },
    };
    const cli = createCommandCli();
    registerJvmCommands(cli, silentLogger, {}, provider);
    let stdout = "";
    await cli.serve(["inspect-jvm-decompiler", "--json"], {
      stdout: (text) => {
        stdout += text;
      },
      exit: () => undefined,
    });
    const projected: unknown = JSON.parse(stdout);
    expect(projected).toMatchObject({
      code: "cleanup_incomplete",
      details: { resources: ["/owned/workspace"] },
    });
    if (succeeded)
      expect(projected).toMatchObject({
        details: {
          partial_observation: { operation, normalized_result: { client } },
        },
      });
    else
      expect(projected).toMatchObject({
        details: { captured_output: captured },
      });
  },
);

const exportWithCli = async (
  stderr: string,
  flags: readonly string[],
  onClose: () => Promise<void> = async () => {},
) => {
  const cli = createCommandCli();
  const execute = vi.fn(async (request: JvmRequest) =>
    jvmFixtureExecution(request, stderr),
  );
  const close = vi.fn(onClose);
  registerJvmCommands(
    cli,
    silentLogger,
    {},
    {
      async inspectAvailability() {
        return {
          status: "available",
          code: null,
          reason: null,
          diagnostics: {},
        };
      },
      execute,
      close,
    },
  );
  let stdout = "";
  await cli.serve(
    [
      "decompile-jvm-artifact",
      "/targets/probe.jar",
      "/analysis/probe",
      ...flags,
      "--json",
    ],
    {
      stdout: (text) => {
        stdout += text;
      },
      exit: () => undefined,
    },
  );
  expect(execute).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  return JSON.parse(stdout) as unknown;
};

it("matches the full view service when delivering the saved JVM export", async () => {
  const directory = await createTestTempDirectory("rea-jvm-summary-");
  const bundlePath = join(directory, "export.json");
  const delivered = await exportWithCli("check 🧩", [
    "--detail",
    "summary",
    "--evidence_output",
    bundlePath,
  ]);
  expect(delivered).toMatchObject({ evidence_bundle: { path: bundlePath } });
  const bundle = parseEvidenceBundle(
    JSON.parse(await readFile(bundlePath, "utf8")),
  );
  const parent = bundle.records.find(
    (record) => record.operation === "decompile_jvm_artifact",
  );
  if (!parent) throw new Error("Missing JVM parent");
  const view = { kind: "summary" } as const;
  const expected = inspectAnalysisViewValidated({
    source: { kind: "inline", evidence: parent },
    view,
  });
  if (!expected.ok) throw expected.error;
  expect(delivered).toMatchObject({
    summary: {
      evidence_id: expected.value.evidence_id,
      normalized_result: expected.value.normalized_result,
      evidence_links: [parent.evidence_id],
    },
  });
  expect(await summarizeDeliveredEvidence(parent)).toEqual(
    summarizeOverBudgetEvidence(parent),
  );
});

const largeDiagnostic = "observed warning\n".repeat(3_000);

it("keeps the complete source report if a one-time export has no retention", async () => {
  const delivered = await exportWithCli(largeDiagnostic, ["--no-retain"]);
  expect(delivered).toMatchObject({
    operation: "decompile_jvm_artifact",
    normalized_result: {
      diagnostics: { stderr: largeDiagnostic },
      sources: [{ relative_path: "org/example/Probe.java" }],
    },
  });
});

it.each(["cancelled", "cleanup_incomplete"])(
  "keeps the complete export without a rerun when final close reports %s",
  async (code) => {
    const cancelled = code === "cancelled";
    const failure = await exportWithCli(
      largeDiagnostic,
      cancelled ? [] : ["--no-retain"],
      async () => {
        if (cancelled) {
          host.listeners.get("SIGINT")?.();
          return;
        }
        throw new ProviderCleanupError(
          "vineflower",
          ["/owned/workspace"],
          { reason: "close failed" },
          { operation: "decompile_jvm_artifact" },
        );
      },
    );
    expect(failure).toMatchObject({
      code,
      details: {
        ...(cancelled ? {} : { resources: ["/owned/workspace"] }),
        partial_observation: {
          operation: "decompile_jvm_artifact",
          normalized_result: {
            diagnostics: { stderr: largeDiagnostic },
            sources: [{ relative_path: "org/example/Probe.java" }],
            manifest: { sha256: "c".repeat(64) },
          },
        },
      },
    });
    expect(failure).not.toHaveProperty("details.partial_observation_delivery");
    if (cancelled) expect(host.exitCode).toBe(130);
    expect(host.listeners.size).toBe(0);
  },
);

it("retains the completed JVM observation when interrupted during final close", async () => {
  const client = {
    command: "/tools/vineflower",
    command_source: "environment",
    version: "1.12.0",
  };
  let closed = false;
  const provider: RequestAnalysisPort<JvmRequest> = {
    async inspectAvailability() {
      return { status: "available", code: null, reason: null, diagnostics: {} };
    },
    async execute() {
      return ok(
        createAnalysisExecution(
          { client },
          { id: "vineflower", name: "Vineflower", version: "1.12.0" },
        ),
      );
    },
    async close() {
      host.listeners.get("SIGINT")?.();
      closed = true;
    },
  };
  const cli = createCommandCli();
  registerJvmCommands(cli, silentLogger, {}, provider);
  let stdout = "";
  await cli.serve(["inspect-jvm-decompiler", "--json"], {
    stdout: (text) => {
      stdout += text;
    },
    exit: () => undefined,
  });
  expect(closed).toBe(true);
  expect(host.exitCode).toBe(130);
  expect(host.listeners.size).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({
    code: "cancelled",
    details: {
      partial_observation: {
        operation: "inspect_jvm_decompiler",
        normalized_result: { client },
      },
    },
  });
});
