import type { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { expect, onTestFinished, vi } from "vitest";
import { summarizeOverBudgetEvidenceCooperatively } from "../../../src/application/analysisView/AnalysisViewService.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { MINIMUM_RESPONSE_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { analysisViewResultInputError } from "../../../src/domain/analysisView/analysisViewParent.js";
import {
  AGENT_RESULT_BUDGET_SETTING,
  agentBudgetDeliverySchema,
} from "../../../src/domain/agentResultBudget.js";
import { wasmComponentSchema } from "../../../src/domain/wasm/wasmComponent.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import { isRecord } from "../../../src/kernel/isRecord.js";
import { createServer } from "../../../src/server/createServer.js";
import { ToolResultDelivery } from "../../../src/server/ToolResultDelivery.js";
import {
  component,
  componentWithLargeRetainedName,
  externName,
  name,
  representativeComponent,
  section,
  u32,
  vec,
  vecOf,
} from "../../../src/wasm/WasmComponentBinary.fixture.js";
import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { clientProjections } from "../../fixtures/mcpClientProjection.js";
import { testDeliveryEnvironment } from "../../support/completeEvidenceByDefault.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { closedAfterTest } from "../../support/closedAfterTest.js";
import { phaseArrival, settledCause } from "../../support/lifecycleHarness.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";

const componentMcpTest = mcpTest.extend<{
  wasm: {
    client: Client;
    session: ReturnType<typeof createTestBinarySession>;
  };
}>({
  wasm: async ({ mcp }, use) => {
    const session = createTestBinarySession(() => {
      throw new Error("Component decoding must not start a deep provider");
    });
    try {
      const client = await mcp.connect(
        createServer({ kind: "session", session }),
      );
      await use({ client, session });
    } finally {
      await session.close();
    }
  },
});

componentMcpTest(
  "advertises valid schemas and decodes a component through MCP without an active target",
  async ({ wasm: { client, session } }) => {
    const status = await client.callTool({
      name: "binary_session",
      arguments: {},
    });
    expect(
      expandToolAvailability(
        toolContract("binary_session").outputSchema.parse(
          status.structuredContent,
        ).result.tool_availability,
      ),
    ).toContainEqual(
      expect.objectContaining({
        name: "inspect_wasm_component",
        available: true,
        reason: "available",
      }),
    );
    const { ajv, canonicalInputSchema, outputSchema, toolDefinition } =
      await advertisedMcpToolSchemas(client, "inspect_wasm_component");
    expect(
      ajv.validate(canonicalInputSchema, {
        path: "/artifacts/c.wasm",
        execute: true,
      }),
    ).toBe(false);
    expect(toolDefinition.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const root = await createTestTempDirectory("rea-wasm-component-mcp-");
    const path = join(root, "component.wasm");
    await writeFile(path, representativeComponent());
    const response = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path },
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      ajv.validate(outputSchema, response.structuredContent),
      JSON.stringify(ajv.errors),
    ).toBe(true);
    const parsed = toolContract("inspect_wasm_component").outputSchema.parse(
      response.structuredContent,
    );
    const evidence = parseEvidence(parsed);
    expect(evidence.confidence).toBe("observed");
    expect(parsed.normalized_result).toMatchObject({
      validation: "not_performed",
      coverage: { status: "complete", not_decoded: [] },
      components: [
        {
          lifts: [
            {
              exported_as: ["run"],
              core_source: { name: "run", declared_by_module: true },
            },
          ],
          lowers: [
            { component_source: { kind: "import", name: "log" } },
            {
              component_source: {
                kind: "instance-export",
                instance_import: "wasi:fs/types@0.2.0",
              },
            },
          ],
        },
      ],
    });
    expect(session.evidenceById(evidence.evidence_id)).toEqual(evidence);
  },
);

