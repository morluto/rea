import { noProviderEffects } from "../../../tests/fixtures/analysisExecution.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { displayedEvidenceSubject } from "../../../tests/fixtures/evidenceSubject.js";
import { describe, expect, it } from "vitest";

import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import type { RelationshipCoverage } from "../../domain/relationshipCoverage.js";
import {
  ANALYSIS_SNAPSHOT_PROFILE,
  ANALYSIS_SNAPSHOT_PROVIDER,
  ANALYSIS_SNAPSHOT_TARGET,
  snapshotExecution,
} from "../../domain/analysisSnapshot.fixture.js";
import {
  createEvidence,
  evidenceSubject,
  immutableEvidence,
} from "../../domain/evidence.js";
import { createAnalysisExecutionEvidence } from "../../domain/analysisObservation.js";
import {
  createEvidenceBundle,
  createImmutableEvidenceBundle,
  evidenceBundleForTarget,
} from "../../domain/evidenceBundle.js";
import { ok } from "../../domain/result.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import {
  createAnalysisSnapshotEntry,
  createAnalysisSnapshotWorkflowEntry,
  immutableAnalysisSnapshot,
  parseAnalysisSnapshot,
  serializeAnalysisSnapshot,
  snapshotEvidenceForQuery,
  snapshotBinding,
  snapshotTarget,
} from "../../domain/analysisSnapshot.js";
import { REA_WORKFLOW_PROVIDER } from "../../domain/investigationProviders.js";
import { APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE } from "../../native/NativeMacOSProviderMetadata.js";
import { workflowAnalysisProfile } from "../WorkflowAnalysisProfile.js";
import type {
  AnalysisOperation,
  CapabilityDescriptor,
} from "../../ports/AnalysisProvider.js";
import {
  AnalysisSnapshotCache,
  isSnapshotCacheable,
  replaysOnlyFromImportedSnapshot,
  isSourceEvidenceRetainable,
} from "./AnalysisSnapshotCache.js";
import { EvidenceLedger } from "../investigation/EvidenceLedger.js";

import { nativeCallGraphSchema } from "../../domain/native/nativeCallGraph.js";

type SnapshotRecord = Parameters<AnalysisSnapshotCache["record"]>[0];

const recordProcedureInfo = (
  cache: AnalysisSnapshotCache,
  parameters: SnapshotRecord["parameters"],
  execution: SnapshotRecord["execution"],
) =>
  cache.record({
    target: ANALYSIS_SNAPSHOT_TARGET,
    profile: ANALYSIS_SNAPSHOT_PROFILE,
    operation: "procedure_info",
    parameters,
    execution,
  });

it.each(["provider", "workflow"] as const)(
  "owns nested %s execution data before returning control to callers",
  (kind) => {
    const cache = new AnalysisSnapshotCache();
    const target = structuredClone(ANALYSIS_SNAPSHOT_TARGET);
    const profile = structuredClone(ANALYSIS_SNAPSHOT_PROFILE);
    const analysisProfile =
      kind === "provider" ? profile : workflowAnalysisProfile(profile);
    const execution = createAnalysisExecution(
      { nested: { value: "original" } },
      structuredClone(
        kind === "provider"
          ? ANALYSIS_SNAPSHOT_PROVIDER
          : REA_WORKFLOW_PROVIDER,
      ),
      {
        rawResult: { nested: { value: "raw" } },
        subject: target,
        analysisProfile,
        locations: [{ kind: "address", address: "0x1000" }],
        relationshipCoverage: {
          status: "partial",
          limitations: ["original coverage"],
          limited_directions: ["callers", "callees"],
        },
      },
    );
    const input = {
      target,
      profile,
      operation: "procedure_info" as const,
      parameters: { address: "0x1000", document: "fixture" },
      execution: { ...execution, analysisProfile },
    };
    if (kind === "provider") cache.record(input);
    else
      cache.recordWorkflow({
        ...input,
        execution: snapshotExecution(input.execution),
      });
    const entries = () =>
      kind === "provider" ? cache.entries() : cache.workflowEntries();
    const expected = entries();
    for (const payload of [execution.result, execution.rawResult]) {
      if (payload === null || typeof payload !== "object")
        throw new Error("Expected structured observation payload");
      Reflect.set(payload, "nested", { value: "caller edit" });
    }
    const location = execution.locations[0];
    if (location !== undefined) Reflect.set(location, "address", "0x2000");
    if (execution.relationshipCoverage?.status === "partial")
      execution.relationshipCoverage.limitations.push("caller edit");
    Reflect.set(execution.limitations, 0, "caller limitation");
    Reflect.set(execution.provider, "name", "caller provider");
    Reflect.set(execution.subject, "path", "/tmp/caller-edited-subject");
    if (kind === "workflow") {
      const upstream = analysisProfile.parameters.upstream_analysis_profile;
      if (upstream === null || typeof upstream !== "object")
        throw new Error("Expected nested workflow profile");
      Reflect.set(upstream, "parameters", { loader: "caller profile" });
    }
    expect(entries()).toEqual(expected);
  },
);

it("exports independent nested query, workflow and Evidence payloads", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const result = { nested: [{ text: "ret" }], name: "main" };
  const parameters = { address: "0x1000", document: "fixture" };
  const workflowProfile = workflowAnalysisProfile(profile);
  recordProcedureInfo(
    cache,
    parameters,
    createAnalysisExecution(result, ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: target,
      analysisProfile: profile,
      rawResult: result,
    }),
  );
  cache.recordWorkflow({
    target,
    profile,
    operation: "analyze_function",
    parameters,
    execution: {
      ...snapshotExecution(
        createAnalysisExecution(result, REA_WORKFLOW_PROVIDER, {
          subject: target,
          rawResult: result,
        }),
      ),
      analysisProfile: workflowProfile,
    },
  });
  const bundle = createEvidenceBundle([
    createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
      operation: "procedure_info",
      parameters,
      result,
      rawResult: result,
      analysisProfile: profile,
    }),
    createEvidence(target, REA_WORKFLOW_PROVIDER, {
      operation: "analyze_function",
      confidence: "derived",
      parameters,
      result,
      rawResult: result,
      analysisProfile: workflowProfile,
    }),
  ]);
  const exported = cache.export(target, profile, bundle);
  if (!exported.ok) throw exported.error;
  const expected = serializeAnalysisSnapshot(exported.value);
  const changed = JSON.stringify(exported.value).replaceAll(
    '"ret"',
    '"changed"',
  );
  for (const payload of [
    ...exported.value.entries.flatMap(({ execution }) => [
      execution.result,
      execution.raw_result,
    ]),
    ...exported.value.workflow_entries.flatMap(({ execution }) => [
      execution.result,
      execution.raw_result,
    ]),
    ...exported.value.evidence_bundle.records.flatMap((record) => [
      record.normalized_result,
      record.raw_result,
    ]),
  ]) {
    if (
      typeof payload !== "object" ||
      payload === null ||
      Array.isArray(payload)
    )
      throw new Error("Expected nested fixture result");
    Reflect.set(payload, "nested", [{ text: "changed" }]);
  }
  expect(JSON.stringify(exported.value)).toBe(changed);
  const fresh = cache.export(target, profile, bundle);
  if (!fresh.ok) throw fresh.error;
  expect(serializeAnalysisSnapshot(fresh.value)).toBe(expected);
});

