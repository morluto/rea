import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { createEmptyIl2cppMetadataFixture } from "../il2cpp/il2cppMetadata.fixture.js";
import { expect, it } from "vitest";
import type { z } from "zod";
import {
  il2cppMetadataSchema,
  type Il2cppMetadata,
} from "../il2cpp/il2cppMetadata.js";
import { createEvidence } from "../evidence.js";
import { freezeJsonSnapshot } from "../immutableJson.js";
import { jsonObjectSchema } from "../jsonValue.js";
import type { SummaryAnalysisView } from "./analysisViewShape.js";
import {
  il2cppMetadataViewRequestSchema,
  projectIl2cppMetadataView as projectAdmittedIl2cppMetadataView,
} from "./il2cppMetadataView.js";

type Il2cppMetadataView = z.output<typeof il2cppMetadataViewRequestSchema>;

const projectIl2cppMetadataView = (
  parent: Parameters<typeof projectAdmittedIl2cppMetadataView>[0],
  view: Il2cppMetadataView | SummaryAnalysisView,
) => projectAdmittedIl2cppMetadataView(parent, view);

const report: Il2cppMetadata = {
  ...createEmptyIl2cppMetadataFixture(),
  images: [{ name: "A.dll", type_start: 0, type_count: 2 }],
  types: [
    {
      name: "Outer",
      namespace: "N",
      method_start: 0,
      method_count: 1,
      nested_type_start: 0,
      nested_type_count: 1,
      declaring_type: -1,
    },
    {
      name: "Inner",
      namespace: "",
      method_start: -1,
      method_count: 0,
      nested_type_start: -1,
      nested_type_count: 0,
      declaring_type: 0,
    },
  ],
  methods: [{ name: "Run", declaring_type: 0 }],
  fields: [{ name: "value", declaring_type: 0 }],
  properties: [],
  events: [],
  parameters: [{ name: "times", method: 0 }],
  string_literals: [{ value: "Go", value_base64: null }],
  binary: null,
  method_addresses: [],
  return_types: [],
  field_types: [],
  parameter_types: [],
  limitations: [],
};

const parent = (normalizedResult: unknown, sealedResult: boolean) => ({
  predicateType: "rea.analysis",
  evidenceId: `ev_${"b".repeat(64)}`,
  operation: "inspect_il2cpp_metadata",
  normalizedResult,
  sealedResult,
  limitations: [],
});

const summarize = (source: ReturnType<typeof parent>) => {
  const result = projectIl2cppMetadataView(source, { kind: "summary" });
  if (!result.ok) throw result.error;
  return result.value;
};

const page = {
  kind: "il2cpp-metadata",
  collection: "types",
  offset: 0,
  limit: 1,
} as const;

it("keeps collection counts exact across sealed metadata pages", () => {
  const sealed = parent(freezeJsonSnapshot(structuredClone(report)), true);
  for (const offset of [0, 1]) {
    const view = projectIl2cppMetadataView(sealed, { ...page, offset });
    if (!view.ok) throw view.error;
    expect(view.value).toMatchObject({
      items: [{ index: offset, ...report.types[offset] }],
      counts: {
        sections: report.sections.length,
        images: 1,
        types: 2,
        methods: 1,
        nested_types: 1,
        fields: 1,
        properties: 0,
        events: 0,
        parameters: 1,
        string_literals: 1,
        method_addresses: null,
        return_types: null,
        field_types: null,
        parameter_types: null,
      },
    });
  }
});

