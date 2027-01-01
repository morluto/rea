import { callOk, text } from "../../support/mcp/toolResult.js";
import type {
  RequestAnalysisPort,
  AnalysisClient,
  AnalysisProvider,
  CapabilityDescriptor,
  ProviderAvailability,
} from "../../../src/ports/AnalysisProvider.js";
import type { ApktoolRequest } from "../../../src/domain/apktool/apktoolResourceAnalysis.js";
import type { AdbRequest } from "../../../src/domain/adb/adbDeviceAnalysis.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import * as evidenceModule from "../../../src/domain/evidence.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { ProcessCaptureResourceScope } from "../../../src/process/capture/ProcessCaptureLifecycle.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createHash } from "node:crypto";
import {
  link,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

import { createTestBinarySession } from "../../fixtures/binarySession.js";
import type { AndroidAnalysisPort } from "../../../src/ports/android/AndroidAnalysisPort.js";
import {
  noProviderEffects,
  createFixtureProviderIdentity,
  observed as ok,
} from "../../fixtures/analysisExecution.js";
import { createServer } from "../../../src/server/createServer.js";
import { ApktoolProvider } from "../../../src/apktool/ApktoolProvider.js";
import {
  LINUX_PROCESS_OWNERSHIP_REMEDIATION,
  LinuxOwnedProcessPrerequisiteError,
  systemProcessOwnershipHost,
} from "../../../src/process/ProcessOwnershipObservation.js";
import { silentLogger } from "../../../src/logger.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { MAX_JSON_DEPTH } from "../../../src/domain/jsonValue.js";
import { parseAnalysisSnapshot } from "../../../src/domain/analysisSnapshot.js";
import { INVESTIGATION_EXAMPLES } from "../../../src/contracts/investigationExamples.js";
import {
  expandProviderCapabilities,
  toolAvailabilitySummaryInventory,
} from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { err, ok as resultOk } from "../../../src/domain/result.js";
import {
  createSessionMcpHarness,
  snapshotAndRecordUnknown,
} from "./sessionMcpHarness.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const SNAPSHOT_PROFILE = createAnalysisProfile(
  createFixtureProviderIdentity(),
  { fixture: true },
);

const resources: Array<{ close(): Promise<unknown> }> = [];
let directory: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(resources.splice(0).map((resource) => resource.close()));
  if (directory !== undefined)
    await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

