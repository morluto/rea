import { createHash } from "node:crypto";
import { writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { phaseGate } from "../../../support/lifecycleHarness.js";

import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import { sealViewWith } from "../../../../src/domain/analysisView/analysisViewProjection.js";
import { projectManagedMemberView } from "../../../../src/domain/analysisView/managedMemberView.js";
import { managedMemberSummaryViewResultSchema } from "../../../../src/domain/analysisView/summarySchemas/managedSummarySchemas.js";
import { managedMemberInspectionSchema } from "../../../../src/domain/managed/managedArtifact.js";
import { ManagedStaticProvider } from "../../../../src/dotnet/ManagedStaticProvider.js";
import { buildManagedPeFixture } from "../../../../src/dotnet/ManagedPe.fixture.js";
import {
  buildPortablePdbFixture,
  portablePdbGuidBytes,
  PORTABLE_PDB_FIXTURE_STAMP,
  PORTABLE_PDB_FIXTURE_GUID,
} from "../../../../src/dotnet/PortablePdb.fixture.js";
import * as boundedFileBytes from "../../../../src/process/BoundedFileBytes.js";
import { ArtifactReaderFailure } from "../../../../src/resources/index.js";

const codeview = {
  guid: portablePdbGuidBytes(PORTABLE_PDB_FIXTURE_GUID),
  age: 1,
  stamp: PORTABLE_PDB_FIXTURE_STAMP,
};

const fixturePdb = () =>
  buildPortablePdbFixture({
    documents: [
      {
        name: "/src/Program.cs",
        hashAlgorithm: "sha-256",
        language: "csharp",
      },
    ],
    methods: [
      {
        document: 1,
        points: [
          { il: 0, startLine: 5, startColumn: 2, endLine: 5, endColumn: 20 },
          { il: 4, hidden: true },
        ],
      },
    ],
  });

describe("managed static provider Portable PDB selection", () => {
  it("reads an explicitly selected Portable PDB and binds it to the assembly", async () => {
    const directory = await createTestTempDirectory("rea-managed-pdb-path-");
    const pePath = join(directory, "fixture.exe");
    const pdbPath = join(directory, "fixture.pdb");
    const pdbBytes = fixturePdb();
    await writeFile(pePath, buildManagedPeFixture({ codeview }));
    await writeFile(pdbPath, pdbBytes);
    const parsed = await parseBinaryTarget(pePath);
    if (!parsed.ok) throw parsed.error;
    const client = new ManagedStaticProvider().createClient(parsed.value);
    try {
      const execution = await client.execute("inspect_managed_members", {
        pdb_path: pdbPath,
      });
      if (!execution.ok) throw execution.error;
      const result = managedMemberInspectionSchema.parse(
        execution.value.result,
      );
      expect(result.debug_map).toMatchObject({
        status: "bound",
        source: {
          kind: "external",
          path: pdbPath,
          sha256: createHash("sha256").update(pdbBytes).digest("hex"),
          byte_length: pdbBytes.length,
        },
        identity: { status: "matched" },
        documents: [
          expect.objectContaining({
            name: "/src/Program.cs",
            hash_algorithm: "sha-256",
          }),
        ],
        methods: [
          expect.objectContaining({
            token: "0x06000001",
            sequence_points: [
              expect.objectContaining({ il_offset: 0, hidden: false }),
              expect.objectContaining({ il_offset: 4, hidden: true }),
            ],
          }),
        ],
      });
      expect(result.methods[0]?.token).toBe("0x06000001");
    } finally {
      await client.close();
    }
  });

  it("binds the embedded Portable PDB through pdb_embedded", async () => {
    const directory = await createTestTempDirectory("rea-managed-pdb-embed-");
    const pePath = join(directory, "fixture.exe");
    await writeFile(
      pePath,
      buildManagedPeFixture({ codeview, embeddedPortablePdb: fixturePdb() }),
    );
    const parsed = await parseBinaryTarget(pePath);
    if (!parsed.ok) throw parsed.error;
    const client = new ManagedStaticProvider().createClient(parsed.value);
    try {
      const execution = await client.execute("inspect_managed_members", {
        pdb_embedded: true,
      });
      if (!execution.ok) throw execution.error;
      const result = managedMemberInspectionSchema.parse(
        execution.value.result,
      );
      expect(result.debug_map).toMatchObject({
        status: "bound",
        source: { kind: "embedded" },
        identity: { status: "matched" },
      });
    } finally {
      await client.close();
    }
  });

  it.each([false, true])(
    "seals a managed-member summary with a PDB selected: %s",
    async (selectPdb) => {
      const directory = await createTestTempDirectory(
        "rea-managed-pdb-summary-",
      );
      const pePath = join(directory, "fixture.exe");
      await writeFile(
        pePath,
        buildManagedPeFixture({ codeview, embeddedPortablePdb: fixturePdb() }),
      );
      const parsed = await parseBinaryTarget(pePath);
      if (!parsed.ok) throw parsed.error;
      const client = new ManagedStaticProvider().createClient(parsed.value);
      try {
        const execution = await client.execute(
          "inspect_managed_members",
          selectPdb ? { pdb_embedded: true } : {},
        );
        if (!execution.ok) throw execution.error;
        const report = managedMemberInspectionSchema.parse(
          execution.value.result,
        );
        expect(report.debug_map?.status ?? null).toBe(
          selectPdb ? "bound" : null,
        );
        const evidenceId = `ev_${"a".repeat(64)}`;
        const projection = projectManagedMemberView(
          {
            evidenceId,
            operation: "inspect_managed_members",
            predicateType: "rea.analysis",
            normalizedResult: report,
            limitations: [],
          },
          { kind: "summary" },
        );
        if (!projection.ok) throw projection.error;
        const summary = sealViewWith(managedMemberSummaryViewResultSchema)(
          projection.value,
        );
        expect(summary).toMatchObject({
          kind: "summary",
          parent_evidence_id: evidenceId,
          summary: { reported_counts: { methods: report.methods.length } },
        });
        expect(summary).not.toHaveProperty("summary.debug_map");
      } finally {
        await client.close();
      }
    },
  );
});

describe("managed static provider Portable PDB input failures", () => {
  it("rejects a missing pdb_path as caller input, keeping provider cleanup intact", async () => {
    const directory = await createTestTempDirectory("rea-managed-pdb-missing-");
    const pePath = join(directory, "fixture.exe");
    await writeFile(pePath, buildManagedPeFixture({ codeview }));
    const parsed = await parseBinaryTarget(pePath);
    if (!parsed.ok) throw parsed.error;
    const client = new ManagedStaticProvider().createClient(parsed.value);
    try {
      const result = await client.execute("inspect_managed_members", {
        pdb_path: join(directory, "missing.pdb"),
      });
      expect(result).toMatchObject({ ok: false });
      const recovered = await client.execute("inspect_managed_members", {});
      expect(recovered.ok).toBe(true);
      expect(await client.close()).toMatchObject({ ok: true });
    } finally {
      await client.close();
    }
  });

  it("rejects pdb_path combined with pdb_embedded as conflicting input", async () => {
    const directory = await createTestTempDirectory(
      "rea-managed-pdb-conflict-",
    );
    const pePath = join(directory, "fixture.exe");
    const pdbPath = join(directory, "fixture.pdb");
    await writeFile(pePath, buildManagedPeFixture({ codeview }));
    await writeFile(pdbPath, fixturePdb());
    const parsed = await parseBinaryTarget(pePath);
    if (!parsed.ok) throw parsed.error;
    const client = new ManagedStaticProvider().createClient(parsed.value);
    try {
      const result = await client.execute("inspect_managed_members", {
        pdb_path: pdbPath,
        pdb_embedded: true,
      });
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError" },
      });
    } finally {
      await client.close();
    }
  });

  it("rejects a relative pdb_path as caller input", async () => {
    const directory = await createTestTempDirectory(
      "rea-managed-pdb-relative-",
    );
    const pePath = join(directory, "fixture.exe");
    await writeFile(pePath, buildManagedPeFixture({ codeview }));
    const parsed = await parseBinaryTarget(pePath);
    if (!parsed.ok) throw parsed.error;
    const client = new ManagedStaticProvider().createClient(parsed.value);
    try {
      const result = await client.execute("inspect_managed_members", {
        pdb_path: "relative/fixture.pdb",
      });
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError" },
      });
    } finally {
      await client.close();
    }
  });

  it.each([false, true])(
    "propagates PDB read cancellation and retries ownership when close fails: %s",
    async (denyClose) => {
      const directory = await createTestTempDirectory(
        "rea-managed-pdb-cancel-",
      );
      const pePath = join(directory, "fixture.exe");
      const pdbPath = join(directory, "fixture.pdb");
      await writeFile(pePath, buildManagedPeFixture({ codeview }));
      await writeFile(pdbPath, fixturePdb());
      const parsed = await parseBinaryTarget(pePath);
      if (!parsed.ok) throw parsed.error;
      const client = new ManagedStaticProvider().createClient(parsed.value);
      const controller = new AbortController();
      const reason = denyClose
        ? new Error("fixture cancellation")
        : new ArtifactReaderFailure(
            "cancelled",
            "opaque fixture cancellation",
            {
              cause: new Error("nested cause"),
            },
          );
      const originalRead = boundedFileBytes.readBoundedFileBytes;
      let snapshotReads = 0;
      let cancelledHandle: FileHandle | undefined;
      let permitClose = !denyClose;
      let holdClose = false;
      const retryGate = phaseGate();
      let restoreClose: (() => void) | undefined;
      const read = vi
        .spyOn(boundedFileBytes, "readBoundedFileBytes")
        .mockImplementation(async (...arguments_) => {
          snapshotReads += 1;
          const bytes = await originalRead(...arguments_);
          if (snapshotReads === 2) {
            const [handle] = arguments_;
            cancelledHandle = handle;
            if (denyClose) {
              const originalClose = handle.close.bind(handle);
              const close = vi
                .spyOn(handle, "close")
                .mockImplementation(async () => {
                  if (!permitClose) throw new Error("fixture PDB close denied");
                  if (holdClose) await retryGate.hold();
                  await originalClose();
                });
              restoreClose = () => close.mockRestore();
            }
            controller.abort(reason);
          }
          return bytes;
        });
      try {
        const result = await client.execute(
          "inspect_managed_members",
          { pdb_path: pdbPath },
          { signal: controller.signal },
        );
        if (result.ok) throw new Error("Cancelled Portable PDB read succeeded");
        expect(cancelledHandle).toBeDefined();
        if (denyClose) {
          expect(projectAnalysisError(result.error)).toMatchObject({
            code: "cleanup_incomplete",
            details: { diagnostics: { primary_error: { code: "cancelled" } } },
          });
          expect(result.error.cleanupPrimary?.cause).toBe(reason);
          expect(cancelledHandle?.fd).toBeGreaterThanOrEqual(0);
          const blocked = await client.execute("inspect_managed_members", {
            pdb_path: pdbPath,
          });
          if (blocked.ok)
            throw new Error("Unreleased PDB handle admitted a read");
          expect(projectAnalysisError(blocked.error).code).toBe(
            "cleanup_incomplete",
          );
          expect(snapshotReads).toBe(2);
          permitClose = true;
          holdClose = true;
          const waiter = new AbortController();
          const waiting = client.execute(
            "inspect_managed_members",
            { pdb_path: pdbPath },
            { signal: waiter.signal },
          );
          try {
            await retryGate.reached(waiting, "retained PDB descriptor close");
            const waitReason = Number.NaN;
            waiter.abort(waitReason);
            const outcome = await Promise.race([
              waiting,
              nextTurn("waiting for retained PDB descriptor" as const),
            ]);
            if (typeof outcome === "string") throw new Error(outcome);
            if (outcome.ok) throw new Error("Cancelled cleanup wait succeeded");
            expect(projectAnalysisError(outcome.error).code).toBe("cancelled");
            expect(outcome.error.cause).toBe(waitReason);
            expect(snapshotReads).toBe(2);
            expect(cancelledHandle?.fd).toBeGreaterThanOrEqual(0);
          } finally {
            waiter.abort();
            retryGate.release();
            await waiting;
          }
          const retry = await client.execute("inspect_managed_members", {
            pdb_path: pdbPath,
          });
          if (!retry.ok) throw retry.error;
          expect(
            managedMemberInspectionSchema.parse(retry.value.result).debug_map,
          ).toMatchObject({ status: "bound", identity: { status: "matched" } });
          expect(cancelledHandle?.fd).toBe(-1);
        } else {
          expect(projectAnalysisError(result.error).code).toBe("cancelled");
          expect(result.error.cause).toBe(reason);
          expect(cancelledHandle?.fd).toBe(-1);
        }
        permitClose = true;
        read.mockRestore();
        expect(await client.close()).toMatchObject({ ok: true });
        expect(cancelledHandle?.fd).toBe(-1);
      } finally {
        permitClose = true;
        read.mockRestore();
        await client.close();
        restoreClose?.();
      }
    },
  );
});
