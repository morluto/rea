import { publishCliAnalysisEvidence } from "../../src/cli/analysisEvidenceDelivery.js";
import { directAnalysisOutcome } from "../../src/cli/directAnalysisFailure.js";
import { projectCliAnalysisResult } from "../../src/cli/projectCliAnalysisResult.js";
import {
  mkdir,
  open,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createPackageWithOptions } from "@electron/asar";
import { createArtifactBinarySession } from "../../src/composition/artifactSession.js";
import {
  runDirectAnalysis,
  runManagedProviderExecution,
  runProviderAnalysis,
} from "../../src/application/DirectAnalysis.js";
import type { DirectAnalysisDependencies } from "../../src/application/DirectAnalysisDependencies.js";
import { executeArtifactPathInspection } from "../../src/application/artifacts/ArtifactPathInspection.js";
import { parseConfig } from "../../src/config/parseConfig.js";
import { analysisCliErrorEnvelopeSchema } from "../../src/contracts/errorSchemas.js";
import { AnalysisError } from "../../src/domain/analysisErrorBase.js";
import { AnalysisCleanupRelease } from "../../src/domain/analysisCleanupRelease.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
  AnalysisTimeoutError,
} from "../../src/domain/analysisErrorCore.js";
import {
  projectAnalysisError,
  projectAnalysisErrorWithoutCapturedOutput,
} from "../../src/domain/analysisErrorProjection.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../src/domain/evidence.js";
import { jsonObjectSchema } from "../../src/domain/jsonValue.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { ProviderCleanupError } from "../../src/domain/providerCleanupError.js";
import { ghidraFunctionDossier } from "../../src/domain/ghidraValues.fixture.js";
import {
  createAnalysisProfile,
  type AnalysisProfileCommitment,
} from "../../src/domain/analysisProfile.js";
import { OwnedStagedOutput } from "../../src/filesystem/OwnedStagedOutput.js";
import { readAnalysisSnapshot } from "../../src/application/binary/AnalysisSnapshotFiles.js";
import { EvidenceFileError } from "../../src/domain/evidenceErrors.js";
import { err, ok } from "../../src/domain/result.js";
import {
  createFixtureProviderIdentity,
  observed,
} from "../fixtures/analysisExecution.js";
import {
  createBinarySessionTargets,
  createTestBinarySession,
  createTestProviderRouter,
} from "../fixtures/binarySession.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { BinarySession } from "../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../src/application/investigation/InvestigationRecords.js";
import { AnalysisCleanupLease } from "../../src/resources/AnalysisCleanupLease.js";
import { ArtifactResourceScope } from "../../src/resources/ArtifactResourceScope.js";

const createCleanupError = () =>
  new ProviderCleanupError(
    "fixture",
    ["fixture-provider-process"],
    { reason: "process exit could not be confirmed" },
    {
      remediationAction: "Close the retained fixture process before retrying.",
    },
  );

const CAPTURED_OUTPUT = {
  stdout: "retained observation",
  stderr: "",
  truncated: false,
};
const createPrimaryError = () =>
  new AnalysisTimeoutError("read_bytes", 100, {
    capturedOutput: CAPTURED_OUTPUT,
  });

const dependenciesFor = (
  session: BinarySession,
): DirectAnalysisDependencies => ({
  readConfiguration: () => parseConfig({}),
  createBinarySession: () => session,
  createArtifactBinarySession: () => session,
  createNativeDispatchBinarySession: () => session,
  createNativeBinarySession: () => session,
  createManagedBinarySession: () => session,
});

const factories = (
  options: {
    readonly profile?: AnalysisProfileCommitment;
    readonly executionError?: AnalysisError;
    readonly thrownExecution?: Error;
    readonly cleanupError?: AnalysisError;
    readonly thrownCleanup?: Error;
    readonly onClose?: () => void;
  } = {},
) => {
  const profile = options.profile;
  const session = createTestBinarySession(
    () => ({
      execute: async (operation) => {
        if (operation === "health") return observed(null);
        if (options.thrownExecution !== undefined)
          throw options.thrownExecution;
        return options.executionError === undefined
          ? observed(
              operation === "analyze_function"
                ? ghidraFunctionDossier()
                : { operation, observation: "retained result" },
            )
          : err(options.executionError);
      },
      close: async () => {
        if (options.thrownCleanup !== undefined) throw options.thrownCleanup;
        options.onClose?.();
        return options.cleanupError === undefined
          ? ok(null)
          : err(options.cleanupError);
      },
    }),
    profile === undefined
      ? {}
      : { resolveAnalysisProfile: async () => ok({ profile }) },
  );
  const dependencies = dependenciesFor(session);
  return { dependencies, session };
};

it("rejects malformed one-shot operation inputs before creating a session", async () => {
  const { dependencies, session } = factories();
  const create = vi.fn(() => session);
  const guarded = {
    ...dependencies,
    createBinarySession: create,
    createNativeBinarySession: create,
    createNativeDispatchBinarySession: create,
    createArtifactBinarySession: create,
    createManagedBinarySession: create,
  };
  for (const result of [
    await runDirectAnalysis(guarded, "/missing", "inspect_native_instruction", {
      address: "",
    }),
    await runDirectAnalysis(guarded, "/missing", "annotate_native_function", {
      procedure: "main",
    }),
    await runDirectAnalysis(guarded, "/missing", "trace_feature", {
      query: "",
    }),
    await runDirectAnalysis(guarded, "/missing", "analyze_function", {
      procedure: "",
    }),
    await runDirectAnalysis(guarded, "/missing", "inspect_native_api", {
      procedure: "",
    }),
    await runProviderAnalysis(guarded, "/missing", "observe_native_calls", {
      breakpoints: [],
    }),
    await runManagedProviderExecution(
      guarded,
      "/missing",
      "inspect_managed_members",
      undefined,
      { type_names: ["Duplicate", "Duplicate"] },
    ),
    await runManagedProviderExecution(
      guarded,
      "/missing",
      "inspect_managed_artifact",
      undefined,
      { detail: "summary" },
    ),
    await runManagedProviderExecution(
      guarded,
      "/missing",
      "inspect_managed_native_boundaries",
      undefined,
      { type_names: ["Program"] },
    ),
    await runProviderAnalysis(guarded, "/missing", "inspect_asset_catalog", {
      limit: -1,
    }),
  ]) {
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected an admission failure");
    expect(result.error).toBeInstanceOf(AnalysisError);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
    });
  }
  const xrefs = await runDirectAnalysis(guarded, "/missing", "xrefs", {
    address: "table_only",
    extra: true,
  });
  expect(create).not.toHaveBeenCalled();
  if (xrefs.ok) throw new Error("Expected malformed arguments");
  expect(projectAnalysisError(xrefs.error)).toMatchObject({
    code: "invalid_request",
    details: {
      operation: "xrefs",
      issues: [{ path: ["extra"], reason: "unknown_argument" }],
    },
  });
});

