import { advertisedMcpToolSchemas } from "../../fixtures/advertisedMcpTool.js";
import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { z } from "zod";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { EvidenceMcpServer } from "../../../src/server/EvidenceMcpServer.js";
import { registerServiceTools } from "../../../src/server/serviceToolBindings.js";
import { createToolResultDelivery } from "../../../src/server/toolResult.js";
import { DevicetreeProvider } from "../../../src/firmware/devicetree/DevicetreeProvider.js";
import { DevicetreeService } from "../../../src/application/binaryDiagnostics/DevicetreeService.js";
import { silentLogger } from "../../../src/logger.js";
import type { Evidence } from "../../../src/domain/evidence.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import {
  cells,
  devicetreeFixture,
  type FixtureNode,
  dtString,
} from "../../../src/domain/firmware/devicetree.fixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { mcpTest } from "../../support/mcp/mcpFixture.js";

const createDtbServer = (
  session: ReturnType<typeof createTestBinarySession>,
) => {
  const service = new DevicetreeService(new DevicetreeProvider());
  onTestFinished(() => service.close());
  const record = (evidence: Evidence) => session.recordEvidence(evidence);
  const lookup = (id: string) => session.evidenceById(id);
  const server = new EvidenceMcpServer(
    { name: "dtb-boundary", version: "1" },
    {},
    record,
    createToolResultDelivery(undefined),
  );
  registerServiceTools(
    server,
    { devicetree: service },
    { logger: silentLogger, recordEvidence: record, evidenceById: lookup },
  );
  registerServiceTools(
    server,
    { analysisView: {} },
    { logger: silentLogger, evidenceById: lookup, recordEvidence: record },
  );
  return server;
};

