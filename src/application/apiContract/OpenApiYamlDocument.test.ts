import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ArtifactResourceScope } from "../../resources/ArtifactResourceScope.js";
import { apiContractSchema } from "../../domain/apiContract/apiContract.js";
import { API_CONTRACT_ALIAS_EXPANSIONS_BUDGET } from "../../domain/apiContract/apiContractQuery.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { inspectApiContractEvidence } from "./ApiContractService.js";
import { decodeOpenApiYaml } from "./OpenApiYamlDocument.js";

const jsonFixture = new URL(
  "../../../tests/fixtures/openapi/petstore.json.txt",
  import.meta.url,
);
const yamlFixture = new URL(
  "../../../tests/fixtures/openapi/petstore.yaml.txt",
  import.meta.url,
);

const importText = async (name: string, text: string, format: string) => {
  const root = await createTestTempDirectory("rea-api-contract-yaml-");
  const path = join(root, name);
  await writeFile(path, text);
  return inspectApiContractEvidence(
    format === "openapi-yaml"
      ? { path, format: "openapi-yaml", detail: "complete" }
      : { path, detail: "complete" },
    new ArtifactResourceScope(),
  );
};

const contractOf = (result: Awaited<ReturnType<typeof importText>>) => {
  if (!result.ok) throw result.error;
  return apiContractSchema.parse(result.value.normalized_result);
};

const yamlText = (paths: readonly string[]) =>
  [
    "openapi: 3.0.4",
    "info:",
    "  title: Owned API",
    '  version: "1"',
    "paths:",
    ...paths.map((path) => `  ${path}: {get: {operationId: op}}`),
  ].join("\n");

it("inventories the same declarations from the published YAML and JSON contracts", async () => {
  const [jsonBytes, yamlBytes] = await Promise.all([
    readFile(jsonFixture),
    readFile(yamlFixture),
  ]);
  const json = await importText(
    "contract.json",
    jsonBytes.toString(),
    "openapi-json",
  );
  const yaml = await importText(
    "contract.yaml",
    yamlBytes.toString(),
    "openapi-yaml",
  );
  const fromJson = contractOf(json);
  const fromYaml = contractOf(yaml);

  expect(fromJson.format).toBe("openapi-json");
  expect(fromYaml.format).toBe("openapi-yaml");
  expect(fromYaml.artifact).toEqual({
    path: fromYaml.artifact.path,
    bytes: yamlBytes.length,
    sha256: createHash("sha256").update(yamlBytes).digest("hex"),
  });
  // Format identity is recorded; every declaration the source makes is not.
  // Operation identity is source-digest-scoped, so it may differ.
  const declarations = (contract: typeof fromYaml) =>
    contract.operations.map(({ operation_id: _id, ...rest }) => rest);
  expect(declarations(fromYaml)).toEqual(declarations(fromJson));
  expect(fromYaml.path_item_references).toEqual(fromJson.path_item_references);
  expect(fromYaml.diagnostics).toEqual(fromJson.diagnostics);
  expect(fromYaml.info).toEqual(fromJson.info);
  expect(fromYaml.openapi).toBe(fromJson.openapi);
  expect(fromYaml.summary).toEqual(fromJson.summary);
  expect(fromYaml.summary.declared).toBe(19);
  expect(fromYaml.source_coverage).toEqual({
    ...fromJson.source_coverage,
    duplicate_json_members: "rejected",
  });
  expect(json.ok && json.value.evidence_id).not.toBe(
    yaml.ok && yaml.value.evidence_id,
  );
});

it("records YAML anchors, aliases, tags and comments without changing the facts", async () => {
  const text = [
    "# Anchors and comments are presentation, not declarations.",
    "openapi: 3.0.4",
    "info:",
    '  title: !!str "Owned API"',
    '  version: "1"',
    "shared: &responses",
    '  "200": {description: ok}',
    "paths:",
    "  /known:",
    "    get:",
    "      operationId: known",
    "      responses: *responses",
  ].join("\n");
  const contract = contractOf(
    await importText("anchors.yaml", text, "openapi-yaml"),
  );
  expect(contract.operations).toEqual([
    expect.objectContaining({
      method: "GET",
      path: "/known",
      declared_id: "known",
      state: "declared",
    }),
  ]);
  expect(contract.diagnostics).toEqual([]);
  expect(
    contract.limitations.some((limitation) =>
      limitation.includes("A repeated mapping key is rejected"),
    ),
  ).toBe(true);
});

