import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import { beforeAll, expect, it } from "vitest";

import { createCli } from "../../../src/cli.js";
import { cliCommands } from "../../../src/cli/commandRegistry.js";
import type { CliInstance } from "../../../src/cli/types.js";
import { advertisedOutputPatternViolations } from "../../../src/contracts/advertisedDialect.js";
import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { advertisedOutputJsonSchema } from "../../../src/contracts/toolSchemaMetadata.js";
import { serveInProcessCli } from "../../support/cli/serveInProcessCli.js";

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

const contractByName = new Map<string, (typeof TOOL_CONTRACTS)[number]>(
  TOOL_CONTRACTS.map((contract) => [contract.name, contract] as const),
);

const canonicalOutputSchema = (operation: string): Record<string, unknown> => {
  const contract = contractByName.get(operation);
  if (contract === undefined)
    throw new Error(`Missing canonical contract ${operation}`);
  return advertisedOutputJsonSchema(contract);
};

let cli: CliInstance;

beforeAll(() => {
  cli = createCli();
});

const schemaJson = async (
  command: string,
): Promise<Record<string, unknown>> => {
  const reply = await serveInProcessCli(cli, [
    command,
    "--schema",
    "--format",
    "json",
  ]);
  expect(reply.exitCode).toBe(0);
  return JSON.parse(reply.stdout) as Record<string, unknown>;
};

it("exposes the canonical output schema under the CLI command name for a single-contract command", async () => {
  const document = await schemaJson("inspect-byte-entropy");
  expect(document).toHaveProperty("args.type", "object");
  expect(document).toHaveProperty("options.type", "object");
  expect(document).toHaveProperty("globals.type", "object");

  const outputSchemas = document.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(outputSchemas)).toEqual(["inspect-byte-entropy"]);
  expect(outputSchemas["inspect-byte-entropy"]).toEqual(
    canonicalOutputSchema("inspect_byte_entropy"),
  );
  expect(outputSchemas["inspect-byte-entropy"]?.$schema).toBe(DRAFT_2020_12);

  const alias = await serveInProcessCli(cli, [
    "inspect-byte-entropy",
    "--schema",
    "--json",
  ]);
  expect(alias.exitCode).toBe(0);
  expect(JSON.parse(alias.stdout)).toEqual(document);

  const help = await serveInProcessCli(cli, ["inspect-byte-entropy", "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).not.toContain("outputSchemas");
});

it.for(["default", "toon", "md", "yaml", "jsonl"])(
  "keeps the input-only schema for %s",
  async (format) => {
    const flags = format === "default" ? [] : ["--format", format];
    const result = await serveInProcessCli(cli, [
      "inspect-byte-entropy",
      "--schema",
      ...flags,
    ]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("globals");
    expect(result.stdout).not.toContain("outputSchemas");
  },
);

it("maps routed multi-operation commands by canonical operation name", async () => {
  const analyze = await schemaJson("analyze");
  const analyzeOutputs = analyze.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(analyzeOutputs)).toEqual([
    "analyze_javascript_application",
    "binary_overview",
  ]);
  expect(analyzeOutputs.analyze_javascript_application).toEqual(
    canonicalOutputSchema("analyze_javascript_application"),
  );
  expect(analyzeOutputs.binary_overview).toEqual(
    canonicalOutputSchema("binary_overview"),
  );

  const search = await schemaJson("search");
  const searchOutputs = search.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(searchOutputs)).toEqual([
    "search_strings",
    "search_procedures",
  ]);
  expect(searchOutputs.search_strings).toEqual(
    canonicalOutputSchema("search_strings"),
  );
  expect(searchOutputs.search_procedures).toEqual(
    canonicalOutputSchema("search_procedures"),
  );
});