mcpTest(
  "inspects DTB and pages retained properties without reopening the file",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("DTB inspection must not start an engine");
    });
    const client = await mcp.connect(createDtbServer(session));
    try {
      const schemas = await advertisedMcpToolSchemas(
        client,
        "inspect_devicetree",
      );
      const root = await createTestTempDirectory("rea-dtb-mcp-");
      const path = join(root, "board.dtb");
      await writeFile(path, devicetreeFixture());
      const response = await client.callTool(
        { name: "inspect_devicetree", arguments: { path, detail: "summary" } },
        { toolDefinition: schemas.toolDefinition },
      );
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const result = toolContract("inspect_devicetree").outputSchema.parse(
        response.structuredContent,
      ).normalized_result;
      if (!("parent_evidence_id" in result))
        throw new Error("Expected summary view");
      expect(result.summary).toMatchObject({
        reservation_count: 1,
        reference_count: 2,
        unresolved_reference_count: 1,
      });
      await unlink(path);
      const source = {
        kind: "retained-evidence",
        evidence_id: result.parent_evidence_id,
      } as const;
      const page = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source,
          view: {
            kind: "devicetree",
            collection: "properties",
            path: "/serial@1000",
            offset: 0,
            limit: 1,
          },
        },
      });
      expect(page.isError, JSON.stringify(page)).not.toBe(true);
      expect(page.structuredContent).toMatchObject({
        normalized_result: {
          kind: "devicetree",
          items: [
            {
              name: "reg",
              source_index: 0,
              derived: {
                confidence: "derived",
                reg: [{ address: "0x1000", size: "0x100" }],
              },
            },
          ],
        },
      });
      const reservations = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source,
          view: { kind: "devicetree", collection: "reservations", limit: 1 },
        },
      });
      expect(reservations.isError, JSON.stringify(reservations)).not.toBe(true);
      expect(reservations.structuredContent).toMatchObject({
        normalized_result: {
          kind: "devicetree",
          items: [{ address: "0x80000000", size: "0x1000", source_index: 0 }],
          coverage: { total: 1, next_offset: null },
        },
      });

      for (const [selection, message] of [
        [
          { collection: "properties" },
          "A properties page requires an exact node path.",
        ],
        [
          { collection: "properties", path: "/missing" },
          "The selected node path is absent from this Evidence.",
        ],
        [
          { collection: "reservations", path: "/" },
          "path selects only nodes or properties.",
        ],
      ] as const) {
        const refused = await client.callTool({
          name: "inspect_analysis_view",
          arguments: { source, view: { kind: "devicetree", ...selection } },
        });
        expect(parseMcpToolError(refused).error).toMatchObject({
          code: "invalid_request",
          details: {
            issues: [{ path: ["view"], reason: "invalid_value", message }],
          },
        });
      }
    } finally {
      await session.close();
    }
  },
);
mcpTest(
  "pages nodes without repeating a large bootargs summary",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("DTB inspection must not start an engine");
    });
    const client = await mcp.connect(createDtbServer(session));
    try {
      const root = await createTestTempDirectory("rea-dtb-mcp-bootargs-");
      const path = join(root, "board.dtb");
      // Quotes double under JSON escaping; the value must not ride on every page.
      const bootargs = '"'.repeat(3 * 1024 * 1024);
      await writeFile(
        path,
        devicetreeFixture({
          name: "",
          children: [
            { name: "chosen", properties: { bootargs: dtString(bootargs) } },
          ],
        }),
      );
      const response = await client.callTool({
        name: "inspect_devicetree",
        arguments: { path, detail: "summary", max_file_bytes: 16777216 },
      });
      // The complete summary exceeds the response budget; its retained parent
      // must still page, so pages cannot repeat the summary strings.
      const { error } = parseMcpToolError(response);
      expect(error.code).toBe("resource_constraint");
      const receipt = session.evidenceById(
        z
          .object({ evidence_id: z.string() })
          .parse(error.details?.reported_limits).evidence_id,
      );
      const evidenceId = z
        .object({ parent_evidence_id: z.string() })
        .parse(receipt?.normalized_result).parent_evidence_id;
      const nodes = (filter: { path?: string } = {}) =>
        client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source: { kind: "retained-evidence", evidence_id: evidenceId },
            view: {
              kind: "devicetree",
              collection: "nodes",
              limit: 2,
              ...filter,
            },
          },
        });
      const page = await nodes();
      expect(page.isError, JSON.stringify(page).slice(0, 4000)).not.toBe(true);
      expect(JSON.stringify(page).length).toBeLessThan(65536);
      expect(page.structuredContent).toMatchObject({
        normalized_result: {
          kind: "devicetree",
          devicetree: { alias_count: 0, reference_count: 0 },
          items: [{ path: "/" }, { path: "/chosen", property_count: 1 }],
        },
      });
      expect(
        (await nodes({ path: "/chosen" })).structuredContent,
      ).toMatchObject({
        normalized_result: {
          items: [{ path: "/chosen", property_count: 1, source_index: 1 }],
          coverage: { total: 1 },
        },
      });
    } finally {
      await session.close();
    }
  },
);
mcpTest(
  "keeps a malformed canonical phandle unresolved in retained reference pages",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("DTB inspection must not start an engine");
    });
    const client = await mcp.connect(createDtbServer(session));
    try {
      const root = await createTestTempDirectory("rea-dtb-mcp-phandle-");
      const path = join(root, "board.dtb");
      await writeFile(
        path,
        devicetreeFixture({
          name: "",
          children: [
            {
              name: "target",
              properties: { phandle: cells(1, 2), "linux,phandle": cells(3) },
            },
            { name: "consumer", properties: { "interrupt-parent": cells(3) } },
          ],
        }),
      );
      const response = await client.callTool({
        name: "inspect_devicetree",
        arguments: { path, detail: "summary" },
      });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const result = toolContract("inspect_devicetree").outputSchema.parse(
        response.structuredContent,
      ).normalized_result;
      if (!("parent_evidence_id" in result))
        throw new Error("Expected summary view");
      expect(result.summary.unresolved_reference_count).toBe(1);
      await unlink(path);
      const page = await client.callTool({
        name: "inspect_analysis_view",
        arguments: {
          source: {
            kind: "retained-evidence",
            evidence_id: result.parent_evidence_id,
          },
          view: { kind: "devicetree", collection: "references" },
        },
      });
      expect(page.isError, JSON.stringify(page)).not.toBe(true);
      expect(page.structuredContent).toMatchObject({
        normalized_result: {
          devicetree: { unresolved_reference_count: 1 },
          items: [
            {
              source: "/consumer",
              property: "interrupt-parent",
              phandle: 3,
              target: null,
            },
          ],
        },
      });
    } finally {
      await session.close();
    }
  },
);
mcpTest("rejects relative paths and unsupported versions", async ({ mcp }) => {
  const session = createTestBinarySession(() => {
    throw new Error("No engine");
  });
  const client = await mcp.connect(createDtbServer(session));
  try {
    const response = await client.callTool({
      name: "inspect_devicetree",
      arguments: { path: "board.dtb" },
    });
    expect(parseMcpToolError(response).error).toMatchObject({
      code: "invalid_request",
    });
    const root = await createTestTempDirectory("rea-dtb-mcp-version-");
    const path = join(root, "board.dtb");
    await writeFile(path, devicetreeFixture(undefined, 18, 18));
    const unsupported = await client.callTool({
      name: "inspect_devicetree",
      arguments: { path },
    });
    expect(parseMcpToolError(unsupported).error).toMatchObject({
      code: "unsupported_target",
    });
  } finally {
    await session.close();
  }
});
mcpTest(
  "names the per-call budget that stopped an inspection in details.limit",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("No engine");
    });
    const client = await mcp.connect(createDtbServer(session));
    try {
      const root = await createTestTempDirectory("rea-dtb-mcp-limit-");
      const path = join(root, "board.dtb");
      await writeFile(path, devicetreeFixture());
      const refusal = async (
        budgets: Record<string, unknown>,
      ): Promise<unknown> =>
        parseMcpToolError(
          await client.callTool({
            name: "inspect_devicetree",
            arguments: { path, ...budgets },
          }),
        ).error.details?.limit;
      expect(await refusal({ max_nodes: 1 })).toEqual({
        control_kind: "parameter",
        parameter: "max_nodes",
        effective_value: 1,
        unit: "count",
        minimum: 1,
        maximum: 65536,
        default_value: 8192,
        applies_at: "next_call",
      });
      expect(await refusal({ max_file_bytes: 40 })).toMatchObject({
        parameter: "max_file_bytes",
        effective_value: 40,
        unit: "bytes",
        default_value: 4194304,
      });
      expect(await refusal({ max_decoded_bytes: 1024 })).toMatchObject({
        parameter: "max_decoded_bytes",
        effective_value: 1024,
        maximum: 256 * 1024 * 1024,
        default_value: 32 * 1024 * 1024,
      });
      const admitted = await client.callTool({
        name: "inspect_devicetree",
        arguments: { path, max_nodes: 65536, detail: "summary" },
      });
      expect(admitted.isError, JSON.stringify(admitted)).not.toBe(true);

      let deep: FixtureNode = { name: "leaf" };
      for (let depth = 0; depth < 257; depth += 1)
        deep = { name: "n", children: [deep] };
      const deepPath = join(root, "deep.dtb");
      await writeFile(
        deepPath,
        devicetreeFixture({ name: "", children: [deep] }),
      );
      const atCeiling = parseMcpToolError(
        await client.callTool({
          name: "inspect_devicetree",
          arguments: { path: deepPath, max_depth: 256, detail: "summary" },
        }),
      ).error;
      // At the schema maximum the reason states the fact only, so it cannot
      // contradict the remediation that says the limit cannot be raised.
      expect(atCeiling).toMatchObject({
        code: "resource_constraint",
        message: "Devicetree exceeds max_depth (256).",
        remediation: {
          action: expect.stringContaining(
            "max_depth is already at its maximum (1..256)",
          ),
        },
        details: { limit: { parameter: "max_depth", effective_value: 256 } },
      });
    } finally {
      await session.close();
    }
  },
);

