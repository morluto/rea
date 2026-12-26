import { noProviderEffects } from "../../fixtures/analysisExecution.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import {
  parseEvidenceBundle,
  createEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { EvidenceIntegrityError } from "../../../src/domain/evidenceErrors.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectCliAnalysisResult } from "../../../src/cli/projectCliAnalysisResult.js";
import { publishCliAnalysisEvidence } from "../../../src/cli/analysisEvidenceDelivery.js";
import { parseConfig } from "../../../src/config/parseConfig.js";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { runDirectAnalysis } from "../../../src/application/DirectAnalysis.js";
import {
  createAnalysisExecution,
  type AnalysisProvider,
  type CapabilityDescriptor,
  type ProviderIdentity,
} from "../../../src/ports/AnalysisProvider.js";
import type { DirectAnalysisDependencies } from "../../../src/application/DirectAnalysisDependencies.js";
import { createAnalysisProfile } from "../../../src/domain/analysisProfile.js";
import { err, ok } from "../../../src/domain/result.js";
import {
  readAnalysisSnapshot,
  writeAnalysisSnapshot,
} from "../../../src/application/binary/AnalysisSnapshotFiles.js";
import {
  createEvidence,
  evidenceSubject,
  evidenceSubjectTarget,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { REA_WORKFLOW_PROVIDER } from "../../../src/domain/investigationProviders.js";
import { workflowAnalysisProfile } from "../../../src/application/WorkflowAnalysisProfile.js";
import {
  analysisQueryId,
  evidenceMatchesEntry,
  createAnalysisSnapshotWorkflowEntry,
  type AnalysisSnapshot,
} from "../../../src/domain/analysisSnapshot.js";
import { withArtifactResourceScope } from "../../fixtures/artifactInventory.js";
import {
  createTestBinarySession,
  createTestProviderRouter,
} from "../../fixtures/binarySession.js";
import { routeProviderIdentity } from "../../../src/application/binary/SessionProviderPolicy.js";
import { BinarySession } from "../../../src/application/binary/BinarySession.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { ProviderAdapterError } from "../../../src/domain/providerAdapterError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { CAPABILITIES as GHIDRA_CAPABILITIES } from "../../../src/ghidra/GhidraProviderCapabilities.js";
import { GHIDRA_PROVIDER_IDENTITY } from "../../../src/ghidra/GhidraProviderMetadata.js";
import { nativeInventoryRowsSchemas } from "../../../src/domain/native/nativeInventory.js";
import { APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE } from "../../../src/native/NativeMacOSProviderMetadata.js";

const IDENTITY = {
  id: "snapshot-fixture",
  name: "Snapshot Fixture Provider",
  version: "1",
} as const;

const operations = [
  "list_segments",
  "list_documents",
  "list_procedures",
  "list_strings",
] as const;

const workflowProviderOperations = [
  ...operations,
  "analyze_function",
  "list_names",
  "search_strings",
  "search_procedures",
  "xrefs",
  "resolve_containing_procedure",
] as const;

const functionDossier = {
  procedure: {
    address: "0x1000",
    name: "fixture",
    classification: null,
    body: {
      available: false,
      reason: "The provider did not report complete function body ranges.",
    },
    signature: null,
    locals: [],
  },
  pseudocode: "return 0;",
  assembly: ["ret"],
  comments: [],
  callers: [],
  callees: [],
  incoming_references: [],
  outgoing_references: [],
  referenced_strings: [],
  referenced_names: [],
  basic_blocks: [],
  native_api: null,
  native_value_flow: null,
  limitations: [],
};

const expectWorkflowQuestionsRetained = (
  snapshot: AnalysisSnapshot,
  operation: string,
): void => {
  const evidence = snapshot.evidence_bundle.records.find(
    (record) => record.operation === operation,
  );
  const result = evidence?.normalized_result;
  if (
    evidence === undefined ||
    typeof result !== "object" ||
    result === null ||
    Array.isArray(result) ||
    !Array.isArray(result.residual_unknowns)
  )
    throw new Error("Fixture workflow did not return residual questions");
  expect(result.residual_unknowns.length).toBeGreaterThan(0);
  expect(snapshot.evidence_bundle.unknowns).toEqual(
    expect.arrayContaining(
      result.residual_unknowns.map((question) =>
        expect.objectContaining({
          question: `${question} (Evidence ${evidence.evidence_id})`,
          supporting_evidence_ids: [evidence.evidence_id],
        }),
      ),
    ),
  );
};

const expectSourceSnapshotRetained = (snapshot: AnalysisSnapshot) => {
  expect(snapshot.entries).toHaveLength(1);
  const parent = snapshot.evidence_bundle.records.find(
    (record) => record.operation === "list_strings",
  );
  expect(parent?.evidence_links).toHaveLength(1);
  expect(snapshot.evidence_bundle.records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ evidence_id: parent?.evidence_links[0] }),
    ]),
  );
};

interface SnapshotProviderTrace {
  readonly starts: string[];
  readonly sources: Map<string, Evidence>;
  readonly queries: Array<{
    readonly operation: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  }>;
  readonly resolutions: string[];
}

interface SnapshotProviderOptions {
  readonly profile?: ReturnType<typeof createAnalysisProfile>;
  readonly identity?: ProviderIdentity;
  readonly supportedOperations?: readonly CapabilityDescriptor["operation"][];
  readonly limitations?: readonly string[];
  readonly sourceEvidence?: boolean;
  readonly sourceMissingLink?: boolean;
  readonly cachePolicy?: CapabilityDescriptor["cachePolicy"];
}

const makeProvider = (
  trace: SnapshotProviderTrace,
  options: SnapshotProviderOptions = {},
): AnalysisProvider => {
  const profile =
    options.profile ?? createAnalysisProfile(IDENTITY, { fixture: true });
  const identity = options.identity ?? profile.provider;
  const supportedOperations = options.supportedOperations ?? operations;
  const capabilities: CapabilityDescriptor[] = supportedOperations.map(
    (operation) => ({
      operation,
      provider: identity,
      available: true,
      reason: null,
      cachePolicy: options.cachePolicy ?? "snapshot",
      effects: {
        mutatesArtifact: false,
        launchesProcess: true,
        mayShowUi: false,
        mayAccessNetwork: false,
        mayWriteFilesystem: false,
        changesPermissions: false,
        requiresRoot: false,
      },
      limitations: [],
    }),
  );
  return {
    identity: () => identity,
    capabilities: () => capabilities,
    resolveAnalysisProfile: async () => {
      trace.resolutions.push(profile.digest);
      return ok({ profile });
    },
    createClient: (target) => {
      trace.starts.push("start");
      return {
        execute: async (operation, parameters) => {
          trace.queries.push({
            operation,
            parameters: structuredClone(parameters),
          });
          const results: Readonly<Record<string, unknown>> = {
            health: null,
            read_binary_inventory_summary: {
              document: "fixture",
              procedure_count: 1,
              string_count: 1,
              segment_count: 1,
              segments: [
                {
                  name: "__TEXT",
                  start: "0x1000",
                  end: "0x2000",
                  length: 4096,
                },
              ],
            },
            list_segments: [
              {
                name: "__TEXT",
                start: "0x1000",
                end: "0x2000",
                readable: null,
                writable: null,
                executable: null,
              },
            ],
            list_documents: ["fixture"],
            list_procedures: [
              { address: "0x1000", value: "fixture" },
            ] satisfies z.infer<typeof nativeInventoryRowsSchemas.names>,
            list_strings: [
              { address: "0x1000", value: "fixture" },
            ] satisfies z.infer<typeof nativeInventoryRowsSchemas.strings>,
            analyze_function: functionDossier,
            list_names: [
              { address: "0x1000", value: "fixture" },
            ] satisfies z.infer<typeof nativeInventoryRowsSchemas.names>,
            search_strings: [{ address: "0x1000", value: "fixture" }],
            search_procedures: [{ address: "0x1000", value: "fixture" }],
            xrefs: [],
            resolve_containing_procedure: null,
            procedure_pseudo_code: "return 0;",
          };
          if (!Object.hasOwn(results, operation))
            throw new Error(
              `Unmodeled snapshot provider operation: ${operation}`,
            );
          const result = results[operation];
          const source = options.sourceEvidence
            ? createEvidence(target, profile.provider, {
                operation: "health",
                parameters: {},
                result: "fixture source",
                ...(options.sourceMissingLink
                  ? { evidenceLinks: [`ev_${"0".repeat(64)}`] }
                  : {}),
              })
            : undefined;
          if (source !== undefined)
            trace.sources.set(source.evidence_id, source);
          return ok(
            createAnalysisExecution(result, profile.provider, {
              analysisProfile: profile,
              rawResult: result,
              limitations: options.limitations ?? [],
              ...(source === undefined ? {} : { sourceEvidence: [source] }),
            }),
          );
        },
        close: async () => ok(null),
      };
    },
  };
};

const createSnapshotReplayFixture = async (
  directoryPrefix: string,
  snapshotRelativePath = "snapshot.json",
) => {
  const directory = await createTestTempDirectory(directoryPrefix);
  const path = join(directory, "fixture.hop");
  const snapshotPath = join(directory, snapshotRelativePath);
  await writeFile(path, "fixture");
  const starts: string[] = [];
  const sources = new Map<string, Evidence>();
  const queries: SnapshotProviderTrace["queries"] = [];
  const resolutions: string[] = [];

  return {
    path,
    snapshotPath,
    starts,
    sources,
    get calls() {
      return queries.map(({ operation }) => operation);
    },
    queries,
    resolutions,
    createProvider(options: SnapshotProviderOptions = {}): AnalysisProvider {
      return makeProvider({ starts, sources, queries, resolutions }, options);
    },
    dependencies(provider: AnalysisProvider): DirectAnalysisDependencies {
      return {
        readConfiguration: () => parseConfig({}),
        createBinarySession: () => createTestBinarySession(provider),
        createArtifactBinarySession: () => createTestBinarySession(provider),
        createNativeDispatchBinarySession: () =>
          createTestBinarySession(provider),
        createNativeBinarySession: () => createTestBinarySession(provider),
        createManagedBinarySession: () => createTestBinarySession(provider),
      };
    },
  };
};

