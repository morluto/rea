import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  captureProcessScenarioFile,
  PROCESS_UNEXPECTED_FAILURE_REMEDIATION,
} from "../../../src/application/process/ProcessCli.js";
import { compareProcessCaptureFiles } from "../../support/cli/processComparisonCli.js";
import * as scenarioPreparation from "../../../src/application/process/ProcessScenarioPreparation.js";
import * as captureCapability from "../../../src/process/capture/ProcessCaptureCapability.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import { PROCESS_PROVIDER } from "../../../src/domain/process/processEvidenceProvider.js";
import { EMPTY_PROCESS_CAPTURE_EXAMPLE } from "../../../src/domain/process/processCaptureExample.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import { ArtifactReaderFailure } from "../../../src/resources/ArtifactReader.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { EvidenceFileError } from "../../../src/domain/evidenceErrors.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { ProviderAdapterError } from "../../../src/domain/providerAdapterError.js";
import { err, ok } from "../../../src/domain/result.js";
import { AnalysisCleanupLease } from "../../../src/resources/AnalysisCleanupLease.js";
import { ProcessCaptureError } from "../../../src/process/capture/ProcessCaptureError.js";
import * as harness from "../../../src/process/capture/ProcessHarness.js";
import * as processEvidence from "../../../src/application/process/ProcessEvidence.js";
import * as jsonFiles from "../../../src/application/JsonFiles.js";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { holdFirstFileRead } from "../../support/holdFirstFileRead.js";
import { failFileReadAfterAbort } from "../../support/failFileReadAfterAbort.js";
import { JsonInputPhysicalReadFailure } from "../../../src/application/JsonInputFile.js";

const captureOutput = async (
  ...args: Parameters<typeof captureProcessScenarioFile>
) => {
  const result = await captureProcessScenarioFile(...args);
  return result.ok ? result.value : projectAnalysisError(result.error);
};

const inputCleanupFailure = (
  result: Awaited<ReturnType<typeof captureProcessScenarioFile>>,
): unknown => {
  if (result.ok) throw new Error("Expected input cleanup to fail");
  expect(result.error).toBeInstanceOf(ProviderAdapterError);
  const output = analysisErrorProjectionSchema.parse(
    projectAnalysisError(result.error),
  );
  expect(output).toMatchObject({ details: { cleanup: "incomplete" } });
  return result.error.cause;
};

const mockDryRunHostAdmission = (): void => {
  const probe = vi
    .spyOn(captureCapability, "processCaptureHostRefusal")
    .mockReturnValue(undefined);
  onTestFinished(() => {
    probe.mockRestore();
  });
};

describe("process CLI error projection", () => {
  it("projects an unexpected capture failure canonically", async () => {
    const operation = "capture_process_scenario";
    const failure = new Error("SECRET internal failure /private/path");
    const read = vi
      .spyOn(jsonFiles, "readJsonFile")
      .mockImplementation(async () => {
        throw failure;
      });

    try {
      const projected = await captureOutput("/selected/input.json");
      expect(projected).toMatchObject({
        code: "execution_failure",
        category: "execution_failure",
        retryable: false,
        message:
          "Process command could not complete: SECRET internal failure /private/path",
        details: {
          operation,
          provider_id: PROCESS_PROVIDER.id,
          diagnostics: { phase: "process_cli" },
        },
      });
      expect(JSON.stringify(projected)).not.toContain("stack");
      const action =
        analysisErrorProjectionSchema.parse(projected).remediation.action;
      expect(action).not.toContain("SECRET");
      expect(action).not.toMatch(/\bretry\b/iu);
      expect(action).toBe(PROCESS_UNEXPECTED_FAILURE_REMEDIATION);
    } finally {
      read.mockRestore();
    }
  });
});