for (const { textLength, pageLengths } of [
  { textLength: 1_500_000, pageLengths: [1, 1, 1] },
  { textLength: 200_000, pageLengths: [2, 1] },
]) {
  mcpTest(
    `continues retained property pages with ${String(textLength)} characters per property`,
    async ({ mcp }) => {
      const session = createTestBinarySession(() => {
        throw new Error("DTB inspection must not start an engine");
      });
      const client = await mcp.connect(createDtbServer(session));
      try {
        const path = join(
          await createTestTempDirectory("rea-dtb-large-page-"),
          "board.dtb",
        );
        const text = '"'.repeat(textLength);
        const value = dtString(text);
        const names = ["compatible", "model", "status"];
        await writeFile(
          path,
          devicetreeFixture({
            name: "",
            children: [
              {
                name: "device",
                properties: { compatible: value, model: value, status: value },
              },
            ],
          }),
        );
        const response = await client.callTool({
          name: "inspect_devicetree",
          arguments: { path, detail: "summary", max_file_bytes: 16777216 },
        });
        expect(response.isError).not.toBe(true);
        const result = toolContract("inspect_devicetree").outputSchema.parse(
          response.structuredContent,
        ).normalized_result;
        if (!("parent_evidence_id" in result))
          throw new Error("Expected summary");
        await unlink(path);

        let offset = 0;
        for (const pageLength of pageLengths) {
          const reply = await client.callTool({
            name: "inspect_analysis_view",
            arguments: {
              source: {
                kind: "retained-evidence",
                evidence_id: result.parent_evidence_id,
              },
              view: {
                kind: "devicetree",
                collection: "properties",
                path: "/device",
                limit: 3,
                offset,
              },
            },
          });
          expect(
            reply.isError,
            JSON.stringify(reply.structuredContent).slice(0, 500),
          ).not.toBe(true);
          const page = z
            .object({
              normalized_result: z.object({
                items: z.array(
                  z.object({
                    name: z.string(),
                    source_index: z.number(),
                    derived: z.object({ strings: z.array(z.string()) }),
                  }),
                ),
                coverage: z.object({
                  total: z.number(),
                  next_offset: z.number().nullable(),
                }),
              }),
            })
            .parse(reply.structuredContent).normalized_result;
          expect(page.items).toHaveLength(pageLength);
          for (const [index, item] of page.items.entries()) {
            expect(item.name).toBe(names[offset + index]);
            expect(item.source_index).toBe(offset + index);
            expect(item.derived.strings).toEqual([text]);
          }
          expect(page.coverage).toEqual({
            total: 3,
            next_offset:
              offset + pageLength < names.length ? offset + pageLength : null,
          });
          offset = page.coverage.next_offset ?? offset;
        }
      } finally {
        await session.close();
      }
    },
  );
}

