import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  API_CONTRACT_FACT_BYTES,
  apiContractSchema,
  type ApiContractArtifact,
} from "./apiContract.js";
import { parseApiContractSteps } from "./parseApiContract.js";
import { projectAnalysisError } from "../analysisErrorProjection.js";
import { AnalysisCancelledError } from "../analysisErrorCore.js";

const artifact: ApiContractArtifact = {
  path: "/contract.json",
  sha256: "a".repeat(64),
  bytes: 1,
};
const document = (paths: unknown, openapi = "3.0.4") => ({
  openapi,
  info: { title: "Owned API", version: "1" },
  paths,
});
const parse = (value: unknown, source = artifact) => {
  const steps = parseApiContractSteps(value, source);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
};
const report = (value: unknown, source = artifact) => {
  const result = parse(value, source);
  if (!result.ok) throw result.error;
  return apiContractSchema.parse(result.value);
};

it("reads a real published Petstore document without embedding its schemas", () => {
  const bytes = readFileSync(
    new URL(
      "../../../tests/fixtures/openapi/petstore.json.txt",
      import.meta.url,
    ),
  );
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  expect(sha256).toBe(
    "00441c05add60f28da55eb4563d3fb6bbda364ba8eb7b381e2e2c98613005c82",
  );
  const value = report(JSON.parse(bytes.toString("utf8")), {
    ...artifact,
    sha256,
    bytes: bytes.length,
  });
  expect(value.openapi).toBe("3.0.4");
  expect(value.info).toEqual({
    title: "Swagger Petstore - OpenAPI 3.0",
    version: "1.0.27",
  });
  expect(value.summary).toEqual({
    operation_slots: 19,
    declared: 19,
    unknown: 0,
    unresolved_path_items: 0,
    parameter_references: 0,
    diagnostics: 0,
  });
  expect(value.source_coverage).toMatchObject({
    status: "complete-within-scope",
    path_entries_examined: 13,
    reference_resolution: "same-document-path-items-and-operation-parameters",
    schema_validation: "not-performed",
  });
  expect(
    value.operations.find((row) => row.declared_id === "getPetById"),
  ).toMatchObject({
    method: "GET",
    path: "/pet/{petId}",
    source_pointer: "/paths/~1pet~1{petId}/get",
    state: "declared",
  });
  expect(value).not.toHaveProperty("components");
  expect(value).not.toHaveProperty("servers");
});

it.each(["3.0.4", "3.1.2", "3.2.1"])(
  "accepts the explicit %s minor family",
  (version) => {
    expect(
      report(document({ "/x": { get: {} } }, version)).summary.declared,
    ).toBe(1);
  },
);

it.each(["2.0", "3.3.0", "3.2", "3.01.0", "3.0.01", "3.2.0-beta.1"])(
  "refuses an unsupported version %s explicitly",
  (version) => {
    const value = parse(document({}, version));
    expect(value.ok).toBe(false);
    if (!value.ok)
      expect(value.error).toMatchObject({
        _tag: "AnalysisTargetFailureError",
        failure: { kind: "unsupported", format: "openapi" },
      });
  },
);

it.each([null, [], {}, { openapi: 3 }])(
  "rejects a malformed root %#",
  (value) => {
    const parsed = parse(value);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error._tag).toBe("AnalysisInputError");
  },
);

it("keeps source-scoped identities separate from exact method/path keys and declared IDs", () => {
  const input = document({
    "/a/~b": { get: { operationId: "same" } },
    "/b": { get: { operationId: "same" } },
  });
  const first = report(input);
  const copied = report(input, { ...artifact, path: "/copy.json" });
  const revised = report(input, { ...artifact, sha256: "b".repeat(64) });
  expect(first.operations[0]?.source_pointer).toBe("/paths/~1a~1~0b/get");
  expect(copied.operations).toEqual(first.operations);
  expect(revised.operations.map((row) => row.operation_key)).toEqual(
    first.operations.map((row) => row.operation_key),
  );
  expect(revised.operations[0]?.operation_id).not.toBe(
    first.operations[0]?.operation_id,
  );
  expect(new Set(first.operations.map((row) => row.operation_id)).size).toBe(2);
  expect(first.operations.every((row) => row.declared_id === "same")).toBe(
    true,
  );
});

