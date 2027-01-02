import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { expect, it, vi } from "vitest";

import { inspectNetTraceEvidence } from "../../../src/application/netTrace/NetTraceService.js";
import {
  AnalysisInputError,
  AnalysisResourceConstraintError,
} from "../../../src/domain/analysisErrorCore.js";
import { analysisErrorRefusal } from "../../../src/domain/analysisErrorRefusal.js";
import { netTraceSchema } from "../../../src/domain/netTrace/netTrace.js";
import { NETTRACE_BUDGETS } from "../../../src/domain/netTrace/netTraceQuery.js";
import { NetTraceCursor } from "../../../src/domain/netTrace/netTraceStream.js";
import { createTestArtifactResourceScope } from "../../fixtures/artifactResourceScope.js";
import {
  eventBlock,
  exceptionThrownPayload,
  exceptionThrownType,
  metadataBlock,
  netTrace,
  traceStream,
} from "../../fixtures/netTrace.js";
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
  expect(trace.source_coverage.payloads).toBe("not-decoded");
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

it.each([1, 8])(
  "stops decoding a trace with %i event blocks after the caller cancels",
  async (blocks) => {
    const count = 8192;
    const blockSize = count / blocks;
    const path = await saved(
      traceStream(
        Array.from({ length: blocks }, (_, block) =>
          eventBlock(
            Array.from({ length: blockSize }, (_, index) => ({
              sequence: block * blockSize + index + 1,
            })),
          ),
        ),
      ),
    );
    const controller = new AbortController();
    const original = NetTraceCursor.prototype.variable64;
    let reads = 0;
    let cancelDuringRead = false;
    const cursor = vi
      .spyOn(NetTraceCursor.prototype, "variable64")
      .mockImplementation(function (this: NetTraceCursor) {
        reads += 1;
        if (cancelDuringRead && reads === 1)
          setImmediate(() => controller.abort());
        return original.call(this);
      });
    try {
      const control = await inspectNetTraceEvidence(
        { path },
        createTestArtifactResourceScope(),
      );
      if (!control.ok) throw control.error;
      expect(
        netTraceSchema.parse(control.value.normalized_result).summary.events,
      ).toBe(count);
      const completeReads = reads;
      reads = 0;
      cancelDuringRead = true;
      const result = await inspectNetTraceEvidence(
        { path },
        createTestArtifactResourceScope(),
        { signal: controller.signal },
      );
      await nextTurn();
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThan(completeReads);
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
    } finally {
      cursor.mockRestore();
    }
  },
);

it.each(["metadata name", "exception message"])(
  "stops scanning a single long %s after the caller cancels",
  async (field) => {
    const prefix = "owned-nettrace-text-";
    const text = prefix + "x".repeat(16_384);
    const payload = exceptionThrownPayload({ message: text });
    const isException = field === "exception message";
    const bytes = isException
      ? traceStream([
          metadataBlock([exceptionThrownType]),
          eventBlock([{ sequence: 1, payload }]),
        ])
      : traceStream([metadataBlock([{ id: 1, provider: text, eventId: 1 }])]);
    const nameAt = bytes.indexOf(Buffer.from(prefix, "utf16le"));
    expect(nameAt).toBeGreaterThan(0);
    const path = await saved(bytes);
    const controller = new AbortController();
    const original = NetTraceCursor.prototype.u16;
    let nameReads = 0;
    const cursor = vi
      .spyOn(NetTraceCursor.prototype, "u16")
      .mockImplementation(function (this: NetTraceCursor) {
        if (this.at >= nameAt && this.at < nameAt + text.length * 2) {
          if (++nameReads === 1) setImmediate(() => controller.abort());
        }
        return original.call(this);
      });
    try {
      const result = await inspectNetTraceEvidence(
        {
          path,
          ...(isException
            ? { max_exception_payload_bytes: payload.length }
            : {}),
        },
        createTestArtifactResourceScope(),
        { signal: controller.signal },
      );
      await nextTurn();
      expect(nameReads).toBeGreaterThan(0);
      expect(nameReads).toBeLessThan(text.length);
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
    } finally {
      cursor.mockRestore();
    }
  },
);