const createArtifactInspectionFixture = async () => {
  const root = await createTestTempDirectory("rea-artifact-final-close-");
  const source = join(root, "source");
  const archive = join(root, "fixture.asar");
  await mkdir(source);
  await writeFile(join(source, "main.js"), "console.log('retained');\n");
  await createPackageWithOptions(source, archive, {});
  return { root, archive };
};

const inspectRetainedFile = (
  session: BinarySession,
  path: string,
  scope: ArtifactResourceScope,
) =>
  executeArtifactPathInspection(
    {
      createArtifactBinarySession: () => session,
      inspectArtifactDirectory: async () => {
        throw new Error("Expected a file inspection");
      },
    },
    path,
    {},
    {},
    scope.forCloseOwners(),
  );

it.each([false, true])(
  "retains actual artifact sources and caller path after final-close cancellation (cleanup fails: %s)",
  async (closeFails) => {
    const { root, archive } = await createArtifactInspectionFixture();
    const session = await createArtifactBinarySession({});
    const cleanupError = createCleanupError();
    const nativeClose = session.close.bind(session);
    const controller = new AbortController();
    const reason = {
      request: "cancel during actual artifact session final close",
    };
    let completed: Evidence | undefined;
    const close = vi
      .spyOn(session, "close")
      .mockImplementationOnce(async () => {
        completed = session
          .exportEvidenceBundle()
          .records.find(
            ({ operation, caller_input_path }) =>
              operation === "inspect_artifact" && caller_input_path === archive,
          );
        controller.abort(reason);
        return closeFails ? err(cleanupError) : nativeClose();
      });
    const unexpectedSession = () => {
      throw new Error("Artifact one-shot must select its static session");
    };
    const dependencies: DirectAnalysisDependencies = {
      readConfiguration: () => parseConfig({}),
      createArtifactBinarySession: () => session,
      createBinarySession: unexpectedSession,
      createNativeDispatchBinarySession: unexpectedSession,
      createNativeBinarySession: unexpectedSession,
      createManagedBinarySession: unexpectedSession,
    };
    try {
      const result = analysisCliErrorEnvelopeSchema.parse(
        await runProviderAnalysis(
          dependencies,
          archive,
          "inspect_artifact",
          {},
          undefined,
          controller.signal,
        ).then(projectCliAnalysisResult),
      );
      expect(result.code).toBe(closeFails ? "cleanup_incomplete" : "cancelled");
      expect(result.category).toBe("cancelled");
      expect(completed).toBeDefined();
      const details = jsonObjectSchema.parse(result.details);
      const partial = parseEvidence(details.partial_observation);
      expect(partial).toEqual(completed);
      expect(partial.operation).toBe("inspect_artifact");
      expect(partial.caller_input_path).toBe(archive);
      expect(partial.subject?.local_path).toBe(archive);
      const inspection = artifactInspectionResultSchema.parse(
        partial.normalized_result,
      );
      expect(inspection.subject.root_format).toBe("asar");
      expect(partial.evidence_links).toEqual(inspection.evidence_links);
      expect(partial.evidence_links).toEqual(
        inspection.substeps.map(({ evidence }) => evidence.evidence_id),
      );
      expect(inspection.substeps[0]?.evidence.normalized_result).toMatchObject({
        occurrences: expect.arrayContaining([
          expect.objectContaining({ logical_path: "main.js" }),
        ]),
      });
      if (closeFails)
        expect(details.cleanup_error).toEqual(
          projectAnalysisError(cleanupError),
        );
      else expect(result.details).not.toHaveProperty("cleanup_error");
      expect((await readdir(root)).sort()).toEqual(["fixture.asar", "source"]);
    } finally {
      close.mockRestore();
      await expect(nativeClose()).resolves.toMatchObject({ ok: true });
    }
  },
);

it.each(["returned", "rejected typed", "rejected unknown"] as const)(
  "retains completed artifact inspection and retries %s session cleanup",
  async (outcome) => {
    const { archive } = await createArtifactInspectionFixture();
    const session = await createArtifactBinarySession({});
    const nativeClose = session.close.bind(session);
    const release = new AnalysisCleanupRelease();
    const typed = release.bind(createCleanupError());
    const unknown = new Error("unexpected session close rejection");
    const close = vi
      .spyOn(session, "close")
      .mockImplementation(async () => {
        const closed = await nativeClose();
        if (closed.ok) release.confirm();
        return closed;
      })
      .mockImplementationOnce(async () => {
        if (outcome === "rejected typed") throw typed;
        if (outcome === "rejected unknown") throw unknown;
        return err(typed);
      });
    const scope = new ArtifactResourceScope();
    try {
      const result = await inspectRetainedFile(session, archive, scope);
      if (result.ok) throw new Error("Expected session cleanup failure");
      expect(scope.cleanupResources).toEqual([
        outcome === "rejected unknown"
          ? "binary-session"
          : "fixture-provider-process",
      ]);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          diagnostics: {
            partial_observation: {
              result: { subject: { root_format: "asar" } },
            },
          },
        },
      });
      if (outcome === "rejected unknown")
        expect(result.error.cause).toMatchObject({
          cause: unknown,
        });
      else expect(result.error.cause).toBe(typed);

      await scope.retryCleanup();
      expect(close).toHaveBeenCalledTimes(2);
      expect(scope.hasPending).toBe(false);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(projectAnalysisError(result.error).details).not.toHaveProperty(
        "resources",
      );
    } finally {
      close.mockRestore();
      await scope.close();
      await expect(nativeClose()).resolves.toMatchObject({ ok: true });
    }
  },
);