it("preserves cyclic, sibling-file and remote Path Items with their reasons", () => {
  const input = document({
    "/inline": { $ref: "#/paths/~1inline", get: { operationId: "inline" } },
    "/local": { $ref: "./sibling.json#/paths/~1other" },
    "/remote": { $ref: "http://127.0.0.1:9/reference.json" },
  });
  const value = report(input);
  expect(value.path_item_references.map((row) => row.reference)).toEqual([
    "#/paths/~1inline",
    "./sibling.json#/paths/~1other",
    "http://127.0.0.1:9/reference.json",
  ]);
  expect(value.path_item_references.map((row) => row.reason)).toEqual([
    "cyclic-reference",
    "external-reference",
    "external-reference",
  ]);
  expect(value.operations).toHaveLength(1);
  expect(value.operations[0]).toMatchObject({
    state: "unknown",
    reason: "unresolved-path-item-reference",
  });
  expect(value.source_coverage.status).toBe("partial");
  expect(value.summary).toMatchObject({
    declared: 0,
    unknown: 1,
    unresolved_path_items: 3,
  });
});

it("keeps a distinct endpoint identity for each alias of an escaped shared Path Item", () => {
  const value = report({
    ...document({
      "/first": {
        $ref: "#/components/pathItems/Chain",
        post: { operationId: "local" },
      },
      "/second": { $ref: "#/components/pathItems/a~1b~0%20c" },
    }),
    components: {
      pathItems: {
        Chain: { $ref: "#/components/pathItems/a~1b~0%20c" },
        "a/b~ c": { get: { operationId: "shared" } },
      },
    },
  });
  expect(
    value.operations.map(({ method, path, source_pointer }) => [
      method,
      path,
      source_pointer,
    ]),
  ).toEqual([
    ["POST", "/first", "/paths/~1first/post"],
    ["GET", "/first", "/components/pathItems/a~1b~0 c/get"],
    ["GET", "/second", "/components/pathItems/a~1b~0 c/get"],
  ]);
  expect(new Set(value.operations.map((row) => row.operation_id)).size).toBe(3);
  expect(value.path_item_references).toMatchObject([
    { state: "resolved", target_pointer: "/components/pathItems/Chain" },
    { state: "resolved", target_pointer: "/components/pathItems/a~1b~0 c" },
  ]);
  expect(value.summary).toMatchObject({
    declared: 3,
    unresolved_path_items: 0,
  });
  expect(value.source_coverage.status).toBe("complete-within-scope");
});

it("distinguishes bad fragments, missing targets, conflicts and non-object targets", () => {
  const value = report({
    ...document({
      "/bad-escape": { $ref: "#/bad~2" },
      "/bad-percent": { $ref: "#/%FF" },
      "/missing": { $ref: "#/components/__proto__" },
      "/scalar": { $ref: "#/openapi" },
      "/overlap": { $ref: "#/components/pathItems/Shared", get: {} },
    }),
    components: { pathItems: { Shared: { get: {}, post: {} } } },
  });
  expect(value.path_item_references.map((row) => row.reason)).toEqual([
    "invalid-fragment",
    "invalid-fragment",
    "missing-target",
    "invalid-target",
    "conflicting-fields",
  ]);
  expect(value.operations).toMatchObject([
    {
      path: "/overlap",
      method: "GET",
      state: "unknown",
      reason: "unresolved-path-item-reference",
      source_pointer: "/paths/~1overlap/get",
    },
    {
      path: "/overlap",
      method: "POST",
      state: "unknown",
      reason: "unresolved-path-item-reference",
      source_pointer: "/components/pathItems/Shared/post",
    },
  ]);
});

it("locates a malformed shared Path Item reference once", () => {
  const value = report({
    ...document({
      "/first": { $ref: "#/components/pathItems/Shared" },
      "/second": { $ref: "#/components/pathItems/Shared" },
    }),
    components: { pathItems: { Shared: { $ref: 42 } } },
  });
  expect(value.path_item_references.map((row) => row.reason)).toEqual([
    "invalid-target",
    "invalid-target",
  ]);
  expect(value.diagnostics).toMatchObject([
    {
      code: "invalid-path-reference",
      source_pointer: "/components/pathItems/Shared/$ref",
    },
  ]);
});

