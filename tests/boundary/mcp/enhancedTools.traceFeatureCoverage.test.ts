import { afterEach, describe, expect, it } from "vitest";

import type { AnalysisOperationPort } from "../../../src/ports/AnalysisProvider.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import { EnhancedTools } from "../../../src/application/EnhancedTools.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../../../src/domain/analysisErrorCore.js";
import { err, ok } from "../../../src/domain/result.js";

import { closeEnhancedToolResources, connect } from "./enhancedToolsHarness.js";
import { createFixtureProviderIdentity } from "../../fixtures/analysisExecution.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { noStringInteriorReferences } from "../../fixtures/noStringInteriorReferences.js";

afterEach(closeEnhancedToolResources);

const PROVIDER = createFixtureProviderIdentity();

type Coverage = boolean | undefined;

interface Behavior {
  readonly coverage?: Readonly<Record<string, Coverage>>;
  readonly limitations?: readonly string[];
  readonly duplicateProcedure?: boolean;
  readonly emptyXrefsOf?: string;
  readonly failXrefsOf?: string;
  readonly calls?: string[];
}

const containing = (address: string) => ({
  query_address: address,
  found: false,
  procedure: null,
  reason: "not_in_procedure",
});

const provider = (behavior: Behavior = {}): AnalysisOperationPort => ({
  execute: async (name, arguments_) => {
    const address = String(arguments_.address);
    behavior.calls?.push(`${name}:${address}`);
    switch (name) {
      case "search_strings":
        return ok(
          createAnalysisExecution(
            [
              { address: "0x10", value: "hello" },
              { address: "0x11", value: "hello again" },
            ],
            PROVIDER,
          ),
        );
      case "search_procedures":
        return ok(
          createAnalysisExecution(
            behavior.duplicateProcedure === true
              ? [{ address: "0x10", value: "hello" }]
              : [],
            PROVIDER,
          ),
        );
      case "xrefs": {
        if (address === behavior.failXrefsOf)
          return err(new AnalysisOutputError("xrefs", "provider failed"));
        const reported = behavior.coverage?.[address];
        return ok(
          createAnalysisExecution(
            address === behavior.emptyXrefsOf
              ? []
              : [address === "0x10" ? "0x20" : "0x21"],
            PROVIDER,
            {
              limitations: behavior.limitations ?? [],
              ...(reported === undefined
                ? {}
                : { referencesTruncated: reported }),
            },
          ),
        );
      }
      case "resolve_containing_procedure":
        return ok(createAnalysisExecution(containing(address), PROVIDER));
      case "procedure_references":
        return ok(
          createAnalysisExecution(
            noStringInteriorReferences(
              String(arguments_.procedure),
              Number(arguments_.size),
            ),
            PROVIDER,
          ),
        );
      default:
        throw new Error(`Unexpected operation: ${name}`);
    }
  },
});

type Execute = AnalysisOperationPort["execute"];

const overriding = (
  operation: Parameters<Execute>[0],
  answer: (
    address: string,
    fallback: () => ReturnType<Execute>,
  ) => Awaited<ReturnType<Execute>> | ReturnType<Execute>,
  behavior: Behavior = {},
): AnalysisOperationPort => {
  const baseline = provider(behavior);
  return {
    execute: async (name, input, options) => {
      const fallback = () => baseline.execute(name, input, options);
      return name === operation
        ? answer(String(input.address), fallback)
        : fallback();
    },
  };
};

const unavailableOwner = (
  cleanup?: ConstructorParameters<typeof AnalysisCapabilityUnavailableError>[3],
) =>
  err(
    new AnalysisCapabilityUnavailableError(
      "fixture",
      "resolve_containing_procedure",
      "not supported",
      cleanup,
    ),
  );

const expectedTrace = (
  residual: readonly string[],
  extraMatches: readonly object[] = [],
  emptyReferenceTargets: readonly string[] = [],
) => ({
  query: "hello",
  search_mode: "literal",
  matches: [
    { type: "string", address: "0x10", value: "hello" },
    { type: "string", address: "0x11", value: "hello again" },
    ...extraMatches,
  ],
  references: [
    {
      target_address: "0x10",
      source_address: "0x20",
      containing_procedure: containing("0x20"),
    },
    {
      target_address: "0x11",
      source_address: "0x21",
      containing_procedure: containing("0x21"),
    },
  ].filter(
    ({ target_address }) => !emptyReferenceTargets.includes(target_address),
  ),
  truncated: residual.length > 0,
  residual_unknowns: residual,
});

