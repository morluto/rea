import { writeFile } from "node:fs/promises";
import { setImmediate as nextTurn } from "node:timers/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createAppleIpsService } from "../../../src/composition/binaryDiagnostics/appleIps.js";
import { OwnedFileHandle } from "../../../src/filesystem/OwnedFileHandle.js";
import * as stableArtifact from "../../../src/resources/readStableArtifact.js";
import {
  appleIpsBytes,
  appleIpsMetadataLine,
} from "../../fixtures/binaryDiagnostics/appleIps.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../support/lifecycleHarness.js";

describe("Apple IPS stable filesystem boundary", () => {
  it("cancels an IPS inspection waiting for an earlier report descriptor to close", async () => {
    const root = await createTestTempDirectory("rea-apple-ips-cleanup-");
    const path = join(root, "report.ips");
    await writeFile(path, appleIpsBytes());
    const service = createAppleIpsService();
    const retry = phaseGate();
    const closeHandle = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockRejectedValueOnce(new Error("report descriptor close failed"))
      .mockImplementationOnce(async function (this: OwnedFileHandle) {
        await retry.hold();
        await closeHandle.call(this);
      });
    const read = vi.spyOn(stableArtifact, "readStableArtifact");
    onTestFinished(async () => {
      close.mockRestore();
      read.mockRestore();
      await service.close();
    });

    const first = await service.inspect({ path });
    if (first.ok) throw new Error("IPS cleanup failure published success");
    expect(first.error.cleanupResources).toEqual([path]);
    const descriptor = close.mock.contexts[0];
    if (!(descriptor instanceof OwnedFileHandle))
      throw new Error("Missing retained IPS descriptor");

    const controller = new AbortController();
    const waiting = service.inspect({ path }, { signal: controller.signal });
    try {
      await retry.reached(waiting, "retained IPS descriptor close retry");
      const reason = new Error("cancel while waiting for IPS cleanup");
      controller.abort(reason);
      const result = await Promise.race([
        waiting,
        nextTurn("waiting for earlier IPS cleanup" as const),
      ]);
      if (typeof result === "string") throw new Error(result);
      if (result.ok)
        throw new Error("Cancelled IPS inspection published success");
      expect(result.error).toMatchObject({
        _tag: "AnalysisCancelledError",
        cause: reason,
      });
      expect(result.error.partialObservation).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
      expect(close.mock.contexts[1]).toBe(descriptor);
      expect(descriptor.handle.fd).toBeGreaterThanOrEqual(0);
      expect(first.error.cleanupIncomplete).toBe(true);
    } finally {
      retry.release();
      await waiting;
    }

    const recovered = await service.inspect({ path });
    if (!recovered.ok) throw recovered.error;
    expect(recovered.value.normalized_result).toMatchObject({
      artifact: { path },
      coverage: { status: "complete" },
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(3);
    expect(descriptor.handle.fd).toBe(-1);
    expect(first.error.cleanupIncomplete).toBe(false);
  });

  it("returns typed resource failures", async () => {
    const root = await createTestTempDirectory("rea-apple-ips-budget-");
    const path = join(root, "report.ips");
    const bytes = appleIpsBytes();
    await writeFile(path, bytes);
    const service = createAppleIpsService();
    const tooSmall = await service.inspect({ path, max_file_bytes: 64 });
    if (tooSmall.ok) throw new Error("Expected resource budget failure");
    expect(tooSmall.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        max_file_bytes: 64,
        observed_file_bytes: bytes.length,
        selected_input: "path",
      },
      limit: { parameter: "max_file_bytes", required_value: bytes.length },
    });
  });

  it("maps register, fixed structural and UTF-8 refusals to typed errors", async () => {
    const root = await createTestTempDirectory("rea-apple-ips-shape-");
    const report = join(root, "report.ips");
    const deep = join(root, "deep.ips");
    const corrupt = join(root, "corrupt.ips");
    await writeFile(report, appleIpsBytes());
    await writeFile(
      deep,
      `${appleIpsMetadataLine()}\n{"vmSummary":${"[".repeat(100)}${"]".repeat(100)}}`,
    );
    const bytes = appleIpsBytes();
    bytes[bytes.indexOf(Buffer.from("rea-crash-fixture"))] = 0xc3;
    await writeFile(corrupt, bytes);
    const service = createAppleIpsService();

    const registers = await service.inspect({ path: report, max_registers: 2 });
    if (registers.ok) throw new Error("Expected register budget failure");
    expect(registers.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      resource: "capacity",
      reportedLimits: { boundary: "registers", maximum: 2 },
      retryable: false,
      limit: { parameter: "max_registers", effective_value: 2 },
    });

    const nesting = await service.inspect({ path: deep });
    if (nesting.ok) throw new Error("Expected nesting allowance failure");
    expect(nesting.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: { boundary: "nesting", maximum: 64 },
      retryable: false,
      fixedAllowance: { kind: "parser" },
    });

    const invalid = await service.inspect({ path: corrupt });
    if (invalid.ok) throw new Error("Expected invalid UTF-8 failure");
    expect(invalid.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { detail: expect.stringContaining("UTF-8") },
    });

    const complete = await service.inspect({ path: report });
    if (!complete.ok) throw complete.error;
    expect(complete.value.normalized_result).toMatchObject({
      coverage: { status: "complete", registers: 6, type_mismatches: [] },
    });
  });
});
