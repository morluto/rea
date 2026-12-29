import { DEFAULT_MANAGED_SNAPSHOT_BYTES } from "../../../../src/domain/managed/managedInspectionLimits.js";
import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../../support/closedAfterTest.js";
import { restoredAfterTest } from "../../../support/restoredAfterTest.js";

import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";

import type {
  AnalysisClient,
  AnalysisExecution,
} from "../../../../src/ports/AnalysisProvider.js";
import { parseBinaryTarget } from "../../../../src/application/BinaryTargetResolver.js";
import {
  managedArtifactInspectionSchema,
  managedMemberInspectionSchema,
  managedNativeBoundaryInspectionSchema,
} from "../../../../src/domain/managed/managedArtifact.js";
import { ManagedStaticProvider } from "../../../../src/dotnet/ManagedStaticProvider.js";
import { buildManagedPeFixture } from "../../../../src/dotnet/ManagedPe.fixture.js";
import { readManagedSnapshot } from "../../../../src/dotnet/ManagedSnapshot.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import { ArtifactResourceScope } from "../../../../src/resources/ArtifactResourceScope.js";
import { RegularFileCleanupFailure } from "../../../../src/filesystem/OwnedRegularFile.js";
import { projectAnalysisError } from "../../../../src/domain/analysisErrorProjection.js";
import * as boundedFileBytes from "../../../../src/process/BoundedFileBytes.js";
import {
  primaryAnalysisError,
  type AnalysisError,
} from "../../../../src/domain/analysisErrorBase.js";
import { interceptFileCloses } from "../../../support/interceptFileCloses.js";

const managedFixture = async (bytes = buildManagedPeFixture()) => {
  const root = await createTestTempDirectory("rea-managed-static-");
  const path = join(root, "fixture.dll");
  await writeFile(path, bytes);
  const target = await parseBinaryTarget(path);
  if (!target.ok) throw target.error;
  const client = closedAfterTest(
    new ManagedStaticProvider().createClient(target.value),
  );
  return { path, bytes, target: target.value, client };
};

const denyCloses = (
  denied: (attempt: number) => boolean,
  onClose?: () => void,
) => {
  const owners: OwnedFileHandle[] = [];
  const state = { allowed: false };
  interceptFileCloses(async ({ owner, close }) => {
    owners.push(owner);
    onClose?.();
    if (!state.allowed && denied(owners.length))
      throw new Error("managed descriptor close denied");
    await close();
  });
  return {
    owners,
    allow: () => {
      state.allowed = true;
    },
  };
};

const failureOf = async (
  execution: ReturnType<AnalysisClient["execute"]>,
): Promise<AnalysisError> => {
  const result = await execution;
  if (result.ok) throw new Error("Expected the managed inspection to fail");
  return result.error;
};

it.each([
  "inspect_managed_artifact",
  "inspect_managed_members",
  "inspect_managed_native_boundaries",
] as const)(
  "recovers the same managed target with per-call byte budgets: %s",
  async (operation) => {
    const { bytes, client } = await managedFixture();
    const refused = await client.execute(operation, {
      max_snapshot_bytes: bytes.length - 1,
    });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: { max_snapshot_bytes: bytes.length - 1 },
      },
    });
    if (refused.ok) throw new Error("Expected snapshot admission refusal");
    expect(projectAnalysisError(refused.error).remediation?.action).toContain(
      "max_snapshot_bytes",
    );
    const partial = await client.execute(operation, {
      max_snapshot_bytes: bytes.length,
      max_metadata_representation_bytes: 1,
    });
    expect(partial.ok).toBe(true);
    if (!partial.ok) throw partial.error;
    expect(partial.value.result).toMatchObject({
      coverage: {
        issues: [
          expect.objectContaining({
            code: "resource-limit",
            detail: expect.stringContaining(
              "max_metadata_representation_bytes=1",
            ),
            limit: {
              control_kind: "parameter",
              parameter: "max_metadata_representation_bytes",
              effective_value: 1,
              unit: "bytes",
              minimum: 1,
              maximum: Number.MAX_SAFE_INTEGER,
              default_value: 64 * 1024 * 1024,
              applies_at: "next_call",
            },
          }),
        ],
      },
    });
    expect(JSON.stringify(partial.value.result)).not.toContain(
      "--max-metadata",
    );
    const recovered = await client.execute(operation, {
      max_snapshot_bytes: bytes.length,
      max_metadata_representation_bytes: 1024 * 1024,
    });
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) throw recovered.error;
    expect(recovered.value.result).toMatchObject({
      artifact: { sha256: createHash("sha256").update(bytes).digest("hex") },
      coverage: { state: "complete" },
    });
    expect(
      await client.execute(operation, {
        max_snapshot_bytes: bytes.length - 1,
      }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisResourceConstraintError" },
    });
    expect(
      await client.execute(operation, { max_snapshot_bytes: 0 }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
  },
);

