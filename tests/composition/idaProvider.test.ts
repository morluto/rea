import { createHash } from "node:crypto";
import {
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { snapshotExecution } from "../../src/domain/analysisSnapshot.fixture.js";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import { IdaProvider } from "../../src/ida/IdaProvider.js";
import { createIdaTarget, RecordingIdaMcp } from "../fixtures/idaMcp.js";
import { createTestBinarySession } from "../fixtures/binarySession.js";
import { parseConfig } from "../../src/config/parseConfig.js";
import {
  createAnalysisSnapshotEntry,
  snapshotBinding,
  snapshotTarget,
} from "../../src/domain/analysisSnapshot.js";
import { createEvidence, parseEvidence } from "../../src/domain/evidence.js";
import { AnalysisProtocolError } from "../../src/domain/analysisErrorCore.js";
import { runDirectAnalysis } from "../../src/application/DirectAnalysis.js";
import { sessionOutputSchemas } from "../../src/contracts/toolOutputSchemaGroups.js";
import { decompileDirectoryManifestSchema } from "../../src/contracts/decompileDirectory.js";
import { createEvidenceBundle } from "../../src/domain/evidenceBundle.js";
import { createAnalysisExecution } from "../../src/ports/AnalysisProvider.js";
import { EnhancedTools } from "../../src/application/EnhancedTools.js";
import { IDA_DATABASE_TARGET_LIMITATION } from "../../src/ida/IdaProviderCapabilities.js";
import type { BinaryTarget } from "../../src/domain/binaryTargetTypes.js";
import { RecordingHexRaysIdaMcp } from "../fixtures/idaHexRaysMcp.js";
import { IDA_PROVIDER_IDENTITY } from "../../src/ida/IdaProviderMetadata.js";
import { parseBinaryTarget } from "../../src/application/BinaryTargetResolver.js";
import { fat } from "../../src/domain/binaryTarget.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { BinarySession } from "../../src/application/binary/BinarySession.js";
import { SessionProviderRouter } from "../../src/application/binary/SessionProviderRouter.js";
import { AnalysisProviderRegistry } from "../../src/application/binary/AnalysisProviderRegistry.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const registerIda = async (
  root: string,
  registration: Record<string, unknown>,
) => {
  const path = join(root, "registration.json");
  await writeFile(path, JSON.stringify(registration));
  const config = parseConfig({ REA_IDA_MCP_CONFIG: path });
  if (!config.ok) throw config.error;
  return { config: config.value, path };
};

const retentionFixture = async () => {
  const { root, target } = await createIdaTarget();
  roots.push(root);
  const { config } = await registerIda(root, {
    command: "fixture",
    mode: "headless",
    workspaceRoot: root,
  });
  const producer = new RecordingIdaMcp(target, "headless");
  producer.beforeCall = async (name) => {
    if (name !== "decompile") return;
    await writeFile(`${producer.inputPath}.i64`, "private database fixture");
    throw new AnalysisProtocolError("Controlled pseudocode failure");
  };
  const session = createTestBinarySession(
    new IdaProvider(config, {}, () => producer),
  );
  const receipt = () => ({
    workspace: dirname(producer.inputPath),
    idb_path: `${producer.inputPath}.i64`,
    save: "saved",
  });
  return { config, root, target, session, producer, receipt };
};

it.each(["saved", "unknown"] as const)(
  "returns the final IDA save receipt (%s) on the session close after an earlier failed reply",
  async (save) => {
    const { session, target, producer, receipt } = await retentionFixture();
    const opened = await session.open(target.path);
    if (!opened.ok) throw opened.error;
    const failed = await session.execute("procedure_pseudo_code", {
      procedure: "main",
    });
    if (failed.ok)
      throw new Error("Expected the controlled pseudocode failure");
    const earlierReply = JSON.parse(
      JSON.stringify(projectAnalysisError(failed.error)),
    );
    if (save === "unknown") {
      const database = producer.database;
      if (database === undefined) throw new Error("Expected the owned worker");
      producer.beforeCall = async (name) => {
        if (name !== "idb_close" || producer.database === undefined) return;
        producer.database = undefined;
        throw new AnalysisProtocolError("Controlled lost close reply");
      };
      producer.overrideCall = (name) =>
        name === "idb_close"
          ? { error: `Session not found: ${database}` }
          : undefined;
      const lost = await session.close();
      if (lost.ok) throw new Error("Expected unconfirmed cleanup");
      expect(lost.error.cleanupIncomplete).toBe(true);
      expect(await session.status()).toMatchObject({ cleanup_pending: true });
    }
    const closed = await session.close();
    if (!closed.ok) throw closed.error;
    const closeReply = sessionOutputSchemas.close_binary.parse({
      result: closed.value,
    });
    expect(earlierReply).toMatchObject({
      details: { diagnostics: { retained_database: { save: "pending" } } },
    });
    expect(closeReply.result).toMatchObject({
      retained_database: { ...receipt(), save },
    });
    expect(await session.status()).toMatchObject({ cleanup_pending: false });
    expect(await session.close()).toEqual({ ok: true, value: null });
  },
);