it.each(["provider", "workflow"] as const)(
  "refreshes only the authenticated %s display dependency and preserves earlier snapshots",
  (kind) => {
    const cache = new AnalysisSnapshotCache();
    const ledger = new EvidenceLedger();
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const profile = ANALYSIS_SNAPSHOT_PROFILE;
    const parameters = { address: "0x1000", document: "fixture" };
    const operation =
      kind === "provider" ? "procedure_info" : "analyze_function";
    const provider =
      kind === "provider" ? ANALYSIS_SNAPSHOT_PROVIDER : REA_WORKFLOW_PROVIDER;
    const evidenceProfile =
      kind === "provider" ? profile : workflowAnalysisProfile(profile);
    const dependencies = [1, 2].map((source) =>
      createEvidence(target, provider, {
        operation: "source",
        parameters: { source },
        result: source,
      }),
    );
    for (const dependency of dependencies)
      expect(ledger.record(dependency).ok).toBe(true);
    const evidence = createEvidence(target, provider, {
      operation,
      parameters,
      evidenceLinks: dependencies.map(({ evidence_id }) => evidence_id),
      result: "original",
      analysisProfile: evidenceProfile,
      confidence: kind === "provider" ? "observed" : "derived",
    });
    const execution = createAnalysisExecution("original", provider, {
      subject: target,
      analysisProfile: evidenceProfile,
    });
    if (kind === "provider")
      cache.record({ target, profile, operation, parameters, execution });
    else
      cache.recordWorkflow({
        target,
        profile,
        operation,
        parameters,
        execution: snapshotExecution({
          ...execution,
          analysisProfile: evidenceProfile,
        }),
      });
    expect(ledger.record(evidence).ok).toBe(true);
    const before = cache.export(target, profile, ledger.export());
    if (!before.ok) throw before.error;
    const nameOnly = {
      ...evidence,
      subject: displayedEvidenceSubject(evidence.subject, {
        name: "display-only-name",
      }),
    };
    const alternative = createEvidence(target, provider, {
      operation,
      parameters,
      result: "alternative",
      analysisProfile: evidenceProfile,
      confidence: kind === "provider" ? "observed" : "derived",
    });
    expect(ledger.record(alternative).ok).toBe(true);
    const relocate = (record: typeof evidence) => {
      if (record.subject.identity.kind !== "file")
        throw new Error("Expected fixture subject");
      return {
        ...record,
        subject: displayedEvidenceSubject(record.subject, {
          local_path: "/relocated/fixture",
          name: "renamed",
        }),
      };
    };
    const unrelated = ledger.import(
      createEvidenceBundle([
        nameOnly,
        relocate(alternative),
        ...dependencies.map(relocate),
      ]),
    );
    if (!unrelated.ok) throw unrelated.error;
    cache.refreshEvidenceMetadata(unrelated.value.replacements);
    expect(cache.entries()).toEqual(before.value.entries);
    expect(cache.workflowEntries()).toEqual(before.value.workflow_entries);
    const relocated = relocate(evidence);
    const imported = ledger.import(createEvidenceBundle([relocated]));
    if (!imported.ok) throw imported.error;
    cache.refreshEvidenceMetadata(imported.value.replacements);
    const after = cache.export(target, profile, ledger.export());
    if (!after.ok) throw after.error;
    const entries =
      kind === "provider" ? after.value.entries : after.value.workflow_entries;
    expect(entries[0]?.execution.subject.local_path).toBe("/relocated/fixture");
    expect(entries[0]?.execution.result).toBe("original");
    expect(after.value.evidence_bundle.records).toContainEqual(relocated);
    const originalEntries =
      kind === "provider"
        ? before.value.entries
        : before.value.workflow_entries;
    expect(originalEntries[0]?.execution.subject.local_path).toBe(target.path);
  },
);

it.each(["provider", "workflow"] as const)(
  "exports target-scoped %s rows without changing retained observations",
  (kind) => {
    const cache = new AnalysisSnapshotCache();
    const ledger = new EvidenceLedger();
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const profile = ANALYSIS_SNAPSHOT_PROFILE;
    const operation = kind === "provider" ? "procedure_info" : "trace_feature";
    const provider =
      kind === "provider" ? ANALYSIS_SNAPSHOT_PROVIDER : REA_WORKFLOW_PROVIDER;
    const analysisProfile =
      kind === "provider"
        ? profile
        : workflowAnalysisProfile(profile, operation);
    const child = { ...target, path: "/tmp/child", sha256: "b".repeat(64) };
    for (const [index, subject] of [target, null, child].entries()) {
      const parameters = { address: `0x${index}000` };
      const result = { observation: index };
      const execution = createAnalysisExecution(result, provider, {
        subject,
        analysisProfile,
      });
      const input = {
        target,
        profile,
        operation,
        parameters,
        execution: { ...execution, subject, analysisProfile },
      };
      if (kind === "provider")
        cache.record({ ...input, operation: "procedure_info" });
      else
        cache.recordWorkflow({
          ...input,
          execution: snapshotExecution(input.execution),
        });
      expect(
        ledger.record(
          createEvidence(subject ?? unknownTarget("not-observed"), provider, {
            operation,
            parameters,
            result,
            analysisProfile,
            confidence: kind === "provider" ? "observed" : "derived",
          }),
        ).ok,
      ).toBe(true);
    }
    const before =
      kind === "provider" ? cache.entries() : cache.workflowEntries();
    expect(before).toHaveLength(3);
    const evidence = ledger.export();
    const exported = cache.export(
      target,
      profile,
      evidenceBundleForTarget(evidence, target.sha256),
    );
    if (!exported.ok) throw exported.error;
    const snapshot = parseAnalysisSnapshot(
      JSON.parse(serializeAnalysisSnapshot(exported.value)),
    );
    const saved =
      kind === "provider" ? snapshot.entries : snapshot.workflow_entries;
    expect(saved).toHaveLength(1);
    expect(saved[0]?.execution.subject.identity).toMatchObject({
      sha256: target.sha256,
    });
    expect(snapshot.evidence_bundle.records).toHaveLength(1);
    expect(
      kind === "provider" ? cache.entries() : cache.workflowEntries(),
    ).toEqual(before);
    expect(ledger.export()).toEqual(evidence);
    const restored = new AnalysisSnapshotCache();
    expect(restored.stage(snapshot)).toBe(1);
    expect(
      kind === "provider" ? restored.entries() : restored.workflowEntries(),
    ).toEqual(saved);
    if (kind === "provider") {
      expect(
        cache.lookup(target, profile, "procedure_info", { address: "0x1000" })
          ?.subject,
      ).toBeNull();
      expect(
        cache.lookup(target, profile, "procedure_info", { address: "0x2000" })
          ?.subject?.sha256,
      ).toBe(child.sha256);
    }
  },
);

it("counts newly retained direct and workflow bindings when staging", () => {
  const source = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const parameters = { address: "0x1000" };
  const workflowProfile = workflowAnalysisProfile(profile, "trace_feature");
  recordProcedureInfo(
    source,
    parameters,
    createAnalysisExecution("direct", ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: target,
      analysisProfile: profile,
    }),
  );
  source.recordWorkflow({
    target,
    profile,
    operation: "trace_feature",
    parameters: { query: "feature" },
    execution: {
      ...snapshotExecution(
        createAnalysisExecution("workflow", REA_WORKFLOW_PROVIDER, {
          subject: target,
        }),
      ),
      analysisProfile: workflowProfile,
    },
  });
  const bundle = createEvidenceBundle([
    createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
      operation: "procedure_info",
      parameters,
      result: "direct",
      analysisProfile: profile,
    }),
    createEvidence(target, REA_WORKFLOW_PROVIDER, {
      operation: "trace_feature",
      confidence: "derived",
      parameters: { query: "feature" },
      result: "workflow",
      analysisProfile: workflowProfile,
    }),
  ]);
  const exported = source.export(target, profile, bundle);
  if (!exported.ok) throw exported.error;
  const snapshot = parseAnalysisSnapshot(
    JSON.parse(serializeAnalysisSnapshot(exported.value)),
  );
  expect(snapshot.entries).toHaveLength(1);
  expect(snapshot.workflow_entries).toHaveLength(1);

  const workflowOnly = new AnalysisSnapshotCache();
  expect(workflowOnly.stage({ ...snapshot, entries: [] })).toBe(1);
  expect(workflowOnly.workflowEntries()).toHaveLength(1);

  const staged = new AnalysisSnapshotCache();
  expect(staged.stage(snapshot)).toBe(2);
  expect(staged.entries()).toHaveLength(1);
  expect(staged.workflowEntries()).toHaveLength(1);
  expect(staged.stage(snapshot), "replacements are not new entries").toBe(0);
});