describe("one-shot Ghidra target snapshots", () => {
  it("keeps persistent documentless reads out of the provider cache", async () => {
    const fixture = await createSnapshotReplayFixture("rea-session-code-");
    const session = createTestBinarySession(
      fixture.createProvider({
        profile: createAnalysisProfile(
          { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
          { fixture: true },
        ),
        supportedOperations: ["procedure_pseudo_code"],
      }),
    );
    try {
      expect((await session.open(fixture.path)).ok).toBe(true);
      for (let index = 0; index < 2; index++)
        expect(
          (
            await session.execute("procedure_pseudo_code", {
              procedure: "fixture",
            })
          ).ok,
        ).toBe(true);
      const snapshot = session.exportAnalysisSnapshot();
      if (!snapshot.ok) throw snapshot.error;
      expect(snapshot.value.entries).toEqual([]);
      expect(snapshot.value.evidence_bundle.records).toEqual([]);
      expect(
        fixture.calls.filter((name) => name === "procedure_pseudo_code"),
      ).toHaveLength(2);
    } finally {
      expect((await session.close()).ok).toBe(true);
    }
  });

  it.skipIf(process.platform === "win32")(
    "replays the exact selected-target answer and reruns when provenance is ambiguous",
    async () => {
      const fixture = await createSnapshotReplayFixture("rea-one-shot-code-");
      const profile = createAnalysisProfile(
        { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
        { fixture: true },
      );
      const dependencies = fixture.dependencies(
        fixture.createProvider({
          profile,
          supportedOperations: ["procedure_pseudo_code"],
        }),
      );
      const parameters = { procedure: "fixture" };
      const query = (selected = dependencies) =>
        runDirectAnalysis(
          selected,
          fixture.path,
          "procedure_pseudo_code",
          parameters,
          { snapshotPath: fixture.snapshotPath },
        );
      const first = await query();
      if (!first.ok) throw first.error;
      expect(await query()).toEqual(first);
      expect(fixture.starts).toHaveLength(1);
      const saved = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!saved.ok) throw saved.error;
      expect(saved.value.entries).toMatchObject([
        { operation: "procedure_pseudo_code", parameters },
      ]);
      expect(first.value.caller_input_path).toBe(fixture.path);
      expect(
        saved.value.evidence_bundle.records.filter(
          ({ operation }) => operation === "procedure_pseudo_code",
        ),
      ).toEqual([first.value]);

      const parent = first.value;
      const target = evidenceSubjectTarget(parent.subject);
      if (target === undefined)
        throw new Error("Expected a file Evidence subject");
      const alternative = createEvidence(target, parent.provider, {
        operation: parent.operation,
        parameters: parent.parameters,
        result: parent.normalized_result,
        rawResult: parent.raw_result,
        analysisProfile: profile,
        limitations: parent.limitations,
        ...(parent.relationship_coverage === null
          ? {}
          : { relationshipCoverage: parent.relationship_coverage }),
        locations: parent.locations,
        evidenceLinks: [parent.evidence_id],
      });
      expect(alternative.evidence_id).not.toBe(parent.evidence_id);
      const entry = saved.value.entries[0]!;
      expect(evidenceMatchesEntry(alternative, entry, saved.value)).toBe(true);
      const written = await withArtifactResourceScope((resources) =>
        writeAnalysisSnapshot(
          {
            ...saved.value,
            evidence_bundle: createEvidenceBundle([
              ...saved.value.evidence_bundle.records,
              alternative,
            ]),
          },
          fixture.snapshotPath,
          true,
          resources,
        ),
      );
      if (!written.ok) throw written.error;
      const fresh = await query(
        fixture.dependencies(
          fixture.createProvider({
            profile,
            supportedOperations: ["procedure_pseudo_code"],
            limitations: ["Observed after ambiguous snapshot"],
          }),
        ),
      );
      if (!fresh.ok) throw fresh.error;
      expect(fresh.value.limitations).toContain(
        "Observed after ambiguous snapshot",
      );
      expect(
        fixture.calls.filter(
          (operation) => operation === "procedure_pseudo_code",
        ),
      ).toHaveLength(2);
      expect(fixture.starts).toHaveLength(2);
    },
  );
});

describe("one-shot documentless read snapshots", () => {
  it.skipIf(process.platform === "win32").each([
    ["search_procedures", { pattern: "fixture" }],
    ["xrefs", { address: "0x1000" }],
  ] as const)(
    "replays a documentless %s answer for the one-shot target",
    async (operation, parameters) => {
      const fixture = await createSnapshotReplayFixture("rea-one-shot-read-");
      const profile = createAnalysisProfile(
        { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
        { fixture: true },
      );
      const dependencies = fixture.dependencies(
        fixture.createProvider({ profile, supportedOperations: [operation] }),
      );
      const query = () =>
        runDirectAnalysis(dependencies, fixture.path, operation, parameters, {
          snapshotPath: fixture.snapshotPath,
        });
      const first = await query();
      if (!first.ok) throw first.error;
      expect(first.value.limitations).not.toContainEqual(
        expect.stringContaining("Not saved for snapshot replay"),
      );
      expect(await query()).toEqual(first);
      expect(fixture.starts).toHaveLength(1);
      expect(fixture.calls.filter((name) => name === operation)).toHaveLength(
        1,
      );
      const saved = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!saved.ok) throw saved.error;
      expect(saved.value.entries).toMatchObject([{ operation, parameters }]);
    },
  );

  it("says a live one-shot read is recorded but not replayable", async () => {
    const fixture = await createSnapshotReplayFixture("rea-one-shot-live-");
    const profile = createAnalysisProfile(
      { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
      { fixture: true },
    );
    const dependencies = fixture.dependencies(
      fixture.createProvider({
        profile,
        supportedOperations: ["search_procedures"],
        cachePolicy: "live",
      }),
    );
    const parameters = { pattern: "fixture" };
    for (let index = 0; index < 2; index++) {
      const result = await runDirectAnalysis(
        dependencies,
        fixture.path,
        "search_procedures",
        parameters,
        { snapshotPath: fixture.snapshotPath },
      );
      if (!result.ok) throw result.error;
      expect(result.value.limitations).toContainEqual(
        expect.stringContaining("ghidra declares this result live"),
      );
    }
    expect(fixture.starts).toHaveLength(2);
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    expect(saved.value.entries).toEqual([]);
    expect(
      saved.value.evidence_bundle.records.map(({ operation }) => operation),
    ).toContain("search_procedures");

    const unsaved = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "search_procedures",
      parameters,
      { snapshotPath: undefined },
    );
    if (!unsaved.ok) throw unsaved.error;
    expect(unsaved.value.limitations).not.toContainEqual(
      expect.stringContaining("Not saved for snapshot replay"),
    );
  });
});

describe("one-shot function and workflow snapshot disclosure", () => {
  it.skipIf(process.platform === "win32")(
    "says a live function dossier saved with --snapshot will not replay",
    async () => {
      const fixture = await createSnapshotReplayFixture("rea-one-shot-fn-");
      const profile = createAnalysisProfile(
        { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
        { fixture: true },
      );
      const dependencies = fixture.dependencies(
        fixture.createProvider({
          profile,
          supportedOperations: ["analyze_function"],
          cachePolicy: "live",
        }),
      );
      const run = (snapshotPath: string | undefined) =>
        runDirectAnalysis(
          dependencies,
          fixture.path,
          "analyze_function",
          { procedure: "fixture" },
          { snapshotPath },
        );
      const saved = await run(fixture.snapshotPath);
      if (!saved.ok) throw saved.error;
      expect(saved.value.limitations).toContainEqual(
        expect.stringContaining("Not saved for snapshot replay"),
      );
      const plain = await run(undefined);
      if (!plain.ok) throw plain.error;
      expect(plain.value.limitations).not.toContainEqual(
        expect.stringContaining("Not saved for snapshot replay"),
      );
    },
  );
});

describe("one-shot composed snapshot disclosure", () => {
  it.skipIf(process.platform === "win32")(
    "words a composed notice for recomposition, and decompile-all as unwritten",
    async () => {
      const fixture = await createSnapshotReplayFixture("rea-one-shot-flow-");
      const dependencies = fixture.dependencies(
        fixture.createProvider({ cachePolicy: "live" }),
      );
      const overview = await runDirectAnalysis(
        dependencies,
        fixture.path,
        "binary_overview",
        {},
        { snapshotPath: fixture.snapshotPath },
      );
      if (!overview.ok) throw overview.error;
      const notices = overview.value.limitations.filter((text) =>
        text.startsWith("Not saved"),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("as a composed answer");
      expect(notices[0]).toContain("source reads");

      const all = await runDirectAnalysis(
        dependencies,
        fixture.path,
        "decompile_all",
        {
          output_directory: join(dirname(fixture.snapshotPath), "export"),
          layout: "address",
          resume: false,
        },
        { snapshotPath: join(dirname(fixture.snapshotPath), "unwritten.json") },
      );
      if (!all.ok) throw all.error;
      expect(all.value.limitations).toContainEqual(
        expect.stringContaining(
          "decompile_all does not write analysis snapshots",
        ),
      );
    },
  );
});

describe("one-shot implicit document snapshots", () => {
  it("does not make another provider's implicit document replayable", async () => {
    const fixture = await createSnapshotReplayFixture("rea-implicit-document-");
    const dependencies = fixture.dependencies(
      fixture.createProvider({
        supportedOperations: ["procedure_pseudo_code"],
      }),
    );
    for (let index = 0; index < 2; index++) {
      const result = await runDirectAnalysis(
        dependencies,
        fixture.path,
        "procedure_pseudo_code",
        { procedure: "fixture" },
        { snapshotPath: fixture.snapshotPath },
      );
      expect(result.ok).toBe(true);
    }
    expect(fixture.starts).toHaveLength(2);
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    expect(saved.value.entries).toEqual([]);
    expect(
      saved.value.evidence_bundle.records.find(
        ({ operation }) => operation === "procedure_pseudo_code",
      )?.limitations,
    ).toContainEqual(
      expect.stringContaining(
        "does not bind this read to the snapshot's target and profile",
      ),
    );
  });
});

describe("legacy one-shot Ghidra pseudocode snapshots", () => {
  it.skipIf(process.platform === "win32")(
    "restores a missing replay entry without replacing the original Evidence bundle",
    async () => {
      const fixture = await createSnapshotReplayFixture("rea-legacy-code-");
      const dependencies = fixture.dependencies(
        fixture.createProvider({
          profile: createAnalysisProfile(
            { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
            { fixture: true },
          ),
          supportedOperations: ["procedure_pseudo_code"],
        }),
      );
      const parameters = { procedure: "fixture" };
      const query = () =>
        runDirectAnalysis(
          dependencies,
          fixture.path,
          "procedure_pseudo_code",
          parameters,
          { snapshotPath: fixture.snapshotPath },
        );
      const first = await query();
      if (!first.ok) throw new Error(JSON.stringify(first.error));
      const saved = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!saved.ok) throw saved.error;
      const written = await withArtifactResourceScope((resources) =>
        writeAnalysisSnapshot(
          { ...saved.value, entries: [] },
          fixture.snapshotPath,
          true,
          resources,
        ),
      );
      if (!written.ok) throw written.error;
      const legacy = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!legacy.ok) throw legacy.error;
      expect(legacy.value.entries).toEqual([]);
      expect(legacy.value.evidence_bundle).toEqual(saved.value.evidence_bundle);

      const upgraded = await query();
      expect(upgraded).toEqual(first);
      expect(fixture.starts).toHaveLength(2);
      const restored = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!restored.ok) throw restored.error;
      expect(restored.value.entries).toMatchObject([
        { operation: "procedure_pseudo_code", parameters },
      ]);
      expect(restored.value.evidence_bundle).toEqual(
        saved.value.evidence_bundle,
      );

      const replay = await query();
      expect(replay).toEqual(first);
      if (!replay.ok) throw new Error(JSON.stringify(replay.error));
      expect(replay.value.evidence_id).toBe(first.value.evidence_id);
      expect(fixture.starts).toHaveLength(2);
      expect(
        fixture.calls.filter((name) => name === "procedure_pseudo_code"),
      ).toHaveLength(2);
    },
  );
});

const withAlternateWorkflowProfile = (
  snapshot: AnalysisSnapshot,
  path: string,
  current: Evidence,
  alternateProfile = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    workflow: "binary_overview",
    fixture: "alternate-profile",
  }),
): AnalysisSnapshot => {
  if (
    typeof current.normalized_result !== "object" ||
    current.normalized_result === null ||
    Array.isArray(current.normalized_result)
  )
    throw new Error("Expected overview object");
  const result = current.normalized_result;
  const subject = {
    path,
    sha256: snapshot.target.identity.sha256,
    format: snapshot.target.identity.format,
    ...(snapshot.target.identity.architecture === null
      ? {}
      : { architecture: snapshot.target.identity.architecture }),
  };
  const alternateEvidence = createEvidence(subject, REA_WORKFLOW_PROVIDER, {
    operation: current.operation,
    parameters: current.parameters,
    result,
    rawResult: current.raw_result,
    analysisProfile: alternateProfile,
    confidence: "derived",
    limitations: current.limitations,
    locations: current.locations,
  });
  const alternateEntry = createAnalysisSnapshotWorkflowEntry({
    target: snapshot.target,
    binding: snapshot.binding,
    operation: current.operation,
    parameters: current.parameters,
    execution: {
      result,
      rawResult: current.raw_result,
      provider: REA_WORKFLOW_PROVIDER,
      analysisProfile: alternateProfile,
      limitations: current.limitations,
      locations: current.locations,
      subject: alternateEvidence.subject,
    },
  });
  return {
    ...snapshot,
    workflow_entries: [alternateEntry],
    evidence_bundle: createEvidenceBundle([
      ...snapshot.evidence_bundle.records,
      alternateEvidence,
    ]),
  };
};