it.each([
  { warm: false, failedClose: false },
  { warm: false, failedClose: true },
  { warm: true, failedClose: false },
  { warm: true, failedClose: true },
])(
  "keeps a changed digest primary over finalization cancellation (cached=$warm, failedClose=$failedClose)",
  async ({ warm, failedClose }) => {
    const { path, bytes, target, client } = await managedFixture();
    if (warm)
      expect((await client.execute("inspect_managed_artifact", {})).ok).toBe(
        true,
      );
    const observed = Buffer.from(bytes);
    observed[observed.length - 1] = observed.readUInt8(observed.length - 1) ^ 1;
    await writeFile(path, observed);
    const controller = new AbortController();
    const { owners, allow } = denyCloses(
      () => failedClose,
      () => controller.abort({ source: "selected managed finalization" }),
    );
    const error = await failureOf(
      client.execute(
        "inspect_managed_artifact",
        {},
        { signal: controller.signal },
      ),
    );
    const sha256 = createHash("sha256").update(observed).digest("hex");
    expect(primaryAnalysisError(error)).toMatchObject({
      _tag: "AnalysisArtifactChangedError",
      diagnostics: {
        expected_sha256: target.sha256,
        observed_sha256: sha256,
        observed_bytes: observed.length,
      },
    });
    const receipt = {
      kind: "file-snapshot-hash",
      path,
      sha256,
      bytes: observed.length,
    };
    expect(error.partialObservation).toEqual(receipt);
    expect(error.cleanupIncomplete).toBe(failedClose);
    if (failedClose) expect((await client.close()).ok).toBe(false);
    allow();
    expect((await client.close()).ok).toBe(true);
    expect(error.cleanupIncomplete).toBe(false);
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]?.handle.fd).toBe(-1);
    expect(error.partialObservation).toEqual(receipt);
  },
);

it.each([false, true])(
  "preserves physical managed read failure before close cancellation (failedClose=%s)",
  async (failedClose) => {
    const { client } = await managedFixture();
    const controller = new AbortController();
    const physical = Object.assign(new Error("physical managed read denied"), {
      code: "EIO",
    });
    const originalRead = boundedFileBytes.readBoundedFileBytes;
    restoredAfterTest(
      vi
        .spyOn(boundedFileBytes, "readBoundedFileBytes")
        .mockImplementation((handle, ...args) => {
          vi.spyOn(handle, "read").mockRejectedValueOnce(physical);
          return originalRead(handle, ...args);
        }),
    );
    const { allow } = denyCloses(
      () => failedClose,
      () => controller.abort({ source: "after failed managed read" }),
    );
    const error = await failureOf(
      client.execute(
        "inspect_managed_artifact",
        {},
        { signal: controller.signal },
      ),
    );
    expect(primaryAnalysisError(error)).toMatchObject({
      _tag: "BinaryTargetError",
      cause: physical,
    });
    expect(error.partialObservation).toBeUndefined();
    expect(error.cleanupIncomplete).toBe(failedClose);
    allow();
    expect((await client.close()).ok).toBe(true);
    expect(error.cleanupIncomplete).toBe(false);
  },
);

