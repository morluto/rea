import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { canonicalOutputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import {
  STDIO_DEFAULT_MAX_BUFFER_SIZE,
  isCallToolResult,
  isJSONRPCResultResponse,
} from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import { MCP_TRANSPORT_EVIDENCE_RECORDS } from "../../../src/domain/analysisErrorPresentation.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import {
  createEvidence,
  parseEvidence,
  type Evidence,
} from "../../../src/domain/evidence.js";
import {
  jsonObjectSchema,
  type JsonValue,
} from "../../../src/domain/jsonValue.js";
import { ok } from "../../../src/domain/result.js";
import { silentLogger } from "../../../src/logger.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { OFFICIAL_TOOL_CONTRACTS } from "../../../src/contracts/officialToolContracts.js";
import type { WithAdmittedAnalysis } from "../../../src/server/analysisAdmission.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { mcpResponseOverflowProjection } from "../../../src/server/ToolResultDelivery.js";
import {
  nodeStringCeilingRecovery,
  stdioResponseBudgetRecovery,
} from "../../../src/config/mcpResponseBudget.js";
import { MINIMUM_RESPONSE_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import {
  MCP_RESULT_STRING_LIMIT,
  NODE_MAX_STRING_LENGTH,
  encodeToolResult,
} from "../../../src/server/toolResultEncoding.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const delivery = createToolResultDelivery(STDIO_DEFAULT_MAX_BUFFER_SIZE);

const provider = { id: "fixture", name: "Fixture", version: "1" };

const callPseudoCode = async (
  payload: string,
  rawResult: JsonValue,
  retained: boolean,
) => {
  const records = new Map<string, Evidence>();
  const recordEvidence = retained
    ? (evidence: Evidence) => {
        records.set(evidence.evidence_id, evidence);
        return ok("added" as const);
      }
    : undefined;
  const server = new EvidenceMcpServer(
    { name: "complete-evidence", version: "1" },
    { capabilities: {} },
    recordEvidence,
    delivery,
  );
  const withAdmittedAnalysis: WithAdmittedAnalysis = async (
    _operationName,
    _signal,
    operation,
  ) =>
    ok(
      await operation({
        execute: () =>
          Promise.resolve(
            ok(createAnalysisExecution(payload, provider, { rawResult })),
          ),
      }),
    );
  registerServiceTools(
    server,
    {
      providerOperations: {
        contracts: OFFICIAL_TOOL_CONTRACTS,
        activeTarget: undefined,
      },
    },
    { logger: silentLogger, recordEvidence, withAdmittedAnalysis },
  );
  const client = new Client(
    { name: "complete-evidence-client", version: "1" },
    { jsonSchemaValidator: createMcpSchemaValidation() },
  );
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const send = serverTransport.send.bind(serverTransport);
  let responseWire = "";
  serverTransport.send = (message, options) => {
    if (isJSONRPCResultResponse(message) && isCallToolResult(message.result))
      responseWire = JSON.stringify(message);
    return send(message, options);
  };
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const advertised = (await client.listTools()).tools.find(
      ({ name }) => name === "procedure_pseudo_code",
    );
    if (advertised === undefined)
      throw new Error("Missing named procedure_pseudo_code output schema");
    const result = await client.callTool({
      name: "procedure_pseudo_code",
      arguments: { detail: "complete", procedure: "main" },
    });
    return {
      result,
      responseWire,
      records,
      outputSchema: jsonObjectSchema.parse(
        canonicalOutputSchema(advertised.name),
      ),
    };
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
};

describe("MCP response budget recovery", () => {
  it("names the stdio setting, floor, restart, and the separate string ceiling", () => {
    const projected = mcpResponseOverflowProjection({
      completed: true,
      constraint: "receive-buffer",
      effectiveResponseBytes: MINIMUM_RESPONSE_BYTES,
      nextStep: "Page the retained result with inspect_analysis_view.",
    });
    expect(NODE_MAX_STRING_LENGTH - MCP_RESULT_STRING_LIMIT).toBe(1024);
    const guidance = stdioResponseBudgetRecovery(
      MINIMUM_RESPONSE_BYTES,
      MCP_RESULT_STRING_LIMIT,
      NODE_MAX_STRING_LENGTH,
    );
    expect(projected.reason).toContain(guidance);
    expect(projected.remediationAction).toContain(guidance);
    expect(projected.reason).toContain(
      "Page the retained result with inspect_analysis_view.",
    );
  });

  it("does not offer REA_MCP_MAX_RESPONSE_BYTES as a way to raise the string ceiling", () => {
    const projected = mcpResponseOverflowProjection({
      completed: false,
      constraint: "string-length",
      effectiveResponseBytes: MINIMUM_RESPONSE_BYTES * 2,
      nextStep: "Narrow the request so its failure reports less.",
    });
    const guidance = nodeStringCeilingRecovery(
      MCP_RESULT_STRING_LIMIT,
      NODE_MAX_STRING_LENGTH,
    );
    expect(projected.reason).toContain(guidance);
    expect(projected.remediationAction).toContain(guidance);
    expect(projected.reason).toContain(
      "Narrow the request so its failure reports less.",
    );
  });

  it("names the smaller read each get_evidence_bundle projection declares, never the CLI", async () => {
    const session = createTestBinarySession(() => {
      throw new Error("Bundle inspection must not start a provider");
    });
    const server = createServer(
      { kind: "session", session },
      { delivery: createToolResultDelivery(8 * 1024) },
    );
    const client = new Client(
      { name: "bundle-overflow", version: "1" },
      { jsonSchemaValidator: createMcpSchemaValidation() },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      for (let index = 0; index < 5; index += 1) {
        const recorded = await client.callTool({
          name: "record_unknown",
          arguments: {
            question: `${String(index)}-${"q".repeat(1800)}`,
            severity: "medium",
            domain: "bundle-overflow",
            required_authority: null,
            required_confidence: "observed",
            required_environment: null,
            recommended_probes: [],
            relationships: [],
          },
        });
        expect(recorded.isError).not.toBe(true);
      }
      const overflowed = async (detail: string) =>
        parseMcpToolError(
          await client.callTool({
            name: "get_evidence_bundle",
            arguments: { detail },
          }),
        ).error;
      const records = await overflowed("records");
      expect(records.details).toMatchObject({
        reported_limits: { next_operation: "get_evidence_bundle" },
      });
      expect(records.remediation.action).toContain(
        MCP_TRANSPORT_EVIDENCE_RECORDS,
      );
      expect(records.remediation.action).toContain(
        stdioResponseBudgetRecovery(
          8 * 1024,
          MCP_RESULT_STRING_LIMIT,
          NODE_MAX_STRING_LENGTH,
        ),
      );
      expect(records.remediation.action).not.toContain("CLI");
    } finally {
      await Promise.all([client.close(), server.close(), session.close()]);
    }
  });
});

describe("large complete Evidence MCP delivery", () => {
  it("delivers two MiB of pseudocode and distinct raw observations with exact wire accounting", async () => {
    const escaped = 'quote" slash\\ control\u0000 newline\n unicode☃';
    const payload = "x".repeat(2 * 1024 * 1024) + escaped;
    const raw = {
      source: "y".repeat(2 * 1024 * 1024) + escaped,
      decoder: "fixture-native-wire",
    };
    const { result, responseWire, outputSchema } = await callPseudoCode(
      payload,
      raw,
      false,
    );
    expect(result.isError).not.toBe(true);
    const evidence = toolContract("procedure_pseudo_code").outputSchema.parse(
      result.structuredContent,
    );
    expect(evidence.normalized_result).toBe(payload);
    expect(evidence.raw_result).toEqual(raw);
    expect(parseEvidence(evidence)).toEqual(evidence);
    expect(evidence).not.toHaveProperty("result");
    expect(evidence).not.toHaveProperty("evidence");
    expect(result.content).toEqual([
      { type: "text", text: JSON.stringify(evidence) },
    ]);
    expect(Buffer.byteLength(responseWire)).toBeLessThan(
      STDIO_DEFAULT_MAX_BUFFER_SIZE,
    );
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    const validate = ajv.compile(outputSchema);
    expect(validate(evidence), JSON.stringify(validate.errors)).toBe(true);
    expect(
      validate({ ...evidence, normalized_result: { unexpected: true } }),
    ).toBe(false);
    expect(
      validate({
        result: payload,
        evidence_id: evidence.evidence_id,
        evidence,
      }),
    ).toBe(false);
    expect(result._meta).toEqual({
      provenance: { untrusted_content: true, source: "analysis_target" },
    });
    const encoded = encodeToolResult(
      jsonObjectSchema.parse(evidence),
      delivery.resultBudgetBytes,
      "structured-and-text",
      toolContract("procedure_pseudo_code").returnsTargetContent,
    );
    if (!encoded.ok)
      throw new Error("Expected complete escaped result delivery");
    expect(encoded.bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
    expect(JSON.parse(responseWire).result.structuredContent).toEqual(evidence);
  });
});

describe("oversized Evidence MCP retention", () => {
  it("reports a true escaped-wire overrun and keeps acknowledged evidence recoverable", async () => {
    const payload = "\u0000".repeat(
      Math.ceil(STDIO_DEFAULT_MAX_BUFFER_SIZE / 20),
    );
    const { result, responseWire, records } = await callPseudoCode(
      payload,
      payload,
      true,
    );
    expect(result.isError).toBe(true);
    expect(result._meta).toEqual({
      provenance: { untrusted_content: true, source: "analysis_target" },
    });
    const limits = z
      .object({
        error: z.object({
          code: z.literal("resource_constraint"),
          details: z.object({
            reported_limits: z.object({
              constraint: z.literal("receive-buffer"),
              evidence_reference: z.object({
                kind: z.literal("retained-evidence"),
                evidence_id: z.string(),
              }),
            }),
          }),
        }),
      })
      .parse(parseMcpToolError(result)).error.details.reported_limits;
    const retained = parseEvidence(
      records.get(limits.evidence_reference.evidence_id),
    );
    expect(retained.normalized_result).toBe(payload);
    expect(retained.raw_result).toBe(payload);
    expect(Buffer.byteLength(responseWire)).toBeLessThan(
      STDIO_DEFAULT_MAX_BUFFER_SIZE,
    );
  });

  it.each([
    ["accesses", "armv7-m"],
    ["arm_entries", "armv7-m"],
    ["riscv_slots", "riscv"],
    ["arm_ar_slots", "arm-a-r"],
    ["avr_slots", "avr"],
    ["m68k_entries", "m68k"],
  ])(
    "pages oversized firmware Evidence via %s (%s)",
    (collection, architecture) => {
      const mmio = collection === "accesses";
      const operation = mmio
        ? "inspect_firmware_mmio"
        : "inspect_firmware_vector_table";
      const kind = mmio ? "firmware-mmio" : "firmware-vector-table";
      const evidence = createEvidence(unknownTarget("not-observed"), provider, {
        operation,
        parameters: {},
        result: { architecture, fixture: "x".repeat(MINIMUM_RESPONSE_BYTES) },
      });
      const retained = createToolResultDelivery(
        MINIMUM_RESPONSE_BYTES,
      ).toEvidenceToolResult(evidence, toolContract(operation), ok("added"));
      expect(retained.isError).toBe(true);
      expect(retained.structuredContent).toHaveProperty(
        "error.details.reported_limits.continuation.arguments.view",
        { kind, collection, limit: 64, offset: 0 },
      );
    },
  );

  it("does not claim retention without a recording acknowledgment", () => {
    const evidence = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "procedure_pseudo_code",
      parameters: {},
      result: "x".repeat(Math.ceil(STDIO_DEFAULT_MAX_BUFFER_SIZE / 2)),
    });
    const detached = delivery.toEvidenceToolResult(
      evidence,
      toolContract("procedure_pseudo_code"),
      undefined,
    );
    expect(detached.isError).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(detached))).toBeLessThan(
      STDIO_DEFAULT_MAX_BUFFER_SIZE,
    );
    const limits = z
      .object({
        error: z.object({
          message: z.string(),
          remediation: z.object({ action: z.string() }),
          details: z.object({
            reported_limits: z.record(z.string(), z.unknown()),
          }),
        }),
      })
      .parse(detached.structuredContent).error;
    const guidance = stdioResponseBudgetRecovery(
      STDIO_DEFAULT_MAX_BUFFER_SIZE,
      MCP_RESULT_STRING_LIMIT,
      NODE_MAX_STRING_LENGTH,
    );
    expect(limits.message).toContain(guidance);
    expect(limits.message).not.toContain("Export retained evidence");
    expect(limits.remediation.action).toContain(guidance);
    expect(limits.details.reported_limits).not.toHaveProperty(
      "evidence_reference",
    );
    expect(limits.details.reported_limits).not.toHaveProperty("next_operation");
    expect(limits.details.reported_limits).toHaveProperty(
      "evidence_id",
      evidence.evidence_id,
    );
  });
});

