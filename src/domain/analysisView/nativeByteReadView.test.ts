import { describe, expect, it } from "vitest";

import { sha256Hex } from "../../kernel/sha256Hex.js";
import { ANALYSIS_EVIDENCE_PREDICATE } from "../evidence.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { NATIVE_BYTE_READ_PREVIEW_BYTES } from "./nativeByteReadView.js";

const parent = (
  normalizedResult: unknown,
  overrides: Partial<AnalysisViewParent> = {},
): AnalysisViewParent => ({
  evidenceId: `ev_${"a".repeat(64)}`,
  operation: "read_bytes",
  predicateType: ANALYSIS_EVIDENCE_PREDICATE,
  normalizedResult,
  parameters: { address: "0x1000", length: 512, document: null },
  artifact: { path: "/fixtures/example.bin", sha256: "b".repeat(64) },
  provider: { id: "ghidra", name: "Ghidra", version: "12.2" },
  analysisProfile: {
    provider: { id: "ghidra", name: "Ghidra", version: "12.2" },
    parameters: {},
    digest: "c".repeat(64),
  },
  limitations: ["Recorded provider limitation"],
  ...overrides,
});

describe("projectNativeByteReadView", () => {
  it("summarizes large reads with a digest and bounded hex prefix", () => {
    const bytesHex = "5a".repeat(300) + "a5";
    const result = {
      address: "0x1000",
      requested_bytes: 512,
      returned_bytes: 301,
      bytes_hex: bytesHex,
      complete: false,
    };
    const projected = projectAnalysisView(parent(result), { kind: "summary" });
    if (!projected.ok) throw projected.error;
    expect(projected.value).toMatchObject({
      kind: "summary",
      parent_operation: "read_bytes",
      parent_evidence_id: `ev_${"a".repeat(64)}`,
      parent_digest: "a".repeat(64),
      source_provider: { id: "ghidra", name: "Ghidra", version: "12.2" },
      source_analysis_profile_digest: "c".repeat(64),
      source_parameters: { address: "0x1000", length: 512, document: null },
      summary: {
        address: "0x1000",
        requested_bytes: 512,
        returned_bytes: 301,
        complete: false,
        bytes_sha256: sha256Hex(bytesHex, "hex"),
        preview_bytes: NATIVE_BYTE_READ_PREVIEW_BYTES,
        preview_hex: bytesHex.slice(0, NATIVE_BYTE_READ_PREVIEW_BYTES * 2),
      },
      coverage: {
        status: "complete-within-view",
        examined: 301,
        total: 301,
        next_offset: null,
        exhausted: true,
      },
      limitations: ["Recorded provider limitation"],
      unknowns: [],
    });
  });

  it("handles empty reads and unbound artifacts explicitly", () => {
    const empty = {
      address: "0x2000",
      requested_bytes: 16,
      returned_bytes: 0,
      bytes_hex: "",
      complete: false,
    };
    const projected = projectAnalysisView(parent(empty, { artifact: null }), {
      kind: "summary",
    });
    if (!projected.ok) throw projected.error;
    expect(projected.value).toMatchObject({
      artifact: null,
      summary: {
        returned_bytes: 0,
        bytes_sha256: sha256Hex("", "hex"),
        preview_bytes: 0,
        preview_hex: "",
      },
      unknowns: ["No artifact identity was bound to the source Evidence."],
    });
  });

  it("rejects unsupported views, wrong predicate types, and malformed parent results", () => {
    const valid = {
      address: "0x1000",
      requested_bytes: 4,
      returned_bytes: 4,
      bytes_hex: "deadbeef",
      complete: true,
    };
    expect(
      projectAnalysisView(parent(valid), {
        kind: "native",
        facet: "pseudocode",
        offset: 0,
        limit: 16,
      }),
    ).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["view"], reason: "invalid_value" }] },
    });
    expect(
      projectAnalysisView(parent(valid, { predicateType: "rea.wrong" }), {
        kind: "summary",
      }),
    ).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["source", "predicate_type"] }] },
    });
    expect(
      projectAnalysisView(parent({ ...valid, returned_bytes: 99 }), {
        kind: "summary",
      }),
    ).toMatchObject({
      ok: false,
      error: { issues: [{ path: ["source", "normalized_result"] }] },
    });
  });
});
