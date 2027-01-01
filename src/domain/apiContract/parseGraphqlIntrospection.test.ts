import { buildSchema, introspectionFromSchema } from "graphql";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { parseGraphqlIntrospectionSteps } from "./parseGraphqlContract.js";
import { graphqlContractSchema } from "./graphqlContract.js";
import type { GraphqlSourceDocument } from "./GraphqlDocuments.js";

const artifactFor = (text: string) => ({
  path: "/fixtures/introspection.json",
  sha256: createHash("sha256").update(text).digest("hex"),
  bytes: Buffer.byteLength(text),
});
const parse = (document: unknown, operations?: string) => {
  const text = JSON.stringify(document);
  const operationDocument: GraphqlSourceDocument | undefined =
    operations === undefined
      ? undefined
      : {
          text: operations,
          artifact: {
            path: "/fixtures/operations.graphql",
            sha256: createHash("sha256").update(operations).digest("hex"),
            bytes: Buffer.byteLength(operations),
          },
        };
  const steps = parseGraphqlIntrospectionSteps(
    document,
    artifactFor(text),
    operationDocument,
  );
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};
const successful = (document: unknown, operations?: string) => {
  const result = parse(document, operations);
  if (!result.ok) throw result.error;
  return graphqlContractSchema.parse(result.value);
};
const introspection = () =>
  introspectionFromSchema(
    buildSchema(`
      schema { query: Root mutation: Mut }
      interface Node { id: ID! }
      type User implements Node { id: ID! name: String friends: [User!]! }
      type Root { viewer: User node: Node }
      type Mut { rename: User }
      enum Role { ADMIN USER }
      union Any = User | Root
      scalar Date
      input Filter { role: Role since: Date }
    `),
  ) as unknown as {
    __schema: {
      types: Record<string, unknown>[];
      [key: string]: unknown;
    };
  };

it("imports a data-wrapped introspection result with pointer provenance and operation bindings", () => {
  const report = successful(
    { data: introspection() },
    "query Q { me: viewer { label: name friends { id } } }",
  );
  expect(report.format).toBe("graphql-introspection-json");
  expect(report.decoder_profile).toBe(
    "graphql-introspection-json-field-bindings-v1",
  );
  expect(report.offset_units).toBe("json-pointer");
  expect(report.model_roots).toEqual({
    query: "Root",
    mutation: "Mut",
    subscription: null,
  });
  expect(report.types.find((row) => row.name === "User")).toMatchObject({
    kind: "object",
    extension: false,
    interfaces: ["Node"],
    source: {
      role: "schema",
      start_utf16: null,
      source_pointer: expect.stringMatching(/^\/data\/__schema\/types\/\d+$/),
    },
  });
  expect(
    report.fields
      .filter((row) => row.owner_type_name === "User")
      .map((row) => [row.field_key, row.type_ref, row.named_type]),
  ).toEqual([
    ["User.id", "ID!", "ID"],
    ["User.name", "String", "String"],
    ["User.friends", "[User!]!", "User"],
  ]);
  expect(
    report.fields.find((row) => row.field_key === "Filter.role"),
  ).toMatchObject({ kind: "input", type_ref: "Role" });
  expect(report.types.find((row) => row.name === "Any")?.members).toEqual([
    "User",
    "Root",
  ]);
  expect(
    report.references.map((row) => [
      row.field_name,
      row.response_key,
      row.parent_type_name,
      row.state,
    ]),
  ).toEqual([
    ["viewer", "me", "Root", "resolved"],
    ["name", "label", "User", "resolved"],
    ["friends", "friends", "User", "resolved"],
    ["id", "id", "User", "resolved"],
  ]);
  for (const reference of report.references) {
    const field = report.fields.find(
      (row) => row.field_id === reference.schema_field_id,
    )!;
    expect(field.field_key).toBe(
      reference.parent_type_name + "." + reference.field_name,
    );
  }
  expect(report.diagnostics).toEqual([]);
  expect(report.source_coverage).toMatchObject({
    status: "complete-within-scope",
    schema_declarations: "complete",
    schema_model: "constructed",
    endpoint_behavior: "unknown",
  });
  expect(report.limitations.join(" ")).toContain("No endpoint was contacted");
});

it("imports a bare __schema result", () => {
  const report = successful(introspection());
  expect(report.types.some((row) => row.name === "Root")).toBe(true);
  expect(
    report.types.find((row) => row.name === "Root")?.source.source_pointer,
  ).toMatch(/^\/__schema\/types\/\d+$/);
});