const unknownFor = (address: string) =>
  `References to ${address} were truncated by the provider; additional references may exist.`;

const trace = async (analysis: AnalysisOperationPort) => {
  const client = await connect(analysis);
  const result = await client.callTool({
    name: "trace_feature",
    arguments: { query: "hello" },
  });
  expect(result.isError).not.toBe(true);
  return result.structuredContent as {
    normalized_result: unknown;
    limitations: string[];
  };
};

it("reports known reference-discovery gaps without claiming truncation or a missing edge", async () => {
  const gap =
    "An unwalked candidate may have outgoing references; its presence does not establish a reference to the selected target.";
  const output = await trace(
    overriding("xrefs", (address, fallback) =>
      address === "0x10"
        ? ok(
            createAnalysisExecution([], PROVIDER, {
              referenceCoverageGaps: [
                { code: "unwalked", scope: "observation", description: gap },
              ],
            }),
          )
        : fallback(),
    ),
  );
  expect(output.normalized_result).toMatchObject({
    truncated: false,
    residual_unknowns: [`References to 0x10: ${gap}`],
    references: [{ target_address: "0x11", source_address: "0x21" }],
  });
});

it("deduplicates an image-wide gap without merging target-specific gaps", async () => {
  const output = await trace(
    overriding("xrefs", async (_, fallback) => {
      const result = await fallback();
      if (!result.ok) return result;
      return ok({
        ...result.value,
        referenceCoverageGaps: [
          {
            code: "missing-relocations",
            scope: "image",
            description: "Image relocation coverage unavailable.",
          },
          {
            code: "unwalked",
            scope: "observation",
            description: "This observation has unwalked sources.",
          },
        ],
      });
    }),
  );
  expect(output.normalized_result).toMatchObject({
    truncated: false,
    residual_unknowns: [
      "Image relocation coverage unavailable.",
      "References to 0x10: This observation has unwalked sources.",
      "References to 0x11: This observation has unwalked sources.",
    ],
  });
});

it("carries reported pointer classifications without inferring other reference kinds", async () => {
  const output = await trace(
    overriding("xrefs", (address, fallback) =>
      address === "0x10"
        ? ok(
            createAnalysisExecution(["0x20"], PROVIDER, {
              referenceClassifications: [
                {
                  sourceAddress: "0x20",
                  targetAddress: "0x10",
                  kind: "stored_pointer",
                  provenance: "chained-fixups",
                  width: 8,
                },
                {
                  sourceAddress: "0x20",
                  targetAddress: "0x99",
                  kind: "stored_pointer",
                  provenance: "other",
                  width: 4,
                },
              ],
            }),
          )
        : fallback(),
    ),
  );
  expect(output.normalized_result).toMatchObject({
    references: [
      {
        source_address: "0x20",
        source_classifications: [
          { kind: "stored_pointer", provenance: "chained-fixups", width: 8 },
        ],
      },
      { source_address: "0x21" },
    ],
  });
});

it("preserves references and explicitly unknown owners without claiming truncation", async () => {
  const output = await trace(
    overriding("resolve_containing_procedure", (address, fallback) =>
      address === "0x20" ? unavailableOwner() : fallback(),
    ),
  );
  expect(output.normalized_result).toMatchObject({
    truncated: false,
    residual_unknowns: [expect.stringContaining("0x20")],
    references: [
      {
        target_address: "0x10",
        source_address: "0x20",
        containing_procedure: {
          query_address: "0x20",
          status: "unavailable",
          provider_id: "fixture",
          reason: "not supported",
        },
      },
      {
        target_address: "0x11",
        source_address: "0x21",
        containing_procedure: containing("0x21"),
      },
    ],
  });
  expect(output.normalized_result).toMatchObject({
    residual_unknowns: [expect.stringContaining("not supported")],
  });
});

it("keeps distinct targets when a capped reference source has an unavailable owner", async () => {
  const calls: string[] = [];
  const baseline = provider({ duplicateProcedure: true, calls });
  const output = await trace({
    execute: async (operation, input, options) => {
      if (operation === "xrefs") {
        calls.push(`xrefs:${String(input.address)}`);
        return ok(
          createAnalysisExecution(["0x20"], PROVIDER, {
            referencesTruncated: input.address === "0x10",
          }),
        );
      }
      if (operation === "resolve_containing_procedure") {
        calls.push(`resolve_containing_procedure:${String(input.address)}`);
        return unavailableOwner();
      }
      return baseline.execute(operation, input, options);
    },
  });

  expect(calls.filter((call) => call.startsWith("xrefs:"))).toEqual([
    "xrefs:0x10",
    "xrefs:0x11",
  ]);
  expect(
    calls.filter((call) => call.startsWith("resolve_containing_procedure:")),
  ).toEqual(["resolve_containing_procedure:0x20"]);
  expect(output.normalized_result).toMatchObject({
    truncated: true,
    residual_unknowns: [
      expect.stringContaining("0x10"),
      expect.stringContaining("0x20"),
    ],
    references: [
      {
        target_address: "0x10",
        source_address: "0x20",
        containing_procedure: {
          status: "unavailable",
          reason: "not supported",
        },
      },
      {
        target_address: "0x11",
        source_address: "0x20",
        containing_procedure: {
          status: "unavailable",
          reason: "not supported",
        },
      },
    ],
  });
});