it("classifies a source changed during managed snapshot acquisition as artifact_changed", async () => {
  const { path, bytes, client } = await managedFixture();
  const original = boundedFileBytes.readBoundedFileBytes;
  restoredAfterTest(
    vi
      .spyOn(boundedFileBytes, "readBoundedFileBytes")
      .mockImplementation(async (...args) => {
        const observed = await original(...args);
        await truncate(path, bytes.length + 1);
        return observed;
      }),
  );
  expect(
    projectAnalysisError(
      await failureOf(client.execute("inspect_managed_members", {})),
    ),
  ).toMatchObject({ code: "artifact_changed", retryable: true });
});

it("preserves a typed capacity failure when closing the admitted file also fails", async () => {
  const root = await createTestTempDirectory("rea-managed-capacity-");
  const path = join(root, "sparse.exe");
  await writeFile(path, Buffer.alloc(0));
  await truncate(path, DEFAULT_MANAGED_SNAPSHOT_BYTES + 1);
  const resources = closedAfterTest(new ArtifactResourceScope());
  const { owners, allow } = denyCloses(() => true);
  const failure = await readManagedSnapshot(path, "inspect_managed_artifact", {
    resources,
  }).catch((cause: unknown) => cause);
  expect(failure).toMatchObject({
    cleanupIncomplete: true,
    cleanupResources: [path],
    diagnostics: { primary_error: { code: "resource_constraint" } },
  });
  expect(new Set(owners).size).toBe(1);
  allow();
  await resources.close();
  expect(failure).toMatchObject({ cleanupIncomplete: false });
});