it("reports missing referenced types and keeps declarations when no model can be built", () => {
  const document = introspection();
  document.__schema.types = document.__schema.types.filter(
    (type) => type.name !== "User",
  );
  const report = successful({ data: document }, "query Q { viewer { name } }");
  expect(report.types.some((row) => row.name === "Root")).toBe(true);
  expect(report.model_roots.query).toBe("Root");
  expect(report.diagnostics.map((row) => row.code)).toContain(
    "introspection-type-missing",
  );
  expect(
    report.diagnostics.find((row) => row.code === "introspection-type-missing")
      ?.message,
  ).toContain("User");
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
    schema_model: "unavailable",
  });
  expect(report.references[0]).toMatchObject({
    field_name: "viewer",
    state: "unknown",
    reason: "schema-model-unavailable",
    schema_field_id: null,
  });
});

it("reports partial field, interface and error coverage explicitly", () => {
  const document = introspection();
  for (const type of document.__schema.types) {
    if (type.name === "User") {
      delete type.fields;
      type.interfaces = null;
    }
    if (type.name === "Role") type.enumValues = null;
    if (type.name === "Any") type.possibleTypes = null;
  }
  const report = successful({
    data: document,
    errors: [{ message: "partial result" }],
  });
  expect(report.diagnostics.map((row) => row.code)).toEqual(
    expect.arrayContaining([
      "introspection-errors-present",
      "introspection-fields-unavailable",
      "introspection-interfaces-unavailable",
      "introspection-enum-values-unavailable",
      "introspection-possible-types-unavailable",
    ]),
  );
  expect(report.fields.some((row) => row.owner_type_name === "User")).toBe(
    false,
  );
  expect(report.source_coverage.status).toBe("partial");
});

it("skips malformed type and field entries with diagnostics", () => {
  const document = introspection();
  document.__schema.types.push(
    { kind: "OBJECT" },
    { name: "Odd", kind: "WIDGET" },
  );
  const root = document.__schema.types.find((type) => type.name === "Root")!;
  (root.fields as unknown[]).push(
    { name: "broken", type: { kind: "NON_NULL", name: null, ofType: null } },
    { type: { kind: "SCALAR", name: "String", ofType: null } },
  );
  const report = successful(document);
  expect(
    report.diagnostics.filter(
      (row) => row.code === "introspection-type-malformed",
    ),
  ).toHaveLength(2);
  expect(
    report.diagnostics.filter(
      (row) => row.code === "introspection-field-malformed",
    ),
  ).toHaveLength(2);
  expect(report.fields.some((row) => row.name === "broken")).toBe(false);
  expect(report.source_coverage.status).toBe("partial");
});

it("treats inherited property names as malformed kinds and keeps siblings", () => {
  const document = introspection();
  document.__schema.types.push(
    { name: "Broken", kind: "constructor" },
    { name: "AlsoBroken", kind: "toString" },
  );
  const report = successful(document);
  expect(
    report.diagnostics.filter(
      (row) => row.code === "introspection-type-malformed",
    ),
  ).toHaveLength(2);
  expect(report.types.some((row) => row.name === "Broken")).toBe(false);
  expect(report.types.some((row) => row.name === "Root")).toBe(true);
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
  });
});

it("distinguishes omitted roots from explicitly absent roots", () => {
  const omitted = introspection();
  delete omitted.__schema.mutationType;
  delete omitted.__schema.subscriptionType;
  const report = successful(omitted);
  expect(
    report.diagnostics.filter(
      (row) => row.code === "introspection-root-unavailable",
    ),
  ).toHaveLength(2);
  expect(report.model_roots).toMatchObject({
    mutation: null,
    subscription: null,
  });
  expect(report.source_coverage).toMatchObject({
    status: "partial",
    schema_declarations: "partial",
  });

  const absent = introspection();
  absent.__schema.mutationType = null;
  absent.__schema.subscriptionType = null;
  const absentReport = successful(absent);
  expect(absentReport.diagnostics).toEqual([]);
  expect(absentReport.source_coverage).toMatchObject({
    status: "complete-within-scope",
    schema_declarations: "complete",
  });
});

it("reports a malformed errors member as partial coverage", () => {
  for (const errors of [[], null, { message: "partial result" }]) {
    const report = successful({ data: introspection(), errors });
    expect(report.diagnostics.map((row) => row.code)).toContain(
      "introspection-errors-malformed",
    );
    expect(report.source_coverage).toMatchObject({
      status: "partial",
      schema_declarations: "partial",
    });
  }
});

it("yields while scanning a large interface list", () => {
  const document = introspection();
  const user = document.__schema.types.find((type) => type.name === "User")!;
  user.interfaces = Array.from({ length: 300 }, () => ({ name: "Node" }));
  const text = JSON.stringify(document);
  const steps = parseGraphqlIntrospectionSteps(document, artifactFor(text));
  let yields = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) break;
    yields++;
  }
  expect(yields).toBeGreaterThanOrEqual(2);
});

