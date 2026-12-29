import { afterAll, expect, it } from "vitest";
import { digestCanonicalValue } from "../../../src/domain/canonicalDigest.js";
import { createEvidence } from "../../../src/domain/evidence.js";
import {
  NATIVE_FUNCTION_MATCHING_PREDICATE,
  nativeFunctionMatchingSchema,
} from "../../../src/domain/native/functionMatching.js";
import { createMcpSchemaValidation } from "../../fixtures/mcpSchemaValidation.js";
import {
  connectRetainedView,
  readViewPages,
} from "../../support/mcp/retainedViewPages.js";
import { PAGED_TEXTS } from "../../support/viewPages.js";

const schemaValidation = createMcpSchemaValidation();
afterAll(() => schemaValidation.clear());

const LEFT_EV = `ev_${"1".repeat(64)}`;
const RIGHT_EV = `ev_${"2".repeat(64)}`;

it("keeps every function match across byte-bounded MCP pages", async () => {
  const entries = PAGED_TEXTS.map((text) => ({
    name: `fn_${text}`,
    reason: `reason_${text}`,
  }));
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
  const { client } = await connectRetainedView(parent, schemaValidation);
  const read = (collection: "matches" | "functions") =>
    readViewPages(
      client,
      parent,
      { kind: "function-matches", collection, states: ["only_left"] },
      (page): readonly unknown[] => {
        expect(page).toMatchObject({
          scope: "provider-observed-inputs",
          left: { evidence_id: LEFT_EV },
          right: { evidence_id: RIGHT_EV },
        });
        return page.items;
      },
    );
  expect(await read("functions")).toMatchObject(
    entries.map(({ name }, index) => ({
      function_id: `${LEFT_EV}/${String(index)}`,
      match_id: matches[index]!.match_id,
      state: "only_left",
      side: "left",
      inventory_evidence_id: LEFT_EV,
      source_index: index,
      address: `0x${(0x1000 + index * 0x10).toString(16)}`,
      evidence_links: [LEFT_EV],
      name,
    })),
  );
  expect(await read("matches")).toMatchObject(
    matches.map(({ match_id, reason }) => ({
      match_id,
      state: "only_left",
      basis: null,
      left_count: 1,
      right_count: 0,
      reason,
      compare_functions_input: null,
    })),
  );
});