it.each(["returns", "throws"] as const)(
  "tracks the artifact session when close %s a failure without resource labels",
  async (outcome) => {
    const { archive } = await createArtifactInspectionFixture();
    const session = await createArtifactBinarySession({});
    const nativeClose = session.close.bind(session);
    const failure =
      outcome === "returns"
        ? new AnalysisInputError("close_binary")
        : new AnalysisTimeoutError("close_binary", 100);
    const close = vi
      .spyOn(session, "close")
      .mockImplementationOnce(async () => {
        if (outcome === "throws") throw failure;
        return err(failure);
      });
    const retryError = createCleanupError();
    close.mockResolvedValueOnce(err(retryError));
    const scope = new ArtifactResourceScope();
    try {
      const result = await inspectRetainedFile(session, archive, scope);
      if (result.ok) throw new Error("Expected session cleanup failure");
      expect(result.error.cause).toBe(failure);
      expect(failure.cleanupIncomplete).toBe(false);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(scope.hasPending).toBe(true);
      expect(scope.cleanupResources).toEqual([
        `artifact inspection session for ${archive}`,
      ]);
      await expect(scope.retryCleanup()).rejects.toMatchObject({
        cause: { errors: [retryError] },
        cleanup: { resources: ["fixture-provider-process"] },
      });
      expect(scope.cleanupResources).toEqual(["fixture-provider-process"]);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(retryError.cleanupIncomplete).toBe(true);
      await scope.retryCleanup();
      expect(close).toHaveBeenCalledTimes(3);
      expect(scope.hasPending).toBe(false);
      expect(scope.cleanupResources).toEqual([]);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(retryError.cleanupIncomplete).toBe(false);
    } finally {
      close.mockRestore();
      await scope.close();
      await expect(nativeClose()).resolves.toMatchObject({ ok: true });
    }
  },
);

it("keeps the provider cleanup pending after the artifact session closes", async () => {
  const { archive } = await createArtifactInspectionFixture();
  const session = await createArtifactBinarySession({});
  const provider = new AnalysisCleanupRelease();
  const primary = provider.bind(createCleanupError());
  const execute = vi
    .spyOn(session, "execute")
    .mockResolvedValueOnce(err(primary));
  const close = vi
    .spyOn(session, "close")
    .mockResolvedValueOnce(err(new AnalysisInputError("close_binary")));
  const scope = new ArtifactResourceScope();
  try {
    const result = await inspectRetainedFile(session, archive, scope);
    if (result.ok)
      throw new Error("Expected provider and session cleanup failures");
    expect(result.error.cleanupPrimary).toBe(primary);
    expect(scope.cleanupResources).toEqual([
      `artifact inspection session for ${archive}`,
    ]);
    await scope.retryCleanup();
    expect(scope.hasPending).toBe(false);
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toEqual(["fixture-provider-process"]);
    provider.confirm();
    expect(result.error.cleanupIncomplete).toBe(false);
  } finally {
    execute.mockRestore();
    close.mockRestore();
    await scope.close();
    await expect(session.close()).resolves.toMatchObject({ ok: true });
  }
});

it.each([
  "returns a failure",
  "rejects with a typed failure",
  "rejects unexpectedly",
] as const)(
  "retains artifact session cleanup when execution rejects and close %s",
  async (outcome) => {
    const [path] = await createBinarySessionTargets();
    const { session } = factories();
    const primary = new Error("unexpected artifact execution rejection");
    const cleanup =
      outcome === "rejects unexpectedly"
        ? new Error("unexpected artifact close rejection")
        : createCleanupError();
    const execute = vi.spyOn(session, "execute").mockRejectedValueOnce(primary);
    const close = vi
      .spyOn(session, "close")
      .mockImplementationOnce(async () => {
        if (outcome === "returns a failure" && cleanup instanceof AnalysisError)
          return err(cleanup);
        throw cleanup;
      });
    const scope = new ArtifactResourceScope();
    try {
      const result = await inspectRetainedFile(session, path, scope);
      expect(execute).toHaveBeenCalledOnce();
      if (result.ok) throw new Error("Expected artifact inspection failure");
      expect(scope.hasPending).toBe(true);
      expect(result.error.cause).toMatchObject({
        cause: primary,
        errors: [
          primary,
          cleanup instanceof AnalysisError
            ? cleanup
            : expect.objectContaining({ cause: cleanup }),
        ],
      });
      const typed = cleanup instanceof AnalysisError;
      const resources = [typed ? "fixture-provider-process" : "binary-session"];
      expect(scope.cleanupResources).toEqual(resources);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "cleanup_incomplete",
        ...(typed
          ? {
              remediation: {
                action: "Close the retained fixture process before retrying.",
              },
            }
          : {}),
        details: { resources },
      });
      await scope.retryCleanup();
      expect(close).toHaveBeenCalledTimes(2);
      expect(scope.hasPending).toBe(false);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "artifact_operation_failed",
      });
      expect(projectAnalysisError(result.error).details).not.toHaveProperty(
        "resources",
      );
    } finally {
      execute.mockRestore();
      close.mockRestore();
      await scope.close();
      await expect(session.close()).resolves.toMatchObject({ ok: true });
    }
  },
);