it("treats Evidence retained before binary linking as unknown, not unlinked", () => {
  const historical = jsonObjectSchema.parse(report);
  for (const key of [
    "binary",
    "method_addresses",
    "return_types",
    "field_types",
    "parameter_types",
  ])
    delete historical[key];
  const source = parent(freezeJsonSnapshot(historical), true);
  const summary = summarize(source);
  expect(summary).not.toHaveProperty("summary.binary");
  expect(summary).toMatchObject({
    summary: {
      counts: {
        fields: 1,
        method_addresses: null,
        method_address_states: null,
        return_types: null,
      },
    },
    unknowns: expect.arrayContaining([
      expect.stringContaining("did not collect method_addresses"),
    ]),
  });
  expect(projectIl2cppMetadataView(source, page).ok).toBe(true);
  const unavailable = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "method_addresses",
    offset: 0,
    limit: 1,
  });
  expect(unavailable.ok).toBe(false);
  const current = projectIl2cppMetadataView(parent(report, false), {
    kind: "summary",
  });
  if (!current.ok) throw current.error;
  expect(current.value).toMatchObject({
    summary: {
      binary: null,
      counts: {
        method_addresses: null,
        method_address_states: null,
        return_types: null,
      },
    },
  });
  expect(
    projectIl2cppMetadataView(parent(report, false), {
      kind: "il2cpp-metadata",
      collection: "method_addresses",
      offset: 0,
      limit: 64,
    }).ok,
  ).toBe(false);
});

it("refuses linked parameter types when the parent omitted their owners", () => {
  const historical = jsonObjectSchema.parse(linkedReport());
  delete historical.parameters;
  const result = projectIl2cppMetadataView(
    parent(freezeJsonSnapshot(historical), true),
    {
      kind: "il2cpp-metadata",
      collection: "parameter_types",
      method_indices: [0],
      offset: 0,
      limit: 8,
    },
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      issues: [{ path: ["source", "normalized_result", "parameter_types"] }],
    },
  });
});

it.each([{ method_addresses: undefined }, { binary: undefined }])(
  "rejects a binary link field retained without its collections: %j",
  (changed) => {
    const result = projectIl2cppMetadataView(
      parent({ ...report, ...changed }, false),
      { kind: "summary" },
    );
    expect(result.ok).toBe(false);
  },
);

it.each([
  { fields: [{ name: "bad", declaring_type: 2 }] },
  { parameters: [{ name: "bad", method: 1 }] },
  { string_literals: [{ value: null, value_base64: null }] },
  { string_literals: [{ value: "Go", value_base64: "R28=" }] },
])(
  "rejects inconsistent member ownership or literal representation in authenticated parent facts: %j",
  (changed) => {
    const result = projectIl2cppMetadataView(
      parent({ ...report, ...changed }, false),
      { kind: "summary" },
    );
    expect(result.ok).toBe(false);
  },
);

it.each([
  ["a self-owned type", ["types", 0], [0, 0], 0],
  ["an owner cycle", ["types", expect.any(Number)], [1, 0], 0],
  ["a type owner past the table", ["types", 1], [-1, 2], 0],
  ["a method owner past the table", ["methods", 0], [-1, 0], 2],
] as const)("rejects %s", (_name, owner, types, method) => {
  const changed = structuredClone(report);
  types.forEach((declaringType, index) => {
    changed.types[index]!.declaring_type = declaringType;
  });
  changed.methods[0]!.declaring_type = method;
  expect(il2cppMetadataSchema.safeParse(report).success).toBe(true);
  expect(il2cppMetadataSchema.safeParse(changed).error?.issues).toEqual([
    expect.objectContaining({ path: [...owner, "declaring_type"] }),
  ]);
});

it.each([
  [0, []],
  [-1, ["too_small"]],
  [1, ["custom"]],
])("admits code-generation module image %i as %j", (image, codes) => {
  const linked = linkedReport();
  expect(linked.images).toHaveLength(1);
  linked.binary!.code_gen_modules[0]!.image = image;
  const parsed = il2cppMetadataSchema.safeParse(linked);
  expect(parsed.error?.issues ?? []).toEqual(
    codes.map((code) =>
      expect.objectContaining({
        code,
        path: ["binary", "code_gen_modules", 0, "image"],
      }),
    ),
  );
});

