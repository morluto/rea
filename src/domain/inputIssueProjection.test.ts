import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  analysisInputErrorFromIssues,
  analysisOperationInputErrorFromIssues,
  projectInputIssues,
  projectInputIssuesBounded,
  projectInputIssueGroupsWithinBudget,
} from "./inputIssueProjection.js";
import { projectAnalysisError } from "./analysisErrorProjection.js";
import { inspectDelphiMapInputSchema } from "./native/delphiMap.js";
import { processScenarioSchema } from "./process/processScenario.js";
import { applicationFeatureSeedSchema } from "./javascript/javascriptFeatureTraceSchemas.js";
import { updateAnalysisSettingsInputSchema } from "../contracts/analysisSettingsContracts.js";
import { OFFICIAL_TOOL_CONTRACTS } from "../contracts/officialToolContracts.js";
import { ENHANCED_TOOL_CONTRACTS } from "../contracts/enhancedToolContracts.js";
import { searchGuidanceInputSchema } from "../contracts/guidanceContracts.js";
import { inspectAnalysisViewInputSchema } from "./analysisView/analysisViewRequest.js";

const projectFlattenedIssueGroups = (
  ...args: Parameters<typeof projectInputIssueGroupsWithinBudget>
) => projectInputIssueGroupsWithinBudget(...args)?.flat();

const projectRejectedInput = (schema: z.ZodType, input: unknown) => {
  const parsed = schema.safeParse(input);
  if (parsed.success) throw new Error("expected invalid input");
  return projectInputIssues(parsed.error.issues, input);
};

const guidanceInputSchema = (operation: string): z.ZodType => {
  if (operation === "search_guidance") return searchGuidanceInputSchema;
  const family =
    operation === "trace_feature"
      ? ENHANCED_TOOL_CONTRACTS
      : OFFICIAL_TOOL_CONTRACTS;
  const contract = family.find(({ name }) => name === operation);
  if (contract === undefined)
    throw new Error(`Missing test contract for ${operation}`);
  return contract.inputSchema;
};

const issueAt = (
  path: readonly (string | number)[],
  reason: string,
  details: Readonly<Record<string, unknown>> = {},
) => expect.objectContaining({ path, reason, ...details });

describe("input issue projection", () => {
  it("builds application input errors with projected and semantic issues", () => {
    const schema = z.object({ count: z.number().int() });
    const input = { count: "invalid" };
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    const cause = parsed.error;
    const error = analysisInputErrorFromIssues(
      "inspect_fixture",
      parsed.error.issues,
      input,
      {
        cause,
        userMessage: "Supply an integer count.",
        additionalIssues: [
          { path: ["count"], reason: "out_of_range", minimum: 0 },
        ],
      },
    );

    expect(error.cause).toBe(cause);
    expect(error.userMessage).toBe("Supply an integer count.");
    expect(error.issues).toEqual([
      { path: ["count"], reason: "invalid_type", expected: "number" },
      { path: ["count"], reason: "out_of_range", minimum: 0 },
    ]);
  });

  it("reports inclusive bounds and never names an excluded bound as allowed", () => {
    const schema = z.object({
      positive: z.number().int().positive(),
      below: z.number().lt(10),
      atLeast: z.number().int().min(1),
      atMost: z.number().max(5),
    });
    const input = { positive: 0, below: 10, atLeast: 0, atMost: 6 };
    const issues = projectRejectedInput(schema, input);

    expect(issues).toEqual([
      {
        path: ["positive"],
        reason: "out_of_range",
        message: expect.stringContaining(">0"),
      },
      {
        path: ["below"],
        reason: "out_of_range",
        message: expect.stringContaining("<10"),
      },
      { path: ["atLeast"], reason: "out_of_range", minimum: 1 },
      { path: ["atMost"], reason: "out_of_range", maximum: 5 },
    ]);
    expect(JSON.stringify(issues)).not.toContain('"minimum":0');
  });

  it("preserves static regex guidance without echoing the rejected value", () => {
    const schema = z.object({
      value: z.string().regex(/^[^\0]*$/u, "Values cannot contain NUL"),
    });
    const input = { value: "private\0value" };
    expect(projectRejectedInput(schema, input)).toEqual([
      {
        path: ["value"],
        reason: "invalid_format",
        expected: "regex",
        message: "Values cannot contain NUL",
      },
    ]);
  });

  it("projects reserved process environment key constraints at the key path", () => {
    const input = {
      executable: "/usr/bin/true",
      environment: { REA_PROCESS_RUN_ID: "caller-value" },
    };
    expect(projectRejectedInput(processScenarioSchema, input)).toEqual([
      {
        path: ["environment", "REA_PROCESS_RUN_ID"],
        reason: "invalid_format",
        expected: "regex",
        message: "REA_PROCESS_RUN_ID is reserved by the process adapter",
      },
    ]);
  });

  it("preserves schema-authored custom correction guidance", () => {
    const schema = z
      .object({ left: z.string().optional(), right: z.string().optional() })
      .superRefine((value, context) => {
        if (value.left === undefined && value.right === undefined)
          context.addIssue({
            code: "custom",
            path: [],
            message: "Supply either left or right",
          });
      });
    expect(projectRejectedInput(schema, {})).toEqual([
      {
        path: [],
        reason: "invalid_value",
        message: "Supply either left or right",
      },
    ]);
  });

  it("reports union branch issues at the union's path once", () => {
    const schema = z.object({
      seed: z.union([
        z.object({ value: z.string().min(1) }),
        z.object({ value: z.literal(""), match: z.literal("exact") }),
      ]),
    });
    const missing = schema.safeParse({});
    if (missing.success) throw new Error("expected invalid input");
    expect(projectInputIssues(missing.error.issues, {})).toEqual([
      { path: ["seed"], reason: "missing_argument", expected: "object" },
    ]);

    const input = { seed: { value: 1 } };
    expect(projectRejectedInput(schema, input)).toEqual(
      expect.arrayContaining([
        { path: ["seed", "value"], reason: "invalid_type", expected: "string" },
      ]),
    );
  });
});