componentMcpTest(
  "reports core modules, malformed components, relationship limits and relative paths as typed MCP errors",
  async ({ wasm: { client } }) => {
    const root = await createTestTempDirectory("rea-wasm-component-mcp-err-");
    const core = join(root, "core.wasm");
    await writeFile(core, Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    const malformed = join(root, "malformed.wasm");
    const malformedBytes = Buffer.from(component([0x07, 0x05, 0x00]));
    await writeFile(malformed, malformedBytes);

    const unsupported = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path: core },
    });
    expect(unsupported.isError).toBe(true);
    expect(parseMcpToolError(unsupported)).toMatchObject({
      error: {
        code: "unsupported_target",
        details: { operation: "inspect_wasm_component", path: core },
        remediation: {
          action: expect.stringContaining("inspect_wasm_artifact"),
        },
      },
    });

    const invalid = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path: malformed },
    });
    expect(parseMcpToolError(invalid)).toMatchObject({
      error: {
        code: "unsupported_target",
        message: expect.stringContaining("at offset 10"),
        details: {
          operation: "inspect_wasm_component",
          failure_kind: "malformed",
          partial_observation: {
            kind: "file-snapshot-hash",
            path: malformed,
            sha256: createHash("sha256").update(malformedBytes).digest("hex"),
            bytes: malformedBytes.length,
          },
        },
      },
    });

    const repeated = join(root, "repeated.wasm");
    await writeFile(
      repeated,
      component(
        section(10, vec([...externName("f".repeat(1 << 20)), 0x01, ...u32(0)])),
        section(
          8,
          vecOf(Array.from({ length: 1_000 }, () => [0x01, 0x00, 0x00, 0x00])),
        ),
      ),
    );
    const oversized = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path: repeated },
    });
    expect(parseMcpToolError(oversized)).toMatchObject({
      error: {
        code: "resource_constraint",
        details: {
          resource: "memory",
          reported_limits: { maximum_relationship_bytes: 8 * 1024 * 1024 },
        },
      },
    });

    const partial = join(root, "partial.wasm");
    await writeFile(partial, component(section(13, [0x00])));
    const decoded = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path: partial },
    });
    expect(
      wasmComponentSchema.parse(
        toolContract("inspect_wasm_component").outputSchema.parse(
          decoded.structuredContent,
        ).normalized_result,
      ).coverage,
    ).toEqual({
      status: "partial",
      not_decoded: [
        {
          component: 0,
          range: { start: 10, end: 11 },
          kind: "unsupported",
          reason: "Unknown section id 13 at offset 10",
        },
      ],
    });

    const relative = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path: "relative.wasm" },
    });
    expect(parseMcpToolError(relative)).toMatchObject({
      error: {
        code: "invalid_request",
        details: {
          issues: [
            {
              path: ["path"],
              message: "must be an absolute local filesystem path",
            },
          ],
        },
      },
    });
  },
);

componentMcpTest(
  "reports the measured size of a component above the input ceiling",
  async ({ wasm: { client } }) => {
    const root = await createTestTempDirectory("rea-wasm-component-size-");
    const path = join(root, "oversized.wasm");
    const observedBytes = 8 * 1024 * 1024 + 1;
    await writeFile(path, component());
    await truncate(path, observedBytes);
    const response = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation: "inspect_wasm_component",
        resource: "file-size",
        reported_limits: { observed_file_bytes: observedBytes },
      },
      remediation: { action: expect.stringContaining("8388608 bytes") },
    });
  },
);