it("returns the saved IDA database from a one-shot decompile export with a failed function", async () => {
  const { config, root, session, target, receipt } = await retentionFixture();
  const createSession = () => session;
  const result = await runDirectAnalysis(
    {
      readConfiguration: () => ({ ok: true, value: config }),
      createBinarySession: createSession,
      createArtifactBinarySession: createSession,
      createNativeDispatchBinarySession: createSession,
      createNativeBinarySession: createSession,
      createManagedBinarySession: createSession,
    },
    target.path,
    "decompile_all",
    { output_directory: join(root, "export") },
  );
  if (!result.ok) throw result.error;
  const evidence = parseEvidence(JSON.parse(JSON.stringify(result.value)));
  const manifest = decompileDirectoryManifestSchema.parse(
    evidence.normalized_result,
  );
  expect(manifest).toMatchObject({
    counts: { failed: 1, written: 0 },
    retained_database: receipt(),
  });
  expect((await stat(receipt().idb_path)).isFile()).toBe(true);
});

const reobservesExternallyMutableState = async (): Promise<void> => {
  const { root, target } = await createIdaTarget();
  roots.push(root);
  const { config } = await registerIda(root, {
    command: "fixture",
    protocol: "native",
  });
  const producer = new RecordingIdaMcp(target);
  const session = createTestBinarySession(
    new IdaProvider(config, {}, () => producer),
  );
  expect((await session.open(target.path)).ok).toBe(true);
  const query = { procedure: "main", document: target.path };
  const first = await session.execute("procedure_pseudo_code", query);
  expect(first.ok && first.value.result).toContain("42");
  const snapshot = session.exportAnalysisSnapshot();
  if (!snapshot.ok) throw snapshot.error;
  expect(snapshot.value.entries).toEqual([]);
  const profile = session.analysisProfile();
  if (profile === undefined) throw new Error("Missing profile");
  const cached = createAnalysisExecution(
    "stale output",
    IDA_PROVIDER_IDENTITY,
    {
      analysisProfile: profile,
      subject: {
        path: target.path,
        sha256: target.sha256,
        format: target.format,
        ...(target.architecture === undefined
          ? {}
          : { architecture: target.architecture }),
      },
    },
  );
  snapshot.value.entries.push(
    createAnalysisSnapshotEntry({
      target: snapshotTarget(target),
      binding: snapshotBinding(profile),
      operation: "procedure_pseudo_code",
      parameters: query,
      execution: snapshotExecution(cached),
    }),
  );
  snapshot.value.evidence_bundle = createEvidenceBundle([
    ...snapshot.value.evidence_bundle.records,
    createEvidence(target, IDA_PROVIDER_IDENTITY, {
      operation: "procedure_pseudo_code",
      parameters: query,
      result: cached.result,
      rawResult: cached.rawResult,
      analysisProfile: profile,
    }),
  ]);
  expect(session.importAnalysisSnapshot(snapshot.value).ok).toBe(true);
  expect(session.allowsSnapshotReplay("procedure_pseudo_code")).toBe(false);
  expect(session.allowsSnapshotReplay("binary_overview")).toBe(false);
  producer.pseudocode = "int main(void) { return 99; }";
  const second = await session.execute("procedure_pseudo_code", query);
  expect(second.ok && second.value.result).toContain("99");
  expect(
    producer.calls.filter(({ name }) => name === "decompile"),
  ).toHaveLength(2);
  await session.close();
  expect(producer.closes).toBe(1);
};