it("selects a batch of parameter owners before paging and intersects exact identities and names", () => {
  const source = parent(
    freezeJsonSnapshot({
      ...report,
      parameters: [
        { name: "first", method: 0 },
        { name: "unclaimed", method: -1 },
        { name: "last", method: 0 },
      ],
    }),
    true,
  );
  const query = {
    kind: "il2cpp-metadata",
    collection: "parameters",
    method_indices: [0, 0, 99],
    fields: ["name", "method"],
    offset: 1,
    limit: 1,
  } as const;
  const result = projectIl2cppMetadataView(source, {
    ...query,
    method_indices: [...query.method_indices],
    fields: [...query.fields],
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    items: [{ index: 2, name: "last", method: 0 }],
    coverage: { total: 2, exhausted: true, next_offset: null },
  });
  for (const selection of [
    { method_indices: [] },
    { method_indices: [99] },
    { method_indices: [0], indices: [1] },
    { method_indices: [0], names: ["unclaimed"] },
  ]) {
    const empty = projectIl2cppMetadataView(source, {
      ...query,
      ...selection,
      offset: 0,
      fields: [...query.fields],
    });
    if (!empty.ok) throw empty.error;
    expect(empty.value).toMatchObject({
      items: [],
      coverage: { total: 0, exhausted: true },
    });
  }
});

it("intersects batch identities, fields, image ranges and exact names in source order", () => {
  const source = parent(freezeJsonSnapshot(structuredClone(report)), true);
  const result = projectIl2cppMetadataView(source, {
    ...page,
    indices: [1, 0, 1, 100],
    image_indices: [0],
    names: ["Inner"],
    namespaces: [""],
    declaring_types: [0],
    fields: ["name"],
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    items: [{ index: 1, name: "Inner" }],
    coverage: { total: 1, exhausted: true },
    counts: { images: 1, types: 2, methods: 1 },
  });
  const identityOnly = projectIl2cppMetadataView(source, {
    ...page,
    fields: [],
  });
  if (!identityOnly.ok) throw identityOnly.error;
  expect(identityOnly.value).toMatchObject({ items: [{ index: 0 }] });
});

it.each([
  "indices",
  "image_indices",
  "names",
  "namespaces",
  "declaring_types",
] as const)("keeps an empty %s selection empty", (field) => {
  const result = projectIl2cppMetadataView(parent(report, false), {
    ...page,
    [field]: [],
  });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    items: [],
    coverage: { total: 0, exhausted: true },
  });
});

it("does not trust a forged seal flag or a shallow frozen mutable report", () => {
  const mutable = structuredClone(report);
  Object.freeze(mutable);
  const source = parent(mutable, true);
  const first = projectIl2cppMetadataView(source, page);
  if (!first.ok) throw first.error;
  mutable.types[0]!.name = "Changed";
  const second = projectIl2cppMetadataView(source, page);
  if (!second.ok) throw second.error;
  expect(second.value).toMatchObject({
    items: [{ index: 0, name: "Changed" }],
  });
});

it("refuses a parent whose subject contradicts the recorded artifact identity", () => {
  const result = projectIl2cppMetadataView(
    {
      ...parent(report, false),
      subject: createEvidence(
        { path: report.artifact.path, format: "file", sha256: "c".repeat(64) },
        { id: "fixture", name: "fixture", version: "1" },
        {
          operation: "inspect_il2cpp_metadata",
          parameters: {},
          result: report,
        },
      ).subject,
    },
    page,
  );
  expect(result.ok).toBe(false);
});

const linkedReport = (): Il2cppMetadata => ({
  ...structuredClone(report),
  types: report.types.map((type, index) => ({
    ...type,
    method_start: index * 2,
    method_count: 2,
  })),
  methods: [
    { name: "A", declaring_type: 0 },
    { name: "B", declaring_type: 0 },
    { name: "Abstract", declaring_type: 1 },
    { name: "Unresolved", declaring_type: 1 },
  ],
  binary: {
    artifact: {
      path: "/artifacts/GameAssembly.dll",
      sha256: "c".repeat(64),
      bytes: 4096,
    },
    format: "pe",
    architecture: "amd64",
    image_base: "0x1000",
    code_gen_modules_field: "0x1200",
    code_gen_modules_array: "0x1300",
    code_gen_modules: [
      { image: 0, address: "0x1400", method_pointer_count: 4 },
    ],
    types_field: "0x1500",
    types_count: 1,
    generic_methods: null,
  },
  method_addresses: [
    { state: "code", address: "0x1100", rva: "0x100" },
    { state: "code", address: "0x1100", rva: "0x100" },
    { state: "no-body", address: null, rva: null },
    { state: "unknown", address: null, rva: null },
  ],
  return_types: Array.from({ length: 4 }, () => ({ type: 0, name: "void" })),
  field_types: [{ type: 0, name: "int" }],
  parameter_types: [{ type: 0, name: "int" }],
});

