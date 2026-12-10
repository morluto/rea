import { completeCapture } from "../../../src/domain/browserCompleteness.fixture.js";
import {
  webPageInspectionSchema,
  type WebPageInspection,
} from "../../../src/domain/browserObservationSchemas.js";
import { createWebTextArtifact } from "../../../src/domain/webContentArtifact.js";

export interface WebPageScriptFixture {
  source: string;
  scriptKey: string;
  url: string;
  origin: string;
  cdpHash: string;
  language?: string | null;
}

export const buildWebPageInspection = (
  report: Pick<
    WebPageInspection,
    | "browser"
    | "target"
    | "capture_window"
    | "completeness"
    | "scripts"
    | "network"
    | "console"
    | "limitations"
  >,
): WebPageInspection =>
  webPageInspectionSchema.parse({
    ...report,
    frames: [],
    dom: {
      total_nodes: 0,
      node_value_length_unit: "utf16-code-units",
      nodes: [],
    },
    accessibility: {
      total_nodes: 0,
      text_capture: {
        status: "not_approved",
        retained_bytes: 0,
        excluded_fields: 0,
      },
      nodes: [],
    },
    resources: [],
    workers: [],
    metadata: {
      responses: [],
      dom_urls: [],
      agent_hints: [],
      excluded_dom_urls: 0,
      headers_allowlisted: true,
    },
    storage: {
      origin: report.target.origin,
      usage_bytes: null,
      quota_bytes: null,
      local_storage_keys: [],
      session_storage_keys: [],
      indexed_db_names: [],
      cache_names: [],
      cache_entries: [],
      content_fingerprints: [],
      fingerprint_algorithm: "sha256",
      fingerprints_complete: false,
      values_redacted: true,
    },
  });

const origin = "https://app.example.test";

export const createWebPageInspection = (
  scripts: readonly WebPageScriptFixture[],
) =>
  buildWebPageInspection({
    browser: {
      product: "Fake Chrome",
      protocol_version: "1.3",
      revision: "1",
      user_agent: "fake",
      js_version: "1",
    },
    target: {
      target_id: "page-1",
      type: "page",
      title: "App",
      url: `${origin}/app`,
      origin,
      attached: false,
    },
    capture_window: {
      started_at: "2026-07-14T00:00:00.000Z",
      ended_at: "2026-07-14T00:00:01.000Z",
      observation_ms: 1_000,
    },
    completeness: {
      ...completeCapture(),
      status: "attach_limited",
      conditions: ["attach_limited"],
      attach_limited_sections: ["network_requests"],
    },
    scripts: {
      total: scripts.length,
      items: scripts.map(
        ({
          source,
          scriptKey,
          url,
          origin: scriptOrigin,
          cdpHash,
          language = "JavaScript",
        }) => ({
          script_key: scriptKey,
          frame_id: null,
          url,
          origin: scriptOrigin,
          cdp_hash: cdpHash,
          length: Buffer.byteLength(source),
          is_module: true,
          language,
          source_map_url: null,
          resource_reconciliation: {
            status: "unmatched",
            reason: "no_exact_sanitized_url",
          },
          source: {
            included: true,
            artifact: createWebTextArtifact(source, "text/javascript"),
          },
        }),
      ),
    },
    network: {
      requests: [],
      websocket_connections: [],
      coverage_started_at: "2026-07-14T00:00:00.000Z",
      prior_activity_available: false,
    },
    console: {
      events: [],
      coverage_started_at: "2026-07-14T00:00:00.000Z",
      prior_activity_available: false,
    },
    limitations: [],
  });