describe("input issue argument guidance", () => {
  it("does not route an ambiguous procedure name to a MAP coordinate", () => {
    const schema = inspectDelphiMapInputSchema;
    const path = "/artifacts/program.map";
    const procedure = "Unit1.Run";
    expect(schema.safeParse({ path, symbol: procedure }).success).toBe(true);
    expect(schema.safeParse({ path, address: procedure }).success).toBe(false);
    expect(schema.safeParse({ path, address: "0001:00001000" }).success).toBe(
      true,
    );

    const input = { path, procedure };
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    const error = analysisInputErrorFromIssues(
      "inspect_delphi_map",
      parsed.error.issues,
      input,
      { schema },
    );
    expect(error.issues).toEqual([
      { path: ["procedure"], reason: "unknown_argument" },
    ]);
  });

  it("corrects neighboring-tool keys without accepting unknown arguments", () => {
    const cases = [
      {
        operations: [
          "read_function_instructions",
          "procedure_pseudo_code",
          "procedure_assembly",
        ],
        from: "address",
        to: "procedure",
        input: { address: "0x401000", count: 10 },
        otherIssues: [{ path: ["count"], reason: "unknown_argument" }],
      },
      {
        operations: ["search_strings", "search_procedures"],
        from: "query",
        to: "pattern",
        input: { query: "flag" },
      },
      {
        operations: ["resolve_containing_procedure", "read_bytes", "xrefs"],
        from: "procedure",
        to: "address",
        input: { procedure: "main" },
      },
      {
        operations: ["search_guidance", "trace_feature"],
        from: "pattern",
        to: "query",
        input: { pattern: "flag" },
      },
    ] as const;
    for (const { operations, from, to, input, ...extras } of cases) {
      for (const operation of operations) {
        const schema = guidanceInputSchema(operation);
        const parsed = schema.safeParse(input);
        if (parsed.success)
          throw new Error(`Expected ${operation} to reject ${from}`);
        const error = analysisInputErrorFromIssues(
          operation,
          parsed.error.issues,
          input,
          { schema },
        );
        expect(error.issues, operation).toEqual([
          ...(operation === "xrefs"
            ? []
            : [{ path: [to], reason: "missing_argument", expected: "string" }]),
          {
            path: [from],
            reason: "unknown_argument",
            expected: to,
            argumentRemediation: expect.stringMatching(
              new RegExp(`${to}.*${from}`, "i"),
            ),
            message: expect.stringMatching(new RegExp(`${from}.*${to}`, "i")),
          },
          ...("otherIssues" in extras ? extras.otherIssues : []),
        ]);
        const action = projectAnalysisError(error).remediation.action;
        expect(action, operation).toMatch(new RegExp(`${to}.*${from}`, "i"));
        expect(action, operation).toContain(operation);
      }
    }
  });
});