describe("MCP snapshot lifecycle ordering", () => {
  async function cancelSnapshotEvidence(cache: "cold" | "warm") {
    directory = await createTestTempDirectory(
      "rea-mcp-snapshot-evidence-cancel-",
    );
    const { mcp, session, first, closed } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );
    await callOk(mcp, "open_binary", { path: first });
    const target = session.activeTarget();
    if (target === undefined) throw new Error("Missing fixture target");
    const fixtureProvider = createFixtureProviderIdentity();
    const unrelated = unknownTarget("not-observed");
    const records = Array.from({ length: 768 }, (_, index) =>
      createEvidence(cache === "cold" ? target : unrelated, fixtureProvider, {
        operation: "fixture_observation",
        parameters: { index },
        result: { index },
      }),
    );
    for (const record of records)
      expect(session.recordEvidence(record).ok).toBe(true);
    if (cache === "warm") {
      const source = createEvidence(unrelated, fixtureProvider, {
        operation: "fixture_linked_source",
        parameters: {},
        result: "source",
      });
      const intermediate = createEvidence(unrelated, fixtureProvider, {
        operation: "fixture_linked_intermediate",
        parameters: {},
        result: "intermediate",
        evidenceLinks: [source.evidence_id],
      });
      const root = createEvidence(target, fixtureProvider, {
        operation: "fixture_linked_root",
        parameters: {},
        result: "root",
        evidenceLinks: [intermediate.evidence_id],
      });
      for (const record of [source, intermediate, root])
        expect(session.recordEvidence(record).ok).toBe(true);
      expect(session.immutableEvidenceBundle()).toBe(
        session.immutableEvidenceBundle(),
      );
    }
    const ids = records.map(({ evidence_id }) => evidence_id).sort();
    const [early] = ids;
    const late = ids.at(-1);
    const path = join(directory, "analysis.json");
    await writeFile(path, "original snapshot");
    const request = {
      name: "close_binary",
      arguments: { snapshot_path: path, overwrite: true },
    };
    const controller = new AbortController();
    const readTarget = evidenceModule.evidenceFileTarget;
    const readLate = vi.fn();
    let queued = false;
    const manifest = vi
      .spyOn(evidenceModule, "evidenceFileTarget")
      .mockImplementation((evidence) => {
        const id = "evidence_id" in evidence ? evidence.evidence_id : undefined;
        if (!queued && id === early) {
          queued = true;
          setImmediate(() =>
            controller.abort(new Error("cancel snapshot Evidence preparation")),
          );
        }
        if (id === late) readLate();
        return readTarget(evidence);
      });
    onTestFinished(() => {
      controller.abort();
      manifest.mockRestore();
    });

    await expect(
      mcp.callTool(request, { signal: controller.signal }),
    ).rejects.toThrow("cancel snapshot Evidence preparation");
    const activeDocument = await mcp.callTool({
      name: "current_document",
      arguments: {},
    });
    expect(queued).toBe(true);
    expect.soft(readLate).not.toHaveBeenCalled();
    expect(await readFile(path, "utf8")).toBe("original snapshot");
    expect(activeDocument.isError).not.toBe(true);
    expect(text(activeDocument)).toContain("first.hop");
    expect(closed).toEqual([]);
    const retainedIds = session
      .recordsForAnalysis()
      .map(({ evidence_id }) => evidence_id)
      .sort();
    expect(retainedIds).toEqual(expect.arrayContaining(ids));

    readLate.mockClear();
    const saved = await mcp.callTool(request);
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
    expect(readLate).toHaveBeenCalled();
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(await readFile(path, "utf8")),
    );
    expect(
      snapshot.evidence_bundle.records.map(({ evidence_id }) => evidence_id),
    ).toEqual(
      cache === "cold"
        ? retainedIds
        : retainedIds.filter((id) => !ids.includes(id)),
    );
    expect(closed).toEqual([await realpath(first)]);
  }

  it.for(["cold", "warm"] as const)(
    "cancels %s snapshot Evidence before close",
    cancelSnapshotEvidence,
  );

  it("keeps the destination and active document when a snapshot close is cancelled before publication", async () => {
    directory = await createTestTempDirectory("rea-mcp-cancel-snapshot-");
    const { mcp, first, closed } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );
    await callOk(mcp, "open_binary", { path: first });
    await callOk(mcp, "current_document", {});
    const snapshotPath = join(directory, "analysis.json");
    await writeFile(snapshotPath, "original snapshot");

    const publication = phaseGate();
    const verify = OwnedStagedOutput.prototype.assertReadyForPublication;
    const verification = vi
      .spyOn(OwnedStagedOutput.prototype, "assertReadyForPublication")
      .mockImplementationOnce(async function (this: OwnedStagedOutput, path) {
        await verify.call(this, path);
        await publication.hold();
      });
    const controller = new AbortController();
    onTestFinished(() => {
      controller.abort();
      publication.release();
      verification.mockRestore();
    });

    const request = {
      name: "close_binary",
      arguments: { snapshot_path: snapshotPath, overwrite: true },
    };
    const closing = mcp.callTool(request, { signal: controller.signal });
    await publication.reached(closing, "snapshot ready for publication");
    const rejected = expect(closing).rejects.toMatchObject({
      message: expect.stringContaining("cancel snapshot publication"),
    });
    controller.abort(new Error("cancel snapshot publication"));
    await rejected;
    await mcp.ping();
    publication.release();

    const activeDocument = await mcp.callTool({
      name: "current_document",
      arguments: {},
    });
    expect.soft(await readFile(snapshotPath, "utf8")).toBe("original snapshot");
    expect.soft(activeDocument.isError).not.toBe(true);
    expect.soft(text(activeDocument)).toContain("first.hop");
    expect.soft(closed).toEqual([]);

    const saved = await mcp.callTool(request);
    expect(saved.isError).not.toBe(true);
    expect(structured(saved).result).toMatchObject({ path: snapshotPath });
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    );
    expect(snapshot.target.identity.sha256).toBe(
      createHash("sha256")
        .update(await readFile(first))
        .digest("hex"),
    );
    expect(closed).toEqual([await realpath(first)]);
  });

  it("saves earlier in-flight observations, blocks later calls, and preserves the session on write failure", async () => {
    directory = await createTestTempDirectory("rea-mcp-snapshot-order-");
    const sessionObservation = phaseGate<void, ReturnType<typeof ok>>();
    const { mcp, first, closed } = await createSessionMcpHarness(
      directory,
      (closed) => {
        const base = provider(closed);
        return {
          ...base,
          capabilities: () =>
            base.capabilities().map((capability) => ({
              ...capability,
              operation: "address_name",
            })),
          createClient: (target) => ({
            ...client(target.path, closed),
            execute: (name) => {
              if (name === "health") return Promise.resolve(ok(null));
              return sessionObservation.hold();
            },
          }),
        };
      },
      resources,
    );
    expect(
      (await mcp.callTool({ name: "open_binary", arguments: { path: first } }))
        .isError,
    ).not.toBe(true);
    const observation = mcp.callTool({
      name: "address_name",
      arguments: { address: "0x1000", document: "fixture" },
    });
    onTestFinished(() => sessionObservation.release(ok(first)));
    await sessionObservation.reached(observation, "session observation");
    const snapshotPath = join(directory, "analysis.json");
    const closing = mcp.callTool({
      name: "close_binary",
      arguments: { snapshot_path: snapshotPath },
    });
    const later = mcp.callTool({
      name: "address_name",
      arguments: { address: "0x1001", document: "fixture" },
    });
    expect(
      structured(await mcp.callTool({ name: "binary_session", arguments: {} }))
        .result,
    ).toMatchObject({ open: true });
    expect(closed).toEqual([]);
    sessionObservation.release(ok(first));
    expect((await observation).isError).not.toBe(true);
    expect((await closing).isError).not.toBe(true);
    expect(parseMcpToolError(await later)).toMatchObject({
      error: { code: "target_unavailable" },
    });
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    );
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]?.execution.result).toBe(first);
    expect(
      snapshot.evidence_bundle.records.some(
        (record) =>
          record.operation === "address_name" &&
          record.normalized_result === first,
      ),
    ).toBe(true);

    expect(
      (await mcp.callTool({ name: "open_binary", arguments: { path: first } }))
        .isError,
    ).not.toBe(true);
    const bytes = await readFile(snapshotPath);
    expect(
      parseMcpToolError(
        await mcp.callTool({
          name: "close_binary",
          arguments: { snapshot_path: snapshotPath },
        }),
      ),
    ).toMatchObject({
      error: {
        code: "invalid_request",
        details: { operation: "write", reason: "exists", path: snapshotPath },
      },
    });
    expect(Buffer.compare(await readFile(snapshotPath), bytes)).toBe(0);
    expect(
      (
        await mcp.callTool({
          name: "address_name",
          arguments: { address: "0x1000", document: "fixture" },
        })
      ).isError,
    ).not.toBe(true);
    expect(
      structured(await mcp.callTool({ name: "binary_session", arguments: {} }))
        .result,
    ).toMatchObject({ open: true });
    await writeFile(snapshotPath, "stale snapshot");
    const overwritten = await mcp.callTool({
      name: "close_binary",
      arguments: { snapshot_path: snapshotPath, overwrite: true },
    });
    const written = await readFile(snapshotPath);
    expect(Buffer.compare(written, bytes)).toBe(0);
    expect(structured(overwritten).result).toEqual({
      path: snapshotPath,
      bytes: written.byteLength,
      primitive_entries: 1,
      workflow_entries: 0,
      evidence_records: 1,
    });
    const rewritten = parseAnalysisSnapshot(
      JSON.parse(written.toString("utf8")),
    );
    expect(
      rewritten.entries.map((entry) => [
        entry.operation,
        entry.execution.result,
      ]),
    ).toEqual([["address_name", first]]);
  });
});

