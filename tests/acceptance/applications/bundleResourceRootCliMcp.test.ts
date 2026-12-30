import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { evidenceBundleSchema } from "../../../src/domain/evidenceBundle.js";
import { build } from "plist";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";

import { sqliteDatabaseCapability } from "../../../src/application/sqlite/SqliteDatabaseCapability.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { DirectoryArtifactReader } from "../../../src/resources/index.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { parseMcpEvidenceBundle } from "../../fixtures/mcpEvidenceBundle.js";
import { cliTest } from "../../support/cli/cliFixture.js";
import { phaseGate, settledCause } from "../../support/lifecycleHarness.js";
import { openBundleResourcesTarget } from "../../support/mcp/artifactSession.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const resourceOperations = [
  "inspect_plist",
  "decode_interface_builder",
  "inspect_asset_catalog",
  "inspect_keyed_archive",
] as const;

const expectUnsupportedArtifactOperations = (content: unknown) => {
  const parsed = toolContract("binary_session").outputSchema.parse(content);
  for (const name of ["extract_artifact", "trace_dylib_resolution"])
    expect(
      parsed.result.tool_availability.groups.find((group) =>
        group.names.includes(name),
      ),
    ).toMatchObject({
      available: false,
      reason: "target_unsupported",
      remediation: expect.stringContaining("open_binary"),
    });
};

const expectIndependentResourceWorkflows = async (
  call: Awaited<ReturnType<typeof connectLocalToolsMcp>>["call"],
  root: string,
  firstBundle: string,
): Promise<void> => {
  for (const detail of ["summary", "complete"] as const) {
    const status = await call("binary_session", { detail });
    expectUnsupportedArtifactOperations(status.structuredContent);
    const parsed = toolContract("binary_session").outputSchema.parse(
      status.structuredContent,
    );
    for (const name of ["inspect_desktop_application", "inspect_artifact"])
      expect(
        parsed.result.tool_availability.groups.find((group) =>
          group.names.includes(name),
        ),
      ).toMatchObject({ available: true });
  }
  const capability = sqliteDatabaseCapability(process.versions.node);
  const status = await call("binary_session", { detail: "complete" });
  const parsed = toolContract("binary_session").outputSchema.parse(
    status.structuredContent,
  );
  expect(
    parsed.result.tool_availability.groups.find((group) =>
      group.names.includes("inspect_sqlite_database"),
    ),
  ).toMatchObject(
    capability.available
      ? { available: true }
      : {
          available: false,
          reason: "provider_unavailable",
          remediation: capability.reason,
        },
  );
  const desktop = await call("inspect_desktop_application", {
    path: firstBundle,
  });
  expect(desktop.isError, JSON.stringify(desktop)).not.toBe(true);
  const inventory = await call("inspect_artifact", {
    path: firstBundle,
    detail: "summary",
  });
  expect(inventory.isError, JSON.stringify(inventory)).not.toBe(true);
  if (!capability.available) return;
  const databasePath = join(root, "fixture.sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(databasePath);
  database.exec("CREATE TABLE records (id INTEGER PRIMARY KEY)");
  database.close();
  const result = await call("inspect_sqlite_database", { path: databasePath });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
};

cliTest.skipIf(process.platform !== "darwin")(
  "inspects a keyless app resource root through the compiled CLI",
  async ({ cli }) => {
    const temporaryRoot = await createTestTempDirectory(
      "rea-bundle-resource-acceptance-",
    );
    const firstBundle = await createKeylessBundle(temporaryRoot, "First");

    for (const scenario of cliScenarios(firstBundle)) {
      const response = await cli.run({
        arguments: [...scenario.arguments, "--json"],
        environment: { REA_LOG_LEVEL: "silent" },
      });
      expect(
        response.exitCode,
        `${scenario.operation}: ${response.stdout} ${response.stderr}`,
      ).toBe(0);
      expectResourceEvidence(response.json, scenario.operation, firstBundle);
    }
  },
);

cliTest(
  "inspects a keyed archive from a bundle with an empty Info.plist",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-keyless-archive-");
    const bundle = await createKeylessBundle(root, "Archive");
    await writeFile(join(bundle, "Info.plist"), "<plist><dict/></plist>");
    const archive = "Resources/Archive.plist";
    const reply = await cli.run({
      arguments: ["inspect-keyed-archive", bundle, archive, "--json"],
      environment: { REA_LOG_LEVEL: "silent" },
    });
    expect(reply.exitCode, `${reply.stdout} ${reply.stderr}`).toBe(0);
    expect(
      expectResourceEvidence(reply.json, "inspect_keyed_archive", bundle)
        .normalized_result,
    ).toMatchObject({
      archive_path: archive,
      objects: expect.arrayContaining([
        expect.objectContaining({ value: "resource-only-value" }),
      ]),
    });
  },
);

