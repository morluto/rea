import { directAnalysisDependencies } from "../fixtures/directAnalysisDependencies.js";
import { projectCliAnalysisResult } from "../../src/cli/projectCliAnalysisResult.js";
import { unknownTarget } from "../../src/domain/targetIdentity.js";
import { expect, it, vi } from "vitest";
import { writeFile } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import {
  createBinarySessionTargets,
  createTestProviderRouter,
} from "../fixtures/binarySession.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { BinarySession } from "../../src/application/binary/BinarySession.js";
import { InvestigationRecords } from "../../src/application/investigation/InvestigationRecords.js";
import {
  runDirectAnalysis,
  runProviderAnalysis,
} from "../../src/application/DirectAnalysis.js";
import { createAnalysisExecution } from "../../src/ports/AnalysisProvider.js";
import { createAnalysisExecutionEvidence } from "../../src/domain/analysisObservation.js";
import { createEvidence, type Evidence } from "../../src/domain/evidence.js";
import { err, ok } from "../../src/domain/result.js";
import { ProviderCleanupError } from "../../src/domain/providerCleanupError.js";
import { primaryAnalysisError } from "../../src/domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "../../src/domain/analysisErrorCore.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };

const RETAINED_OWNER = {
  resources: ["fixture-owner"],
  cleanup: "incomplete",
  execution_failure: "resource_constraint",
};

const dosTarget = async (): Promise<string> => {
  const path = join(
    await createTestTempDirectory("rea-source-publication-"),
    "fixture.com",
  );
  await writeFile(path, Buffer.from([0xb8, 0, 0x4c, 0xcd, 0x21]));
  return path;
};

const publishing = (
  source: Evidence,
  calls: Readonly<Record<string, unknown>>[] = [],
) =>
  createTestProviderRouter(() => ({
    execute: async (operation, parameters) => {
      if (operation === "health")
        return ok(createAnalysisExecution(null, provider, {}));
      calls.push(parameters);
      return ok(
        createAnalysisExecution("completed", provider, {
          sourceEvidence: [source],
        }),
      );
    },
    close: async () => ok(null),
  }));

it.each(["inspect_macho", "inspect_managed_members"] as const)(
  "recovers %s Evidence and caller input identity after source admission fails",
  async (tool) => {
    const [target] = await createBinarySessionTargets();
    const path = `${dirname(target)}/./${basename(target)}`;
    const source = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "health",
      parameters: {},
      result: "large".repeat(20000),
    });
    const calls: Readonly<Record<string, unknown>>[] = [];
    const run = async (maximumRepresentationBytes: number) => {
      const session = new BinarySession(
        publishing(source, calls),
        new InvestigationRecords({ maximumRepresentationBytes }),
      );
      const dependencies = directAnalysisDependencies(() => session);
      return runProviderAnalysis(dependencies, path, tool, {});
    };
    const success = await run(500000);
    if (!success.ok) throw new Error(JSON.stringify(success.error));
    const refused = await run(20000);
    if (refused.ok) throw new Error("Expected source admission failure");
    expect(projectCliAnalysisResult(refused)).toMatchObject({
      details: {
        completed_observation: {
          evidence: {
            evidence_id: success.value.evidence_id,
            parameters: { input_path: path },
            caller_input_path: path,
          },
        },
      },
    });
    expect(calls).toEqual([{}, {}]);
  },
);