describe("managed static snapshot cancellation", () => {
  it.each([
    { warm: false, closeMode: "clean", reason: null },
    { warm: false, closeMode: "retry", reason: "stop after read" },
    { warm: false, closeMode: "retained", reason: null },
    { warm: true, closeMode: "clean", reason: "stop after rehash" },
    { warm: true, closeMode: "retry", reason: null },
    {
      warm: true,
      closeMode: "retained",
      reason: { caller: "stop after rehash" },
    },
  ] as const)(
    "retains completed facts after finalization cancellation (cached=$warm, close=$closeMode)",
    async ({ warm, closeMode, reason }) => {
      const { path, bytes, client } = await managedFixture();
      if (warm) {
        const initial = await client.execute("inspect_managed_artifact", {});
        if (!initial.ok) throw initial.error;
      }
      const controller = new AbortController();
      const retained = closeMode === "retained";
      const { owners, allow } = denyCloses(
        (attempt) => retained || (closeMode === "retry" && attempt === 1),
        () => controller.abort(reason),
      );
      const error = await failureOf(
        client.execute(
          "inspect_managed_artifact",
          {},
          { signal: controller.signal },
        ),
      );
      const primary = primaryAnalysisError(error);
      expect(primary._tag).toBe("AnalysisCancelledError");
      expect(primary.cause).toBe(reason);
      const observation = {
        kind: "file-snapshot-hash",
        path,
        bytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
      expect(error.partialObservation).toEqual(observation);
      expect(owners).toHaveLength(closeMode === "clean" ? 1 : 2);
      expect(error.cleanupIncomplete).toBe(retained);
      if (retained) {
        expect(error.cleanupResources).toEqual([path]);
        expect(owners[0]?.handle.fd).toBeGreaterThanOrEqual(0);
        expect((await client.close()).ok).toBe(false);
      } else {
        expect(error._tag).toBe("AnalysisCancelledError");
        expect(owners[0]?.handle.fd).toBe(-1);
      }

      allow();
      expect(await client.close()).toEqual({ ok: true, value: null });
      expect(new Set(owners).size).toBe(1);
      expect(owners[0]?.handle.fd).toBe(-1);
      expect(error.cleanupIncomplete).toBe(false);
      expect(projectAnalysisError(error)).toMatchObject({
        code: "cancelled",
        details: {
          partial_observation: observation,
          ...(retained ? { cleanup: "complete" } : {}),
        },
      });
    },
  );

  it("preserves cancellation when snapshot cleanup also fails", async () => {
    const { client } = await managedFixture();
    const controller = new AbortController();
    const originalRead = boundedFileBytes.readBoundedFileBytes;
    restoredAfterTest(
      vi
        .spyOn(boundedFileBytes, "readBoundedFileBytes")
        .mockImplementation(async (...arguments_) => {
          controller.abort(new Error("fixture cancellation"));
          return originalRead(...arguments_);
        }),
    );
    const { owners, allow } = denyCloses(() => true);
    const error = await failureOf(
      client.execute(
        "inspect_managed_artifact",
        {},
        { signal: controller.signal },
      ),
    );
    expect(projectAnalysisError(error)).toMatchObject({
      code: "cleanup_incomplete",
      details: { diagnostics: { primary_error: { code: "cancelled" } } },
    });
    expect(error.cause).toBeInstanceOf(AggregateError);
    const physical = (error.cause as AggregateError).errors[1].cause;
    expect(physical).toBeInstanceOf(RegularFileCleanupFailure);
    expect(physical.owner).toBe(owners[0]);
    expect(owners[0]?.handle.fd).toBeGreaterThanOrEqual(0);
    allow();
    expect(await client.close()).toMatchObject({ ok: true });
    expect(error.cleanupIncomplete).toBe(false);
    expect(new Set(owners).size).toBe(1);
  });
});

it("retains the same failed file owner, blocks reads, and retries it on client close", async () => {
  const { path, bytes, target, client } = await managedFixture();
  const { owners, allow } = denyCloses(() => true);
  const failed = await failureOf(
    client.execute("inspect_managed_artifact", {}),
  );
  const blocked = await failureOf(
    client.execute("inspect_managed_artifact", {}),
  );
  for (const error of [failed, blocked])
    expect(error).toMatchObject({
      cleanupIncomplete: true,
      cleanupResources: [path],
    });
  expect(owners).toHaveLength(3);
  const failedClose = await client.close();
  if (failedClose.ok) throw new Error("Expected a retained close failure");

  allow();
  expect(await client.close()).toMatchObject({ ok: true });
  expect(owners).toHaveLength(5);
  expect(new Set(owners).size).toBe(1);
  for (const error of [failed, blocked, failedClose.error])
    expect(error.cleanupIncomplete).toBe(false);
  expect(failed.partialObservation).toEqual({
    kind: "file-snapshot-hash",
    path,
    bytes: bytes.length,
    sha256: target.sha256,
  });
});

describe("managed static provider path boundary", () => {
  it("executes as a read-only auxiliary provider with digest, cancellation, and format boundaries", async () => {
    const { path, bytes, target, client } = await managedFixture();
    const observed = await client.execute("inspect_managed_artifact", {});
    if (!observed.ok) throw observed.error;
    expect(asManagedResult(observed.value)).toMatchObject({
      classification: { status: "managed", runtime_family: "modern-dotnet" },
      artifact: { path, sha256: target.sha256, format: "pe" },
    });
    expect(observed.value.provider.id).toBe("rea-dotnet-static");
    expect(observed.value.subject).toMatchObject({ path, format: "pe" });

    const members = await client.execute("inspect_managed_members", {});
    if (!members.ok) throw members.error;
    expect(asManagedMemberResult(members.value)).toMatchObject({
      artifact: { path, sha256: target.sha256, format: "pe" },
      methods: [expect.objectContaining({ token: "0x06000001" })],
      call_edges: [expect.objectContaining({ target_name: ".ctor" })],
      field_accesses: [expect.objectContaining({ field_name: "counter" })],
    });
    const memberResult = asManagedMemberResult(members.value);
    expect(memberResult.methods[0]?.body.file_offset).toBe(0x0a00);
    expect(members.value.locations).toContainEqual({
      kind: "file-offset",
      offset: 0x0a00,
    });

    const boundaries = await client.execute(
      "inspect_managed_native_boundaries",
      {},
    );
    if (!boundaries.ok) throw boundaries.error;
    const boundaryResult = asManagedNativeBoundaryResult(boundaries.value);
    expect(boundaryResult).toMatchObject({
      artifact: { path, sha256: target.sha256, format: "pe" },
      module_refs: [],
      pinvoke_imports: [],
      native_implementations: [],
    });

    const cancelled = new AbortController();
    cancelled.abort();
    const cancelledResult = await client.execute(
      "inspect_managed_artifact",
      {},
      { signal: cancelled.signal },
    );
    expect(cancelledResult).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });

    const changed = Buffer.from(bytes);
    changed[0x300] = 0;
    await writeFile(path, changed);
    const staleDigest = await client.execute("inspect_managed_artifact", {});
    expect(staleDigest).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisArtifactChangedError" },
    });

    if (!staleDigest.ok)
      expect(staleDigest.error.diagnostics).toMatchObject({
        expected_sha256: target.sha256,
        observed_sha256: createHash("sha256").update(changed).digest("hex"),
      });

    await client.close();
    const nativeClient = new ManagedStaticProvider().createClient({
      path: target.path,
      sha256: target.sha256,
      kind: "executable",
      format: "elf",
      architecture: "x86",
      availableArchitectures: ["x86"],
    });
    await expect(
      nativeClient.execute("inspect_managed_artifact", {}),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisTargetFailureError",
        operation: "inspect_managed_artifact",
        path: target.path,
        failure: {
          detail: "Managed static triage requires a PE target; observed elf.",
        },
      },
    });
  });

  it("retains a source location for every managed P/Invoke mapping", async () => {
    const { client } = await managedFixture(
      buildManagedPeFixture({
        pinvoke: { moduleName: "user32.dll", importName: "MessageBoxW" },
      }),
    );
    const execution = await client.execute(
      "inspect_managed_native_boundaries",
      {},
    );
    if (!execution.ok) throw execution.error;
    const result = asManagedNativeBoundaryResult(execution.value);
    expect(result.pinvoke_imports.length).toBeGreaterThan(0);
    expect(execution.value.locations).toEqual(
      expect.arrayContaining(
        result.pinvoke_imports.map((mapping) => ({
          kind: "file-offset",
          offset: mapping.row_offset,
        })),
      ),
    );
  });
});
const asManagedResult = (execution: AnalysisExecution) =>
  managedArtifactInspectionSchema.parse(execution.result);