describe("MCP output files never replace the open target", () => {
  it("refuses overwrite: true when the destination is the open target or a hard link to it, for every session writer", async () => {
    const root = await createTestTempDirectory("rea-mcp-protect-target-");
    const owned: Array<{ close(): Promise<unknown> }> = [];
    try {
      const { mcp, first } = await createSessionMcpHarness(
        root,
        provider,
        owned,
      );
      await callOk(mcp, "open_binary", { path: first });
      const alias = join(root, "alias.hop");
      await link(first, alias);
      const original = await readFile(first);
      for (const destination of [first, alias])
        for (const [name, args] of [
          ["close_binary", { snapshot_path: destination, overwrite: true }],
          ["reset_investigation", { save_path: destination, overwrite: true }],
          ["export_evidence_bundle", { path: destination, overwrite: true }],
        ] as const) {
          const refusal = `${destination} is the open analysis target; choose another destination.`;
          expect(
            parseMcpToolError(await mcp.callTool({ name, arguments: args })),
            `${name} ${destination}`,
          ).toMatchObject({
            error: {
              code: "invalid_request",
              message: refusal,
              remediation: { action: refusal },
              details: {
                operation: "write",
                reason: "exists",
                path: destination,
              },
            },
          });
          for (const path of [first, alias])
            expect(
              Buffer.compare(await readFile(path), original),
              `${name} ${destination} left ${path}`,
            ).toBe(0);
        }
      expect(
        structured(
          await mcp.callTool({ name: "binary_session", arguments: {} }),
        ).result,
      ).toMatchObject({ open: true });
    } finally {
      await Promise.all(owned.map((resource) => resource.close()));
    }
  });
});