it("keeps caller spelling on a raw observation when a source ID is malformed", async () => {
  const base = createEvidence(unknownTarget("not-observed"), provider, {
    operation: "health",
    parameters: {},
    result: "source",
  });
  const source = { ...base, evidence_id: "invalid" };
  const target = await dosTarget();
  const path = `${dirname(target)}/./${basename(target)}`;
  const session = new BinarySession(publishing(source));
  const dependencies = directAnalysisDependencies(() => session);
  const result = await runDirectAnalysis(
    dependencies,
    path,
    "read_bytes",
    { address: "0x100", length: 4 },
    { loadSelection: { format: "dos-com" } },
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected source failure");
  expect(projectCliAnalysisResult(result)).toMatchObject({
    code: "evidence_integrity_mismatch",
    details: {
      completed_observation: {
        kind: "unretained-observation",
        source_closure: "not-established",
        observation: {
          operation: "read_bytes",
          result: "completed",
          caller_input_path: path,
        },
      },
    },
  });
});

it.each([
  "ordinary close",
  "cancelled close",
  "cancelled close with retained resources",
] as const)("delivers the completed record inline after %s", async (finish) => {
  const cancelled = finish !== "ordinary close";
  const closeFails = finish === "cancelled close with retained resources";
  const source = createEvidence(
    unknownTarget("not-observed"),
    provider,
    { operation: "health", parameters: {}, result: "large".repeat(20000) },
    { immutable: true },
  );
  const path = await dosTarget();
  const session = new BinarySession(
    publishing(source),
    new InvestigationRecords({ maximumRepresentationBytes: 20000 }),
  );
  const opened = await session.open(path, {
    loadSelection: { format: "dos-com" },
  });
  if (!opened.ok) throw opened.error;
  const args = { address: "0x100", length: 4 };
  const primary = createAnalysisExecutionEvidence(
    "read_bytes",
    args,
    {
      ...createAnalysisExecution("completed", provider, {
        sourceEvidence: [source],
      }),
      subject: opened.value,
    },
    "observed",
  );
  expect(session.recordEvidence(primary).ok).toBe(true);
  const dependencies = directAnalysisDependencies(() => session);
  const controller = new AbortController();
  const reason = { during: "final close" };
  const recordEvidence = vi.spyOn(session, "recordEvidence");
  const nativeClose = session.close.bind(session);
  const close = vi.spyOn(session, "close").mockImplementationOnce(async () => {
    if (cancelled) controller.abort(reason);
    return closeFails
      ? err(new ProviderCleanupError("fixture", ["fixture-owner"], {}))
      : nativeClose();
  });
  try {
    const result = await runDirectAnalysis(
      dependencies,
      path,
      "read_bytes",
      args,
      {
        loadSelection: { format: "dos-com" },
        signal: controller.signal,
      },
    );
    if (result.ok) throw new Error("Expected source failure");
    const document = projectCliAnalysisResult(result);
    expect(document).toMatchObject({
      code: closeFails ? "cleanup_incomplete" : "resource_constraint",
      details: {
        partial_observation: {
          kind: "unretained-evidence",
          evidence: { evidence_id: source.evidence_id },
        },
        completed_observation: {
          kind: "inline-evidence",
          retention: "one-shot-session",
          source_closure: "not-established",
          evidence: {
            evidence_id: primary.evidence_id,
            caller_input_path: path,
            normalized_result: "completed",
          },
        },
        ...(closeFails ? RETAINED_OWNER : {}),
      },
    });
    const sourceFailure = recordEvidence.mock.results
      .map(({ value }) => value)
      .find((value) => value !== undefined && !value.ok);
    if (sourceFailure === undefined)
      throw new Error("Expected a source recording failure");
    expect(
      primaryAnalysisError(sourceFailure.error).secondaryFailures.some(
        (failure) =>
          failure instanceof AnalysisCancelledError && failure.cause === reason,
      ),
    ).toBe(cancelled);
    if (cancelled)
      expect(document).toMatchObject({
        details: {
          secondary_failures: [expect.objectContaining({ code: "cancelled" })],
        },
      });
    else expect(document).not.toHaveProperty("details.secondary_failures");
    expect(session.activeTarget() !== undefined).toBe(closeFails);
  } finally {
    close.mockRestore();
    const closed = await nativeClose();
    if (!closed.ok) throw closed.error;
    expect(session.activeTarget()).toBeUndefined();
  }
});

it.each([false, true])(
  "preserves admission omission during final-close cancellation (close fails: %s)",
  async (closeFails) => {
    const source = createEvidence(
      unknownTarget("not-observed"),
      provider,
      { operation: "health", parameters: {}, result: "history" },
      { immutable: true },
    );
    const path = await dosTarget();
    const records = new InvestigationRecords({
      maximumRepresentationBytes: 1000000,
      availableAuthenticationBytes: () => 0,
    });
    const session = new BinarySession(
      createTestProviderRouter(() => ({
        execute: async () =>
          ok(
            createAnalysisExecution("completed", provider, {
              sourceEvidence: [source],
            }),
          ),
        close: async () => ok(null),
      })),
      records,
    );
    const dependencies = directAnalysisDependencies(() => session);
    const controller = new AbortController();
    const originalClose = session.close.bind(session);
    const close = vi
      .spyOn(session, "close")
      .mockImplementationOnce(async () => {
        controller.abort({ during: "final close" });
        return closeFails
          ? err(new ProviderCleanupError("fixture", ["fixture-owner"], {}))
          : originalClose();
      });
    try {
      const result = await runDirectAnalysis(
        dependencies,
        path,
        "procedure_pseudo_code",
        { procedure: "0x100" },
        { loadSelection: { format: "dos-com" }, signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("Expected admission failure");
      expect(projectCliAnalysisResult(result)).toMatchObject({
        code: closeFails ? "cleanup_incomplete" : "resource_constraint",
        details: {
          completed_observation_omitted: {
            reason: "insufficient-authentication-headroom",
            source_closure: "not-established",
          },
          secondary_failures: [expect.objectContaining({ code: "cancelled" })],
          ...(closeFails ? RETAINED_OWNER : {}),
        },
      });
      expect(records.statistics().evidenceRecords).toBe(1);
      expect(session.activeTarget() !== undefined).toBe(closeFails);
    } finally {
      close.mockRestore();
      const closed = await originalClose();
      if (!closed.ok) throw closed.error;
    }
  },
);