it("keeps the source binding when an anchor name is reused", () => {
  const decoded = decodeOpenApiYaml(
    Buffer.from(
      [
        "first: &value {name: first}",
        "firstReference: *value",
        "second: &value {name: second}",
        "secondReference: *value",
      ].join("\n"),
    ),
    "/owned.yaml",
    API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value,
  );
  if (!decoded.ok) throw decoded.error;
  expect(decoded.value).toEqual({
    first: { name: "first" },
    firstReference: { name: "first" },
    second: { name: "second" },
    secondReference: { name: "second" },
  });
});

it("resolves an anchor within a tagged pairs sequence", async () => {
  const result = await importText(
    "pairs.yaml",
    [
      'openapi: "3.1.0"',
      'info: {title: t, version: "1"}',
      "x-bindings: !!pairs",
      "  - paths: &publishedPaths",
      "      /pair: {get: {operationId: fromPair}}",
      "  - alias: *publishedPaths",
      "paths: *publishedPaths",
    ].join("\n"),
    "openapi-yaml",
  );
  expect(contractOf(result).operations).toEqual([
    expect.objectContaining({
      method: "GET",
      path: "/pair",
      declared_id: "fromPair",
    }),
  ]);
});

it("refuses a YAML alias that creates a circular object", async () => {
  const result = await importText(
    "circular.yaml",
    'openapi: "3.1.0"\ninfo: {title: t, version: "1"}\npaths: {}\nx-state: &state {self: *state}\n',
    "openapi-yaml",
  );
  expect(contractError(result)).toContain("circular references");
});

it("rejects YAML that the decoder cannot compose, without inventing declarations", async () => {
  const malformedResult = await importText(
    "broken.yaml",
    "openapi: 3.0.4\npaths: [\n",
    "openapi-yaml",
  );
  // The refusal is a typed input error on the selected path, independent of
  // the explanatory wording each adapter renders.
  expect(refusalOf(malformedResult)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });
  // Recovery must name a flag the CLI actually parses, or the retry it
  // suggests fails for a reason the caller cannot see.
  expect(refusalOf(malformedResult).remediation).toContain(
    "--contract-format openapi-yaml",
  );
  // A refused read still names the file snapshot it read, so the caller can
  // key the refusal to the snapshot it observed.
  if (malformedResult.ok) throw new Error("expected a refusal");
  expect(malformedResult.error).toMatchObject({
    partialObservation: { kind: "file-snapshot-hash" },
  });

  const repeatedResult = await importText(
    "repeated.yaml",
    yamlText(["/a"]).replace(
      '  version: "1"',
      '  version: "1"\n  version: "2"',
    ),
    "openapi-yaml",
  );
  expect(refusalOf(repeatedResult)).toMatchObject({
    code: "invalid_request",
    category: "invalid_input",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });
  // `yaml` locates the repeated key at the second `version` (line 5); the
  // diagnostic must name that line, not one past it.
  const repeatedIssue = refusalOf(repeatedResult).issues[0];
  expect(repeatedIssue?.message).toMatch(/line 5\b/u);
});

it("rejects composition failures and non-scalar keys without escaping the Result", async () => {
  const unresolvedResult = await importText(
    "unresolved.yaml",
    'openapi: 3.0.4\ninfo:\n  title: Owned API\n  version: "1"\npaths: *missing\n',
    "openapi-yaml",
  );
  expect(refusalOf(unresolvedResult)).toMatchObject({
    code: "invalid_request",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });
  expect(contractError(unresolvedResult)).not.toContain("*missing");

  // The `yaml` refusal names the alias source verbatim, so a credential-bearing
  // source must not reach the diagnostic.
  const credentialAlias = contractError(
    await importText(
      "credential-alias.yaml",
      'openapi: 3.0.4\ninfo:\n  title: Owned API\n  version: "1"\npaths: *https://user:s3cret@example.test/spec\n',
      "openapi-yaml",
    ),
  );
  expect(credentialAlias).not.toContain("s3cret");

  const taggedResult = await importText(
    "tagged.yaml",
    [
      "openapi: 3.0.4",
      "info:",
      "  title: Owned API",
      '  version: "1"',
      "paths:",
      "  /a:",
      "    get:",
      "      operationId: !custom op",
    ].join("\n"),
    "openapi-yaml",
  );
  // The decoder drops an unresolved tag as a warning, which would report the
  // untouched scalar as an ordinary operation; the refusal must stay typed.
  expect(refusalOf(taggedResult)).toMatchObject({
    code: "invalid_request",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });

  const complexKeyResult = await importText(
    "complex-key.yaml",
    [
      "openapi: 3.0.4",
      "info:",
      "  title: Owned API",
      '  version: "1"',
      "paths:",
      "  ? [/pets]",
      "  : {get: {operationId: op}}",
    ].join("\n"),
    "openapi-yaml",
  );
  expect(refusalOf(complexKeyResult)).toMatchObject({
    code: "invalid_request",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });
});