describe("public provider availability", () => {
  it("reports ADB and Apktool host probes in the public session inventory", async () => {
    const closed: string[] = [];
    const session = createTestBinarySession(provider(closed));
    const available: ProviderAvailability = {
      status: "available",
      code: null,
      reason: null,
      diagnostics: { version: "1.0.41" },
    };
    const unavailable: ProviderAvailability = {
      status: "unavailable",
      code: "unsupported_version",
      reason: "Apktool 2.6.3 is older than the supported minimum 2.7.0.",
      remediation: "Use Apktool 2.7.0 or newer.",
      diagnostics: { minimum_version: "2.7.0" },
    };
    const adbDeviceAnalysis: RequestAnalysisPort<AdbRequest> = {
      inspectAvailability: async () => available,
      close: async () => {},
      execute: async () => ok(null),
    };
    const apktoolAnalysis: RequestAnalysisPort<ApktoolRequest> = {
      inspectAvailability: async () => unavailable,
      close: async () => {},
      execute: async () => ok(null),
    };
    const server = createServer(
      { kind: "session", session },
      { adbDeviceAnalysis, apktoolAnalysis, logger: silentLogger },
    );
    const mcp = await connectFixtureClient(
      server,
      {
        name: "provider-host-readiness",
        version: "1.0.0",
      },
      resources,
    );

    const status = structured(
      await mcp.callTool({ name: "binary_session", arguments: {} }),
    );
    const availability = toolAvailabilitySummaryInventory.parse(
      (status.result as { tool_availability: unknown }).tool_availability,
    );
    expect(
      availability.groups.find(({ names }) =>
        names.includes("inspect_adb_client"),
      ),
    ).toMatchObject({ available: true, reason: "available" });
    expect(
      availability.groups.find(({ names }) =>
        names.includes("inspect_apktool_client"),
      ),
    ).toMatchObject({
      available: false,
      reason: "provider_unavailable",
      remediation: "Use Apktool 2.7.0 or newer.",
    });
  });
});

describe("owned-process prerequisite during status discovery", () => {
  it.skipIf(process.platform === "win32")(
    "keeps every other provider's status when the Apktool probe cannot prepare an owned child",
    async () => {
      directory = await createTestTempDirectory("rea-mcp-ps-prerequisite-");
      const launcher = join(directory, "apktool");
      await writeFile(launcher, "#!/bin/sh\nprintf '2.9.3\\n'\n", {
        mode: 0o755,
      });
      const apktoolAnalysis = new ApktoolProvider({
        environment: { REA_APKTOOL_COMMAND: launcher },
      });
      vi.spyOn(systemProcessOwnershipHost, "prepare").mockImplementation(
        async () => {
          throw new LinuxOwnedProcessPrerequisiteError(
            new Error("spawn ps ENOENT"),
          );
        },
      );
      const adbDeviceAnalysis: RequestAnalysisPort<AdbRequest> = {
        inspectAvailability: async () => ({
          status: "available",
          code: null,
          reason: null,
          diagnostics: { version: "1.0.41" },
        }),
        close: async () => {},
        execute: async () => ok(null),
      };
      const closed: string[] = [];
      const session = createTestBinarySession(provider(closed));
      const server = createServer(
        { kind: "session", session },
        { adbDeviceAnalysis, apktoolAnalysis, logger: silentLogger },
      );
      const mcp = await connectFixtureClient(
        server,
        { name: "ps-prerequisite", version: "1.0.0" },
        resources,
      );
      resources.push(apktoolAnalysis);

      const reply = await mcp.callTool({
        name: "binary_session",
        arguments: {},
      });
      expect(reply.isError ?? false).toBe(false);
      const status = structured(reply);
      const availability = toolAvailabilitySummaryInventory.parse(
        (status.result as { tool_availability: unknown }).tool_availability,
      );
      const apktool = availability.groups.find(({ names }) =>
        names.includes("inspect_apktool_client"),
      );
      expect(apktool).toMatchObject({
        available: false,
        reason: "provider_unavailable",
      });
      expect(apktool?.remediation).toBe(LINUX_PROCESS_OWNERSHIP_REMEDIATION);
      expect(
        availability.groups.find(({ names }) =>
          names.includes("inspect_adb_client"),
        ),
      ).toMatchObject({ available: true, reason: "available" });
    },
  );
});

describe("target-free MCP fixture host isolation", () => {
  it("uses fixed unavailable ports instead of probing installed Android tools", async () => {
    directory = await createTestTempDirectory("rea-mcp-host-isolation-");
    const { mcp } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );

    const status = structured(
      await mcp.callTool({ name: "binary_session", arguments: {} }),
    );
    const availability = toolAvailabilitySummaryInventory.parse(
      (status.result as { tool_availability: unknown }).tool_availability,
    );
    for (const name of [
      "inspect_android_package",
      "inspect_adb_client",
      "inspect_apktool_client",
    ]) {
      expect(
        availability.groups.find((group) => group.names.includes(name)),
      ).toMatchObject({ available: false, reason: "provider_missing" });
    }
  });
});

