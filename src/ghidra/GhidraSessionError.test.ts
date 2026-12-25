import { expect, it } from "vitest";

import { AnalysisError } from "../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  AnalysisAccessDeniedError,
  AnalysisTimeoutError,
} from "../domain/analysisErrorCore.js";
import { analysisErrorRefusal } from "../domain/analysisErrorRefusal.js";
import { projectSessionError } from "./GhidraSessionErrorProjection.js";
import { completeGhidraStartupHandshake } from "./GhidraClientStartup.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";
import { DarwinProcessOwnershipInspectionError } from "../process/DarwinProcessRunTokenReader.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import {
  GhidraAdmissionSessionError,
  GhidraAnalysisTimeoutError,
  GhidraCancelledError,
  GhidraCheckpointError,
  GhidraProcessError,
  GhidraProtocolError,
  GhidraRemoteSessionError,
  GhidraSessionError,
  GhidraStartError,
  GhidraTimeoutError,
  bindGhidraSessionFailure,
  isGhidraCancelledFailure,
  isGhidraTimeoutFailure,
} from "./GhidraSessionError.js";
import { GhidraLaunchError, ghidraHeadlessCommand } from "./GhidraLauncher.js";
import { createGhidraDiagnostics } from "./GhidraDiagnostics.js";
import { releaseOwnedCleanup } from "../../tests/support/cleanupRelease.js";

it("keeps session failures inside the shared analysis-error algebra", () => {
  const failure = GhidraSessionError.create(
    "process",
    "Ghidra bridge socket closed",
    { stage: "transport" },
  );

  expect(failure).toBeInstanceOf(AnalysisError);
  expect(failure._tag).toBe("GhidraProcessError");
  expect(failure.ownPresentation()).toMatchObject({
    code: "provider_unavailable",
    category: "unavailable",
    details: { stage: "transport" },
  });
});

it.each([
  ["timeout", GhidraTimeoutError],
  ["cancelled", GhidraCancelledError],
  ["process", GhidraProcessError],
  ["start", GhidraStartError],
  ["protocol", GhidraProtocolError],
  ["remote", GhidraRemoteSessionError],
  ["checkpoint", GhidraCheckpointError],
  ["admission", GhidraAdmissionSessionError],
  ["analysis_timeout", GhidraAnalysisTimeoutError],
] as const)("creates a typed provider failure for %s", (kind, Type) => {
  const failure = bindGhidraSessionFailure(() => ({}))(kind, "failure");
  expect(failure).toBeInstanceOf(Type);
  expect(failure).toBeInstanceOf(AnalysisError);
});

it("keeps a typed carrier's kind and shared facts when refreshing diagnostics", () => {
  const cleanup = new ProviderCleanupError("ghidra", ["/owned/session"], {});
  const original = new GhidraTimeoutError(
    "deadline elapsed",
    { stage: "startup" },
    {
      cleanup: {
        reason: "session still owns the process",
        resources: ["/owned/session"],
      },
      capturedOutput: {
        stdout: "partial stdout",
        stderr: "",
        truncated: false,
      },
      cleanupFailure: cleanup,
    },
  );

  const refreshed = original.withDiagnostics({ stage: "final" });

  expect(refreshed).toBeInstanceOf(GhidraTimeoutError);
  expect(refreshed.kind).toBe("timeout");
  expect(isGhidraTimeoutFailure(refreshed)).toBe(true);
  expect(isGhidraCancelledFailure(refreshed)).toBe(false);
  expect(refreshed.capturedOutput).toEqual(original.capturedOutput);
  expect(refreshed.cleanup).toEqual(original.cleanup);
  expect(refreshed.cleanupFailure).toBe(cleanup);
  expect(refreshed.cleanupIncomplete).toBe(true);
  releaseOwnedCleanup(cleanup);

  const settled = refreshed.withDiagnostics({ stage: "settled" });
  expect(settled.cleanup).toEqual(original.cleanup);
  expect(settled.cleanupIncomplete).toBe(false);
});

it.each(["decompile_failed", "future_remote_failure"])(
  "retains complete session diagnostics for non-input remote code %s",
  (remoteCode) => {
    const factory = bindGhidraSessionFailure((scope) =>
      createGhidraDiagnostics({
        scope,
        targetPath: "/selected/target",
        targetSha256: "a".repeat(64),
        transport: "unix-socket",
        providerVersion: "12.1.4",
        profileDigest: "b".repeat(64),
        runtimeRoot: "/owned/runtime",
        snapshot: {
          stdout: { text: "engine diagnostic", bytes: 17, observedBytes: 17 },
          stderr: { text: "", bytes: 0, observedBytes: 0 },
          exitCode: null,
          signal: null,
        },
        previous: {},
      }),
    );
    const failure = factory("remote", "Engine failed", undefined, {
      remoteCode,
    });
    expect(failure.diagnostics).toMatchObject({
      stdout: { text: "engine diagnostic" },
      remote_code: remoteCode,
    });
    expect(failure.diagnostics).not.toHaveProperty("diagnostic_scope");
  },
);

