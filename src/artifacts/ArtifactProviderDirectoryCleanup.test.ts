import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import {
  executeArtifactPathInspection,
  retainedInArtifactScope,
} from "../application/artifacts/ArtifactPathInspection.js";
import { createArtifactPathInspection } from "../composition/artifactSession.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import {
  ArtifactReaderFailure,
  ArtifactResourceScope,
} from "../resources/index.js";
import { DirectoryArtifactReader } from "../resources/DirectoryArtifactReader.js";
import { ArtifactProvider } from "./ArtifactProvider.js";

afterEach(() => {
  vi.restoreAllMocks();
});

it("reports the latest directory cleanup failure and lets the caller retry it", async () => {
  const root = await createTestTempDirectory("rea-directory-cleanup-retry-");
  await writeFile(join(root, "member.bin"), "member");
  const initial = new ArtifactReaderFailure(
    "io",
    "initial directory close failed",
    {
      cleanup: {
        reason: "directory handle was busy",
        resources: ["directory handle"],
      },
    },
  );
  const latest = new ArtifactReaderFailure(
    "io",
    "final directory close failed",
    {
      cleanup: {
        reason: "closing the member handle was denied",
        resources: ["member handle"],
      },
    },
  );
  const finalClose = phaseGate();
  const close = vi
    .spyOn(DirectoryArtifactReader.prototype, "close")
    .mockRejectedValueOnce(initial)
    .mockImplementationOnce(async () => {
      await finalClose.hold();
      throw latest;
    });
  const lifetime = new ArtifactResourceScope();
  const request = executeArtifactPathInspection(
    createArtifactPathInspection({}),
    root,
    {},
    {},
    retainedInArtifactScope(lifetime),
  );
  try {
    await finalClose.reached(request, "directory finalization retry");
    finalClose.release();
    const inspected = await request;
    if (inspected.ok) throw new Error("Expected incomplete directory cleanup");
    expect(close).toHaveBeenCalledTimes(2);
    expect(lifetime.hasPending).toBe(true);
    expect(projectAnalysisError(inspected.error)).toMatchObject({
      code: "cleanup_incomplete",
      details: {
        cleanup_reason: "closing the member handle was denied",
        resources: ["member handle"],
        diagnostics: {
          primary_error: {
            details: {
              cleanup_reason: expect.stringContaining(
                "directory handle was busy",
              ),
            },
          },
          cleanup_error: {
            details: { cleanup_reason: "closing the member handle was denied" },
          },
        },
      },
    });
    await lifetime.retryCleanup();
    expect(close).toHaveBeenCalledTimes(3);
    expect(lifetime.hasPending).toBe(false);
    expect(inspected.error.cleanupIncomplete).toBe(false);
  } finally {
    finalClose.release();
    await request.catch(() => undefined);
    await lifetime.close();
  }
});

it("retains nothing when the inspection's cleanup succeeds", async () => {
  const root = await createTestTempDirectory("rea-directory-cleanup-clean-");
  await writeFile(join(root, "member.bin"), "member");
  const retained: unknown[] = [];
  const inspected = await new ArtifactProvider({}).inspectDirectory(
    root,
    {},
    {},
    {
      retain: (owner) => retained.push(owner),
      run: (operation) => operation(),
    },
  );
  expect(inspected.ok).toBe(true);
  expect(retained).toEqual([]);
});