it("preserves operations and declaration pointers when a local chain cannot finish", () => {
  const value = report({
    ...document({ "/alias": { $ref: "#/components/pathItems/Shared" } }),
    components: {
      pathItems: { Shared: { get: {}, $ref: "./other.json" } },
    },
  });
  expect(value.path_item_references).toMatchObject([
    { state: "unresolved", reason: "external-reference" },
  ]);
  expect(value.operations).toMatchObject([
    {
      path: "/alias",
      method: "GET",
      state: "unknown",
      reason: "unresolved-path-item-reference",
      source_pointer: "/components/pathItems/Shared/get",
    },
  ]);
});

it("reports one declaration diagnostic when two paths share a malformed operation", () => {
  const value = report({
    ...document({
      "/first": { $ref: "#/components/pathItems/Shared" },
      "/second": { $ref: "#/components/pathItems/Shared" },
    }),
    components: { pathItems: { Shared: { get: null } } },
  });
  expect(value.operations).toHaveLength(2);
  expect(value.diagnostics).toMatchObject([
    {
      code: "invalid-operation",
      source_pointer: "/components/pathItems/Shared/get",
    },
  ]);
});

it("diagnoses a malformed reference in a conflicting Path Item", () => {
  const value = report({
    ...document({
      "/alias": { $ref: "#/components/pathItems/Shared", get: {} },
    }),
    components: { pathItems: { Shared: { get: {}, $ref: 42 } } },
  });
  expect(value.path_item_references).toMatchObject([
    { state: "unresolved", reason: "conflicting-fields" },
  ]);
  expect(value.diagnostics).toMatchObject([
    {
      code: "invalid-path-reference",
      source_pointer: "/components/pathItems/Shared/$ref",
    },
  ]);
});

it("diagnoses both malformed shared methods even when inline rows take precedence", () => {
  const value = report({
    ...document({
      "/alias": { $ref: "#/components/pathItems/Shared", get: {}, post: {} },
    }),
    components: {
      pathItems: { Shared: { get: null, post: { operationId: 42 } } },
    },
  });
  expect(value.path_item_references).toMatchObject([
    { state: "unresolved", reason: "conflicting-fields" },
  ]);
  expect(value.operations.map(({ source_pointer }) => source_pointer)).toEqual([
    "/paths/~1alias/get",
    "/paths/~1alias/post",
  ]);
  expect(value.diagnostics).toMatchObject([
    {
      code: "invalid-operation",
      source_pointer: "/components/pathItems/Shared/get",
    },
    {
      code: "invalid-operation-id",
      source_pointer: "/components/pathItems/Shared/post/operationId",
    },
  ]);
});

it("charges storage once for one malformed declaration reached by many paths", () => {
  // A shared long pointer makes duplicate diagnostic charges observable while
  // the reference traversal, reference rows and operations fit the allowance.
  const key = "s".repeat(4000);
  const reference = `#/components/pathItems/${key}`;
  const paths = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `/endpoint-${index}`,
        { $ref: reference },
      ]),
    );
  const components = { pathItems: { [key]: { get: null } } };
  const value = report({ ...document(paths(130)), components });
  expect(value.source_coverage.path_entries_examined).toBe(130);
  expect(value.operations).toHaveLength(130);
  expect(value.diagnostics).toHaveLength(1);
  const exhausted = parse({ ...document(paths(160)), components });
  expect(exhausted.ok).toBe(false);
});

it("keeps usable siblings, malformed slots and missing values distinct", () => {
  const input = document({
    "/ok": { get: { operationId: "" }, post: { operationId: 0 } },
    "/broken": { get: null },
    "/bad-ref": { $ref: false, get: {} },
    "/bad-item": 0,
    invalid: { get: {} },
    "x-doc": { get: {} },
  });
  const value = report(input);
  expect(value.summary).toEqual({
    operation_slots: 4,
    declared: 2,
    unknown: 2,
    unresolved_path_items: 1,
    parameter_references: 0,
    diagnostics: 5,
  });
  expect(value.operations[0]?.declared_id).toBe("");
  expect(value.operations[1]).toMatchObject({
    declared_id: null,
    state: "declared",
  });
  expect(value.operations[2]).toMatchObject({
    state: "unknown",
    reason: "malformed-operation",
  });
  expect(value.path_item_references[0]).toMatchObject({
    state: "malformed",
    reference: null,
  });
  expect(value.source_coverage.status).toBe("partial");
  expect(value.diagnostics.map((row) => row.code)).toEqual([
    "invalid-operation-id",
    "invalid-operation",
    "invalid-path-reference",
    "invalid-path-item",
    "invalid-path-key",
  ]);
});