it("scopes a byte-search cursor mismatch to the request", () => {
  const factory = bindGhidraSessionFailure((scope) =>
    createGhidraDiagnostics({
      scope,
      targetPath: "/selected/target",
      targetSha256: "a".repeat(64),
      transport: "unix-socket",
      providerVersion: "12.1.4",
      profileDigest: "b".repeat(64),
      runtimeRoot: "/owned/runtime",
      snapshot: {
        stdout: { text: "engine diagnostic", bytes: 17, observedBytes: 17 },
        stderr: { text: "", bytes: 0, observedBytes: 0 },
        exitCode: null,
        signal: null,
      },
      previous: {},
    }),
  );
  const failure = factory("remote", "cursor mismatch", undefined, {
    remoteCode: "byte_search_cursor_mismatch",
  });
  expect(failure.diagnostics).toMatchObject({
    diagnostic_scope: "request",
    remote_code: "byte_search_cursor_mismatch",
  });
  expect(failure.diagnostics).not.toHaveProperty("stdout");
  expect(failure.diagnostics).not.toHaveProperty("stderr");
});

it("reports truncated cyclic causes in serializable diagnostics", () => {
  const cause = new Error("cyclic launcher failure");
  cause.cause = cause;
  const projectFailure = bindGhidraSessionFailure(() => ({}));

  const diagnostics = projectFailure(
    "start",
    "Ghidra launcher failed",
    cause,
  ).diagnostics;

  const serialized = JSON.parse(JSON.stringify(diagnostics)) as {
    failure_cause: unknown;
  };
  let nested = serialized.failure_cause;
  while (typeof nested === "object" && nested !== null && "cause" in nested)
    nested = nested.cause;
  expect(nested).toMatchObject({ cause_truncated: true });
});

it("keeps a nested launcher errno in diagnostics", () => {
  const projectFailure = bindGhidraSessionFailure(() => ({}));
  const spawnFailure = Object.assign(
    new Error("spawn analyzeHeadless ENOENT"),
    { code: "ENOENT" },
  );
  const launchFailure = new GhidraLaunchError("Ghidra headless launch failed", {
    cause: spawnFailure,
  });
  expect(
    projectFailure("start", "Ghidra launcher failed", launchFailure)
      .diagnostics,
  ).toMatchObject({
    failure_cause: {
      name: "GhidraLaunchError",
      cause: { code: "ENOENT" },
    },
  });
});

it("reports the launch length refusal under the requested operation", () => {
  let refusal: unknown;
  try {
    ghidraHeadlessCommand({
      environment: {},
      platform: "win32",
      analyzeHeadlessPath: "C:\\Ghidra\\support\\analyzeHeadless.bat",
      arguments: ["p".repeat(7_001)],
      comSpec: "C:\\Windows\\System32\\cmd.exe",
    });
  } catch (cause: unknown) {
    refusal = cause;
  }
  const failure = GhidraSessionError.create(
    "start",
    "Ghidra headless launch failed",
    {},
    {
      cause: new GhidraLaunchError("Ghidra headless launch failed", {
        cause: refusal,
      }),
    },
  );
  const projected = projectSessionError("list_documents", failure, projection);
  expect(analysisErrorRefusal(projected)).toMatchObject({
    kind: "fixed_ceiling",
    operation: "list_documents",
    ceiling: { limit: 7_000, unit: "characters" },
  });
});

it("bounds nested compiler stderr after explicit redaction at the UTF-8 boundary", () => {
  const sensitiveValue = "caller-selected-secret";
  const replacement = "[REDACTED]".repeat(100);
  const beginning = " SDK mismatch ";
  const body =
    beginning + "x".repeat(8191 - replacement.length - beginning.length);
  const stderr = sensitiveValue + body + "éunretained";

  const compiler = new DarwinProcessOwnershipInspectionError(
    "compiler failed",
    {
      cause: Object.assign(new Error("compiler exited"), { code: 7 }),
      compilerOutcome: {
        outcome: "exited",
        code: 7,
        signal: null,
        stderr,
        stderrBytes: Buffer.byteLength(stderr, "utf8"),
        stderrTruncated: false,
        outputTruncated: false,
        killed: false,
      },
    },
  );
  const launch = new GhidraLaunchError("Ghidra headless launch failed", {
    cause: compiler,
  });
  const project = bindGhidraSessionFailure(
    () => ({}),
    (value) => value.replaceAll(sensitiveValue, replacement),
  );
  expect(
    project("start", "Ghidra launcher failed", launch).diagnostics,
  ).toMatchObject({
    failure_cause: {
      name: "GhidraLaunchError",
      cause: {
        name: "DarwinProcessOwnershipInspectionError",
        cause: { code: 7 },
        compiler_outcome: {
          outcome: "exited",
          code: 7,
          stderr: replacement + body,
          stderrBytes: Buffer.byteLength(stderr, "utf8"),
          stderrTruncated: true,
        },
      },
    },
  });
});