cliTest.skipIf(process.platform !== "darwin")(
  "retains and switches keyless resource sessions through stdio MCP",
  async () => {
    const root = await createTestTempDirectory(
      "rea-resource-session-acceptance-",
    );
    const firstBundle = await createKeylessBundle(root, "First");
    const secondBundle = await createKeylessBundle(root, "Second");
    const { call } = await connectLocalToolsMcp();
    const opened = await call("open_bundle_resources", { path: firstBundle });
    expect(opened.isError).not.toBe(true);
    expect(
      toolContract("open_bundle_resources").outputSchema.parse(
        opened.structuredContent,
      ),
    ).toMatchObject({
      result: {
        caller_path: firstBundle,
        canonical_path: firstBundle,
        executable_sha256: null,
      },
    });

    const firstStatus = await call("binary_session", {});
    expect(firstStatus.isError).not.toBe(true);
    expect(
      toolContract("binary_session").outputSchema.parse(
        firstStatus.structuredContent,
      ),
    ).toMatchObject({
      result: {
        open: true,
        session_kind: "bundle_resources",
        analysis_provider_binding: null,
        analysis_provider_candidates: [],
        resource_root: {
          canonical_path: firstBundle,
          executable_sha256: null,
        },
      },
    });

    await expectIndependentResourceWorkflows(call, root, firstBundle);
    for (const [name, input] of [
      ["inspect_artifact", {}],
      ["extract_artifact", { integrity_policy: "fail" }],
      ["trace_dylib_resolution", { roots: ["Absent"] }],
    ] as const) {
      const refused = await call(name, input);
      expect(refused.isError).toBe(true);
      expect(errorBody(refused)).toMatchObject({
        error: { code: "capability_unavailable" },
      });
    }
    const afterRefusals = await call("binary_session", { detail: "complete" });
    expectUnsupportedArtifactOperations(afterRefusals.structuredContent);
    const refusedSnapshot = await call("close_binary", {
      snapshot_path: join(root, "snapshot.json"),
    });
    expect(refusedSnapshot.isError).toBe(true);
    expect(errorBody(refusedSnapshot)).toMatchObject({
      error: {
        code: "invalid_request",
        category: "invalid_input",
        retryable: false,
        remediation: {
          action:
            "Call close_binary without snapshot_path to close this resource-only session.",
        },
      },
    });
    await expect(lstat(join(root, "snapshot.json"))).rejects.toThrow("ENOENT");
    for (const operation of resourceOperations) {
      const arguments_ =
        operation === "inspect_keyed_archive"
          ? { path: "Resources/Archive.plist" }
          : {};
      const response = await call(operation, arguments_);
      expect(response.isError, operation).not.toBe(true);
      const evidence = expectResourceEvidence(
        response.structuredContent,
        operation,
        firstBundle,
      );
      if (operation === "inspect_keyed_archive")
        expect(evidence.normalized_result).toMatchObject({
          archive_path: "Resources/Archive.plist",
          objects: expect.arrayContaining([
            expect.objectContaining({ value: "resource-only-value" }),
          ]),
        });
    }

    const retained = await call("get_evidence_bundle", {});
    expect(retained.isError).not.toBe(true);
    const evidenceBundle = evidenceBundleSchema.parse(
      toolContract("get_evidence_bundle").outputSchema.parse(
        retained.structuredContent,
      ).result,
    );
    for (const operation of resourceOperations) {
      const record = evidenceBundle.records.find(
        (record) => record.operation === operation,
      );
      expectResourceEvidence(record, operation, firstBundle);
    }

    const switched = await call("open_bundle_resources", {
      path: secondBundle,
    });
    expect(switched.isError).not.toBe(true);
    expect(
      toolContract("open_bundle_resources").outputSchema.parse(
        switched.structuredContent,
      ),
    ).toMatchObject({ result: { canonical_path: secondBundle } });
    const switchedStatus = await call("binary_session", {});
    expect(switchedStatus.isError).not.toBe(true);
    expect(
      toolContract("binary_session").outputSchema.parse(
        switchedStatus.structuredContent,
      ),
    ).toMatchObject({
      result: {
        open: true,
        session_kind: "bundle_resources",
        resource_root: {
          caller_path: secondBundle,
          canonical_path: secondBundle,
          executable_sha256: null,
        },
      },
    });

    const closed = await call("close_binary", {});
    expect(closed.isError).not.toBe(true);
    toolContract("close_binary").outputSchema.parse(closed.structuredContent);
    const finalStatus = await call("binary_session", {});
    expect(finalStatus.isError).not.toBe(true);
    expect(
      toolContract("binary_session").outputSchema.parse(
        finalStatus.structuredContent,
      ),
    ).toMatchObject({ result: { open: false, cleanup_pending: false } });
  },
);