describe("target-free MCP lifecycle", () => {
  it("takes the session snapshot after Android readiness inspection completes", async () => {
    directory = await createTestTempDirectory("rea-mcp-status-readiness-");
    const targetPath = join(directory, "target.hop");
    await writeFile(targetPath, "fixture target");
    const readiness = phaseGate<void, ProviderAvailability>();
    const closed: string[] = [];
    const session = createTestBinarySession(provider(closed));
    const androidAnalysis: AndroidAnalysisPort = {
      inspectAvailability: () => {
        return readiness.hold();
      },
      close: () => Promise.resolve(),
      execute: () => Promise.resolve(ok(null)),
    };
    const server = createServer(
      { kind: "session", session },
      {
        androidAnalysis,
        logger: silentLogger,
      },
    );
    const mcp = await connectFixtureClient(
      server,
      { name: "status-readiness", version: "1.0.0" },
      resources,
    );

    onTestFinished(() =>
      readiness.release({
        status: "available",
        code: null,
        reason: null,
        diagnostics: { configured: true },
      }),
    );
    const status = mcp.callTool({ name: "binary_session", arguments: {} });
    await readiness.reached(status, "provider readiness");
    expect((await session.open(targetPath)).ok).toBe(true);
    readiness.release({
      status: "available",
      code: null,
      reason: null,
      diagnostics: { configured: true },
    });

    expect(structured(await status).result).toMatchObject({
      open: true,
      path: targetPath,
    });
  });

  it("reopens replaced content at one canonical path through MCP", async () => {
    directory = await createTestTempDirectory("rea-mcp-replaced-target-");
    const targetPath = join(directory, "mutable.hop");
    await writeFile(targetPath, "first");
    const closed: string[] = [];
    const session = createTestBinarySession(provider(closed), {
      resolveAnalysisProfile: () =>
        Promise.resolve(resultOk({ profile: SNAPSHOT_PROFILE })),
    });
    const server = createServer(
      { kind: "session", session },
      { logger: silentLogger },
    );
    const mcp = await connectFixtureClient(
      server,
      { name: "replaced-target", version: "1.0.0" },
      resources,
    );

    const first = structured(
      await mcp.callTool({
        name: "open_binary",
        arguments: { path: targetPath },
      }),
    ).result;
    expect(
      (await mcp.callTool({ name: "current_document", arguments: {} })).isError,
    ).not.toBe(true);
    await writeFile(targetPath, "second");
    const second = structured(
      await mcp.callTool({
        name: "open_binary",
        arguments: { path: targetPath },
      }),
    ).result;

    const canonicalTargetPath = await realpath(targetPath);
    expect(first).toMatchObject({ path: canonicalTargetPath });
    expect(second).toMatchObject({ path: canonicalTargetPath });
    expect(z.object({ sha256: z.string() }).parse(second).sha256).not.toBe(
      z.object({ sha256: z.string() }).parse(first).sha256,
    );
    expect(closed).toEqual([canonicalTargetPath]);
    expect(
      z
        .object({
          result: z.object({ path: z.string(), sha256: z.string() }),
        })
        .parse(
          structured(
            await mcp.callTool({
              name: "binary_session",
              arguments: {},
            }),
          ),
        ).result,
    ).toEqual({
      path: canonicalTargetPath,
      sha256: z.object({ sha256: z.string() }).parse(second).sha256,
    });
  });
});

describe("snapshot receipt after MCP cleanup", () => {
  it.each([false, true])(
    "retains the saved snapshot receipt when process cleanup fails (session failure=%s)",
    async (sessionFailure) => {
      directory = await createTestTempDirectory(
        "rea-mcp-snapshot-process-cleanup-",
      );
      const cleanupObservation = createEvidence(
        unknownTarget("not-observed"),
        { id: "fixture", name: "Fixture", version: "1" },
        { operation: "health", parameters: {}, result: "cleanup facts" },
      );
      const { mcp, first } = await createSessionMcpHarness(
        directory,
        (closed) => {
          const base = provider(closed);
          return {
            ...base,
            createClient: (target, options) => {
              const active = base.createClient(target, options);
              let failed = false;
              return {
                ...active,
                close: async () => {
                  if (sessionFailure && !failed) {
                    failed = true;
                    return err(
                      new ProviderCleanupError(
                        "fixture",
                        ["fixture child"],
                        {},
                        { partialObservation: cleanupObservation },
                      ),
                    );
                  }
                  return active.close();
                },
              };
            },
          };
        },
        resources,
      );
      const opened = await mcp.callTool({
        name: "open_binary",
        arguments: { path: first },
      });
      expect(opened.isError).not.toBe(true);
      expect(
        (await mcp.callTool({ name: "current_document", arguments: {} }))
          .isError,
      ).not.toBe(true);
      const cleanup = vi
        .spyOn(ProcessCaptureResourceScope.prototype, "retryCleanup")
        .mockRejectedValueOnce(new Error("Process cleanup failed"));
      const path = join(directory, "saved.json");
      const result = await mcp.callTool({
        name: "close_binary",
        arguments: { snapshot_path: path },
      });
      expect(result.isError).toBe(true);
      const committed = await readFile(path);
      expect(
        parseMcpToolError(result).error.details?.partial_observation,
      ).toEqual({
        saved_snapshot: {
          path,
          bytes: committed.byteLength,
          primitive_entries: 0,
          workflow_entries: 0,
          evidence_records: 1,
        },
        ...(sessionFailure ? { cleanup_observation: cleanupObservation } : {}),
      });
      cleanup.mockRestore();
      expect(
        (await mcp.callTool({ name: "close_binary", arguments: {} })).isError,
      ).not.toBe(true);
      expect((await readFile(path)).equals(committed)).toBe(true);
    },
  );
});