describe("process CLI file cancellation", () => {
  it("projects pre-aborted file reads as cancellation", async () => {
    const root = await createTestTempDirectory("rea-process-cli-cancel-");
    const controller = new AbortController();
    controller.abort();
    expect(
      await captureOutput(
        join(root, "missing-scenario.json"),
        process.env,
        controller.signal,
      ),
    ).toMatchObject({
      code: "cancelled",
      category: "cancelled",
      details: { operation: "capture_process_scenario" },
    });
  });

  it("stops a streamed scenario read after cancellation", async () => {
    const root = await createTestTempDirectory("rea-process-cli-stream-");
    const targetPath = join(root, "scenario.json");
    const contents = stream(
      JSON.stringify({ executable: process.execPath, arguments: [] }),
    );
    await writeFile(targetPath, contents);
    const reader = await holdFirstFileRead(targetPath);
    onTestFinished(reader.release);
    const controller = new AbortController();
    try {
      const pending = captureOutput(targetPath, process.env, controller.signal);
      await reader.reached(pending, "first file read");
      controller.abort();
      reader.release();
      expect(await pending).toMatchObject({
        code: "cancelled",
        category: "cancelled",
      });
      expect(reader.readCount).toBe(1);
      expect(reader.totalReadBytes).toBeLessThan(contents.length);
    } finally {
      controller.abort();
      reader.release();
      vi.restoreAllMocks();
    }
  });
});

it.each(
  [
    {
      label: "EIO",
      physical: Object.assign(new Error("physical descriptor failure"), {
        code: "EIO",
      }),
    },
    { label: "null", physical: null },
    { label: "undefined", physical: undefined },
  ].flatMap((failure) => [
    { ...failure, reader: "native" as const },
    { ...failure, reader: "streamed" as const },
  ]),
)(
  "preserves a $reader descriptor $label when cancellation arrives after the read fails",
  async ({ physical, reader }) => {
    const root = await createTestTempDirectory("rea-process-cli-late-io-");
    const path = join(root, "scenario.json");
    const input = JSON.stringify({
      executable: process.execPath,
      arguments: [],
    });
    await writeFile(path, reader === "streamed" ? stream(input) : input);
    const controller = new AbortController();
    await failFileReadAfterAbort(
      path,
      controller,
      new Error("later caller cancellation"),
      physical,
    );
    try {
      expect(
        await captureOutput(path, process.env, controller.signal),
      ).toMatchObject({
        code: "execution_failure",
        category: "execution_failure",
        retryable: false,
        details: { operation: "read", reason: "io", path },
      });
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it("keeps a physical read primary when its cause is also the abort reason", async () => {
  const root = await createTestTempDirectory(
    "rea-process-cli-identical-abort-",
  );
  const path = join(root, "scenario.json");
  await writeFile(
    path,
    JSON.stringify({ executable: process.execPath, arguments: [] }),
  );
  const controller = new AbortController();
  const physical = new JsonInputPhysicalReadFailure(
    Object.assign(new Error("descriptor EIO"), { code: "EIO" }),
  );
  await failFileReadAfterAbort(path, controller, physical, physical);
  try {
    expect(
      await captureOutput(path, process.env, controller.signal),
    ).toMatchObject({
      code: "execution_failure",
      category: "execution_failure",
      details: { operation: "read", reason: "io", path },
    });
  } finally {
    vi.restoreAllMocks();
  }
});

const inputFileIssue = (fileReason: string) => ({
  path: ["input_file"],
  reason: "invalid_value",
  observed: { file_reason: fileReason },
});

describe("process CLI input diagnostics", () => {
  it("keeps physical file I/O failures in the execution-error projection", async () => {
    const path = "/selected/scenario.json";
    const ioFailure = new EvidenceFileError("read", "io", {
      cause: Object.assign(new Error("disk I/O failed"), { code: "EIO" }),
      path,
    });
    const read = vi
      .spyOn(jsonFiles, "readJsonFile")
      .mockResolvedValue(err(ioFailure));

    try {
      const result = await captureOutput(path);
      expect(result).toMatchObject({
        code: "execution_failure",
        category: "execution_failure",
        retryable: false,
        details: { operation: "read", reason: "io", path },
      });
      expect(analysisErrorProjectionSchema.safeParse(result).success).toBe(
        true,
      );
    } finally {
      read.mockRestore();
    }
  });

  it("projects missing, malformed JSON, and invalid scenario files", async () => {
    const root = await createTestTempDirectory("rea-process-cli-diagnostics-");
    const malformed = join(root, "malformed.json");
    const invalid = join(root, "invalid.json");
    const invalidUtf8 = join(root, "invalid-utf8.json");
    await writeFile(malformed, "not-json");
    await writeFile(invalid, "{}");
    await writeFile(
      invalidUtf8,
      Buffer.concat([
        Buffer.from('{"executable":"'),
        Buffer.from([0xff]),
        Buffer.from('"}'),
      ]),
    );

    const missing = await captureOutput(join(root, "missing.json"));
    expect(missing).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      recovery: {
        kind: "inspect_input_contract",
        operation: "capture_process_scenario",
      },
      details: {
        issues: [
          {
            path: ["input_file"],
            reason: "invalid_value",
            observed: { file_reason: "missing" },
            message: expect.stringContaining(
              `${join(root, "missing.json")} (ENOENT`,
            ),
          },
        ],
      },
    });
    expect(analysisErrorProjectionSchema.safeParse(missing).success).toBe(true);

    const invalidJson = await captureOutput(malformed);
    expect(invalidJson).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringContaining(malformed),
      retryable: false,
      recovery: {
        kind: "inspect_input_contract",
        operation: "capture_process_scenario",
      },
      details: {
        issues: [inputFileIssue("invalid-json")],
      },
    });
    expect(analysisErrorProjectionSchema.safeParse(invalidJson).success).toBe(
      true,
    );

    const invalidUtf8Json = await captureOutput(invalidUtf8);
    expect(invalidUtf8Json).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      retryable: false,
      message: expect.stringContaining(invalidUtf8),
      details: {
        issues: [inputFileIssue("invalid-json")],
      },
    });
    expect(
      analysisErrorProjectionSchema.safeParse(invalidUtf8Json).success,
    ).toBe(true);

    expect(await captureOutput(invalid)).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringMatching(/input.*invalid/iu),
      retryable: false,
      recovery: {
        kind: "inspect_input_contract",
        operation: "capture_process_scenario",
      },
      details: expect.objectContaining({
        operation: "capture_process_scenario",
        issues: expect.arrayContaining([
          expect.objectContaining({ path: ["executable"] }),
        ]),
      }),
    });
  });
});

