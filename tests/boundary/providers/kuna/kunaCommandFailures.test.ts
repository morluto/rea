import { expect, it as test, vi } from "vitest";

import type { KunaProcessLauncher } from "../../../../src/kuna/KunaCommand.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { OwnerCancellation } from "../../../../src/domain/analysisErrorCore.js";
import { ProcessOwnershipInspectionCancelled } from "../../../../src/process/ProcessInspectionCancellation.js";
import { inspectKunaInstallationOwned as inspectKunaInstallation } from "./kunaResourceScope.js";
import { KunaTargetCommands } from "../../../../src/kuna/KunaTargetCommands.js";
import { fakeKunaCalls } from "./fakeKuna.js";
import { session, awaitKunaCommand } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

it("reports output beyond REA's fixed buffer as a deterministic memory bound", async () => {
  const { kuna, target, cacheRoot } = await session("rea-kuna-output-limit-");
  const installed = await inspectKunaInstallation({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: cacheRoot,
  });
  if (!installed.ok) throw new Error(installed.error.reason);
  const controller = new AbortController();
  const commands = new KunaTargetCommands(target, {
    signal: controller.signal,
  });
  try {
    // The fake's inventory is a few hundred bytes; admit fewer.
    const result = await commands.run({
      installation: installed.value,
      operation: "list_procedures",
      arguments: (input) => ["functions", input, "--json"],
      deadline: {
        setting: "REA_KUNA_TIMEOUT_MS",
        source: "setting",
        ms: 10_000,
      },
      outputBytes: 100,
      signal: controller.signal,
    });
    if (result.ok) throw new Error("the oversized inventory was admitted");
    expect(result.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      resource: "memory",
      reportedLimits: { output_limit_bytes: 100 },
      // A cut-off document's tail explains nothing; it is not returned.
      capturedOutput: { stdout: "", truncated: true },
    });
    // The same target and executable overflow the same buffer again, so the
    // caller is not told to wait and retry.
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        refusal: {
          kind: "fixed_ceiling",
          operation: "list_procedures",
          limit: 100,
          unit: "bytes",
        },
      },
      remediation: {
        action: expect.stringContaining("Use another provider"),
      },
    });
  } finally {
    controller.abort();
    expect(await commands.close()).toEqual({ ok: true, value: null });
  }
});