describe("target-free MCP workflow", () => {
  it("reports no-target, opens, analyzes, switches, reports status, and closes", async () => {
    directory = await createTestTempDirectory("rea-mcp-session-");
    const lifecycle = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );
    const { mcp, first, second, closed } = lifecycle;

    const beforeTools = (await mcp.listTools()).tools;
    const beforeNames = beforeTools.map(({ name }) => name);
    expect(beforeNames).toContain("inspect_artifact");
    expect(beforeNames).toContain("open_binary");
    expect(beforeNames).toContain("binary_session");
    expect(beforeNames).toContain("current_document");
    expect(beforeNames).toContain("capture_process_scenario");
    expect(
      (await mcp.callTool({ name: "open_binary", arguments: { path: first } }))
        .isError,
    ).not.toBe(true);
    const openedStatus = structured(
      await mcp.callTool({ name: "binary_session", arguments: {} }),
    );
    expect(openedStatus).toMatchObject({
      result: { path: await realpath(first) },
    });
    const sessionStatus =
      toolContract("binary_session").outputSchema.parse(openedStatus);
    expect(
      expandProviderCapabilities(sessionStatus.result.capabilities).map(
        ({ operation }) => operation,
      ),
    ).not.toContain("inventory_artifact");
    expect(
      text(await mcp.callTool({ name: "current_document", arguments: {} })),
    ).toContain("first.hop");
    const { recordedUnknown } = await snapshotAndRecordUnknown(
      lifecycle,
      directory,
    );
    const resolved = await mcp.callTool({
      name: "update_unknown",
      arguments: {
        unknown_id: recordedUnknown.unknown_id,
        expected_revision: 1,
        status: "resolved",
        severity: "medium",
        supporting_evidence_ids: [],
        contradicting_evidence_ids: [],
        required_authority: "controlled-replay",
        required_confidence: "observed",
        required_environment: null,
        recommended_probes: [],
        relationships: [],
        resolution: {
          disposition: "out-of-scope",
          rationale: "Operator explicitly excluded this branch from scope.",
          evidence_ids: [],
        },
      },
    });
    expect(resolved.isError).not.toBe(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(
      structured(
        await mcp.callTool({
          name: "verify_unknown_resolution",
          arguments: { unknown_id: recordedUnknown.unknown_id },
        }),
      ).result,
    ).toMatchObject({ valid: true, truthVerified: false });
    await callOk(mcp, "open_binary", { path: second });
    expect(closed.some((path) => path.endsWith("first.hop"))).toBe(true);
    expect(
      text(await mcp.callTool({ name: "binary_session", arguments: {} })),
    ).toContain("second.hop");
    const snapshotPath = join(directory, "analysis.json");
    expect(
      structured(
        await mcp.callTool({
          name: "close_binary",
          arguments: { snapshot_path: snapshotPath },
        }),
      ).result,
    ).toMatchObject({
      path: snapshotPath,
      primitive_entries: 0,
      workflow_entries: 0,
      evidence_records: 0,
    });
    expect(JSON.parse(await readFile(snapshotPath, "utf8"))).toMatchObject({
      evidence_bundle: { records: [], unknowns: [] },
    });
    expect(
      text(await mcp.callTool({ name: "binary_session", arguments: {} })),
    ).toContain('"open":false');
    const sha256 = async (path: string) =>
      createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
    const [firstSha256, secondSha256] = await Promise.all([
      sha256(first),
      sha256(second),
    ]);
    expect(
      parseMcpToolError(
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: first, snapshot_path: snapshotPath },
        }),
      ),
    ).toMatchObject({
      error: {
        code: "evidence_integrity_mismatch",
        details: {
          binding_mismatch: {
            target: {
              snapshot: { identity: { sha256: secondSha256 } },
              selected: { identity: { sha256: firstSha256 } },
            },
          },
        },
      },
    });
    expect(
      structured(await mcp.callTool({ name: "list_unknowns", arguments: {} }))
        .result,
    ).toMatchObject({
      items: [
        {
          unknown_id: recordedUnknown.unknown_id,
          revision: 2,
          status: "resolved",
        },
      ],
    });
    expect(
      (
        await mcp.callTool({
          name: "open_binary",
          arguments: { path: second, snapshot_path: snapshotPath },
        })
      ).isError,
    ).not.toBe(true);
    await mcp.callTool({ name: "close_binary", arguments: {} });
  });
});

