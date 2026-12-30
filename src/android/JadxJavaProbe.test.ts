import { setImmediate as nextTurn } from "node:timers/promises";
import { validateJadxConfiguration } from "./JadxConfiguration.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { inspectJadxJava, type JadxJavaProbeOptions } from "./JadxJavaProbe.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { ProcessOwnershipInspectionCancelled } from "../process/ProcessInspectionCancellation.js";
import { systemProcessOwnershipHost } from "../process/ProcessOwnershipObservation.js";
import { ProcessAdmissionError } from "../process/ProcessAdmissionError.js";
import {
  expectJavaProbePreparationCleanup,
  javaPreparationLauncher,
} from "../../tests/support/process/javaProbePreparation.js";
import { createInspectionResources } from "../../tests/fixtures/inspectionResources.js";
import { spawnFailure } from "../../tests/support/process/spawnFailure.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { ArtifactResourceScope } from "../resources/index.js";

it.each([false, true])(
  "retains physical preparation instead of reporting a Java refusal (batch: %s)",
  (batch) =>
    expectJavaProbePreparationCleanup(batch, async (options) => {
      const result: unknown = await inspectJadxJava(
        "/selected/java",
        {},
        options,
      ).catch((cause: unknown) => cause);
      expect(result).toBeInstanceOf(AnalysisError);
      if (!(result instanceof AnalysisError)) throw result;
      return result;
    }),
);

it("preserves the actual inspection cancellation record and opaque caller reason", async () => {
  const resources = createInspectionResources();
  const reason = new ProviderCleanupError("foreign", ["/foreign/resource"], {});
  const inspection = new ProcessOwnershipInspectionCancelled(reason);
  const prepare = vi
    .spyOn(systemProcessOwnershipHost, "prepare")
    .mockRejectedValue(inspection);
  const startJava = vi.fn(() => {
    throw new Error("Java must not start");
  });
  const launcher = javaPreparationLauncher(startJava);
  try {
    const result: unknown = await inspectJadxJava(
      "/selected/java",
      {},
      { resourceOwner: resources.owner, launcher },
    ).catch((cause: unknown) => cause);
    expect(result).toMatchObject({ _tag: "AnalysisCancelledError" });
    if (!(result instanceof AnalysisError)) throw result;
    expect(result.cause).toBe(reason);
    expect(Reflect.get(result, "inspectionFailure")).toBe(inspection);
    expect(result.cleanupResources).toEqual([]);
    expect(result.secondaryFailures).toEqual([]);
    expect(reason.cleanupIncomplete).toBe(true);
    expect(startJava).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
    await resources.close();
  }
});