it("excludes structured transport userinfo while preserving ordinary reference text", () => {
  const value = report(
    document({
      "/absolute": {
        $ref: "https://name:credential@example.test/schema.json?token=caller-text#part",
      },
      "/relative": {
        $ref: "//name:credential@example.test/schema.json?ordinary=kept",
      },
      "/file": { $ref: "./ordinary@name.json#/components/schemas/password" },
    }),
  );
  expect(
    value.path_item_references.map(({ reference, credential_redacted }) => ({
      reference,
      credential_redacted,
    })),
  ).toEqual([
    {
      reference: "https://example.test/schema.json?token=caller-text#part",
      credential_redacted: true,
    },
    {
      reference: "//example.test/schema.json?ordinary=kept",
      credential_redacted: true,
    },
    {
      reference: "./ordinary@name.json#/components/schemas/password",
      credential_redacted: false,
    },
  ]);
  expect(JSON.stringify(value)).not.toContain("name:credential");
});

it("keeps an ambiguous credential spelling unknown without normalizing its reference identity", () => {
  const value = report(
    document({
      "/ambiguous": {
        $ref: "https:\\\\name:credential@example.test/schema.json",
      },
    }),
  );
  expect(value.path_item_references[0]).toMatchObject({
    reference: null,
    credential_redacted: true,
    state: "unresolved",
  });
  expect(value.source_coverage.status).toBe("partial");
});

it("reports absent and malformed paths without calling them a complete empty API", () => {
  const value = document(undefined);
  delete (value as { paths?: unknown }).paths;
  expect(report(value).source_coverage).toMatchObject({
    status: "partial",
    paths_state: "absent",
  });
  expect(
    report({ ...value, openapi: "3.1.2", webhooks: { name: { post: {} } } })
      .source_coverage,
  ).toMatchObject({
    status: "complete-within-scope",
    paths_state: "absent",
    scope: "path-operations",
  });
  expect(report(document(null)).source_coverage).toMatchObject({
    status: "partial",
    paths_state: "malformed",
  });
});

it("handles 3.2 QUERY and case-sensitive additional methods, diagnosing invalid fixed-method duplicates", () => {
  const value = report(
    document(
      {
        "/x": {
          query: {},
          post: {},
          additionalOperations: {
            COPY: {},
            post: {},
            POST: {},
            "bad method": {},
          },
        },
      },
      "3.2.1",
    ),
  );
  expect(value.operations.map((row) => row.method)).toEqual([
    "QUERY",
    "POST",
    "COPY",
    "post",
  ]);
  expect(value.operations[2]?.source_pointer).toBe(
    "/paths/~1x/additionalOperations/COPY",
  );
  expect(value.diagnostics.map((row) => row.code)).toEqual([
    "invalid-additional-method",
    "invalid-additional-method",
  ]);
  expect(value.source_coverage.status).toBe("partial");
  const older = report(
    document(
      { "/x": { query: {}, additionalOperations: { COPY: {} }, GET: {} } },
      "3.1.2",
    ),
  );
  expect(older.operations).toEqual([]);
  expect(older.diagnostics.map((row) => row.code)).toEqual(
    Array(3).fill("unknown-path-item-field"),
  );
});

it("bounds expanded identities and source pointers before building a giant row", () => {
  const result = parse(
    document({
      "/retained": { get: {} },
      [`/${"a".repeat(1_100_000)}`]: { get: {} },
    }),
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  expect(result.error._tag).toBe("AnalysisResourceConstraintError");
  const projected = projectAnalysisError(result.error);
  expect(projected.retryable).toBe(false);
  expect(projected.details?.refusal).toMatchObject({
    kind: "fixed_ceiling",
    allowance: "The API contract retained-facts allowance",
    limit: API_CONTRACT_FACT_BYTES,
    unit: "bytes",
  });
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.operations.map((row) => row.path)).toEqual(["/retained"]);
  expect(partial.source_coverage).toMatchObject({
    status: "partial",
    path_entries_examined: 1,
  });
});