for (const closeFails of [false, true]) {
  mcpTest(
    `preserves keyed-archive cancellation during reader close (close fails: ${closeFails})`,
    async ({ mcp, onTestFinished }) => {
      const root = await createTestTempDirectory("rea-keyed-close-");
      const bundle = await createKeylessBundle(root, "Fixture");
      const client = await openBundleResourcesTarget(
        mcp,
        onTestFinished,
        bundle,
      );
      const request = {
        name: "inspect_keyed_archive",
        arguments: { path: "Resources/Archive.plist" },
      } as const;
      const retainedArchives = async () =>
        parseMcpEvidenceBundle(
          await client.callTool({ name: "get_evidence_bundle", arguments: {} }),
        ).records.filter((record) => record.operation === request.name);
      expect(await retainedArchives()).toEqual([]);

      const controller = new AbortController();
      const reason = new Error("stop during keyed-archive reader close");
      const closeGate = phaseGate();
      const serverSide = new Promise<never>(() => undefined);
      const { open, close } = DirectoryArtifactReader.prototype;
      const archiveReaders = new WeakSet<DirectoryArtifactReader>();
      let closeAttempts = 0;
      const opening = vi
        .spyOn(DirectoryArtifactReader.prototype, "open")
        .mockImplementation(function (
          this: DirectoryArtifactReader,
          entry,
          signal,
        ) {
          if (entry.path === request.arguments.path && closeAttempts === 0)
            archiveReaders.add(this);
          return open.call(this, entry, signal);
        });
      const closing = vi
        .spyOn(DirectoryArtifactReader.prototype, "close")
        .mockImplementation(async function (this: DirectoryArtifactReader) {
          if (archiveReaders.has(this) && ++closeAttempts === 1) {
            await closeGate.hold();
            if (closeFails)
              throw new Error("keyed-archive reader close failed");
          }
          await close.call(this);
        });
      const delivery = vi.spyOn(
        ToolResultDelivery.prototype,
        "toCallToolResult",
      );
      const observed = observeToolCall(request.name, { kind: "none" });
      try {
        const cancelled = settledCause(
          client.callTool(request, { signal: controller.signal }),
        );
        await closeGate.reached(cancelled, "keyed-archive reader close");
        controller.abort(reason);
        await observed.cancelled(serverSide, request.name);
        expect(await cancelled).toMatchObject({
          code: "REQUEST_TIMEOUT",
          message: expect.stringContaining(reason.message),
        });
        closeGate.release();
        await observed.settled(serverSide, request.name);
        expect(observed.replies).toEqual([]);
        expect.soft(await retainedArchives()).toEqual([]);

        const result = delivery.mock.calls.find(
          ([, contract]) => contract.name === request.name,
        )?.[0];
        if (result === undefined || result.ok)
          throw new Error("Expected keyed-archive cancellation at delivery");
        const { error } = result;
        expect(error.cleanupPrimary ?? error).toBeInstanceOf(
          AnalysisCancelledError,
        );
        expect(error.partialObservation).toMatchObject({
          archive_path: request.arguments.path,
          archive_sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
          objects: expect.arrayContaining([
            expect.objectContaining({ value: "resource-only-value" }),
          ]),
        });
        expect(error.cleanupIncomplete).toBe(closeFails);
        if (closeFails) expect(error.cleanupResources).toContain(bundle);
        expect(closeAttempts).toBe(1);

        const retried = await client.callTool(request);
        expect(retried.isError, JSON.stringify(retried.content)).not.toBe(true);
        expectResourceEvidence(retried.structuredContent, request.name, bundle);
        expect(await retainedArchives()).toHaveLength(1);
        expect(closeAttempts).toBe(closeFails ? 2 : 1);
        expect(error.cleanupIncomplete).toBe(false);
      } finally {
        controller.abort();
        closeGate.release();
        observed.restore();
        delivery.mockRestore();
        closing.mockRestore();
        opening.mockRestore();
      }
    },
  );
}