describe("input issue argument guidance suppression", () => {
  it("resolves the operation input without borrowing another branch's fields", () => {
    const schema = z.discriminatedUnion("operation", [
      z.strictObject({
        operation: z.literal("by-name"),
        input: z.strictObject({ procedure: z.string() }),
      }),
      z.strictObject({
        operation: z.literal("by-location"),
        input: z.strictObject({ address: z.string().default("start") }),
      }),
      z.strictObject({
        operation: z.literal("all"),
        input: z.strictObject({}),
      }),
    ]);
    const project = (operation: string) => {
      const input = { procedure: "main" };
      const parsed = schema.safeParse({ operation, input });
      if (parsed.success) throw new Error("expected invalid input");
      return analysisOperationInputErrorFromIssues(
        operation,
        parsed.error,
        input,
        schema,
      ).issues;
    };
    const issue = { path: ["procedure"], reason: "unknown_argument" };
    expect(project("by-location")).toEqual([
      expect.objectContaining({ ...issue, expected: "address" }),
    ]);
    expect(project("all")).toEqual([issue]);
  });

  it("suppresses replacement guidance when expected argument is already present", () => {
    const inputWithBoth = {
      procedure: "main",
      address: "0x401000",
      comment: "entry comment",
    };
    const schema = guidanceInputSchema("annotate_native_function");
    const parsed = schema.safeParse(inputWithBoth);
    if (parsed.success) throw new Error("expected invalid input");
    const error = analysisInputErrorFromIssues(
      "annotate_native_function",
      parsed.error.issues,
      inputWithBoth,
      { schema },
    );
    expect(error.issues).toEqual([
      { path: ["address"], reason: "unknown_argument" },
    ]);
    const action = projectAnalysisError(error).remediation.action;
    expect(action).toContain("annotate_native_function");

    const budgeted = projectFlattenedIssueGroups(
      parsed.error.issues,
      inputWithBoth,
      1024,
      { operation: "annotate_native_function", schema },
    );
    expect(budgeted).toEqual(error.issues);

    const inputMissingExpected = {
      address: "0x401000",
      comment: "entry comment",
    };
    const parsedMissing = schema.safeParse(inputMissingExpected);
    if (parsedMissing.success) throw new Error("expected invalid input");
    const errorMissing = analysisInputErrorFromIssues(
      "annotate_native_function",
      parsedMissing.error.issues,
      inputMissingExpected,
      { schema },
    );
    expect(errorMissing.issues).toContainEqual({
      path: ["address"],
      reason: "unknown_argument",
      expected: "procedure",
      argumentRemediation: expect.stringMatching(/procedure.*address/i),
      message: expect.stringMatching(/address.*procedure/i),
    });
    const missingAction = projectAnalysisError(errorMissing).remediation.action;
    expect(missingAction).toMatch(/procedure.*address/i);
  });
});

