import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "../providers/classifyProviderFailure.js";
import { CDP_BROWSER_PROVIDER_IDENTITY } from "../domain/comparisonEvidenceIdentity.js";
import { comparePngScreenshots } from "../domain/pngVisualDiff.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { Evidence } from "../domain/evidence.js";
import type {
  InspectWebPageInput,
  ListBrowserTargetsInput,
} from "../domain/browserObservation.js";
import {
  webBundleAcquisitionPartialObservationSchema,
  webBundleAnalysisSchema,
  type AnalyzeWebBundleInput,
} from "../domain/webBundleAnalysis.js";
import {
  webObservationSessionSchema,
  type ObserveWebSessionInput,
} from "../domain/browserSession.js";
import {
  webMcpDiscoverySchema,
  type DiscoverWebMcpToolsInput,
} from "../domain/webMcpDiscovery.js";
import {
  browserCaptureComparisonSchema,
  compareBrowserCaptures,
  type BrowserCaptureComparisonRequest,
} from "../domain/browserCaptureComparison.js";
import {
  isPassiveWebScreenshotInput,
  webScreenshotSchema,
  webScreenshotDiffSchema,
  type CaptureWebScreenshotInput,
  type CompareWebScreenshotsInput,
  type OwnedCaptureWebScreenshotInput,
} from "../domain/webScreenshot.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../domain/result.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { BrowserObservationPort } from "../ports/BrowserObservationPort.js";
import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import { createBrowserEvidence } from "./BrowserEvidence.js";
import {
  admitBrowserCaptureComparison,
  resolveBrowserCaptureComparison,
  type ResolvedBrowserCaptureComparison,
} from "./browserCaptureComparisonSources.js";
import type { EvidenceLookup } from "./EvidenceInputResolver.js";
import { jsonValueSchema } from "../domain/jsonValue.js";
import {
  completeProviderEvidence,
  keepIncompleteObservation,
  parseProviderJsonReport,
} from "./ProviderOperationExecution.js";
import {
  browserTargetListSchema,
  webPageInspectionSchema,
} from "../domain/browserObservationSchemas.js";

/** Each completed provider response is admitted by its own operation contract. */
const browserResultSchemas = {
  list_browser_targets: browserTargetListSchema,
  inspect_web_page: webPageInspectionSchema,
  analyze_web_bundle: webBundleAnalysisSchema,
  observe_web_session: webObservationSessionSchema,
  discover_webmcp_tools: webMcpDiscoverySchema,
  capture_web_screenshot: webScreenshotSchema,
  compare_web_captures: browserCaptureComparisonSchema,
  compare_web_screenshots: webScreenshotDiffSchema,
};

/** List browser targets within the endpoint and origin scope in the request. */
export const listBrowserTargets =
  completedBrowserObservation<ListBrowserTargetsInput>(
    "list_browser_targets",
    (provider, input, options) => provider.listTargets(input, options),
  );

/** Inspect one page within the endpoint and origin scope in the request. */
export const inspectWebPage = async (
  browser: BrowserObservationPort | undefined,
  input: InspectWebPageInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const ready = requireBrowser(browser, "inspect_web_page", options);
  if (!ready.ok) return ready;
  const result = await ready.value.inspectPage(input, options);
  if (!result.ok)
    return retainBrowserObservation(
      result.error,
      input,
      ready.value,
      "inspect_web_page",
    );
  return result.ok
    ? browserEvidence(
        "inspect_web_page",
        input,
        result.value,
        ready.value.identity(),
        options,
      )
    : result;
};

/** Capture requested sources and derive static web-bundle evidence. */
export const analyzeWebBundle = async (
  browser: BrowserObservationPort | undefined,
  input: AnalyzeWebBundleInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const ready = requireBrowser(browser, "analyze_web_bundle", options);
  if (!ready.ok) return ready;
  const analyzed = await ready.value.analyzeBundle(input, options);
  if (!analyzed.ok)
    return retainBrowserObservation(
      analyzed.error,
      input,
      ready.value,
      "analyze_web_bundle",
    );
  return browserEvidence(
    "analyze_web_bundle",
    input,
    analyzed.value,
    ready.value.identity(),
    options,
  );
};

/** Observe navigation caused by external user actions during one armed window. */
export const observeWebSession =
  completedBrowserObservation<ObserveWebSessionInput>(
    "observe_web_session",
    (provider, input, options) => provider.observeSession(input, options),
  );

/** Discover WebMCP declarations without exposing an invocation surface. */
export const discoverWebMcpTools =
  completedBrowserObservation<DiscoverWebMcpToolsInput>(
    "discover_webmcp_tools",
    (provider, input, options) => provider.discoverWebMcpTools(input, options),
  );

/**
 * Compare two already-normalized web captures without external access. Each
 * capture is inline or a retained Evidence reference from `lookup`; the
 * comparison links the retained records it read.
 */