it("keeps parser source excerpts out of public diagnostics", async () => {
  // `prettyErrors` splices the offending line into the parser's `message`, and
  // those messages reach `details.issues`. A `$ref` with inline credentials is
  // the case that matters: the refusal must not echo the selected file.
  const credential = "https://user:s3cret@example.test/spec";
  const syntaxError = contractError(
    await importText(
      "syntax.yaml",
      ["openapi: 3.0.4", `info: ${credential}`, "paths: [", ""].join("\n"),
      "openapi-yaml",
    ),
  );
  expect(syntaxError).not.toContain("s3cret");
  expect(syntaxError).not.toContain(credential);
  expect(syntaxError).toMatch(/at line \d+/);

  const unresolvedTag = contractError(
    await importText(
      "tagged-credential.yaml",
      [
        "openapi: 3.0.4",
        "info:",
        "  title: Owned API",
        '  version: "1"',
        "paths:",
        "  /a:",
        "    get:",
        `      operationId: !custom ${credential}`,
      ].join("\n"),
      "openapi-yaml",
    ),
  );
  expect(unresolvedTag).not.toContain("s3cret");
  expect(unresolvedTag).toContain("an application-defined tag at line 8");
});

it("rejects an empty YAML document and non-UTF-8 bytes", async () => {
  expect(
    contractError(await importText("empty.yaml", "", "openapi-yaml")),
  ).toContain("OpenAPI YAML is empty");
  const root = await createTestTempDirectory("rea-api-contract-yaml-");
  const path = join(root, "binary.yaml");
  await writeFile(path, Buffer.from([0xff, 0xfe, 0x00]));
  expect(
    contractError(
      await inspectApiContractEvidence(
        { path, format: "openapi-yaml", detail: "complete" },
        new ArtifactResourceScope(),
      ),
    ),
  ).toContain("not valid UTF-8");
});

it("decodes only the JSON-compatible shape the shared parser already accepts", () => {
  const decoded = decodeOpenApiYaml(
    Buffer.from('openapi: "3.1.0"\ninfo: {title: t, version: "1"}\n'),
    "/owned.yaml",
    API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value,
  );
  expect(decoded).toEqual({
    ok: true,
    value: { openapi: "3.1.0", info: { title: "t", version: "1" } },
  });
  const unsupported = decodeOpenApiYaml(
    Buffer.from("openapi: 3.3.0\ninfo: {}\n"),
    "/owned.yaml",
    API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value,
  );
  // Version refusal belongs to the shared parser, not the decoder.
  expect(unsupported.ok).toBe(true);
});

it("reads a leading byte order mark as an encoding signature", () => {
  // The shared decoder keeps a leading U+FEFF as content (and its BOM doc
  // asks for a regression test at each consumer that picks a policy). The
  // composer treats a leading signature as not part of the document, so the
  // same declarations come back as the document without one.
  const document = 'openapi: "3.1.0"\ninfo: {title: t, version: "1"}\n';
  const withMark = decodeOpenApiYaml(
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(document)]),
    "/owned.yaml",
    API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value,
  );
  expect(withMark).toEqual(
    decodeOpenApiYaml(
      Buffer.from(document),
      "/owned.yaml",
      API_CONTRACT_ALIAS_EXPANSIONS_BUDGET.default_value,
    ),
  );
  expect(withMark).toEqual({
    ok: true,
    value: { openapi: "3.1.0", info: { title: "t", version: "1" } },
  });
});