it("rebinds replayed target subjects while preserving child artifact subjects", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const relocatedTarget = { ...target, path: "/tmp/relocated-app" };
  const parameters = { address: "0x1000" };
  const locations = [{ kind: "address" as const, address: "0x1000" }];
  recordProcedureInfo(
    cache,
    parameters,
    createAnalysisExecution({ name: "main" }, ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: target,
      rawResult: { provider: "raw" },
      locations,
      analysisProfile: profile,
    }),
  );

  const replayedTarget = cache.lookup(
    relocatedTarget,
    profile,
    "procedure_info",
    parameters,
  );
  expect(replayedTarget?.subject?.path).toBe(relocatedTarget.path);
  expect(replayedTarget?.rawResult).toEqual({ provider: "raw" });
  expect(replayedTarget?.locations).toEqual(locations);

  const childSubject = {
    path: "/tmp/child.zip",
    sha256: "b".repeat(64),
    format: "zip" as const,
  };
  const childParameters = { address: "0x2000" };
  recordProcedureInfo(
    cache,
    childParameters,
    createAnalysisExecution({ name: "child" }, ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: childSubject,
      analysisProfile: profile,
    }),
  );
  expect(
    cache.lookup(relocatedTarget, profile, "procedure_info", childParameters)
      ?.subject,
  ).toMatchObject(childSubject);
});

it("keeps one exportable binding when a query switches between provider and workflow", () => {
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const operation = "inspect_native_dispatch_metadata";
  const parameters = { max_records: 10 };
  const query = { target, profile, operation, parameters } as const;
  const workflowProfile = workflowAnalysisProfile(profile, operation);
  const observed = createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
    operation,
    parameters,
    result: "direct",
    analysisProfile: profile,
  });
  const derived = createEvidence(target, REA_WORKFLOW_PROVIDER, {
    operation,
    parameters,
    result: "workflow",
    analysisProfile: workflowProfile,
    confidence: "derived",
    evidenceLinks: [observed.evidence_id],
  });
  const bundle = createEvidenceBundle([observed, derived]);
  const provider = {
    ...query,
    execution: createAnalysisExecution("direct", ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: target,
      analysisProfile: profile,
    }),
  };
  const workflow = {
    ...query,
    execution: {
      ...snapshotExecution(
        createAnalysisExecution("workflow", REA_WORKFLOW_PROVIDER, {
          subject: target,
        }),
      ),
      analysisProfile: workflowProfile,
    },
  };
  const source = new AnalysisSnapshotCache();
  const exported = (cache: AnalysisSnapshotCache) => {
    const snapshot = cache.export(target, profile, bundle);
    if (!snapshot.ok) throw snapshot.error;
    return snapshot.value;
  };
  source.record(provider);
  const direct = exported(source);
  source.recordWorkflow(workflow);
  const composed = exported(source);
  expect(composed.entries).toEqual([]);
  expect(composed.workflow_entries).toHaveLength(1);
  expect(composed.evidence_bundle.records).toHaveLength(2);
  source.record(provider);
  expect(exported(source)).toEqual(direct);

  const cache = new AnalysisSnapshotCache();
  const lookup = () => cache.lookup(target, profile, operation, parameters);
  expect(cache.stage(direct)).toBe(1);
  expect(lookup()?.evidenceId).toBe(observed.evidence_id);
  expect(cache.stage(composed)).toBe(0);
  expect(lookup()).toBeUndefined();
  expect(exported(cache)).toEqual(composed);
  expect(cache.stage(direct)).toBe(0);
  expect(lookup()?.evidenceId).toBe(observed.evidence_id);
  expect(exported(cache)).toEqual(direct);
});

it("binds an omitted subject to the selected target in snapshot replay", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const relocatedTarget = { ...target, path: "/tmp/relocated-default-target" };
  const parameters = { address: "0x2a00" };
  const execution = createAnalysisExecution(
    { name: "default-bound" },
    ANALYSIS_SNAPSHOT_PROVIDER,
    { analysisProfile: profile },
  );
  expect(execution).not.toHaveProperty("subject");
  recordProcedureInfo(cache, parameters, execution);

  const snapshot = cache.export(
    target,
    profile,
    createEvidenceBundle([
      createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
        operation: "procedure_info",
        parameters,
        result: { name: "default-bound" },
        analysisProfile: profile,
      }),
    ]),
  );
  if (!snapshot.ok) throw snapshot.error;
  expect(snapshot.value.entries[0]?.execution.subject.local_path).toBe(
    target.path,
  );
  const reparsed = parseAnalysisSnapshot(
    JSON.parse(serializeAnalysisSnapshot(snapshot.value)),
  );
  expect(reparsed.entries[0]?.execution.subject.local_path).toBe(target.path);
  cache.clear();
  const imported = cache.import(
    reparsed,
    { target: relocatedTarget, profile },
    () => ok(0),
  );
  expect(imported.ok).toBe(true);
  expect(
    cache.lookup(relocatedTarget, profile, "procedure_info", parameters)
      ?.subject?.path,
  ).toBe(relocatedTarget.path);
});

it("preserves an explicitly unbound subject through snapshot replay", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const parameters = { address: "0x3000" };
  recordProcedureInfo(
    cache,
    parameters,
    createAnalysisExecution({ name: "unbound" }, ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: null,
      analysisProfile: profile,
    }),
  );

  expect(
    cache.lookup(
      { ...target, path: "/tmp/relocated-unbound-target" },
      profile,
      "procedure_info",
      parameters,
    )?.subject,
  ).toBeNull();
});

describe("analysis snapshot cache capacity", () => {
  it("shares capacity across query kinds while allowing replacements and fresh partitions", () => {
    const cache = new AnalysisSnapshotCache();
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const profile = ANALYSIS_SNAPSHOT_PROFILE;
    const execution = {
      ...snapshotExecution(
        createAnalysisExecution("workflow", REA_WORKFLOW_PROVIDER, {
          subject: target,
        }),
      ),
      analysisProfile: workflowAnalysisProfile(profile),
    };
    const workflowInput = {
      target,
      profile,
      operation: "trace_feature",
      parameters: { query: "existing" },
      execution,
    };
    for (let index = 0; index < 9_999; index += 1)
      cache.recordWorkflow({
        ...workflowInput,
        parameters: { query: String(index) },
      });
    const directInput = {
      target,
      profile,
      operation: "address_name" as const,
      parameters: { address: "0x1000", document: "fixture" },
      execution: createAnalysisExecution(
        "initial",
        ANALYSIS_SNAPSHOT_PROVIDER,
        { subject: target, analysisProfile: profile },
      ),
    };
    cache.record(directInput);
    cache.record({
      ...directInput,
      parameters: { address: "0x2000", document: "fixture" },
    });
    cache.recordWorkflow(workflowInput);
    expect(cache.entries()).toHaveLength(1);
    expect(cache.workflowEntries()).toHaveLength(9_999);

    cache.record({
      ...directInput,
      execution: { ...directInput.execution, result: "updated" },
    });
    cache.recordWorkflow({
      ...workflowInput,
      parameters: { query: "0" },
      execution: { ...execution, result: "updated" },
    });
    expect(
      cache.lookup(target, profile, "address_name", directInput.parameters)
        ?.result,
    ).toBe("updated");
    expect(
      cache.workflowEntries().find(({ parameters }) => parameters.query === "0")
        ?.execution.result,
    ).toBe("updated");

    const incoming = createAnalysisSnapshotWorkflowEntry({
      ...workflowInput,
      target: snapshotTarget(target),
      binding: snapshotBinding(profile),
    });
    const evidence = createEvidence(target, REA_WORKFLOW_PROVIDER, {
      operation: workflowInput.operation,
      confidence: "derived",
      parameters: workflowInput.parameters,
      result: execution.result,
      rawResult: execution.rawResult,
      analysisProfile: execution.analysisProfile,
      limitations: execution.limitations,
      locations: execution.locations,
    });
    expect(
      cache.stage(
        parseAnalysisSnapshot({
          target: snapshotTarget(target),
          binding: snapshotBinding(profile),
          entries: [],
          workflow_entries: [incoming],
          evidence_bundle: createEvidenceBundle([evidence]),
        }),
      ),
      "a capacity-refused workflow binding is not counted",
    ).toBe(0);
    expect(cache.workflowEntries()).toHaveLength(9_999);

    cache.recordWorkflow({
      ...workflowInput,
      operation: directInput.operation,
      parameters: directInput.parameters,
    });
    expect(cache.entries()).toHaveLength(0);
    expect(cache.recordingRefusal(directInput)).toBeUndefined();
    cache.record(directInput);
    expect(cache.entries()).toHaveLength(1);
    expect(cache.workflowEntries()).toHaveLength(9_999);

    const otherTarget = { ...target, sha256: "b".repeat(64) };
    cache.recordWorkflow({
      ...workflowInput,
      target: otherTarget,
      execution: { ...execution, subject: evidenceSubject(otherTarget) },
    });
    expect(cache.entries()).toEqual([]);
    expect(cache.workflowEntries()).toHaveLength(1);
    cache.clear();
    cache.record({
      ...directInput,
      target: otherTarget,
      execution: { ...directInput.execution, subject: otherTarget },
    });
    expect(cache.entries()).toHaveLength(1);
    expect(cache.workflowEntries()).toEqual([]);
  });
});