describe("process CLI final cleanup cancellation", () => {
  it.each([
    { kind: "plan", cancel: false },
    { kind: "plan", cancel: true },
    { kind: "invalid-scenario", cancel: true },
  ] as const)(
    "preserves the $kind outcome through final input cleanup (cancelled: $cancel)",
    async ({ kind, cancel }) => {
      if (kind === "plan") mockDryRunHostAdmission();
      const root = await createTestTempDirectory(
        "rea-process-cli-final-close-",
      );
      const path = join(root, "input.json");
      await writeFile(
        path,
        JSON.stringify(
          kind === "plan"
            ? {
                executable: process.execPath,
                working_directory: root,
                dry_run: true,
              }
            : {},
        ),
      );
      const controller = new AbortController();
      const reason = { phase: "final-input-close" };
      const realClose = ArtifactResourceScope.prototype.close;
      const close = vi
        .spyOn(ArtifactResourceScope.prototype, "close")
        .mockImplementation(async function (this: ArtifactResourceScope) {
          await realClose.call(this);
          if (cancel) controller.abort(reason);
        });
      try {
        const result = await captureOutput(
          path,
          process.env,
          controller.signal,
        );
        expect(controller.signal.aborted).toBe(cancel);
        if (!cancel) {
          expect(result).toMatchObject({
            operation: "capture_process_scenario",
          });
          return;
        }
        expect(controller.signal.reason).toBe(reason);
        expect(result).toMatchObject({
          code: kind === "invalid-scenario" ? "invalid_request" : "cancelled",
        });
        if (kind !== "invalid-scenario")
          expect(result).toMatchObject({
            details: {
              partial_observation: {
                operation: "capture_process_scenario",
                predicate_type: "rea.process-scenario-plan",
              },
            },
          });
      } finally {
        close.mockRestore();
      }
    },
  );
});