const asManagedMemberResult = (execution: AnalysisExecution) =>
  managedMemberInspectionSchema.parse(execution.result);

const asManagedNativeBoundaryResult = (execution: AnalysisExecution) =>
  managedNativeBoundaryInspectionSchema.parse(execution.result);

it("preserves custom attribute value evidence through the filesystem provider when its constructor is invalid", async () => {
  const { client } = await managedFixture(
    buildManagedPeFixture({ customAttributeTypeRaw: 19 }),
  );
  const frameworkText = Buffer.from(".NETCoreApp,Version=v8.0", "utf8");
  const attributeValue = Buffer.concat([
    Buffer.from([1, 0, frameworkText.length]),
    frameworkText,
    Buffer.alloc(2),
  ]);
  const execution = await client.execute("inspect_managed_artifact", {});
  if (!execution.ok) throw execution.error;

  const result = asManagedResult(execution.value);
  expect(result).toMatchObject({
    attributes: [
      {
        parent_token: "0x20000001",
        constructor_token: null,
        type_name: null,
        value_length: attributeValue.length,
        value_sha256: createHash("sha256").update(attributeValue).digest("hex"),
        token: "0x0c000001",
      },
    ],
    coverage: {
      state: "partial",
    },
  });
  const attribute = result.attributes[0];
  if (attribute === undefined) throw new Error("Fixture omitted attribute");
  expect(result.coverage.issues).toEqual([
    expect.objectContaining({
      code: "invalid-row",
      scope: "metadata.CustomAttribute:0x0c000001",
      offset: attribute.row_offset + 2,
      detail: expect.stringMatching(
        /CustomAttribute.*0x13.*row 2.*table 10.*1 rows/i,
      ),
    }),
  ]);
});