it("selects every folded method by numeric address with stable indices and both source identities", () => {
  const source = parent(freezeJsonSnapshot(linkedReport()), true);
  const view = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "method_addresses",
    addresses: ["0x00001100", "0x1100"],
    states: ["code"],
    fields: [],
    offset: 1,
    limit: 1,
  });
  if (!view.ok) throw view.error;
  expect(view.value).toMatchObject({
    items: [{ index: 1 }],
    artifact: { sha256: report.artifact.sha256 },
    binary_source: {
      artifact: { path: "/artifacts/GameAssembly.dll", sha256: "c".repeat(64) },
      image_base: "0x1000",
    },
    coverage: { total: 2, exhausted: true },
  });
});

it.each([
  { addresses: [] },
  { states: [] },
  { indices: [] },
  { addresses: ["0x1100"], indices: [2] },
  { states: ["no-body" as const], addresses: ["0x1100"] },
])(
  "intersects native selectors and preserves empty selection: %j",
  (selection) => {
    const view = projectIl2cppMetadataView(parent(linkedReport(), false), {
      kind: "il2cpp-metadata",
      collection: "method_addresses",
      ...selection,
      offset: 0,
      limit: 64,
    });
    if (!view.ok) throw view.error;
    expect(view.value).toMatchObject({
      items: [],
      coverage: { total: 0, exhausted: true },
    });
  },
);

it.each([
  { state: "no-body", address: "0x1100", rva: null },
  { state: "unknown", address: null, rva: "0x100" },
  { state: "code", address: "0x1100", rva: "0x101" },
  { state: "code", address: "0x10000000000000000", rva: "0x100" },
  { state: "code", address: "malformed", rva: "0x100" },
])(
  "rejects malformed native facts without throwing during boundary validation: %j",
  (row) => {
    const value = jsonObjectSchema.parse(linkedReport());
    value.method_addresses = [row, ...linkedReport().method_addresses.slice(1)];
    const view = projectIl2cppMetadataView(parent(value, false), {
      kind: "summary",
    });
    expect(view.ok).toBe(false);
  },
);

it("keeps native summaries bounded while paging selected module facts", () => {
  const value = linkedReport(),
    source = parent(value, false);
  const summary = summarize(source);
  expect(summary).toMatchObject({
    summary: {
      counts: { code_gen_modules: 1 },
      binary: { artifact: value.binary!.artifact },
    },
  });
  expect("summary" in summary && summary.summary).not.toHaveProperty(
    "binary.code_gen_modules",
  );
  const page = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "code_gen_modules",
    image_indices: [0],
    fields: ["image", "address"],
    offset: 0,
    limit: 1,
  });
  if (!page.ok) throw page.error;
  expect(page.value).toMatchObject({
    items: [{ index: 0, image: 0, address: "0x1400" }],
    coverage: { total: 1, exhausted: true },
  });
});

it.each([
  [
    "code_gen_modules_field",
    "Module-array association",
    "Type-table association",
  ],
  ["types_field", "Type-table association", "Module-array association"],
] as const)(
  "keeps an inferred %s as its own unknown",
  (field, present, absent) => {
    const value = linkedReport();
    value.binary![field] = null;
    const unknowns = summarize(parent(value, false)).unknowns.map(String);
    expect(unknowns.filter((line) => line.startsWith(present))).toHaveLength(1);
    expect(unknowns.some((line) => line.startsWith(absent))).toBe(false);
  },
);