describe("process CLI file cleanup", () => {
  it("retries a transient input close refusal before validating the scenario", async () => {
    const root = await createTestTempDirectory(
      "rea-process-cli-cleanup-retry-",
    );
    const path = join(root, "scenario.json");
    await writeFile(path, "{}");
    let owner: OwnedFileHandle | undefined;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementationOnce(async function (this: OwnedFileHandle) {
        owner = this;
        throw new Error("transient close refusal");
      });
    try {
      expect(await captureOutput(path)).toMatchObject({
        code: "invalid_request",
      });
      expect(close).toHaveBeenCalledTimes(2);
      expect(owner?.handle.fd).toBe(-1);
    } finally {
      close.mockRestore();
      await owner?.close();
    }
  });

  it.each([false, true])(
    "preserves the open-file owner when capture close fails (cancelled: %s)",
    async (cancelDuringClose) => {
      const root = await createTestTempDirectory("rea-process-cli-cleanup-");
      const path = join(root, "scenario.json");
      await writeFile(path, JSON.stringify({ executable: process.execPath }));
      const controller = new AbortController();
      const cleanupCause = new Error("injected file close failure");
      let owner: OwnedFileHandle | undefined;
      const close = vi
        .spyOn(OwnedFileHandle.prototype, "close")
        .mockImplementation(async function (this: OwnedFileHandle) {
          owner = this;
          if (cancelDuringClose) controller.abort();
          throw cleanupCause;
        });
      let failure: unknown;
      try {
        const signal = cancelDuringClose ? controller.signal : undefined;
        failure = inputCleanupFailure(
          await captureProcessScenarioFile(path, process.env, signal),
        );
        expect(failure).toBeInstanceOf(ArtifactReaderFailure);
        if (!(failure instanceof ArtifactReaderFailure))
          throw new Error("Expected the retained file handle owner");
        expect(failure.cleanup).toMatchObject({
          reason: expect.stringContaining(cleanupCause.message),
          resources: [path],
        });
        expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
        expect(failure.cleanupLeases).toHaveLength(1);
        expect(close.mock.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        close.mockRestore();
        if (failure instanceof ArtifactReaderFailure)
          for (const lease of failure.cleanupLeases ?? [])
            await lease.release();
        else await owner?.close();
        expect(owner?.handle.fd).toBe(-1);
      }
    },
  );
});

it("reports a comparison capture whose file close fails as incomplete cleanup", async () => {
  const root = await createTestTempDirectory("rea-process-cli-compare-close-");
  const path = join(root, "capture.json");
  await writeFile(path, JSON.stringify(processCaptureEvidence()));
  let owner: OwnedFileHandle | undefined;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      owner = this;
      throw new Error("injected file close failure");
    });
  try {
    expect(await compareProcessCaptureFiles(path, path)).toMatchObject({
      code: "cleanup_incomplete",
      input_path: path,
      details: {
        operation: "compare_process_captures",
        cleanup: "incomplete",
        resources: [path],
        diagnostics: { reason: "injected file close failure" },
      },
    });
    expect(owner?.handle.fd).toBeGreaterThanOrEqual(0);
  } finally {
    close.mockRestore();
    await owner?.close();
  }
  expect(owner?.handle.fd).toBe(-1);
});

it("retries a transient comparison capture close refusal through its owner", async () => {
  const root = await createTestTempDirectory("rea-process-cli-compare-retry-");
  const path = join(root, "capture.json");
  await writeFile(path, JSON.stringify(processCaptureEvidence()));
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async () => {
      throw new Error("transient close refusal");
    });
  try {
    expect(await compareProcessCaptureFiles(path, path)).toMatchObject({
      operation: "compare_process_captures",
    });
    expect(close).toHaveBeenCalledTimes(3);
  } finally {
    close.mockRestore();
  }
});

it("keeps a malformed capture's input issue beside its incomplete cleanup", async () => {
  const root = await createTestTempDirectory(
    "rea-process-cli-compare-primary-",
  );
  const path = join(root, "capture.json");
  await writeFile(path, "{not json");
  let owner: OwnedFileHandle | undefined;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      owner = this;
      throw new Error("injected file close failure");
    });
  try {
    const result = await compareProcessCaptureFiles(path, path);
    expect(result).toMatchObject({
      code: "cleanup_incomplete",
      input_path: path,
      details: { cleanup: "incomplete", resources: [path] },
    });
    expect(JSON.stringify(result)).toContain("invalid_format");
  } finally {
    close.mockRestore();
    await owner?.close();
  }
});