describe("analysis snapshot cache policy", () => {
  it.each<{
    policy?: CapabilityDescriptor["cachePolicy"];
    operation?: CapabilityDescriptor["operation"];
    effects?: Partial<CapabilityDescriptor["effects"]>;
    parameters?: Record<string, string>;
    cacheable: boolean;
  }>([
    { cacheable: false },
    { policy: "snapshot", cacheable: true },
    { policy: "live", cacheable: false },
    {
      policy: "live",
      effects: { mayWriteFilesystem: false },
      cacheable: false,
    },
    {
      policy: "snapshot",
      effects: { mutatesArtifact: true },
      cacheable: false,
    },
    {
      policy: "snapshot",
      effects: { changesPermissions: true },
      cacheable: false,
    },
    {
      policy: "snapshot",
      operation: "decode_interface_builder",
      cacheable: false,
    },
    {
      policy: "snapshot",
      operation: "inspect_asset_catalog",
      cacheable: false,
    },
    {
      policy: "snapshot",
      operation: "inspect_keyed_archive",
      cacheable: false,
    },
    {
      policy: "snapshot",
      operation: "trace_dylib_resolution",
      cacheable: false,
    },
    { policy: "snapshot", operation: "list_documents", cacheable: false },
    { policy: "snapshot", operation: "list_strings", cacheable: false },
    {
      policy: "snapshot",
      operation: "address_name",
      parameters: { document: "fixture" },
      cacheable: false,
    },
  ])(
    "keeps explicit cache policy within immutable and state-independent boundaries: %j",
    ({
      policy,
      operation = "analyze_function",
      effects,
      parameters = {},
      cacheable,
    }) => {
      const descriptor: CapabilityDescriptor = {
        provider: ANALYSIS_SNAPSHOT_PROVIDER,
        operation,
        available: true,
        reason: null,
        ...(policy === undefined ? {} : { cachePolicy: policy }),
        effects: {
          mutatesArtifact: false,
          launchesProcess: true,
          mayShowUi: false,
          mayAccessNetwork: false,
          mayWriteFilesystem: true,
          changesPermissions: false,
          requiresRoot: false,
          ...effects,
        },
        limitations: [],
      };
      expect(isSnapshotCacheable(operation, descriptor, parameters)).toBe(
        cacheable,
      );
    },
  );
});

describe("document-scoped snapshot admission", () => {
  it("retains caller observations without a document while refusing to replay them", () => {
    const descriptor: CapabilityDescriptor = {
      operation: "procedure_callers",
      provider: ANALYSIS_SNAPSHOT_PROVIDER,
      available: true,
      reason: null,
      effects: noProviderEffects(),
      limitations: [],
    };
    const parameters = { procedure: "0x1000" };
    expect(
      isSourceEvidenceRetainable("procedure_callers", descriptor, parameters),
    ).toBe(true);
    expect(
      isSnapshotCacheable("procedure_callers", descriptor, parameters),
    ).toBe(false);
    expect(
      isSnapshotCacheable("procedure_callers", descriptor, {
        ...parameters,
        document: "fixture",
      }),
    ).toBe(true);
    const callees = { ...descriptor, operation: "procedure_callees" as const };
    expect(
      isSourceEvidenceRetainable("procedure_callees", callees, parameters),
    ).toBe(true);
    const pseudocode = {
      ...descriptor,
      operation: "procedure_pseudo_code" as const,
    };
    expect(
      isSourceEvidenceRetainable(
        "procedure_pseudo_code",
        pseudocode,
        parameters,
      ),
    ).toBe(false);
    expect(
      isSourceEvidenceRetainable("procedure_pseudo_code", pseudocode, {
        ...parameters,
        document: "fixture",
      }),
    ).toBe(true);
    const ghidra = {
      ...pseudocode,
      provider: { ...pseudocode.provider, id: "ghidra" },
    };
    expect(
      isSnapshotCacheable("procedure_pseudo_code", ghidra, parameters),
    ).toBe(false);
    expect(
      isSnapshotCacheable(
        "procedure_pseudo_code",
        ghidra,
        parameters,
        "one-shot-target",
      ),
    ).toBe(true);
    expect(
      isSnapshotCacheable(
        "procedure_pseudo_code",
        ghidra,
        parameters,
        "session-target",
      ),
    ).toBe(true);
    expect(
      isSnapshotCacheable(
        "procedure_pseudo_code",
        pseudocode,
        parameters,
        "session-target",
      ),
    ).toBe(false);
    expect(
      replaysOnlyFromImportedSnapshot(
        "procedure_pseudo_code",
        parameters,
        "session-target",
      ),
    ).toBe(true);
    expect(
      replaysOnlyFromImportedSnapshot(
        "procedure_pseudo_code",
        { ...parameters, document: "image" },
        "session-target",
      ),
    ).toBe(false);
    expect(
      replaysOnlyFromImportedSnapshot(
        "procedure_pseudo_code",
        parameters,
        "one-shot-target",
      ),
    ).toBe(false);
    for (const refused of [
      pseudocode,
      { ...ghidra, cachePolicy: "live" as const },
      { ...ghidra, effects: { ...ghidra.effects, mutatesArtifact: true } },
      { ...ghidra, effects: { ...ghidra.effects, changesPermissions: true } },
    ])
      expect(
        isSnapshotCacheable(
          "procedure_pseudo_code",
          refused,
          parameters,
          "one-shot-target",
        ),
      ).toBe(false);
  });
});

it("retains producer-required xrefs without replaying a filesystem-writing query", () => {
  const descriptor: CapabilityDescriptor = {
    operation: "xrefs",
    provider: ANALYSIS_SNAPSHOT_PROVIDER,
    available: true,
    reason: null,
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
  };
  const xrefs = descriptor;
  expect(
    isSourceEvidenceRetainable("xrefs", xrefs, { address: "0x1000" }),
  ).toBe(false);
  expect(isSnapshotCacheable("xrefs", xrefs, { address: "0x1000" })).toBe(
    false,
  );
  expect(isSourceEvidenceRetainable("xrefs", xrefs, {})).toBe(false);
  const writingXrefs = {
    ...xrefs,
    effects: { ...xrefs.effects, mayWriteFilesystem: true },
  };
  expect(
    isSourceEvidenceRetainable("xrefs", writingXrefs, { address: "0x1000" }),
  ).toBe(false);
  expect(
    isSourceEvidenceRetainable(
      "xrefs",
      writingXrefs,
      { address: "0x1000" },
      { requiresSourceEvidence: true },
    ),
  ).toBe(true);
  expect(
    isSourceEvidenceRetainable(
      "xrefs",
      writingXrefs,
      {},
      { requiresSourceEvidence: true },
    ),
  ).toBe(false);
  expect(
    isSourceEvidenceRetainable(
      "xrefs",
      {
        ...writingXrefs,
        effects: { ...writingXrefs.effects, mutatesArtifact: true },
      },
      { address: "0x1000" },
      { requiresSourceEvidence: true },
    ),
  ).toBe(false);
  expect(
    isSnapshotCacheable("xrefs", writingXrefs, {
      address: "0x1000",
      document: "fixture",
    }),
  ).toBe(false);
});

