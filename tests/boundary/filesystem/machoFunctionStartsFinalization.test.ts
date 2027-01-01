import { open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import { parseEvidence } from "../../../src/domain/evidence.js";
import { arm64FunctionStartsImage } from "../../../src/native/apple/MachoFunctionStarts.fixture.js";
import { MachoFunctionStartsProvider } from "../../../src/native/apple/MachoFunctionStartsProvider.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import {
  expectRetainedDescriptor,
  withObservedOpens,
} from "../../fixtures/descriptorCloseFailure.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { callStructured } from "../../support/mcp/mcpFixture.js";
import { observeTrackedToolCall } from "../../support/mcpToolCallObserver.js";

vi.mock(import("node:fs/promises"), { spy: true });

it("cancels Mach-O function-start inspection while the retained descriptor closes", async () => {
  const path = join(
    await createTestTempDirectory("rea-macho-function-starts-cancel-"),
    "program",
  );
  await writeFile(path, arm64FunctionStartsImage());
  const { client, server, session, close } =
    await createApplicationMcpHarness();
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  const retry = phaseGate<FileHandle>();
  const handles: FileHandle[] = [];
  let denied = true;
  const openFile = vi.mocked(open);
  openFile.mockImplementation(
    withObservedOpens(real, {
      opened: (selected, handle) => {
        if (selected !== path) return;
        handles.push(handle);
        if (handles.length !== 1) return;
        const closeHandle = handle.close.bind(handle);
        handle.close = async () => {
          if (denied) throw new Error("Descriptor close deliberately denied");
          await retry.hold(handle);
          await closeHandle();
        };
      },
    }).open,
  );
  const inspect = vi.spyOn(MachoFunctionStartsProvider.prototype, "inspect");
  const request = {
    name: "inspect_macho_function_starts",
    arguments: { path },
  };
  try {
    expect(parseMcpToolError(await client.callTool(request)).error.code).toBe(
      "cleanup_incomplete",
    );
    const firstCall = inspect.mock.results[0];
    if (firstCall?.type !== "return")
      throw new Error("Expected first inspection");
    const first = await firstCall.value;
    if (first.ok) throw new Error("Expected incomplete descriptor cleanup");
    expectRetainedDescriptor(first, { path, denied, handles }, request.name);
    const descriptor = handles[0]!;
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const initialEvidence = recordIds();

    denied = false;
    const controller = new AbortController();
    const reason = new Error("cancel while waiting for the Mach-O descriptor");
    const observed = observeTrackedToolCall(server, request.name);
    try {
      const pending = settledCause(
        client.callTool(request, { signal: controller.signal }),
      );
      expect(await retry.reached(pending, reason.message)).toBe(descriptor);
      const waiting = inspect.mock.results[1];
      const signal = inspect.mock.calls[1]?.[1]?.signal;
      if (waiting?.type !== "return" || signal === undefined)
        throw new Error("Expected the waiting provider call");
      controller.abort(reason);
      await observed.cancelled(reason.message);
      expect(await pending).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      expect(signal.aborted).toBe(true);
      const result = await Promise.race([waiting.value, nextTurn()]);
      if (result === undefined)
        throw new Error("Cancellation stayed queued behind the Mach-O close");
      if (result.ok) throw new Error("Expected cancellation");
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(signal.reason);
      expect(result.error.partialObservation).toBeUndefined();
      expect(first.error.cleanupIncomplete).toBe(true);
      expect(handles).toHaveLength(1);
      expect(descriptor.fd).toBeGreaterThanOrEqual(0);
    } finally {
      controller.abort(reason);
      retry.release();
      await observed.restore();
    }
    expect(observed.replies).toEqual([]);
    expect(recordIds()).toEqual(initialEvidence);

    await expect(client.ping()).resolves.toEqual({});
    const recovered = parseEvidence(
      await callStructured(client, request.name, request.arguments),
    );
    expect(recovered.normalized_result).toMatchObject({
      coverage: { total_starts: 3, total_data_in_code: 3 },
    });
    expect(handles).toHaveLength(2);
    expect(descriptor.fd).toBe(-1);
    expect(first.error.cleanupResources).toEqual([]);
  } finally {
    denied = false;
    retry.release();
    try {
      await close();
    } finally {
      openFile.mockReset();
      inspect.mockRestore();
    }
  }
});
