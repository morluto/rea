import { expect, it } from "vitest";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";

it("continues filtered web execution requests with retained initiator stacks", () => {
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
});
