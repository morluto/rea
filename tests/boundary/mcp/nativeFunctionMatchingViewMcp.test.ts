import { afterAll, expect, it } from "vitest";
import { analysisViewResultSchema } from "../../../src/domain/analysisView/analysisViewResult.js";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { createEvidence, parseEvidence } from "../../../src/domain/evidence.js";
import {
  NATIVE_FUNCTION_MATCHING_PREDICATE,
  nativeFunctionMatchingSchema,
} from "../../../src/domain/native/functionMatching.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const LEFT_EV = `ev_${"1".repeat(64)}`;
const RIGHT_EV = `ev_${"2".repeat(64)}`;

it.each(["ordinary", "oversized-singleton"] as const)(
  "preserves function-matches rows across %s byte-bounded MCP pages",
  async (mode) => {
    const entries =
      mode === "ordinary"
        ? Array.from({ length: 16 }, (_, idx) => ({
            name: `fn_${String(idx)}_${"a".repeat(90_000)}`,
            reason: `reason_${String(idx)}_${"b".repeat(90_000)}`,
          }))
        : [
            { name: "head", reason: "r_head" },
            {
              name: `big_${"x".repeat(1_200_000)}`,
              reason: `r_${"y".repeat(1_200_000)}`,
            },
            { name: "tail", reason: "r_tail" },
          ];
    const matches = entries.map((entry, idx) => {
      const member = {
        function_id: `${LEFT_EV}/${String(idx)}`,
        inventory_evidence_id: LEFT_EV,
        source_index: idx,
        address: `0x${(0x1000 + idx * 0x10).toString(16)}`,
        name: entry.name,
        body_sha256: null,
        structural_candidate_sha256: null,
        body_bytes: null,
        dossier_evidence_id: null,
        evidence_links: [LEFT_EV],
        limitations: [],
      };
      const state = "only_left" as const;
      const basis = null;
      return {
        match_id: `match_${digestCanonicalValue({
          state,
          basis,
          left: [member.function_id],
          right: [],
        })}`,
        state,
        basis,
        left: [member],
        right: [],
        reason: entry.reason,
        compare_functions_input: null,
      };
    });
    const report = nativeFunctionMatchingSchema.parse({
      left: {
        evidence_id: LEFT_EV,
        sha256: "1".repeat(64),
        functions: entries.length,
      },
      right: { evidence_id: RIGHT_EV, sha256: "2".repeat(64), functions: 0 },
      scope: "provider-observed-inputs",
      source_coverage: {
        status: "partial",
        left_inventory_completeness: "unknown",
        right_inventory_completeness: "unknown",
        left_byte_fingerprints: 0,
        right_byte_fingerprints: 0,
        left_structural_candidates: 0,
        right_structural_candidates: 0,
      },
      summary: {
        matched: 0,
        only_left: entries.length,
        only_right: 0,
        unresolved: 0,
      },
      matches,
      limitations: [],
    });
    const parent = createEvidence(
      { kind: "unknown", reason: "not-observed" },
      { id: "nfm-mcp-test", name: "NFM MCP", version: "1" },
      {
        predicateType: NATIVE_FUNCTION_MATCHING_PREDICATE,
        operation: "match_native_functions",
        parameters: {},
        result: report,
      },
    );
    const session = createTestBinarySession(() => {
      throw new Error("selected views must not start a deep provider");
    });
    const { client } = await createApplicationMcpHarness({
      session,
      schemaValidator: schemaValidation,
    });
    expect(session.recordEvidence(parent).ok).toBe(true);

    for (const collection of ["matches", "functions"] as const) {
      const rows: unknown[] = [];
      const offsets: Array<number | null> = [];
      const pageSizes: number[] = [];
      const pageBytes: number[] = [];
      let next: number | null = 0;
      while (next !== null) {
        const reply = await client.callTool({
          name: "inspect_analysis_view",
          arguments: {
            source: {
              kind: "retained-evidence",
              evidence_id: parent.evidence_id,
            },
            view: {
              kind: "function-matches",
              collection,
              states: ["only_left"],
              offset: next,
              limit: entries.length,
            },
          },
        });
        expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
        const page = analysisViewResultSchema.parse(
          parseEvidence(reply.structuredContent).normalized_result,
        );
        if (
          page.kind !== "function-matches" ||
          page.view.collection !== collection
        )
          throw new Error("Expected function-matches page");
        expect(page).toMatchObject({
          parent_evidence_id: parent.evidence_id,
          scope: "provider-observed-inputs",
          left: { evidence_id: LEFT_EV },
          right: { evidence_id: RIGHT_EV },
        });
        const bytes = Buffer.byteLength(JSON.stringify(page));
        if (mode === "ordinary") expect(bytes).toBeLessThanOrEqual(1_048_576);
        expect(page.coverage.total).toBe(entries.length);
        expect(page.items.length).toBeGreaterThan(0);
        rows.push(...page.items);
        pageSizes.push(page.items.length);
        pageBytes.push(bytes);
        next = page.coverage.next_offset;
        offsets.push(next);
        expect(offsets.length).toBeLessThanOrEqual(entries.length);
      }
      if (mode === "oversized-singleton") {
        expect(offsets).toEqual([1, 2, null]);
        expect(pageSizes[1]).toBe(1);
        expect(pageBytes[1]).toBeGreaterThan(1_048_576);
        expect(pageBytes[0]).toBeLessThanOrEqual(1_048_576);
        expect(pageBytes[2]).toBeLessThanOrEqual(1_048_576);
      } else {
        expect(offsets.length).toBeGreaterThan(1);
      }
      expect(rows).toHaveLength(entries.length);
      if (collection === "functions")
        expect(rows).toMatchObject(
          entries.map((entry, index) => ({
            function_id: `${LEFT_EV}/${String(index)}`,
            match_id: matches[index]!.match_id,
            state: "only_left",
            side: "left",
            inventory_evidence_id: LEFT_EV,
            source_index: index,
            address: `0x${(0x1000 + index * 0x10).toString(16)}`,
            evidence_links: [LEFT_EV],
            name: entry.name,
          })),
        );
      else
        expect(rows).toMatchObject(
          matches.map((match) => ({
            match_id: match.match_id,
            state: "only_left",
            basis: null,
            left_count: 1,
            right_count: 0,
            reason: match.reason,
            compare_functions_input: null,
          })),
        );
    }
  },
);