describe("process CLI UTF-8 input diagnostics", () => {
  it("names a leading byte-order mark instead of quoting it as a token", async () => {
    const path = join(
      await createTestTempDirectory("rea-process-cli-diagnostics-"),
      "scenario.json",
    );
    await writeFile(path, '\uFEFF{"executable":"/bin/echo"}');
    const result = await captureOutput(path);
    expect(result).toMatchObject({
      code: "invalid_request",
      category: "invalid_input",
      message: expect.stringMatching(
        /byte-order mark.*UTF-8 without a byte-order mark/iu,
      ),
      details: { issues: [{ path: ["input_file"], reason: "invalid_value" }] },
    });
    expect(result).toMatchObject({ message: expect.stringContaining(path) });
  });
});

const processCaptureEvidence = () =>
  createEvidence(unknownTarget("not-observed"), PROCESS_PROVIDER, {
    predicateType: "rea.process-capture",
    operation: "capture_process_scenario",
    parameters: {},
    result: EMPTY_PROCESS_CAPTURE_EXAMPLE,
    confidence: "observed",
    authority: "controlled-replay",
    environment: {
      id: "fixture",
      platform: "fixture",
      architecture: "fixture",
      isolation: "process",
    },
  });

const stream = (json: string) => " ".repeat(8 * 1024 * 1024) + json;

const heldScenario = async (
  scenario: { readonly dry_run: boolean; readonly working_directory?: string },
  onClose?: () => void,
) => {
  const root = await createTestTempDirectory("rea-process-cli-owners-");
  const path = join(root, "scenario.json");
  await writeFile(
    path,
    JSON.stringify({
      executable: process.execPath,
      ...scenario,
      working_directory: join(root, scenario.working_directory ?? "."),
    }),
  );
  const owner = new OwnedFileHandle(await open(path, "r"));
  const closeFile = OwnedFileHandle.prototype.close;
  const fileClose = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (this === owner) onClose?.();
      return closeFile.call(this);
    });
  const closeScope = ArtifactResourceScope.prototype.close;
  const scopeClose = vi
    .spyOn(ArtifactResourceScope.prototype, "close")
    .mockImplementationOnce(async function (this: ArtifactResourceScope) {
      this.retain({ kind: "file-handle", resource: path, handle: owner });
      await closeScope.call(this);
    });
  onTestFinished(async () => {
    scopeClose.mockRestore();
    fileClose.mockRestore();
    await owner.close();
    expect(owner.handle.fd).toBe(-1);
  });
  return { path, owner, allowClose: () => fileClose.mockRestore() };
};

const descriptorRetained = (): never => {
  throw new Error("descriptor retained");
};

const retainedFailure = async (
  ...args: Parameters<typeof captureProcessScenarioFile>
): Promise<ArtifactReaderFailure> => {
  const failure = inputCleanupFailure(
    await captureProcessScenarioFile(...args),
  );
  if (!(failure instanceof ArtifactReaderFailure))
    throw new Error("Expected retained input cleanup failure");
  return failure;
};

const releaseLeases = async (failure: ArtifactReaderFailure) => {
  for (const lease of failure.cleanupLeases ?? []) await lease.release();
};

const observePlanFailure = () => {
  const prepare = scenarioPreparation.prepareProcessScenarioPlan;
  const observed: { error?: AnalysisError } = {};
  const preparing = vi
    .spyOn(scenarioPreparation, "prepareProcessScenarioPlan")
    .mockImplementation(async (...args) => {
      const result = await prepare(...args);
      if (!result.ok) observed.error = result.error;
      return result;
    });
  onTestFinished(() => preparing.mockRestore());
  return observed;
};

const refusingLease = (resource: string) => {
  let refusing = true;
  const lease = new AnalysisCleanupLease(async () => {
    if (refusing) throw new Error(`${resource} cleanup failed`);
  }, [resource]);
  const allowRelease = () => {
    refusing = false;
  };
  return { lease, allowRelease };
};