describe("bounded input issue projection", () => {
  it("bounds union expansion before constructing field diagnostics", () => {
    const schema = z.object({
      value: z.union([
        z.object({ a: z.string(), b: z.number() }),
        z.object({ a: z.number(), c: z.string() }),
      ]),
    });
    const input = { value: { a: false } };
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    expect(
      projectFlattenedIssueGroups(parsed.error.issues, input, 32_768),
    ).toEqual(projectInputIssues(parsed.error.issues, input));
    expect(
      projectFlattenedIssueGroups(parsed.error.issues, input, 300),
    ).toBeUndefined();
  });

  it("checks a nested path before copying its components", () => {
    const input = { value: {} };
    const parsed = z
      .object({
        value: z.union([
          z.object({ a: z.string() }),
          z.object({ b: z.number() }),
        ]),
      })
      .safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    const issue = parsed.error.issues[0];
    if (issue?.code !== "invalid_union")
      throw new Error("expected union issue");
    const child = issue.errors[0]?.[0];
    if (child === undefined) throw new Error("expected branch issue");
    let copied = false;
    const path = new Proxy(
      Array.from({ length: 1000 }, () => "field"),
      {
        get(target, key, receiver) {
          if (key === Symbol.iterator) copied = true;
          return Reflect.get(target, key, receiver);
        },
      },
    );
    const largePathIssue: z.core.$ZodIssue = {
      code: "invalid_union",
      path: issue.path,
      message: issue.message,
      errors: [[{ ...child, path }]],
    };
    expect(
      projectFlattenedIssueGroups([largePathIssue], input, 1024),
    ).toBeUndefined();
    expect(copied).toBe(false);
  });

  it("accounts for the repeated path on every unknown-key issue", () => {
    const issue: z.core.$ZodIssue = {
      code: "unrecognized_keys",
      path: Array.from({ length: 20 }, () => "nested"),
      keys: Array.from({ length: 10 }, (_, index) => `key_${String(index)}`),
      message: "Unrecognized keys",
    };
    expect(projectInputIssues([issue], {})).toHaveLength(10);
    expect(projectFlattenedIssueGroups([issue], {}, 5000)).toBeUndefined();
    const groups = projectInputIssueGroupsWithinBudget([issue], {}, 32_000);
    expect(groups).toHaveLength(1);
    expect(groups?.[0]).toHaveLength(10);
  });

  it("bounds pre-allocation budget accounting for guided unrecognized keys", () => {
    const issue: z.core.$ZodIssue = {
      code: "unrecognized_keys",
      path: [],
      keys: ["address"],
      message: "Unrecognized keys: address",
    };
    expect(projectFlattenedIssueGroups([issue], {}, 800)).toEqual([
      { path: ["address"], reason: "unknown_argument" },
    ]);

    expect(
      projectFlattenedIssueGroups([issue], {}, 800, {
        operation: "read_function_instructions",
        schema: guidanceInputSchema("read_function_instructions"),
      }),
    ).toBeUndefined();

    expect(
      projectFlattenedIssueGroups([issue], {}, 2000, {
        operation: "read_function_instructions",
        schema: guidanceInputSchema("read_function_instructions"),
      }),
    ).toEqual([
      {
        path: ["address"],
        reason: "unknown_argument",
        expected: "procedure",
        argumentRemediation: expect.stringMatching(/procedure.*address/i),
        message: expect.stringMatching(/address.*procedure/i),
      },
    ]);
  });
});