it.each([false, true])(
  "binds the exact caller path to provider failure Evidence (session cleanup fails: %s)",
  async (closeFails) => {
    const [path] = await createBinarySessionTargets();
    const callerPath = `${dirname(path)}/./${basename(path)}`;
    const original = createEvidence(
      { path, sha256: "a".repeat(64), format: "mach-o", architecture: "arm64" },
      { id: "fixture", name: "Fixture", version: null },
      { operation: "read_bytes", parameters: {}, result: { byte: 42 } },
    );
    const failure = new AnalysisCancelledError("read_bytes", {
      partialObservation: original,
    });
    const { dependencies } = factories({
      executionError: failure,
      ...(closeFails ? { cleanupError: createCleanupError() } : {}),
    });
    const result = analysisCliErrorEnvelopeSchema.parse(
      await runDirectAnalysis(dependencies, callerPath, "read_bytes", {
        address: "0x1000",
      }).then(projectCliAnalysisResult),
    );
    const observation = parseEvidence(
      jsonObjectSchema.parse(result.details).partial_observation,
    );
    expect(observation.caller_input_path).toBe(callerPath);
    expect(observation.subject?.local_path).toBe(path);
    expect(observation.evidence_id).toBe(original.evidence_id);
    expect(observation.normalized_result).toEqual({ byte: 42 });
    expect(original.caller_input_path).toBeUndefined();
  },
);

it("preserves the caller path on an authenticated record refused by the ledger", async () => {
  const [path] = await createBinarySessionTargets();
  const callerPath = `${dirname(path)}/./${basename(path)}`;
  const records = new InvestigationRecords({ maximumRepresentationBytes: 0 });
  const session = new BinarySession(
    createTestProviderRouter(
      () => ({
        execute: async (operation) =>
          observed(operation === "health" ? null : { byte: 42 }),
        close: async () => ok(null),
      }),
      {
        resolveAnalysisProfile: async () =>
          ok({
            profile: createAnalysisProfile(createFixtureProviderIdentity(), {
              fixture: true,
            }),
          }),
      },
    ),
    records,
  );
  const createSession = () => session;
  const result = analysisCliErrorEnvelopeSchema.parse(
    await runDirectAnalysis(
      {
        readConfiguration: () => parseConfig({}),
        createBinarySession: createSession,
        createArtifactBinarySession: createSession,
        createNativeDispatchBinarySession: createSession,
        createNativeBinarySession: createSession,
        createManagedBinarySession: createSession,
      },
      callerPath,
      "read_bytes",
      { address: "0x100", document: "fixture" },
    ).then(projectCliAnalysisResult),
  );
  expect(result.code).toBe("resource_constraint");
  const partial = jsonObjectSchema.parse(
    jsonObjectSchema.parse(result.details).partial_observation,
  );
  expect(partial.kind).toBe("unretained-evidence");
  const evidence = parseEvidence(partial.evidence);
  expect(evidence.caller_input_path).toBe(callerPath);
  expect(evidence.subject?.local_path).toBe(path);
  expect(evidence.normalized_result).toEqual({ byte: 42 });
  expect(records.statistics().evidenceRecords).toBe(0);
});

describe("one-shot finalization cancellation", () => {
  it.each(["read_bytes", "analyze_function"] as const)(
    "retains completed %s Evidence when cancellation arrives during final close",
    async (tool) => {
      const [path] = await createBinarySessionTargets();
      const parameters =
        tool === "analyze_function"
          ? { procedure: "fixture" }
          : { address: "0x1000" };
      const original = parseEvidence(
        await runDirectAnalysis(
          factories().dependencies,
          path,
          tool,
          parameters,
        ).then(projectCliAnalysisResult),
      );
      const controller = new AbortController();
      const reason = { request: "cancel during native close" };
      const { dependencies, session } = factories({
        onClose: () => controller.abort(reason),
      });
      const result = await runDirectAnalysis(
        dependencies,
        path,
        tool,
        parameters,
        { signal: controller.signal },
      ).then(projectCliAnalysisResult);
      expect(result).toEqual({
        error: "Analysis failed",
        ...projectAnalysisError(
          new AnalysisCancelledError(tool, {
            cause: reason,
            partialObservation: original,
          }),
        ),
      });
      expect(session.activeTarget()).toBeUndefined();
    },
  );

  it.each([false, true])(
    "preserves the execution failure during close cancellation (cleanup fails: %s)",
    async (closeFails) => {
      const [path] = await createBinarySessionTargets();
      const controller = new AbortController();
      const failure = createPrimaryError();
      const cleanupError = createCleanupError();
      const { dependencies } = factories({
        executionError: failure,
        onClose: () => controller.abort({ later: true }),
        ...(closeFails ? { cleanupError } : {}),
      });
      const result = await runDirectAnalysis(
        dependencies,
        path,
        "read_bytes",
        { address: "0x1000" },
        { signal: controller.signal },
      ).then(projectCliAnalysisResult);
      expect(result).toMatchObject({
        code: closeFails ? "cleanup_incomplete" : "provider_timeout",
        retryable: !closeFails,
        retry_class: closeFails ? "change_first" : "same_call",
        message: projectAnalysisError(failure).message,
        details: {
          captured_output: failure.capturedOutput,
          ...(closeFails
            ? { cleanup_error: projectAnalysisError(cleanupError) }
            : {}),
        },
      });
    },
  );

  it("retains completed Evidence and cancellation alongside unsuccessful cleanup", async () => {
    const [path] = await createBinarySessionTargets();
    const controller = new AbortController();
    const cleanupError = createCleanupError();
    const { dependencies } = factories({
      cleanupError,
      onClose: () => controller.abort({ during: "close" }),
    });
    const result = await runDirectAnalysis(
      dependencies,
      path,
      "read_bytes",
      { address: "0x1000" },
      { signal: controller.signal },
    ).then(projectCliAnalysisResult);
    expect(result).toMatchObject({
      code: "cleanup_incomplete",
      category: "cancelled",
      retryable: false,
      retry_class: "change_first",
      details: {
        execution_failure: "cancelled",
        resources: ["fixture-provider-process"],
        partial_observation: {
          operation: "read_bytes",
          normalized_result: { observation: "retained result" },
        },
        cleanup_error: projectAnalysisError(cleanupError),
      },
    });
  });
});