const errorBody = (response: {
  content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): unknown => {
  const text = response.content.find((item) => item.type === "text");
  if (typeof text?.text !== "string") throw new Error("Expected error text");
  return JSON.parse(text.text) as unknown;
};

const createKeylessBundle = async (
  root: string,
  name: string,
): Promise<string> => {
  const bundle = join(root, `${name}.app`);
  await mkdir(join(bundle, "Resources"), { recursive: true });
  await mkdir(join(bundle, "Assets.xcassets"));
  await writeFile(
    join(bundle, "Info.plist"),
    build({ CFBundleIdentifier: `org.example.${name.toLowerCase()}` }),
  );
  await writeFile(
    join(bundle, "Resources", "Archive.plist"),
    build({
      $archiver: "NSKeyedArchiver",
      $version: 100000,
      $objects: ["$null", "resource-only-value"],
      $top: { root: { UID: 1 } },
    }),
  );
  return bundle;
};

const cliScenarios = (bundle: string) =>
  [
    { operation: "inspect_plist", arguments: ["inspect-plist", bundle] },
    {
      operation: "decode_interface_builder",
      arguments: ["decode-interface-builder", bundle],
    },
    {
      operation: "inspect_asset_catalog",
      arguments: ["inspect-asset-catalog", bundle],
    },
  ] as const;

const expectResourceEvidence = (
  value: unknown,
  operation: (typeof resourceOperations)[number],
  bundle: string,
) => {
  const evidence = parseEvidence(
    toolContract(operation).outputSchema.parse(value),
  );
  expect(evidence).toMatchObject({
    operation,
    subject: {
      identity: unknownTarget("not-observed"),
      name: null,
      local_path: null,
    },
    normalized_result: {
      resource_root: {
        caller_path: bundle,
        canonical_path: bundle,
        executable_sha256: null,
      },
    },
  });
  if (operation === "inspect_plist")
    expect(evidence.normalized_result).toMatchObject({
      source_path: join(bundle, "Info.plist"),
      bundle: { executable: null },
    });
  else
    expect(evidence.normalized_result).toMatchObject({ target_sha256: null });
  return evidence;
};