const genericLinked = (): Il2cppMetadata => {
  const linked = linkedReport();
  return {
    ...linked,
    binary: {
      ...linked.binary!,
      generic_methods: {
        generic_method_pointers_field: "0x1600",
        generic_method_pointers_count: 3,
        generic_method_table: "0x1700",
        generic_method_table_count: 4,
        generic_method_table_stride: 16,
        method_specs_count: 4,
        generic_insts_count: 2,
        issues: [
          {
            row: 2,
            address: "0x1800",
            message: "method spec 2 is not file backed",
          },
        ],
      },
    },
    generic_method_instances: [
      {
        method_spec: 0,
        method: 0,
        name: "N.Outer$$A<int>",
        state: "code",
        address: "0x1100",
        rva: "0x100",
      },
      {
        method_spec: 1,
        method: 0,
        name: "N.Outer$$A<long>",
        state: "no-body",
        address: null,
        rva: null,
      },
      {
        method_spec: 2,
        method: 2,
        name: null,
        state: "unknown",
        address: null,
        rva: null,
      },
      {
        method_spec: 3,
        method: 0,
        name: "N.Outer$$A<bool>",
        state: "code",
        address: "0x1120",
        rva: "0x120",
      },
    ],
  };
};

it("pages generic method instances by definition, state, address, name and field", () => {
  const source = parent(freezeJsonSnapshot(genericLinked()), true);
  type Filters = Omit<
    Extract<Il2cppMetadataView, { collection: "generic_method_instances" }>,
    "kind" | "collection" | "offset" | "limit"
  >;
  const view = (filters: Filters) => {
    const result = projectIl2cppMetadataView(source, {
      kind: "il2cpp-metadata",
      collection: "generic_method_instances",
      offset: 0,
      limit: 64,
      ...filters,
    });
    if (!result.ok) throw result.error;
    return result.value;
  };
  const items = (filters: Filters) => {
    const value = view(filters);
    return "items" in value ? value.items : undefined;
  };
  expect(
    view({ method_indices: [0], states: ["code"], fields: ["name"] }),
  ).toMatchObject({
    items: [
      { index: 0, name: "N.Outer$$A<int>" },
      { index: 3, name: "N.Outer$$A<bool>" },
    ],
    counts: {
      generic_method_instances: 4,
      generic_method_instance_states: { code: 2, no_body: 1, unknown: 1 },
    },
  });
  expect(items({ indices: [2, 1], fields: ["state"] })).toEqual([
    { index: 1, state: "no-body" },
    { index: 2, state: "unknown" },
  ]);
  expect(items({ addresses: ["0x1120"], fields: [] })).toEqual([{ index: 3 }]);
  expect(items({ names: ["N.Outer$$A<long>"] })).toEqual([
    { index: 1, ...genericLinked().generic_method_instances![1] },
  ]);
  expect(items({ method_indices: [2] })).toEqual([
    { index: 2, ...genericLinked().generic_method_instances![2] },
  ]);
  expect(items({ method_indices: [] })).toEqual([]);
  const summary = summarize(source);
  expect(summary).toMatchObject({
    summary: { binary: { generic_methods: { generic_method_table_count: 4 } } },
  });
  expect(summary.unknowns.join(" ")).toContain("outside genericMethodTable");
});

it("keeps generic method issues out of summaries and pages them", () => {
  const source = parent(freezeJsonSnapshot(genericLinked()), true);
  const summary = summarize(source);
  expect(summary).not.toHaveProperty("summary.binary.generic_methods.issues");
  expect(summary).toMatchObject({
    summary: {
      binary: { generic_methods: { generic_method_table_count: 4 } },
      counts: { generic_method_issues: 1 },
    },
  });
  const page = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "generic_method_issues",
    rows: [2],
    offset: 0,
    limit: 64,
  });
  if (!page.ok) throw page.error;
  expect(page.value).toMatchObject({
    items: [
      { index: 0, ...genericLinked().binary!.generic_methods!.issues[0] },
    ],
    coverage: { total: 1, exhausted: true },
  });
  const none = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "generic_method_issues",
    rows: [0],
    offset: 0,
    limit: 64,
  });
  expect(none.ok && "items" in none.value ? none.value.items : null).toEqual(
    [],
  );
  expect(
    summarize(parent(freezeJsonSnapshot(linkedReport()), true)),
  ).toMatchObject({ summary: { counts: { generic_method_issues: null } } });
});