export const compareWebCaptureEvidence = (
  request: unknown,
  lookup?: EvidenceLookup,
): Promise<Result<Evidence, AnalysisError>> =>
  compareResolvedWebCaptures(() =>
    admitBrowserCaptureComparison(request, lookup),
  );

/** Compare a request its adapter already parsed, reusing its inline captures. */
export const compareParsedWebCaptureEvidence = (
  request: BrowserCaptureComparisonRequest,
  lookup?: EvidenceLookup,
): Promise<Result<Evidence, AnalysisError>> =>
  compareResolvedWebCaptures(() =>
    resolveBrowserCaptureComparison(request, lookup),
  );

const compareResolvedWebCaptures = async (
  resolve: () => Result<ResolvedBrowserCaptureComparison, AnalysisError>,
): Promise<Result<Evidence, AnalysisError>> => {
  const resolved = resolve();
  if (!resolved.ok) return resolved;
  const { input, sources } = resolved.value;
  try {
    return browserEvidence(
      "compare_web_captures",
      input,
      compareBrowserCaptures(input),
      CDP_BROWSER_PROVIDER_IDENTITY,
      {},
      sources,
    );
  } catch (cause) {
    return err(
      classifyProviderFailure(
        cause,
        comparisonFailureDialect("compare_web_captures"),
      ),
    );
  }
};

/** Capture one visible-viewport screenshot from an existing configured page. */
export const captureWebScreenshot = async (
  browser: BrowserObservationPort | undefined,
  input: CaptureWebScreenshotInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const ready = requireBrowser(browser, "capture_web_screenshot", options);
  if (!ready.ok) return ready;
  if (!isPassiveWebScreenshotInput(input))
    return err(
      new AnalysisInputError("capture_web_screenshot", {}, [
        {
          path: ["cdp_endpoint"],
          reason: "invalid_format",
          message: "Passive mode requires cdp_endpoint and target_id",
        },
      ]),
    );
  const captured = await ready.value.captureScreenshot(input, options);
  return captured.ok
    ? browserEvidence(
        "capture_web_screenshot",
        input,
        captured.value,
        ready.value.identity(),
        options,
      )
    : captured;
};

/** Capture one visible-viewport screenshot in a disposable owned headless browser. */
export const captureOwnedWebScreenshot = async (
  provider: BrowserScenarioCapturePort | undefined,
  input: OwnedCaptureWebScreenshotInput,
  options: ExecutionOptions = {},
): Promise<Result<Evidence, AnalysisError>> => {
  if (provider === undefined || provider.captureScreenshot === undefined)
    return err(
      new AnalysisCapabilityUnavailableError(
        "rea-playwright-browser-scenario",
        "capture_web_screenshot",
        "browser scenario provider is not configured",
      ),
    );
  if (options.signal?.aborted)
    return err(cancelledBy("capture_web_screenshot", options.signal));
  const captured = await provider.captureScreenshot(input, options);
  return captured.ok
    ? browserEvidence(
        "capture_web_screenshot",
        input,
        captured.value,
        provider.identity(),
        options,
      )
    : captured;
};

/** Compare two self-verifying PNG artifacts without external access. */
export const compareWebScreenshotEvidence = async (
  input: CompareWebScreenshotsInput,
): Promise<Result<Evidence, AnalysisError>> => {
  try {
    return browserEvidence(
      "compare_web_screenshots",
      input,
      comparePngScreenshots(input),
      CDP_BROWSER_PROVIDER_IDENTITY,
      {},
    );
  } catch (cause) {
    if (cause instanceof TypeError)
      return err(
        new AnalysisInputError("compare_web_screenshots", { cause }, [
          { path: [], reason: "invalid_format", message: cause.message },
        ]),
      );
    return err(
      classifyProviderFailure(
        cause,
        comparisonFailureDialect("compare_web_screenshots"),
      ),
    );
  }
};

const comparisonFailureDialect = (
  operation: "compare_web_captures" | "compare_web_screenshots",
): ProviderFailureDialect => ({
  operation,
  providerId: CDP_BROWSER_PROVIDER_IDENTITY.id,
  attribute: (error) =>
    error instanceof BrowserObservationError
      ? error.forOperation(operation)
      : error,
  unclassified: (cause, details) =>
    new ProviderAdapterError(CDP_BROWSER_PROVIDER_IDENTITY.id, operation, {
      ...details,
      cause,
    }),
});

const requireBrowser = (
  browser: BrowserObservationPort | undefined,
  operation: string,
  options: ExecutionOptions,
): Result<BrowserObservationPort, AnalysisError> => {
  if (browser === undefined)
    return err(
      new AnalysisCapabilityUnavailableError(
        "rea-cdp-browser",
        operation,
        "browser observation provider is not configured",
      ),
    );
  if (options.signal?.aborted)
    return err(cancelledBy(operation, options.signal));
  return ok(browser);
};