it("keeps collection-valued sequence items and names the selected format in parser refusals", async () => {
  // A sequence item is a value, never a member name, so these documents are
  // composable and must not be refused as non-scalar keys.
  const nested = contractOf(
    await importText(
      "nested.yaml",
      [
        "openapi: 3.0.4",
        'info: {title: Owned API, version: "1"}',
        "paths: {}",
        "servers:",
        "  - url: /a",
        "examples: [[1, 2], [3, 4]]",
        "list:",
        "  - - 1",
        "    - 2",
      ].join("\n"),
      "openapi-yaml",
    ),
  );
  expect(nested.operations).toEqual([]);

  const missingVersionResult = await importText(
    "no-version.yaml",
    "info: {title: t}\npaths: {}\n",
    "openapi-yaml",
  );
  // The refusal itself must stay a typed input error naming the refused
  // argument; which syntax the caller selected is asserted below.
  expect(refusalOf(missingVersionResult)).toMatchObject({
    code: "invalid_request",
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });

  const unsupportedVersionResult = await importText(
    "bad-version.yaml",
    'openapi: "3.3.0"\ninfo: {}\n',
    "openapi-yaml",
  );
  expect(refusalOf(unsupportedVersionResult)).toMatchObject({
    code: "unsupported_target",
    category: "unsupported_target",
  });
  if (unsupportedVersionResult.ok) throw new Error("expected a refusal");
  expect(unsupportedVersionResult.error._tag).toBe(
    "AnalysisTargetFailureError",
  );
});

it("refuses keys that only collide after they are projected to member names", async () => {
  // `1` and `"1"` are distinct source nodes, so only the projected member
  // scan rejects them; `toJS` would keep just the later value.
  const coerced = await importText(
    "coerced.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  1: {get: {operationId: first}}",
      '  "1": {get: {operationId: second}}',
    ].join("\n"),
    "openapi-yaml",
  );
  expect(contractError(coerced)).toContain("repeats a mapping key");
  if (coerced.ok) throw new Error("expected a refusal");
  expect(coerced.error).toMatchObject({
    issues: [{ path: ["path"], reason: "invalid_format" }],
    partialObservation: { kind: "file-snapshot-hash" },
  });

  const aliasKey = await importText(
    "alias-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "anchor: &pets /pets",
      "paths:",
      "  *pets : {get: {operationId: aliased}}",
      "  /pets: {post: {operationId: literal}}",
    ].join("\n"),
    "openapi-yaml",
  );
  expect(contractError(aliasKey)).toContain("repeats a mapping key");
  expect(
    contractError(
      await importText(
        "alias-collection-key.yaml",
        [
          "openapi: 3.0.4",
          'info: {title: Owned API, version: "1"}',
          "anchor: &pets [/pets]",
          "paths:",
          "  *pets : {get: {operationId: aliased}}",
        ].join("\n"),
        "openapi-yaml",
      ),
    ),
  ).toContain("non-scalar mapping key");
});

it("resolves a mapping-key alias against the anchor binding preceding it", async () => {
  // The alias binds to the sequence anchored before it, which is not a
  // expressible member name, even though the same anchor is redefined to a
  // scalar afterwards. Resolving against the later binding would accept a
  // document whose key `toJS` stringifies to text the source never wrote.
  const laterScalar = await importText(
    "alias-redefined.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "first: &served [a]",
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      "      *served : {get: {operationId: aliased}}",
      "second: &served /new",
    ].join("\n"),
    "openapi-yaml",
  );
  expect(contractError(laterScalar)).toContain("non-scalar mapping key");
});

it("names a null mapping key by the projection toJS writes", async () => {
  const nullKey = await importText(
    "null-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  additionalOperations:",
      "    null: {get: {operationId: unquoted}}",
      '    "null": {post: {operationId: quoted}}',
    ].join("\n"),
    "openapi-yaml",
  );
  // An unquoted `null` projects to the empty member name, so it does not
  // collide with the distinct quoted `"null"` member beside it.
  expect(nullKey.ok).toBe(true);
});

it("refuses numeric keys whose member name would not match the source", async () => {
  const cases: readonly (readonly [string, string])[] = [
    ["1e999", "an overflowing number the parser resolves to Infinity"],
    ["0.10000000000000001", "a decimal the parser rounds"],
    [".5", "a leading-dot decimal"],
  ];
  for (const [key, why] of cases) {
    const unsafe = await importText(
      `lossy-key-${key.replace(/[^\w]/gu, "_")}.yaml`,
      [
        "openapi: 3.0.4",
        'info: {title: Owned API, version: "1"}',
        "paths:",
        "  /pets:",
        "    additionalOperations:",
        `      ${key}: {get: {operationId: lossy}}`,
      ].join("\n"),
      "openapi-yaml",
    );
    // `toJS` projects the parsed value, not the token, so these keys would
    // name a member the source never wrote: 1e999 becomes "Infinity".
    expect(contractError(unsafe), why).toContain(
      "numeric mapping key the parser cannot project exactly",
    );
  }
});