describe("IDA provider composition", () => {
  it("discovers without launching and commits adapter semantics without persisting credentials", async () => {
    const { root, target } = await createIdaTarget();
    roots.push(root);
    const { config, path } = await registerIda(root, {
      url: "http://127.0.0.1:8745/mcp",
      headers: { Authorization: "Bearer private-fixture-token" },
      mode: "headless",
    });
    const producer = new RecordingIdaMcp(target, "headless");
    let allocations = 0;
    const provider = new IdaProvider(config, {}, () => {
      allocations += 1;
      return producer;
    });
    const readiness = await provider.inspectReadinessSnapshot();
    expect(readiness.availability).toMatchObject({
      status: "available",
      diagnostics: { registration_path: path, live_connection_probed: false },
    });
    const resolution = await provider.resolveAnalysisProfile(target);
    if (!resolution.ok) throw resolution.error;
    expect(resolution.value.profile.parameters).toMatchObject({
      engine_version: null,
      upstream_distribution_version: null,
      cache_policy: "live",
      version_scope: "rea-ida-adapter",
    });
    expect(JSON.stringify(resolution)).not.toContain("private-fixture-token");
    expect(producer.connects).toBe(0);
    expect(allocations).toBe(0);
    expect(
      readiness.capabilities.find(
        ({ operation }) => operation === "procedure_callers",
      )?.available,
    ).toBe(false);
  });
  it(
    "re-observes externally mutable state even when a document is explicit and a snapshot is imported",
    reobservesExternallyMutableState,
  );
  it("rejects unsupported target kinds and reports incomplete upstream profiles on first analysis", async () => {
    const { root, target } = await createIdaTarget();
    roots.push(root);
    const { config } = await registerIda(root, {
      command: "fixture",
      mode: "headless",
      workspaceRoot: root,
    });
    const producer = new RecordingIdaMcp(target);
    const provider = new IdaProvider(config, {}, () => producer);
    expect(
      await provider.inspectTargetSupportWithOptions(
        {
          path: target.path,
          sha256: target.sha256,
          kind: "database",
          format: "analysis-database",
          databaseEngine: "ida",
        },
        {},
      ),
    ).toMatchObject({ status: "unsupported", code: "target_kind_unsupported" });
    const session = createTestBinarySession(provider);
    expect((await session.open(target.path)).ok).toBe(true);
    expect(producer.connects).toBe(0);
    const analyzed = await session.execute("procedure_pseudo_code", {
      procedure: "main",
    });
    expect(analyzed).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        userMessage: expect.stringContaining(
          "headless compatibility profile is missing tools: idb_open",
        ),
      },
    });
    if (analyzed.ok) throw new Error("Expected incompatible IDA profile");
    expect(projectAnalysisError(analyzed.error).details).toMatchObject({
      provider_id: "ida",
      diagnostics: {
        mode: "headless",
        expected_profile: "database-supervisor",
        missing_tools: expect.arrayContaining(["idb_open"]),
      },
    });
    expect(producer.connects).toBe(1);
    expect((await session.close()).ok).toBe(true);
    expect(producer.closes).toBe(1);
  });
});

