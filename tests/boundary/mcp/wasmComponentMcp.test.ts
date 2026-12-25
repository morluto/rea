import type { Client } from "@modelcontextprotocol/client";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { expect } from "vitest";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { expandToolAvailability } from "../../../src/contracts/toolOutputSchemaPrimitives.js";
import { MINIMUM_RESPONSE_BYTES } from "../../../src/domain/analysisResourceLimits.js";
import { agentBudgetDeliverySchema } from "../../../src/domain/agentResultBudget.js";
import { wasmComponentSchema } from "../../../src/domain/wasm/wasmComponent.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { createServer } from "../../../src/server/createServer.js";
import {
  component,
  componentWithLargeRetainedName,
  externName,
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
import { mcpTest } from "../../support/mcp/mcpFixture.js";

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