const withEarlierHistoricalEvidence = (
  snapshot: AnalysisSnapshot,
  path: string,
  current: Evidence,
): AnalysisSnapshot => {
  const older = Array.from({ length: 64 }, (_, index) =>
    createEvidence(
      {
        path,
        sha256: snapshot.target.identity.sha256,
        format: "analysis-database",
      },
      REA_WORKFLOW_PROVIDER,
      {
        operation: "binary_overview",
        parameters: {},
        result: `historical-${index}`,
        analysisProfile: workflowAnalysisProfile(
          snapshot.binding.analysis_profile,
          "binary_overview",
        ),
        confidence: "derived",
        limitations: ["Derived by an REA composed workflow."],
      },
    ),
  ).find((record) => record.evidence_id < current.evidence_id);
  if (older === undefined)
    throw new Error("fixture could not construct earlier historical Evidence");
  return {
    ...snapshot,
    evidence_bundle: createEvidenceBundle([
      ...snapshot.evidence_bundle.records,
      older,
    ]),
  };
};

describe("snapshot output cleanup lifecycle", () => {
  it.each([
    { failureKind: "cleanup", sourceEvidence: false },
    { failureKind: "cancelled", sourceEvidence: false },
    { failureKind: "cleanup", sourceEvidence: true },
    { failureKind: "cancelled", sourceEvidence: true },
  ] as const)(
    "preserves a committed snapshot after $failureKind finalization with source=$sourceEvidence",
    async ({ failureKind, sourceEvidence }) => {
      const fixture = await createSnapshotReplayFixture(
        "rea-snapshot-close-failure-",
      );
      const provider = fixture.createProvider({ sourceEvidence });
      const failure =
        failureKind === "cleanup"
          ? new ProviderCleanupError(
              IDENTITY.id,
              ["fixture provider"],
              {},
              {
                partialObservation: createEvidence(
                  unknownTarget("not-observed"),
                  IDENTITY,
                  {
                    operation: "health",
                    parameters: {},
                    result: "cleanup facts",
                  },
                ),
              },
            )
          : new AnalysisCancelledError("close_binary");
      const cleanupObservation = failure.partialObservation;
      const close = vi
        .fn()
        .mockResolvedValueOnce(err(failure))
        .mockResolvedValue(ok(null));
      const session = createTestBinarySession({
        ...provider,
        createClient: (target, options) => ({
          ...provider.createClient(target, options),
          close,
        }),
      });
      try {
        const opened = await session.open(fixture.path);
        if (!opened.ok) throw opened.error;
        const analyzed = sourceEvidence
          ? await session.execute("list_strings", { document: "fixture" })
          : await session.execute("list_segments", {});
        if (!analyzed.ok) throw analyzed.error;
        const closed = await session.closeWithSnapshot(
          fixture.snapshotPath,
          false,
        );
        if (closed.ok) throw new Error("Expected close failure");
        const committed = await readFile(fixture.snapshotPath);
        const snapshot = await readAnalysisSnapshot(fixture.snapshotPath);
        if (!snapshot.ok) throw snapshot.error;
        if (sourceEvidence) expectSourceSnapshotRetained(snapshot.value);
        const receipt = {
          path: fixture.snapshotPath,
          bytes: committed.byteLength,
          primitive_entries: snapshot.value.entries.length,
          workflow_entries: snapshot.value.workflow_entries.length,
          evidence_records: snapshot.value.evidence_bundle.records.length,
        };
        expect(
          projectAnalysisError(closed.error).details?.partial_observation,
        ).toEqual({
          saved_snapshot: receipt,
          ...(cleanupObservation === undefined
            ? {}
            : { cleanup_observation: cleanupObservation }),
        });
        expect((await session.close()).ok).toBe(true);
        expect(close).toHaveBeenCalledTimes(2);
        expect((await readFile(fixture.snapshotPath)).equals(committed)).toBe(
          true,
        );
        expect(
          projectAnalysisError(closed.error).details?.partial_observation,
        ).toEqual({
          saved_snapshot: receipt,
          ...(cleanupObservation === undefined
            ? {}
            : { cleanup_observation: cleanupObservation }),
        });
      } finally {
        await session.close();
      }
    },
  );

  it("returns completed analysis after retrying cleanup of a published snapshot", async () => {
    const fixture = await createSnapshotReplayFixture(
      "rea-snapshot-cleanup-retry-",
    );
    const cleanup = vi
      .spyOn(OwnedStagedOutput.prototype, "close")
      .mockRejectedValueOnce(new Error("transient staging cleanup failure"));
    try {
      const output = await runDirectAnalysis(
        fixture.dependencies(fixture.createProvider()),
        fixture.path,
        "binary_overview",
        {},
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(parseEvidence(output).operation).toBe("binary_overview");
      const saved = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!saved.ok) throw saved.error;
      expect(saved.value.workflow_entries).toHaveLength(1);
      expect(cleanup).toHaveBeenCalledTimes(2);
    } finally {
      cleanup.mockRestore();
    }
  });

  it("saves snapshots after closing and reopening the same session", async () => {
    const fixture = await createSnapshotReplayFixture("rea-snapshot-reopen-");
    const session = createTestBinarySession(fixture.createProvider());
    try {
      for (const index of [1, 2]) {
        const opened = await session.open(fixture.path);
        if (!opened.ok) throw opened.error;
        const analyzed = await session.execute("list_segments", {});
        if (!analyzed.ok) throw analyzed.error;
        const path = join(
          dirname(fixture.snapshotPath),
          `snapshot-${index}.json`,
        );
        const saved = await session.closeWithSnapshot(path, false);
        if (!saved.ok) throw saved.error;
        const loaded = await readAnalysisSnapshot(path);
        if (!loaded.ok) throw loaded.error;
        expect(loaded.value.target.identity.sha256).toBe(opened.value.sha256);
      }
    } finally {
      const closed = await session.close();
      if (!closed.ok) throw closed.error;
    }
  });
});