describe("snapshot publication finalization", () => {
  it.each([
    "success",
    "cancel",
    "recovered-write-cancel",
    "close-failure",
    "cancel-close-failure",
  ] as const)(
    "retains the actual snapshot publication through finalization: %s",
    async (mode) => {
      const [path] = await createBinarySessionTargets();
      const snapshotPath = join(dirname(path), "snapshot.json");
      const controller = new AbortController();
      const profile = createAnalysisProfile(createFixtureProviderIdentity(), {
        fixture: true,
      });
      const cancelled = mode.includes("cancel");
      const { dependencies, session } = factories({
        profile,
        onClose: () => {
          if (cancelled) controller.abort({ during: "snapshot finalization" });
        },
        ...(mode.includes("close-failure")
          ? { cleanupError: createCleanupError() }
          : {}),
      });
      const stagingCleanup =
        mode === "recovered-write-cancel"
          ? vi
              .spyOn(OwnedStagedOutput.prototype, "close")
              .mockRejectedValueOnce(
                new Error("transient staging cleanup failure"),
              )
          : undefined;
      try {
        const result = await runDirectAnalysis(
          dependencies,
          path,
          "read_bytes",
          { address: "0x1000" },
          { signal: controller.signal, snapshotPath },
        ).then(projectCliAnalysisResult);
        const loaded = await readAnalysisSnapshot(snapshotPath);
        if (!loaded.ok) throw loaded.error;
        const evidence = loaded.value.evidence_bundle.records.find(
          (record) => record.operation === "read_bytes",
        );
        expect(evidence).toBeDefined();
        const receipt = {
          path: snapshotPath,
          bytes: (await stat(snapshotPath)).size,
        };
        expect((await readFile(snapshotPath)).byteLength).toBe(receipt.bytes);
        if (mode === "success") expect(result).toEqual(evidence);
        else {
          const failure = analysisCliErrorEnvelopeSchema.parse(result);
          expect(failure.code).toBe(
            mode.includes("close-failure") ? "cleanup_incomplete" : "cancelled",
          );
          expect(failure.details).toMatchObject({
            partial_observation: evidence,
            diagnostics: { analysis_snapshot: receipt },
          });
        }
        expect(session.activeTarget()).toBeUndefined();
        expect((await readdir(dirname(path))).toSorted()).toEqual([
          "first.hop",
          "second.hop",
          "snapshot.json",
        ]);
        if (stagingCleanup !== undefined)
          expect(stagingCleanup).toHaveBeenCalledTimes(2);
      } finally {
        stagingCleanup?.mockRestore();
      }
    },
  );

  it("retains completed Evidence without a snapshot when cancelled before publication", async () => {
    const [path] = await createBinarySessionTargets();
    const snapshotPath = join(dirname(path), "snapshot.json");
    const controller = new AbortController();
    const profile = createAnalysisProfile(createFixtureProviderIdentity(), {
      fixture: true,
    });
    const { dependencies, session } = factories({ profile });
    const verify = OwnedStagedOutput.prototype.assertReadyForPublication;
    const staging = vi
      .spyOn(OwnedStagedOutput.prototype, "assertReadyForPublication")
      .mockImplementationOnce(async function (this: OwnedStagedOutput, path) {
        await verify.call(this, path);
        controller.abort({ during: "snapshot staging" });
      });
    try {
      const result = analysisCliErrorEnvelopeSchema.parse(
        await runDirectAnalysis(
          dependencies,
          path,
          "read_bytes",
          { address: "0x1000" },
          { signal: controller.signal, snapshotPath },
        ).then(projectCliAnalysisResult),
      );
      expect(result).toMatchObject({
        code: "cancelled",
        details: { partial_observation: { operation: "read_bytes" } },
      });
      expect(result).not.toHaveProperty(
        "details.diagnostics.analysis_snapshot",
      );
      expect((await readdir(dirname(path))).toSorted()).toEqual([
        "first.hop",
        "second.hop",
      ]);
      expect(session.activeTarget()).toBeUndefined();
    } finally {
      staging.mockRestore();
    }
  });

  it("preserves a snapshot write failure over later cancellation without a publication receipt", async () => {
    const [path] = await createBinarySessionTargets();
    const controller = new AbortController();
    const profile = createAnalysisProfile(createFixtureProviderIdentity(), {
      fixture: true,
    });
    const { dependencies, session } = factories({
      profile,
      onClose: () => controller.abort({ later: true }),
    });
    const failure = new EvidenceFileError("write", "io", {
      path: join(dirname(path), "failed.json"),
    });
    const write = vi
      .spyOn(session, "writeAnalysisSnapshot")
      .mockResolvedValue(err(failure));
    try {
      const result = analysisCliErrorEnvelopeSchema.parse(
        await runDirectAnalysis(
          dependencies,
          path,
          "read_bytes",
          { address: "0x1000" },
          { signal: controller.signal, snapshotPath: failure.path },
        ).then(projectCliAnalysisResult),
      );
      expect(result.code).toBe(projectAnalysisError(failure).code);
      expect(result.details).toMatchObject({
        partial_observation: { operation: "read_bytes" },
      });
      expect(result.details).not.toHaveProperty(
        "diagnostics.analysis_snapshot",
      );
      expect(await readdir(dirname(path))).not.toContain("failed.json");
    } finally {
      write.mockRestore();
    }
  });
});