mcpTest.for(["automatic", "retained"] as const)(
  "stops nested component validation when MCP cancels the %s summary",
  async (route, { mcp }) => {
    const names = Array.from(
      { length: 320 },
      (_, index) => `fixture-section-${index}`,
    );
    const path = join(
      await createTestTempDirectory("rea-component-summary-cancel-"),
      "component.wasm",
    );
    await writeFile(
      path,
      component(...names.map((label) => section(0, name(label)))),
    );
    const session = closedAfterTest(
      createTestBinarySession(() => {
        throw new Error("Component decoding must not start a deep provider");
      }),
    );
    let projecting = false;
    const delivery = new ToolResultDelivery(MINIMUM_RESPONSE_BYTES, {
      summarizeEvidence: async (evidence, signal) => {
        projecting = true;
        try {
          return await summarizeOverBudgetEvidenceCooperatively(
            evidence,
            signal,
          );
        } finally {
          projecting = false;
        }
      },
    });
    const client = await mcp.connect(
      createServer(
        { kind: "session", session },
        {
          delivery,
          environment: testDeliveryEnvironment(process.env, "budgeted"),
        },
      ),
      undefined,
      undefined,
      "budgeted",
    );
    const settings = await client.callTool({
      name: "update_analysis_settings",
      arguments: {
        changes: [
          {
            setting: AGENT_RESULT_BUDGET_SETTING,
            action: "set",
            value: 16 * 1024,
          },
        ],
      },
    });
    expect(settings.isError).not.toBe(true);
    const retained =
      route === "retained"
        ? parseEvidence(
            (
              await client.callTool({
                name: "inspect_wasm_component",
                arguments: { path, detail: "complete" },
              })
            ).structuredContent,
          )
        : undefined;
    const recordIds = () =>
      session.recordsForAnalysis().map(({ evidence_id }) => evidence_id);
    const before = recordIds();
    const request =
      retained === undefined
        ? { name: "inspect_wasm_component", arguments: { path } }
        : {
            name: "inspect_analysis_view",
            arguments: {
              source: {
                kind: "retained-evidence",
                evidence_id: retained.evidence_id,
              },
              view: { kind: "summary" },
            },
          };

    const controller = new AbortController();
    const reason = new Error("cancel component summary");
    const observed = observeToolCall(request.name, { kind: "none" });
    const queued = phaseArrival();
    const markers = new Set(names);
    const visited = new Set<string>();
    let armed = true;
    const visit = (value: unknown) => {
      if (
        !armed ||
        (!projecting && route === "automatic") ||
        !isRecord(value) ||
        typeof value.name !== "string" ||
        !markers.has(value.name)
      )
        return;
      if (visited.size === 0) {
        setImmediate(() => controller.abort(reason));
        queued.arrive();
      }
      visited.add(value.name);
    };
    const row =
      wasmComponentSchema.shape.components.element.shape.custom_sections
        .element;
    const parseRow = row._zod.run;
    const scan = vi
      .spyOn(row._zod, "run")
      .mockImplementation((payload, context) => {
        visit(payload.value);
        return parseRow(payload, context);
      });
    const restore = () => {
      armed = false;
      scan.mockRestore();
      observed.restore();
    };
    onTestFinished(() => {
      controller.abort();
      restore();
    });

    const pending = settledCause(
      client.callTool(request, { signal: controller.signal }),
    );
    await queued.reached(pending, "component custom section validation");
    expect.soft(await pending).toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining(reason.message),
    });
    await observed.settled(new Promise<never>(() => undefined), request.name);
    restore();
    expect(visited.size).toBeGreaterThan(0);
    expect.soft(visited.size).toBeLessThan(names.length);
    expect(observed.replies).toEqual([]);
    const parent =
      retained ??
      session
        .recordsForAnalysis()
        .find(({ operation }) => operation === "inspect_wasm_component");
    if (parent === undefined)
      throw new Error("Cancelled summary lost its complete parent");
    expect(
      wasmComponentSchema
        .parse(parent.normalized_result)
        .components[0]?.custom_sections.map(({ name: label }) => label),
    ).toEqual(names);
    expect(recordIds()).toEqual(
      retained === undefined ? [...before, parent.evidence_id] : before,
    );
    await expect(client.ping()).resolves.toEqual({});

    const retry = await client.callTool(request);
    expect(retry.isError).not.toBe(true);
    const summary =
      route === "retained"
        ? retry.structuredContent
        : z.object({ summary: z.unknown() }).parse(clientProjections(retry))
            .summary;
    expect(summary).toMatchObject({
      normalized_result: {
        kind: "summary",
        parent_evidence_id: parent.evidence_id,
        summary: { component_count: 1, coverage_status: "complete" },
      },
    });
  },
);

componentMcpTest(
  "retains canonical validation for malformed inline component summaries",
  async ({ wasm: { client } }) => {
    const path = join(
      await createTestTempDirectory("rea-component-summary-shape-"),
      "component.wasm",
    );
    await writeFile(path, representativeComponent());
    const inspected = await client.callTool({
      name: "inspect_wasm_component",
      arguments: { path, detail: "complete" },
    });
    const parent = parseEvidence(inspected.structuredContent);
    const report = wasmComponentSchema.parse(parent.normalized_result);
    const componentReport = report.components[0];
    if (componentReport === undefined) throw new Error("Expected a component");
    const { start: _start, ...withoutStart } = componentReport;
    for (const invalid of [
      { ...report, components: [] },
      { ...report, components: [withoutStart] },
      {
        ...report,
        components: [
          { ...componentReport, instances: [{ kind: "unknown-variant" }] },
        ],
      },
      {
        ...report,
        components: [
          {
            ...componentReport,
            custom_sections: [
              { name: "fixture", range: { start: 8, end: 10 }, extra: 1 },
            ],
          },
        ],
      },
    ]) {
      const canonical = wasmComponentSchema.safeParse(invalid);
      if (canonical.success) throw new Error("Expected malformed fixture");
      const expected = projectAnalysisError(
        analysisViewResultInputError(invalid, canonical.error),
      );
      const evidence = createEvidence(
        { path, sha256: report.artifact.sha256, format: "file" },
        parent.provider,
        {
          operation: "inspect_wasm_component",
          parameters: { path },
          result: invalid,
          confidence: "observed",
        },
      );
      const response = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: { kind: "inline", evidence },
          view: { kind: "summary" },
        },
      });
      expect(parseMcpToolError(response).error).toMatchObject({
        code: "invalid_request",
        details: { issues: expected.details?.issues },
      });
    }
  },
);