describe("discriminated union input issue projection", () => {
  it("projects exact discriminator path and options when discriminated union has no errors", () => {
    const issue: z.core.$ZodIssue = {
      code: "invalid_union",
      errors: [],
      discriminator: "kind",
      options: ["node-id", "route", "string"],
      path: ["seed"],
      message: "Invalid discriminator value",
    };
    const input = { seed: { kind: "node" } };
    const projected = projectInputIssues([issue], input);
    expect(projected).toEqual([
      {
        path: ["seed", "kind"],
        reason: "invalid_value",
        expected: ["node-id", "route", "string"],
      },
    ]);
  });

  it("narrows plain union branches when an object matches a candidate discriminator key", () => {
    const schema = z.union([
      z.strictObject({
        kind: z.literal("node-id"),
        node_id: z.string().optional(),
        match: z.enum(["exact", "contains"]).default("exact"),
      }),
      z.strictObject({
        kind: z.literal("route"),
        route: z.string(),
      }),
    ]);
    const input = { kind: "node-id", match: "invalid_match" };
    const projected = projectRejectedInput(schema, input);
    expect(projected).toEqual([
      {
        path: ["match"],
        reason: "invalid_value",
        expected: ["exact", "contains"],
      },
    ]);
  });

  it("reports a single discriminator diagnostic with all union options when tag matches no branch", () => {
    const schema = z.union([
      z.strictObject({
        kind: z.enum(["node-id", "route", "string"]),
        value: z.string(),
      }),
      z.strictObject({
        kind: z.literal("api"),
        endpoint: z.string(),
      }),
    ]);
    const input = { kind: "node", node_id: "jag_node_1" };
    const projected = projectRejectedInput(schema, input);
    expect(projected).toEqual([
      {
        path: ["kind"],
        reason: "invalid_value",
        expected: ["node-id", "route", "string", "api"],
      },
    ]);
  });

  it("selects the alternative that admits more omitted arguments", () => {
    const schema = z.union([
      z.strictObject({
        format: z.literal("json").default("json"),
        detail: z.enum(["summary", "complete"]),
      }),
      z.strictObject({
        format: z.literal("sdl"),
        detail: z.enum(["summary", "complete"]),
        operations: z.string().optional(),
      }),
    ]);
    expect(projectRejectedInput(schema, { detail: "bogus" })).toEqual([
      {
        path: ["detail"],
        reason: "invalid_value",
        expected: ["summary", "complete"],
      },
    ]);
    const flag = z.union([
      z.strictObject({
        id: z.string(),
        sources: z.literal(false).default(false),
      }),
      z.strictObject({ id: z.string(), sources: z.literal(true) }),
    ]);
    const flagInput = { endpoint: "x" };
    expect(projectRejectedInput(flag, flagInput)).toEqual([
      { path: ["id"], reason: "missing_argument", expected: "string" },
      { path: ["endpoint"], reason: "unknown_argument" },
    ]);
    expect(
      projectRejectedInput(schema, { detail: "bogus", operations: "q" }),
    ).toEqual([
      { path: ["format"], reason: "invalid_value", expected: ["sdl"] },
      {
        path: ["detail"],
        reason: "invalid_value",
        expected: ["summary", "complete"],
      },
    ]);
  });

  it("requires one of the argument sets that alternatives each require", () => {
    const shape = z.strictObject({
      artifact: z.string().optional(),
      members: z.string().optional(),
    });
    const schema = z.strictObject({
      sources: z.union([
        shape.extend({ artifact: z.string() }),
        shape.extend({ members: z.string() }),
      ]),
      pair: z.union([
        z.strictObject({ before: z.string(), after: z.string() }),
        z.strictObject({ left: z.string(), right: z.string() }),
      ]),
    });
    expect(projectRejectedInput(schema, { sources: {}, pair: {} })).toEqual([
      {
        path: ["sources"],
        reason: "missing_argument",
        expected: [["artifact"], ["members"]],
        message: "Provide artifact, or members.",
      },
      {
        path: ["pair"],
        reason: "missing_argument",
        expected: [
          ["before", "after"],
          ["left", "right"],
        ],
        message: "Provide before and after, or left and right.",
      },
    ]);
    expect(
      projectRejectedInput(schema, {
        sources: { members: 1 },
        pair: { before: "a", after: "b" },
      }),
    ).toEqual([
      {
        path: ["sources", "members"],
        reason: "invalid_type",
        expected: "string",
      },
    ]);
  });

  it("asks for one argument set when the input completes several alternatives", () => {
    const schema = z.strictObject({
      pair: z.union([
        z.strictObject({ before: z.string(), after: z.string() }),
        z.strictObject({
          left: z.string(),
          right: z.string(),
          rules: z.string().optional(),
        }),
      ]),
    });
    const project = (pair: Record<string, unknown>) =>
      projectRejectedInput(schema, { pair });
    const conflict = {
      path: ["pair"],
      reason: "invalid_value",
      expected: [
        ["before", "after"],
        ["left", "right", "rules"],
      ],
      message:
        "Provide only one of these argument sets: before and after, or left and right and rules.",
    };
    expect(
      project({ before: "a", after: "b", left: "c", right: "d", rules: "e" }),
    ).toEqual([conflict]);
    expect(
      project({ left: "c", right: "d", rules: "e", before: "a", after: "b" }),
    ).toEqual([conflict]);
    const input = { pair: { before: "a", after: "b", left: "c", right: "d" } };
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    expect(
      projectFlattenedIssueGroups(parsed.error.issues, input, 32_768),
    ).toEqual(projectInputIssues(parsed.error.issues, input));
    expect(
      projectFlattenedIssueGroups(parsed.error.issues, input, 700),
    ).toBeUndefined();
    expect(project({ before: "a", after: "b", extra: "c" })).toEqual([
      { path: ["pair", "extra"], reason: "unknown_argument" },
    ]);
    expect(project({ before: "a", after: "b", left: "c" })).toEqual([
      { path: ["pair", "left"], reason: "unknown_argument" },
    ]);
    expect(project({ before: 1, after: 2, left: 3, right: 4 })).toEqual([
      {
        path: ["pair"],
        reason: "invalid_value",
        expected: [
          ["before", "after"],
          ["left", "right"],
        ],
        message:
          "Provide only one of these argument sets: before and after, or left and right.",
      },
    ]);
  });

  it("narrows branches when union includes a strict object variant without the discriminator key", () => {
    const schema = z.union([
      z.strictObject({
        kind: z.literal("target"),
        value: z.number(),
      }),
      z.strictObject({
        unrelated: z.string(),
      }),
    ]);
    const input = { kind: "target", value: "not-a-number" };
    const projected = projectRejectedInput(schema, input);
    expect(projected).toEqual([
      {
        path: ["value"],
        reason: "invalid_type",
        expected: "number",
      },
    ]);
  });
});

