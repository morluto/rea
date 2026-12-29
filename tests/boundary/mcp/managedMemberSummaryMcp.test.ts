import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import {
  canonicalOutputSchema,
  withCanonicalOutputSchema,
} from "../../fixtures/canonicalOutputSchema.js";
import { writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { settledCause } from "../../support/lifecycleHarness.js";
import * as mapLists from "../../../src/domain/appendToMapList.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import { inspectAnalysisView } from "../../../src/application/analysisView/AnalysisViewService.js";
import { buildManagedPeFixture } from "../../../src/dotnet/ManagedPe.fixture.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import type { ManagedMembersViewRequest } from "../../../src/domain/analysisView/managedMemberViewSchemas.js";
import { managedMemberSummaryViewResultSchema } from "../../../src/domain/analysisView/summarySchemas/managedSummarySchemas.js";
import {
  managedMemberInspectionSchema,
  type ManagedMemberInspection,
} from "../../../src/domain/managed/managedArtifact.js";
import {
  createApplicationMcpHarness,
  type ApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
import { createManagedStaticTestSession } from "../../fixtures/managedStaticSession.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE } from "../../../src/contracts/managed/managedWorkflowExamples.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "../../../src/domain/analysisView/analysisViewErrors.js";

const COLLECTIONS = [
  "types",
  "exported_types",
  "fields",
  "methods",
  "member_refs",
  "call_edges",
  "field_accesses",
  "user_strings",
] as const;

const createHarness = async () => {
  const session = createManagedStaticTestSession();
  const harness = await createApplicationMcpHarness({ session });
  onTestFinished(harness.close);
  return harness;
};

it("delivers complete oversized retained user strings and continues through MCP", async () => {
  const original = MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members;
  const report = managedMemberInspectionSchema.parse(
    original.normalized_result,
  );
  const literals = [
    {
      token: "0x70000001",
      offset: 1,
      value: "é".repeat(ANALYSIS_VIEW_PAGE_BYTES / 2),
    },
    {
      token: "0x70000002",
      offset: ANALYSIS_VIEW_PAGE_BYTES + 10,
      value: "next",
    },
  ];
  const parent = createEvidence(
    unknownTarget("not-observed"),
    original.provider,
    {
      operation: original.operation,
      parameters: original.parameters,
      result: {
        ...report,
        user_strings: { state: "complete", issues: [], literals },
      },
    },
  );
  const { client, session } = await createHarness();
  expect(session.recordEvidence(parent).ok).toBe(true);
  const read = async (offset: number) => {
    const reply = await client.callTool({
      name: "inspect_analysis_view",
      arguments: {
        source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
        view: {
          kind: "managed-members",
          collection: "user_strings",
          offset,
          limit: 2,
        },
      },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    return analysisViewResultSchema.parse(
      parseEvidence(reply.structuredContent).normalized_result,
    );
  };
  const first = await read(0);
  if (first.kind !== "managed-members") throw new Error("Expected member page");
  expect(first.page.rows).toMatchObject([literals[0]]);
  expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const last = await read(first.coverage.next_offset!);
  if (last.kind !== "managed-members") throw new Error("Expected member page");
  expect(last.page.rows).toMatchObject([literals[1]]);
  expect(last.coverage).toMatchObject({ total: 2, next_offset: null });
});

type ToolDefinition = Awaited<
  ReturnType<ApplicationMcpHarness["client"]["listTools"]>
>["tools"][number];
interface MemberViewFixture {
  readonly client: ApplicationMcpHarness["client"];
  readonly parent: Evidence;
  readonly report: ManagedMemberInspection;
  readonly advertised: readonly ToolDefinition[];
}

const memberViewReader = ({
  client,
  parent,
  advertised,
}: MemberViewFixture) => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const viewDefinition = advertised.find(
    (tool) => tool.name === "inspect_analysis_view",
  );
  if (viewDefinition === undefined) throw new Error("View schema is absent");
  const viewInputSchema: Record<string, unknown> = viewDefinition.inputSchema;
  const viewOutputSchema: Record<string, unknown> = canonicalOutputSchema(
    viewDefinition.name,
  );
  expect(ajv.validateSchema(viewInputSchema)).toBe(true);
  expect(ajv.validateSchema(viewOutputSchema)).toBe(true);
  return async (view: ManagedMembersViewRequest) => {
    const request = {
      source: { kind: "retained-evidence", evidence_id: parent.evidence_id },
      view,
    };
    expect(
      ajv.validate(viewInputSchema, request),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    const reply = await client.callTool(
      { name: "inspect_analysis_view", arguments: request },
      { toolDefinition: withCanonicalOutputSchema(viewDefinition) },
    );
    expect(reply.isError).not.toBe(true);
    const record = parseEvidence(reply.structuredContent);
    expect(record.evidence_links).toEqual([parent.evidence_id]);
    const result = analysisViewResultSchema.parse(record.normalized_result);
    if (result.kind !== "managed-members") throw new Error("Wrong view");
    return result;
  };
};

const verifyProjection = async (fixture: MemberViewFixture) => {
  const { report } = fixture;
  const read = memberViewReader(fixture);
  for (const collection of COLLECTIONS.filter(
    (name) => name !== "exported_types",
  )) {
    const projected = await read({
      kind: "managed-members",
      collection,
      fields: [],
      offset: 0,
      limit: 1,
    });
    expect(projected.page.rows).toHaveLength(1);
    expect(projected.page.rows[0]).toMatchObject({ source_index: 0 });
    expect(projected.page.rows[0]).not.toHaveProperty("body");
    expect(projected.page.rows[0]).not.toHaveProperty("signature");
    expect(projected.page.rows[0]).not.toHaveProperty("target_identity_sha256");
    expect(projected.page.rows[0]).not.toHaveProperty("name_sha256");
  }
  const filtered = await read({
    kind: "managed-members",
    collection: "types",
    namespaces: ["Fixture"],
    name_contains: "rog",
    fields: ["full_name"],
    offset: 0,
    limit: 1,
  });
  expect(filtered).toMatchObject({
    selection: report.selection,
    source_coverage: report.coverage,
    coverage: { total: 1, examined: 1, next_offset: null },
    page: {
      source_count: 1,
      rows: [
        { source_index: 0, token: "0x02000001", full_name: "Fixture.Program" },
      ],
    },
  });
  expect(
    (
      await read({
        kind: "managed-members",
        collection: "types",
        namespaces: ["Fix"],
        name_contains: "rog",
        offset: 0,
        limit: 1,
      })
    ).page.rows,
  ).toEqual([]);
  const selectedView = await read({
    kind: "managed-members",
    collection: "methods",
    names: ["Main", "Main"],
    declaring_types: ["Fixture.Program"],
    fields: ["name", "signature"],
    offset: 1,
    limit: 1,
  });
  expect(selectedView).toMatchObject({
    module: report.module,
    source_coverage: report.coverage,
    coverage: { total: 2, examined: 1, next_offset: null },
    page: {
      collection: "methods",
      source_count: 2,
      unresolved_filter_rows: 0,
      rows: [{ source_index: 1, token: "0x06000002", name: "Main" }],
    },
  });
  expect(selectedView.page.rows[0]).not.toHaveProperty("body");
  expect(selectedView.page.rows[0]).toMatchObject({
    signature: report.methods[1]?.signature,
  });
  expect(
    await read({
      kind: "managed-members",
      collection: "namespace_counts",
      offset: 0,
      limit: 1,
    }),
  ).toMatchObject({
    module: report.module,
    selection: report.selection,
    source_coverage: report.coverage,
    coverage: { total: 1, examined: 1, next_offset: null },
    page: {
      collection: "namespace_counts",
      source_count: 1,
      rows: [{ namespace: "Fixture", type_count: 1 }],
    },
  });
  const counts = await read({
    kind: "managed-members",
    collection: "type_member_counts",
    offset: 0,
    limit: 1,
  });
  expect(counts.page).toMatchObject({
    collection: "type_member_counts",
    source_count: 1,
    unassigned_fields: 0,
    unassigned_methods: 0,
    rows: [
      {
        token: "0x02000001",
        full_name: "Fixture.Program",
        field_count: 1,
        method_count: 2,
        member_count: 3,
      },
    ],
  });
  const lengths = await read({
    kind: "managed-members",
    collection: "user_string_lengths",
    offset: 0,
    limit: 1,
  });
  expect(lengths.page).toEqual({
    collection: "user_string_lengths",
    source_count: 1,
    rows: [{ utf16_code_units: 2, literal_count: 1 }],
  });
};

const SUMMARY_METHOD_BODY = Buffer.from([
  (18 << 2) | 2,
  0x02,
  0x7b,
  1,
  0,
  0,
  0x04,
  0x28,
  1,
  0,
  0,
  0x0a,
  0x72,
  1,
  0,
  0,
  0x70,
  0x26,
  0x2a,
]);

it.each(["substring", "exact"] as const)(
  "stops a retained managed method %s search on cancellation and preserves the page for retry",
  async (filter) => {
    const directory = await createTestTempDirectory(
      "rea-managed-method-cancellation-",
    );
    const path = join(directory, "fixture.dll");
    const methodName = "ReaCancelMarker";
    const search = "CancelMarker";
    const methodCount = 520;
    await writeFile(
      path,
      buildManagedPeFixture({
        methodName,
        methodRowCount: methodCount,
      }),
    );
    const { client, session } = await createHarness();
    const summary = await client.callTool({
      name: "inspect_managed_members",
      arguments: { path, detail: "summary" },
    });
    expect(summary.isError).not.toBe(true);
    const receipt = managedMemberSummaryViewResultSchema.parse(
      parseEvidence(summary.structuredContent).normalized_result,
    );
    expect(receipt.summary.reported_counts.methods).toBe(methodCount);
    const parent = session.evidenceById(receipt.parent_evidence_id);
    expect(parent).toBeDefined();
    const before = session.recordsForAnalysis();
    const request = {
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: receipt.parent_evidence_id,
        },
        view: {
          kind: "managed-members",
          collection: "methods",
          ...(filter === "substring"
            ? { name_contains: search }
            : { names: [methodName] }),
          fields: ["name"],
          limit: 1,
        },
      },
    };
    const controller = new AbortController();
    const reason = new Error("cancel during retained method filtering");
    const observed = observeToolCall(request.name, { kind: "none" });
    const includes = String.prototype.includes;
    const append = mapLists.appendToMapList;
    let examined = 0;
    const visited = () => {
      if (++examined === 1) setImmediate(() => controller.abort(reason));
    };
    const instrument =
      filter === "substring"
        ? vi.spyOn(String.prototype, "includes").mockImplementation(function (
            this: string,
            value,
            position,
          ) {
            if (this === methodName && value === search) visited();
            return includes.call(this, value, position);
          })
        : vi
            .spyOn(mapLists, "appendToMapList")
            .mockImplementation((map, key, item) => {
              if (key === methodName) visited();
              return append(map, key, item);
            });
    const call = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    try {
      expect(await call).toMatchObject({
        code: "REQUEST_TIMEOUT",
        message: expect.stringContaining(reason.message),
      });
      await observed.settled(
        new Promise<never>(() => undefined),
        "managed method cancellation",
      );
      expect(examined).toBeGreaterThan(0);
      expect(examined).toBeLessThan(methodCount / 2);
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toEqual(before);
      expect(session.evidenceById(receipt.parent_evidence_id)).toEqual(parent);
    } finally {
      controller.abort();
      await call;
      instrument.mockRestore();
      observed.restore();
    }

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    expect(parseEvidence(retry.structuredContent)).toMatchObject({
      evidence_links: [receipt.parent_evidence_id],
      normalized_result: {
        page: {
          rows: [{ name: methodName, source_index: 0 }],
          source_count: methodCount,
          unresolved_filter_rows: 0,
        },
        coverage: { total: methodCount, next_offset: 1, exhausted: false },
      },
    });
  },
);

it("summarizes selected members and pages every original collection after the file disappears", async () => {
  const directory = await createTestTempDirectory("rea-member-summary-");
  const path = join(directory, "fixture.dll");
  await writeFile(
    path,
    buildManagedPeFixture({
      methodRowCount: 2,
      fieldSignature: Buffer.from([0x06, 0x12, 0x04]),
      methodSignature: Buffer.from([0x00, 0x00, 0x12, 0x04]),
      ilBody: SUMMARY_METHOD_BODY,
      userStringHeap: Buffer.from([0, 5, 0x6f, 0, 0x6b, 0, 0]),
      exportedTypes: [
        {
          namespace: "System",
          name: "Object",
          flags: 0x0020_0001,
          implementationRaw: (1 << 2) | 1,
        },
      ],
    }),
  );
  const { client, session } = await createHarness();
  const advertised = (await client.listTools()).tools;
  const definition = advertised.find(
    (x) => x.name === "inspect_managed_members",
  );
  if (definition === undefined)
    throw new Error("Managed member schemas are absent");
  const detail = definition.inputSchema.properties?.detail;
  for (const collection of [
    "namespace_counts",
    "type_member_counts",
    "user_string_lengths",
  ])
    expect(detail).toMatchObject({
      description: expect.stringContaining(collection),
    });

  const outputSchema: Record<string, unknown> = canonicalOutputSchema(
    definition.name,
  );
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  expect(ajv.validateSchema(definition.inputSchema)).toBe(true);
  expect(ajv.validateSchema(outputSchema)).toBe(true);
  const type_names = ["Fixture.Program", "Missing.Type"];
  expect(
    ajv.validate(definition.inputSchema, {
      path,
      type_names,
      detail: "summary",
    }),
  ).toBe(true);
  const reply = await client.callTool(
    {
      name: "inspect_managed_members",
      arguments: { path, type_names, detail: "summary" },
    },
    { toolDefinition: withCanonicalOutputSchema(definition) },
  );
  expect(reply.isError).not.toBe(true);
  const receipt = parseEvidence(reply.structuredContent);
  const view = managedMemberSummaryViewResultSchema.parse(
    receipt.normalized_result,
  );
  const parent = session.evidenceById(view.parent_evidence_id);
  if (parent === undefined)
    throw new Error("Complete member source was not retained");
  expect(parent.operation).toBe("inspect_managed_members");
  expect(parent.parameters).toEqual({ path, type_names });
  expect(receipt.evidence_links).toEqual([parent.evidence_id]);
  const report = managedMemberInspectionSchema.parse(parent.normalized_result);
  expect(report.fields[0]?.signature.field_type).toBe(
    "class:4 (Fixture.Program)",
  );
  expect(view.summary.selection).toEqual({
    type_names,
    unmatched_type_names: ["Missing.Type"],
  });
  expect(view.summary.coverage).toEqual(report.coverage);
  expect(view.summary.method_rows).toEqual({ offset: 0, count: 2, total: 2 });
  expect(view.summary.signature_resolution).toBe("type-names-v2");
  expect(view.summary.identity_scope).toEqual(report.identity_scope);
  expect(view.summary).not.toHaveProperty("methods");
  for (const detail of [undefined, "complete"]) {
    const complete = parseEvidence(
      (
        await client.callTool({
          name: "inspect_managed_members",
          arguments: { path, type_names, ...(detail ? { detail } : {}) },
        })
      ).structuredContent,
    );
    expect(complete.operation).toBe("inspect_managed_members");
    expect(complete.evidence_id).toBe(parent.evidence_id);
  }
  const original = JSON.stringify(parent);
  await unlink(path);
  for (const collection of COLLECTIONS) {
    const rows =
      collection === "user_strings"
        ? report.user_strings?.literals
        : report[collection];
    if (rows == null) throw new Error(`${collection} was not examined`);
    if (collection !== "exported_types")
      expect(rows.length, collection).toBeGreaterThan(0);
    expect(view.summary.reported_counts[collection]).toBe(rows.length);
    const paged: unknown[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const result = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: parent.evidence_id,
          },
          view: { kind: "managed-members", collection, offset, limit: 1 },
        },
      });
      expect(result.isError).not.toBe(true);
      const page = analysisViewResultSchema.parse(
        parseEvidence(result.structuredContent).normalized_result,
      );
      if (page.kind !== "managed-members")
        throw new Error("Unexpected page kind");
      expect(page.page.collection).toBe(collection);
      expect(page.signature_resolution).toBe("type-names-v2");
      expect(page.selection).toEqual(report.selection);
      expect(page.coverage.total).toBe(rows.length);
      expect(page.method_rows).toEqual(report.method_rows);
      paged.push(...page.page.rows);
      offset = page.coverage.next_offset;
    }
    expect(paged).toEqual(rows);
  }
  await verifyProjection({ client, parent, report, advertised });
  expect(JSON.stringify(session.evidenceById(parent.evidence_id))).toBe(
    original,
  );
  const portable = await inspectAnalysisView({
    source: { kind: "inline", evidence: parent },
    view: { kind: "summary" },
  });
  if (!portable.ok) throw portable.error;
  expect(portable.value.normalized_result).toEqual(view);
});