it("deduplicates single-contract routed commands and exposes document command output schemas", async () => {
  const compared = await schemaJson("compare-web-captures");
  const comparedOutputs = compared.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(comparedOutputs)).toEqual(["compare-web-captures"]);
  expect(comparedOutputs["compare-web-captures"]).toEqual(
    canonicalOutputSchema("compare_web_captures"),
  );

  const traced = await schemaJson("trace-application-feature");
  const tracedOutputs = traced.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(tracedOutputs)).toEqual(["trace-application-feature"]);
  expect(tracedOutputs["trace-application-feature"]).toEqual(
    canonicalOutputSchema("trace_application_feature"),
  );
});

it("keeps shared browser scenario input separate from capture output", async () => {
  const capture = await schemaJson("capture-browser-scenario");
  const validation = await schemaJson("validate-browser-scenario");
  expect(capture.outputSchemas).toEqual({
    "capture-browser-scenario": canonicalOutputSchema(
      "capture_browser_scenario",
    ),
  });
  expect(validation).toHaveProperty("args.type", "object");
  expect(validation).toHaveProperty("globals.type", "object");
  expect(validation).not.toHaveProperty("outputSchemas");
});

it("exposes owned output schemas for hand-built commands that return canonical results", async () => {
  const captured = await schemaJson("capture-process");
  const capturedOutputs = captured.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(capturedOutputs)).toEqual(["capture-process"]);
  expect(capturedOutputs["capture-process"]).toEqual(
    canonicalOutputSchema("capture_process_scenario"),
  );

  const guidance = await schemaJson("guidance");
  const guidanceOutputs = guidance.outputSchemas as Record<
    string,
    Record<string, unknown>
  >;
  expect(Object.keys(guidanceOutputs)).toEqual([
    "search_guidance",
    "read_guidance_section",
  ]);
  expect(guidanceOutputs.search_guidance).toEqual(
    canonicalOutputSchema("search_guidance"),
  );
  expect(guidanceOutputs.read_guidance_section).toEqual(
    canonicalOutputSchema("read_guidance_section"),
  );

  const searchResult = await serveInProcessCli(cli, [
    "guidance",
    "--action",
    "search",
    "--query",
    "entropy",
    "--limit",
    "1",
    "--format",
    "json",
  ]);
  expect(searchResult.exitCode).toBe(0);
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const validateSearch = ajv.compile(
    guidanceOutputs.search_guidance as AnySchema,
  );
  expect(validateSearch(JSON.parse(searchResult.stdout))).toBe(true);
});

it.for([
  "config",
  "doctor",
  "setup",
  "batch",
  "evidence-export",
  "compare",
  "inspect-evidence-bundle",
])(
  "omits outputSchemas for host command %s without an owned output contract",
  async (command) => {
    const document = await schemaJson(command);
    expect(document).toHaveProperty("globals.type", "object");
    expect(document).not.toHaveProperty("outputSchemas");
  },
);

it("validates every emitted CLI output schema against draft 2020-12 and portable patterns", async () => {
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  const compiled = new Map<string, Record<string, unknown>>();
  let checked = 0;
  for (const entry of cliCommands(cli)) {
    const document = await schemaJson(entry.name);
    if (!Object.hasOwn(document, "outputSchemas")) continue;
    const outputSchemas = document.outputSchemas as Record<
      string,
      Record<string, unknown>
    >;
    const keys = Object.keys(outputSchemas);
    expect(keys.length, entry.name).toBeGreaterThan(0);
    for (const [key, schema] of Object.entries(outputSchemas)) {
      expect(schema.$schema, `${entry.name}.${key}`).toBe(DRAFT_2020_12);
      const id = typeof schema.$id === "string" ? schema.$id : undefined;
      const existing = id === undefined ? undefined : compiled.get(id);
      if (existing !== undefined) {
        expect(schema, `${entry.name}.${key}`).toEqual(existing);
      } else {
        expect(
          () => ajv.compile(schema as AnySchema),
          `${entry.name}.${key}`,
        ).not.toThrow();
        if (id !== undefined) compiled.set(id, schema);
      }
      expect(
        advertisedOutputPatternViolations({
          name: key,
          inputSchema: {},
          outputSchema: schema,
        }),
        `${entry.name}.${key}`,
      ).toEqual([]);
      checked += 1;
    }
  }
  expect(checked).toBeGreaterThan(0);
});