it("retains U+FEFF metadata through the filesystem target and provider", async () => {
  const { client } = await managedFixture(
    buildManagedPeFixture({
      typeName: "\uFEFFProgram",
      methodName: "\uFEFFMain",
      fieldName: "\uFEFFcounter",
      references: ["\uFEFFSystem.Runtime"],
      targetFramework: "\uFEFF.NETCoreApp,Version=v8.0",
    }),
  );
  const artifact = await client.execute("inspect_managed_artifact", {});
  if (!artifact.ok) throw artifact.error;
  expect(asManagedResult(artifact.value)).toMatchObject({
    references: [expect.objectContaining({ name: "\uFEFFSystem.Runtime" })],
    target_frameworks: ["\uFEFF.NETCoreApp,Version=v8.0"],
  });
  const members = await client.execute("inspect_managed_members", {});
  if (!members.ok) throw members.error;
  expect(asManagedMemberResult(members.value)).toMatchObject({
    types: [expect.objectContaining({ name: "\uFEFFProgram" })],
    methods: [expect.objectContaining({ name: "\uFEFFMain" })],
    fields: [expect.objectContaining({ name: "\uFEFFcounter" })],
  });
});

it("keeps non-CIL implementation bytes unknown through the real file provider", async () => {
  const directory = await createTestTempDirectory("rea-managed-native-body-");
  const path = join(directory, "fixture.exe");
  const bytes = buildManagedPeFixture();
  await writeFile(path, bytes);
  const originalTarget = await parseBinaryTarget(path);
  if (!originalTarget.ok) throw originalTarget.error;
  const original = await new ManagedStaticProvider()
    .createClient(originalTarget.value)
    .execute("inspect_managed_members", {});
  if (!original.ok) throw original.error;
  const row = asManagedMemberResult(original.value).methods[0]?.row_offset;
  expect(row).toBeDefined();
  if (row === undefined) return;
  bytes.writeUInt16LE(1, row + 4);
  await writeFile(path, bytes);
  const nativeTarget = await parseBinaryTarget(path);
  if (!nativeTarget.ok) throw nativeTarget.error;
  const native = await new ManagedStaticProvider()
    .createClient(nativeTarget.value)
    .execute("inspect_managed_members", {});
  if (!native.ok) throw native.error;
  const result = asManagedMemberResult(native.value);
  expect(result.methods[0]?.body).toMatchObject({
    status: "partial",
    rva: 0x2800,
    il_sha256: null,
    anchors: [],
  });
  expect(result.call_edges).toEqual([]);
  expect(result.field_accesses).toEqual([]);
  bytes.writeUInt32LE(0, row);
  await writeFile(path, bytes);
  const absentTarget = await parseBinaryTarget(path);
  if (!absentTarget.ok) throw absentTarget.error;
  const absent = await new ManagedStaticProvider()
    .createClient(absentTarget.value)
    .execute("inspect_managed_members", {});
  if (!absent.ok) throw absent.error;
  expect(asManagedMemberResult(absent.value).methods[0]?.body.status).toBe(
    "absent",
  );
});