describe("analysis snapshot cache partitioning", () => {
  it.each<{
    operation: Exclude<AnalysisOperation, "health">;
    parameters: Record<string, string>;
    cacheable: boolean;
  }>([
    { operation: "list_strings", parameters: {}, cacheable: false },
    {
      operation: "list_strings",
      parameters: { document: "fixture" },
      cacheable: true,
    },
    {
      operation: "address_name",
      parameters: { document: "fixture" },
      cacheable: false,
    },
    {
      operation: "address_name",
      parameters: { document: "fixture", address: "0x1000" },
      cacheable: true,
    },
    { operation: "binary_overview", parameters: {}, cacheable: true },
  ])(
    "retains explicit document and cursor requirements for $operation",
    ({ operation, parameters, cacheable }) => {
      const descriptor: CapabilityDescriptor = {
        operation,
        provider: ANALYSIS_SNAPSHOT_PROVIDER,
        available: true,
        reason: null,
        effects: noProviderEffects(),
        limitations: [],
      };
      expect(isSnapshotCacheable(operation, descriptor, parameters)).toBe(
        cacheable,
      );
    },
  );

  it("returns detached data only from the exact provider/profile partition", () => {
    const cache = new AnalysisSnapshotCache();
    const execution = createAnalysisExecution(
      "main",
      ANALYSIS_SNAPSHOT_PROVIDER,
      {
        analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
        rawResult: "main",
        subject: {
          path: ANALYSIS_SNAPSHOT_TARGET.path,
          sha256: ANALYSIS_SNAPSHOT_TARGET.sha256,
          format: ANALYSIS_SNAPSHOT_TARGET.format,
          ...(ANALYSIS_SNAPSHOT_TARGET.architecture === undefined
            ? {}
            : { architecture: ANALYSIS_SNAPSHOT_TARGET.architecture }),
        },
      },
    );
    cache.record({
      target: ANALYSIS_SNAPSHOT_TARGET,
      profile: ANALYSIS_SNAPSHOT_PROFILE,
      operation: "address_name",
      parameters: { address: "0x1000", document: "fixture" },
      execution,
    });
    const evidence = createEvidence(
      ANALYSIS_SNAPSHOT_TARGET,
      ANALYSIS_SNAPSHOT_PROVIDER,
      {
        operation: "address_name",
        parameters: { address: "0x1000", document: "fixture" },
        result: "main",
        rawResult: "main",
        analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
      },
    );
    const exported = cache.export(
      ANALYSIS_SNAPSHOT_TARGET,
      ANALYSIS_SNAPSHOT_PROFILE,
      createEvidenceBundle([evidence]),
    );
    if (!exported.ok) throw exported.error;
    const tampered = structuredClone(exported.value);
    const tamperedEntry = tampered.entries[0];
    if (tamperedEntry === undefined)
      throw new Error("exported snapshot entry missing");
    tamperedEntry.execution.result = "changed without Evidence";
    let mergedEvidence = false;
    expect(
      new AnalysisSnapshotCache().import(tampered, undefined, () => {
        mergedEvidence = true;
        return ok(0);
      }).ok,
    ).toBe(false);
    expect(mergedEvidence).toBe(false);
    const entry = exported.value.entries[0];
    if (entry === undefined) throw new Error("exported snapshot entry missing");
    Reflect.set(entry.execution, "provider", {
      id: "forged",
      name: "Forged",
      version: "9",
    });
    entry.execution.limitations.push("forged");

    expect(
      cache.lookup(
        ANALYSIS_SNAPSHOT_TARGET,
        ANALYSIS_SNAPSHOT_PROFILE,
        "address_name",
        { address: "0x1000", document: "fixture" },
      ),
    ).toMatchObject({
      provider: ANALYSIS_SNAPSHOT_PROVIDER,
      analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
      limitations: [
        expect.stringMatching(/snapshot.*did not re.run the provider/iu),
      ],
    });
    const changedProfile = createAnalysisProfile(ANALYSIS_SNAPSHOT_PROVIDER, {
      loader: "configured-override",
    });
    expect(
      cache.lookup(ANALYSIS_SNAPSHOT_TARGET, changedProfile, "address_name", {
        address: "0x1000",
        document: "fixture",
      }),
    ).toBeUndefined();
    const changedProviderProfile = createAnalysisProfile(
      { id: "other", name: "Other", version: "1" },
      { loader: "mach-o-arm64" },
    );
    expect(
      cache.lookup(
        ANALYSIS_SNAPSHOT_TARGET,
        changedProviderProfile,
        "address_name",
        { address: "0x1000", document: "fixture" },
      ),
    ).toBeUndefined();
  });
});

const createRelationshipCoverageSnapshot = (
  relationshipCoverage?: RelationshipCoverage,
) => {
  const operation = "procedure_callees" as const;
  const parameters = { procedure: "0x1000", document: "fixture" };
  const cache = new AnalysisSnapshotCache();
  const execution = createAnalysisExecution(
    ["0x2000"],
    ANALYSIS_SNAPSHOT_PROVIDER,
    {
      analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
      rawResult: ["0x2000"],
      subject: ANALYSIS_SNAPSHOT_TARGET,
      ...(relationshipCoverage === undefined ? {} : { relationshipCoverage }),
    },
  );
  cache.record({
    target: ANALYSIS_SNAPSHOT_TARGET,
    profile: ANALYSIS_SNAPSHOT_PROFILE,
    operation,
    parameters,
    execution,
  });
  const evidence = createEvidence(
    ANALYSIS_SNAPSHOT_TARGET,
    ANALYSIS_SNAPSHOT_PROVIDER,
    {
      operation,
      parameters,
      result: ["0x2000"],
      rawResult: ["0x2000"],
      analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
      ...(relationshipCoverage === undefined ? {} : { relationshipCoverage }),
    },
  );
  const exported = cache.export(
    ANALYSIS_SNAPSHOT_TARGET,
    ANALYSIS_SNAPSHOT_PROFILE,
    createEvidenceBundle([evidence]),
  );
  if (!exported.ok) throw exported.error;
  return { operation, parameters, snapshot: exported.value };
};

describe("relationship coverage snapshot replay", () => {
  it("authenticates coverage before importing Evidence and replaying a query", () => {
    const coverage: RelationshipCoverage = {
      status: "complete",
      diagnostics: ["The provider retained an unresolved call target."],
    };
    const { operation, parameters, snapshot } =
      createRelationshipCoverageSnapshot(coverage);
    const tampered = structuredClone(snapshot);
    const tamperedEntry = tampered.entries[0];
    if (tamperedEntry === undefined) throw new Error("snapshot entry missing");
    tamperedEntry.execution.relationship_coverage = {
      status: "complete",
      diagnostics: ["forged coverage"],
    };

    const replay = new AnalysisSnapshotCache();
    const imported = replay.import(tampered, undefined, () => {
      throw new Error("Unauthenticated Evidence reached the ledger");
    });
    expect(imported).toMatchObject({
      ok: false,
      error: { _tag: "EvidenceIntegrityError" },
    });
    expect(replay.entries()).toEqual([]);

    expect(replay.import(snapshot, undefined, () => ok(0)).ok).toBe(true);
    expect(
      replay.lookup(
        ANALYSIS_SNAPSHOT_TARGET,
        ANALYSIS_SNAPSHOT_PROFILE,
        operation,
        parameters,
      )?.relationshipCoverage,
    ).toEqual(coverage);
  });

  it("replays absent coverage as explicitly unknown", () => {
    const { operation, parameters, snapshot } =
      createRelationshipCoverageSnapshot();
    expect(snapshot.entries[0]?.execution.relationship_coverage).toBeNull();
    expect(
      snapshot.evidence_bundle.records[0]?.relationship_coverage,
    ).toBeNull();

    const replayCache = new AnalysisSnapshotCache();
    expect(replayCache.import(snapshot, undefined, () => ok(0)).ok).toBe(true);
    expect(
      replayCache.lookup(
        ANALYSIS_SNAPSHOT_TARGET,
        ANALYSIS_SNAPSHOT_PROFILE,
        operation,
        parameters,
      )?.relationshipCoverage,
    ).toEqual({
      status: "unknown",
      reason: "Snapshot entry does not report relationship coverage.",
      limited_directions: ["callees"],
    });
  });
});