it.each([false, true])(
  "retains original cleanup diagnostics and distinct resources (final close fails: %s)",
  async (closeFails) => {
    const [path] = await createBinarySessionTargets();
    const executionError = new AnalysisTimeoutError("read_bytes", 100, {
      cleanup: {
        reason: "snapshot removal failed during execution",
        resources: ["primary-snapshot", "shared-owner"],
      },
      capturedOutput: CAPTURED_OUTPUT,
    });
    const closeError = new ProviderCleanupError(
      "fixture",
      ["fixture-provider-process", "shared-owner"],
      { reason: "process exit could not be confirmed" },
    );
    const primary = projectAnalysisError(executionError);
    const { dependencies } = factories({
      executionError,
      ...(closeFails ? { cleanupError: closeError } : {}),
    });
    const result = analysisCliErrorEnvelopeSchema.parse(
      await runDirectAnalysis(dependencies, path, "read_bytes", {
        address: "0x1000",
      }).then(projectCliAnalysisResult),
    );
    expect(result).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        ...primary.details,
        ...(closeFails
          ? {
              resources: [
                "primary-snapshot",
                "shared-owner",
                "fixture-provider-process",
              ],
              execution_failure: "provider_timeout",
              cleanup_error: projectAnalysisError(closeError),
            }
          : {}),
      },
    });
    expect(JSON.stringify(result).match(/retained observation/g)).toHaveLength(
      1,
    );
    if (!closeFails) expect(result.details).not.toHaveProperty("cleanup_error");
  },
);

describe("one-shot analysis cleanup outcomes", () => {
  const readBytes = (dependencies: DirectAnalysisDependencies, path: string) =>
    runDirectAnalysis(dependencies, path, "read_bytes", {
      address: "0x1000",
    }).then(directAnalysisOutcome);

  it.each([
    ["typed cleanup failure", "fixture-provider-process"],
    ["unexpected close rejection", "provider-client"],
  ] as const)(
    "retains completed Evidence in the CLI response to %s",
    async (kind, resource) => {
      const [path] = await createBinarySessionTargets();
      const { dependencies, session } = factories(
        kind === "typed cleanup failure"
          ? { cleanupError: createCleanupError() }
          : { thrownCleanup: new Error("unexpected close rejection") },
      );
      const outcome = await readBytes(dependencies, path);
      expect(outcome.failure?.kind).toBe("analysis");
      const result = analysisCliErrorEnvelopeSchema.parse(outcome.value);
      expect(result).toMatchObject({
        error: "Analysis failed",
        code: "cleanup_incomplete",
        details: {
          resources: [resource],
          ...(kind === "unexpected close rejection" && {
            diagnostics: {
              reason: "provider client close rejected unexpectedly",
            },
          }),
          partial_observation: {
            operation: "read_bytes",
            subject: { local_path: path },
            normalized_result: { observation: "retained result" },
            raw_result: null,
          },
        },
      });
      expect(session.activeTarget()).toBeUndefined();
    },
  );

  it("preserves primary failure diagnostics alongside an unsuccessful close", async () => {
    const [path] = await createBinarySessionTargets();
    const primaryError = createPrimaryError();
    const cleanupError = createCleanupError();
    const { dependencies } = factories({
      executionError: primaryError,
      cleanupError,
    });
    const primary = projectAnalysisError(primaryError);
    const outcome = await readBytes(dependencies, path);
    expect(outcome.failure?.kind).toBe("analysis");
    const callerError = analysisCliErrorEnvelopeSchema.parse(outcome.value);
    expect(callerError).toMatchObject({
      code: "cleanup_incomplete",
      category: primary.category,
      message: primary.message,
      remediation: {
        action: "Close the retained fixture process before retrying.",
      },
      details: {
        execution_failure: primary.code,
        captured_output: primary.details?.captured_output,
        cleanup_error: projectAnalysisError(cleanupError),
      },
    });
    expect(callerError.details).not.toHaveProperty("primary_error");
    expect(
      JSON.stringify(callerError).match(/retained observation/g),
    ).toHaveLength(1);
  });

  it("retains both unexpected execution failure and cleanup failure", async () => {
    const [path] = await createBinarySessionTargets();
    const thrownExecution = new Error("unexpected execution rejection");
    const cleanupError = createCleanupError();
    const { dependencies } = factories({ thrownExecution, cleanupError });
    await expect(readBytes(dependencies, path)).rejects.toMatchObject({
      cause: thrownExecution,
      errors: [thrownExecution, cleanupError],
    });
  });

  it.each(["typed", "unknown"] as const)(
    "keeps the primary execution failure first on session close rejection (%s)",
    async (kind) => {
      const [path] = await createBinarySessionTargets();
      const primary = new Error("unexpected execution rejection");
      const cleanup =
        kind === "typed"
          ? createCleanupError()
          : new Error("unexpected session close rejection");
      const { dependencies, session } = factories({ thrownExecution: primary });
      const close = vi.spyOn(session, "close").mockRejectedValueOnce(cleanup);
      try {
        await expect(readBytes(dependencies, path)).rejects.toMatchObject({
          cause: primary,
          errors: [
            primary,
            kind === "typed"
              ? cleanup
              : expect.objectContaining({
                  cause: cleanup,
                  cleanupIncomplete: true,
                }),
          ],
        });
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        close.mockRestore();
        await expect(session.close()).resolves.toMatchObject({ ok: true });
      }
    },
  );

  it("keeps successful evidence unchanged after confirmed cleanup", async () => {
    const [path] = await createBinarySessionTargets();
    const { dependencies, session } = factories();
    const outcome = await readBytes(dependencies, path);
    expect(parseEvidence(outcome.value)).toMatchObject({
      operation: "read_bytes",
      normalized_result: { observation: "retained result" },
    });
    expect(outcome.failure).toBeUndefined();
    expect(session.activeTarget()).toBeUndefined();
  });
});

