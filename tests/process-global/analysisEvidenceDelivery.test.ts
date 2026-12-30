import { unknownTarget } from "../../src/domain/targetIdentity.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { CliOutcome, cliAnalysisFailure } from "../../src/cliLogging.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { AnalysisInputError } from "../../src/domain/analysisErrorCore.js";
import {
  publishCliAnalysisEvidence,
  publishCliEvidenceOutcome,
} from "../../src/cli/analysisEvidenceDelivery.js";
import { createEvidence } from "../../src/domain/evidence.js";
import { parseEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { ok } from "../../src/domain/result.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

vi.mock("node:v8", () => ({
  getHeapStatistics: () => ({
    total_available_size: 1,
    heap_size_limit: 1,
  }),
}));

it("keeps the original failure when a labelled result needs no delivery changes", async () => {
  const operation = "analyze_javascript_application";
  const projection = projectAnalysisError(new AnalysisInputError(operation));
  const failure = cliAnalysisFailure(
    projection,
    "JavaScript application analysis failed",
  );
  const output = await publishCliEvidenceOutcome(failure, {
    operation,
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: undefined,
  });
  expect(output.failurePayload).toBe(projection);
  expect(output.value).toEqual({
    error: "JavaScript application analysis failed",
    ...projection,
  });
});

it("keeps an unstructured command failure through Evidence delivery", async () => {
  const failure = { error: "The command did not complete" };
  const output = await publishCliEvidenceOutcome(
    new CliOutcome(failure, { kind: "command" }),
    {
      operation: "fixture",
      signal: new AbortController().signal,
      detail: "complete",
      evidenceOutput: undefined,
    },
  );
  expect(output.failure).toEqual({ kind: "command" });
  expect(output.value).toBe(failure);
});

it.each(["command", "completedReport"] as const)(
  "does not publish an incidental partial observation in a %s failure",
  async (kind) => {
    const destination = join(
      await createTestTempDirectory("rea-cli-command-"),
      "bundle.json",
    );
    const partial = createEvidence(
      unknownTarget("not-observed"),
      { id: "fixture", name: "Fixture", version: "1" },
      { operation: "fixture", parameters: {}, result: { recovered: true } },
      { immutable: true },
    );
    const failure = new CliOutcome(
      {
        ...projectAnalysisError(new AnalysisInputError("fixture")),
        details: { partial_observation: partial },
      },
      { kind },
    );
    const output = await publishCliEvidenceOutcome(failure, {
      operation: "fixture",
      signal: new AbortController().signal,
      detail: "complete",
      evidenceOutput: destination,
    });
    await expect(readFile(destination)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(output).toBe(failure);
  },
);

it("publishes CLI Evidence without re-authenticating the complete graph", async () => {
  const root = await createTestTempDirectory("rea-cli-evidence-");
  const destination = join(root, "bundle.json");
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "fixture",
      parameters: { payload_bytes: 4_000_000 },
      result: { payload: "x".repeat(4_000_000) },
    },
    { immutable: true },
  );

  const output = await publishCliAnalysisEvidence(ok(evidence), {
    operation: "fixture",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: destination,
  });

  expect(output.failure).toBeUndefined();
  expect(output.value).toMatchObject({ evidence_id: evidence.evidence_id });
  const bundle = parseEvidenceBundle(
    JSON.parse(await readFile(destination, "utf8")),
  );
  expect(bundle.records.map((record) => record.evidence_id)).toContain(
    evidence.evidence_id,
  );
});

it("keeps the writer heap check for mutable source Evidence", async () => {
  const root = await createTestTempDirectory("rea-cli-mutable-evidence-");
  const destination = join(root, "bundle.json");
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "fixture",
      parameters: { payload_bytes: 1_000 },
      result: { payload: "x".repeat(1_000) },
    },
    { immutable: true },
  );
  const source = createEvidence(
    unknownTarget("not-observed"),
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "source-fixture",
      parameters: { payload_bytes: 1_000 },
      result: { payload: "y".repeat(1_000) },
    },
  );
  const mutableSource = JSON.parse(JSON.stringify(source)) as typeof source;

  const output = await publishCliAnalysisEvidence(ok(evidence), {
    operation: "fixture",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: destination,
    sourceEvidence: [mutableSource],
  });

  expect(output.failure).toMatchObject({
    kind: "analysis",
    identity: { code: "resource_constraint" },
  });
  expect(output.value).toMatchObject({
    code: "resource_constraint",
    details: { partial_observation: { evidence_id: evidence.evidence_id } },
  });
});