it("keeps the invalid-info diagnostic when the paths diagnostic exhausts the allowance", () => {
  const retainedBeforePaths =
    "3.0.4".length * 12 +
    4096 +
    artifact.path.length * 12 +
    1024 +
    "/info".length * 12;
  const title = "t".repeat(
    Math.floor((API_CONTRACT_FACT_BYTES - retainedBeforePaths) / 12),
  );
  const result = parse({ openapi: "3.0.4", info: { title } });
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.diagnostics.map(({ code }) => code)).toEqual(["invalid-info"]);
  expect(partial.info).toEqual({ title, version: null });
  expect(partial.source_coverage.path_entries_examined).toBe(0);
});

it("retains an interpreted path when cancellation interrupts traversal", () => {
  const input = document({
    "/first": { get: { operationId: "first" } },
    "/second": { get: { operationId: "second" } },
  });
  const steps = parseApiContractSteps(input, artifact);
  for (let checkpoint = 0; checkpoint < 3; checkpoint++)
    expect(steps.next().done).toBe(false);
  const cancellation = new AnalysisCancelledError("inspect_api_contract");
  const stopped = steps.throw(cancellation);
  if (!stopped.done || stopped.value.ok)
    throw new Error("Expected cancellation");
  expect(stopped.value.error).toBe(cancellation);
  const partial = apiContractSchema.parse(cancellation.partialObservation);
  const complete = report(input);
  expect(partial.operations).toEqual(complete.operations.slice(0, 1));
  expect(partial.summary.operation_slots).toBe(1);
  expect(partial.source_coverage).toMatchObject({
    status: "partial",
    path_entries_examined: 1,
  });
  expect(complete.source_coverage.status).toBe("complete-within-scope");
});

it("does not count a partially traversed Path Item as examined on cancellation", () => {
  const input = document({
    "/first": { get: {} },
    "/second": {
      post: {},
      ...Object.fromEntries(
        Array.from({ length: 128 }, (_, index) => [`x-${index}`, "metadata"]),
      ),
    },
  });
  const complete = report(input);
  expect(complete.source_coverage.path_entries_examined).toBe(2);
  let reachedCompletion = false;
  let observedMidPathCancellation = false;
  let observedCompletedFirstPath = false;
  for (let checkpoint = 1; checkpoint <= 256; checkpoint++) {
    const steps = parseApiContractSteps(input, artifact);
    let done = false;
    for (let advance = 0; advance < checkpoint; advance++) {
      const next = steps.next();
      if (next.done) {
        expect(next.value).toEqual({ ok: true, value: complete });
        done = true;
        break;
      }
    }
    if (done) {
      reachedCompletion = true;
      break;
    }
    const reason = { stage: "path-traversal", checkpoint };
    const cancellation = new AnalysisCancelledError("inspect_api_contract", {
      cause: reason,
    });
    const stopped = steps.throw(cancellation);
    if (!stopped.done || stopped.value.ok)
      throw new Error("Expected cancellation");
    expect(stopped.value.error).toBe(cancellation);
    expect(stopped.value.error.cause).toBe(reason);
    if (cancellation.partialObservation === undefined) continue;
    const partial = apiContractSchema.parse(cancellation.partialObservation);
    expect(partial.artifact).toEqual(complete.artifact);
    expect(partial.contract_id).toBe(complete.contract_id);
    expect(partial.info).toEqual(complete.info);
    expect(partial.operations).toEqual(
      complete.operations.slice(0, partial.operations.length),
    );
    expect(partial.summary.operation_slots).toBe(partial.operations.length);
    expect(partial.source_coverage.status).toBe("partial");
    // Every actual yield precedes completion of the second (last) Path Item.
    expect(partial.source_coverage.path_entries_examined).toBeLessThan(2);
    expect(partial.source_coverage.path_entries_examined).toBeLessThanOrEqual(
      partial.operations.length,
    );
    if (partial.source_coverage.path_entries_examined === 1) {
      if (partial.operations.length === 1) observedCompletedFirstPath = true;
      if (partial.operations.length === 2) observedMidPathCancellation = true;
    }
  }
  expect(reachedCompletion).toBe(true);
  expect(observedCompletedFirstPath).toBe(true);
  expect(observedMidPathCancellation).toBe(true);
});

