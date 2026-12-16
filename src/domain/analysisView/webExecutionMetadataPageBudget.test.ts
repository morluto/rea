import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import { webTextFacts } from "../webContentArtifact.js";

it("continues filtered requests and source metadata at the serialized byte budget", () => {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const expected = Array.from({ length: 40 }, (_, i) => `request-${i}`);
  const url = "https://example.test/resource";
  const request = (request_id: string, method: string) => ({
    request_id,
    url,
    method,
    timestamp_seconds: 0,
    initiator_type: "script",
    reported_initiator: { detail: "x".repeat(31_000) },
    callsites: [],
    async_parent_ids: [],
    causal_attribution: "unknown",
  });
  const report = {
    browser: {
      product: "Chromium",
      protocol_version: "1",
      revision: "",
      user_agent: "",
      js_version: "",
    },
    target: {
      target_id: "1",
      origin: "https://example.test",
      initial_url: url,
      frame_id: "1",
      loader_id: null,
    },
    window: {
      armed_at: timestamp,
      ended_at: timestamp,
      requested_ms: 1,
      end_reason: "window_elapsed",
      producer_started_seconds: 0,
      producer_sampled_seconds: null,
    },
    coverage: {
      state: "unavailable",
      reason: null,
      offset_units: "utf16-code-units",
      end_offset: "exclusive",
      scripts: [],
      excluded_scripts: 0,
    },
    requests: [
      request("skip", "POST"),
      ...expected.map((id) => request(id, "GET")),
    ],
    excluded_requests: 0,
    script_inventory: {
      main_document_scripts: 0,
      not_reported_script_ids: [],
      coverage_absence: "unknown",
    },
    sources: [],
    instrumentation: {
      resets_execution_counters: true,
      disables_optimized_execution: true,
      takes_one_resetting_sample: true,
      executes_selected_code: false,
      cleanup: "confirmed",
      page_ownership: "external",
    },
    limitations: [],
  };
  const source = {
    evidenceId: `ev_${"a".repeat(64)}`,
    predicateType: "rea.analysis",
    operation: "observe_web_execution",
    normalizedResult: report,
    limitations: [],
  };
  const read = (offset: number) => {
    const result = projectAnalysisView(source, {
      kind: "web-execution",
      collection: "requests",
      methods: ["GET"],
      offset,
      limit: expected.length,
    });
    if (!result.ok) throw result.error;
    if (result.value.kind !== "web-execution")
      throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    return result.value;
  };
  const first = read(0);
  expect(first.coverage.total).toBe(expected.length);
  const next = first.coverage.next_offset;
  expect(next).toBe(first.items.length);
  if (next === null) throw new Error("Expected continuation");
  const second = read(next);
  expect(second.coverage).toMatchObject({
    total: expected.length,
    next_offset: null,
  });
  expect(
    [...first.items, ...second.items].map((row) =>
      "request_id" in row ? row.request_id : undefined,
    ),
  ).toEqual(expected);

  const text = "/* retained source text */";
  const facts = webTextFacts(text);
  const scriptIds = Array.from({ length: 40 }, (_, index) => `script-${index}`);
  const sources = ["skip", ...scriptIds].map((script_id) => ({
    script_id,
    url,
    execution_context_id: 1,
    reported_execution_context: { name: "x".repeat(31_000) },
    reported_script_context_aux_data: null,
    frame_id: "1",
    producer_hash: null,
    source_map_url: null,
    has_source_url: false,
    language: "JavaScript",
    resource_start: null,
    source: {
      state: "captured",
      text,
      sha256: facts.sha256,
      utf8_bytes: facts.utf8Bytes,
      utf16_units: facts.utf16Units,
    },
  }));
  const readSources = (offset: number) => {
    const result = projectAnalysisView(
      { ...source, normalizedResult: { ...report, sources } },
      {
        kind: "web-execution",
        collection: "sources",
        script_ids: scriptIds,
        offset,
        limit: scriptIds.length,
      },
    );
    if (!result.ok) throw result.error;
    if (result.value.kind !== "web-execution")
      throw new Error("Unexpected view");
    expect(Buffer.byteLength(JSON.stringify(result.value))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
    for (const item of result.value.items) {
      expect(item).toMatchObject({
        source: { state: "captured", utf16_units: text.length },
      });
      expect(item).not.toHaveProperty("source.text");
    }
    return result.value;
  };
  const sourceFirst = readSources(0);
  const nextSource = sourceFirst.coverage.next_offset;
  if (nextSource === null) throw new Error("Expected source continuation");
  expect(nextSource).toBe(sourceFirst.items.length);
  expect(sourceFirst.coverage.total).toBe(scriptIds.length);
  const sourceLast = readSources(nextSource);
  expect(sourceLast.coverage).toMatchObject({
    total: scriptIds.length,
    next_offset: null,
  });
  expect(
    [...sourceFirst.items, ...sourceLast.items].map((item) =>
      "script_id" in item ? item.script_id : undefined,
    ),
  ).toEqual(scriptIds);
});