const captureRetaining = (
  lease: AnalysisCleanupLease,
  result: Awaited<ReturnType<typeof harness.captureProcessScenario>>,
  allowRelease?: () => void,
) => {
  const capturing = vi
    .spyOn(harness, "captureProcessScenario")
    .mockImplementation(async (...args) => {
      const scope = args[7];
      if (!scope) throw new Error("missing process scope");
      scope.retain(lease);
      return result;
    });
  onTestFinished(async () => {
    capturing.mockRestore();
    allowRelease?.();
    await lease.release();
  });
};

const reachableCauses = (failure: unknown): ReadonlySet<unknown> => {
  const seen = new Set<unknown>();
  const pending: unknown[] = [failure];
  while (pending.length > 0) {
    const value = pending.pop();
    if (seen.has(value)) continue;
    seen.add(value);
    if (value instanceof Error) pending.push(value.cause);
    if (value instanceof AggregateError) pending.push(...value.errors);
    if (value instanceof AnalysisError)
      pending.push(...value.secondaryFailures);
  }
  return seen;
};

it("closes the input before returning a typed plan failure", async () => {
  mockDryRunHostAdmission();
  const { path, owner } = await heldScenario({
    dry_run: true,
    working_directory: "missing",
  });
  const plan = observePlanFailure();
  const result = await captureProcessScenarioFile(path);
  if (result.ok) throw new Error("Expected an input refusal");
  expect(plan.error).toMatchObject({ _tag: "AnalysisInputError" });
  expect(result.error).toBe(plan.error);
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["working_directory"] }] },
  });
  expect(owner.handle.fd).toBe(-1);
});

it.each([
  { outcome: "a plan failure", working_directory: "missing", cancel: false },
  { outcome: "a plan failure", working_directory: "missing", cancel: true },
  { outcome: "a finished plan", working_directory: ".", cancel: true },
])(
  "retains $outcome while the final input close fails (cancelled: $cancel)",
  async ({ working_directory, cancel }) => {
    mockDryRunHostAdmission();
    const controller = new AbortController();
    const reason = { caller: "stop during failed input cleanup" };
    const { path, owner, allowClose } = await heldScenario(
      { dry_run: true, working_directory },
      () => {
        if (cancel) controller.abort(reason);
        descriptorRetained();
      },
    );
    const plan = observePlanFailure();
    const failure = await retainedFailure(path, process.env, controller.signal);
    const causes = reachableCauses(failure);
    expect(causes.has(reason)).toBe(cancel);
    if (working_directory === "missing") {
      expect(plan.error).toMatchObject({ _tag: "AnalysisInputError" });
      expect(causes.has(plan.error)).toBe(true);
    } else
      expect(failure.partialObservation).toMatchObject({
        operation: "capture_process_scenario",
        predicate_type: "rea.process-scenario-plan",
      });
    expect(failure.cleanupLeases).toHaveLength(1);
    expect(owner.handle.fd).toBeGreaterThanOrEqual(0);
    allowClose();
    await releaseLeases(failure);
    expect(owner.handle.fd).toBe(-1);
  },
);

it("retains both prior process and input cleanup authority", async () => {
  const { path } = await heldScenario({ dry_run: true }, descriptorRetained);
  const processLease = new AnalysisCleanupLease(async () => {}, [
    "owned process",
  ]);
  const primary = new ProcessCaptureError("process cleanup incomplete", {
    reason: "cleanup_incomplete",
    cleanup: { reason: "process alive", resources: ["owned process"] },
  });
  processLease.bindCleanupError(primary);
  const preparing = vi
    .spyOn(scenarioPreparation, "prepareProcessScenarioPlan")
    .mockResolvedValue(err(primary));
  onTestFinished(async () => {
    preparing.mockRestore();
    await processLease.release();
  });
  const failure = await retainedFailure(path);
  expect(failure.cleanup?.resources).toContain("owned process");
  expect(failure.cleanupLeases).toBeUndefined();
});

it("retains prior error and late cancellation with successful cleanup", async () => {
  mockDryRunHostAdmission();
  const controller = new AbortController();
  const reason = { caller: "stop during final cleanup" };
  const { path } = await heldScenario(
    { dry_run: true, working_directory: "missing" },
    () => controller.abort(reason),
  );
  const plan = observePlanFailure();
  const result = await captureOutput(path, process.env, controller.signal);
  expect(result).toMatchObject({ code: "invalid_request" });
  expect(plan.error?.secondaryFailures).toContainEqual(
    expect.objectContaining({ _tag: "AnalysisCancelledError", cause: reason }),
  );
});