it("refuses boolean mapping keys instead of naming a member the source never wrote", async () => {
  const forged = await importText(
    "boolean-key.yaml",
    [
      "openapi: 3.2.0",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      "      TRUE: {get: {operationId: inferred}}",
    ].join("\n"),
    "openapi-yaml",
  );
  // `toJS` would project the boolean to the member "true", which
  // `additionalOperations` then reads as a declared HTTP method.
  expect(contractError(forged)).toContain("boolean mapping key");
});

it("refuses a key whose member name would come from the serializer, not String", async () => {
  const timestamp = await importText(
    "timestamp-key.yaml",
    [
      "%YAML 1.1",
      "---",
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      "      2001-01-01: {get: {operationId: stamped}}",
      '      "Mon Jan 01 2001 00:00:00 GMT+0000 (Coordinated Universal Time)": {post: {operationId: quoted}}',
    ].join("\n"),
    "openapi-yaml",
  );
  // A `%YAML 1.1` timestamp compiles to a `Date`; `toJS` names its member
  // through the serializer while `String` would name a different one, so the
  // quoted key could evade the duplicate scan and be overwritten by `toJS`.
  expect(contractError(timestamp)).toContain(
    "cannot be derived without replaying the YAML serializer",
  );
});

it("keeps a numeric key the parser projects back to its own token", async () => {
  const exact = await importText(
    "exact-numeric-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      "      2: {get: {operationId: two}}",
    ].join("\n"),
    "openapi-yaml",
  );
  // `String(2) === "2"`, so the projected member name is the source key.
  expect(exact.ok).toBe(true);
});

it("refuses an integer key the parser has already rounded", async () => {
  const unsafe = await importText(
    "unsafe-integer-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      "      9007199254740993: {get: {operationId: rounded}}",
    ].join("\n"),
    "openapi-yaml",
  );
  expect(contractError(unsafe)).toContain(
    "numeric mapping key the parser cannot project exactly",
  );
  if (unsafe.ok) throw new Error("expected a refusal");
  expect(unsafe.error).toMatchObject({
    issues: [{ path: ["path"], reason: "invalid_format" }],
  });
});

it("refuses a quoted integer key an explicit tag still compiles to a number", async () => {
  const unsafe = await importText(
    "tagged-integer-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      '      !!int "9007199254740993": {get: {operationId: rounded}}',
    ].join("\n"),
    "openapi-yaml",
  );
  // The node type is `QUOTE_DOUBLE`, but the explicit tag resolves the scalar
  // to the rounded number, so the projected member name is not the source key.
  expect(contractError(unsafe)).toContain(
    "numeric mapping key the parser cannot project exactly",
  );
});

it("keeps a quoted key an explicit tag resolves to a string", async () => {
  const exact = await importText(
    "tagged-string-key.yaml",
    [
      "openapi: 3.0.4",
      'info: {title: Owned API, version: "1"}',
      "paths:",
      "  /pets:",
      "    additionalOperations:",
      '      !!str "9007199254740993": {get: {operationId: exact}}',
    ].join("\n"),
    "openapi-yaml",
  );
  // The tag resolves the quoted text to itself, which is the member name.
  expect(exact.ok).toBe(true);
});

it("returns a typed refusal for nesting deeper than the decoder's own stack", async () => {
  const depth = 2000;
  const nested = `openapi: "3.0.4"\npaths: ${"[".repeat(depth)}1${"]".repeat(depth)}\n`;
  const refused = await importText("nested.yaml", nested, "openapi-yaml");
  expect(refused.ok).toBe(false);
  if (refused.ok) throw new Error("expected a refusal");
  // The decoder traverses iteratively, so the refusal is an input error about
  // the document rather than an escaping stack overflow.
  expect(refused.error._tag).toBe("AnalysisInputError");
});

const contractError = (
  result: Awaited<ReturnType<typeof importText>>,
): string => {
  expect(result.ok).toBe(false);
  if (result.ok) return "";
  const issues = (result.error as { issues?: readonly { message: string }[] })
    .issues;
  return [
    result.error.message,
    ...(issues ?? []).map(({ message }) => message),
  ].join("\n");
};