it("keeps collections that member Evidence never examined unknown", async () => {
  const directory = await createTestTempDirectory("rea-member-unexamined-");
  const path = join(directory, "fixture.dll");
  await writeFile(path, buildManagedPeFixture());
  const { client } = await createHarness();
  const parent = parseEvidence(
    (
      await client.callTool({
        name: "inspect_managed_members",
        arguments: { path },
      })
    ).structuredContent,
  );
  const { unresolved_definitions: _projection, ...historical } =
    managedMemberInspectionSchema.parse(parent.normalized_result);
  const recorded = {
    ...historical,
    exported_types: null,
    user_strings: null,
    selection: null,
    signature_resolution: null,
    fields: [],
    methods: [],
    member_refs: [],
    call_edges: [],
    field_accesses: [],
  };
  const unexamined = createEvidence(
    unknownTarget("not-observed"),
    parent.provider,
    {
      operation: parent.operation,
      parameters: parent.parameters,
      result: recorded,
      limitations: parent.limitations,
      authority: parent.authority,
    },
  );
  const summary = await inspectAnalysisView({
    source: { kind: "inline", evidence: unexamined },
    view: { kind: "summary" },
  });
  if (!summary.ok) throw summary.error;
  const view = managedMemberSummaryViewResultSchema.parse(
    summary.value.normalized_result,
  );
  expect(view.summary.reported_counts.exported_types).toBeNull();
  expect(view.summary.signature_resolution).toBeNull();
  expect(view.summary.reported_counts.user_strings).toBeNull();
  expect(view.summary.reported_counts).not.toHaveProperty(
    "unresolved_definitions",
  );
  expect(view.summary.user_strings).toBeNull();
  expect(view.summary.selection).toBeNull();
  expect(view.unknowns.join(" ")).toContain("no recorded subject");
  for (const collection of [
    "exported_types",
    "user_strings",
    "user_string_lengths",
    "unresolved_definitions",
  ] as const)
    expect(
      await inspectAnalysisView({
        source: { kind: "inline", evidence: unexamined },
        view: { kind: "managed-members", collection, offset: 0, limit: 1 },
      }),
    ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
  expect(
    await inspectAnalysisView({
      source: { kind: "inline", evidence: unexamined },
      view: { kind: "managed", collection: "attributes", offset: 0, limit: 1 },
    }),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
});

it("binds managed member views to their recorded token scope", async () => {
  const original = MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members;
  const report = managedMemberInspectionSchema.parse(
    original.normalized_result,
  );
  if (report.module?.mvid == null) throw new Error("Fixture requires an MVID");
  const mismatchedDigest = "f".repeat(64);
  const mismatchedMvid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const cases = [
    {
      name: "digest",
      result: {
        ...report,
        identity_scope: {
          ...report.identity_scope,
          requires_artifact_sha256: mismatchedDigest,
        },
      },
      error: "token scope SHA-256",
    },
    {
      name: "MVID",
      result: {
        ...report,
        identity_scope: {
          ...report.identity_scope,
          requires_mvid: mismatchedMvid,
        },
      },
      error: "token scope MVID",
    },
    {
      name: "missing module",
      result: { ...report, module: null },
      error: "token scope MVID",
    },
    {
      name: "case-insensitive MVID",
      result: {
        ...report,
        module: {
          ...report.module,
          mvid: "abcdef12-3456-4abc-8def-123456789abc",
        },
        identity_scope: {
          ...report.identity_scope,
          requires_mvid: "ABCDEF12-3456-4ABC-8DEF-123456789ABC",
        },
      },
      error: undefined,
    },
    {
      name: "null MVID",
      result: {
        ...report,
        module: null,
        identity_scope: { ...report.identity_scope, requires_mvid: null },
      },
      error: undefined,
    },
  ];
  for (const test of cases) {
    for (const subject of [true, false]) {
      const evidence = createEvidence(
        subject
          ? {
              path: report.artifact.path,
              format: "pe",
              sha256: report.artifact.sha256,
            }
          : unknownTarget("not-observed"),
        original.provider,
        {
          operation: original.operation,
          parameters: original.parameters,
          result: test.result,
        },
      );
      for (const view of [
        { kind: "summary" as const },
        {
          kind: "managed-members" as const,
          collection: "methods" as const,
          offset: 0,
          limit: 1,
        },
      ]) {
        const actual = await inspectAnalysisView({
          source: { kind: "inline", evidence },
          view,
        });
        if (test.error !== undefined) {
          expect(actual, test.name).toMatchObject({
            ok: false,
            error: {
              _tag: "EvidenceIntegrityError",
              message: expect.stringContaining(test.error),
            },
          });
          continue;
        }
        expect(actual.ok, test.name).toBe(true);
        if (actual.ok && !subject)
          expect(JSON.stringify(actual.value.normalized_result)).toContain(
            "no recorded subject",
          );
      }
    }
  }

  const incompatible = createEvidence(
    { path: report.artifact.path, format: "pe", sha256: mismatchedDigest },
    original.provider,
    {
      operation: original.operation,
      parameters: original.parameters,
      result: {
        ...report,
        identity_scope: {
          ...report.identity_scope,
          requires_artifact_sha256: mismatchedDigest,
        },
      },
    },
  );
  const actual = await inspectAnalysisView({
    source: { kind: "inline", evidence: incompatible },
    view: { kind: "summary" },
  });
  expect(actual).toMatchObject({
    ok: false,
    error: {
      _tag: "EvidenceIntegrityError",
      message: expect.stringContaining("Parent subject SHA-256"),
    },
  });
});

it("rejects a contradictory managed token scope through MCP for inline and retained Evidence", async () => {
  const original = MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members;
  const report = managedMemberInspectionSchema.parse(
    original.normalized_result,
  );
  const evidence = createEvidence(
    unknownTarget("not-observed"),
    original.provider,
    {
      operation: original.operation,
      parameters: original.parameters,
      result: {
        ...report,
        identity_scope: {
          ...report.identity_scope,
          requires_artifact_sha256: "f".repeat(64),
        },
      },
    },
  );
  const { client, session } = await createHarness();
  expect(session.recordEvidence(evidence).ok).toBe(true);
  for (const source of [
    { kind: "inline" as const, evidence },
    { kind: "retained-evidence" as const, evidence_id: evidence.evidence_id },
  ]) {
    const response = await client.callTool({
      name: "inspect_analysis_view",
      arguments: { source, view: { kind: "summary" } },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "evidence_integrity_mismatch",
      category: "integrity_mismatch",
      details: { reason: expect.stringContaining("token scope SHA-256") },
    });
  }
});
