import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import * as stableArtifact from "../../resources/readStableArtifact.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { inspectNtfsJournalEvidence } from "./NtfsJournalService.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";

it.each([
  ["EACCES", "access_denied"],
  ["EIO", "artifact_operation_failed"],
])(
  "preserves the acquisition failure category for %s",
  async (systemCode, expectedCode) => {
    const resources = new ArtifactResourceScope();
    const spy = vi
      .spyOn(stableArtifact, "readStableArtifact")
      .mockRejectedValueOnce(
        Object.assign(new Error("acquisition read failed"), {
          code: systemCode,
        }),
      );
    try {
      const result = await inspectNtfsJournalEvidence(
        {
          mft_path: "/fixture/mft",
          journal_path: "/fixture/journal",
        },
        resources,
      );
      if (result.ok) throw new Error("expected acquisition failure");
      expect(projectAnalysisError(result.error).code).toBe(expectedCode);
    } finally {
      spy.mockRestore();
      await resources.close();
    }
  },
);

it("preserves the completed file identity when MFT interpretation fails", async () => {
  const resources = new ArtifactResourceScope();
  const bytes = Buffer.from("not an MFT");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = await createTestTempDirectory("rea-ntfs-format-refusal-");
  const mftPath = join(directory, "mft");
  await writeFile(mftPath, bytes);
  const spy = vi.spyOn(stableArtifact, "readStableArtifact");
  try {
    const result = await inspectNtfsJournalEvidence(
      {
        mft_path: mftPath,
        journal_path: "/fixture/journal",
      },
      resources,
    );
    if (result.ok) throw new Error("expected format failure");
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-hash",
      path: mftPath,
      sha256,
      bytes: bytes.length,
    });
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
    await resources.close();
  }
});

it("refuses an oversized acquisition at max_file_bytes, not host memory", async () => {
  const resources = new ArtifactResourceScope();
  const directory = await createTestTempDirectory("rea-ntfs-oversized-");
  const mftPath = join(directory, "mft");
  const file = await open(mftPath, "w");
  await file.truncate(64 * 1024 * 1024 + 1);
  await file.close();
  try {
    const result = await inspectNtfsJournalEvidence(
      { mft_path: mftPath, journal_path: "/fixture/journal" },
      resources,
    );
    if (result.ok) throw new Error("expected a size refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          effective_value: 64 * 1024 * 1024,
          unit: "bytes",
        },
      },
    });
    expect(projected.details?.refusal).toMatchObject({
      kind: "adjustable_budget",
      control: "max_file_bytes",
    });
    expect(projected.remediation.action).toContain("max_file_bytes");
  } finally {
    await resources.close();
  }
});
