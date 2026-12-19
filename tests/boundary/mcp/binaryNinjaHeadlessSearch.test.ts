import { expect } from "vitest";
import { z } from "zod";

import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evidenceBundleSchema } from "../../../src/domain/evidenceBundle.js";
import {
  createBinaryNinjaHeadlessFixture,
  expectHeadlessEvidenceParity,
} from "../../fixtures/binaryNinjaHeadless.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest(
  "retains a headless MCP search matching the CLI observation behind a summary and a page",
  async ({ cli, processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const provider = "binary-ninja-headless";
    const direct = await cli.run({
      arguments: [
        "search",
        fixture.target,
        "main",
        "--kind",
        "procedures",
        "--provider",
        provider,
        "--json",
      ],
      environment: fixture.environment,
      freshProcess: true,
    });
    expect(direct.exitCode, direct.stderr).toBe(0);
    const full = parseEvidence(direct.json);
    expect(full.normalized_result).toMatchObject([
      {
        address: "0x1000",
        value: "main",
        symbol: { primary: true, type: "FunctionSymbol" },
        procedure: { external: false, thunk: false },
      },
    ]);
    const cleanups: (() => Promise<void>)[] = [];
    await withVerifierCleanup(async () => {
      const { call, client } = await connectLocalToolsMcp(
        {
          ...fixture.environment,
          REA_MCP_TOOL_CATALOG_PROFILE: "hot-cold",
          REA_MCP_TOOL_FAMILIES: "direct,application,session",
        },
        (cleanup) => cleanups.push(cleanup),
      );
      const request = async (name: string, args: Record<string, unknown>) => {
        const reply = await call(name, args);
        expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
        return reply.structuredContent;
      };
      const names = ["search_procedures", "inspect_analysis_view"];
      await request("discover_tools", { names });
      expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(names),
      );
      expect(await fixture.events()).toBe("opened\nclosed\n");
      await request("open_binary", {
        path: fixture.target,
        provider_id: provider,
      });
      const summary = parseEvidence(
        await request("search_procedures", {
          pattern: "main",
          detail: "summary",
        }),
      );
      const parentId = analysisViewResultSchema.parse(
        summary.normalized_result,
      ).parent_evidence_id;
      expect(summary).toMatchObject({
        operation: "inspect_analysis_view",
        evidence_links: [parentId],
        normalized_result: {
          source_provider: full.provider,
          source_analysis_profile_digest: full.analysis_profile?.digest,
          summary: { row_count: 1, discovery_coverage: "unknown" },
        },
      });
      const page = parseEvidence(
        await request("inspect_analysis_view", {
          source: { kind: "retained-evidence", evidence_id: parentId },
          view: { kind: "native-inventory", offset: 0, limit: 1 },
        }),
      );
      expect(page.evidence_links).toEqual([parentId]);
      const inventory = analysisViewResultSchema.parse(page.normalized_result);
      if (inventory.kind !== "native-inventory")
        throw new Error("Expected the retained procedure inventory");
      expect(inventory).toMatchObject({
        parent_evidence_id: parentId,
        source_parameters: full.parameters,
        coverage: { total: 1, exhausted: true, next_offset: null },
        rows: [{ source_index: 0 }],
      });
      expect(inventory.rows.map((row) => row.record)).toEqual(
        full.normalized_result,
      );
      const bundle = z
        .object({ result: evidenceBundleSchema })
        .parse(
          await request("get_evidence_bundle", { detail: "complete" }),
        ).result;
      const retained = parseEvidence(
        bundle.records.find((entry) => entry.evidence_id === parentId),
      );
      const context = parseEvidence(
        bundle.records.find(
          (entry) => entry.evidence_id === retained.evidence_links[0],
        ),
      );
      expectHeadlessEvidenceParity(full, retained, context);
      await request("close_binary", {});
      expect(await fixture.events()).toBe("opened\nclosed\nopened\nclosed\n");
    }, cleanups);
  },
);