describe("union branch diagnostic merging", () => {
  it("merges disjoint expected sets at the identical path for homogeneous union failures", () => {
    const peFieldSchema = z.enum(["name", "ordinal", "address", "forwarder"]);
    const elfFieldSchema = z.enum([
      "name",
      "name_bytes_base64",
      "value",
      "size",
      "type",
      "binding",
    ]);
    const schema = z.object({
      fields: z.array(z.union([peFieldSchema, elfFieldSchema])),
    });
    const input = { fields: ["name", "symbol_type"] };
    const projected = projectRejectedInput(schema, input);
    expect(projected).toEqual([
      {
        path: ["fields", 1],
        reason: "invalid_value",
        expected: [
          "name",
          "ordinal",
          "address",
          "forwarder",
          "name_bytes_base64",
          "value",
          "size",
          "type",
          "binding",
        ],
      },
    ]);
  });

  it("merges scalar literal expected values at identical path", () => {
    const schema = z.union([z.literal("alpha"), z.literal("beta")]);
    expect(projectRejectedInput(schema, "gamma")).toEqual([
      {
        path: [],
        reason: "invalid_value",
        expected: ["alpha", "beta"],
      },
    ]);
  });

  it("preserves distinct diagnostic reasons at identical path", () => {
    const schema = z.union([z.number(), z.literal("beta")]);
    expect(projectRejectedInput(schema, "gamma")).toEqual([
      {
        path: [],
        reason: "invalid_type",
        expected: "number",
      },
      {
        path: [],
        reason: "invalid_value",
        expected: ["beta"],
      },
    ]);
  });
});

it("limits cross-kind view guidance to inspect_analysis_view and keeps its public path", () => {
  const operation = "inspect_analysis_view";
  const inputSchema = inspectAnalysisViewInputSchema;
  const input = {
    source: { kind: "retained-evidence", evidence_id: `ev_${"a".repeat(64)}` },
    view: { kind: "javascript", collection: "modules", limit: 40, offset: 0 },
  };
  const parsed = inputSchema.safeParse(input);
  const requestSchema = z.strictObject({
    operation: z.literal(operation),
    input: inputSchema,
  });
  const wrapped = requestSchema.safeParse({ operation, input });
  if (parsed.success || wrapped.success)
    throw new Error("Expected the view to require projection");

  const field = {
    path: ["view", "projection"],
    reason: "invalid_value",
    expected: ["references"],
  };
  const guided = { ...field, message: expect.stringMatching(/page.*modules/i) };
  const direct = projectInputIssues(parsed.error.issues, input, {
    operation,
    schema: inputSchema,
  });
  const enveloped = analysisOperationInputErrorFromIssues(
    operation,
    wrapped.error,
    input,
    requestSchema,
  );
  expect(direct).toContainEqual(guided);
  expect(enveloped.issues).toEqual(direct);
  expect(
    projectInputIssues(parsed.error.issues, input, {
      operation: "other_operation",
      schema: inputSchema,
    }),
  ).toContainEqual(field);
});