it("retains an unreadable generic definition identity without matching a method selector", () => {
  const linked = genericLinked();
  linked.generic_method_instances![2]!.method = null;
  const source = parent(freezeJsonSnapshot(linked), true);
  const page = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "generic_method_instances",
    indices: [2],
    offset: 0,
    limit: 1,
  });
  expect(page.ok && "items" in page.value ? page.value.items : null).toEqual([
    { index: 2, ...linked.generic_method_instances![2] },
  ]);
  const filtered = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "generic_method_instances",
    method_indices: [2],
    offset: 0,
    limit: 1,
  });
  expect(
    filtered.ok && "items" in filtered.value ? filtered.value.items : null,
  ).toEqual([]);
});

it("keeps unrequested generic instances unknown and refuses their page", () => {
  const source = parent(freezeJsonSnapshot(linkedReport()), true);
  expect(summarize(source)).toMatchObject({
    summary: {
      binary: { generic_methods: null },
      counts: {
        method_addresses: 4,
        generic_method_instances: null,
        generic_method_instance_states: null,
      },
    },
  });
  const page = projectIl2cppMetadataView(source, {
    kind: "il2cpp-metadata",
    collection: "generic_method_instances",
    offset: 0,
    limit: 64,
  });
  expect(page.ok).toBe(false);
  if (!page.ok)
    expect(page.error).toMatchObject({
      issues: [{ path: ["view", "collection"] }],
    });
});

it("reads a link retained before generic instances existed as not collected", () => {
  const historical = jsonObjectSchema.parse(linkedReport());
  delete historical.generic_method_instances;
  delete (historical.binary as Record<string, unknown>).generic_methods;
  const summary = summarize(parent(freezeJsonSnapshot(historical), true));
  expect(summary).not.toHaveProperty("summary.binary.generic_methods");
  expect(summary).toMatchObject({
    summary: {
      counts: {
        method_addresses: 4,
        generic_method_instances: null,
        generic_method_instance_states: null,
      },
    },
  });
  expect(summary.unknowns.join(" ")).toContain(
    "did not collect generic_method_instances",
  );
  for (const forged of [
    { ...historical, generic_method_instances: [] },
    {
      ...genericLinked(),
      generic_method_instances: undefined,
    },
  ])
    expect(
      projectIl2cppMetadataView(parent(forged, false), { kind: "summary" }).ok,
    ).toBe(false);
});