// Project the typed refusal so tests assert codes and structured facts rather
// than freezing the explanatory sentence each adapter renders. Input issues are
// carried under `details`.
const refusalOf = (result: Awaited<ReturnType<typeof importText>>) => {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected a refusal");
  const projected = projectAnalysisError(result.error);
  const details = projected.details as
    | { readonly issues?: readonly { readonly message?: string }[] }
    | undefined;
  return {
    code: projected.code,
    category: projected.category,
    remediation: projected.remediation.action,
    issues: details?.issues ?? [],
  };
};

it("refuses alias expansion past the per-call budget with a resource limit", async () => {
  // One anchored map referenced by two aliases: `yaml` counts each reference's
  // transitive size, so a budget of 1 is exceeded on the first expansion.
  const doc = [
    "openapi: 3.0.4",
    'info: {title: Owned API, version: "1"}',
    "paths:",
    "  /a: &shared {get: {operationId: a}}",
    "  /b: *shared",
  ].join("\n");
  const root = await createTestTempDirectory("rea-api-contract-yaml-alias-");
  const path = join(root, "alias-budget.yaml");
  await writeFile(path, doc);
  const result = await inspectApiContractEvidence(
    {
      path,
      format: "openapi-yaml",
      detail: "complete",
      max_alias_expansions: 1,
    },
    new ArtifactResourceScope(),
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected a refusal over the alias budget");
  const limit = projectAnalysisError(result.error).details?.limit;
  expect(limit).toMatchObject({
    control_kind: "parameter",
    parameter: "max_alias_expansions",
    effective_value: 1,
    unit: "count",
  });
});

it("retains an explicit alias budget so the recorded parameters rerun unchanged", async () => {
  // A document one alias over the default budget imports only when the caller
  // raises it, so Evidence has to carry that choice for a rerun to reproduce.
  const doc = [
    "openapi: 3.0.4",
    'info: {title: Owned API, version: "1"}',
    "paths:",
    "  /a: &shared {get: {operationId: a}}",
    "  /b: *shared",
  ].join("\n");
  const root = await createTestTempDirectory("rea-api-contract-yaml-alias-");
  const path = join(root, "alias-budget.yaml");
  await writeFile(path, doc);
  const resources = new ArtifactResourceScope();
  try {
    const imported = await inspectApiContractEvidence(
      {
        path,
        format: "openapi-yaml",
        detail: "complete",
        max_alias_expansions: 2,
      },
      resources,
    );
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    const recorded = imported.value.parameters as Record<string, unknown>;
    expect(recorded.max_alias_expansions).toBe(2);
    const rerun = await inspectApiContractEvidence(
      { ...recorded, path },
      resources,
    );
    expect(rerun.ok).toBe(true);
    if (rerun.ok)
      expect(rerun.value.evidence_id).toBe(imported.value.evidence_id);
  } finally {
    await resources.close();
  }
});

it("keeps JSON Evidence identity independent of the YAML alias budget", async () => {
  const doc = JSON.stringify({
    openapi: "3.0.4",
    info: { title: "Owned API", version: "1" },
    paths: { "/a": { get: { operationId: "a" } } },
  });
  const root = await createTestTempDirectory("rea-api-contract-json-");
  const path = join(root, "contract.json");
  await writeFile(path, doc);
  const resources = new ArtifactResourceScope();
  try {
    const imported = await inspectApiContractEvidence(
      { path, detail: "complete" },
      resources,
    );
    const withBudget = await inspectApiContractEvidence(
      { path, detail: "complete", max_alias_expansions: 27 },
      resources,
    );
    expect(imported.ok).toBe(true);
    expect(withBudget.ok).toBe(true);
    if (!imported.ok || !withBudget.ok) return;
    const recorded = imported.value.parameters as Record<string, unknown>;
    expect(recorded.format).toBe("openapi-json");
    expect(recorded).not.toHaveProperty("max_alias_expansions");
    expect(withBudget.value.evidence_id).toBe(imported.value.evidence_id);
    const rerun = await inspectApiContractEvidence(
      { ...recorded, path },
      resources,
    );
    expect(rerun.ok).toBe(true);
    if (rerun.ok)
      expect(rerun.value.evidence_id).toBe(imported.value.evidence_id);
  } finally {
    await resources.close();
  }
});