it.each([null, undefined, new Error("original cause")])(
  "keeps owned facts and cause omission distinct while diagnostics change (%j)",
  (cause) => {
    const cleanup = new ProviderCleanupError("ghidra", ["owned-file"], {});
    const original = GhidraSessionError.create(
      "remote",
      "Observed failure",
      { stage: "first" },
      {
        cause,
        timeoutMs: 19,
        remoteCode: "original",
        cancellation: { reason: null },
        cleanupFailure: cleanup,
        partialObservation: {
          kind: "file-snapshot-hash",
          path: "/fixture/snapshot",
          sha256: "a".repeat(64),
          bytes: 17,
        },
      },
    );
    const refreshed = original.withDiagnostics(
      { stage: "last" },
      "Refreshed public failure",
    );
    expect(refreshed.message).toBe("Refreshed public failure");
    expect(refreshed.cause).toBe(cause);
    expect(Object.hasOwn(refreshed, "cause")).toBe(true);
    expect(refreshed).toMatchObject({
      kind: "remote",
      timeoutMs: 19,
      remoteCode: "original",
      cancellation: { reason: null },
      diagnostics: { stage: "last" },
      partialObservation: {
        kind: "file-snapshot-hash",
        path: "/fixture/snapshot",
        sha256: "a".repeat(64),
        bytes: 17,
      },
    });
    expect(refreshed.cleanupFailure).toBe(cleanup);
    expect(refreshed.cleanupIncomplete).toBe(true);
    releaseOwnedCleanup(cleanup);
    expect(refreshed.cleanupIncomplete).toBe(false);
    expect(refreshed.cleanupFailure?.cleanupIncomplete).toBe(false);
    expect(
      Object.hasOwn(
        GhidraSessionError.create("start", "No cause").withDiagnostics({}),
        "cause",
      ),
    ).toBe(false);
  },
);

it("preserves the compiler root cleanup dependency through launch and session projection", () => {
  const cleanup = new ProviderCleanupError(
    "process-ownership",
    ["/owned/helper-root"],
    { reason: "controlled cleanup failure" },
  );
  const compiler = new DarwinProcessOwnershipInspectionError(
    "compiler failed",
    { cleanupFailure: cleanup },
  );
  const launch = new GhidraLaunchError("launch failed", { cause: compiler });
  const session = bindGhidraSessionFailure(() => ({}))(
    "start",
    launch.message,
    launch,
  );
  expect(session.cleanupFailure).toBe(cleanup);
  releaseOwnedCleanup(cleanup);
  expect(session.cleanupFailure?.cleanupIncomplete).toBe(false);
});

it("retains compiler raw output counts through nested launch errors without inferring missing counts", () => {
  const capturedOutput = {
    stdout: "compiler stdout",
    stderr: "�",
    stdout_bytes: 15,
    stderr_bytes: 1,
    truncated: false,
    exit_code: 7,
    signal: null,
  };
  const compiler = new DarwinProcessOwnershipInspectionError(
    "compiler failure",
    { capturedOutput },
  );
  const launch = new GhidraLaunchError("launch failure", { cause: compiler });
  const rollback = new GhidraLaunchError("rollback failure", { cause: launch });
  const project = bindGhidraSessionFailure(() => ({}));
  expect(
    project("start", "startup failure", rollback).diagnostics,
  ).toMatchObject({
    failure_cause: {
      launch_outcome: capturedOutput,
      cause: { launch_outcome: capturedOutput },
    },
  });
  const unknownCounts = new GhidraLaunchError("unknown counts", {
    capturedOutput: {
      stdout: "x".repeat(12000),
      stderr: "�",
      truncated: false,
    },
  });
  const serialized = JSON.stringify(
    project("start", "startup failure", unknownCounts).diagnostics,
  );
  expect(serialized).not.toContain("stdout_bytes");
  expect(serialized).not.toContain("stderr_bytes");
});