it("parses a graph larger than any fixed output buffer as it streams", async () => {
  const padding = 40 * 1024 * 1024;
  const { open } = await session("rea-kuna-graph-large-", {
    graphPadding: padding,
  });
  const client = open();
  try {
    const result = await client.execute("procedure_callees", {
      procedure: "main",
    });
    expect(result).toMatchObject({
      ok: true,
      value: {
        result: ["0x1040"],
        rawResult: {
          references: { kind: "kuna-call-graph", functions: 4, edges: 3 },
        },
      },
    });
    if (!result.ok) return;
    expect(
      (result.value.rawResult as { references: { bytes: number } }).references
        .bytes,
    ).toBeGreaterThan(padding);
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("reports graph diagnostics beyond REA's buffer once per session instead of rebuilding it", async () => {
  const { kuna, open } = await session("rea-kuna-graph-overflow-", {
    graph: "noisy",
  });
  const client = open();
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await client.execute("procedure_callers", {
        procedure: "0x1000",
      });
      if (result.ok) throw new Error("the overflowing graph was admitted");
      expect(result.error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource: "memory",
      });
      expect(projectAnalysisError(result.error).retryable).toBe(false);
    }
    // The second query reused the failure instead of walking the program again.
    expect(
      (await fakeKunaCalls(kuna)).filter(
        ({ argv }) => argv[0] === "decompile-graph",
      ),
    ).toHaveLength(1);
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("says why Kuna cannot answer instead of a generic unavailable message", async () => {
  const { open } = await session("rea-kuna-unavailable-reasons-");
  const client = open();
  try {
    const cases = [
      {
        operation: "procedure_assembly",
        parameters: { procedure: "0x2000" },
        message:
          /no code at 0x2000.*import slots and data entries.*no listing/i,
      },
      {
        operation: "procedure_callers",
        parameters: { procedure: "0x1004" },
        message: /no function node at 0x1004.*relationships are unknown/i,
      },
      {
        operation: "list_segments",
        parameters: {},
        message: /operation needs another provider/i,
      },
    ] as const;
    for (const { operation, parameters, message } of cases) {
      const result = await client.execute(operation, parameters);
      if (result.ok) throw new Error(`${operation} unexpectedly succeeded`);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "capability_unavailable",
        message: expect.stringMatching(message),
        retryable: false,
      });
    }
  } finally {
    expect(await client.close()).toEqual({ ok: true, value: null });
  }
});

it("preserves a caller reason when a target command is already cancelled", async () => {
  const { kuna, target, cacheRoot } = await session(
    "rea-kuna-command-preabort-",
  );
  const installed = await inspectKunaInstallation({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: cacheRoot,
  });
  if (!installed.ok) throw new Error(installed.error.reason);
  const controller = new AbortController();
  const reason = { caller: "before target command admission" };
  controller.abort(reason);
  const callsBefore = await fakeKunaCalls(kuna);
  const releaseRun = vi.fn();
  const commands = new KunaTargetCommands(target, {
    signal: controller.signal,
  });
  try {
    const result = await commands.run({
      installation: installed.value,
      operation: "list_procedures",
      arguments: (input) => ["functions", input, "--json"],
      deadline: {
        setting: "REA_KUNA_TIMEOUT_MS",
        source: "setting",
        ms: 10_000,
      },
      outputBytes: 100,
      signal: controller.signal,
      releaseRun,
    });
    if (result.ok) throw new Error("Expected pre-aborted command to cancel");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    expect(releaseRun).toHaveBeenCalledOnce();
    expect(await fakeKunaCalls(kuna)).toEqual(callsBefore);
  } finally {
    expect(await commands.close()).toEqual({ ok: true, value: null });
  }
});

it("preserves the lifetime reason when workspace preparation is already cancelled", async () => {
  const { kuna, target } = await session("rea-kuna-prepare-preabort-");
  const controller = new AbortController();
  const reason = { caller: "before workspace preparation" };
  controller.abort(reason);
  const callsBefore = await fakeKunaCalls(kuna);
  const commands = new KunaTargetCommands(target, {
    signal: controller.signal,
  });
  try {
    const result = await commands.prepare();
    if (result.ok) throw new Error("Expected cancelled preparation");
    expect(result.error).toMatchObject({
      _tag: "AnalysisCancelledError",
      operation: "kuna:workspace",
    });
    expect(result.error.cause).toBe(reason);
    expect(await fakeKunaCalls(kuna)).toEqual(callsBefore);
  } finally {
    expect(await commands.close()).toEqual({ ok: true, value: null });
  }
});

it("reports REA's owner close, not an invented caller cause, when closed without cancellation", async () => {
  const { kuna, target, cacheRoot } = await session("rea-kuna-command-closed-");
  const installed = await inspectKunaInstallation({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: cacheRoot,
  });
  if (!installed.ok) throw new Error(installed.error.reason);
  const controller = new AbortController();
  const callsBefore = await fakeKunaCalls(kuna);
  const releaseRun = vi.fn();
  const commands = new KunaTargetCommands(target, {
    signal: controller.signal,
  });
  expect(await commands.close()).toEqual({ ok: true, value: null });
  const preparation = await commands.prepare();
  if (preparation.ok) throw new Error("Expected closed preparation to cancel");
  expect(preparation.error._tag).toBe("AnalysisCancelledError");
  expect(preparation.error.cause).toBe(OwnerCancellation.ownerClosed);
  const result = await commands.run({
    installation: installed.value,
    operation: "list_procedures",
    arguments: (input) => ["functions", input, "--json"],
    deadline: { setting: "REA_KUNA_TIMEOUT_MS", source: "setting", ms: 10_000 },
    outputBytes: 100,
    signal: controller.signal,
    releaseRun,
  });
  if (result.ok) throw new Error("Expected closed command to cancel");
  expect(result.error._tag).toBe("AnalysisCancelledError");
  expect(result.error.cause).toBe(OwnerCancellation.ownerClosed);
  expect(releaseRun).toHaveBeenCalledOnce();
  expect(await fakeKunaCalls(kuna)).toEqual(callsBefore);
  expect(await commands.close()).toEqual({ ok: true, value: null });
});

it.each(["before-launch", "after-launch"] as const)(
  "keeps timeout output coverage truthful when expiry is %s",
  async (phase) => {
    const fixture = await session("rea-kuna-timeout-output-", {
      inventory: "hang",
    });
    const installed = await inspectKunaInstallation({
      REA_KUNA_COMMAND: fixture.kuna,
      REA_KUNA_CACHE_DIR: fixture.cacheRoot,
    });
    if (!installed.ok) throw new Error(installed.error.reason);
    const controller = new AbortController();
    const waitForDeadline: KunaProcessLauncher = async (options) =>
      new Promise<never>((_resolve, reject) => {
        const signal = options.signal;
        if (signal === undefined)
          throw new Error("Missing command deadline signal");
        const cancelled = () =>
          reject(new ProcessOwnershipInspectionCancelled(signal.reason));
        if (signal.aborted) cancelled();
        else
          signal.addEventListener("abort", cancelled, {
            once: true,
          });
      });
    const commands = new KunaTargetCommands(fixture.target, {
      signal: controller.signal,
      ...(phase === "before-launch" ? { launcher: waitForDeadline } : {}),
    });
    let pending: ReturnType<typeof commands.run> | undefined;
    try {
      expect((await commands.prepare()).ok).toBe(true);
      pending = commands.run({
        installation: installed.value,
        operation: "list_procedures",
        arguments: (input) => ["functions", input, "--json"],
        deadline: {
          setting: "REA_KUNA_TIMEOUT_MS",
          source: "setting",
          ms: 1000,
        },
        outputBytes: 16384,
        signal: controller.signal,
      });
      if (phase === "after-launch")
        await awaitKunaCommand(fixture.kuna, "functions", pending);
      const result = await pending;
      if (result.ok) throw new Error("Expected a command timeout");
      const projected = projectAnalysisError(result.error);
      expect(projected).toMatchObject({
        code: "provider_timeout",
        details: { timeout_ms: 1000 },
      });
      const calls = (await fakeKunaCalls(fixture.kuna)).filter(
        ({ argv }) => argv[0] === "functions",
      );
      expect(calls).toHaveLength(phase === "after-launch" ? 1 : 0);
      if (phase === "after-launch") {
        expect(projected.details).toMatchObject({
          captured_output: { stdout: "", stderr: "", truncated: false },
        });
      } else {
        expect(result.error.capturedOutput).toBeUndefined();
        expect(projected.details).not.toHaveProperty("captured_output");
      }
    } finally {
      controller.abort();
      await commands.close();
      await pending;
      expect((await commands.close()).ok).toBe(true);
    }
  },
);