mcpTest(
  "continues byte-bounded devicetree node and reference pages",
  async ({ mcp }) => {
    const session = createTestBinarySession(() => {
      throw new Error("DTB inspection must not start an engine");
    });
    const client = await mcp.connect(createDtbServer(session));
    try {
      const path = join(
        await createTestTempDirectory("rea-dtb-paths-"),
        "board.dtb",
      );
      const count = 256;
      const leaves: FixtureNode[] = Array.from(
        { length: count },
        (_, index) => ({
          name: `device-${String(index)}`,
          properties: { "interrupt-parent": cells(1) },
        }),
      );
      leaves.unshift({ name: "controller", properties: { phandle: cells(1) } });
      const segment = "bus-" + "a".repeat(26);
      const depth = 80;
      let branch: FixtureNode = { name: segment, children: leaves };
      for (let level = 1; level < depth; level++)
        branch = { name: segment, children: [branch] };
      await writeFile(
        path,
        devicetreeFixture({ name: "", children: [branch] }),
      );
      const response = await client.callTool({
        name: "inspect_devicetree",
        arguments: { path, detail: "summary", max_depth: depth + 2 },
      });
      expect(response.isError, JSON.stringify(response).slice(0, 400)).not.toBe(
        true,
      );
      const summary = toolContract("inspect_devicetree").outputSchema.parse(
        response.structuredContent,
      ).normalized_result;
      if (!("parent_evidence_id" in summary))
        throw new Error("Expected summary");
      await unlink(path);

      const prefix = `/${segment}`.repeat(depth);
      const rowSchema = z.object({
        source_index: z.number(),
        path: z.string().optional(),
        source: z.string().optional(),
        target: z.string().optional(),
      });
      const collections = [
        { collection: "nodes", start: depth + 2 },
        { collection: "references", start: 0 },
      ] as const;
      for (const { collection, start } of collections) {
        let offset: number | null = start;
        let seen = 0;
        while (offset !== null) {
          const reply = await client.callTool({
            name: "inspect_analysis_view",
            arguments: {
              source: {
                kind: "retained-evidence",
                evidence_id: summary.parent_evidence_id,
              },
              view: { kind: "devicetree", collection, limit: count, offset },
            },
          });
          expect(
            reply.isError,
            JSON.stringify(reply.structuredContent).slice(0, 400),
          ).not.toBe(true);
          const page = z
            .object({
              normalized_result: z.object({
                items: z.array(rowSchema),
                coverage: z.object({
                  total: z.number(),
                  next_offset: z.number().nullable(),
                }),
              }),
            })
            .parse(reply.structuredContent).normalized_result;
          expect
            .soft(
              Buffer.byteLength(JSON.stringify(reply.structuredContent)),
              collection,
            )
            .toBeLessThanOrEqual(1024 * 1024);
          expect(page.coverage.total).toBe(start + count);
          expect(page.items.length).toBeGreaterThan(0);
          for (const [index, row] of page.items.entries()) {
            expect(row.source_index).toBe(offset + index);
            const expected = `${prefix}/device-${String(seen + index)}`;
            if (collection === "references") {
              expect(row.source).toBe(expected);
              expect(row.target).toBe(`${prefix}/controller`);
            } else expect(row.path).toBe(expected);
          }
          seen += page.items.length;
          const next: number | null = page.coverage.next_offset;
          expect(next).toBe(seen === count ? null : start + seen);
          offset = next;
        }
        expect(seen).toBe(count);
      }
    } finally {
      await session.close();
    }
  },
);
