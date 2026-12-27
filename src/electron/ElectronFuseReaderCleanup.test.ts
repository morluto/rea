import { ArtifactFileCleanupFailure } from "../resources/ArtifactFileOperation.js";
import { parseEvidence } from "../domain/evidence.js";
import { fstatSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";

import {
  AnalysisAccessDeniedError,
  AnalysisCancelledError,
} from "../domain/analysisErrorCore.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { elfFuseImage } from "../../tests/fixtures/electron/fuseImage.js";
import { ElectronFuseProvider } from "./ElectronFuseProvider.js";
import { readElectronFuseImage } from "./ElectronFuseReader.js";

const { mockOpen } = vi.hoisted(() => ({ mockOpen: vi.fn() }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: mockOpen };
});

const actualFs =
  await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

afterEach(() => {
  mockOpen.mockReset();
});

const writeElfImage = async () => {
  const root = await createTestTempDirectory("rea-fuse-close-");
  const path = join(root, "app.elf");
  await actualFs.writeFile(path, elfFuseImage([1, 1]).bytes);
  return path;
};

const faultedImage = async (readFailure?: Error, onClose?: () => void) => {
  const path = await writeElfImage();
  const closeFailure = Object.assign(
    new Error("close rejected; descriptor still live"),
    { code: "EACCES" },
  );
  const handles: FileHandle[] = [];
  mockOpen.mockImplementation(
    async (...args: Parameters<typeof actualFs.open>) => {
      const file = await actualFs.open(...args);
      if (args[0] !== path) return file;
      handles.push(file);
      const release = file.close.bind(file);
      onTestFinished(release);
      if (readFailure) vi.spyOn(file, "read").mockRejectedValue(readFailure);
      file.close = async () => {
        onClose?.();
        throw closeFailure;
      };
      return file;
    },
  );
  return { path, closeFailure, handles };
};

const findRegularFileCleanupFailure = (
  error: unknown,
): RegularFileCleanupFailure | undefined => {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === null || typeof current !== "object" || seen.has(current))
      continue;
    seen.add(current);
    if (current instanceof RegularFileCleanupFailure) return current;
    const nested = current as { errors?: unknown[]; cause?: unknown };
    if (Array.isArray(nested.errors)) queue.push(...nested.errors);
    if (nested.cause !== undefined) queue.push(nested.cause);
  }
  return undefined;
};

describe("electron fuse final-close failures", () => {
  it("keeps the primary read error when the final close rejects", async () => {
    const readFailure = Object.assign(new Error("physical read failure"), {
      code: "EIO",
    });
    const { path, closeFailure, handles } = await faultedImage(readFailure);
    const caught = await readElectronFuseImage(path).catch(
      (error: unknown) => error,
    );

    if (!(caught instanceof ArtifactFileCleanupFailure)) throw caught;
    expect(caught.cleanupLease.released).toBe(false);
    const failure = caught.fileCleanupFailure;
    if (!(failure instanceof RegularFileCleanupFailure))
      throw new Error("Expected a RegularFileCleanupFailure");
    if (failure.outcome.kind !== "failed")
      throw new Error("Expected the read outcome to be retained");
    expect(failure.outcome.cause).toBe(readFailure);
    expect(failure.cleanupCause).toBe(closeFailure);
    expect(failure.owner.handle).toBe(handles[0]);
    expect(() => fstatSync(handles[0]?.fd ?? -1)).not.toThrow();
  });

  it("reads normally when the final close succeeds", async () => {
    mockOpen.mockImplementation(actualFs.open);
    const image = await readElectronFuseImage(await writeElfImage());

    expect(image.format).toBe("elf");
    expect(image.slices).toHaveLength(1);
  });

  it("keeps incomplete cleanup and the descriptor owner when cancellation races the faulted close", async () => {
    const controller = new AbortController();
    const abortReason = new Error("test abort during final close");
    const { path, handles } = await faultedImage(undefined, () =>
      controller.abort(abortReason),
    );
    const result = await new ElectronFuseProvider().inspect(
      { path },
      { signal: controller.signal },
    );

    if (result.ok) throw new Error("Expected an error result");
    const aggregate = result.error.cause as AggregateError | undefined;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(aggregate?.errors[0]).toBeInstanceOf(AnalysisCancelledError);
    expect((aggregate?.errors[0] as Error | undefined)?.cause).toBe(
      abortReason,
    );
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toContain(path);
    const cleanupFailure = findRegularFileCleanupFailure(result.error);
    expect(cleanupFailure?.owner.handle).toBe(handles[0]);
    expect(() => fstatSync(handles[0]?.fd ?? -1)).not.toThrow();
  });

  it("retains the completed fuse evidence as a partial observation when only the close fails", async () => {
    const { path } = await faultedImage();
    const result = await new ElectronFuseProvider().inspect({ path });

    if (result.ok) throw new Error("Expected an error result");
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error).not.toBeInstanceOf(AnalysisAccessDeniedError);
    expect(result.error.cleanupResources).toContain(path);
    expect(parseEvidence(result.error.partialObservation)).toMatchObject({
      provider: { id: "electron-fuses" },
      subject: { local_path: path },
      normalized_result: {
        artifact: { selected_path: path, resolved_path: path },
        slices: [{ sentinel_count: 1 }],
      },
    });
  });
});

describe("electron fuse read failure precedence", () => {
  it("preserves an earlier read failure when cancellation arrives during failed close", async () => {
    const controller = new AbortController();
    const readFailure = Object.assign(
      new Error("primary read failed before cancellation"),
      {
        code: "EIO",
      },
    );
    const { path, closeFailure, handles } = await faultedImage(
      readFailure,
      () => controller.abort(new Error("late close cancellation")),
    );
    const result = await new ElectronFuseProvider().inspect(
      { path },
      { signal: controller.signal },
    );
    if (result.ok) throw new Error("Expected an error result");
    expect(result.error).not.toBeInstanceOf(AnalysisAccessDeniedError);
    expect(result.error.cleanupIncomplete).toBe(true);
    expect(result.error.cleanupResources).toContain(path);
    expect(JSON.stringify(result.error.diagnostics)).toContain(
      readFailure.message,
    );
    const aggregate = result.error.cause as AggregateError;
    expect(aggregate).toBeInstanceOf(AggregateError);
    expect(aggregate.errors[0]).not.toBeInstanceOf(AnalysisCancelledError);
    const retained = findRegularFileCleanupFailure(result.error);
    expect(retained?.outcome).toEqual({ kind: "failed", cause: readFailure });
    expect(retained?.cleanupCause).toBe(closeFailure);
    expect(retained?.owner.handle).toBe(handles[0]);
    expect(() => fstatSync(handles[0]?.fd ?? -1)).not.toThrow();
  });
});