it.each([
  {
    operation: "get_call_graph",
    parameters: { address: "0x1000", direction: "forward" },
    result: { "0": [] },
  },
  {
    operation: "inspect_native_dispatch_metadata",
    parameters: {},
    result: { coverage: [] },
  },
] as const)(
  "does not replay old $operation results under the revised workflow profile",
  ({ operation, parameters, result: oldResult }) => {
    const cache = new AnalysisSnapshotCache();
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const profile = ANALYSIS_SNAPSHOT_PROFILE;
    const oldProfile = workflowAnalysisProfile(profile);
    const revisedProfile = workflowAnalysisProfile(profile, operation);
    cache.recordWorkflow({
      target,
      profile,
      operation,
      parameters,
      execution: {
        ...snapshotExecution(
          createAnalysisExecution(oldResult, REA_WORKFLOW_PROVIDER, {
            subject: target,
            rawResult: oldResult,
          }),
        ),
        analysisProfile: oldProfile,
      },
    });
    const evidence = createEvidence(target, REA_WORKFLOW_PROVIDER, {
      operation,
      confidence: "derived",
      parameters,
      result: oldResult,
      rawResult: oldResult,
      analysisProfile: oldProfile,
    });
    const exported = cache.export(
      target,
      profile,
      createEvidenceBundle([evidence]),
    );
    if (!exported.ok) throw exported.error;
    const snapshot = parseAnalysisSnapshot(exported.value);

    expect(
      snapshotEvidenceForQuery(snapshot, {
        target,
        bindingProfile: profile,
        operation,
        parameters,
        provider: REA_WORKFLOW_PROVIDER,
        evidenceProfile: revisedProfile,
      }),
    ).toBeUndefined();
    if (operation === "get_call_graph") {
      expect(nativeCallGraphSchema.safeParse(oldResult).success).toBe(false);
      expect(
        nativeCallGraphSchema.safeParse({ graph: oldResult, limitations: [] })
          .success,
      ).toBe(true);
    }
  },
);

it.each([1, 2])(
  "keeps revision-%i value-trace Evidence as history without replaying it",
  (revision) => {
    const cache = new AnalysisSnapshotCache();
    const target = ANALYSIS_SNAPSHOT_TARGET;
    const profile = ANALYSIS_SNAPSHOT_PROFILE;
    const operation = "trace_native_values" as const;
    const parameters = { procedure: "0x1000" };
    const oldProfile =
      revision === 1
        ? workflowAnalysisProfile(profile)
        : createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
            ...workflowAnalysisProfile(profile, operation).parameters,
            workflow_revision: 2,
          });
    const oldResult = {
      seed: "0x1000",
      target_sha256: target.sha256,
      nodes: [],
      edges: [],
      procedures: [
        {
          address: "0x1000",
          depth: 0,
          evidence_id: `ev_${"a".repeat(64)}`,
          provider: profile.provider.id,
          analysis_profile_digest: profile.digest,
        },
      ],
      unknowns: [],
      total_nodes: 0,
      total_edges: 0,
      decompilations: 1,
      next_offset: null,
      page_truncated: false,
      traversal: { status: "complete" },
      truncated: false,
      limitations: [],
    };
    const execution = {
      ...snapshotExecution(
        createAnalysisExecution(oldResult, REA_WORKFLOW_PROVIDER, {
          subject: target,
        }),
      ),
      analysisProfile: oldProfile,
    };
    cache.recordWorkflow({ target, profile, operation, parameters, execution });
    const evidence = createEvidence(target, REA_WORKFLOW_PROVIDER, {
      operation,
      parameters,
      result: oldResult,
      confidence: "derived",
      analysisProfile: oldProfile,
    });
    const exported = cache.export(
      target,
      profile,
      createEvidenceBundle([evidence]),
    );
    if (!exported.ok) throw exported.error;
    const snapshot = parseAnalysisSnapshot(exported.value);
    expect(snapshot.evidence_bundle.records).toContainEqual(evidence);
    expect(
      snapshotEvidenceForQuery(snapshot, {
        target,
        bindingProfile: profile,
        operation,
        parameters,
        provider: REA_WORKFLOW_PROVIDER,
        evidenceProfile: workflowAnalysisProfile(profile, operation),
      }),
    ).toBeUndefined();
  },
);

it.each([6, 7, 8, 9, 10])("keeps reader revision %i as history", (revision) => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const operation = "inspect_native_dispatch_metadata" as const;
  const parameters = { binary: "/tmp/app" };
  const oldProfile = createAnalysisProfile(
    {
      id: "native-macos",
      name: "macOS native inspection utilities",
      version: `apple-metadata-reader-${String(revision)}`,
    },
    {
      operation,
      reader: "apple-dispatch-metadata",
      revision,
    },
  );
  const currentProfile = APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE;
  expect(currentProfile.provider.version).toBe("apple-metadata-reader-11");
  expect(currentProfile.parameters.revision).toBe(11);
  expect(currentProfile.digest).not.toBe(oldProfile.digest);
  const oldResult = {
    adopted_protocols: ["AdoptedQ"],
    target_sha256: target.sha256,
    limitations: [],
  };
  cache.record({
    target,
    profile: oldProfile,
    operation,
    parameters,
    execution: createAnalysisExecution(oldResult, oldProfile.provider, {
      subject: target,
      analysisProfile: oldProfile,
    }),
  });
  const evidence = createEvidence(target, oldProfile.provider, {
    operation,
    parameters,
    result: oldResult,
    confidence: "observed",
    analysisProfile: oldProfile,
  });
  const exported = cache.export(
    target,
    oldProfile,
    createEvidenceBundle([evidence]),
  );
  if (!exported.ok) throw exported.error;
  const snapshot = parseAnalysisSnapshot(exported.value);
  expect(snapshot.evidence_bundle.records).toContainEqual(evidence);
  expect(
    snapshotEvidenceForQuery(snapshot, {
      target,
      bindingProfile: currentProfile,
      operation,
      parameters,
      provider: currentProfile.provider,
      evidenceProfile: currentProfile,
    }),
  ).toBeUndefined();
});

it.each([1, 2, 3])("keeps workflow revision %i as history", (revision) => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const operation = "inspect_native_dispatch_metadata" as const;
  const parameters = { binary: "/tmp/app" };
  const readerRevision = revision === 1 ? 6 : revision === 2 ? 7 : 8;
  const oldReaderProfile = createAnalysisProfile(
    {
      id: "native-macos",
      name: "macOS native inspection utilities",
      version: `apple-metadata-reader-${String(readerRevision)}`,
    },
    {
      operation,
      reader: "apple-dispatch-metadata",
      revision: readerRevision,
    },
  );
  const oldProfile = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...workflowAnalysisProfile(oldReaderProfile, operation).parameters,
    workflow_revision: revision,
  });
  const currentProfile = workflowAnalysisProfile(
    APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
    operation,
  );
  expect(currentProfile.parameters.workflow_revision).toBe(5);
  expect(currentProfile.digest).not.toBe(oldProfile.digest);
  const oldResult = {
    adopted_protocols: ["AdoptedQ"],
    target_sha256: target.sha256,
    limitations: [],
  };
  const execution = {
    ...snapshotExecution(
      createAnalysisExecution(oldResult, REA_WORKFLOW_PROVIDER, {
        subject: target,
      }),
    ),
    analysisProfile: oldProfile,
  };
  cache.recordWorkflow({
    target,
    profile: oldReaderProfile,
    operation,
    parameters,
    execution,
  });
  const evidence = createEvidence(target, REA_WORKFLOW_PROVIDER, {
    operation,
    parameters,
    result: oldResult,
    confidence: "derived",
    analysisProfile: oldProfile,
  });
  const exported = cache.export(
    target,
    oldReaderProfile,
    createEvidenceBundle([evidence]),
  );
  if (!exported.ok) throw exported.error;
  const snapshot = parseAnalysisSnapshot(exported.value);
  expect(snapshot.evidence_bundle.records).toContainEqual(evidence);
  expect(
    snapshotEvidenceForQuery(snapshot, {
      target,
      bindingProfile: APPLE_DISPATCH_METADATA_ANALYSIS_PROFILE,
      operation,
      parameters,
      provider: REA_WORKFLOW_PROVIDER,
      evidenceProfile: currentProfile,
    }),
  ).toBeUndefined();
  expect(
    snapshotEvidenceForQuery(snapshot, {
      target,
      bindingProfile: oldReaderProfile,
      operation,
      parameters,
      provider: REA_WORKFLOW_PROVIDER,
      evidenceProfile: currentProfile,
    }),
  ).toBeUndefined();
});