mcpTest(
  "retains and pages the complete large component report through MCP",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("Component decoding must not start a deep provider");
    });
    try {
      const client = await mcp.connect(
        createServer(
          { kind: "session", session },
          {
            environment: {
              ...testDeliveryEnvironment(process.env, "budgeted"),
              REA_MCP_MAX_RESPONSE_BYTES: String(MINIMUM_RESPONSE_BYTES),
            },
          },
        ),
        undefined,
        undefined,
        "budgeted",
      );
      const root = await createTestTempDirectory(
        "rea-wasm-component-mcp-retained-",
      );
      const path = join(root, "component.wasm");
      const nameBytes = 1_850_000;
      const source = componentWithLargeRetainedName(nameBytes);
      await writeFile(path, source);
      const response = await client.callTool({
        name: "inspect_wasm_component",
        arguments: { path },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const { summary, delivery } = z
        .object({
          summary: toolContract("inspect_wasm_component").outputSchema,
          delivery: agentBudgetDeliverySchema,
        })
        .parse(clientProjections(response));
      expect(delivery.complete_bytes).toBeGreaterThan(MINIMUM_RESPONSE_BYTES);
      expect(summary.normalized_result).toMatchObject({
        kind: "summary",
        parent_operation: "inspect_wasm_component",
        parent_evidence_id: delivery.evidence_id,
        summary: { component_count: 1, coverage_status: "complete" },
      });
      const evidence = session.evidenceById(delivery.evidence_id);
      const report = wasmComponentSchema.parse(evidence?.normalized_result);
      expect(report.artifact).toEqual({
        path,
        bytes: source.length,
        sha256: createHash("sha256").update(source).digest("hex"),
      });
      expect(report.components[0]?.custom_sections[0]?.name.length).toBe(
        nameBytes,
      );
      const next = delivery.next;
      if (next === undefined)
        throw new Error("Expected a retained component continuation");
      const page = await client.callTool({
        name: next.operation,
        arguments: next.arguments,
      });
      expect(page.isError, JSON.stringify(page.content)).not.toBe(true);
      expect(page.structuredContent).toMatchObject({
        normalized_result: {
          kind: "evidence-json",
          parent_evidence_id: delivery.evidence_id,
          text: expect.stringContaining("inspect_wasm_component"),
        },
      });

      const refused = await client.callTool({
        name: "inspect_wasm_component",
        arguments: { path, detail: "complete" },
      });
      expect(refused.isError).toBe(true);
      const { error } = parseMcpToolError(refused);
      expect(error).toMatchObject({
        code: "resource_constraint",
        details: {
          reported_limits: {
            boundary: "mcp-response",
            constraint: "receive-buffer",
            evidence_reference: {
              kind: "retained-evidence",
              evidence_id: delivery.evidence_id,
            },
          },
        },
      });
      const { continuation } = z
        .object({
          continuation: z.object({
            name: z.literal("inspect_analysis_view"),
            arguments: toolContract("inspect_analysis_view").inputSchema,
          }),
        })
        .parse(error.details?.reported_limits);
      expect(continuation.arguments.source).toEqual({
        kind: "retained-evidence",
        evidence_id: delivery.evidence_id,
      });
      const recovered = await client.callTool({
        name: continuation.name,
        arguments: continuation.arguments,
      });
      expect(recovered.isError, JSON.stringify(recovered.content)).not.toBe(
        true,
      );
      expect(recovered.structuredContent).toMatchObject({
        normalized_result: {
          kind: "evidence-json",
          parent_evidence_id: evidence?.evidence_id,
        },
      });
    } finally {
      await session.close();
    }
  },
);