const verifyWindowsSnapshotAdmission = async (
  selectedPath: "direct" | "junction",
): Promise<void> => {
  const fixture = await createSnapshotReplayFixture(
    "rea-direct-snapshot-junction-",
  );
  const rawPath = join(dirname(fixture.path), "image.bin");
  await writeFile(rawPath, Buffer.from("a92a60", "hex"));
  const linked = join(dirname(fixture.path), "linked");
  const linkedPath = join(linked, basename(rawPath));
  const identity = { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" };
  const profile = createAnalysisProfile(identity, {
    fixture: true,
  });
  const baseProvider = fixture.createProvider({
    identity,
    profile,
    supportedOperations: ["search_strings"],
  });
  let rejectAdmission = false;
  const provider: AnalysisProvider = {
    ...baseProvider,
    createClient: (target, profile, context) => {
      const client = baseProvider.createClient(target, profile, context);
      return {
        ...client,
        execute: (operation, parameters, options) =>
          rejectAdmission && operation === "search_strings"
            ? Promise.resolve(
                err(new ProviderAdapterError("ghidra", operation)),
              )
            : client.execute(operation, parameters, options),
      };
    },
  };
  const dependencies = fixture.dependencies(provider);
  const arguments_ = { pattern: "fixture", document: "fixture" };
  const options = {
    snapshotPath: fixture.snapshotPath,
    loadSelection: {
      format: "raw-binary" as const,
      architecture: "6502" as const,
      entryPoint: "0x8001",
    },
  };
  const first = await runDirectAnalysis(
    dependencies,
    rawPath,
    "search_strings",
    arguments_,
    options,
  ).then(projectCliAnalysisResult);
  expect(first).toMatchObject({ operation: "search_strings" });
  expect(fixture.starts).toHaveLength(1);
  if (selectedPath === "junction")
    await symlink(dirname(fixture.path), linked, "junction");
  rejectAdmission = true;
  const second = await runDirectAnalysis(
    dependencies,
    selectedPath === "junction" ? linkedPath : rawPath,
    "search_strings",
    arguments_,
    options,
  ).then(projectCliAnalysisResult);
  expect(second).toMatchObject({ error: "Analysis failed" });
  expect(fixture.starts).toHaveLength(2);
  expect(
    fixture.calls.filter((call) => call === "search_strings"),
  ).toHaveLength(1);
};

it.each([
  { tool: "binary_overview", arguments: {}, priorRevision: 5 },
  { tool: "binary_overview", arguments: {}, priorRevision: 4 },
  {
    tool: "inspect_native_api",
    arguments: { procedure: "0x1000" },
    priorRevision: 1,
  },
] as const)(
  "refreshes unattributed $tool Evidence and replays the current revision",
  async (scenario) => {
    const fixture = await createSnapshotReplayFixture("rea-prior-coverage-");
    const limitation = "Original PDB names may be missing.";
    const provider = fixture.createProvider({
      supportedOperations: workflowProviderOperations,
      limitations: [limitation],
    });
    const dependencies = fixture.dependencies(provider);
    const options = { snapshotPath: fixture.snapshotPath };
    const first = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        options,
      ).then(projectCliAnalysisResult),
    );
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    const priorProfile = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
      upstream_analysis_profile: saved.value.binding.analysis_profile,
      ...(scenario.priorRevision === undefined
        ? {}
        : { workflow_revision: scenario.priorRevision }),
    });
    const prior = withAlternateWorkflowProfile(
      saved.value,
      fixture.path,
      { ...first, limitations: ["Derived by an REA composed workflow."] },
      priorProfile,
    );
    const written = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(prior, fixture.snapshotPath, true, resources),
    );
    if (!written.ok) throw written.error;
    const refreshed = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        options,
      ).then(projectCliAnalysisResult),
    );
    expect(refreshed.limitations).toEqual(
      expect.arrayContaining(first.limitations),
    );
    expect(refreshed.analysis_profile?.digest).toEqual(expect.any(String));
    expect(refreshed.analysis_profile?.digest).not.toBe(priorProfile.digest);
    expect(refreshed.normalized_result).toEqual(first.normalized_result);
    const starts = [...fixture.starts];
    const calls = [...fixture.calls];
    const replayed = await runDirectAnalysis(
      dependencies,
      fixture.path,
      scenario.tool,
      scenario.arguments,
      options,
    ).then(projectCliAnalysisResult);
    expect(replayed).toEqual(refreshed);
    expect(fixture.starts).toEqual(starts);
    expect(fixture.calls).toEqual(calls);
  },
);

describe("direct analysis composed snapshot replay", () => {
  it.skipIf(process.platform !== "win32")(
    "does not replay a CLI snapshot through a Windows junction",
    () => verifyWindowsSnapshotAdmission("junction"),
  );
  it.skipIf(process.platform !== "win32")(
    "does not replay a CLI snapshot before native admission on a canonical path",
    () => verifyWindowsSnapshotAdmission("direct"),
  );

  it.each([
    {
      tool: "search_strings",
      arguments: { pattern: "uncached", document: "fixture" },
    },
    { tool: "inspect_native_api", arguments: { procedure: "0x2000" } },
  ] as const)(
    "reuses the previewed profile on a $tool snapshot miss",
    async (scenario) => {
      const fixture = await createSnapshotReplayFixture(
        "rea-snapshot-miss-route-",
      );
      const profile = createAnalysisProfile(IDENTITY, { fixture: true });
      const provider = fixture.createProvider({
        profile,
        identity: IDENTITY,
        supportedOperations: workflowProviderOperations,
      });
      const dependencies = fixture.dependencies(provider);
      await runDirectAnalysis(
        dependencies,
        fixture.path,
        "binary_overview",
        {},
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(fixture.resolutions).toHaveLength(1);

      const first = await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(first).toMatchObject({ operation: scenario.tool });
      expect(fixture.resolutions).toHaveLength(2);
      expect(fixture.starts).toHaveLength(2);
      const callsAfterMiss = [...fixture.calls];

      const replay = await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(replay).toEqual(first);
      expect(fixture.resolutions).toHaveLength(3);
      expect(fixture.starts).toHaveLength(2);
      expect(fixture.calls).toEqual(callsAfterMiss);
    },
  );

  for (const scenario of [
    {
      tool: "inspect_native_api",
      arguments: { procedure: "0x1000" },
    },
    {
      tool: "inspect_native_dispatch_metadata",
      arguments: {},
    },
    {
      tool: "trace_feature",
      arguments: { query: "fixture" },
    },
    {
      tool: "trace_native_values",
      arguments: { procedure: "0x1000" },
    },
  ] as const) {
    it(`persists and replays ${scenario.tool} without provider startup`, async () => {
      const fixture = await createSnapshotReplayFixture(
        "rea-workflow-command-",
      );
      const provider = fixture.createProvider({
        identity: IDENTITY,
        supportedOperations: workflowProviderOperations,
      });
      const dependencies = fixture.dependencies(provider);
      const first = await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(first).toMatchObject({ operation: scenario.tool });
      if (scenario.tool === "trace_feature")
        expect(parseEvidence(first).analysis_profile?.parameters).toMatchObject(
          {
            workflow_revision: 11,
            source_limitations: "provider-operation-caveats-v1",
          },
        );
      const callsAfterFirst = [...fixture.calls];
      const startsAfterFirst = [...fixture.starts];
      const loaded = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!loaded.ok) throw loaded.error;
      expect(
        loaded.value.workflow_entries.map(({ operation }) => operation),
      ).toContain(scenario.tool);
      if (scenario.tool === "inspect_native_api")
        expectWorkflowQuestionsRetained(loaded.value, scenario.tool);

      const second = await runDirectAnalysis(
        dependencies,
        fixture.path,
        scenario.tool,
        scenario.arguments,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);

      expect(second).toEqual(first);
      expect(fixture.calls).toEqual(callsAfterFirst);
      expect(fixture.starts).toEqual(startsAfterFirst);
    });
  }
});

describe("Ghidra composed workflow runtime-budget admission", () => {
  it.each([
    { tool: "binary_overview", arguments: {} },
    { tool: "inspect_native_api", arguments: { procedure: "0x1000" } },
    { tool: "trace_feature", arguments: { query: "fixture" } },
  ] as const)(
    "recomputes $tool with production Ghidra capability policies",
    async ({ tool, arguments: parameters }) => {
      const fixture = await createSnapshotReplayFixture("rea-ghidra-workflow-");
      const profile = createAnalysisProfile(
        { ...GHIDRA_PROVIDER_IDENTITY, version: "12.1.4" },
        { fixture: true },
      );
      const provider: AnalysisProvider = {
        ...fixture.createProvider({
          profile,
          identity: GHIDRA_PROVIDER_IDENTITY,
        }),
        capabilities: () => GHIDRA_CAPABILITIES,
      };
      const dependencies = fixture.dependencies(provider);
      const first = await runDirectAnalysis(
        dependencies,
        fixture.path,
        tool,
        parameters,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(first).toMatchObject({ operation: tool });
      const snapshot = await readAnalysisSnapshot(fixture.snapshotPath);
      if (!snapshot.ok) throw snapshot.error;
      expect(snapshot.value.workflow_entries).toEqual([]);
      const initialCalls = [...fixture.calls];

      const replay = await runDirectAnalysis(
        dependencies,
        fixture.path,
        tool,
        parameters,
        { snapshotPath: fixture.snapshotPath },
      ).then(projectCliAnalysisResult);
      expect(parseEvidence(replay).normalized_result).toEqual(
        parseEvidence(first).normalized_result,
      );
      if (tool !== "binary_overview") {
        expect(fixture.starts).toHaveLength(2);
        expect(fixture.calls.length).toBeGreaterThan(initialCalls.length);
        if (tool === "inspect_native_api")
          expect(
            fixture.calls.filter(
              (operation) => operation === "analyze_function",
            ),
          ).toHaveLength(2);
      } else if (process.platform === "win32") {
        expect(fixture.starts).toHaveLength(2);
        expect(fixture.calls.length).toBeGreaterThan(initialCalls.length);
      } else {
        expect(fixture.starts).toHaveLength(1);
        expect(fixture.calls).toEqual(initialCalls);
        expect(parseEvidence(replay).limitations).toEqual(
          expect.arrayContaining([
            expect.stringContaining(
              "Loaded from a local REA analysis snapshot",
            ),
          ]),
        );
      }
    },
  );
});

describe("binary overview snapshot replay", () => {
  it("replays bound overviews without provider work and recomposes unbound history", async () => {
    const fixture = await createSnapshotReplayFixture("rea-workflow-snapshot-");
    const provider = fixture.createProvider();
    const dependencies = fixture.dependencies(provider);

    const first = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(parseEvidence(first).caller_input_path).toBe(fixture.path);
    expect(fixture.calls.toSorted()).toEqual(operations.toSorted());
    expect(fixture.starts).toHaveLength(1);

    const loaded = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!loaded.ok) throw loaded.error;
    expect(loaded.value.workflow_entries).toHaveLength(1);
    const current = loaded.value.evidence_bundle.records.find(
      (record) => record.operation === "binary_overview",
    );
    if (current === undefined)
      throw new Error("composed Evidence was not saved");
    const written = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(
        withEarlierHistoricalEvidence(loaded.value, fixture.path, current),
        fixture.snapshotPath,
        true,
        resources,
      ),
    );
    if (!written.ok) throw written.error;

    const second = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(second).toEqual(first);
    expect(fixture.calls.toSorted()).toEqual(operations.toSorted());
    expect(fixture.starts).toHaveLength(1);

    const relocatedPath = join(dirname(fixture.path), "relocated.hop");
    await writeFile(relocatedPath, "fixture");
    const relocated = await runDirectAnalysis(
      dependencies,
      relocatedPath,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    const firstEvidence = parseEvidence(first);
    const relocatedEvidence = parseEvidence(relocated);
    expect(relocatedEvidence).toMatchObject({
      evidence_id: firstEvidence.evidence_id,
      caller_input_path: relocatedPath,
      subject: {
        local_path: relocatedPath,
        name: basename(relocatedPath),
      },
    });
    expect(relocatedEvidence.normalized_result).toEqual(
      firstEvidence.normalized_result,
    );
    expect(relocatedEvidence.raw_result).toEqual(firstEvidence.raw_result);
    expect(relocatedEvidence.locations).toEqual(firstEvidence.locations);
    expect(fixture.calls.toSorted()).toEqual(operations.toSorted());
    expect(fixture.starts).toHaveLength(1);

    const persisted = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!persisted.ok) throw persisted.error;
    expect(
      persisted.value.evidence_bundle.records.find(
        (record) => record.evidence_id === firstEvidence.evidence_id,
      )?.subject?.local_path,
    ).toBe(fixture.path);
    expect(
      persisted.value.evidence_bundle.records.find(
        (record) => record.evidence_id === firstEvidence.evidence_id,
      )?.caller_input_path,
    ).toBe(fixture.path);

    const historicalOnly = withEarlierHistoricalEvidence(
      loaded.value,
      fixture.path,
      current,
    );
    const unboundPath = join(dirname(fixture.snapshotPath), "unbound.json");
    const unboundWritten = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(
        {
          ...historicalOnly,
          workflow_entries: [],
          evidence_bundle: createEvidenceBundle(
            historicalOnly.evidence_bundle.records.filter(
              (record) => record.evidence_id !== current.evidence_id,
            ),
          ),
        },
        unboundPath,
        false,
        resources,
      ),
    );
    if (!unboundWritten.ok) throw unboundWritten.error;
    const recomposed = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        fixture.path,
        "binary_overview",
        {},
        { snapshotPath: unboundPath },
      ).then(projectCliAnalysisResult),
    );
    expect(recomposed.operation).toBe("binary_overview");
    expect(recomposed.normalized_result).toEqual(
      firstEvidence.normalized_result,
    );
    expect(recomposed.caller_input_path).toBe(fixture.path);
  });
});

