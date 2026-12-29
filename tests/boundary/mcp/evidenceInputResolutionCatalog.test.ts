import { expect, it } from "vitest";
import { z } from "zod";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { createEvidence, type Evidence } from "../../../src/domain/evidence.js";
import { getEvidenceInputContract } from "../../../src/domain/evidenceInputContract.js";
import { ok } from "../../../src/domain/result.js";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";

const missingId = (index: number): string =>
  `ev_${index.toString(16).padStart(64, "f")}`;
const missing = (index: number) => ({
  kind: "retained-evidence",
  evidence_id: missingId(index),
});

const SOURCE_INPUTS: Readonly<Record<string, unknown>> = {
  compare_wasm_interfaces: {
    left: missing(0),
    right: missing(1),
    scope: "both",
  },
  export_web_scripts: {
    capture: missing(0),
    output_directory: "/rea-evidence-catalog/never-created",
  },
};

const withMissingSources = (
  contract: (typeof TOOL_CONTRACTS)[number],
  input: unknown,
): {
  readonly input: unknown;
  readonly sources: ReadonlySet<string>;
  readonly first: string | undefined;
} => {
  const evidence = getEvidenceInputContract(contract.inputSchema);
  const framed = evidence.frameSchema.safeParse(input);
  const sources = new Set<string>();
  if (!framed.success) return { input, sources, first: undefined };
  const replaced = evidence.resolve(framed.data, () => {
    const reference = missing(sources.size);
    sources.add(reference.evidence_id);
    return ok(reference);
  });
  return {
    input: replaced.ok ? replaced.value : input,
    sources,
    first: [...sources][0],
  };
};

it("resolves every declared Evidence input through the shared resolver", async () => {
  const { client } = await createApplicationMcpHarness();
  const contracts = TOOL_CONTRACTS.filter(
    ({ inputSchema }) => getEvidenceInputContract(inputSchema).hasEvidence,
  );
  expect(contracts.map(({ name }) => name)).toEqual(
    expect.arrayContaining(Object.keys(SOURCE_INPUTS)),
  );
  const failures: string[] = [];
  for (const contract of contracts) {
    const candidates = [
      ...(SOURCE_INPUTS[contract.name] === undefined
        ? []
        : [SOURCE_INPUTS[contract.name]]),
      ...contract.examples.map(({ input }) => input),
    ];
    const selected = candidates
      .map((input) => withMissingSources(contract, input))
      .find(({ sources }) => sources.size > 0);
    if (selected === undefined) {
      failures.push(`${contract.name}: no input selects an Evidence source`);
      continue;
    }
    const response = await client.callTool({
      name: contract.name,
      arguments: selected.input as Record<string, unknown>,
    });
    if (response.isError !== true) {
      failures.push(`${contract.name}: admitted a missing reference`);
      continue;
    }
    const { error } = parseMcpToolError(response);
    const details: Readonly<Record<string, unknown>> = error.details ?? {};
    if (details.evidence_id !== selected.first || details.reason !== "missing")
      failures.push(`${contract.name}: ${error.code} ${error.message}`);
  }
  expect(failures).toEqual([]);
});

const isInlineEvidence = (source: unknown): source is Evidence =>
  typeof source === "object" &&
  source !== null &&
  "evidence_id" in source &&
  "normalized_result" in source;

const pathTo = (
  value: unknown,
  selected: unknown,
): readonly (string | number)[] | undefined => {
  if (value === selected) return [];
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, member] of Object.entries(value)) {
    const rest = pathTo(member, selected);
    if (rest !== undefined)
      return [Array.isArray(value) ? Number(key) : key, ...rest];
  }
  return undefined;
};

const withFirstSource = (
  contract: (typeof TOOL_CONTRACTS)[number],
  substitute: (source: Evidence) => unknown,
) => {
  const evidence = getEvidenceInputContract(contract.inputSchema);
  for (const { input } of contract.examples) {
    const framed = evidence.frameSchema.safeParse(input);
    if (!framed.success) continue;
    let substituted: unknown;
    const replaced = evidence.resolve(framed.data, (source) => {
      if (substituted !== undefined || !isInlineEvidence(source))
        return ok(source);
      substituted = substitute(source);
      return ok(substituted);
    });
    if (replaced.ok && substituted !== undefined)
      return {
        arguments: replaced.value as Record<string, unknown>,
        selection: pathTo(replaced.value, substituted),
      };
  }
  return undefined;
};

const issuePaths = z.object({
  issues: z.array(
    z.object({ path: z.array(z.union([z.string(), z.number()])) }),
  ),
});

const unrelated = createEvidence(
  unknownTarget("not-observed"),
  { id: "fixture", name: "Fixture", version: "1" },
  { operation: "observe", parameters: {}, result: {} },
);

it("refuses altered and unrelated inline Evidence before any tool records a result", async () => {
  const { client, session } = await createApplicationMcpHarness();
  const checked: string[] = [];
  for (const contract of TOOL_CONTRACTS) {
    const { name } = contract;
    const altered = withFirstSource(contract, (source) => ({
      ...source,
      normalized_result: { altered: true },
    }));
    const foreign = withFirstSource(contract, () => unrelated);
    if (altered === undefined || foreign?.selection === undefined) continue;
    checked.push(name);
    const integrity = parseMcpToolError(
      await client.callTool({ name, arguments: altered.arguments }),
    ).error;
    if (name === "reconcile_javascript_runtime")
      expect(integrity, name).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [{ path: [...(altered.selection ?? []), "evidence_id"] }],
        },
      });
    else
      expect(integrity, name).toMatchObject({
        code: "evidence_integrity_mismatch",
        details: { issue_path: ["evidence_id"] },
      });
    const request = parseMcpToolError(
      await client.callTool({ name, arguments: foreign.arguments }),
    ).error;
    expect(request, name).toMatchObject({
      code: "invalid_request",
      details: { operation: name },
    });
    const { issues } = issuePaths.parse(request.details);
    expect(issues[0]?.path.slice(0, foreign.selection.length), name).toEqual(
      foreign.selection,
    );
  }
  expect(checked).toEqual(
    expect.arrayContaining([
      "build_call_path",
      "compare_application_versions",
      "compare_functions",
      "compare_managed_members",
      "compare_process_captures",
      "correlate_static_and_runtime",
      "import_managed_reconstruction",
      "project_android_application_graph",
      "project_managed_application_graph",
      "reconcile_javascript_runtime",
      "trace_application_feature",
      "verify_managed_native_boundaries",
    ]),
  );
  expect(session.exportEvidenceBundle()).toMatchObject({
    records: [],
    unknowns: [],
  });
});