describe("MCP snapshot open ordering", () => {
  it("keeps a snapshot open ahead of later reads and closes on the same connection", async () => {
    directory = await createTestTempDirectory("rea-mcp-snapshot-open-order-");
    const { mcp, first, second } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );
    const snapshotPath = join(directory, "analysis.json");
    await callOk(mcp, "open_binary", { path: second });
    expect(
      (
        await mcp.callTool({
          name: "close_binary",
          arguments: { snapshot_path: snapshotPath },
        })
      ).isError,
    ).not.toBe(true);
    await callOk(mcp, "open_binary", { path: first });

    const opening = mcp.callTool({
      name: "open_binary",
      arguments: { path: second, snapshot_path: snapshotPath },
    });
    const reading = mcp.callTool({ name: "current_document", arguments: {} });
    const closing = mcp.callTool({ name: "close_binary", arguments: {} });

    expect((await opening).isError, JSON.stringify(await opening)).not.toBe(
      true,
    );
    expect(text(await reading)).toContain("second.hop");
    expect((await closing).isError).not.toBe(true);
    expect(
      text(await mcp.callTool({ name: "binary_session", arguments: {} })),
    ).toContain('"open":false');
  });
});

describe("session filesystem path boundaries over MCP", () => {
  it("rejects relative snapshot and export paths with an absolute-path error", async () => {
    directory = await createTestTempDirectory("rea-mcp-path-boundary-");
    const { mcp, first } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );

    const exported = await mcp.callTool({
      name: "export_evidence_bundle",
      arguments: { path: "relative-bundle.json" },
    });
    expect(parseMcpToolError(exported).error).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "export_evidence_bundle",
        issues: [
          expect.objectContaining({
            path: ["path"],
            reason: "invalid_format",
            expected: "regex",
          }),
        ],
      },
    });

    const opened = await mcp.callTool({
      name: "open_binary",
      arguments: { path: first },
    });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const closed = await mcp.callTool({
      name: "close_binary",
      arguments: { snapshot_path: "relative-analysis.json" },
    });
    expect(parseMcpToolError(closed).error).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "close_binary",
        issues: [
          expect.objectContaining({
            path: ["snapshot_path"],
            reason: "invalid_format",
            expected: "regex",
          }),
        ],
      },
    });
    await mcp.callTool({ name: "close_binary", arguments: {} });
  });
});