it("retains completed Evidence after managed close cancellation in inline and requested summary delivery", async () => {
  const [path] = await createBinarySessionTargets();
  const files = (await readdir(dirname(path))).sort();
  const original = parseEvidence(
    await runProviderAnalysis(
      factories().dependencies,
      path,
      "inspect_managed_members",
      {},
    ).then(projectCliAnalysisResult),
  );
  const controller = new AbortController();
  const reason = new Error("cancel during managed close");
  const { dependencies, session } = factories({
    onClose: () => controller.abort(reason),
  });
  const analysis = await runProviderAnalysis(
    dependencies,
    path,
    "inspect_managed_members",
    {},
    undefined,
    controller.signal,
  );
  const expected = {
    error: "Analysis failed",
    ...projectAnalysisError(
      new AnalysisCancelledError("inspect_managed_members", {
        cause: reason,
        partialObservation: original,
      }),
    ),
  };
  expect(projectCliAnalysisResult(analysis)).toEqual(expected);
  expect(
    (
      await publishCliAnalysisEvidence(analysis, {
        operation: "inspect_managed_members",
        signal: controller.signal,
        detail: "summary",
        evidenceOutput: join(dirname(path), "bundle.json"),
      })
    ).value,
  ).toEqual(expected);
  expect(session.activeTarget()).toBeUndefined();
  expect((await readdir(dirname(path))).sort()).toEqual(files);
});

it("preserves a managed provider failure when cancellation arrives during close", async () => {
  const [path] = await createBinarySessionTargets();
  const controller = new AbortController();
  const reason = new Error("later cancellation");
  const failure = new AnalysisInputError("inspect_managed_members", undefined, [
    { path: ["path"], reason: "invalid_format" },
  ]);
  const { dependencies, session } = factories({
    executionError: failure,
    onClose: () => controller.abort(reason),
  });
  const result = await runProviderAnalysis(
    dependencies,
    path,
    "inspect_managed_members",
    {},
    undefined,
    controller.signal,
  ).then(projectCliAnalysisResult);
  expect(result).toEqual({
    error: "Analysis failed",
    ...projectAnalysisError(failure),
  });
  expect(
    failure.secondaryFailures.some(
      (secondary) =>
        secondary instanceof AnalysisCancelledError &&
        secondary.cause === reason,
    ),
  ).toBe(true);
  expect(session.activeTarget()).toBeUndefined();
});

describe("managed one-shot cleanup outcomes", () => {
  it("returns a managed cleanup error retaining the complete successful execution", async () => {
    const [path] = await createBinarySessionTargets();
    const cleanupError = createCleanupError();
    const { dependencies } = factories({ cleanupError });
    const result = await runManagedProviderExecution(
      dependencies,
      path,
      "inspect_managed_artifact",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "cleanup_incomplete",
      remediation: {
        action: "Close the retained fixture process before retrying.",
      },
      details: {
        resources: ["fixture-provider-process"],
        diagnostics: {
          cleanup_error: projectAnalysisError(cleanupError),
          partial_observation: {
            result: {
              operation: "inspect_managed_artifact",
              observation: "retained result",
            },
            rawResult: null,
            provider: { id: "fixture" },
          },
        },
      },
    });
  });

  it("retains the typed managed primary error when close also fails", async () => {
    const [path] = await createBinarySessionTargets();
    const primaryError = createPrimaryError();
    const cleanupError = createCleanupError();
    const { dependencies } = factories({
      executionError: primaryError,
      cleanupError,
    });
    const result = await runManagedProviderExecution(
      dependencies,
      path,
      "inspect_managed_artifact",
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.cause).toBeInstanceOf(AggregateError);
    expect(result.error.cause).toMatchObject({
      cause: primaryError,
      errors: [primaryError, cleanupError],
    });
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        captured_output: primaryError.capturedOutput,
        diagnostics: {
          primary_error:
            projectAnalysisErrorWithoutCapturedOutput(primaryError),
          cleanup_error: projectAnalysisError(cleanupError),
        },
      },
    });
    expect(projected).not.toHaveProperty(
      "details.diagnostics.primary_error.details.captured_output",
    );
    expect(
      JSON.stringify(projected).split("retained observation"),
    ).toHaveLength(2);
  });

  it("delivers managed cleanup as a failed CLI outcome", async () => {
    const [path] = await createBinarySessionTargets();
    const { dependencies } = factories({ cleanupError: createCleanupError() });
    const outcome = await runProviderAnalysis(
      dependencies,
      path,
      "inspect_managed_artifact",
      {},
    ).then(directAnalysisOutcome);
    expect(outcome.failure?.kind).toBe("analysis");
    expect(analysisCliErrorEnvelopeSchema.parse(outcome.value)).toMatchObject({
      error: "Analysis failed",
      code: "cleanup_incomplete",
    });
  });
});

const retryOutcomes = ["success", "timeout", "independent primary"] as const;
const createRetrySession = async (
  operation: "inspect_managed_members" | "read_bytes",
  mode: (typeof retryOutcomes)[number],
) => {
  const [path] = await createBinarySessionTargets();
  const resource = join(dirname(path), "retained-descriptor");
  const handle = await open(resource, "w+");
  const cleanup = new ProviderCleanupError("fixture", [resource], {
    reason: "controlled first close refusal",
  });
  let attempts = 0;
  const lease = new AnalysisCleanupLease(async () => {
    if (++attempts === 1) throw new Error("first close refused");
    await handle.close();
  }, [resource]);
  lease.bindCleanupError(cleanup);
  const primaryResource = join(dirname(path), "primary-descriptor");
  const primaryHandle =
    mode === "independent primary"
      ? await open(primaryResource, "w+")
      : undefined;
  const primary =
    mode === "success"
      ? undefined
      : new AnalysisTimeoutError(operation, 100, {
          capturedOutput: {
            stdout: "retained timeout observation",
            stderr: "",
            truncated: false,
          },
          ...(primaryHandle === undefined
            ? {}
            : {
                cleanup: {
                  reason: "independent primary cleanup",
                  resources: [primaryResource],
                },
              }),
        });
  const primaryLease =
    primaryHandle === undefined
      ? undefined
      : new AnalysisCleanupLease(
          () => primaryHandle.close(),
          [primaryResource],
        );
  if (primary !== undefined) primaryLease?.bindCleanupError(primary);
  const session = createTestBinarySession(() => ({
    execute: async (operation) =>
      operation === "health"
        ? observed(null)
        : primary === undefined
          ? observed({ retained: true })
          : err(primary),
    close: async () => {
      try {
        await lease.release();
        return ok(null);
      } catch {
        return err(cleanup);
      }
    },
  }));

  return {
    path,
    handle,
    cleanup,
    lease,
    primary,
    primaryResource,
    primaryHandle,
    primaryLease,
    session,
  };
};