it.skipIf(process.platform === "win32")(
  "keeps a selected alias separate from the canonical snapshot query and refreshes its replay provenance",
  async () => {
    const fixture = await createSnapshotReplayFixture(
      "rea-snapshot-selected-alias-",
    );
    const alias = join(dirname(fixture.path), "selected-alias.hop");
    await symlink(fixture.path, alias);
    const provider = fixture.createProvider({
      supportedOperations: ["search_strings"],
    });
    const dependencies = fixture.dependencies(provider);
    const parameters = { pattern: "fixture", document: "fixture" };
    const options = { snapshotPath: fixture.snapshotPath };

    const first = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        alias,
        "search_strings",
        parameters,
        options,
      ).then(projectCliAnalysisResult),
    );
    expect(first).toMatchObject({
      caller_input_path: alias,
      parameters,
      subject: { local_path: fixture.path },
    });
    expect(
      fixture.queries.filter(({ operation }) => operation === "search_strings"),
    ).toEqual([{ operation: "search_strings", parameters }]);

    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    expect(saved.value.entries).toEqual([
      expect.objectContaining({
        operation: "search_strings",
        parameters,
        query_id: analysisQueryId(
          saved.value.target,
          saved.value.binding,
          "search_strings",
          parameters,
        ),
      }),
    ]);
    expect(saved.value.evidence_bundle.records).toContainEqual(
      expect.objectContaining({
        evidence_id: first.evidence_id,
        caller_input_path: alias,
        subject: expect.objectContaining({ local_path: fixture.path }),
      }),
    );
    const originalBytes = await readFile(fixture.snapshotPath);
    const starts = [...fixture.starts];
    const queries = [...fixture.queries];

    const replay = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        fixture.path,
        "search_strings",
        parameters,
        options,
      ).then(projectCliAnalysisResult),
    );
    expect(replay).toMatchObject({
      evidence_id: first.evidence_id,
      caller_input_path: fixture.path,
      parameters,
      subject: { local_path: fixture.path },
    });
    expect(fixture.starts).toEqual(starts);
    expect(fixture.queries).toEqual(queries);
    expect((await readFile(fixture.snapshotPath)).equals(originalBytes)).toBe(
      true,
    );

    const legacy = structuredClone(saved.value);
    for (const record of legacy.evidence_bundle.records)
      Reflect.deleteProperty(record, "caller_input_path");
    const written = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(legacy, fixture.snapshotPath, true, resources),
    );
    if (!written.ok) throw written.error;
    const historicalBytes = await readFile(fixture.snapshotPath);
    const historical = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!historical.ok) throw historical.error;
    expect(historical.value.evidence_bundle.records).toContainEqual(
      expect.objectContaining({ evidence_id: first.evidence_id }),
    );
    expect(
      historical.value.evidence_bundle.records.find(
        (record) => record.evidence_id === first.evidence_id,
      ),
    ).not.toHaveProperty("caller_input_path");

    const historicalReplay = parseEvidence(
      await runDirectAnalysis(
        dependencies,
        alias,
        "search_strings",
        parameters,
        options,
      ).then(projectCliAnalysisResult),
    );
    expect(historicalReplay).toMatchObject({
      evidence_id: first.evidence_id,
      caller_input_path: alias,
      parameters,
      subject: { local_path: fixture.path },
    });
    expect(fixture.starts).toEqual(starts);
    expect(fixture.queries).toEqual(queries);
    expect((await readFile(fixture.snapshotPath)).equals(historicalBytes)).toBe(
      true,
    );
  },
);

describe("preview and active route policies", () => {
  it.each([
    {
      tool: "search_strings",
      arguments: { pattern: "fixture", document: "fixture" },
      replayed: true,
    },
    { tool: "binary_overview", arguments: {}, replayed: false },
  ] as const)(
    "keeps $tool replay policy consistent across a composite route",
    async ({ tool, arguments: arguments_, replayed }) => {
      const fixture = await createSnapshotReplayFixture(
        "rea-composite-replay-policy-",
      );
      const provider = fixture.createProvider({
        supportedOperations: [...operations, "search_strings"],
      });
      const auxiliary = fixture.createProvider({
        identity: { id: "auxiliary", name: "Auxiliary", version: "1" },
        supportedOperations: ["read_bytes"],
      });
      const liveAuxiliary: AnalysisProvider = {
        ...auxiliary,
        capabilities: () =>
          auxiliary
            .capabilities()
            .map((descriptor) => ({ ...descriptor, cachePolicy: "live" })),
      };
      const createSession = () =>
        createTestBinarySession(provider, {
          auxiliaryProviders: [liveAuxiliary],
        });
      const session = createSession();
      try {
        const target = await session.resolveTarget(fixture.path);
        if (!target.ok) throw target.error;
        const preview = await session.previewTarget(target.value);
        if (!preview.ok) throw preview.error;
        const opened = await session.openResolvedTarget(preview.value);
        if (!opened.ok) throw opened.error;
        expect(
          routeProviderIdentity(preview.value.route, "analyze_function"),
        ).toEqual(IDENTITY);
        expect(session.providerIdentity("analyze_function")).toEqual(IDENTITY);
        expect(session.allowsSnapshotReplay(tool)).toBe(replayed);
        expect(session.allowsSnapshotReplay("decompile_all")).toBe(false);
      } finally {
        const closed = await session.close();
        if (!closed.ok) throw closed.error;
      }
      const dependencies = {
        ...fixture.dependencies(provider),
        createBinarySession: createSession,
      };
      const first = parseEvidence(
        await runDirectAnalysis(dependencies, fixture.path, tool, arguments_, {
          snapshotPath: fixture.snapshotPath,
        }).then(projectCliAnalysisResult),
      );
      const starts = fixture.starts.length;
      const queries = fixture.queries.length;
      const second = parseEvidence(
        await runDirectAnalysis(dependencies, fixture.path, tool, arguments_, {
          snapshotPath: fixture.snapshotPath,
        }).then(projectCliAnalysisResult),
      );
      if (replayed) expect(second).toEqual(first);
      expect(second).toMatchObject({
        operation: tool,
        subject: first.subject,
        analysis_profile: first.analysis_profile,
      });
      expect(fixture.starts.length).toBe(starts + (replayed ? 0 : 1));
      expect(fixture.queries.length > queries).toBe(!replayed);
    },
  );
});