describe("oversized retained Evidence without an owner view", () => {
  it.each([
    ["session,native", "export_evidence_bundle"],
    ["native", undefined],
  ] as const)(
    "offers retained Evidence recovery available to %s",
    async (families, next) => {
      const root = await createTestTempDirectory(
        "rea-scoped-evidence-recovery-",
      );
      const path = join(root, "strings.bin");
      const strings = Array.from(
        { length: 256 },
        (_, index) =>
          "row " + String(index) + ": " + "readable-text ".repeat(32) + "\0",
      );
      await writeFile(path, strings.join(""));
      const { client, session } = await createApplicationMcpHarness({
        testDelivery: "budgeted",
        serverOptions: {
          environment: { REA_MCP_TOOL_FAMILIES: families },
          delivery: createToolResultDelivery(64 * 1024),
        },
      });
      const refusal = await client.callTool({
        name: "inspect_file_strings",
        arguments: { path, encodings: ["utf-8"], detail: "complete" },
      });
      const { error } = parseMcpToolError(refusal);
      expect(error).toMatchObject({ code: "resource_constraint" });
      const limits = z
        .object({
          evidence_reference: z.object({
            kind: z.literal("retained-evidence"),
            evidence_id: z.string(),
          }),
          next_operation: z.string().optional(),
          continuation: z.unknown().optional(),
        })
        .parse(error.details?.reported_limits);
      expect(
        session.evidenceById(limits.evidence_reference.evidence_id),
      ).toBeDefined();
      expect(limits.next_operation).toBe(next);
      expect(limits.continuation).toBeUndefined();
      if (next !== undefined) {
        const exported = await client.callTool({
          name: next,
          arguments: { path: join(root, "bundle.json") },
        });
        expect(exported.isError).not.toBe(true);
      }
    },
  );
  it("pages the parent record when a selected view has no smaller page", () => {
    const parent = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "analyze_javascript_application",
      parameters: {},
      result: { modules: "x".repeat(96 * 1024) },
    });
    const view = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "analyze_javascript_application",
      parameters: {},
      result: { modules: "y".repeat(96 * 1024) },
    });
    const refusal = createToolResultDelivery(
      64 * 1024,
    ).toSelectedViewToolResult(
      view,
      {
        parent,
        request: {
          kind: "javascript",
          collection: "modules",
          offset: 0,
          limit: 1,
        },
      },
      toolContract("analyze_javascript_application"),
      ok("added"),
    );
    expect(refusal.isError).toBe(true);
    expect(refusal.structuredContent).toMatchObject({
      error: {
        details: {
          reported_limits: {
            evidence_id: view.evidence_id,
            evidence_reference: {
              kind: "retained-evidence",
              evidence_id: parent.evidence_id,
            },
            next_operation: "inspect_analysis_view",
            continuation: {
              name: "inspect_analysis_view",
              arguments: {
                source: {
                  kind: "retained-evidence",
                  evidence_id: parent.evidence_id,
                },
                view: { kind: "evidence-json", offset: 0 },
                retain_page: false,
              },
            },
          },
        },
      },
    });
  });

  it("pages the record as evidence-json with the continuation arguments", async () => {
    const evidence = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "trace_javascript_semantics",
      parameters: {},
      result: { unknowns: "x".repeat(96 * 1024) },
    });
    const refusal = createToolResultDelivery(64 * 1024).toEvidenceToolResult(
      evidence,
      toolContract("trace_javascript_semantics"),
      ok("added"),
    );
    expect(refusal.isError).toBe(true);
    const error = z
      .object({
        error: z.object({
          remediation: z.object({ action: z.string() }),
          details: z.object({
            reported_limits: z.object({
              next_operation: z.string(),
              continuation: z.strictObject({
                name: z.string(),
                arguments: z.strictObject({
                  source: z.strictObject({
                    kind: z.string(),
                    evidence_id: z.string(),
                  }),
                  view: z.strictObject({
                    kind: z.string(),
                    offset: z.number(),
                  }),
                  retain_page: z.boolean(),
                }),
              }),
            }),
          }),
        }),
      })
      .parse(refusal.structuredContent).error;
    const { next_operation, continuation } = error.details.reported_limits;
    expect(next_operation).toBe("inspect_analysis_view");
    expect(continuation).toEqual({
      name: "inspect_analysis_view",
      arguments: {
        source: {
          kind: "retained-evidence",
          evidence_id: evidence.evidence_id,
        },
        view: { kind: "evidence-json", offset: 0 },
        retain_page: false,
      },
    });
    expect(error.remediation.action).toContain("coverage.next_offset");

    const { client, session } = await createApplicationMcpHarness({
      testDelivery: "budgeted",
      serverOptions: { environment: {} },
    });
    expect(session.recordEvidence(evidence).ok).toBe(true);
    const chunks: string[] = [];
    let offset: number | null = 0;
    do {
      const result = await client.callTool({
        name: continuation.name,
        arguments: {
          ...continuation.arguments,
          view: { ...continuation.arguments.view, offset },
        },
      });
      expect(
        result.isError,
        JSON.stringify(result.content).slice(0, 1000),
      ).not.toBe(true);
      const page = parseEvidence(result.structuredContent);
      expect(session.evidenceById(page.evidence_id)).toBeUndefined();
      const view = analysisViewResultSchema.parse(page.normalized_result);
      if (view.kind !== "evidence-json")
        throw new Error("Expected a JSON page");
      expect(view.parent_evidence_id).toBe(evidence.evidence_id);
      chunks.push(view.text);
      offset = view.coverage.next_offset;
    } while (offset !== null);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(JSON.stringify(evidence));
  });
});