const projection = {
  limits: { ghidraStartupTimeoutMs: 1_000 },
  programName: undefined,
  source: "owned-checkpoint",
} as const;

it("projects a produced timeout without losing shared cleanup ownership or diagnostics", () => {
  const owner = new ProviderCleanupError("ghidra", ["owned-fixture"], {});
  const timeout = bindGhidraSessionFailure(() => ({ stage: "startup" }))(
    "timeout",
    "Startup exceeded its deadline",
    undefined,
    { timeoutMs: 80 },
  ).bindCleanupDependencies([owner]);
  const observed = timeout.withDiagnostics({ stage: "final" });
  const projected = projectSessionError("list_documents", observed, projection);

  expect(observed).toBeInstanceOf(GhidraTimeoutError);
  expect(projected.cleanupIncomplete).toBe(true);
  expect(projected.cleanupResources).toEqual(["owned-fixture"]);
  expect(projected.cleanupPrimary).toBeInstanceOf(AnalysisTimeoutError);
  expect(projected.cleanupPrimary).toMatchObject({
    timeoutMs: 80,
    diagnostics: { stage: "final" },
  });
  releaseOwnedCleanup(owner);
  expect(observed.cleanupIncomplete).toBe(false);
  expect(projected.cleanupIncomplete).toBe(false);
});

it("retains producer diagnostics when attributing a typed access refusal", () => {
  const cause = new AnalysisAccessDeniedError(
    "open_binary",
    "/fixture/input",
    "EACCES",
    {
      diagnostics: { producer: "file inspection" },
    },
  );
  const failure = bindGhidraSessionFailure(() => ({ stage: "startup" }))(
    "start",
    cause.message,
    cause,
  );
  const projected = projectSessionError("list_documents", failure, projection);
  expect(projected).toBeInstanceOf(AnalysisAccessDeniedError);
  expect(projected.diagnostics).toMatchObject({
    producer: "file inspection",
    stage: "startup",
  });
});

it("keeps the remaining cleanup owner across operation and startup handoffs", async () => {
  const reason = "The Ghidra checkpoint could not be saved.";
  const recovery = "Retry saving the Ghidra checkpoint before closing.";
  const first = new ProviderCleanupError(
    "ghidra",
    ["first-fixture"],
    {},
    {
      cleanup: { reason, resources: ["first-fixture"] },
      remediationAction: recovery,
    },
  );
  const second = new ProviderCleanupError("ghidra", ["second-fixture"], {});
  const timeout = new GhidraTimeoutError(
    "Startup exceeded its deadline",
    { stage: "startup" },
    { timeoutMs: 80, cleanupFailure: first },
  ).bindCleanupDependencies([second]);
  const ping = new GhidraRemoteSessionError(
    "Import identity mismatch",
    { stage: "startup" },
    { remoteCode: "import_identity_mismatch", cleanupFailure: first },
  ).bindCleanupDependencies([second]);
  const projected = projectSessionError("list_documents", timeout, projection);
  const deadline = new ProviderStartupDeadline(1_000);
  try {
    const admitted = await completeGhidraStartupHandshake({
      deadline,
      request: async () => ({ ok: false, error: ping }),
      parseSessionInfo: () => {
        throw new Error("An unsuccessful ping has no session info");
      },
      failure: bindGhidraSessionFailure(() => ({ stage: "startup" })),
    });
    if (admitted.ok) throw new Error("Expected an admission error");
    expect(admitted.error).toBeInstanceOf(GhidraAdmissionSessionError);
    expect(projected).toMatchObject({
      providerId: "ghidra",
      cleanup: { reason },
    });
    expect(projected.cleanupPrimary).toBeInstanceOf(AnalysisTimeoutError);
    expect(projected.cleanupResources).toEqual([
      "first-fixture",
      "second-fixture",
    ]);
    for (const lifetime of ["invocation", "continuing"] as const) {
      expect(projectAnalysisError(projected, lifetime)).toMatchObject({
        code: "cleanup_incomplete",
        category: "timeout",
        remediation: { action: recovery },
        details: {
          diagnostics: {
            cleanup_error: {
              code: "cleanup_incomplete",
              category: "execution_failure",
            },
          },
        },
      });
    }

    releaseOwnedCleanup(first);
    for (const failure of [timeout, ping, projected, admitted.error]) {
      expect(failure.cleanupIncomplete).toBe(true);
      expect(failure.cleanupResources).toEqual(["second-fixture"]);
    }
    releaseOwnedCleanup(second);
    for (const failure of [timeout, ping, projected, admitted.error])
      expect(failure.cleanupIncomplete).toBe(false);
  } finally {
    deadline.dispose();
  }
});