describe("snapshot replay provider identity", () => {
  it("uses the resolved provider version when capability metadata omits it", async () => {
    const fixture = await createSnapshotReplayFixture("rea-profile-version-");
    const unresolvedIdentity = { ...IDENTITY, version: null };
    const resolvedProfile = createAnalysisProfile(
      { ...IDENTITY, version: "launcher-sha256:fixture" },
      { fixture: true },
    );
    const provider = fixture.createProvider({
      profile: resolvedProfile,
      identity: unresolvedIdentity,
      supportedOperations: ["search_strings"],
    });
    const dependencies = fixture.dependencies(provider);
    const first = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "search_strings",
      { pattern: "fixture", document: "fixture" },
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    const callsAfterFirst = [...fixture.calls];
    const startsAfterFirst = [...fixture.starts];
    const firstSnapshot = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!firstSnapshot.ok) throw firstSnapshot.error;
    expect(firstSnapshot.value.entries[0]?.execution.provider.version).toBe(
      "launcher-sha256:fixture",
    );

    const second = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "search_strings",
      { pattern: "fixture", document: "fixture" },
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(fixture.calls).toEqual(callsAfterFirst);
    expect(fixture.starts).toEqual(startsAfterFirst);
    expect(second).toEqual(first);

    const changedProfileProvider = fixture.createProvider({
      profile: createAnalysisProfile(
        { ...IDENTITY, version: "launcher-sha256:changed" },
        { fixture: true },
      ),
      identity: unresolvedIdentity,
      supportedOperations: ["search_strings"],
    });
    const changedProfileResult = await runDirectAnalysis(
      fixture.dependencies(changedProfileProvider),
      fixture.path,
      "search_strings",
      { pattern: "fixture", document: "fixture" },
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(changedProfileResult).not.toEqual(first);
    expect(changedProfileResult).toMatchObject({
      code: "evidence_integrity_mismatch",
      details: {
        binding_mismatch: {
          provider: {
            snapshot: { version: "launcher-sha256:fixture" },
            selected: { version: "launcher-sha256:changed" },
          },
          profile_digest: {
            snapshot: expect.any(String),
            selected: expect.any(String),
          },
        },
      },
    });
    expect(fixture.starts).toEqual(startsAfterFirst);
    expect(fixture.calls).toEqual(callsAfterFirst);

    const changedProviderIdentity = {
      id: "other-provider",
      name: "Other Provider",
      version: null,
    };
    const changedProvider = fixture.createProvider({
      profile: createAnalysisProfile(
        { ...changedProviderIdentity, version: "other-version" },
        { fixture: true },
      ),
      identity: changedProviderIdentity,
      supportedOperations: ["search_strings"],
    });
    const changedProviderResult = await runDirectAnalysis(
      fixture.dependencies(changedProvider),
      fixture.path,
      "search_strings",
      { pattern: "fixture", document: "fixture" },
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(changedProviderResult).not.toEqual(first);
    expect(changedProviderResult).toMatchObject({
      code: "evidence_integrity_mismatch",
      details: {
        binding_mismatch: {
          provider: {
            snapshot: { id: IDENTITY.id },
            selected: { id: "other-provider" },
          },
        },
      },
    });
    expect(fixture.starts).toEqual(startsAfterFirst);
    expect(fixture.calls).toEqual(callsAfterFirst);

    const changedTarget = join(dirname(fixture.path), "changed.hop");
    await writeFile(changedTarget, "different target");
    const changedTargetResult = await runDirectAnalysis(
      dependencies,
      changedTarget,
      "search_strings",
      { pattern: "fixture", document: "fixture" },
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(changedTargetResult).toMatchObject({
      code: "evidence_integrity_mismatch",
      details: {
        binding_mismatch: {
          target: {
            snapshot: {
              identity: { sha256: firstSnapshot.value.target.identity.sha256 },
            },
            selected: { identity: { sha256: expect.any(String) } },
          },
          profile_comparison: "not_compared",
        },
      },
    });
    expect(fixture.starts).toEqual(startsAfterFirst);
    expect(fixture.calls).toEqual(callsAfterFirst);
  });
});

const assertEvidenceSurvivesSnapshotSaveFailure = async (): Promise<void> => {
  const fixture = await createSnapshotReplayFixture(
    "rea-workflow-save-error-",
    join("missing", "snapshot.json"),
  );
  const provider = fixture.createProvider();
  const dependencies = fixture.dependencies(provider);

  const result = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "binary_overview",
    {},
    { snapshotPath: fixture.snapshotPath },
  ).then(projectCliAnalysisResult);

  expect(result).toMatchObject({
    code: "invalid_request",
    details: {
      partial_observation: {
        operation: "binary_overview",
        subject: { local_path: fixture.path },
      },
    },
  });
  const partial = z
    .object({
      details: z.object({ partial_observation: z.unknown() }),
    })
    .parse(result).details.partial_observation;
  expect(parseEvidence(partial).operation).toBe("binary_overview");
  expect(fixture.calls.toSorted()).toEqual(operations.toSorted());
};

describe("workflow snapshot profile and cancellation binding", () => {
  it(
    "preserves completed Evidence when CLI snapshot persistence fails",
    assertEvidenceSurvivesSnapshotSaveFailure,
  );
  it("does not replay a valid entry from a different workflow profile", async () => {
    const fixture = await createSnapshotReplayFixture("rea-workflow-profile-");
    const provider = fixture.createProvider();
    const dependencies = fixture.dependencies(provider);
    await runDirectAnalysis(
      dependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    const loaded = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!loaded.ok) throw loaded.error;
    const current = loaded.value.evidence_bundle.records.find(
      (record) => record.operation === "binary_overview",
    );
    if (current === undefined)
      throw new Error("composed Evidence was not saved");
    const written = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(
        withAlternateWorkflowProfile(loaded.value, fixture.path, current),
        fixture.snapshotPath,
        true,
        resources,
      ),
    );
    if (!written.ok) throw written.error;

    const refreshed = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);
    expect(refreshed).toMatchObject({
      normalized_result: { document: "fixture" },
    });
    expect(fixture.calls.toSorted()).toEqual(
      [...operations, ...operations].toSorted(),
    );
    expect(fixture.starts).toHaveLength(2);
  });

  it("does not return a cached result when cancelled during route resolution", async () => {
    const fixture = await createSnapshotReplayFixture("rea-workflow-cancel-");
    const provider = fixture.createProvider();
    const initialDependencies = fixture.dependencies(provider);
    await runDirectAnalysis(
      initialDependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath },
    ).then(projectCliAnalysisResult);

    const controller = new AbortController();
    const router = createTestProviderRouter(provider);
    const resolve = router.resolve.bind(router);
    router.resolve = async (...arguments_) => {
      const resolved = await resolve(...arguments_);
      controller.abort();
      return resolved;
    };
    const session = new BinarySession(router);
    const dependencies: DirectAnalysisDependencies = {
      readConfiguration: () => parseConfig({}),
      createBinarySession: () => session,
      createArtifactBinarySession: () => session,
      createNativeDispatchBinarySession: () => session,
      createNativeBinarySession: () => session,
      createManagedBinarySession: () => session,
    };
    const result = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "binary_overview",
      {},
      { snapshotPath: fixture.snapshotPath, signal: controller.signal },
    ).then(projectCliAnalysisResult);

    expect(result).toMatchObject({
      error: "Analysis failed",
      code: "cancelled",
    });
    expect(fixture.calls.toSorted()).toEqual(operations.toSorted());
    expect(fixture.starts).toHaveLength(1);
  });
});

const expectReaderBindingMismatch = (
  error: AnalysisError,
  snapshotVersion: string,
  selectedVersion: string,
  snapshotDigest: string,
): void => {
  expect(projectAnalysisError(error).details).toMatchObject({
    binding_mismatch: {
      provider: {
        snapshot: { version: snapshotVersion },
        selected: { version: selectedVersion },
      },
      profile_digest: { snapshot: snapshotDigest },
    },
  });
};

const expectProfilelessOperationMismatch = (
  session: BinarySession,
  snapshot: AnalysisSnapshot,
): void => {
  const wrongOperation = structuredClone(snapshot);
  wrongOperation.workflow_entries[0]!.operation = "inspect_native_api";
  wrongOperation.workflow_entries[0]!.query_id = analysisQueryId(
    wrongOperation.target,
    wrongOperation.binding,
    "inspect_native_api",
    wrongOperation.workflow_entries[0]!.parameters,
  );
  const rejected = session.importAnalysisSnapshot(wrongOperation);
  expect(rejected.ok).toBe(false);
  if (!rejected.ok)
    expect(projectAnalysisError(rejected.error).details).toMatchObject({
      binding_mismatch: { workflow_scope: "incompatible" },
    });
};

const expectProfilelessWorkflowSnapshotRejections = async (
  path: string,
  provider: AnalysisProvider,
  snapshot: AnalysisSnapshot,
): Promise<void> => {
  const session = createTestBinarySession(provider);
  await withVerifierCleanup(async () => {
    const opened = await session.open(path);
    if (!opened.ok) throw opened.error;
    const readerIdentity = APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE.provider;
    for (const revision of [2, 6, 7, 8]) {
      const wrongReader = structuredClone(snapshot);
      const otherReaderProfile = createAnalysisProfile(
        {
          ...readerIdentity,
          version: `apple-metadata-reader-${String(revision)}`,
        },
        {
          operation: "inspect_native_dispatch_metadata",
          reader: "apple-dispatch-metadata",
          revision,
        },
      );
      wrongReader.binding = {
        provider: otherReaderProfile.provider,
        analysis_profile: otherReaderProfile,
      };
      const rejectedReader = session.importAnalysisSnapshot(wrongReader);
      expect(rejectedReader.ok).toBe(false);
      if (!rejectedReader.ok) {
        expectReaderBindingMismatch(
          rejectedReader.error,
          otherReaderProfile.provider.version,
          readerIdentity.version,
          otherReaderProfile.digest,
        );
      }
    }

    expectProfilelessOperationMismatch(session, snapshot);

    const mixedOperation = "inspect_native_api";
    const mixedProfile = workflowAnalysisProfile(
      APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
      mixedOperation,
    );
    const mixedSnapshot = {
      ...snapshot,
      workflow_entries: [
        ...snapshot.workflow_entries,
        createAnalysisSnapshotWorkflowEntry({
          target: snapshot.target,
          binding: snapshot.binding,
          operation: mixedOperation,
          parameters: {},
          execution: {
            result: null,
            rawResult: null,
            provider: mixedProfile.provider,
            analysisProfile: mixedProfile,
            limitations: [],
            locations: [],
            subject: evidenceSubject(unknownTarget("not-observed")),
          },
        }),
      ],
    };
    const rejectedMixed = session.importAnalysisSnapshot(mixedSnapshot);
    expect(rejectedMixed.ok).toBe(false);
    if (!rejectedMixed.ok)
      expect(projectAnalysisError(rejectedMixed.error).details).toMatchObject({
        binding_mismatch: { workflow_scope: "incompatible" },
      });

    const deepProfile = createAnalysisProfile(
      { id: "ghidra", name: "Ghidra", version: "fixture-version" },
      { fixture: "deep-provider-only" },
    );
    const deepWorkflowProfile = workflowAnalysisProfile(
      deepProfile,
      "inspect_native_dispatch_metadata",
    );
    const originalWorkflow = snapshot.workflow_entries[0]!;
    const deepSnapshot = {
      ...snapshot,
      binding: {
        provider: deepProfile.provider,
        analysis_profile: deepProfile,
      },
      workflow_entries: [
        createAnalysisSnapshotWorkflowEntry({
          target: snapshot.target,
          binding: {
            provider: deepProfile.provider,
            analysis_profile: deepProfile,
          },
          operation: "inspect_native_dispatch_metadata",
          parameters: originalWorkflow.parameters,
          execution: {
            result: originalWorkflow.execution.result,
            rawResult: originalWorkflow.execution.raw_result,
            provider: deepWorkflowProfile.provider,
            analysisProfile: deepWorkflowProfile,
            limitations: originalWorkflow.execution.limitations,
            ...(originalWorkflow.execution.relationship_coverage === null
              ? {}
              : {
                  relationshipCoverage:
                    originalWorkflow.execution.relationship_coverage,
                }),
            locations: originalWorkflow.execution.locations,
            subject: originalWorkflow.execution.subject,
          },
        }),
      ],
    } as AnalysisSnapshot;
    const rejectedDeepOnly = session.importAnalysisSnapshot(deepSnapshot);
    expect(rejectedDeepOnly.ok).toBe(false);
    if (!rejectedDeepOnly.ok)
      expect(
        projectAnalysisError(rejectedDeepOnly.error).details,
      ).toMatchObject({
        binding_mismatch: {
          provider: { snapshot: { id: "ghidra" } },
          profile_digest: { snapshot: deepProfile.digest },
        },
      });
  }, [
    async () => {
      const closed = await session.close();
      if (!closed.ok) throw closed.error;
    },
  ]);
};