describe("json depth bounds over MCP", () => {
  it("preserves source integrity and nesting-limit diagnostics for borrowed parameters", async () => {
    directory = await createTestTempDirectory("rea-mcp-depth-bound-");
    const createClient = vi.fn<AnalysisProvider["createClient"]>(() => {
      throw new Error("Offline comparison must not open a provider");
    });
    const { mcp } = await createSessionMcpHarness(
      directory,
      (closed) => ({ ...provider(closed), createClient }),
      resources,
      4_096,
    );
    const input = INVESTIGATION_EXAMPLES.compare_process_captures;
    const baseline = await mcp.callTool({
      name: "compare_process_captures",
      arguments: input,
    });
    expect(baseline.isError, JSON.stringify(baseline)).not.toBe(true);
    let value: unknown = 1;
    for (let index = 0; index <= MAX_JSON_DEPTH; index += 1)
      value = { nested: value };
    const result = await mcp.callTool({
      name: "compare_process_captures",
      arguments: {
        left: {
          ...input.left,
          parameters: { attack: value },
        },
        right: input.right,
      },
    });
    expect(result.isError, JSON.stringify(result.content)).toBe(true);
    expect(parseMcpToolError(result)).toMatchObject({
      error: {
        code: "evidence_integrity_mismatch",
        category: "integrity_mismatch",
        message: expect.stringContaining(
          `maximum nesting depth of ${MAX_JSON_DEPTH}`,
        ),
        details: {
          reason: "left Evidence failed validation",
          side: "left",
          issue_path: ["parameters"],
        },
      },
    });
    const recovered = await mcp.callTool({
      name: "compare_process_captures",
      arguments: input,
    });
    expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(true);
    expect(recovered.structuredContent).toEqual(baseline.structuredContent);
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("MCP dsym_path companion lifecycle", () => {
  it("validates dsym_path through open_binary, surfaces debug_companion in binary_session, and persists it to snapshots", async () => {
    directory = await createTestTempDirectory("rea-mcp-dsym-session-");
    const { mcp } = await createSessionMcpHarness(
      directory,
      provider,
      resources,
    );
    const uuid = "11111111222233334444555555555555";
    const thinMacho = (): Buffer => {
      const bytes = Buffer.alloc(56);
      bytes.writeUInt32LE(0xfeedfacf, 0);
      bytes.writeUInt32LE(0x01000007, 4);
      bytes.writeUInt32LE(3, 8);
      bytes.writeUInt32LE(2, 12);
      bytes.writeUInt32LE(1, 16);
      bytes.writeUInt32LE(24, 20);
      bytes.writeUInt32LE(0x1b, 32);
      bytes.writeUInt32LE(24, 36);
      Buffer.from(uuid, "hex").copy(bytes, 40);
      return bytes;
    };
    const targetPath = join(directory, "pair");
    await writeFile(targetPath, thinMacho());
    const nonDsym = join(directory, "pair-nosuffix");
    await mkdir(join(nonDsym, "Contents", "Resources", "DWARF"), {
      recursive: true,
    });
    await writeFile(
      join(nonDsym, "Contents", "Resources", "DWARF", "pair"),
      thinMacho(),
    );
    const rejected = await mcp.callTool({
      name: "open_binary",
      arguments: { path: targetPath, dsym_path: nonDsym },
    });
    expect(rejected.isError).toBe(true);
    expect(parseMcpToolError(rejected)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          constraint: "debug_companion_rejected",
          diagnostics: {
            dsym_path: nonDsym,
            rejection: "not_dsym_bundle",
          },
        },
      },
    });

    const validBundle = join(directory, "selected.dSYM");
    await mkdir(join(validBundle, "Contents", "Resources", "DWARF"), {
      recursive: true,
    });
    await writeFile(
      join(validBundle, "Contents", "Resources", "DWARF", "pair"),
      thinMacho(),
    );
    const trailingDsym = `${validBundle}/`;
    const opened = await mcp.callTool({
      name: "open_binary",
      arguments: { path: targetPath, dsym_path: trailingDsym },
    });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    const parsedOpened = toolContract("open_binary").outputSchema.parse(
      opened.structuredContent,
    );
    const expectedCompanion = {
      source_path: trailingDsym,
      uuid: "11111111-2222-3333-4444-555555555555",
      member_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    };
    expect(parsedOpened.result).toMatchObject({
      format: "mach-o",
      debug_companion: expectedCompanion,
    });

    const sessionState = await mcp.callTool({
      name: "binary_session",
      arguments: {},
    });
    expect(sessionState.isError).not.toBe(true);
    const parsedSession = toolContract("binary_session").outputSchema.parse(
      sessionState.structuredContent,
    );
    expect(parsedSession.result).toMatchObject({
      open: true,
      format: "mach-o",
      debug_companion: expectedCompanion,
    });

    const snapshotPath = join(directory, "companion-snapshot.json");
    const closed = await mcp.callTool({
      name: "close_binary",
      arguments: { snapshot_path: snapshotPath },
    });
    expect(closed.isError, JSON.stringify(closed.content)).not.toBe(true);
    toolContract("close_binary").outputSchema.parse(closed.structuredContent);
    const persisted = parseAnalysisSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    );
    expect(persisted.target).toMatchObject({
      kind: "executable",
      identity: { format: "mach-o" },
      debug_companion: expectedCompanion,
    });
  });
});

const client = (path: string, closed: string[]): AnalysisClient => ({
  execute: (name) =>
    Promise.resolve(
      ok(name === "health" ? null : name === "current_document" ? path : null),
    ),
  close: () => {
    closed.push(path);
    return Promise.resolve(resultOk(null));
  },
});

const provider = (closed: string[]): AnalysisProvider => {
  const identity = createFixtureProviderIdentity();
  const capability: CapabilityDescriptor = {
    provider: identity,
    operation: "current_document",
    available: true,
    reason: null,
    effects: noProviderEffects(),
    limitations: [],
  };
  return {
    identity: () => identity,
    capabilities: () => [capability],
    createClient: (target) => client(target.path, closed),
  };
};

const structured = (result: CallToolResult): Record<string, unknown> => {
  if (result.isError === true) return parseMcpToolError(result);
  if (
    typeof result.structuredContent !== "object" ||
    result.structuredContent === null
  )
    throw new Error(
      `missing structured result: ${JSON.stringify(result.content)}`,
    );
  return z.record(z.string(), z.unknown()).parse(result.structuredContent);
};
