import {
  unknownTarget,
  type NonFileTargetIdentity,
} from "../domain/targetIdentity.js";
import { isDeepStrictEqual } from "node:util";
import type { ProviderIdentity } from "../ports/AnalysisProvider.js";
import {
  createEvidence,
  type Evidence,
  type EvidenceObservation,
} from "../domain/evidence.js";
import {
  browserUrlTargetIdentity,
  sanitizeBrowserUrl,
  FILE_PAGE_ORIGIN,
} from "../domain/browserObservation.js";
import type {
  InspectWebPageInput,
  ListBrowserTargetsInput,
} from "../domain/browserObservation.js";
import type {
  BrowserTargetList,
  WebPageInspection,
} from "../domain/browserObservationSchemas.js";
import type {
  AnalyzeWebBundleInput,
  WebBundleAcquisitionPartialObservation,
  WebBundleAnalysis,
} from "../domain/webBundleAnalysis.js";
import type {
  ObserveWebSessionInput,
  WebObservationSession,
} from "../domain/browserSession.js";
import type {
  DiscoverWebMcpToolsInput,
  WebMcpDiscovery,
} from "../domain/webMcpDiscovery.js";
import type {
  BrowserCaptureComparison,
  BrowserCaptureComparisonInput,
} from "../domain/browserCaptureComparison.js";
import { commitBrowserScenarioNormalization } from "../domain/browserScenarioNormalization.js";
import { digestCanonicalValue } from "../domain/canonicalDigest.js";
import {
  isOwnedWebScreenshotInput,
  type CaptureWebScreenshotInput,
  type CompareWebScreenshotsInput,
  type PassiveCaptureWebScreenshotInput,
  type WebScreenshot,
  type WebScreenshotDiff,
} from "../domain/webScreenshot.js";

import type { JsonValue } from "../domain/jsonValue.js";

/** The own JSON source and the facts admitted by its named output contract. */
export interface BrowserEvidenceReport {
  readonly source: JsonValue;
  readonly facts: BrowserEvidenceResult;
  /** Retained Evidence a comparison read its captures from. */
  readonly evidenceLinks?: readonly string[];
}

type BrowserEvidenceInput =
  | ListBrowserTargetsInput
  | InspectWebPageInput
  | AnalyzeWebBundleInput
  | ObserveWebSessionInput
  | DiscoverWebMcpToolsInput
  | BrowserCaptureComparisonInput
  | CaptureWebScreenshotInput
  | CompareWebScreenshotsInput;
type BrowserEvidenceResult =
  | BrowserTargetList
  | WebPageInspection
  | WebBundleAnalysis
  | WebBundleAcquisitionPartialObservation
  | WebObservationSession
  | WebMcpDiscovery
  | BrowserCaptureComparison
  | WebScreenshot
  | WebScreenshotDiff;
const browserPredicates = {
  list_browser_targets: "rea.browser-target-list",
  inspect_web_page: "rea.web-page-inspection",
  analyze_web_bundle: "rea.web-bundle-analysis",
  observe_web_session: "rea.web-observation-session",
  discover_webmcp_tools: "rea.webmcp-discovery",
  compare_web_captures: "rea.web-capture-diff",
  capture_web_screenshot: "rea.web-screenshot",
  compare_web_screenshots: "rea.web-screenshot-diff",
} as const;

type BrowserEvidenceOperation = keyof typeof browserPredicates;

const isBundleAcquisition = (
  result: BrowserEvidenceResult,
): result is WebBundleAcquisitionPartialObservation =>
  "kind" in result && result.kind === "web-bundle-acquisition";