it("retains a native dispatch workflow snapshot without a deep provider profile", async () => {
  const fixture = await createSnapshotReplayFixture(
    "rea-native-dispatch-workflow-",
  );
  const identity: ProviderIdentity = {
    id: "native-macos",
    name: "macOS native inspection utilities",
    version: null,
  };
  const capabilities: CapabilityDescriptor[] = [
    {
      provider: identity,
      operation: "inspect_native_dispatch_metadata",
      analysisProfile: APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
      available: true,
      reason: null,
      cachePolicy: "snapshot",
      effects: noProviderEffects(),
      limitations: [],
    },
  ];
  const readerIdentity = APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE.provider;
  let dispatchCalls = 0;
  const provider: AnalysisProvider = {
    identity: () => identity,
    capabilities: () => capabilities,
    createClient: () => ({
      execute: async (operation) =>
        operation === "health"
          ? ok(createAnalysisExecution(null, identity))
          : operation === "inspect_native_dispatch_metadata"
            ? ok(
                (dispatchCalls++,
                createAnalysisExecution(
                  {
                    target_sha256: null,
                    provider: {
                      id: identity.id,
                      name: readerIdentity.name,
                      version: readerIdentity.version,
                    },
                    analysis_profile_digest:
                      APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE.digest,
                    result: { db_save_result: null },
                  },
                  readerIdentity,
                  {
                    analysisProfile: APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
                  },
                )),
              )
            : err(new ProviderAdapterError(identity.id, operation)),
      close: async () => ok(null),
    }),
  };
  const dependencies = fixture.dependencies(provider);

  const result = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "inspect_native_dispatch_metadata",
    { max_records: 100 },
    { snapshotPath: fixture.snapshotPath },
  ).then(projectCliAnalysisResult);

  expect(result).toMatchObject({
    operation: "inspect_native_dispatch_metadata",
  });
  const saved = await readAnalysisSnapshot(fixture.snapshotPath);
  if (!saved.ok) throw saved.error;
  expect(saved.value.binding.analysis_profile).toEqual(
    APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
  );
  expect(saved.value.entries).toEqual([]);
  expect(saved.value.workflow_entries).toEqual([
    expect.objectContaining({ operation: "inspect_native_dispatch_metadata" }),
  ]);

  const replay = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "inspect_native_dispatch_metadata",
    { max_records: 100 },
    { snapshotPath: fixture.snapshotPath },
  ).then(projectCliAnalysisResult);
  expect(replay).toEqual(result);
  expect(dispatchCalls).toBe(1);

  await expectProfilelessWorkflowSnapshotRejections(
    fixture.path,
    provider,
    saved.value,
  );
});

it.each([false, true])(
  "does not replay a fresh decompile from a selected snapshot (document supplied: %s)",
  async (withDocument) => {
    const fixture = await createSnapshotReplayFixture(
      "rea-fresh-decompile-snapshot-",
    );
    const original = fixture.createProvider({
      supportedOperations: ["procedure_pseudo_code"],
    });
    const provider: AnalysisProvider = {
      ...original,
      capabilities: () =>
        original.capabilities().map((descriptor) => ({
          ...descriptor,
          independentDecompile: true as const,
        })),
    };
    const args = {
      procedure: "fixture",
      analysis: "independent_fresh",
      ...(withDocument ? { document: fixture.path } : {}),
    };
    const first = await runDirectAnalysis(
      fixture.dependencies(provider),
      fixture.path,
      "procedure_pseudo_code",
      args,
      { snapshotPath: fixture.snapshotPath },
    );
    const second = await runDirectAnalysis(
      fixture.dependencies(provider),
      fixture.path,
      "procedure_pseudo_code",
      args,
      { snapshotPath: fixture.snapshotPath },
    );
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(
      fixture.calls.filter(
        (operation) => operation === "procedure_pseudo_code",
      ),
    ).toHaveLength(2);
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    expect(
      saved.value.entries.some(
        (entry) => entry.operation === "procedure_pseudo_code",
      ),
    ).toBe(false);
  },
);

it.each([true, false])(
  "does not replay an imported fresh decompile (provider declares support: %s)",
  async (declared) => {
    const fixture = await createSnapshotReplayFixture(
      "rea-fresh-imported-snapshot-",
    );
    const original = fixture.createProvider({
      supportedOperations: ["procedure_pseudo_code"],
    });
    const provider: AnalysisProvider = {
      ...original,
      capabilities: () =>
        original.capabilities().map((descriptor) => ({
          ...descriptor,
          ...(declared ? { independentDecompile: true as const } : {}),
        })),
    };
    const parameters = { procedure: "fixture", document: fixture.path };
    const dependencies = fixture.dependencies(provider);
    const first = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "procedure_pseudo_code",
      parameters,
      { snapshotPath: fixture.snapshotPath },
    );
    if (!first.ok) throw first.error;
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    const entry = saved.value.entries.find(
      (item) => item.operation === "procedure_pseudo_code",
    );
    const evidence = saved.value.evidence_bundle.records.find(
      (item) => item.operation === "procedure_pseudo_code",
    );
    if (
      entry === undefined ||
      evidence === undefined ||
      evidence.analysis_profile === null
    )
      throw new Error("Missing saved decompile");
    const freshParameters = { ...parameters, analysis: "independent_fresh" };
    const historical = createEvidence(
      {
        path: fixture.path,
        sha256: saved.value.target.identity.sha256,
        format: saved.value.target.identity.format,
      },
      evidence.provider,
      {
        operation: evidence.operation,
        parameters: freshParameters,
        result: evidence.normalized_result,
        rawResult: evidence.raw_result,
        analysisProfile: evidence.analysis_profile,
        confidence: evidence.confidence,
        limitations: evidence.limitations,
        locations: evidence.locations,
      },
    );
    const written = await withArtifactResourceScope((resources) =>
      writeAnalysisSnapshot(
        {
          ...saved.value,
          entries: [
            {
              ...entry,
              parameters: freshParameters,
              query_id: analysisQueryId(
                saved.value.target,
                saved.value.binding,
                entry.operation,
                freshParameters,
              ),
            },
          ],
          evidence_bundle: createEvidenceBundle([historical]),
        },
        fixture.snapshotPath,
        true,
        resources,
      ),
    );
    if (!written.ok) throw written.error;
    const fresh = await runDirectAnalysis(
      dependencies,
      fixture.path,
      "procedure_pseudo_code",
      freshParameters,
      { snapshotPath: fixture.snapshotPath },
    );
    expect(fresh.ok).toBe(declared);
    if (!fresh.ok)
      expect(projectAnalysisError(fresh.error)).toMatchObject({
        code: "capability_unavailable",
      });
    expect(
      fixture.calls.filter(
        (operation) => operation === "procedure_pseudo_code",
      ),
    ).toHaveLength(declared ? 2 : 1);
  },
);

it("recovers cited records from saved and replayed snapshots without starting another provider", async () => {
  const fixture = await createSnapshotReplayFixture("rea-snapshot-recovery-");
  const provider = fixture.createProvider({
    supportedOperations: ["procedure_pseudo_code"],
    sourceEvidence: true,
  });
  const dependencies = fixture.dependencies(provider);
  const operation = "procedure_pseudo_code";
  const parameters = { procedure: "0x1000", document: "fixture" };
  const delivery = {
    operation,
    signal: new AbortController().signal,
    detail: "complete" as const,
    evidenceOutput: undefined,
  };
  for (const pass of ["saved", "replayed"]) {
    const result = await runDirectAnalysis(
      dependencies,
      fixture.path,
      operation,
      parameters,
      { snapshotPath: fixture.snapshotPath },
    );
    if (!result.ok) throw result.error;
    const { value } = await publishCliAnalysisEvidence(result, delivery);
    const [sourceId] = result.value.evidence_links;
    expect(sourceId).toBeDefined();
    expect(value, pass).toMatchObject({
      evidence_id: result.value.evidence_id,
      source_closure: {
        publication: "not_published",
        complete: false,
        omitted: [{ evidence_id: sourceId, reason: "not_inlined" }],
        records: [],
        recovery: expect.stringMatching(
          /open_binary.*snapshot_path.*export_evidence_bundle/u,
        ),
      },
    });
    expect(value).not.toHaveProperty("snapshotAvailable");
    const saved = await readAnalysisSnapshot(fixture.snapshotPath);
    if (!saved.ok) throw saved.error;
    expect(
      saved.value.evidence_bundle.records.map((record) => record.evidence_id),
    ).toContain(sourceId);
    expect(fixture.starts).toHaveLength(1);
  }
});