describe("IDA provider selection cancellation", () => {
  it("restores a cancelled replacement through the prior selected registration binding", async () => {
    const first = await createIdaTarget();
    const second = await createIdaTarget("arm64");
    roots.push(first.root, second.root);
    const { config, path } = await registerIda(first.root, {
      command: "first-server",
      protocol: "native",
    });
    const factorySelections: string[] = [];
    const controller = new AbortController();
    const cancellationReason = new Error(
      "cancel after retiring previous IDA client",
    );
    let cancelWhenPreviousCloses = false;
    const provider = new IdaProvider(config, {}, (registration) => {
      const command =
        "command" in registration ? registration.command : registration.url;
      factorySelections.push(command);
      const producer = new RecordingIdaMcp(first.target, "attached");
      if (factorySelections.length === 1) {
        const close = producer.close.bind(producer);
        producer.close = async () => {
          await close();
          if (cancelWhenPreviousCloses) controller.abort(cancellationReason);
        };
      }
      return producer;
    });
    const session = createTestBinarySession(provider);
    expect((await session.open(first.target.path)).ok).toBe(true);
    expect(
      (await session.execute("procedure_pseudo_code", { procedure: "main" }))
        .ok,
    ).toBe(true);
    await writeFile(
      path,
      JSON.stringify({ command: "replacement-server", protocol: "native" }),
    );
    cancelWhenPreviousCloses = true;
    const replacement = await session.open(second.target.path, {
      signal: controller.signal,
    });
    expect(replacement).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    if (replacement.ok) throw new Error("Expected cancellation");
    expect(replacement.error.cause).toBe(cancellationReason);
    expect(session.activeTarget()).toMatchObject({
      path: await realpath(first.target.path),
      sha256: first.target.sha256,
    });
    expect(
      (await session.execute("procedure_pseudo_code", { procedure: "main" }))
        .ok,
    ).toBe(true);
    expect(factorySelections).toEqual(["first-server", "first-server"]);
    expect((await session.close()).ok).toBe(true);
  });
  it("preserves an already-aborted profile signal without reading registration", async () => {
    const { root, target } = await createIdaTarget();
    roots.push(root);
    const config = parseConfig({
      REA_IDA_MCP_CONFIG: join(root, "registration-that-must-not-be-read.json"),
    });
    if (!config.ok) throw config.error;
    const reason = new Error("cancel before IDA profile inspection");
    const controller = new AbortController();
    controller.abort(reason);
    let runCalls = 0;
    const profile = await new IdaProvider(
      config.value,
      {},
    ).resolveAnalysisProfile(target, {
      signal: controller.signal,
      resourceScope: {
        retain: () => undefined,
        run: async (operation) => {
          runCalls += 1;
          return operation();
        },
      },
    });
    expect(profile).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", cause: reason },
    });
    if (profile.ok) throw new Error("Expected cancellation");
    expect(profile.error.cause).toBe(reason);
    expect(runCalls).toBe(0);
  });
});

describe("IDA universal Mach-O target identity", () => {
  const openUniversal = async (registration: Record<string, unknown>) => {
    const root = await createTestTempDirectory("rea-ida-universal-");
    const input = join(root, "universal");
    await writeFile(input, fat([0x01000007, 0x0100000c]));
    const resolved = await parseBinaryTarget(input);
    if (!resolved.ok) throw resolved.error;
    const { config } = await registerIda(root, {
      ...registration,
      workspaceRoot: root,
    });
    const producer = new RecordingIdaMcp(
      resolved.value,
      registration.mode === "headless" ? "headless" : "attached",
    );
    const session = new BinarySession(
      SessionProviderRouter.selectable(
        new AnalysisProviderRegistry([
          new IdaProvider(config, {}, () => producer),
        ]),
        [],
      ),
    );
    return {
      producer,
      session,
      opened: await session.open(input, { providerId: "ida" }),
    };
  };

  it.each([
    {
      profile: "native stdio attached",
      registration: { command: "fixture", protocol: "native" },
    },
    {
      profile: "native HTTP attached",
      registration: {
        url: "http://127.0.0.1:13337/mcp",
        mode: "attached",
        protocol: "native",
      },
    },
  ])(
    "refuses $profile analysis whose recorded whole-file digest cannot identify the loaded slice",
    async ({ registration }) => {
      const { producer, session, opened } = await openUniversal(registration);
      expect(opened).toMatchObject({
        ok: false,
        error: {
          _tag: "ProviderSelectionError",
          reason: "target_unsupported",
          rejections: [
            {
              providerId: "ida",
              code: "target_format_unsupported",
              reason: expect.stringContaining("lipo -thin"),
            },
          ],
        },
      });
      expect(producer.connects).toBe(0);
      expect((await session.close()).ok).toBe(true);
    },
  );

  it("admits universal Mach-O for headless analysis without opening a database", async () => {
    const { producer, session, opened } = await openUniversal({
      command: "fixture",
      mode: "headless",
    });
    expect(opened.ok).toBe(true);
    expect(producer.connects).toBe(0);
    expect((await session.close()).ok).toBe(true);
  });
});

describe("IDA binary_overview execution", () => {
  it("uses the bound IDA document and omits unsupported segment coverage", async () => {
    const { root, target } = await createIdaTarget();
    roots.push(root);
    const { config } = await registerIda(root, {
      command: "fixture",
      protocol: "native",
    });
    const producer = new RecordingIdaMcp(target);
    const session = createTestBinarySession(
      new IdaProvider(config, {}, () => producer),
    );
    expect((await session.open(target.path)).ok).toBe(true);
    const tools = new EnhancedTools(session);
    const overview = await tools.execute("binary_overview", {});
    expect(overview.ok).toBe(true);
    if (overview.ok) {
      expect(overview.value).toMatchObject({
        document: target.path,
        procedure_count: 1,
        string_count: 1,
      });
      expect(overview.value).not.toHaveProperty("segments");
      expect(overview.value).not.toHaveProperty("segment_count");
    }
    const procedures = await session.execute("list_procedures", {});
    expect(procedures.ok).toBe(true);
    expect((await session.close()).ok).toBe(true);
  });
});

