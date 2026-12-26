import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { z } from "zod";

import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { evidenceRecordSelectionSchema } from "../../../src/domain/evidenceRecordSummary.js";
import {
  createBinaryNinjaHeadlessFixture,
  expectHeadlessEvidenceParity,
} from "../../fixtures/binaryNinjaHeadless.js";
import { connectLocalToolsMcp } from "../../fixtures/localToolsMcp.js";
import { workspaceCliTest } from "../../support/cli/workspaceCliFixture.js";

workspaceCliTest(
  "matches CLI pseudocode Evidence and reuses one headless view through MCP",
  async ({ cli, processes, workspace }) => {
    const fixture = await createBinaryNinjaHeadlessFixture(
      workspace,
      processes,
    );
    const provider = "binary-ninja-headless";
    const cliReply = await cli.run({
      arguments: [
        "decompile",
        fixture.target,
        "main",
        "--provider",
        provider,
        "--json",
        "--detail",
        "complete",
      ],
      environment: fixture.environment,
      freshProcess: true,
    });
    expect(cliReply.exitCode, cliReply.stderr).toBe(0);
    const direct = parseEvidence(cliReply.json);
    expect(direct.normalized_result).toContain("return 0;");
    const cleanups: (() => Promise<void>)[] = [];
    await withVerifierCleanup(async () => {
      const { call } = await connectLocalToolsMcp(
        fixture.environment,
        (cleanup) => cleanups.push(cleanup),
      );
      const successful = async (
        name: string,
        args: Record<string, unknown> = {},
      ) => {
        const result = await call(name, args);
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        return result.structuredContent;
      };
      let sessionId: string | undefined;
      const observe = async (
        name: string,
        args: Record<string, unknown> = {},
      ) => {
        const record = parseEvidence(await successful(name, args));
        expect(record.operation).toBe(name);
        expect(record.subject.identity).toMatchObject({
          sha256: fixture.sha256,
          format: "elf",
        });
        expect(record.provider.id).toBe(provider);
        expect(record.evidence_links).toHaveLength(1);
        sessionId ??= record.evidence_links[0];
        expect(record.evidence_links).toEqual([sessionId]);
        expect(record.raw_result).toMatchObject({
          engine: { raw_sha256: fixture.sha256, view_type: "ELF" },
        });
        return record;
      };
      expect(
        await successful("open_binary", {
          path: fixture.target,
          provider_id: provider,
        }),
      ).toMatchObject({
        result: { sha256: fixture.sha256, format: "elf" },
      });
      const main = { procedure: "main" };
      const result = await observe("procedure_pseudo_code", main);
      const { records } = z
        .object({ result: evidenceRecordSelectionSchema })
        .parse(
          await successful("get_evidence_bundle", {
            detail: "records",
            filters: { evidence_id: sessionId },
          }),
        ).result;
      expect(records).toHaveLength(1);
      expectHeadlessEvidenceParity(direct, result, parseEvidence(records[0]));
      expect(result.limitations).toContainEqual(
        expect.stringContaining("Pseudo C"),
      );
      expect((await observe("procedure_pseudo_code", main)).evidence_id).toBe(
        result.evidence_id,
      );
      expect(
        (await observe("list_procedures")).normalized_result,
      ).toMatchObject([
        { address: "0x1000", value: "main" },
        { address: "0x2000", value: "sub_2000" },
      ]);
      const undecodable = {
        address: "0x3020",
        value: "badÿ",
        string: { encoding: "utf-8", byte_length: 4 },
        decoding: {
          available: false,
          reason: expect.stringContaining("Latin-1"),
        },
      };
      const inventory = await observe("list_strings");
      expect(inventory.raw_result).toMatchObject({
        bridge: expect.arrayContaining([
          expect.objectContaining({
            address: "0x3010",
            byte_order_source: "bom",
          }),
        ]),
      });
      expect(inventory.normalized_result).toMatchObject([
        { address: "0x3000", value: "hello", string: { encoding: "ascii" } },
        {
          address: "0x3010",
          value: "wide",
          string: {
            encoding: "utf-16-le",
            encoding_status: "inferred",
            byte_length: 10,
          },
        },
        undecodable,
      ]);
      const search = await observe("search_strings", { pattern: "badÿ" });
      expect(search.normalized_result).toMatchObject([undecodable]);
      expect(search.raw_result).toMatchObject({
        bridge: expect.arrayContaining([
          expect.objectContaining({
            address: "0x3020",
            decoding_failure: expect.any(String),
          }),
        ]),
      });
      expect((await observe("procedure_address", main)).normalized_result).toBe(
        "0x1000",
      );
      expect(
        (await observe("procedure_callees", main)).normalized_result,
      ).toEqual(["0x2000"]);
      expect(
        (await observe("procedure_callers", { procedure: "0x2000" }))
          .normalized_result,
      ).toEqual(["0x1000"]);
      expect(
        (await observe("xrefs", { address: "0x3000" })).normalized_result,
      ).toEqual(["0x1004"]);
      const assembly = (await observe("procedure_assembly", main))
        .normalized_result;
      expect(assembly).toBe("0x1000: ret\n0x1004: nop");
      expect(
        (await observe("read_function_instructions", main)).normalized_result,
      ).toMatchObject({
        instructions: ["0x1000: ret", "0x1004: nop"],
      });
      const trace = parseEvidence(
        await successful("trace_feature", { query: "hello" }),
      );
      expect(trace.provider.id).toBe("rea-workflow");
      expect(trace.analysis_profile).toMatchObject({
        parameters: {
          upstream_analysis_profile: { provider: { id: provider } },
        },
      });
      expect(trace.normalized_result).toMatchObject({
        truncated: false,
        references: [
          {
            source_address: "0x1004",
            target_address: "0x3000",
            containing_procedure: { found: true, procedure: { name: "main" } },
          },
        ],
      });
      expect(await fixture.events()).toBe("opened\nclosed\nopened\n");
      await successful("close_binary");
      expect(await fixture.events()).toBe("opened\nclosed\nopened\nclosed\n");
    }, cleanups);
    expect((await readFile(fixture.target)).equals(fixture.bytes)).toBe(true);
  },
);