it("keeps revision 4 dispatch Evidence as history under the same deep provider", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const operation = "inspect_native_dispatch_metadata" as const;
  const parameters = { binary: target.path };
  const bindingProfile = createAnalysisProfile(
    { id: "ghidra", name: "Ghidra", version: "fixture" },
    { loader: "mach-o-arm64" },
  );
  const current = workflowAnalysisProfile(bindingProfile, operation);
  const old = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...current.parameters,
    workflow_revision: 4,
  });
  const result = {
    adopted_protocols: ["AdoptedQ"],
    target_sha256: target.sha256,
    limitations: [],
  };
  const evidence = createEvidence(target, REA_WORKFLOW_PROVIDER, {
    operation,
    parameters,
    result,
    confidence: "derived",
    analysisProfile: old,
  });
  cache.recordWorkflow({
    target,
    profile: bindingProfile,
    operation,
    parameters,
    execution: {
      ...snapshotExecution(
        createAnalysisExecution(result, REA_WORKFLOW_PROVIDER, {
          subject: target,
        }),
      ),
      analysisProfile: old,
    },
  });
  const exported = cache.export(
    target,
    bindingProfile,
    createEvidenceBundle([evidence]),
  );
  if (!exported.ok) throw exported.error;
  const snapshot = parseAnalysisSnapshot(exported.value);
  const query = {
    target,
    bindingProfile,
    operation,
    parameters,
    provider: REA_WORKFLOW_PROVIDER,
  };
  expect(
    snapshotEvidenceForQuery(snapshot, { ...query, evidenceProfile: old }),
  ).toEqual(evidence);
  expect(
    snapshotEvidenceForQuery(snapshot, { ...query, evidenceProfile: current }),
  ).toBeUndefined();
});

it("declines source-bearing snapshot entries while replaying omitted and empty source controls", () => {
  const cache = new AnalysisSnapshotCache();
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const source = createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
    operation: "source",
    parameters: {},
    result: "observed source",
  });
  const parameters = { address: "0x1000", document: "fixture" };
  recordProcedureInfo(
    cache,
    parameters,
    createAnalysisExecution("parent observation", ANALYSIS_SNAPSHOT_PROVIDER, {
      subject: target,
      analysisProfile: profile,
      sourceEvidence: [source],
    }),
  );
  expect(
    cache.lookup(target, profile, "procedure_info", parameters),
  ).toBeUndefined();
  expect(cache.entries()).toEqual([]);

  for (const sourceEvidence of [undefined, []] as const) {
    const control = {
      address: sourceEvidence === undefined ? "0x2000" : "0x3000",
      document: "fixture",
    };
    recordProcedureInfo(
      cache,
      control,
      createAnalysisExecution(
        "source-free observation",
        ANALYSIS_SNAPSHOT_PROVIDER,
        {
          subject: target,
          analysisProfile: profile,
          ...(sourceEvidence === undefined ? {} : { sourceEvidence }),
        },
      ),
    );
    expect(
      cache.lookup(target, profile, "procedure_info", control)?.result,
    ).toBe("source-free observation");
  }
  expect(cache.entries()).toHaveLength(2);
});

it("distinguishes value-flow binding semantics from ownership and caveat revisions", () => {
  const upstream = ANALYSIS_SNAPSHOT_PROFILE;
  const prior = {
    ...workflowAnalysisProfile(upstream).parameters,
    value_flow_absence: "recorded-versus-unavailable-v1",
    workflow_revision: 1,
  };
  const baseline = createAnalysisProfile(REA_WORKFLOW_PROVIDER, prior);
  const ownership = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...prior,
    workflow_revision: 2,
  });
  const limitations = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...prior,
    value_flow_limitations: "provider-attributed-v1",
  });
  const combined = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...limitations.parameters,
    workflow_revision: 2,
  });
  const scoped = workflowAnalysisProfile(upstream, "trace_native_values");
  const locatedBindings = createAnalysisProfile(REA_WORKFLOW_PROVIDER, {
    ...combined.parameters,
    workflow_revision: 3,
  });
  expect(scoped.parameters.workflow_revision).toBe(4);
  expect(
    workflowAnalysisProfile(upstream, "inspect_native_api").parameters
      .workflow_revision,
  ).toBe(2);
  expect(scoped.parameters.value_flow_limitations).toBe(
    "provider-attributed-v1",
  );
  expect(
    new Set([
      baseline.digest,
      ownership.digest,
      limitations.digest,
      combined.digest,
      locatedBindings.digest,
      scoped.digest,
    ]).size,
  ).toBe(6);
});

it("replays source-bearing entries only when their complete retained closure exists", () => {
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const leaf = immutableEvidence(
    createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
      operation: "leaf",
      parameters: {},
      result: "leaf observation",
    }),
  );
  const source = immutableEvidence(
    createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
      operation: "source",
      parameters: {},
      result: "source observation",
      evidenceLinks: [leaf.evidence_id],
    }),
  );
  const parameters = { address: "0x1000", document: "fixture" };
  const execution = createAnalysisExecution(
    "parent observation",
    ANALYSIS_SNAPSHOT_PROVIDER,
    {
      subject: target,
      analysisProfile: profile,
      sourceEvidence: [source],
    },
  );
  const parent = immutableEvidence(
    createAnalysisExecutionEvidence(
      "procedure_info",
      parameters,
      execution,
      "observed",
    ),
  );
  const complete = new Map(
    [parent, source, leaf].map((record) => [record.evidence_id, record]),
  );
  const input = {
    target,
    profile,
    operation: "procedure_info" as const,
    parameters,
    execution: { ...execution, evidenceId: parent.evidence_id },
  };
  const missingLeaf = new AnalysisSnapshotCache();
  missingLeaf.record(input, (id) =>
    id === leaf.evidence_id ? undefined : complete.get(id),
  );
  expect(
    missingLeaf.lookup(target, profile, "procedure_info", parameters),
  ).toBeUndefined();
  const cache = new AnalysisSnapshotCache();
  cache.record(input, (id) => complete.get(id));
  expect(
    cache
      .lookup(target, profile, "procedure_info", parameters)
      ?.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual([source.evidence_id, parent.evidence_id]);
  const ledger = new EvidenceLedger();
  for (const record of [parent, source, leaf])
    expect(ledger.record(record).ok).toBe(true);
  const exported = cache.export(target, profile, ledger.export());
  if (!exported.ok) throw exported.error;
  const imported = new AnalysisSnapshotCache();
  imported.stage(exported.value);
  expect(
    imported
      .lookup(target, profile, "procedure_info", parameters)
      ?.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual([source.evidence_id, parent.evidence_id]);
  const pruned = parseAnalysisSnapshot({
    ...exported.value,
    evidence_bundle: createEvidenceBundle([parent, source]),
  });
  const incomplete = new AnalysisSnapshotCache();
  incomplete.stage(pruned);
  const partial = new Map(
    [parent, source].map((record) => [record.evidence_id, record]),
  );
  expect(
    incomplete.lookup(target, profile, "procedure_info", parameters, (id) =>
      partial.get(id),
    ),
  ).toBeUndefined();
  partial.set(leaf.evidence_id, leaf);
  expect(
    incomplete
      .lookup(target, profile, "procedure_info", parameters, (id) =>
        partial.get(id),
      )
      ?.sourceEvidence?.map((record) => record.evidence_id),
  ).toEqual([source.evidence_id, parent.evidence_id]);
});