describe("discriminated union nested alternatives and budget", () => {
  it("preserves valid discriminator options across nested alternatives before payload narrowing", () => {
    const input = { kind: "node", value: "main", match: "exact" };
    const issues = projectRejectedInput(applicationFeatureSeedSchema, input);
    expect(issues).toEqual([
      {
        path: ["kind"],
        reason: "invalid_value",
        expected: [
          "node-id",
          "route",
          "string",
          "channel",
          "module",
          "native-export",
          "api",
        ],
      },
    ]);
  });

  it("retains missing field diagnostics alongside invalid enums when narrowed to one branch", () => {
    const input = { kind: "node-id", match: "bogus" };
    const issues = projectRejectedInput(applicationFeatureSeedSchema, input);
    expect(issues).toEqual(
      expect.arrayContaining([
        issueAt(["match"], "invalid_value"),
        issueAt(["value"], "missing_argument"),
      ]),
    );
  });

  it("does not emit spurious sibling expected values when a nested alternative accepts a field", () => {
    const input = { kind: "api", value: "foo", case_sensitive: "bad" };
    const issues = projectRejectedInput(applicationFeatureSeedSchema, input);
    expect(issues).toContainEqual(
      issueAt(["case_sensitive"], "invalid_type", { expected: "boolean" }),
    );
    expect(issues.some((issue) => issue.path.join(".") === "value")).toBe(
      false,
    );
  });

  it("enforces projection budget and bounds discriminator candidate key checks", () => {
    const hugeInput: Record<string, unknown> = {
      kind: "unknown_kind",
    };
    for (let i = 0; i < 500; i += 1) {
      hugeInput[`extra_${String(i)}`] = `val_${String(i)}`;
    }
    const parsed = applicationFeatureSeedSchema.safeParse(hugeInput);
    if (parsed.success) throw new Error("expected invalid input");
    const bounded = projectInputIssuesBounded(
      parsed.error.issues,
      hugeInput,
      40,
    );
    expect(bounded.omittedIssueCount).toBeGreaterThan(0);
  });

  it("resolves setting discriminator before payload narrowing on analysis settings input", () => {
    const input = {
      changes: [{ setting: "bogus", action: "set", value: null }],
    };
    const issues = projectRejectedInput(
      updateAnalysisSettingsInputSchema,
      input,
    );
    expect(issues).toContainEqual(
      issueAt(["changes", 0, "setting"], "invalid_value", {
        expected: expect.arrayContaining([
          "asar.max_header_bytes",
          "ghidra.startup_timeout_ms",
          "ghidra.decompile_timeout_seconds",
        ]),
      }),
    );
  });

  it("preserves invalid_type reason when all union variants reject candidate key on type", () => {
    const schema = z.union([
      z.object({ kind: z.string(), foo: z.string() }),
      z.object({ kind: z.number(), bar: z.string() }),
    ]);
    const input = { kind: true };
    const issues = projectRejectedInput(schema, input);
    expect(issues).toContainEqual(issueAt(["kind"], "invalid_type"));
    expect(issues.some((issue) => issue.reason === "invalid_value")).toBe(
      false,
    );
  });
});

describe("union discriminator variant selection and constraint preservation", () => {
  it("respects matched outer discriminator before secondary selector and retains selected branch errors", () => {
    const schema = z.union([
      z.strictObject({
        kind: z.literal("a"),
        mode: z.literal("fast"),
        value: z.string(),
      }),
      z.strictObject({
        kind: z.literal("b"),
        mode: z.literal("slow"),
        count: z.number(),
      }),
    ]);
    const input = { kind: "a", mode: "bogus" };
    const parsed = schema.safeParse(input);
    if (parsed.success) throw new Error("expected invalid input");
    const issues = projectInputIssues(parsed.error.issues, input);
    expect(issues).toEqual(
      expect.arrayContaining([
        issueAt(["mode"], "invalid_value", { expected: ["fast"] }),
        issueAt(["value"], "missing_argument"),
      ]),
    );
    expect(issues.some((issue) => issue.path.join(".") === "count")).toBe(
      false,
    );
    const modeIssue = issues.find((issue) => issue.path.join(".") === "mode");
    expect(modeIssue?.expected).not.toContain("slow");

    const bounded = projectInputIssuesBounded(parsed.error.issues, input, 8192);
    expect(bounded.issues).toEqual(issues);
    expect(bounded.omittedIssueCount).toBe(0);
  });

  it.each(["bogus", "fast"])(
    "preserves non-value discriminator failures before secondary selector %s",
    (mode) => {
      const schema = z.union([
        z.strictObject({
          kind: z.enum(["a", "b"]),
          foo: z.string(),
          mode: z.literal("fast"),
        }),
        z.strictObject({
          kind: z.string().min(5),
          bar: z.string(),
          mode: z.literal("slow"),
        }),
      ]);
      const input = { kind: "x", mode };
      const parsed = schema.safeParse(input);
      if (parsed.success) throw new Error("expected invalid input");
      const issues = projectInputIssues(parsed.error.issues, input);
      expect(issues).toEqual(
        expect.arrayContaining([
          issueAt(["kind"], "invalid_value", { expected: ["a", "b"] }),
          issueAt(["kind"], "out_of_range", { minimum: 5 }),
        ]),
      );
      const bounded = projectInputIssuesBounded(
        parsed.error.issues,
        input,
        8192,
      );
      expect(bounded.issues).toEqual(issues);
      expect(bounded.omittedIssueCount).toBe(0);
    },
  );
});