describe("IDA database targets", () => {
  const hexRaysSession = async () => {
    const root = await createTestTempDirectory("rea-ida-database-");
    const { config } = await registerIda(root, {
      command: "uvx",
      args: ["ida-mcp", "stdio"],
      mode: "headless",
      protocol: "hexrays",
      workspaceRoot: root,
    });
    const bytes = Buffer.concat([
      Buffer.from("IDA2", "latin1"),
      Buffer.alloc(60, 7),
    ]);
    const path = await realpath(root).then((dir) =>
      join(dir, "target.exe.i64"),
    );
    await writeFile(path, bytes);
    const target: BinaryTarget = {
      path,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      kind: "database",
      format: "analysis-database",
      databaseEngine: "ida",
    };
    const producer = new RecordingHexRaysIdaMcp(target);
    producer.recordedInputPath = "/original/target.exe";
    const provider = new IdaProvider(config, {}, () => producer);
    return {
      root,
      path,
      bytes,
      target,
      producer,
      provider,
      session: new BinarySession(
        SessionProviderRouter.selectable(
          new AnalysisProviderRegistry([provider]),
          [],
        ),
      ),
    };
  };

  it("analyzes a private database copy through idat and leaves the selected database unchanged", async () => {
    const { root, path, bytes, target, producer, provider, session } =
      await hexRaysSession();
    producer.openBackend = "idat";
    expect(
      provider.inspectTargetSupport({
        path: join(root, "sample.hop"),
        sha256: "a".repeat(64),
        kind: "database",
        format: "analysis-database",
        databaseEngine: "hopper",
      }),
    ).toMatchObject({
      status: "unsupported",
      code: "target_format_unsupported",
    });
    expect(provider.inspectTargetSupport(target)).toMatchObject({
      status: "unknown",
    });
    expect(
      await provider.inspectTargetSupportWithOptions(target, {}),
    ).toMatchObject({ status: "supported" });

    const opened = await session.open(path, { providerId: "ida" });
    expect(opened).toMatchObject({
      ok: true,
      value: { kind: "database", databaseEngine: "ida" },
    });
    const listed = await session.execute("list_procedures", {});
    if (!listed.ok) throw listed.error;
    expect(listed.value.limitations).toContain(IDA_DATABASE_TARGET_LIMITATION);
    const open = producer.calls.find(({ name }) => name === "open_database");
    expect(open?.args.path).not.toBe(path);
    expect(String(open?.args.path).replaceAll("\\", "/")).toMatch(
      /rea-ida-[^/]+\/target\.exe\.i64$/u,
    );

    expect((await session.close()).ok).toBe(true);
    expect(producer.leases.size).toBe(0);
    expect((await readFile(path)).equals(bytes)).toBe(true);
    expect(
      (await readdir(root)).filter((name) => name.startsWith("rea-ida-")),
    ).toEqual([]);
  });

  it("refuses a signature-recognized database without the upstream filename suffix before opening it", async () => {
    const { root, bytes, producer, session } = await hexRaysSession();
    const path = join(root, "saved-database");
    await writeFile(path, bytes);

    const opened = await session.open(path, { providerId: "ida" });
    expect(opened).toMatchObject({
      ok: false,
      error: {
        _tag: "ProviderSelectionError",
        rejections: [
          {
            providerId: "ida",
            code: "target_format_unsupported",
            reason: expect.stringContaining(".idb or .i64"),
          },
        ],
      },
    });
    expect(producer.calls).toEqual([]);
  });

  it("binds the database by its opened path, not the input it records", async () => {
    const { path, producer, session } = await hexRaysSession();
    expect((await session.open(path, { providerId: "ida" })).ok).toBe(true);
    expect((await session.execute("list_procedures", {})).ok).toBe(true);
    producer.reads.idbPath = "/elsewhere/other.i64";
    const moved = await session.execute("list_procedures", {});
    expect(moved.ok).toBe(false);
    if (!moved.ok)
      expect(moved.error.message).toContain("input identity changed");
    await session.close();
  });
});
