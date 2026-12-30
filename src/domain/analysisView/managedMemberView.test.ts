import {
  PAGED_TEXTS,
  readProjectedPages,
} from "../../../tests/support/viewPages.js";
import { expect, it, vi } from "vitest";
import * as valueCounts from "../valueCounts.js";
import type { z } from "zod";
import { MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE } from "../../contracts/managed/managedWorkflowExamples.js";
import { freezeOwnedJsonTreeSnapshot } from "../immutableJson.js";
import { managedMemberInspectionSchema } from "../managed/managedArtifact.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import {
  managedMembersViewRequestSchema,
  managedMembersViewPageSchema,
  type ManagedCountCollection,
} from "./managedMemberViewSchemas.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectManagedMemberView } from "./managedMemberView.js";

const parent = (normalizedResult: unknown): AnalysisViewParent => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"a".repeat(64)}`,
  operation: "inspect_managed_members",
  normalizedResult,
  sealedResult: true,
  limitations: [],
});

type MethodRequestOptions = Omit<
  Extract<
    z.input<typeof managedMembersViewRequestSchema>,
    { collection: "methods" }
  >,
  "kind" | "collection"
>;

const methodRequest = (options: MethodRequestOptions) =>
  managedMembersViewRequestSchema.parse({
    kind: "managed-members",
    collection: "methods",
    ...options,
  });

const projectMethodPage = (report: unknown, options: MethodRequestOptions) =>
  projectManagedMemberView(parent(report), methodRequest(options));

const interfaceFacts = () => {
  const report = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  report.interface_implementations = {
    state: "partial",
    issues: [
      {
        code: "invalid-row",
        scope: "metadata.InterfaceImpl",
        offset: 300,
        detail: "Unreadable owner",
      },
    ],
    rows: [
      {
        token: "0x09000001",
        row_offset: 200,
        class_row: 1,
        class_token: "0x02000001",
        declaring_type: "Demo.Worker",
        interface_coded_index: 9,
        interface_token: "0x01000002",
        interface_name: "Contracts.IWorker",
      },
      {
        token: "0x09000002",
        row_offset: 204,
        class_row: 1,
        class_token: "0x02000001",
        declaring_type: "Demo.Worker",
        interface_coded_index: 13,
        interface_token: "0x01000003",
        interface_name: "Contracts.IOther",
      },
      {
        token: "0x09000003",
        row_offset: 208,
        class_row: 1,
        class_token: "0x02000001",
        declaring_type: "Demo.Worker",
        interface_coded_index: 6,
        interface_token: "0x1b000001",
        interface_name: "Contracts.IWorker",
      },
      {
        token: "0x09000004",
        row_offset: 300,
        class_row: 0,
        class_token: null,
        declaring_type: null,
        interface_coded_index: 9,
        interface_token: "0x01000002",
        interface_name: "Contracts.IWorker",
      },
    ],
  };
  return report;
};

it("summarizes interface coverage and count without copying declaration rows", () => {
  const report = interfaceFacts();
  const projected = projectManagedMemberView(parent(report), {
    kind: "summary",
  });
  if (!projected.ok) throw projected.error;
  if (!("summary" in projected.value)) throw new Error("Wrong view");
  expect(projected.value.summary).toMatchObject({
    interface_implementations: {
      state: "partial",
      issues: report.interface_implementations?.issues,
    },
    reported_counts: { interface_implementations: 4 },
  });
  expect(projected.value.summary.interface_implementations).not.toHaveProperty(
    "rows",
  );
});

it("filters interfaces before paging and retains raw coordinates with independent coverage", () => {
  const report = interfaceFacts();
  const before = JSON.stringify(report);
  const result = projectManagedMemberView(
    parent(freezeOwnedJsonTreeSnapshot(report)),
    managedMembersViewRequestSchema.parse({
      kind: "managed-members",
      collection: "interface_implementations",
      names: ["Contracts.IWorker"],
      declaring_types: ["Demo.Worker"],
      fields: [],
      offset: 1,
      limit: 1,
    }),
  );
  if (!result.ok) throw result.error;
  if (!("page" in result.value)) throw new Error("Wrong view");
  expect(result.value).toMatchObject({
    source_coverage: {
      state: "partial",
      issues: report.interface_implementations?.issues,
    },
    coverage: { total: 2, examined: 1, next_offset: null },
    page: { source_count: 4, unresolved_filter_rows: 1 },
  });
  expect(result.value.page.rows).toEqual([
    {
      source_index: 2,
      token: "0x09000003",
      row_offset: 208,
      class_row: 1,
      class_token: "0x02000001",
      interface_coded_index: 6,
      interface_token: "0x1b000001",
    },
  ]);
  expect(managedMembersViewPageSchema.parse(result.value.page)).toEqual(
    result.value.page,
  );
  expect(JSON.stringify(report)).toBe(before);
});

it("does not convert omitted or null historical interface evidence into an empty inventory", () => {
  const original = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  const { interface_implementations: _unused, ...historical } = original;
  for (const report of [
    historical,
    { ...historical, interface_implementations: null },
  ]) {
    const result = projectManagedMemberView(
      parent(report),
      managedMembersViewRequestSchema.parse({
        kind: "managed-members",
        collection: "interface_implementations",
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisInputError" },
    });
    const summary = projectManagedMemberView(parent(report), {
      kind: "summary",
    });
    if (!summary.ok) throw summary.error;
    if (!("summary" in summary.value)) throw new Error("Wrong view");
    if ("interface_implementations" in report) {
      expect(summary.value.summary).toMatchObject({
        interface_implementations: null,
        reported_counts: { interface_implementations: null },
      });
    } else {
      expect(summary.value.summary).not.toHaveProperty(
        "interface_implementations",
      );
      expect(summary.value.summary.reported_counts).not.toHaveProperty(
        "interface_implementations",
      );
    }
  }
});

it("revalidates mutable managed facts despite a sealed flag and shallow freeze", () => {
  const source = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  Object.freeze(source);
  const input = parent(source);
  expect(projectManagedMemberView(input, { kind: "summary" }).ok).toBe(true);
  Object.assign(source.coverage, { state: "invalid" });
  expect(projectManagedMemberView(input, { kind: "summary" })).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
});

it("keeps unexamined collections unknown while normalizing immutable managed parents", () => {
  const complete = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  const unexamined = {
    ...complete,
    signature_resolution: null,
    exported_types: null,
    user_strings: null,
    fields: [],
    methods: [],
    member_refs: [],
    call_edges: [],
    field_accesses: [],
  };
  const input = parent(freezeOwnedJsonTreeSnapshot(unexamined));
  const coordinates = managedMembersViewRequestSchema.parse({
    kind: "managed-members",
    collection: "unresolved_definitions",
    offset: 0,
    limit: 1,
  });
  expect(projectManagedMemberView(input, coordinates)).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(projectManagedMemberView(input, { kind: "summary" })).toMatchObject({
      ok: true,
      value: {
        summary: {
          signature_resolution: null,
          reported_counts: { exported_types: null, user_strings: null },
        },
      },
    });
  }
  const { nesting_read: _nesting, ...withoutNesting } = complete;
  expect(
    projectManagedMemberView(parent(withoutNesting), { kind: "summary" }),
  ).toMatchObject({ ok: false, error: { _tag: "AnalysisInputError" } });
});

const methodFacts = () => {
  const report = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  const template = report.methods[0];
  if (template === undefined) throw new Error("Method fixture is missing");
  report.methods = [
    { ...template, name: "Keep", declaring_type: "Other.Type" },
    {
      ...template,
      token: "0x06000002",
      name: "Keep",
      declaring_type: "Exact.Type",
    },
    {
      ...template,
      token: "0x06000003",
      name: "Skip",
      declaring_type: "Exact.Type",
    },
    {
      ...template,
      token: "0x06000004",
      name: "Keep",
      declaring_type: "Exact.Type",
    },
  ];
  return report;
};

const typeFacts = (namespaces: readonly string[]) => {
  const report = managedMemberInspectionSchema.parse(
    MANAGED_RECONSTRUCTION_IMPORT_EXAMPLE.static_members.normalized_result,
  );
  const emptyList = { first_row: null, last_row: null, count: 0 };
  report.types = namespaces.map((namespace, index) => ({
    namespace,
    token: `0x02${(index + 1).toString(16).padStart(6, "0")}`,
    row_offset: 64 + index * 14,
    name: "Item",
    full_name: namespace === "" ? "Item" : `${namespace}.Item`,
    name_sha256: null,
    flags: 0,
    extends_token: null,
    enclosing_type_token: null,
    field_list: { ...emptyList },
    method_list: { ...emptyList },
  }));
  return report;
};

const countPage = (
  report: unknown,
  collection: ManagedCountCollection,
  offset = 0,
  limit = 2,
) => {
  const result = projectManagedMemberView(
    parent(report),
    managedMembersViewRequestSchema.parse({
      kind: "managed-members",
      collection,
      offset,
      limit,
    }),
  );
  if (!result.ok) throw result.error;
  if (!("page" in result.value)) throw new Error("Wrong view");
  return result.value;
};

it("pages exact recorded namespaces by frequency, keeping first-seen ties and the empty namespace", () => {
  const report = freezeOwnedJsonTreeSnapshot(
    typeFacts(["Z", "demo", "Demo", "", "Demo", "demo", "Demo", ""]),
  );
  const first = countPage(report, "namespace_counts");
  expect(first.coverage).toMatchObject({
    total: 4,
    examined: 2,
    next_offset: 2,
  });
  expect(managedMembersViewPageSchema.parse(first.page)).toEqual({
    collection: "namespace_counts",
    source_count: 8,
    rows: [
      { namespace: "Demo", type_count: 3 },
      { namespace: "demo", type_count: 2 },
    ],
  });
  expect(countPage(report, "namespace_counts", 2)).toMatchObject({
    coverage: { total: 4, examined: 2, next_offset: null },
    page: {
      source_count: 8,
      rows: [
        { namespace: "", type_count: 2 },
        { namespace: "Z", type_count: 1 },
      ],
    },
  });
  expect(countPage(report, "namespace_counts")).toEqual(first);
});

const stringFacts = (values: readonly string[]) => ({
  state: "partial" as const,
  issues: [],
  literals: values.map((value, index) => ({
    token: `0x7000000${index + 1}`,
    offset: index * 10,
    value,
  })),
});

it.each(["namespace_counts", "user_string_lengths"] as const)(
  "builds %s once across pages of an immutable report",
  (collection) => {
    const report = typeFacts(["A", "B"]);
    report.user_strings = stringFacts(["a", "bb"]);
    const sealed = freezeOwnedJsonTreeSnapshot(report);
    const increments = vi.spyOn(valueCounts, "incrementCount");
    try {
      const first = countPage(sealed, collection, 0, 1);
      expect(first.coverage.next_offset).toBe(1);
      expect(increments).toHaveBeenCalledTimes(2);
      increments.mockClear();
      const second = countPage(sealed, collection, 1, 1);
      expect(second.coverage.next_offset).toBeNull();
      expect(second.page.rows).not.toEqual(first.page.rows);
      expect(increments).not.toHaveBeenCalled();
    } finally {
      increments.mockRestore();
    }
  },
);

it("recounts mutable reports and keeps an empty inventory distinct from the empty namespace", () => {
  const report = typeFacts([""]);
  expect(countPage(report, "namespace_counts").page.rows).toEqual([
    { namespace: "", type_count: 1 },
  ]);
  report.types.length = 0;
  expect(countPage(report, "namespace_counts")).toMatchObject({
    page: { source_count: 0, rows: [] },
    coverage: { total: 0, examined: 0, next_offset: null },
  });
});

it("ranks only returned members by owner token and reports unresolved ownership separately", () => {
  const report = typeFacts(["Demo", "Demo", "Other"]);
  const template = methodFacts().methods[0];
  if (template === undefined) throw new Error("Method fixture is missing");
  report.methods = [
    "0x02000002",
    "0x02000001",
    "0x02000002",
    null,
    "0x02000004",
  ].map((declaring_type_token, index) => ({
    ...template,
    token: `0x0600000${index + 1}`,
    declaring_type_token,
    declaring_type: "Demo.Item",
  }));
  const sealed = freezeOwnedJsonTreeSnapshot(report);
  const first = countPage(sealed, "type_member_counts", 0, 1);
  expect(first.coverage).toMatchObject({
    total: 3,
    examined: 1,
    next_offset: 1,
  });
  expect(managedMembersViewPageSchema.parse(first.page)).toEqual({
    collection: "type_member_counts",
    source_count: 3,
    unassigned_fields: 0,
    unassigned_methods: 2,
    rows: [
      {
        token: "0x02000002",
        row_offset: 78,
        full_name: "Demo.Item",
        field_count: 0,
        method_count: 2,
        member_count: 2,
      },
    ],
  });
  expect(countPage(sealed, "type_member_counts", 1)).toMatchObject({
    coverage: { total: 3, examined: 2, next_offset: null },
    page: {
      unassigned_methods: 2,
      rows: [
        { token: "0x02000001", member_count: 1 },
        { token: "0x02000003", member_count: 0 },
      ],
    },
  });
});

it("does not assign the same member to multiple retained types with a repeated token", () => {
  const report = typeFacts(["First", "Second"]);
  const first = report.types[0];
  if (first === undefined) throw new Error("Missing type fixture");
  report.types.push({ ...first, row_offset: 200 });
  report.methods = report.methods.map((row) => ({
    ...row,
    declaring_type_token: first.token,
  }));
  expect(report.methods).toHaveLength(1);
  expect(countPage(report, "type_member_counts", 0, 3).page).toMatchObject({
    unassigned_methods: 1,
    rows: [{ member_count: 0 }, { member_count: 0 }, { member_count: 0 }],
  });
});

it("counts UTF-16 code units without copying literal text or claiming member coverage for strings", () => {
  const report = typeFacts([]);
  report.user_strings = stringFacts(["aa", "😀", "", "\ud800", "aa"]);
  const sealed = freezeOwnedJsonTreeSnapshot(report);
  const first = countPage(sealed, "user_string_lengths");
  expect(first).toMatchObject({
    source_coverage: { state: "partial", issues: [] },
    coverage: { total: 3, examined: 2, next_offset: 2 },
  });
  expect(managedMembersViewPageSchema.parse(first.page)).toEqual({
    collection: "user_string_lengths",
    source_count: 5,
    rows: [
      { utf16_code_units: 0, literal_count: 1 },
      { utf16_code_units: 1, literal_count: 1 },
    ],
  });
  expect(countPage(sealed, "user_string_lengths", 2).page.rows).toEqual([
    { utf16_code_units: 2, literal_count: 3 },
  ]);
});

it("matches recorded namespaces before projecting repeated names and paging", () => {
  const report = typeFacts(["Lab", "", "Lab.More", "lab", "Lab", ""]);
  const saved = parent(freezeOwnedJsonTreeSnapshot(report));
  const read = (namespaces: string[], name_contains?: string, offset = 0) => {
    const result = projectManagedMemberView(
      saved,
      managedMembersViewRequestSchema.parse({
        kind: "managed-members",
        collection: "types",
        namespaces,
        ...(name_contains === undefined ? {} : { name_contains }),
        fields: ["namespace"],
        offset,
        limit: 1,
      }),
    );
    if (!result.ok) throw result.error;
    return result.value;
  };
  expect(read(["Lab"])).toMatchObject({
    coverage: { total: 2, next_offset: 1 },
    page: { source_count: 6, rows: [{ namespace: "Lab", source_index: 0 }] },
  });
  expect(read(["Lab", "Lab", ""], "te", 2)).toMatchObject({
    coverage: { total: 4, next_offset: 3 },
    page: {
      rows: [{ namespace: "Lab", source_index: 4, token: "0x02000005" }],
    },
  });
  expect(read([""])).toMatchObject({
    coverage: { total: 2 },
    page: { rows: [{ namespace: "", source_index: 1 }] },
  });
  expect(read([])).toMatchObject({
    coverage: { total: 0 },
    page: { rows: [] },
  });
  expect(read(["Lab"], "TE")).toMatchObject({ coverage: { total: 0 } });
  expect(read(["Lab"], "Lab")).toMatchObject({ coverage: { total: 0 } });
});
it("filters exported types by their own namespace even with no matching local TypeDef", () => {
  const report = typeFacts(["Local"]);
  report.exported_types = ["Other", "External"].map((namespace, index) => ({
    token: index === 0 ? "0x27000001" : "0x27000002",
    row_offset: 160 + index * 14,
    namespace,
    name: "Item",
    flags: 0,
    forwarder: false,
    type_def_id: 1,
    implementation_token: null,
  }));
  const request = managedMembersViewRequestSchema.parse({
    kind: "managed-members",
    collection: "exported_types",
    namespaces: ["External"],
    name_contains: "te",
    fields: [],
  });
  expect(projectManagedMemberView(parent(report), request)).toMatchObject({
    ok: true,
    value: {
      coverage: { total: 1 },
      page: {
        source_count: 2,
        rows: [{ source_index: 1, token: "0x27000002", row_offset: 174 }],
      },
    },
  });
  expect(
    projectManagedMemberView(
      parent({ ...report, exported_types: null }),
      request,
    ),
  ).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
});

it("intersects a name fragment with exact names without using a weaker cached match", () => {
  const report = freezeOwnedJsonTreeSnapshot(methodFacts());
  const find = (options: MethodRequestOptions) => {
    const result = projectMethodPage(report, options);
    if (!result.ok) throw result.error;
    return result.value;
  };
  expect(find({ names: ["Keep"] })).toMatchObject({ coverage: { total: 3 } });
  expect(find({ names: ["Keep"], name_contains: "kip" })).toMatchObject({
    coverage: { total: 0 },
  });
  expect(
    find({
      name_contains: "ee",
      declaring_types: ["Exact.Type"],
      fields: [],
      offset: 1,
      limit: 1,
    }),
  ).toMatchObject({
    coverage: { total: 2, examined: 1 },
    page: { source_count: 4, rows: [{ source_index: 3, token: "0x06000004" }] },
  });
  expect(find({ names: ["Keep"] })).toMatchObject({ coverage: { total: 3 } });
});
it("intersects exact filters before paging and preserves identity while omitting IL", () => {
  const report = methodFacts();
  const before = JSON.stringify(report);
  const request = methodRequest({
    names: ["Keep", "Keep"],
    declaring_types: ["Exact.Type"],
    fields: ["name"],
    offset: 1,
    limit: 1,
  });
  const result = projectManagedMemberView(
    parent(freezeOwnedJsonTreeSnapshot(report)),
    request,
  );
  if (!result.ok) throw result.error;
  if (!("page" in result.value)) throw new Error("Wrong view");
  expect(result.value.page).toEqual({
    collection: "methods",
    source_count: 4,
    unresolved_filter_rows: 0,
    rows: [
      {
        token: "0x06000004",
        row_offset: 128,
        declaring_type_token: "0x02000001",
        name: "Keep",
        source_index: 3,
      },
    ],
  });
  expect(managedMembersViewPageSchema.parse(result.value.page)).toEqual(
    result.value.page,
  );
  expect(result.value).toMatchObject({
    module: report.module,
    identity_scope: report.identity_scope,
    source_coverage: report.coverage,
    coverage: { total: 2, examined: 1, next_offset: null },
  });
  expect(JSON.stringify(report)).toBe(before);
});

it.each([{ names: ["Keep"] }, { name_contains: "eep" }])(
  "keeps unresolved declaring types unknown for matching names %j",
  (selector) => {
    for (const state of ["complete", "partial"] as const) {
      const report = methodFacts();
      report.coverage = { state, issues: [] };
      const method = report.methods[1];
      if (method === undefined) throw new Error("Method fixture is missing");
      report.methods = [
        method,
        {
          ...method,
          token: "0x06000005",
          declaring_type: null,
          declaring_type_token: null,
        },
        { ...method, name: "Mismatch", declaring_type: null },
      ];
      const result = projectMethodPage(report, {
        ...selector,
        declaring_types: ["Exact.Type"],
        fields: [],
      });
      if (!result.ok) throw result.error;
      if (!("page" in result.value)) throw new Error("Wrong view");
      expect(result.value).toMatchObject({
        source_coverage: { state },
        coverage: { total: 1 },
        page: {
          source_count: 3,
          unresolved_filter_rows: 1,
          rows: [{ token: "0x06000002", source_index: 0 }],
        },
      });
      expect(result.value.page.rows[0]).not.toHaveProperty("body");
    }
  },
);

it("distinguishes empty selectors from omitted selectors and pages projections without filtering", () => {
  const report = methodFacts();
  for (const names of [[], ["keep"]]) {
    const result = projectMethodPage(report, { names });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      coverage: { total: 0 },
      page: { rows: [], unresolved_filter_rows: 0 },
    });
  }
  const result = projectMethodPage(report, { fields: [], offset: 3, limit: 2 });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    coverage: { total: 4, examined: 1 },
    page: { source_count: 4, rows: [{ source_index: 3, token: "0x06000004" }] },
  });
  const full = projectMethodPage(report, { offset: 1, limit: 2 });
  if (!full.ok) throw full.error;
  expect(full.value).toMatchObject({
    page: { collection: "methods", rows: report.methods.slice(1, 3) },
  });
  if (!("page" in full.value)) throw new Error("Wrong view");
  expect(full.value.page.rows).toEqual(report.methods.slice(1, 3));
});

it("rejects unsupported selectors and fields instead of silently ignoring caller choices", () => {
  for (const view of [
    { collection: "methods", fields: ["target_name"] },
    { collection: "user_strings", names: ["text"] },
    { collection: "user_strings", name_contains: "name" },
    { collection: "methods", name_contains: "" },
    { collection: "methods", namespaces: ["Lab"] },
    { collection: "namespace_counts", namespaces: ["Lab"] },
    { collection: "types", declaring_types: ["Outer"] },
    { collection: "namespace_counts", fields: [] },
    { collection: "user_string_lengths", fields: ["value"] },
    { collection: "type_member_counts", declaring_types: ["Demo.Item"] },
    { collection: "namespace_counts", names: ["Fixture"] },
  ])
    expect(
      managedMembersViewRequestSchema.safeParse({
        kind: "managed-members",
        ...view,
      }).success,
    ).toBe(false);
});

it("does not add omitted columns and requires the IL offset of every edge row", () => {
  const types = {
    collection: "types",
    rows: [{ token: "0x02000001", row_offset: 32, source_index: 0 }],
  };
  expect(managedMembersViewPageSchema.parse(types)).toEqual(types);
  const edge = {
    caller_token: "0x06000001",
    opcode: "call",
    target_token: "0x0a000001",
    source_index: 0,
  };
  const calls = managedMembersViewPageSchema.parse({
    collection: "call_edges",
    rows: [{ ...edge, il_offset: null }],
  });
  expect(calls.rows[0]).not.toHaveProperty("target_identity_sha256");
  expect(calls.rows[0]).not.toHaveProperty("target_declaring_type");
  expect(
    managedMembersViewPageSchema.safeParse({
      collection: "call_edges",
      rows: [edge],
    }).success,
  ).toBe(false);
});

it("filters relationship endpoints from recorded facts rather than caller display text", () => {
  const report = methodFacts();
  const method = report.methods[0];
  if (method === undefined) throw new Error("Method fixture is missing");
  report.call_edges = [
    {
      caller_token: "0x06000001",
      il_offset: 0,
      target_identity_sha256: null,
      target_row_resolved: false,
      caller: "Unrelated.Caller",
      opcode: "call",
      target_token: "0x0a000001",
      target_kind: "member-ref",
      target_name: "Target",
      target_declaring_type: "Exact.Type",
    },
    {
      caller_token: "0x06000002",
      il_offset: 0,
      target_identity_sha256: null,
      target_row_resolved: false,
      caller: "Exact.Type.Target",
      opcode: "call",
      target_token: "0x0a000002",
      target_kind: "member-ref",
      target_name: "Other",
      target_declaring_type: "Other.Type",
    },
  ];
  report.field_accesses = [
    {
      method_token: "0x06000001",
      il_offset: 0,
      target_identity_sha256: null,
      target_row_resolved: false,
      method: "Unrelated.Caller",
      opcode: "ldfld",
      field_token: "0x04000001",
      field_name: "Target",
      field_declaring_type: "Exact.Type",
    },
    {
      method_token: "0x06000002",
      il_offset: 0,
      target_identity_sha256: null,
      target_row_resolved: false,
      method: "Exact.Type.Target",
      opcode: "ldfld",
      field_token: "0x04000002",
      field_name: "Other",
      field_declaring_type: "Other.Type",
    },
  ];
  report.member_refs = [
    {
      token: "0x0a000001",
      row_offset: 256,
      parent_token: "0x01000001",
      parent_name: "Exact.Type",
      name: "Target",
      signature: method.signature,
    },
    {
      token: "0x0a000002",
      row_offset: 272,
      parent_token: "0x01000002",
      parent_name: "Other.Type",
      name: "Target",
      signature: method.signature,
    },
  ];
  for (const collection of [
    "call_edges",
    "field_accesses",
    "member_refs",
  ] as const) {
    const result = projectManagedMemberView(
      parent(report),
      managedMembersViewRequestSchema.parse({
        kind: "managed-members",
        collection,
        names: ["Target"],
        name_contains: "arg",
        declaring_types: ["Exact.Type"],
        fields: [],
      }),
    );
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      coverage: { total: 1 },
      page: {
        source_count: 2,
        unresolved_filter_rows: 0,
        rows: [{ source_index: 0 }],
      },
    });
  }
});

it("preserves paging and unknown counts on first and repeated sealed-parent queries", () => {
  const report = methodFacts();
  const method = report.methods[1];
  if (method === undefined) throw new Error("Method fixture is missing");
  report.methods.splice(2, 0, {
    ...method,
    token: "0x06000005",
    declaring_type: null,
    declaring_type_token: null,
  });
  const sealed = parent(freezeOwnedJsonTreeSnapshot(report));
  const cases = [
    {
      filter: { declaring_types: ["Exact.Type"] },
      offset: 1,
      total: 3,
      unresolved: 1,
      indices: [3, 4],
    },
    {
      filter: { declaring_types: [] },
      offset: 0,
      total: 0,
      unresolved: 0,
      indices: [],
    },
    {
      filter: { declaring_types: ["Exact.Type", "Other.Type"] },
      offset: 1,
      total: 4,
      unresolved: 1,
      indices: [1, 3],
    },
    {
      filter: {
        names: ["Keep"],
        declaring_types: ["Exact.Type", "Other.Type"],
      },
      offset: 1,
      total: 3,
      unresolved: 1,
      indices: [1, 4],
    },
  ];
  for (const { filter, offset, total, unresolved, indices } of cases) {
    const view = methodRequest({
      ...filter,
      fields: [],
      offset,
      limit: 2,
    });
    for (let run = 0; run < 2; run += 1) {
      const result = projectManagedMemberView(sealed, view);
      if (!result.ok) throw result.error;
      expect(result.value).toMatchObject({
        coverage: { total },
        page: {
          unresolved_filter_rows: unresolved,
          rows: indices.map((source_index) => ({ source_index })),
        },
      });
    }
  }
});

it("keeps every managed user string across byte-bounded pages", () => {
  const literals = PAGED_TEXTS.map((text, index) => ({
    token: `0x70${String(index + 1).padStart(6, "0")}`,
    offset: index * ANALYSIS_VIEW_PAGE_BYTES,
    value: `é${text}`,
  }));
  const source = parent({
    ...methodFacts(),
    user_strings: { state: "complete", issues: [], literals },
  });
  expect(
    readProjectedPages(
      source,
      { kind: "managed-members", collection: "user_strings" },
      "page.rows",
    ),
  ).toEqual(literals);
});