it("retains the operation and exact source of parameter references shared by multiple endpoints", () => {
  const shared = "#/components/pathItems/shared";
  const key = "p/~ k";
  const final = "/components/parameters/p~1~0 k";
  const value = report({
    ...document(
      {
        "/a": { $ref: shared },
        "/b": { $ref: shared },
      },
      "3.2.0",
    ),
    components: {
      parameters: {
        alias: { $ref: "#/components/parameters/p~1~0%20k" },
        [key]: { name: "", in: "querystring", content: {} },
      },
      pathItems: {
        shared: {
          parameters: [{ $ref: "#/missing" }],
          additionalOperations: {
            REPORT: {
              parameters: [
                { name: "inline", in: "cookie" },
                {
                  $ref: "#/components/parameters/alias",
                  name: "ignored sibling",
                  in: "query",
                },
              ],
              responses: { "200": { $ref: "#/missing" } },
            },
          },
        },
      },
    },
  });
  expect(value.summary.parameter_references).toBe(2);
  expect(value.parameter_references).toEqual(
    value.operations.map((operation) => ({
      operation_id: operation.operation_id,
      path: operation.path,
      method: "REPORT",
      source_pointer:
        "/components/pathItems/shared/additionalOperations/REPORT/parameters/1/$ref",
      reference: "#/components/parameters/alias",
      credential_redacted: false,
      state: "resolved",
      target_pointer: final,
      name: "",
      in: "querystring",
    })),
  );
  expect(value.source_coverage.status).toBe("complete-within-scope");
});

it("preserves failed reference reasons without fabricating Parameter facts", () => {
  const refs = [
    "#/%ZZ",
    "#/components/constructor",
    "#/openapi",
    "#/a",
    "#/nested",
    "#/next",
    "#/self",
    "https://name:password@example.test/spec?token=text",
    false,
  ];
  const value = report({
    ...document({
      "/x": {
        get: { operationId: false, parameters: refs.map(($ref) => ({ $ref })) },
      },
    }),
    a: { name: "q", in: "querystring" },
    nested: { $ref: 5 },
    next: { $ref: "./missing.json" },
    self: { $ref: "#/self" },
  });
  const rows = value.parameter_references ?? [];
  expect(rows.map(({ reason }) => reason)).toEqual([
    "invalid-fragment",
    "missing-target",
    "invalid-target",
    "invalid-target",
    "invalid-target",
    "non-fragment-reference",
    "cyclic-reference",
    "non-fragment-reference",
    "invalid-target",
  ]);
  expect(rows.map(({ state }) => state)).toEqual([
    ...Array(8).fill("unresolved"),
    "malformed",
  ]);
  expect(
    rows.every(
      (row) => !("name" in row || "in" in row || "target_pointer" in row),
    ),
  ).toBe(true);
  expect(rows[7]).toMatchObject({
    reference: "https://example.test/spec?token=text",
    credential_redacted: true,
  });
  expect(rows[8]).toMatchObject({
    reference: null,
    credential_redacted: false,
  });
  expect(value.source_coverage.status).toBe("partial");
});

it("diagnoses a malformed operation parameters list or entry while retaining valid siblings", () => {
  const value = report(
    document({
      "/x": {
        get: { parameters: { $ref: "#/x" } },
        post: {
          parameters: [
            null,
            ["bad"],
            { name: "filter", in: "query" },
            { $ref: "#/paths/~1x/post/parameters/2" },
          ],
        },
      },
    }),
  );
  expect(
    value.diagnostics.map(({ code, source_pointer }) => [code, source_pointer]),
  ).toEqual([
    ["invalid-operation-parameters", "/paths/~1x/get/parameters"],
    ["invalid-operation-parameters", "/paths/~1x/post/parameters/0"],
    ["invalid-operation-parameters", "/paths/~1x/post/parameters/1"],
  ]);
  expect(value.parameter_references).toMatchObject([
    { state: "resolved", name: "filter", in: "query" },
  ]);
  expect(value.source_coverage.status).toBe("partial");
});