it.each([false, true])(
  "retains incomplete cleanup from an unavailable owner lookup (cancelled: %s)",
  async (cancelled) => {
    const controller = new AbortController();
    const result = await new EnhancedTools(
      overriding("resolve_containing_procedure", () => {
        if (cancelled) controller.abort();
        return unavailableOwner({
          cleanup: { reason: "cleanup failed", resources: ["owned worker"] },
        });
      }),
    ).execute("trace_feature", { query: "hello" }, controller.signal);
    if (result.ok) throw new Error("expected the cleanup failure");
    expect(result.error.cleanupIncomplete).toBe(true);
  },
);

it("preserves cancellation that arrives during an unavailable owner lookup", async () => {
  const controller = new AbortController();
  const reason = { request: "cancel during owner lookup" };
  const result = await new EnhancedTools(
    overriding("resolve_containing_procedure", () => {
      controller.abort(reason);
      return unavailableOwner();
    }),
  ).execute("trace_feature", { query: "hello" }, controller.signal);
  if (result.ok) throw new Error("expected cancellation");
  expect(result.error._tag).toBe("AnalysisCancelledError");
  expect(result.error.cause).toBe(reason);
});

describe("trace_feature reference coverage", () => {
  it("reports the address-only scope when a match has no references", async () => {
    const output = await trace(provider({ emptyXrefsOf: "0x10" }));

    expect(output.normalized_result).toEqual(expectedTrace([], [], ["0x10"]));
    expect(output.limitations).toContainEqual(
      expect.stringMatching(
        /start address.*rest of a matched string.*bytes of procedures are not covered.*truncated: false/u,
      ),
    );
  });

  const capped = [unknownFor("0x10")];
  const duplicate = [{ type: "procedure", address: "0x10", value: "hello" }];

  it.each<[string, Behavior, Parameters<typeof expectedTrace>]>([
    [
      "marks only the capped target",
      { coverage: { "0x10": true, "0x11": false } },
      [capped],
    ],
    [
      "keeps an empty capped page unknown",
      { coverage: { "0x10": true, "0x11": false }, emptyXrefsOf: "0x10" },
      [capped, [], ["0x10"]],
    ],
    [
      "does not carry a cap to a target that reports nothing",
      { coverage: { "0x10": true } },
      [capped],
    ],
    [
      "reports a capped target once when it is matched twice",
      { coverage: { "0x10": true }, duplicateProcedure: true },
      [capped, duplicate],
    ],
    [
      "stays complete when the provider reports no cap",
      { coverage: { "0x10": false, "0x11": false } },
      [[]],
    ],
    [
      "does not infer a cap from limitation text",
      {
        limitations: ["Upstream xrefs_to capped results at 1000 references."],
      },
      [[]],
    ],
  ])("%s", async (_, behavior, expected) => {
    const output = await trace(provider(behavior));
    expect(output.normalized_result).toEqual(expectedTrace(...expected));
  });

  it("resolves the containing procedure of a repeated reference source once", async () => {
    const calls: string[] = [];
    const output = await trace(provider({ duplicateProcedure: true, calls }));

    expect(
      calls.filter((call) => call.startsWith("resolve_containing_procedure:")),
      "the source 0x20 is referenced by two matches of the same address and resolved once",
    ).toEqual([
      "resolve_containing_procedure:0x20",
      "resolve_containing_procedure:0x21",
    ]);
    expect(
      output.normalized_result,
      "each target's reference set is reported once with its containing procedure",
    ).toEqual(expectedTrace([], duplicate));
  });

  it("fails the trace when a references read fails and reads nothing further", async () => {
    const calls: string[] = [];
    const result = await new EnhancedTools(
      provider({ failXrefsOf: "0x10", calls }),
    ).execute("trace_feature", { query: "hello" });

    expect(result.ok).toBe(false);
    expect(
      calls.filter((call) => call.startsWith("xrefs:")),
      "the next target is not read after the failure",
    ).toEqual(["xrefs:0x10"]);
  });

  it("stops without reading references when the trace is cancelled", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    controller.abort();
    const result = await new EnhancedTools(provider({ calls })).execute(
      "trace_feature",
      { query: "hello" },
      controller.signal,
    );

    expect(result.ok).toBe(false);
    expect(calls.filter((call) => call.startsWith("xrefs:"))).toEqual([]);
  });
});