type BrowserEvidenceInput = Parameters<typeof createBrowserEvidence>[1];
type BrowserObservationFacts = Parameters<
  typeof createBrowserEvidence
>[2]["facts"];

function completedBrowserObservation<Input extends BrowserEvidenceInput>(
  operation: keyof typeof browserResultSchemas,
  observe: (
    provider: BrowserObservationPort,
    input: Input,
    options: ExecutionOptions,
  ) => Promise<Result<BrowserObservationFacts, AnalysisError>>,
) {
  return async (
    browser: BrowserObservationPort | undefined,
    input: Input,
    options: ExecutionOptions = {},
  ): Promise<Result<Evidence, AnalysisError>> => {
    const ready = requireBrowser(browser, operation, options);
    if (!ready.ok) return ready;
    const observed = await observe(ready.value, input, options);
    return observed.ok
      ? browserEvidence(
          operation,
          input,
          observed.value,
          ready.value.identity(),
          options,
        )
      : observed;
  };
}

const browserEvidence = (
  operation: Parameters<typeof createBrowserEvidence>[0],
  input: BrowserEvidenceInput,
  result: BrowserObservationFacts,
  provider: Parameters<typeof createBrowserEvidence>[3],
  options: ExecutionOptions,
  evidenceLinks?: readonly string[],
): Result<Evidence, AnalysisError> => {
  const report = parseProviderJsonReport(
    operation,
    result,
    browserResultSchemas[operation],
    "Browser provider returned non-JSON observation data.",
    "Browser provider returned a malformed completed observation.",
  );
  if (!report.ok) return report;
  return completeProviderEvidence(
    createBrowserEvidence(
      operation,
      input,
      {
        ...report.value,
        ...(evidenceLinks === undefined ? {} : { evidenceLinks }),
      },
      provider,
    ),
    options.signal,
  );
};

const NON_JSON_BROWSER_OBSERVATION =
  "Browser provider retained a non-JSON incomplete observation.";

/** Promote completed page or bundle facts; keep only a JSON-safe incomplete observation. */
const retainBrowserObservation = (
  error: AnalysisError,
  input: InspectWebPageInput | AnalyzeWebBundleInput,
  provider: BrowserObservationPort,
  errorOperation: "inspect_web_page" | "analyze_web_bundle",
): Result<Evidence, AnalysisError> => {
  // Project source JSON before interpreting any provider-owned discriminants.
  keepIncompleteObservation(
    error,
    errorOperation,
    NON_JSON_BROWSER_OBSERVATION,
  );
  const seen = new Set<AnalysisError>();
  const promoted = new Map<object, Evidence>();
  let current: AnalysisError | undefined = error;
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    const partial = current.partialObservation;
    if (partial !== undefined) {
      const evidence =
        promoted.get(partial) ??
        promoteBrowserObservation(partial, input, provider, errorOperation);
      if (evidence !== undefined) {
        promoted.set(partial, evidence);
        current.partialObservation = evidence;
      }
    }
    current = current.cleanupPrimary;
  }
  return err(error);
};

/** Each cleanup owner can become the selected error after cleanup succeeds. */
const promoteBrowserObservation = (
  partial: NonNullable<AnalysisError["partialObservation"]>,
  input: InspectWebPageInput | AnalyzeWebBundleInput,
  provider: BrowserObservationPort,
  errorOperation: "inspect_web_page" | "analyze_web_bundle",
): Evidence | undefined => {
  if (
    errorOperation === "analyze_web_bundle" &&
    "kind" in partial &&
    partial.kind === "web-bundle-acquisition"
  ) {
    const acquisition =
      webBundleAcquisitionPartialObservationSchema.safeParse(partial);
    if (acquisition.success) {
      return createBrowserEvidence(
        "analyze_web_bundle",
        input,
        { source: jsonValueSchema.parse(partial), facts: acquisition.data },
        provider.identity(),
      );
    }
  }
  if (
    errorOperation === "analyze_web_bundle" &&
    !("evidence_id" in partial) &&
    "observations" in partial &&
    "capture" in partial
  ) {
    const bundle = webBundleAnalysisSchema.safeParse(partial);
    if (bundle.success) {
      return createBrowserEvidence(
        "analyze_web_bundle",
        input,
        { source: jsonValueSchema.parse(partial), facts: bundle.data },
        provider.identity(),
      );
    }
  } else if (
    !("evidence_id" in partial) &&
    "target" in partial &&
    "network" in partial &&
    "capture_window" in partial
  ) {
    const inspection = webPageInspectionSchema.safeParse(partial);
    if (inspection.success) {
      const pageInput: InspectWebPageInput =
        "fetch_source_maps" in input
          ? (({ fetch_source_maps: _fetchSourceMaps, ...page }) => page)(input)
          : input;
      return createBrowserEvidence(
        "inspect_web_page",
        pageInput,
        { source: jsonValueSchema.parse(partial), facts: inspection.data },
        provider.identity(),
      );
    }
  }
  return undefined;
};
