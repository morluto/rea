import { expect, it } from "vitest";
import { freezeOwnedJsonTreeSnapshot } from "../immutableJson.js";
import type {
  PlaywrightTrace,
  TraceEvent,
} from "../playwrightTrace/playwrightTrace.js";
import { projectAnalysisView } from "./analysisView.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";

it.each([
  { oversized: false, sealed: false },
  { oversized: false, sealed: true },
  { oversized: true, sealed: false },
  { oversized: true, sealed: true },
])(
  "continues filtered Playwright pages (oversized: $oversized, sealed: $sealed)",
  ({ oversized, sealed }) => {
    const sha256 = "a".repeat(64);
    const consoleText = "x".repeat(
      oversized ? ANALYSIS_VIEW_PAGE_BYTES : 560 * 1024,
    );
    const events: TraceEvent[] = ["console", "action-before", "console"].map(
      (kind, ordinal) => ({
        event_id: `trace_event_${String(ordinal).repeat(64)}`,
        stream_id: `trace_stream_${sha256}`,
        ordinal,
        source: {
          member_id: `trace_member_${sha256}`,
          line: ordinal + 1,
          record_pointer: "",
        },
        kind: kind as TraceEvent["kind"],
        call_id: null,
        page_id: null,
        time: null,
        method: null,
        url: null,
        status: null,
        text: consoleText,
        selector: null,
        resource_references: [],
        credential_redacted: false,
        reported: {},
        numeric_literals: [],
        redactions: [],
      }),
    );
    if (oversized) events[2]!.text = "next";
    const report: PlaywrightTrace = {
      kind: "playwright-trace",
      trace_id: `playwright_trace_${sha256}`,
      decoder_profile: "playwright-trace-v10",
      artifact: { path: "/trace.zip", sha256, bytes: 64 },
      ordering: "per-stream-source-order-only",
      streams: [],
      members: [],
      events,
      diagnostics: [],
      summary: {
        events: events.length,
        action_before: 1,
        action_after: 0,
        console: 2,
        network: 0,
        screenshots: 0,
        unavailable_references: 0,
      },
      source_coverage: {
        recording_completeness: "unknown",
        interpretation: "scoped",
        resource_contents: "not-decoded",
      },
      limitations: [],
    };
    const normalizedResult = freezeOwnedJsonTreeSnapshot(report);
    const read = (offset: number) =>
      projectAnalysisView(
        {
          evidenceId: `ev_${sha256}`,
          operation: "inspect_playwright_trace",
          predicateType: "fixture",
          normalizedResult,
          sealedResult: sealed,
          artifact: report.artifact,
          limitations: [],
        },
        {
          kind: "playwright-trace",
          collection: "events",
          kinds: ["console"],
          fields: ["text"],
          offset,
          limit: 2,
        },
      );

    expect(read(0)).toMatchObject({
      ok: true,
      value: {
        items: [{ event_id: events[0]!.event_id, text: consoleText }],
        coverage: { total: 2, next_offset: 1 },
      },
    });
    expect(read(1)).toMatchObject({
      ok: true,
      value: {
        items: [{ event_id: events[2]!.event_id, text: events[2]!.text }],
        coverage: { total: 2, next_offset: null },
      },
    });
  },
);