it("refuses generic rows that break the address or definition invariants", () => {
  const variant = (
    patch: Partial<
      NonNullable<Il2cppMetadata["generic_method_instances"]>[number]
    >,
  ) => {
    const linked = genericLinked();
    linked.generic_method_instances![0] = {
      ...linked.generic_method_instances![0]!,
      ...patch,
    };
    return projectIl2cppMetadataView(parent(linked, false), {
      kind: "summary",
    }).ok;
  };
  expect(variant({})).toBe(true);
  expect(variant({ rva: "0x200" })).toBe(false);
  expect(variant({ rva: null })).toBe(false);
  expect(variant({ address: null })).toBe(false);
  expect(variant({ state: "no-body" })).toBe(false);
  expect(variant({ state: "unknown", address: null, rva: null })).toBe(false);
  expect(variant({ method: null })).toBe(false);
  expect(variant({ method: 9 })).toBe(false);
  expect(variant({ method: 9, name: null })).toBe(false);
  const issued = (rows: number[], state: "code" | "unknown" = "unknown") => {
    const linked = genericLinked();
    linked.binary!.generic_methods!.issues = rows.map((row) => ({
      row,
      address: "0x1800",
      message: `method spec ${row} contradicts the metadata`,
    }));
    linked.generic_method_instances![0] = {
      ...linked.generic_method_instances![0]!,
      method: 9,
      name: null,
      ...(state === "code" ? {} : { state, address: null, rva: null }),
    };
    return projectIl2cppMetadataView(parent(linked, false), {
      kind: "summary",
    }).ok;
  };
  expect(issued([0, 2])).toBe(true);
  expect(issued([2])).toBe(false);
  expect(issued([0, 2], "code")).toBe(false);
  expect(issued([0, 2, 4])).toBe(false);
  for (const field of [
    "generic_method_pointers_field",
    "generic_method_pointers_count",
    "generic_method_table_stride",
  ] as const) {
    const unselected = genericLinked();
    unselected.binary!.generic_methods![field] = null;
    expect(
      projectIl2cppMetadataView(parent(unselected, false), { kind: "summary" })
        .ok,
    ).toBe(false);
  }
  const empty = genericLinked();
  empty.generic_method_instances = [];
  empty.binary!.generic_methods = {
    ...empty.binary!.generic_methods!,
    generic_method_table_count: 0,
    generic_method_pointers_field: null,
    generic_method_pointers_count: null,
    generic_method_table_stride: null,
    issues: [],
  };
  expect(
    projectIl2cppMetadataView(parent(empty, false), { kind: "summary" }).ok,
  ).toBe(true);
  empty.binary!.generic_methods!.generic_method_table_stride = 16;
  expect(
    projectIl2cppMetadataView(parent(empty, false), { kind: "summary" }).ok,
  ).toBe(false);
  const short = genericLinked();
  short.generic_method_instances!.pop();
  expect(
    projectIl2cppMetadataView(parent(short, false), { kind: "summary" }).ok,
  ).toBe(false);
});

it("continues byte-limited literal pages at the next metadata index", () => {
  const string_literals = Array.from({ length: 40 }, (_, index) => ({
    value: `${index}:${"x".repeat(32 * 1024)}`,
    value_base64: null,
  }));
  const source = parent(
    freezeJsonSnapshot({ ...report, string_literals }),
    true,
  );
  const read = (offset: number) => {
    const result = projectIl2cppMetadataView(source, {
      kind: "il2cpp-metadata",
      collection: "string_literals",
      offset,
      limit: string_literals.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "il2cpp-metadata")
      throw new Error("Expected IL2CPP literals");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected a continuation offset");
  const last = read(next);
  expect([...first.items, ...last.items]).toEqual(
    string_literals.map((row, index) => ({ index, ...row })),
  );
  expect(last.coverage).toMatchObject({
    total: string_literals.length,
    next_offset: null,
  });
});

it("keeps an oversized selected literal readable and continues in source order", () => {
  const string_literals = [
    { value: "unselected", value_base64: null },
    { value: "x".repeat(1_200_000), value_base64: null },
    { value: "also unselected", value_base64: null },
    { value: "last", value_base64: null },
  ];
  const source = parent(
    freezeJsonSnapshot({ ...report, string_literals }),
    true,
  );
  const read = (offset: number, fields: "value"[]) => {
    const result = projectAnalysisView(source, {
      kind: "il2cpp-metadata",
      collection: "string_literals",
      indices: [3, 1, 3],
      fields,
      offset,
      limit: 10,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "il2cpp-metadata")
      throw new Error("Expected IL2CPP literals");
    return result.value;
  };
  const first = read(0, ["value"]);
  expect(first.items).toEqual([{ index: 1, value: string_literals[1]!.value }]);
  expect(first.coverage).toMatchObject({ total: 2, next_offset: 1 });
  const last = read(1, ["value"]);
  expect(last.items).toEqual([{ index: 3, value: "last" }]);
  expect(last.coverage).toMatchObject({ total: 2, next_offset: null });
  const projected = read(0, []);
  expect(projected.items).toEqual([{ index: 1 }, { index: 3 }]);
  expect(projected.coverage).toMatchObject({ total: 2, next_offset: null });
  expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
});
