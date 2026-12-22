import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { inspectNetTraceEvidence } from "../../../src/application/netTrace/NetTraceService.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorRefusal } from "../../../src/domain/analysisErrorRefusal.js";
import { netTraceSchema } from "../../../src/domain/netTrace/netTrace.js";
import { NETTRACE_BUDGETS } from "../../../src/domain/netTrace/netTraceQuery.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import { netTrace } from "../../fixtures/netTrace.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const saved = async (bytes: Buffer) => {
  const path = join(
    await createTestTempDirectory("rea-nettrace-"),
    "app.nettrace",
  );
  await writeFile(path, bytes);
  return path;
};

it("records the source digest and only the parameters the caller chose", async () => {
  const bytes = netTrace(2);
  const path = await saved(bytes);
  const result = await inspectNetTraceEvidence(
    { path },
    createTestArtifactResourceScope(),
  );
  if (!result.ok) throw result.error;
  const trace = netTraceSchema.parse(result.value.normalized_result);
  expect(trace.artifact).toEqual({
    path,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  });
  expect(trace.summary.events).toBe(2);
  expect(result.value.parameters).toEqual({ path });
});

it("names the missing path", async () => {
  const path = join(await createTestTempDirectory("rea-nettrace-"), "absent");
  const result = await inspectNetTraceEvidence(
    { path },
    createTestArtifactResourceScope(),
  );
  if (result.ok || !(result.error instanceof AnalysisInputError))
    throw new Error("Expected input refusal");
  expect(result.error.issues[0]?.message).toContain(path);
});

it("names the adjustable file budget and the size the trace needs", async () => {
  const bytes = netTrace(1);
  const result = await inspectNetTraceEvidence(
    { path: await saved(bytes), max_file_bytes: 4 },
    createTestArtifactResourceScope(),
  );
  if (result.ok || !(result.error instanceof AnalysisResourceConstraintError))
    throw new Error("Expected a resource-constraint refusal");
  expect(analysisErrorRefusal(result.error)).toMatchObject({
    kind: "adjustable_budget",
    operation: "inspect_nettrace",
    budget: {
      parameter: "max_file_bytes",
      effective_value: 4,
      required_value: bytes.length,
    },
  });
});

it("reports a fixed ceiling when the trace exceeds every valid budget", async () => {
  const path = await saved(Buffer.alloc(0));
  const { maximum } = NETTRACE_BUDGETS.max_file_bytes;
  const file = await open(path, "w");
  try {
    await file.truncate(maximum + 1);
  } finally {
    await file.close();
  }
  const result = await inspectNetTraceEvidence(
    { path },
    createTestArtifactResourceScope(),
  );
  if (result.ok) throw new Error("Expected size refusal");
  expect(analysisErrorRefusal(result.error)).toMatchObject({
    kind: "fixed_ceiling",
    ceiling: { kind: "input", limit: maximum },
  });
});

it("returns no Evidence when cancelled before or during the read", async () => {
  const path = await saved(netTrace(1));
  const before = new AbortController();
  before.abort();
  const during = new AbortController();
  const pending = inspectNetTraceEvidence(
    { path },
    createTestArtifactResourceScope(),
    { signal: during.signal },
  );
  during.abort();
  for (const result of [
    await inspectNetTraceEvidence({ path }, createTestArtifactResourceScope(), {
      signal: before.signal,
    }),
    await pending,
  ]) {
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
  }
});