describe("executions that report truncated references", () => {
  const record = (referencesTruncated: boolean | undefined) => {
    const cache = new AnalysisSnapshotCache();
    const parameters = { address: "0x1000", document: "fixture" };
    cache.record({
      target: ANALYSIS_SNAPSHOT_TARGET,
      profile: ANALYSIS_SNAPSHOT_PROFILE,
      operation: "xrefs",
      parameters,
      execution: createAnalysisExecution(
        ["0x2000"],
        ANALYSIS_SNAPSHOT_PROVIDER,
        {
          subject: ANALYSIS_SNAPSHOT_TARGET,
          analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
          ...(referencesTruncated === undefined ? {} : { referencesTruncated }),
        },
      ),
    });
    return cache.lookup(
      ANALYSIS_SNAPSHOT_TARGET,
      ANALYSIS_SNAPSHOT_PROFILE,
      "xrefs",
      parameters,
    );
  };

  it("are not replayed, because a replay would lose the truncation", () => {
    expect(record(true)).toBeUndefined();
  });

  it("do not stop an execution that is complete or silent from being replayed", () => {
    expect(record(false)?.result).toEqual(["0x2000"]);
    expect(record(undefined)?.result).toEqual(["0x2000"]);
  });
});

it("does not replay references when the snapshot would lose their classifications", () => {
  const cache = new AnalysisSnapshotCache();
  const parameters = { address: "0x1000", document: "fixture" };
  cache.record({
    target: ANALYSIS_SNAPSHOT_TARGET,
    profile: ANALYSIS_SNAPSHOT_PROFILE,
    operation: "xrefs",
    parameters,
    execution: createAnalysisExecution(["0x2000"], ANALYSIS_SNAPSHOT_PROVIDER, {
      referenceClassifications: [
        {
          sourceAddress: "0x2000",
          targetAddress: "0x1000",
          kind: "stored_pointer",
          provenance: "relocation",
          width: 8,
        },
      ],
    }),
  });
  expect(
    cache.lookup(
      ANALYSIS_SNAPSHOT_TARGET,
      ANALYSIS_SNAPSHOT_PROFILE,
      "xrefs",
      parameters,
    ),
  ).toBeUndefined();
});

it("revises trace workflow profiles so earlier results are not replayed", () => {
  const profile = ANALYSIS_SNAPSHOT_PROFILE;

  expect(
    workflowAnalysisProfile(profile, "trace_feature").parameters
      .workflow_revision,
  ).toBe(10);

  expect(workflowAnalysisProfile(profile, "trace_feature")).not.toEqual(
    workflowAnalysisProfile(profile),
  );
  expect(
    workflowAnalysisProfile(profile, "trace_call_path").parameters
      .workflow_revision,
  ).toBe(2);
  expect(workflowAnalysisProfile(profile, "trace_call_path")).not.toEqual(
    workflowAnalysisProfile(profile),
  );
});

it("binds native value-trace absence semantics without changing other workflows", () => {
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const valueTrace = workflowAnalysisProfile(profile, "trace_native_values");
  expect(valueTrace.parameters.value_flow_absence).toBe(
    "recorded-versus-unavailable-v1",
  );
  expect(valueTrace.digest).not.toBe(workflowAnalysisProfile(profile).digest);
  expect(workflowAnalysisProfile(profile, "xrefs")).toEqual(
    workflowAnalysisProfile(profile),
  );
});

it("exports detached data and reuses sealed payloads for persistence", () => {
  const target = ANALYSIS_SNAPSHOT_TARGET;
  const profile = ANALYSIS_SNAPSHOT_PROFILE;
  const parameters = { address: "0x1000", document: "fixture" };
  const result = { nested: [{ text: "ret" }], name: "main" };
  const rawResult = { raw: ["source"] };
  const evidence = createEvidence(target, ANALYSIS_SNAPSHOT_PROVIDER, {
    operation: "procedure_info",
    parameters,
    result,
    rawResult,
    analysisProfile: profile,
  });
  const sealedBundle = createImmutableEvidenceBundle([evidence]);
  const sealedSnapshot = immutableAnalysisSnapshot({
    target: snapshotTarget(target),
    binding: snapshotBinding(profile),
    entries: [
      createAnalysisSnapshotEntry({
        target: snapshotTarget(target),
        binding: snapshotBinding(profile),
        operation: "procedure_info",
        parameters,
        execution: snapshotExecution(
          createAnalysisExecution(result, ANALYSIS_SNAPSHOT_PROVIDER, {
            subject: target,
            analysisProfile: profile,
            rawResult,
          }),
        ),
      }),
    ],
    workflow_entries: [],
    evidence_bundle: sealedBundle,
  });
  const cache = new AnalysisSnapshotCache();
  cache.stage(sealedSnapshot);
  const exported = cache.export(target, profile, sealedBundle);
  if (!exported.ok) throw exported.error;
  const persisted = cache.export(target, profile, sealedBundle, "immutable");
  if (!persisted.ok) throw persisted.error;
  const encoded = serializeAnalysisSnapshot(exported.value);
  expect(serializeAnalysisSnapshot(persisted.value)).toBe(encoded);
  expect(immutableAnalysisSnapshot(persisted.value)).toBe(persisted.value);
  expect(persisted.value.entries[0]?.execution.raw_result).toBe(
    persisted.value.evidence_bundle.records[0]?.raw_result,
  );
  const entry = exported.value.entries[0]!;
  const record = exported.value.evidence_bundle.records[0]!;
  for (const payload of [
    entry.parameters,
    entry.execution.result,
    entry.execution.raw_result,
    record.parameters,
    record.normalized_result,
    record.raw_result,
  ]) {
    expect(Object.isFrozen(payload)).toBe(false);
    Reflect.set(payload as Record<string, unknown>, "mutated", true);
    expect((payload as Record<string, unknown>).mutated).toBe(true);
  }
  expect(Object.isFrozen(sealedBundle.records[0]?.normalized_result)).toBe(
    true,
  );
  expect(sealedBundle.records[0]?.normalized_result).toEqual(result);
  expect(serializeAnalysisSnapshot(persisted.value)).toBe(encoded);
});

describe("snapshot recording refusals", () => {
  const recording = (address: string, extra: object = {}) => ({
    target: structuredClone(ANALYSIS_SNAPSHOT_TARGET),
    profile: structuredClone(ANALYSIS_SNAPSHOT_PROFILE),
    operation: "xrefs" as const,
    parameters: { address, document: "fixture" },
    execution: {
      ...createAnalysisExecution([], ANALYSIS_SNAPSHOT_PROVIDER, {
        subject: ANALYSIS_SNAPSHOT_TARGET,
        analysisProfile: ANALYSIS_SNAPSHOT_PROFILE,
      }),
      ...extra,
    },
  });

  it("names a reference truncation the record would drop", () => {
    const cache = new AnalysisSnapshotCache();
    const truncated = recording("0x1000", { referencesTruncated: true });
    expect(cache.recordingRefusal(truncated)).toContain("reference truncation");
    cache.record(truncated);
    expect(cache.entries()).toEqual([]);
    const plain = recording("0x1000");
    expect(cache.recordingRefusal(plain)).toBeUndefined();
    cache.record(plain);
    expect(cache.entries()).toHaveLength(1);
  });

  it("names a full cache only for a query it does not already hold", () => {
    const cache = new AnalysisSnapshotCache();
    for (let index = 0; index < 10_000; index++)
      cache.record(recording(`0x${(0x1000 + index).toString(16)}`));
    expect(cache.entries()).toHaveLength(10_000);
    expect(cache.recordingRefusal(recording("0x1000"))).toBeUndefined();
    const extra = recording("0x900000");
    expect(cache.recordingRefusal(extra)).toContain("10000-entry maximum");
    cache.record(extra);
    expect(cache.entries()).toHaveLength(10_000);
  });
});
