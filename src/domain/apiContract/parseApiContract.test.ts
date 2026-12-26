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
const parse = (value: unknown, source = artifact, maxFactBytes?: number) => {
  const steps = parseApiContractSteps(value, source, undefined, maxFactBytes);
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
    response_references: 0,
    diagnostics: 0,
  });
  expect(value.source_coverage).toMatchObject({
    status: "complete-within-scope",
    path_entries_examined: 13,
    reference_resolution: "same-document-path-items-and-operation-responses",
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
    response_references: 0,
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

it("bounds expanded identities at the default and retains them with a raised allowance", () => {
  const largePath = `/${"a".repeat(1_100_000)}`;
  const input = document({
    "/retained": { get: {} },
    [largePath]: { get: {} },
  });
  const result = parse(input);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  expect(result.error._tag).toBe("AnalysisResourceConstraintError");
  const projected = projectAnalysisError(result.error);
  expect(projected.retryable).toBe(false);
  expect(projected.details?.refusal).toMatchObject({
    kind: "adjustable_budget",
    control: "max_fact_bytes",
    effective_value: API_CONTRACT_FACT_BYTES,
    unit: "bytes",
  });
  expect(projected.details?.limit).not.toHaveProperty("required_value");
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.operations.map((row) => row.path)).toEqual(["/retained"]);
  expect(partial.source_coverage).toMatchObject({
    status: "partial",
    path_entries_examined: 1,
  });
  const retried = parse(input, artifact, API_CONTRACT_FACT_BYTES * 2);
  if (!retried.ok) throw retried.error;
  expect(retried.value.operations.map((row) => row.path)).toEqual([
    "/retained",
    largePath,
  ]);
  expect(retried.value.source_coverage).toMatchObject({
    status: "complete-within-scope",
    path_entries_examined: 2,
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

it("resolves response alias chains for each endpoint sharing an operation", () => {
  const value = report({
    ...document({
      "/first": { $ref: "#/components/pathItems/Shared" },
      "/second": { $ref: "#/components/pathItems/Shared" },
      "/direct": {
        get: {
          responses: {
            "200": { description: "Inline" },
            default: { $ref: "#/components/responses/Error" },
            "2XX": { $ref: "#/components/responses/OkAlias" },
            "x-note": { $ref: "#/components/responses/Error" },
          },
        },
      },
    }),
    components: {
      pathItems: {
        Shared: {
          get: {
            responses: { "200": { $ref: "#/components/responses/OkAlias" } },
          },
        },
      },
      responses: {
        OkAlias: { $ref: "#/components/responses/Ok" },
        Ok: { description: "All good" },
        Error: { description: "Failed" },
      },
    },
  });
  expect(
    value.response_references?.map(
      ({
        path,
        method,
        status,
        source_pointer,
        target_pointer,
        description,
        state,
      }) => [
        path,
        method,
        status,
        source_pointer,
        target_pointer,
        description,
        state,
      ],
    ),
  ).toEqual([
    [
      "/first",
      "GET",
      "200",
      "/components/pathItems/Shared/get/responses/200/$ref",
      "/components/responses/Ok",
      "All good",
      "resolved",
    ],
    [
      "/second",
      "GET",
      "200",
      "/components/pathItems/Shared/get/responses/200/$ref",
      "/components/responses/Ok",
      "All good",
      "resolved",
    ],
    [
      "/direct",
      "GET",
      "default",
      "/paths/~1direct/get/responses/default/$ref",
      "/components/responses/Error",
      "Failed",
      "resolved",
    ],
    [
      "/direct",
      "GET",
      "2XX",
      "/paths/~1direct/get/responses/2XX/$ref",
      "/components/responses/Ok",
      "All good",
      "resolved",
    ],
  ]);
  expect(value.response_references?.map((row) => row.operation_id)).toEqual([
    value.operations[0]?.operation_id,
    value.operations[1]?.operation_id,
    value.operations[2]?.operation_id,
    value.operations[2]?.operation_id,
  ]);
  expect(value.summary.response_references).toBe(4);
  expect(value.source_coverage.status).toBe("complete-within-scope");
});

it("keeps cyclic, missing, external and invalid response references explicit", () => {
  const value = report({
    ...document({
      "/x": {
        get: {
          responses: {
            "200": { $ref: "#/components/responses/Loop" },
            "201": { $ref: "#/components/responses/Missing" },
            "202": {
              $ref: "https://name:credential@example.test/responses.json#/Ok",
            },
            "203": { $ref: "#/bad~2" },
            "204": { $ref: "#/openapi" },
            "205": { $ref: "#/components/responses/NoDescription" },
            "206": { $ref: 42 },
            "207": { $ref: "#/paths/~1x/get/responses/207" },
          },
        },
      },
    }),
    components: {
      responses: {
        Loop: { $ref: "#/components/responses/LoopAlias" },
        LoopAlias: { $ref: "#/components/responses/Loop" },
        NoDescription: { content: {} },
      },
    },
  });
  expect(
    value.response_references?.map(({ state, reason }) => [state, reason]),
  ).toEqual([
    ["unresolved", "cyclic-reference"],
    ["unresolved", "missing-target"],
    ["unresolved", "external-reference"],
    ["unresolved", "invalid-fragment"],
    ["unresolved", "invalid-target"],
    ["unresolved", "invalid-target"],
    ["malformed", "invalid-target"],
    ["unresolved", "cyclic-reference"],
  ]);
  expect(value.response_references?.[2]).toMatchObject({
    reference: "https://example.test/responses.json#/Ok",
    credential_redacted: true,
  });
  expect(JSON.stringify(value)).not.toContain("name:credential");
  expect(value.summary.response_references).toBe(8);
  expect(value.source_coverage.status).toBe("partial");
});

it.each([
  ["3.0.4", "unresolved"],
  ["3.1.1", "unresolved"],
  ["3.2.0", "resolved"],
])("applies the OpenAPI %s response description rule", (openapi, state) => {
  const value = report({
    ...document(
      {
        "/omitted": {
          get: {
            responses: { "200": { $ref: "#/components/responses/Omitted" } },
          },
        },
        "/malformed": {
          get: {
            responses: { "200": { $ref: "#/components/responses/Malformed" } },
          },
        },
      },
      openapi,
    ),
    components: {
      responses: {
        Omitted: { summary: "Created", content: {} },
        Malformed: { description: 7 },
      },
    },
  });
  const [omitted, malformed] = value.response_references ?? [];
  expect(omitted).toMatchObject({ path: "/omitted", state });
  expect(omitted).not.toHaveProperty("description");
  expect(omitted?.target_pointer).toBe(
    state === "resolved" ? "/components/responses/Omitted" : undefined,
  );
  expect(malformed).toMatchObject({
    path: "/malformed",
    state: "unresolved",
    reason: "invalid-target",
  });
});

it("diagnoses malformed response containers without losing usable references", () => {
  const value = report({
    ...document({
      "/bad": { get: { responses: [] } },
      "/mixed": {
        get: {
          responses: {
            "200": null,
            banana: { $ref: "#/components/responses/Ok" },
            "404": { $ref: "#/components/responses/Ok" },
          },
        },
      },
    }),
    components: { responses: { Ok: { description: "All good" } } },
  });
  expect(
    value.diagnostics.map(({ code, source_pointer }) => [code, source_pointer]),
  ).toEqual([
    ["invalid-operation-responses", "/paths/~1bad/get/responses"],
    ["invalid-operation-responses", "/paths/~1mixed/get/responses/200"],
    ["invalid-operation-responses", "/paths/~1mixed/get/responses/banana"],
  ]);
  expect(
    value.response_references?.map(({ status, state }) => [status, state]),
  ).toEqual([
    ["404", "resolved"],
    ["banana", "resolved"],
  ]);
  expect(value.source_coverage.status).toBe("partial");
});

it("diagnoses an inline response with an invalid status without inventorying it", () => {
  const value = report(
    document({
      "/x": {
        get: {
          responses: {
            "200": { description: "ok" },
            banana: { description: "ok" },
          },
        },
      },
    }),
  );
  expect(
    value.diagnostics.map(({ code, source_pointer }) => [code, source_pointer]),
  ).toEqual([
    ["invalid-operation-responses", "/paths/~1x/get/responses/banana"],
  ]);
  expect(value.response_references).toEqual([]);
  expect(value.source_coverage.status).toBe("partial");
});

it("diagnoses a shadowed shared operation's responses", () => {
  const value = report({
    ...document({
      "/first": {
        $ref: "#/components/pathItems/Container",
        get: { responses: { "200": { description: "Inline" } } },
      },
      "/second": {
        $ref: "#/components/pathItems/Entry",
        get: { responses: { "200": { description: "Inline" } } },
      },
    }),
    components: {
      pathItems: {
        Container: { get: { responses: [] } },
        Entry: { get: { responses: { banana: { description: "ok" } } } },
      },
    },
  });
  expect(
    value.diagnostics.map(({ code, source_pointer }) => [code, source_pointer]),
  ).toEqual([
    [
      "invalid-operation-responses",
      "/components/pathItems/Container/get/responses",
    ],
    [
      "invalid-operation-responses",
      "/components/pathItems/Entry/get/responses/banana",
    ],
  ]);
  expect(value.response_references).toEqual([]);
  expect(value.source_coverage.status).toBe("partial");
});

it("charges a shadowed shared operation's response checks once", () => {
  const paths = Object.fromEntries(
    Array.from({ length: 120 }, (_, index) => [
      `/endpoint-${index}`,
      {
        $ref: "#/components/pathItems/Shared",
        get: { responses: { "200": { description: "Inline" } } },
      },
    ]),
  );
  const responses = Object.fromEntries(
    Array.from({ length: 500 }, (_, index) => [
      `s${index}`,
      { description: "ok" },
    ]),
  );
  const value = report({
    ...document(paths),
    components: { pathItems: { Shared: { get: { responses } } } },
  });
  expect(value.operations).toHaveLength(120);
  expect(value.diagnostics).toHaveLength(500);
  expect(value.response_references).toEqual([]);
});

it("bounds an expanded inline response key before retaining its pointer", () => {
  const result = parse(
    document({
      "/x": {
        get: {
          responses: { ["/".repeat(2_000_000)]: { description: "ok" } },
        },
      },
    }),
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.operations.map((row) => row.path)).toEqual(["/x"]);
  expect(partial.diagnostics).toEqual([]);
  expect(partial.source_coverage.status).toBe("partial");
});

it("bounds a resolved response description before retaining it", () => {
  const result = parse({
    ...document({
      "/x": {
        get: { responses: { "200": { $ref: "#/components/responses/Big" } } },
      },
    }),
    components: { responses: { Big: { description: "d".repeat(3_000_000) } } },
  });
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected a retained-facts refusal");
  const partial = apiContractSchema.parse(result.error.partialObservation);
  expect(partial.operations.map((row) => row.path)).toEqual(["/x"]);
  expect(partial.response_references).toEqual([]);
  expect(partial.source_coverage.status).toBe("partial");
});