it("keeps duplicate field declarations and their nested selections ambiguous", () => {
  const document = introspection();
  const root = document.__schema.types.find((type) => type.name === "Root")!;
  const viewer = (root.fields as Record<string, unknown>[]).find(
    (field) => field.name === "viewer",
  )!;
  const duplicate = JSON.parse(JSON.stringify(viewer)) as Record<
    string,
    unknown
  >;
  duplicate.type = { kind: "OBJECT", name: "Mut", ofType: null };
  (root.fields as unknown[]).push(duplicate);
  const report = successful(document, "query Q { viewer { rename { name } } }");
  expect(
    report.fields.filter((row) => row.field_key === "Root.viewer"),
  ).toHaveLength(2);
  expect(report.diagnostics.map((row) => row.code)).toContain(
    "introspection-field-duplicate",
  );
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id,
      row.result_type,
    ]),
  ).toEqual([
    ["viewer", "Root", "unknown", "ambiguous-field-declaration", null, null],
    ["rename", null, "unknown", "ambiguous-parent-scope", null, null],
    ["name", null, "unknown", "ambiguous-parent-scope", null, null],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 3,
    model_only_references: 0,
  });
  expect(report.source_coverage.status).toBe("partial");
});

it("keeps duplicate fields ambiguous when one declaration is malformed", () => {
  for (const malformedFirst of [false, true]) {
    const document = introspection();
    const root = document.__schema.types.find((type) => type.name === "Root")!;
    const viewer = (root.fields as Record<string, unknown>[]).find(
      (field) => field.name === "viewer",
    )!;
    const malformed = JSON.parse(JSON.stringify(viewer)) as Record<
      string,
      unknown
    >;
    malformed.type = { name: "Mut", ofType: null };
    if (malformedFirst) (root.fields as unknown[]).unshift(malformed);
    else (root.fields as unknown[]).push(malformed);
    const report = successful(
      document,
      "query Q { viewer { rename { name } } }",
    );
    expect(report.diagnostics.map((row) => row.code)).toEqual(
      expect.arrayContaining([
        "introspection-field-malformed",
        "introspection-field-duplicate",
      ]),
    );
    expect(
      report.references.map((row) => [
        row.field_name,
        row.parent_type_name,
        row.state,
        row.reason,
        row.schema_field_id,
        row.result_type,
      ]),
    ).toEqual([
      ["viewer", "Root", "unknown", "ambiguous-field-declaration", null, null],
      ["rename", null, "unknown", "ambiguous-parent-scope", null, null],
      ["name", null, "unknown", "ambiguous-parent-scope", null, null],
    ]);
    expect(report.summary).toMatchObject({
      unknown_references: 3,
      model_only_references: 0,
    });
  }
});

it("keeps duplicate type declarations ambiguous in operation and fragment scopes", () => {
  const document = introspection();
  const user = document.__schema.types.find((type) => type.name === "User")!;
  const duplicate = JSON.parse(JSON.stringify(user)) as Record<string, unknown>;
  duplicate.fields = [
    {
      name: "b",
      args: [],
      type: { kind: "SCALAR", name: "String", ofType: null },
      isDeprecated: false,
      deprecationReason: null,
    },
  ];
  document.__schema.types.push(duplicate);
  const report = successful(
    document,
    "query Q { viewer { b } node { ... on User { b } } } fragment F on User { name }",
  );
  expect(report.types.filter((row) => row.name === "User")).toHaveLength(2);
  expect(report.diagnostics.map((row) => row.code)).toContain(
    "introspection-type-duplicate",
  );
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id,
      row.result_type,
    ]),
  ).toEqual([
    ["viewer", "Root", "resolved", null, expect.any(String), "User"],
    ["b", null, "unknown", "ambiguous-parent-scope", null, null],
    ["node", "Root", "resolved", null, expect.any(String), "Node"],
    ["b", null, "unknown", "ambiguous-parent-scope", null, null],
    ["name", null, "unknown", "ambiguous-parent-scope", null, null],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 3,
    model_only_references: 0,
  });
  expect(report.source_coverage.status).toBe("partial");
});

