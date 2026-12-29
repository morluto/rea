import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import {
  lstat,
  open,
  realpath,
  rename,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import * as stableArtifact from "../../resources/readStableArtifact.js";
import * as mftDecoder from "../../domain/windows/ntfsMft.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { parseEvidence } from "../../domain/evidence.js";
import { ntfsJournalResultSchema } from "../../domain/windows/ntfsJournalQuery.js";
import { inspectNtfsJournalEvidence } from "./NtfsJournalService.js";
import { phaseGate } from "../../../tests/support/lifecycleHarness.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { emptyJournalMftRecord } from "../../../tests/fixtures/ntfsMftExtension.js";

const acquisitions = async () => {
  const root = await createTestTempDirectory("rea-ntfs-cache-");
  const mftPath = join(root, "mft"),
    journalPath = join(root, "journal");
  const mft = emptyJournalMftRecord(2);
  const journal = Buffer.alloc(192);
  for (let offset = 0; offset < 192; offset += 64) {
    journal.writeUInt32LE(64, offset);
    journal.writeUInt16LE(2, offset + 4);
    journal.writeBigUInt64LE(2n << 48n, offset + 8);
    journal.writeBigInt64LE(BigInt(offset), offset + 24);
    journal.writeUInt16LE(60, offset + 58);
  }
  await writeFile(mftPath, mft);
  await writeFile(journalPath, journal);
  return {
    root,
    mftPath,
    journalPath,
    mft,
    journal,
    input: { mft_path: mftPath, journal_path: journalPath, max_rows: 1 },
  };
};

it("walks source-order pages with one physical acquisition and one MFT interpretation per scope", async () => {
  const fixture = await acquisitions(),
    resources = new ArtifactResourceScope();
  const reads = vi.spyOn(stableArtifact, "readStableArtifact");
  const parses = vi.spyOn(mftDecoder, "parseMftIndex");
  try {
    const values: string[] = [];
    for (const offset of [0, 64, 128]) {
      const result = await inspectNtfsJournalEvidence(
        { ...fixture.input, start_file_offset: offset },
        resources,
      );
      if (!result.ok) throw result.error;
      const normalized = ntfsJournalResultSchema.parse(
        result.value.normalized_result,
      );
      const row = normalized.rows[0];
      if (row?.kind !== "event") throw new Error("Missing selected event");
      values.push(row.event.usn);
    }
    expect(values).toEqual(["0", "64", "128"]);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(parses).toHaveBeenCalledTimes(1);
  } finally {
    reads.mockRestore();
    parses.mockRestore();
    await resources.close();
  }
});

it("refuses changed MFT bytes even after mtime restoration, then admits an explicit retry with a new identity", async () => {
  const fixture = await acquisitions(),
    resources = new ArtifactResourceScope();
  const reads = vi.spyOn(stableArtifact, "readStableArtifact");
  try {
    const first = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (!first.ok) throw first.error;
    const original = await lstat(fixture.mftPath);
    fixture.mft.writeUInt16LE(3, 16);
    await writeFile(fixture.mftPath, fixture.mft);
    await utimes(fixture.mftPath, original.atime, original.mtime);
    const changed = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (changed.ok) throw new Error("returned stale MFT facts");
    expect(projectAnalysisError(changed.error).code).toBe("artifact_changed");
    expect(reads).toHaveBeenCalledTimes(2);
    const retry = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (!retry.ok) throw retry.error;
    expect(retry.value.normalized_result).toMatchObject({
      rows: [{ event: { mft: { file: { kind: "unresolved" } } } }],
    });
    expect(reads).toHaveBeenCalledTimes(4);
  } finally {
    reads.mockRestore();
    await resources.close();
  }
});

it("rejects same-content journal replacement and retains the completed MFT observation", async () => {
  const fixture = await acquisitions(),
    resources = new ArtifactResourceScope();
  try {
    const first = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (!first.ok) throw first.error;
    const replacement = join(fixture.root, "replacement");
    await writeFile(replacement, fixture.journal);
    await rename(replacement, fixture.journalPath);
    const changed = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (changed.ok) throw new Error("accepted a replaced selected file");
    expect(projectAnalysisError(changed.error).code).toBe("artifact_changed");
    expect(
      parseEvidence(changed.error.partialObservation).normalized_result,
    ).toMatchObject({
      kind: "ntfs-journal-partial",
      mft: { metadata: { record_count: 1 } },
      journal_observation: { kind: "file-snapshot-hash" },
    });
  } finally {
    await resources.close();
  }
});

it("evicts the prior pair instead of accumulating buffers and refuses admission after close", async () => {
  const a = await acquisitions(),
    b = await acquisitions(),
    resources = new ArtifactResourceScope();
  const reads = vi.spyOn(stableArtifact, "readStableArtifact");
  try {
    for (const input of [a.input, b.input, a.input])
      expect((await inspectNtfsJournalEvidence(input, resources)).ok).toBe(
        true,
      );
    expect(reads).toHaveBeenCalledTimes(6);
    await resources.close();
    expect((await inspectNtfsJournalEvidence(a.input, resources)).ok).toBe(
      false,
    );
    expect(reads).toHaveBeenCalledTimes(6);
  } finally {
    reads.mockRestore();
    await resources.close();
  }
});

it("keeps an active acquisition independent of a cancelled peer, bounds concurrent admission, and joins close", async () => {
  const fixture = await acquisitions(),
    resources = new ArtifactResourceScope();
  const acquisition = phaseGate();
  const read = stableArtifact.readStableArtifact;
  const reads = vi
    .spyOn(stableArtifact, "readStableArtifact")
    .mockImplementationOnce(async (...args) => {
      await acquisition.hold();
      return read(...args);
    });
  try {
    const active = inspectNtfsJournalEvidence(fixture.input, resources);
    await acquisition.reached(active, "first acquisition started");
    const cancelled = new AbortController();
    cancelled.abort("peer cancelled");
    const peer = await inspectNtfsJournalEvidence(
      fixture.input,
      resources,
      cancelled.signal,
    );
    if (peer.ok) throw new Error("accepted cancelled peer");
    expect(projectAnalysisError(peer.error).code).toBe("cancelled");
    const busy = await inspectNtfsJournalEvidence(fixture.input, resources);
    if (busy.ok) throw new Error("exceeded acquisition capacity");
    expect(projectAnalysisError(busy.error).code).toBe("resource_constraint");
    const closing = resources.close();
    expect(await Promise.race([closing, nextTurn("waiting")])).toBe("waiting");
    acquisition.release();
    expect((await active).ok).toBe(true);
    await closing;
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    acquisition.release();
    reads.mockRestore();
    await resources.close();
  }
});

const onFirstJournalClose = (journalPath: string, interrupt: () => void) => {
  const read = stableArtifact.readStableArtifact;
  let armed = true;
  return vi
    .spyOn(stableArtifact, "readStableArtifact")
    .mockImplementation((...args) => {
      if (args[0] === journalPath)
        args[3] = {
          lstat: (selected) => lstat(selected, { bigint: true }),
          realpath,
          open: async (selected, flags) => {
            const file = await open(selected, flags);
            const close = file.close.bind(file);
            file.close = async () => {
              if (armed) {
                armed = false;
                interrupt();
              }
              await close();
            };
            return file;
          },
        };
      return read(...args);
    });
};

it("retains both acquisitions through a failed journal close and cleanup retry", async () => {
  const directory = await createTestTempDirectory("rea-ntfs-partial-");
  const mftPath = join(directory, "mft");
  const journalPath = join(directory, "journal");
  const mft = emptyJournalMftRecord(0);
  const journal = Buffer.from("acquired journal bytes");
  await writeFile(mftPath, mft);
  await writeFile(journalPath, journal);
  const resources = new ArtifactResourceScope();
  const spy = onFirstJournalClose(journalPath, () => {
    throw new Error("close failed");
  });
  try {
    const result = await inspectNtfsJournalEvidence(
      {
        mft_path: mftPath,
        journal_path: journalPath,
        mft_record_limit: 1,
      },
      resources,
    );
    if (result.ok) throw new Error("expected journal cleanup failure");
    expect(result.error.cleanupIncomplete).toBe(true);
    const partial = parseEvidence(result.error.partialObservation);
    expect(partial.normalized_result).toMatchObject({
      kind: "ntfs-journal-partial",
      mft: {
        sha256: createHash("sha256").update(mft).digest("hex"),
        metadata: {
          record_count: 1,
          record_headers: [{ index: 0, attributeCoverage: "complete" }],
        },
      },
      journal_observation: {
        kind: "file-snapshot-hash",
        path: journalPath,
        sha256: createHash("sha256").update(journal).digest("hex"),
        bytes: journal.length,
      },
    });
    const retry = await inspectNtfsJournalEvidence(
      { mft_path: mftPath, journal_path: journalPath },
      resources,
    );
    if (!retry.ok) throw retry.error;
    expect(spy).toHaveBeenCalledTimes(4);
    await resources.close();
    expect(result.error.cleanupIncomplete).toBe(false);
    expect(
      projectAnalysisError(result.error).details?.partial_observation,
    ).toEqual(partial);
  } finally {
    spy.mockRestore();
    await resources.close();
  }
});

it("does not cache acquisitions cancelled during the final journal close", async () => {
  const fixture = await acquisitions(),
    resources = new ArtifactResourceScope();
  const controller = new AbortController();
  const reads = onFirstJournalClose(fixture.journalPath, () =>
    controller.abort("final cleanup"),
  );
  try {
    const cancelled = await inspectNtfsJournalEvidence(
      fixture.input,
      resources,
      controller.signal,
    );
    if (cancelled.ok) throw new Error("ignored finalization cancellation");
    expect(projectAnalysisError(cancelled.error).code).toBe("cancelled");
    expect(
      parseEvidence(cancelled.error.partialObservation).normalized_result,
    ).toMatchObject({ kind: "ntfs-journal-partial" });
    expect(
      (await inspectNtfsJournalEvidence(fixture.input, resources)).ok,
    ).toBe(true);
    expect(reads).toHaveBeenCalledTimes(4);
  } finally {
    reads.mockRestore();
    await resources.close();
  }
});

it.each([
  ["EACCES", "access_denied"],
  ["EIO", "artifact_operation_failed"],
])(
  "preserves %s during cached source validation and allows a fresh retry",
  async (systemCode, expectedCode) => {
    const fixture = await acquisitions(),
      resources = new ArtifactResourceScope();
    const reads = vi.spyOn(stableArtifact, "readStableArtifact");
    const validate = vi.spyOn(stableArtifact, "assertStableArtifactState");
    try {
      expect(
        (await inspectNtfsJournalEvidence(fixture.input, resources)).ok,
      ).toBe(true);
      validate.mockRejectedValueOnce(
        Object.assign(new Error("source validation failed"), {
          code: systemCode,
        }),
      );
      const failed = await inspectNtfsJournalEvidence(fixture.input, resources);
      if (failed.ok) throw new Error("returned an unverified cache entry");
      expect(projectAnalysisError(failed.error).code).toBe(expectedCode);
      expect(reads).toHaveBeenCalledTimes(2);
      expect(
        (await inspectNtfsJournalEvidence(fixture.input, resources)).ok,
      ).toBe(true);
      expect(reads).toHaveBeenCalledTimes(4);
    } finally {
      reads.mockRestore();
      validate.mockRestore();
      await resources.close();
    }
  },
);