/** Create Evidence for one request-scoped external browser observation. */
export const createBrowserEvidence = (
  operation: BrowserEvidenceOperation,
  input: BrowserEvidenceInput,
  report: BrowserEvidenceReport,
  provider: ProviderIdentity,
): Evidence => {
  const result = report.facts;
  const acquisition = isBundleAcquisition(result);
  const observed = acquisition ? result.inspection : result;
  const comparison =
    operation === "compare_web_captures" ||
    operation === "compare_web_screenshots";
  const ownedScreenshot =
    operation === "capture_web_screenshot" &&
    "lifecycle" in observed &&
    observed.lifecycle?.mode === "owned";
  return createEvidence(browserSubject(operation, observed), provider, {
    predicateType: browserPredicates[operation],
    operation,
    evidenceLinks: report.evidenceLinks ?? [],
    parameters: {
      ...browserParameters(operation, input, result),
      ...(comparison
        ? {
            comparison_input_sha256: digestCanonicalValue(
              input,
              "Browser comparison input",
            ),
          }
        : {}),
    },
    result,
    rawResult: isDeepStrictEqual(report.source, result) ? null : report.source,
    confidence: comparison ? "derived" : "observed",
    authority: comparison ? "analyst-inference" : "external-service",
    environment:
      "browser" in observed
        ? {
            id: `${observed.browser.product}@${observed.browser.revision}`,
            platform: "unknown",
            architecture: "unknown",
            isolation: ownedScreenshot ? "process" : "none",
          }
        : null,
    limitations: [
      ...observed.limitations,
      ...(acquisition && result.source_maps.limitation !== undefined
        ? [result.source_maps.limitation]
        : []),
      ...("browser" in observed && !ownedScreenshot
        ? ["Browser host platform and architecture were not observed."]
        : []),
    ],
  });
};

/**
 * The document one page observation is about: the URL the provider reported
 * for it. Target lists and comparisons observe no single document.
 */
const browserSubject = (
  operation: BrowserEvidenceOperation,
  observed: Exclude<
    BrowserEvidenceResult,
    WebBundleAcquisitionPartialObservation
  >,
): NonFileTargetIdentity => {
  switch (operation) {
    case "list_browser_targets":
    case "compare_web_captures":
    case "compare_web_screenshots":
      return unknownTarget("not-observed");
    case "analyze_web_bundle":
      // A completed analysis reports its captured page; an acquisition that
      // stopped before analysis reports the page inspection itself.
      if ("capture" in observed && "target_url" in observed.capture)
        return browserUrlTargetIdentity(observed.capture.target_url);
      if ("target" in observed && "url" in observed.target)
        return browserUrlTargetIdentity(observed.target.url);
      break;
    case "observe_web_session":
      if ("target" in observed && "initial_url" in observed.target)
        return browserUrlTargetIdentity(observed.target.initial_url);
      break;
    case "inspect_web_page":
    case "discover_webmcp_tools":
    case "capture_web_screenshot":
      if ("target" in observed && "url" in observed.target)
        return browserUrlTargetIdentity(observed.target.url);
      break;
  }
  throw new Error(`Browser ${operation} result does not report its document`);
};

type PassiveBrowserEvidenceInput =
  | Exclude<BrowserEvidenceInput, CaptureWebScreenshotInput>
  | PassiveCaptureWebScreenshotInput;

const browserParameters = (
  operation: BrowserEvidenceOperation,
  input: BrowserEvidenceInput,
  result: BrowserEvidenceResult,
): EvidenceObservation["parameters"] => {
  if (operation === "capture_web_screenshot") {
    const screenshot = input as CaptureWebScreenshotInput;
    if (isOwnedWebScreenshotInput(screenshot)) {
      return {
        mode: "owned",
        url: sanitizeBrowserUrl(screenshot.url).url,
        viewport: screenshot.viewport ?? { width: 1280, height: 720 },
        allowed_origins:
          screenshot.allowed_origins.length > 0
            ? screenshot.allowed_origins
            : [new URL(screenshot.url).origin],
        ...(screenshot.command_timeout_ms === undefined
          ? {}
          : { command_timeout_ms: screenshot.command_timeout_ms }),
      };
    }
    return passiveBrowserParameters(
      screenshot as PassiveCaptureWebScreenshotInput,
      result,
    );
  }
  return passiveBrowserParameters(
    input as Exclude<BrowserEvidenceInput, CaptureWebScreenshotInput>,
    result,
  );
};