it("returns admitted references when repeated Parameter declarations exhaust the shared allowance", () => {
  const ref = { $ref: "#/p" };
  const result = parse({
    ...document({ "/x": { get: { parameters: [ref, ref, ref] } } }),
    p: { name: "n".repeat(1_000_000), in: "header" },
  });
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  expect(result.error._tag).toBe("AnalysisResourceConstraintError");
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.summary.parameter_references).toBe(2);
  expect(partial.parameter_references).toHaveLength(2);
  expect(partial.source_coverage).toMatchObject({
    status: "partial",
    path_entries_examined: 0,
  });
});

it("yields within one operation's parameter array and retains exactly the examined prefix on cancellation", () => {
  const parameters = Array.from({ length: 4096 }, () => ({
    name: "inline",
    in: "query",
  }));
  const input = {
    ...document({
      "/x": {
        get: { parameters: [{ $ref: "#/p" }, ...parameters, { $ref: "#/p" }] },
      },
    }),
    p: { name: "q", in: "query" },
  };
  for (let checkpoint = 1; ; checkpoint++) {
    const steps = parseApiContractSteps(input, artifact);
    for (let index = 0; index < checkpoint; index++) {
      if (steps.next().done)
        throw new Error(
          "Traversal completed without an in-array cancellation point",
        );
    }
    const cancellation = new AnalysisCancelledError("inspect_api_contract");
    const stopped = steps.throw(cancellation);
    if (!stopped.done || stopped.value.ok)
      throw new Error("Expected cancellation");
    expect(stopped.value.error).toBe(cancellation);
    if (cancellation.partialObservation === undefined) continue;
    const partial = apiContractSchema.parse(cancellation.partialObservation);
    if (partial.summary.parameter_references !== 1) continue;
    expect(partial.parameter_references).toMatchObject([
      { source_pointer: "/paths/~1x/get/parameters/0/$ref" },
    ]);
    expect(partial.source_coverage).toMatchObject({
      status: "partial",
      path_entries_examined: 0,
    });
    break;
  }
});

it("checks URI fragment spelling before decoding JSON pointer keys", () => {
  const references = ["#/a b", "#/a#b", "#/a%20b", "#/a%23b", "#/a%0Ab"];
  const value = report({
    ...document({
      "/x": { get: { parameters: references.map(($ref) => ({ $ref })) } },
      "/alias": { $ref: "#/a b" },
    }),
    "a b": { name: "space", in: "query" },
    "a#b": { name: "hash", in: "query" },
    "a\nb": { name: "newline", in: "query" },
  });
  expect(
    value.parameter_references?.map((row) => row.name ?? row.reason),
  ).toEqual([
    "invalid-fragment",
    "invalid-fragment",
    "space",
    "hash",
    "newline",
  ]);
  expect(value.path_item_references[0]?.reason).toBe("invalid-fragment");
});

it("leaves a non-fragment reference unattempted even when its URI matches a 3.2 document's $self", () => {
  const self = "https://example.test/spec";
  const value = report({
    ...document(
      { "/x": { get: { parameters: [{ $ref: self + "#/p" }] } } },
      "3.2.0",
    ),
    $self: self,
    p: { name: "q", in: "query" },
  });
  expect(value.parameter_references).toMatchObject([
    {
      reference: self + "#/p",
      state: "unresolved",
      reason: "non-fragment-reference",
    },
  ]);
  expect(value.source_coverage.status).toBe("partial");
});

it("examines an inline-heavy shared array once and binds its retained refs to every endpoint", () => {
  const parameters: unknown[] = Array.from({ length: 8192 }, () => ({
    name: "inline",
    in: "query",
  }));
  let visits = 0;
  // Count visits to one real array slot independent of elapsed time and yield cadence.
  Object.defineProperty(parameters, 1000, {
    get() {
      visits++;
      return { name: "watched", in: "header" };
    },
  });
  parameters.push({ $ref: "#/p" }, null);
  const paths = Object.fromEntries(
    Array.from({ length: 128 }, (_, index) => [
      "/alias" + index,
      { $ref: "#/shared" },
    ]),
  );
  const value = report({
    ...document(paths),
    shared: { get: { parameters } },
    p: { name: "q", in: "query" },
  });
  expect(visits).toBe(1);
  expect(value.summary.parameter_references).toBe(128);
  expect(
    value.parameter_references?.map((row) => [row.operation_id, row.path]),
  ).toEqual(
    value.operations.map((operation) => [
      operation.operation_id,
      operation.path,
    ]),
  );
  expect(value.diagnostics).toHaveLength(1);
});