it("retains independent process and input owners after mixed cleanup failure", async () => {
  const { path, owner, allowClose } = await heldScenario(
    { dry_run: false },
    descriptorRetained,
  );
  const { lease: processLease, allowRelease } = refusingLease("owned process");
  captureRetaining(
    processLease,
    err(new ProcessCaptureError("refused")),
    allowRelease,
  );
  const failure = await retainedFailure(path);
  allowRelease();
  expect(failure.cleanup?.resources).toEqual(
    expect.arrayContaining(["owned process", path]),
  );
  expect(failure.cleanupLeases).toHaveLength(2);
  allowClose();
  await releaseLeases(failure);
  expect(processLease.released).toBe(true);
  expect(owner.handle.fd).toBe(-1);
});

const emptyCapture = ok(EMPTY_PROCESS_CAPTURE_EXAMPLE as never);

it.each([
  {
    outcome: "completed",
    captured: emptyCapture,
    reported: { predicate_type: "rea.process-capture" },
  },
  {
    outcome: "failed",
    captured: err(new ProcessCaptureError("capture refused")),
    reported: { message: "capture refused" },
  },
])(
  "retries transient process cleanup after $outcome capture",
  async ({ captured, reported }) => {
    const { path } = await heldScenario({ dry_run: false });
    let attempts = 0;
    const processLease = new AnalysisCleanupLease(async () => {
      if (++attempts === 1) throw new Error("transient process cleanup");
    }, ["owned process"]);
    captureRetaining(processLease, captured);
    expect(await captureOutput(path)).toMatchObject(reported);
    expect(attempts).toBe(2);
    expect(processLease.released).toBe(true);
  },
);

it("closes the actual process owner when capture Evidence assembly throws", async () => {
  const { path } = await heldScenario({ dry_run: false });
  let closes = 0;
  const processLease = new AnalysisCleanupLease(async () => {
    closes += 1;
  }, ["owned process"]);
  captureRetaining(processLease, emptyCapture);
  const projecting = vi
    .spyOn(processEvidence, "createProcessCaptureEvidence")
    .mockImplementation(() => {
      throw new Error("Evidence assembly failed");
    });
  onTestFinished(() => projecting.mockRestore());
  expect(await captureOutput(path)).toMatchObject({
    code: "execution_failure",
    message: expect.stringContaining("Evidence assembly failed"),
  });
  expect(closes).toBe(1);
  expect(processLease.released).toBe(true);
});

it("keeps unknown primary cleanup coverage when late cancellation wraps mixed owners", async () => {
  const controller = new AbortController();
  const { path, owner, allowClose } = await heldScenario(
    { dry_run: false },
    () => {
      controller.abort({ caller: "late cancellation" });
      descriptorRetained();
    },
  );
  const { lease: scopeLease, allowRelease } = refusingLease("other process");
  const priorLease = new AnalysisCleanupLease(async () => {}, [
    "prior process",
  ]);
  const primary = new ProcessCaptureError("capture refused", {
    reason: "cleanup_incomplete",
    cleanup: { reason: "prior pending", resources: ["prior process"] },
  });
  priorLease.bindCleanupError(primary);
  captureRetaining(scopeLease, err(primary), allowRelease);
  onTestFinished(() => priorLease.release());
  const failure = await retainedFailure(path, process.env, controller.signal);
  allowRelease();
  expect(controller.signal.aborted).toBe(true);
  expect(failure.cleanup?.resources).toContain("prior process");
  expect(failure.cleanupLeases).toBeUndefined();
  expect(failure.cause).toBeInstanceOf(AggregateError);
  const local = (failure.cause as AggregateError).errors.find(
    (error) =>
      error instanceof ArtifactReaderFailure &&
      error.cleanupLeases?.length === 2,
  );
  expect(local).toBeInstanceOf(ArtifactReaderFailure);
  allowClose();
  await releaseLeases(local as ArtifactReaderFailure);
  expect(scopeLease.released).toBe(true);
  expect(owner.handle.fd).toBe(-1);
  expect(primary.cleanupIncomplete).toBe(true);
});