it.each(["probe", "configuration"] as const)(
  "keeps owned deadline policy and exact inspection facts through %s",
  async (boundary) => {
    const resources = createInspectionResources();
    const prepare = vi
      .spyOn(systemProcessOwnershipHost, "prepare")
      .mockResolvedValue(undefined);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const caller = new AbortController();
    let stopped: ProcessOwnershipInspectionCancelled | undefined;
    const options: JadxJavaProbeOptions = {
      resourceOwner: resources.owner,
      signal: caller.signal,
      launcher: async (input) => {
        const signal = input.signal;
        if (signal === undefined)
          throw new Error("Expected owned deadline signal");
        await vi.advanceTimersByTimeAsync(9_999);
        expect(signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(signal.aborted).toBe(true);
        stopped = new ProcessOwnershipInspectionCancelled(signal.reason);
        throw stopped;
      },
    };
    try {
      const result: unknown = await (
        boundary === "probe"
          ? inspectJadxJava("/selected/java", {}, options)
          : validateJadxConfiguration(
              {
                jar: "/unused/engine.jar",
                java: "/selected/java",
                jvmArguments: [],
              },
              {},
              "inspect_android_package",
              options,
            )
      ).catch((cause: unknown) => cause);
      expect(stopped).toBeInstanceOf(ProcessOwnershipInspectionCancelled);
      if (boundary === "probe") {
        expect(result).toMatchObject({
          ok: false,
          error: {
            code: "version_unresolved",
            kind: "java_probe",
            diagnostics: { failure: "probe_terminated", deadline_ms: 10_000 },
            inspectionFailure: stopped,
          },
        });
        if (
          typeof result !== "object" ||
          result === null ||
          !("error" in result)
        )
          throw new Error("Expected runtime refusal");
        const refusal = result.error;
        if (typeof refusal !== "object" || refusal === null)
          throw new Error("Expected refusal facts");
        expect(Reflect.get(refusal, "inspectionFailure")).toBe(stopped);
        expect(Object.keys(refusal)).not.toContain("inspectionFailure");
        expect(refusal).not.toHaveProperty("cancellation");
      } else {
        expect(result).toMatchObject({
          _tag: "AnalysisCapabilityUnavailableError",
          diagnostics: { failure_code: "version_unresolved" },
        });
        if (
          !(result instanceof AnalysisError) ||
          !(result.cause instanceof Error)
        )
          throw new Error("Expected projected configuration refusal");
        expect(result.cause.cause).toBe(stopped);
        expect(result.secondaryFailures).toEqual([]);
      }
      expect(caller.signal.aborted).toBe(false);
    } finally {
      prepare.mockRestore();
      await resources.close();
    }
  },
);

it.each([
  { code: "ENOENT", thrown: "launcher", expected: "runtime_missing" },
  { code: "ENOENT", thrown: "reader", expected: "runtime_unavailable" },
  { code: "EACCES", thrown: "launcher", expected: "runtime_unavailable" },
] as const)(
  "reads only a launcher's $code as a Java runtime refusal ($thrown)",
  async ({ code, thrown, expected }) => {
    const resources = createInspectionResources();
    const prepare = vi
      .spyOn(systemProcessOwnershipHost, "prepare")
      .mockResolvedValue(undefined);
    try {
      const result = await inspectJadxJava(
        "/selected/java",
        {},
        {
          resourceOwner: resources.owner,
          launcher: async () => {
            throw thrown === "launcher"
              ? spawnFailure(code, "/selected/java")
              : Object.assign(new Error("read failed"), { code });
          },
        },
      );
      expect(result).toMatchObject({ ok: false, error: { code: expected } });
    } finally {
      prepare.mockRestore();
      await resources.close();
    }
  },
);

it("surfaces process-observation admission failures accurately instead of blaming Java", async () => {
  const resources = createInspectionResources();
  const prepare = vi
    .spyOn(systemProcessOwnershipHost, "prepare")
    .mockResolvedValue(undefined);
  try {
    const result = await inspectJadxJava(
      "/opt/homebrew/opt/openjdk@25/bin/java",
      {},
      {
        resourceOwner: resources.owner,
        launcher: async () => {
          throw new ProcessAdmissionError("baseline_unavailable", {
            ps_command: "/bin/ps",
            ps_source: "system",
          });
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "runtime_unavailable",
        message: expect.stringMatching(
          /Host process ownership observation failed \(baseline_unavailable\) before probing \/opt\/homebrew\/opt\/openjdk@25\/bin\/java; Java was not executed\./u,
        ),
        remediation: expect.stringMatching(
          /Host process ownership observation failed \(baseline_unavailable\)/u,
        ),
        diagnostics: {
          process_error_code: "baseline_unavailable",
          process_observation_failure: {
            boundary: "process-ownership",
            admission_code: "baseline_unavailable",
            ps_command: "/bin/ps",
            ps_source: "system",
          },
        },
      },
    });
    if (!result.ok)
      expect(result.error.remediation).not.toMatch(
        /java --list-modules|JAVA_HOME/u,
      );
    const projectedFailure: unknown = await validateJadxConfiguration(
      {
        jar: "/unused/engine.jar",
        java: "/opt/homebrew/opt/openjdk@25/bin/java",
        jvmArguments: [],
      },
      {},
      "inspect_android_package",
      {
        resourceOwner: resources.owner,
        launcher: async () => {
          throw new ProcessAdmissionError("baseline_unavailable", {
            ps_command: "/bin/ps",
            ps_source: "system",
          });
        },
      },
    ).catch((cause: unknown) => cause);
    expect(projectedFailure).toBeInstanceOf(AnalysisError);
    if (!(projectedFailure instanceof AnalysisError)) throw projectedFailure;
    const projected = projectAnalysisError(projectedFailure);
    expect(projected).toMatchObject({
      code: "capability_unavailable",
      remediation: {
        action: expect.stringMatching(
          /Host process ownership observation failed \(baseline_unavailable\)/u,
        ),
      },
      details: {
        diagnostics: {
          process_error_code: "baseline_unavailable",
          process_observation_failure: {
            boundary: "process-ownership",
            admission_code: "baseline_unavailable",
            ps_command: "/bin/ps",
            ps_source: "system",
          },
        },
      },
    });
    expect(projected.remediation?.action).not.toMatch(
      /java --list-modules|JAVA_HOME/u,
    );
  } finally {
    prepare.mockRestore();
    await resources.close();
  }
});

it.each([
  ["EAGAIN", true, {}],
  ["E2BIG", false, { oversized_launch_input: "environment" }],
] as const)(
  "reports a host launch constraint %s as a resource constraint, not a Java refusal",
  async (code, retryable, facts) => {
    const resources = createInspectionResources();
    const prepare = vi
      .spyOn(systemProcessOwnershipHost, "prepare")
      .mockResolvedValue(undefined);
    try {
      const result: unknown = await inspectJadxJava(
        "/selected/java",
        {},
        {
          resourceOwner: resources.owner,
          launcher: async () => {
            throw spawnFailure(code, "/selected/java");
          },
        },
      ).catch((cause: unknown) => cause);
      expect(result).toBeInstanceOf(AnalysisError);
      if (!(result instanceof AnalysisError)) throw result;
      expect(projectAnalysisError(result)).toMatchObject({
        code: "resource_constraint",
        retryable,
        details: {
          diagnostics: {
            system_code: code,
            command: "/selected/java",
            java_executable: "/selected/java",
            ...facts,
          },
        },
      });
    } finally {
      prepare.mockRestore();
      await resources.close();
    }
  },
);

it("reports EMFILE during macOS ownership helper preparation as a resource constraint", async () => {
  const resources = createInspectionResources();
  const emfile = spawnFailure("EMFILE", "/usr/bin/swiftc");
  const prepare = vi
    .spyOn(systemProcessOwnershipHost, "prepare")
    .mockRejectedValue(
      new DarwinProcessOwnershipInspectionError("helper capacity exhausted", {
        cause: emfile,
      }),
    );
  try {
    const result: unknown = await inspectJadxJava(
      "/selected/java",
      {},
      {
        resourceOwner: resources.owner,
        launcher: javaPreparationLauncher(),
      },
    ).catch((cause: unknown) => cause);
    expect(result).toBeInstanceOf(AnalysisError);
    if (!(result instanceof AnalysisError)) throw result;
    expect(projectAnalysisError(result)).toMatchObject({
      code: "resource_constraint",
      retryable: true,
      details: {
        diagnostics: {
          system_code: "EMFILE",
          java_executable: "/selected/java",
        },
      },
    });
  } finally {
    prepare.mockRestore();
    await resources.close();
  }
});

it.each(["caller", "deadline", "both"] as const)(
  "interrupts the Java module probe during retained cleanup (%s)",
  async (origin) => {
    const deadline = new AbortController();
    const scope = new ArtifactResourceScope();
    const cleanup = phaseGate();
    scope.retain({
      kind: "lease",
      resource: "/retained/java-probe-resource",
      lease: { release: () => cleanup.hold() },
    });
    const caller = new AbortController();
    const reason = new Error("Java probe interrupted");
    const startJava = vi.fn(() => {
      throw new Error("Java must not start");
    });
    const probe = inspectJadxJava(
      "/selected/java",
      {},
      {
        resourceOwner: scope.forCloseOwners(),
        operation: "inspect_android_package",
        operationDeadline: { signal: deadline.signal, timeoutMs: 1500 },
        signal: AbortSignal.any([caller.signal, deadline.signal]),
        launcher: javaPreparationLauncher(startJava),
      },
    );
    try {
      await cleanup.reached(probe, "retained Java probe cleanup");
      if (origin === "deadline") deadline.abort(reason);
      else caller.abort(reason);
      if (origin === "both") deadline.abort(new Error(reason.message));
      const outcome = await Promise.race([
        probe.catch((cause: unknown) => cause),
        nextTurn("waiting for retained Java probe cleanup" as const),
      ]);
      if (!(outcome instanceof AnalysisError))
        throw new Error("Expected a probe interruption", { cause: outcome });
      expect(outcome._tag).toBe(
        origin === "deadline"
          ? "AnalysisTimeoutError"
          : "AnalysisCancelledError",
      );
      expect(outcome).toMatchObject({ operation: "inspect_android_package" });
      expect(outcome.cause).toBe(reason);
      if (origin === "deadline")
        expect(projectAnalysisError(outcome)).toMatchObject({
          details: {
            limit: {
              setting: "jadx.operation_timeout_ms",
              effective_value: 1500,
              unit: "ms",
            },
          },
          remediation: {
            action: expect.stringContaining("update_analysis_settings"),
          },
        });
      expect(startJava).not.toHaveBeenCalled();
      expect(scope.hasPending).toBe(true);
    } finally {
      cleanup.release();
      await probe.catch(() => undefined);
      await scope.close();
    }
    expect(scope.hasPending).toBe(false);
    expect(startJava).not.toHaveBeenCalled();
  },
);