it("preserves string search qualifications in trace matches without fabricating them for procedures", async () => {
  const row = {
    address: "0x10",
    value: "hello",
    provider_value: "provider display",
    decoding: { available: false, reason: "Typed bytes were unavailable." },
    string: {
      encoding: "utf-8",
      encoding_status: "inferred",
      termination: "missing",
      byte_length: 5,
    },
  } as const;
  const output = await trace(
    overriding(
      "search_strings",
      () => ok(createAnalysisExecution([row], PROVIDER)),
      { duplicateProcedure: true },
    ),
  );
  expect(output.normalized_result).toMatchObject({
    matches: [
      { ...row, type: "string" },
      { type: "procedure", address: "0x10", value: "hello" },
    ],
  });
  expect(
    (output.normalized_result as { matches: object[] }).matches[1],
  ).not.toHaveProperty("string");
});

it("retains each same-address string encoding and reuses the address reference observation", async () => {
  const calls: string[] = [];
  const rows = ["ascii", "utf8", "utf16"].map((encoding) => ({
    address: "0x10",
    value: "hello",
    string: {
      encoding,
      encoding_status: "observed" as const,
      termination: "present_or_not_required" as const,
      byte_length: encoding === "utf16" ? 12 : 6,
    },
  }));
  const output = await trace(
    overriding(
      "search_strings",
      () => ok(createAnalysisExecution(rows, PROVIDER)),
      { calls },
    ),
  );
  expect(output.normalized_result).toMatchObject({
    matches: rows.map((row) => ({ ...row, type: "string" })),
    references: [
      {
        target_address: "0x10",
        source_address: "0x20",
        containing_procedure: containing("0x20"),
      },
    ],
  });
  expect(calls.filter((call) => call.startsWith("xrefs:"))).toEqual([
    "xrefs:0x10",
  ]);
  expect(
    calls.filter((call) => call.startsWith("resolve_containing_procedure:")),
  ).toEqual(["resolve_containing_procedure:0x20"]);
});

it("keeps duplicate reference rows reported by one provider observation", async () => {
  const output = await trace(
    overriding("xrefs", () =>
      ok(createAnalysisExecution(["0x20", "0x20"], PROVIDER)),
    ),
  );
  expect(output.normalized_result).toMatchObject({
    references: ["0x10", "0x10", "0x11", "0x11"].map((address) => ({
      target_address: address,
      source_address: "0x20",
      containing_procedure: containing("0x20"),
    })),
  });
});

it.each([
  null,
  {},
  { query_address: "0x20", found: true, procedure: null },
  { query_address: "0x20", found: false, procedure: null },
])(
  "returns a typed failure for malformed trace reference resolution: %j",
  async (resolution) => {
    const client = await connect(
      overriding("resolve_containing_procedure", () =>
        ok(createAnalysisExecution(resolution, PROVIDER)),
      ),
    );
    const result = await client.callTool({
      name: "trace_feature",
      arguments: { query: "hello" },
    });
    expect(JSON.stringify(result.content)).not.toContain(
      "Output validation error",
    );
    expect(parseMcpToolError(result).error).toMatchObject({
      code: "unreadable_output",
      details: { operation: "resolve_containing_procedure" },
    });
  },
);

it("retains a validated containing procedure and its unavailable body facts", async () => {
  const resolution = {
    query_address: "0x20",
    found: true,
    procedure: {
      address: "0x20",
      name: "hello_caller",
      classification: null,
      body: { available: false, reason: "Provider has no function ranges." },
    },
  } as const;
  const output = await trace(
    overriding("resolve_containing_procedure", (address) =>
      ok(
        createAnalysisExecution(
          { ...resolution, query_address: address },
          PROVIDER,
        ),
      ),
    ),
  );
  expect(output.normalized_result).toMatchObject({
    references: [
      { source_address: "0x20", containing_procedure: resolution },
      {
        source_address: "0x21",
        containing_procedure: { ...resolution, query_address: "0x21" },
      },
    ],
  });
});