describe.each(["managed", "direct"])("%s one-shot cleanup retry", (route) => {
  const operation =
    route === "managed" ? "inspect_managed_members" : "read_bytes";
  const run = (dependencies: DirectAnalysisDependencies, path: string) =>
    route === "managed"
      ? runManagedProviderExecution(
          dependencies,
          path,
          "inspect_managed_members",
        )
      : runDirectAnalysis(dependencies, path, "read_bytes", {
          address: "0x1000",
        });

  it.each([
    new AnalysisInputError("close_binary", {
      remediationAction: "Correct the output path before retrying.",
    }),
    new AnalysisTimeoutError("close_binary", 100),
  ])(
    "keeps recovery when finalization alone fails with $_tag",
    async (cleanupError) => {
      const [path] = await createBinarySessionTargets();
      const { dependencies } = factories({ cleanupError });
      const result = await run(dependencies, path);
      if (result.ok) throw new Error("Expected cleanup rejection");
      const projected = analysisCliErrorEnvelopeSchema.parse(
        projectCliAnalysisResult(result),
      );
      expect(projected).toMatchObject({
        code: "cleanup_incomplete",
        retry_class: "change_first",
        retryable: false,
      });
      expect(projectAnalysisError(result.error).retry_class).toBe(
        "change_first",
      );
    },
  );

  it.each(retryOutcomes)(
    "follows exact cleanup completion after %s",
    async (mode) => {
      const {
        path,
        handle,
        cleanup,
        lease,
        primary,
        primaryResource,
        primaryHandle,
        primaryLease,
        session,
      } = await createRetrySession(operation, mode);
      try {
        const result = await run(dependenciesFor(session), path);
        if (result.ok) throw new Error("Expected retained cleanup failure");
        expect(projectAnalysisError(result.error).code).toBe(
          "cleanup_incomplete",
        );
        if (route === "direct" && primary === undefined)
          expect(result.error.diagnostics).not.toHaveProperty(
            "partial_observation",
          );
        expect(handle.fd).toBeGreaterThanOrEqual(0);
        expect(await session.close()).toMatchObject({ ok: true });
        expect(handle.fd).toBe(-1);
        expect(cleanup.cleanupIncomplete).toBe(false);
        if (primaryLease !== undefined) {
          expect(result.error.cleanupIncomplete).toBe(true);
          expect(result.error.cleanupResources).toEqual([primaryResource]);
          const pending = analysisCliErrorEnvelopeSchema.parse(
            projectCliAnalysisResult(result),
          );
          expect(pending).toMatchObject({
            code: "cleanup_incomplete",
            details: { resources: [primaryResource] },
          });
          if (route === "direct") {
            expect(pending.details).not.toHaveProperty("cleanup_error");
            expect(pending.details).toMatchObject({
              cleanup_history: {
                cleanup_error: { code: "cleanup_incomplete" },
              },
            });
          }
          expect(primaryHandle?.fd).toBeGreaterThanOrEqual(0);
          await primaryLease.release();
        }
        expect(result.error.cleanupIncomplete).toBe(false);
        expect(result.error.cleanupResources).toEqual([]);
        const projected = analysisCliErrorEnvelopeSchema.parse(
          projectCliAnalysisResult(result),
        );
        expect(projected.code).not.toBe("cleanup_incomplete");
        expect(projected.details).not.toHaveProperty("resources");
        expect(projected.details).not.toHaveProperty("cleanup", "incomplete");
        if (primary === undefined && route === "direct") {
          expect(projected.details).toMatchObject({
            cleanup: "complete",
            cleanup_history: { cleanup_error: { code: "cleanup_incomplete" } },
            partial_observation: {
              operation: "read_bytes",
              normalized_result: { retained: true },
            },
          });
        } else if (primary === undefined)
          expect(projected).toMatchObject({
            details: {
              diagnostics: { reason: "controlled first close refusal" },
              cleanup_history: {
                cleanup_error: { code: "cleanup_incomplete" },
                partial_observation: { result: { retained: true } },
              },
            },
          });
        else
          expect(projected).toMatchObject({
            code: "provider_timeout",
            retry_class: "same_call",
            details: {
              cleanup_history: {
                cleanup_error: { code: "cleanup_incomplete" },
              },
              captured_output: { stdout: "retained timeout observation" },
            },
          });
      } finally {
        await session.close();
        await lease.release();
        await primaryLease?.release();
        await handle.close();
        await primaryHandle?.close();
      }
    },
  );

  it.each([false, true])(
    "keeps rejected cleanup without a live completion owner unknown (primary failure: %s)",
    async (primaryFailure) => {
      const [path] = await createBinarySessionTargets();
      const unowned = new AnalysisInputError("close_binary");
      const { dependencies } = factories({
        ...(primaryFailure
          ? {
              executionError: new AnalysisTimeoutError(operation, 100),
            }
          : {}),
        cleanupError: unowned,
      });
      const result = await run(dependencies, path);
      if (result.ok) throw new Error("Expected cleanup rejection");
      expect(unowned.cleanupIncomplete).toBe(false);
      expect(result.error.cleanupIncomplete).toBe(true);
      expect(projectCliAnalysisResult(result)).toMatchObject({
        code: "cleanup_incomplete",
      });
    },
  );
});