const passiveBrowserParameters = (
  input: PassiveBrowserEvidenceInput,
  result: BrowserEvidenceResult,
): EvidenceObservation["parameters"] => {
  if (!("cdp_endpoint" in input)) {
    if ("before_scenario" in input)
      return {
        comparison_kind: "browser_scenario",
        before_browser: input.before_scenario.browser,
        after_browser: input.after_scenario.browser,
        before_start_origin: input.before_scenario.scenario.start_origin,
        after_start_origin: input.after_scenario.scenario.start_origin,
        normalization_sha256: commitBrowserScenarioNormalization(
          input.normalization,
        ).sha256,
      };
    if ("inspection" in input.before && "inspection" in input.after)
      return {
        before_target_id: input.before.inspection.target.target_id,
        before_capture_ended_at:
          input.before.inspection.capture_window.ended_at,
        after_target_id: input.after.inspection.target.target_id,
        after_capture_ended_at: input.after.inspection.capture_window.ended_at,
      };
    if (isScreenshotComparison(input))
      return {
        before_artifact_sha256: input.before.sha256,
        after_artifact_sha256: input.after.sha256,
        channel_threshold: input.channel_threshold,
        region_cell_pixels: input.region_cell_pixels,
        max_regions: input.max_regions,
        include_diff_image: input.include_diff_image,
        ...(input.regions === undefined ? {} : { regions: input.regions }),
        ...(input.max_region_pixel_visits === undefined
          ? {}
          : { max_region_pixel_visits: input.max_region_pixel_visits }),
      };
    throw new Error("Browser comparison input did not match a comparison type");
  }
  const observedOrigin = browserResultTargetOrigin(result);
  const scope = {
    cdp_endpoint: input.cdp_endpoint.recorded,
    allowed_origins:
      input.allowed_origins.length > 0
        ? input.allowed_origins
        : "target_id" in input &&
            observedOrigin !== undefined &&
            observedOrigin !== FILE_PAGE_ORIGIN
          ? [observedOrigin]
          : [],
    ...("allowed_file_paths" in input && input.allowed_file_paths.length > 0
      ? { allowed_file_paths: input.allowed_file_paths }
      : {}),
    ...("discovery_timeout_ms" in input &&
    input.discovery_timeout_ms !== undefined
      ? { discovery_timeout_ms: input.discovery_timeout_ms }
      : {}),
    ...("command_timeout_ms" in input && input.command_timeout_ms !== undefined
      ? { command_timeout_ms: input.command_timeout_ms }
      : {}),
  };
  if (!("target_id" in input)) return scope;
  return {
    ...scope,
    target_id: input.target_id,
    ...("observation_ms" in input
      ? { observation_ms: input.observation_ms }
      : {}),
    ...("timeline_retained_bytes" in input &&
    input.timeline_retained_bytes !== undefined
      ? { timeline_retained_bytes: input.timeline_retained_bytes }
      : {}),
    ...("include_accessibility_text" in input
      ? {
          include_accessibility_text: input.include_accessibility_text,
          include_console_text: input.include_console_text,
          include_json_body_shapes: input.include_json_body_shapes,
          include_websocket_shapes: input.include_websocket_shapes,
          include_storage_keys: input.include_storage_keys,
          include_storage_fingerprints: input.include_storage_fingerprints,
          ...("include_script_sources" in input
            ? { include_script_sources: input.include_script_sources }
            : {}),
        }
      : {}),
    ...("fetch_source_maps" in input
      ? {
          fetch_source_maps: input.fetch_source_maps,
          ...(input.source_map_limits === undefined
            ? {}
            : { source_map_limits: input.source_map_limits }),
          ...(input.semantic_precision === undefined
            ? {}
            : { semantic_precision: input.semantic_precision }),
          ...(input.max_heap_mb === undefined
            ? {}
            : { max_heap_mb: input.max_heap_mb }),
          ...(input.analysis_timeout_ms === undefined
            ? {}
            : { analysis_timeout_ms: input.analysis_timeout_ms }),
          ...(input.total_analysis_timeout_ms === undefined
            ? {}
            : { total_analysis_timeout_ms: input.total_analysis_timeout_ms }),
          ...(input.source_map_fetch_timeout_ms === undefined
            ? {}
            : {
                source_map_fetch_timeout_ms: input.source_map_fetch_timeout_ms,
              }),
        }
      : {}),
  };
};

const browserResultTargetOrigin = (
  result: BrowserEvidenceResult,
): string | undefined => {
  if (
    "inspection" in result &&
    typeof result.inspection === "object" &&
    result.inspection !== null &&
    "target" in result.inspection &&
    typeof result.inspection.target === "object" &&
    result.inspection.target !== null &&
    "origin" in result.inspection.target &&
    typeof result.inspection.target.origin === "string"
  )
    return result.inspection.target.origin;
  if ("capture" in result) return result.capture.target_origin ?? undefined;
  if (!("target" in result)) return undefined;
  if ("origin" in result.target) return result.target.origin;
  if ("initial_url" in result.target)
    return sanitizeBrowserUrl(result.target.initial_url).origin ?? undefined;
  return undefined;
};

const isScreenshotComparison = (
  input: BrowserEvidenceInput,
): input is CompareWebScreenshotsInput => "channel_threshold" in input;