it("replays source-bearing direct analysis only while snapshot source Evidence is present", async () => {
  const fixture = await createSnapshotReplayFixture(
    "rea-direct-source-replay-",
  );
  const provider = fixture.createProvider({
    supportedOperations: ["procedure_pseudo_code"],
    sourceEvidence: true,
  });
  const dependencies = fixture.dependencies(provider);
  const parameters = { procedure: "0x1000", document: "fixture" };
  const options = {
    snapshotPath: fixture.snapshotPath,
    includeEvidenceSources: true,
  };
  const run = () =>
    runDirectAnalysis(
      dependencies,
      fixture.path,
      "procedure_pseudo_code",
      parameters,
      options,
    );
  const firstResult = await run();
  const first = parseEvidence(projectCliAnalysisResult(firstResult));
  expect(
    firstResult.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual(first.evidence_links);
  expect(first.evidence_links).toHaveLength(1);
  const saved = await readAnalysisSnapshot(fixture.snapshotPath);
  if (!saved.ok) throw saved.error;
  expect(saved.value.entries).toHaveLength(1);
  const sourceId = first.evidence_links[0];
  expect(
    saved.value.evidence_bundle.records.some(
      (record) => record.evidence_id === sourceId,
    ),
  ).toBe(true);
  const initialStarts = fixture.starts.length;
  const replayed = await run();
  expect(
    parseEvidence(projectCliAnalysisResult(replayed)).evidence_links,
  ).toEqual(first.evidence_links);
  expect(replayed.sourceEvidence?.map((record) => record.evidence_id)).toEqual(
    first.evidence_links,
  );
  const outputPath = join(
    dirname(fixture.snapshotPath),
    "replayed-evidence.json",
  );
  await publishCliAnalysisEvidence(replayed, {
    operation: "procedure_pseudo_code",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: outputPath,
  });
  const published = JSON.parse(await readFile(outputPath, "utf8")) as {
    records: Evidence[];
  };
  expect(published.records.map((record) => record.evidence_id).sort()).toEqual(
    [first.evidence_id, ...first.evidence_links].sort(),
  );
  const refused = await publishCliAnalysisEvidence(replayed, {
    operation: "procedure_pseudo_code",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: outputPath,
  });
  expect(refused.value).toMatchObject({
    details: {
      source_closure: {
        publication: "not_published",
        records: [{ evidence_id: sourceId }],
        recovery: expect.stringContaining("export_evidence_bundle"),
      },
    },
  });
  expect(JSON.parse(await readFile(outputPath, "utf8"))).toEqual(published);
  expect(fixture.starts).toHaveLength(initialStarts);

  const withoutSource = {
    ...saved.value,
    evidence_bundle: createEvidenceBundle(
      saved.value.evidence_bundle.records.filter(
        (record) => record.evidence_id !== sourceId,
      ),
    ),
  };
  const written = await withArtifactResourceScope((resources) =>
    writeAnalysisSnapshot(withoutSource, fixture.snapshotPath, true, resources),
  );
  if (!written.ok) throw written.error;
  const refreshedResult = await run();
  const refreshed = parseEvidence(projectCliAnalysisResult(refreshedResult));
  expect(
    refreshedResult.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual(first.evidence_links);
  expect(fixture.starts).toHaveLength(initialStarts + 1);
  expect(refreshed.evidence_links).toEqual(first.evidence_links);
  const repaired = await readAnalysisSnapshot(fixture.snapshotPath);
  if (!repaired.ok) throw repaired.error;
  expect(
    repaired.value.evidence_bundle.records.some(
      (record) => record.evidence_id === sourceId,
    ),
  ).toBe(true);
});

it.each(["complete", undefined] as const)(
  "distinguishes held and missing sources on a fresh run with detail %s",
  async (detail) => {
    const fixture = await createSnapshotReplayFixture(
      "rea-direct-fresh-sources-",
    );
    const operation = "procedure_pseudo_code";
    const provider = fixture.createProvider({
      supportedOperations: [operation],
      sourceEvidence: true,
      sourceMissingLink: true,
    });
    const result = await runDirectAnalysis(
      fixture.dependencies(provider),
      fixture.path,
      operation,
      { procedure: "0x1000", document: "fixture" },
      {},
    );
    if (!result.ok) throw result.error;
    const [held] = result.value.evidence_links;
    expect(held).toBeDefined();
    const { value } = await publishCliAnalysisEvidence(result, {
      operation,
      signal: new AbortController().signal,
      detail,
      evidenceOutput: undefined,
    });
    expect(value).toMatchObject({
      evidence_id: result.value.evidence_id,
      source_closure: {
        publication: "not_published",
        complete: false,
        omitted: [
          { evidence_id: held, reason: "not_inlined" },
          { evidence_id: `ev_${"0".repeat(64)}`, reason: "not_captured" },
        ],
        records: [],
        recovery: expect.stringContaining("--evidence_output"),
      },
    });
    expect(result).not.toHaveProperty("snapshotAvailable");
    expect(fixture.starts).toHaveLength(1);
  },
);

it("preserves captured sources when a transitive source is missing", async () => {
  const fixture = await createSnapshotReplayFixture(
    "rea-direct-partial-source-",
  );
  const provider = fixture.createProvider({
    supportedOperations: ["procedure_pseudo_code"],
    sourceEvidence: true,
    sourceMissingLink: true,
  });
  const result = await runDirectAnalysis(
    fixture.dependencies(provider),
    fixture.path,
    "procedure_pseudo_code",
    { procedure: "0x1000", document: "fixture" },
    { includeEvidenceSources: true, snapshotPath: fixture.snapshotPath },
  );
  expect(result.ok).toBe(false);
  expect(result.sourceEvidence).toHaveLength(1);
  await expect(readFile(fixture.snapshotPath)).rejects.toMatchObject({
    code: "ENOENT",
  });
  const outputPath = join(dirname(fixture.snapshotPath), "missing-source.json");
  const { value: output } = await publishCliAnalysisEvidence(result, {
    operation: "procedure_pseudo_code",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: outputPath,
  });
  const failure = output as {
    details: {
      source_closure: {
        records: Evidence[];
        omitted: { evidence_id: string }[];
        complete: boolean;
      };
    };
  };
  expect(failure.details.source_closure).toMatchObject({
    recovery: expect.not.stringContaining("snapshot_path"),
  });
  expect(failure.details.source_closure.complete).toBe(false);
  expect(
    failure.details.source_closure.records.map((record) => record.evidence_id),
  ).toEqual(result.sourceEvidence?.map((record) => record.evidence_id));
  expect(failure.details.source_closure.omitted).toEqual([
    { evidence_id: `ev_${"0".repeat(64)}`, reason: "not_captured" },
  ]);
  await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains completed function sources when cancellation arrives as execution returns", async () => {
  const fixture = await createSnapshotReplayFixture(
    "rea-direct-cancel-source-",
  );
  const provider = fixture.createProvider({
    supportedOperations: ["analyze_function"],
    sourceEvidence: true,
  });
  const session = createTestBinarySession(provider);
  const execute = session.execute.bind(session);
  const controller = new AbortController();
  session.execute = async (...args) => {
    const result = await execute(...args);
    if (args[0] === "analyze_function") controller.abort();
    return result;
  };
  const dependencies = {
    ...fixture.dependencies(provider),
    createBinarySession: () => session,
  };
  const result = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "analyze_function",
    { procedure: "0x1000" },
    { signal: controller.signal, includeEvidenceSources: true },
  );
  expect(result.ok).toBe(false);
  const outputPath = join(dirname(fixture.snapshotPath), "cancelled.json");
  const { value: output } = await publishCliAnalysisEvidence(result, {
    operation: "analyze_function",
    signal: controller.signal,
    detail: "complete",
    evidenceOutput: outputPath,
  });
  const failure = output as {
    code: string;
    details: {
      partial_observation: Evidence;
      source_closure: { records: Evidence[]; complete: boolean };
    };
  };
  expect(failure.code).toBe("cancelled");
  expect(failure.details.source_closure.complete).toBe(true);
  expect(
    failure.details.source_closure.records.map((record) => record.evidence_id),
  ).toEqual(failure.details.partial_observation.evidence_links);
  await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("publishes captured function sources when completed parent admission fails", async () => {
  const fixture = await createSnapshotReplayFixture(
    "rea-direct-parent-admission-",
  );
  const provider = fixture.createProvider({
    supportedOperations: ["analyze_function"],
    sourceEvidence: true,
  });
  const session = createTestBinarySession(provider);
  session.importEvidenceBundle = () =>
    err(new EvidenceIntegrityError("controlled parent admission failure"));
  const dependencies = {
    ...fixture.dependencies(provider),
    createBinarySession: () => session,
  };
  const result = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "analyze_function",
    { procedure: "0x1000" },
    { includeEvidenceSources: true },
  );
  expect(result.ok).toBe(false);
  const sourceIds = [...fixture.sources.keys()];
  expect(sourceIds).toHaveLength(1);
  const outputPath = join(dirname(fixture.snapshotPath), "refused.json");
  const { value: output } = await publishCliAnalysisEvidence(result, {
    operation: "analyze_function",
    signal: new AbortController().signal,
    detail: "complete",
    evidenceOutput: outputPath,
  });
  expect(output).toMatchObject({
    code: "evidence_integrity_mismatch",
    details: { diagnostics: { evidence_bundle: { path: outputPath } } },
  });
  expect(output).not.toHaveProperty("details.source_closure");
  const bundle = parseEvidenceBundle(
    JSON.parse(await readFile(outputPath, "utf8")),
  );
  const parent = bundle.records.find(
    (record) => record.operation === "analyze_function",
  );
  expect(parent).toBeDefined();
  expect(parent?.evidence_links).toEqual(sourceIds);
  expect(bundle.records.map((record) => record.evidence_id).sort()).toEqual(
    [parent!.evidence_id, ...sourceIds].sort(),
  );
});

it("runs decompile export against the provider after loading a pseudocode snapshot", async () => {
  const fixture = await createSnapshotReplayFixture("rea-directory-snapshot-");
  const original = fixture.createProvider({
    supportedOperations: ["list_procedures", "procedure_pseudo_code"],
  });
  const provider: AnalysisProvider = {
    ...original,
    createClient: (...args) => {
      const client = original.createClient(...args);
      return {
        ...client,
        execute: async (operation, parameters, options) => {
          const result = await client.execute(operation, parameters, options);
          return result.ok && operation === "procedure_pseudo_code"
            ? ok({
                ...result.value,
                sourceDescriptor: {
                  kind: "single-function-decompile" as const,
                },
              })
            : result;
        },
      };
    },
  };
  const dependencies = fixture.dependencies(provider);
  const first = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "procedure_pseudo_code",
    { procedure: "0x1000", document: fixture.path },
    { snapshotPath: fixture.snapshotPath },
  );
  expect(first.ok).toBe(true);
  const snapshot = await readAnalysisSnapshot(fixture.snapshotPath);
  if (!snapshot.ok) throw snapshot.error;
  expect(
    snapshot.value.entries.some(
      (entry) => entry.operation === "procedure_pseudo_code",
    ),
  ).toBe(true);
  const directory = join(dirname(fixture.snapshotPath), "export");
  const exported = await runDirectAnalysis(
    dependencies,
    fixture.path,
    "decompile_all",
    { output_directory: directory, layout: "address", resume: false },
    { snapshotPath: fixture.snapshotPath },
  );
  expect(exported.ok, JSON.stringify(exported)).toBe(true);
  expect(
    fixture.calls.filter((name) => name === "procedure_pseudo_code"),
  ).toHaveLength(2);
  const index = JSON.parse(
    await readFile(join(directory, "decompile-index.json"), "utf8"),
  ) as { functions: Array<{ provider_source?: unknown }> };
  expect(index.functions[0]?.provider_source).toEqual({
    status: "reported",
    source: { kind: "single-function-decompile" },
  });
});
