import type { FileHandle } from "node:fs/promises";
import { writeFile } from "node:fs/promises";

import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { phaseGate, type PhaseGate } from "../../support/lifecycleHarness.js";

const cleanupState = vi.hoisted(() => ({
  failFirstClose: false,
  abortController: undefined as AbortController | undefined,
  firstHandle: undefined as FileHandle | undefined,
  firstHandleCloseAttempts: 0,
  openAttempts: 0,
  retryGate: undefined as PhaseGate | undefined,
}));

const openedFirstHandle = (): FileHandle => {
  const handle = cleanupState.firstHandle;
  if (handle === undefined) throw new Error("Missing admitted descriptor");
  return handle;
};

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      cleanupState.openAttempts += 1;
      const handle = await fs.open(...args);
      const close = handle.close.bind(handle);
      // Establish the owner at admission and count its first close as well as
      // retries; stream teardown must not supply an implicit extra attempt.
      cleanupState.firstHandle ??= handle;
      if (cleanupState.abortController !== undefined)
        setImmediate(() => {
          cleanupState.abortController?.abort();
          cleanupState.abortController = undefined;
        });
      handle.close = async () => {
        if (handle === cleanupState.firstHandle)
          cleanupState.firstHandleCloseAttempts += 1;
        if (
          cleanupState.failFirstClose &&
          handle === cleanupState.firstHandle
        ) {
          cleanupState.failFirstClose = false;
          throw new Error("injected descriptor close failure");
        }
        if (handle === cleanupState.firstHandle && cleanupState.retryGate)
          await cleanupState.retryGate.hold();
        return close();
      };
      return handle;
    },
  };
});

import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { GoBinaryProvider } from "../../../src/go/GoBinaryProvider.js";
import { PeResourcesProvider } from "../../../src/native/pe/PeResourcesProvider.js";
import { createGoBinaryFixture } from "../../fixtures/go/image.js";
import { peResourceFixture } from "../../../src/domain/pe/peResources.fixture.js";

it.each(["go", "pe"] as const)(
  "%s provider honors cancellation while retrying a retained descriptor close",
  async (kind) => {
    const root = await createTestTempDirectory("rea-read-cleanup-");
    const path = join(root, kind === "go" ? "program.elf" : "program.exe");
    const bytes =
      kind === "go" ? createGoBinaryFixture().bytes : peResourceFixture().bytes;
    await writeFile(path, bytes);
    const provider =
      kind === "go" ? new GoBinaryProvider() : new PeResourcesProvider();
    cleanupState.failFirstClose = true;
    const controller = new AbortController();
    cleanupState.abortController = controller;
    cleanupState.firstHandle = undefined;
    cleanupState.firstHandleCloseAttempts = 0;
    cleanupState.openAttempts = 0;
    try {
      const input = {
        path,
        max_file_bytes: 8 * 1024 * 1024,
        max_metadata_bytes: 16 * 1024 * 1024,
        max_entries: 4096,
      };
      const first = await provider.inspect(input, {
        signal: controller.signal,
      });
      if (first.ok) throw new Error("Injected close failure was not returned");
      expect(projectAnalysisError(first.error)).toMatchObject({
        code: "cleanup_incomplete",
        details: { diagnostics: { primary_error: { code: "cancelled" } } },
      });
      expect(first.error.cause).toBeInstanceOf(AggregateError);
      if (!(first.error.cause instanceof AggregateError))
        throw first.error.cause;
      expect(first.error.cause.errors[1]).toMatchObject({
        cleanupResources: [path],
      });
      expect(cleanupState.firstHandleCloseAttempts).toBe(1);
      const retainedHandle = openedFirstHandle();
      expect(retainedHandle.fd).toBeGreaterThanOrEqual(0);

      const gate = phaseGate();
      cleanupState.retryGate = gate;
      const waiting = new AbortController();
      const inspection = provider.inspect(input, { signal: waiting.signal });
      try {
        await gate.reached(inspection, "retained descriptor close retry");
        waiting.abort();
        const outcome = await Promise.race([
          inspection,
          nextTurn("waiting for descriptor cleanup" as const),
        ]);
        if (typeof outcome === "string") throw new Error(outcome);
        if (outcome.ok) throw new Error("Expected cancellation during cleanup");
        expect(projectAnalysisError(outcome.error)).toMatchObject({
          code: "cancelled",
        });
        expect(cleanupState.openAttempts).toBe(1);
        expect(retainedHandle.fd).toBeGreaterThanOrEqual(0);
      } finally {
        waiting.abort();
        gate.release();
        await inspection;
      }

      const retry = await provider.inspect(input);
      expect(retry.ok).toBe(true);
      expect(cleanupState.openAttempts).toBe(2);
      expect(cleanupState.firstHandleCloseAttempts).toBe(2);
      expect(retainedHandle.fd).toBe(-1);
    } finally {
      await provider.close();
      cleanupState.failFirstClose = false;
      cleanupState.abortController = undefined;
      cleanupState.firstHandle = undefined;
      cleanupState.firstHandleCloseAttempts = 0;
      cleanupState.openAttempts = 0;
      cleanupState.retryGate = undefined;
    }
  },
);
