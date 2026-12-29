import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { createPdbService } from "../../../src/composition/binaryDiagnostics/pdb.js";
import {
  primaryAnalysisError,
  resolvedAnalysisError,
} from "../../../src/domain/analysisErrorBase.js";
import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import {
  PDB_FIXTURE_IDENTITY,
  pdbFile,
} from "../../../src/native/pdb/Pdb.fixture.js";
import {
  expectRetainedDescriptor,
  withDescriptorCloseFailure,
} from "../../fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";

vi.mock(import("node:fs/promises"), { spy: true });

const selectedFiles = async () => {
  const root = await createTestTempDirectory("rea-pdb-finalization-");
  const path = join(root, "app.pdb");
  const pePath = join(root, "app.exe");
  const bytes = pdbFile();
  await writeFile(path, bytes);
  await writeFile(
    pePath,
    pe(0x8664, 64, 0x0022, false, { guid: PDB_FIXTURE_IDENTITY.guid }),
  );
  return {
    path,
    pePath,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
};

it.each([
  {
    failed: "path",
    match: { status: "not_comparable", reason: "pe_not_read" },
  },
  { failed: "pe_path", match: { status: "match", reason: null } },
] as const)(
  "retains the verified PDB report when the $failed descriptor cannot close",
  async ({ failed, match }) => {
    const { path, pePath, sha256 } = await selectedFiles();
    const service = createPdbService();
    const real =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    const cleanup: Parameters<typeof withDescriptorCloseFailure>[1] = {
      path: failed === "path" ? path : pePath,
      denied: true,
      handles: [],
    };
    const openFile = vi.mocked(open);
    openFile.mockImplementation(withDescriptorCloseFailure(real, cleanup).open);
    try {
      const result = await service.inspect({ path, pe_path: pePath });
      if (result.ok) throw new Error("Expected retained descriptor cleanup");
      expectRetainedDescriptor(result, cleanup, "inspect_pdb");
      const primary = primaryAnalysisError(result.error);
      const partial = result.error.partialObservation;
      expect(parseEvidence(partial)).toMatchObject({
        operation: "inspect_pdb",
        subject: { identity: { sha256 }, local_path: path },
        normalized_result: {
          identity: PDB_FIXTURE_IDENTITY,
          pe_match: match,
        },
      });
      cleanup.denied = false;
      await service.close();
      expect(cleanup.handles[0]?.fd).toBe(-1);
      expect(result.error.cleanupResources).toEqual([]);
      expect(resolvedAnalysisError(result.error)).toBe(primary);
      expect(primary.partialObservation).toBe(partial);
    } finally {
      cleanup.denied = false;
      openFile.mockReset();
      await service.close();
    }
  },
);

it("attributes a missing image to pe_path and keeps the PDB facts", async () => {
  const { path, pePath } = await selectedFiles();
  const service = closedAfterTest(createPdbService());
  const missing = `${pePath}.missing`;
  const result = await service.inspect({ path, pe_path: missing });
  if (result.ok) throw new Error("Expected a missing image refusal");
  expect(result.error).toMatchObject({
    _tag: "AnalysisInputError",
    operation: "inspect_pdb",
    issues: [{ path: ["pe_path"], reason: "invalid_value" }],
  });
  expect(parseEvidence(result.error.partialObservation)).toMatchObject({
    normalized_result: {
      identity: PDB_FIXTURE_IDENTITY,
      pe_match: { status: "not_comparable", reason: "pe_not_read" },
    },
  });
});