it("keeps synthetic meta-fields model-only despite retained declarations", () => {
  const document = introspection();
  const retained = (name: string) => ({
    name,
    args: [],
    type: { kind: "SCALAR", name: "String", ofType: null },
    isDeprecated: false,
    deprecationReason: null,
  });
  const root = document.__schema.types.find((type) => type.name === "Root")!;
  (root.fields as unknown[]).push(
    retained("__schema"),
    retained("__type"),
    retained("__typename"),
  );
  const user = document.__schema.types.find((type) => type.name === "User")!;
  (user.fields as unknown[]).push(retained("__schema"), retained("__typename"));
  const report = successful(
    document,
    'query Q { __schema { queryType { name } } __type(name: "User") { name } __typename viewer { __schema __typename } }',
  );
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id === null ? null : "retained",
      row.result_type,
    ]),
  ).toEqual([
    ["__schema", "Root", "model-only", "no-schema-source", null, "__Schema!"],
    ["queryType", "__Schema", "resolved", null, "retained", "__Type!"],
    ["name", "__Type", "resolved", null, "retained", "String"],
    ["__type", "Root", "model-only", "no-schema-source", null, "__Type"],
    ["name", "__Type", "resolved", null, "retained", "String"],
    ["__typename", "Root", "model-only", "no-schema-source", null, "String!"],
    ["viewer", "Root", "resolved", null, "retained", "User"],
    ["__schema", "User", "unknown", "unknown-field", null, null],
    ["__typename", "User", "model-only", "no-schema-source", null, "String!"],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 1,
    model_only_references: 4,
  });
});

it("keeps substituted canonical introspection fields model-only when the retained type differs", () => {
  const document = introspection();
  const type = document.__schema.types.find((row) => row.name === "__Type")!;
  const name = (type.fields as Record<string, unknown>[]).find(
    (field) => field.name === "name",
  )!;
  name.type = { kind: "SCALAR", name: "ID", ofType: null };
  const report = successful(
    document,
    'query Q { __type(name: "User") { name kind } }',
  );
  expect(
    report.fields.find((row) => row.field_key === "__Type.name")?.type_ref,
  ).toBe("ID");
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id === null ? null : "retained",
      row.result_type,
    ]),
  ).toEqual([
    ["__type", "Root", "model-only", "no-schema-source", null, "__Type"],
    ["name", "__Type", "model-only", "no-schema-source", null, "String"],
    ["kind", "__Type", "resolved", null, "retained", "__TypeKind!"],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 0,
    model_only_references: 2,
  });
});

it("keeps canonical fields model-only when the retained declaration is an input field", () => {
  const document = introspection();
  const type = document.__schema.types.find((row) => row.name === "__Type")!;
  type.kind = "INPUT_OBJECT";
  type.fields = null;
  type.inputFields = [
    {
      name: "name",
      type: { kind: "SCALAR", name: "String", ofType: null },
      defaultValue: null,
    },
  ];
  const report = successful(
    document,
    'query Q { __type(name: "Query") { name } }',
  );
  expect(
    report.fields.find((row) => row.field_key === "__Type.name"),
  ).toMatchObject({ kind: "input", type_ref: "String" });
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id,
      row.result_type,
    ]),
  ).toEqual([
    ["__type", "Root", "model-only", "no-schema-source", null, "__Type"],
    ["name", "__Type", "model-only", "no-schema-source", null, "String"],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 0,
    model_only_references: 2,
  });
});

it("does not resolve canonical fields when the retained named type is not a GraphQL name", () => {
  const document = introspection();
  const type = document.__schema.types.find((row) => row.name === "__Type")!;
  const kind = (type.fields as Record<string, unknown>[]).find(
    (field) => field.name === "kind",
  )!;
  kind.type = { kind: "SCALAR", name: "__TypeKind!", ofType: null };
  const report = successful(
    document,
    'query Q { __type(name: "Query") { kind } }',
  );
  expect(
    report.fields.find((row) => row.field_key === "__Type.kind"),
  ).toBeUndefined();
  expect(report.diagnostics.map((row) => row.code)).toContain(
    "introspection-field-malformed",
  );
  expect(report.source_coverage.status).toBe("partial");
  expect(
    report.references.map((row) => [
      row.field_name,
      row.parent_type_name,
      row.state,
      row.reason,
      row.schema_field_id,
      row.result_type,
    ]),
  ).toEqual([
    ["__type", "Root", "model-only", "no-schema-source", null, "__Type"],
    ["kind", "__Type", "unknown", "ambiguous-field-declaration", null, null],
  ]);
  expect(report.summary).toMatchObject({
    unknown_references: 1,
    model_only_references: 1,
  });
});

it("refuses JSON without a __schema object and retains partial provenance", () => {
  const result = parse({ data: { viewer: { name: "x" } } });
  if (result.ok) throw new Error("Expected an input refusal");
  expect(result.error._tag).toBe("AnalysisInputError");
  const partial = graphqlContractSchema.parse(result.error.partialObservation);
  expect(partial.format).toBe("graphql-introspection-json");
  expect(partial.diagnostics.map((row) => row.code)).toContain(
    "introspection-schema-unavailable",
  );
  expect(partial.source_coverage.status).toBe("partial");
});
