import { finalizedResult, runOwned } from "../providers/runOwned.js";
import type { ConfigurationError } from "../domain/configurationErrors.js";
import {
  DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE,
  type JavaScriptMemberMutationAllowance,
} from "../domain/javascript/javascriptSemanticWorkAllowance.js";
import type { BrowserObservationPort } from "../ports/BrowserObservationPort.js";
import type {
  ProviderIdentity,
  ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import {
  sanitizeBrowserUrl,
  type InspectWebPageInput,
  type ListBrowserTargetsInput,
  FILE_PAGE_ORIGIN,
} from "../domain/browserObservation.js";
import {
  browserTargetListSchema,
  webPageInspectionSchema,
  type BrowserTargetList,
  type WebPageInspection,
} from "../domain/browserObservationSchemas.js";
import {
  IsolatedWebBundleAnalyzer,
  type WebBundleAnalysisAdmission,
} from "./IsolatedWebBundleAnalyzer.js";
import { sourceMapsWithCaptureExclusions } from "../domain/webSourceMapCoverage.js";
import {
  webSourceMapFetchPartialObservationSchema,
  type AnalyzeWebBundleInput,
  type WebBundleAnalysis,
  type WebSourceMaps,
  type WebBundleAcquisitionPartialObservation,
} from "../domain/webBundleAnalysis.js";
import {
  webObservationSessionSchema,
  type ObserveWebSessionInput,
  type WebObservationSession,
} from "../domain/browserSession.js";
import {
  webMcpDiscoverySchema,
  type DiscoverWebMcpToolsInput,
  type WebMcpDiscovery,
} from "../domain/webMcpDiscovery.js";
import {
  isPassiveWebScreenshotInput,
  webScreenshotSchema,
  type CaptureWebScreenshotInput,
  type PassiveCaptureWebScreenshotInput,
  type WebScreenshot,
} from "../domain/webScreenshot.js";
import {
  AnalysisError,
  type AnalysisPartialObservation,
} from "../domain/analysisErrorBase.js";
import { analysisErrorWithCancellation } from "../domain/analysisErrorCancellation.js";
import { providerCleanupErrorFromFailures } from "../domain/analysisErrorCleanup.js";
import {
  AnalysisInputError,
  cancelledBy,
  carriedReason,
  isAborted,
} from "../domain/analysisErrorCore.js";
import { BrowserObservationError } from "../domain/browserObservationError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  hasCdpTargetWebSocket,
  type CdpEndpointDiscovery,
  type CdpEndpointTarget,
} from "./CdpEndpoint.js";
import {
  attachCdpTargetSession,
  closeCdpTargetSession,
  openCdpEndpoint,
  openCdpTargetSession,
  type CdpTargetSession,
} from "./CdpTargetSession.js";
import { capturePage, type CapturedPage } from "./CdpPageCapture.js";
import {
  selectedCdpCommandTimeoutMs,
  selectedCdpDiscoveryTimeoutMs,
} from "../domain/browserDeadline.js";
import { fetchWebSourceMaps } from "./WebSourceMapFetcher.js";
import { authorizeCdpTarget } from "./CdpAuthorizedTarget.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import { observeCdpSession } from "./CdpObservationSession.js";
import { discoverWebMcp } from "./CdpWebMcpDiscovery.js";
import { captureCdpScreenshot } from "./CdpScreenshot.js";
import { ArtifactResourceScope } from "../resources/index.js";
import { artifactCloseFailureDialect } from "../providers/artifactCloseFailure.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";

import { CDP_BROWSER_PROVIDER_IDENTITY } from "../domain/comparisonEvidenceIdentity.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import {
  CdpTargetSessionOwner,
  bindCdpTransportCleanup,
} from "./CdpTargetSessionOwner.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import { fileScopeKey, fileUrlScopeKey } from "./CdpFileScope.js";
/** Passive browser observation through a selected user-owned CDP endpoint. */
export class CdpBrowserProvider implements BrowserObservationPort {
  readonly #owner = new CdpTargetSessionOwner();
  /** Page files whose close failed after a screenshot hashed them. */
  readonly #unclosedFiles = new ArtifactResourceScope();
  readonly #bundleAnalyzer: IsolatedWebBundleAnalyzer;
  #activeOperations = 0;
  #closing = false;
  readonly #closeAttempt = new RetryableClose();
  readonly #idleWaiters = new Set<() => void>();

  readonly #memberMutationAllowance: () => Result<
    JavaScriptMemberMutationAllowance,
    ConfigurationError
  >;

  /**
   * `memberMutationAllowance` resolves the accepted operation's allowance at
   * each bundle analysis; the default applies when the host selects none.
   */
  constructor(
    admission?: WebBundleAnalysisAdmission,
    memberMutationAllowance: () => Result<
      JavaScriptMemberMutationAllowance,
      ConfigurationError
    > = () => ok(DEFAULT_JAVASCRIPT_MEMBER_MUTATION_ALLOWANCE),
  ) {
    this.#bundleAnalyzer = new IsolatedWebBundleAnalyzer(undefined, admission);
    this.#memberMutationAllowance = memberMutationAllowance;
  }

  async close(): Promise<void> {
    this.#closing = true;
    return await this.#closeAttempt.run(() => this.#closeResources());
  }

  async #closeResources(): Promise<void> {
    const drained = this.#waitForActiveOperations();
    const outcomes = await Promise.allSettled([
      drained.then(() => this.#owner.close()),
      // Closing the analyzer cancels work that may be keeping an operation active.
      this.#bundleAnalyzer.close(),
      drained.then(async () => {
        try {
          await this.#unclosedFiles.retryCleanup();
        } catch (cause: unknown) {
          throw classifyProviderFailure(
            cause,
            artifactCloseFailureDialect(
              CDP_BROWSER_PROVIDER_IDENTITY.id,
              "analyze_web_bundle",
              "retained browser page files",
            ),
          );
        }
      }),
    ]);
    const failures = outcomes.flatMap((outcome) =>
      outcome.status === "rejected" ? [outcome.reason as unknown] : [],
    );
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      const typed = failures.filter(
        (failure): failure is AnalysisError => failure instanceof AnalysisError,
      );
      throw providerCleanupErrorFromFailures(
        CDP_BROWSER_PROVIDER_IDENTITY.id,
        typed,
        "Browser transport and analyzer cleanup remain incomplete",
        { operation: "analyze_web_bundle", causes: failures },
      );
    }
  }

  async #waitForActiveOperations(): Promise<void> {
    // An active capture may still hand off a file after its first close fails.
    while (this.#activeOperations > 0)
      await new Promise<void>((resolve) => this.#idleWaiters.add(resolve));
  }

  async #withAdmission<Value>(
    operation: BrowserObservationOperation,
    work: () => Promise<Result<Value, AnalysisError>>,
  ): Promise<Result<Value, AnalysisError>> {
    if (this.#closing)
      return err(
        new ProviderAdapterError(CDP_BROWSER_PROVIDER_IDENTITY.id, operation, {
          diagnostics: { reason: "provider_closed" },
          userMessage: "Browser provider is closed to new observations.",
        }),
      );
    this.#activeOperations += 1;
    try {
      return await work();
    } finally {
      this.#activeOperations -= 1;
      if (this.#activeOperations === 0) {
        for (const resolve of this.#idleWaiters) resolve();
        this.#idleWaiters.clear();
      }
    }
  }

  identity(): ProviderIdentity {
    return CDP_BROWSER_PROVIDER_IDENTITY;
  }

  async listTargets(
    input: ListBrowserTargetsInput,
    options: ExecutionOptions = {},
  ): Promise<Result<BrowserTargetList, AnalysisError>> {
    return await this.#withAdmission("list_browser_targets", () =>
      this.#listTargets(input, options),
    );
  }

  async #listTargets(
    input: ListBrowserTargetsInput,
    options: ExecutionOptions,
  ): Promise<Result<BrowserTargetList, AnalysisError>> {
    try {
      const endpoint = await openCdpEndpoint(
        input.cdp_endpoint,
        "list_browser_targets",
        {
          signal: options.signal,
          discoveryTimeoutMs: selectedCdpDiscoveryTimeoutMs(
            input.discovery_timeout_ms,
          ),
          owner: this.#owner,
          reuseBrowserSocket: true,
        },
      );
      if (endpoint.connection !== undefined) {
        if (endpoint.reusableBrowserSocket === true)
          await this.#owner.releaseBrowserSocket(endpoint.connection);
        else await this.#owner.finish(endpoint.connection);
      }
      const { discovery } = endpoint;
      const selected = selectTargets(
        discovery,
        input.allowed_origins.length === 0
          ? undefined
          : new Set(input.allowed_origins),
        new Set(input.allowed_file_paths.map(fileScopeKey)),
      );
      return ok(
        browserTargetListSchema.parse({
          browser: discovery.version,
          targets: selected.allowed,
          excluded: selected.excluded,
          limitations: [
            ...(discovery.limitations ?? []),
            input.allowed_origins.length === 0
              ? "All page targets with supported HTTP(S) URLs and a validated CDP transport are listed."
              : "Only page targets with a validated CDP transport whose current URL matches an explicitly requested exact origin are listed.",
            ...(input.allowed_file_paths.length === 0
              ? []
              : [
                  "file: page targets are listed only when their URL names an allowed file path exactly.",
                ]),
            ...(selected.unconnectable === 0
              ? []
              : [
                  `${String(selected.unconnectable)} otherwise allowed page target(s) lacked a validated direct CDP WebSocket and were excluded.`,
                ]),
            ...(selected.allowed.some((target) => target.attached === null)
              ? [
                  "CDP discovery could not establish debugger attachment state for one or more targets.",
                ]
              : []),
          ],
        }),
      );
    } catch (cause: unknown) {
      return err(providerError(cause, "list_browser_targets", options.signal));
    }
  }

  async inspectPage(
    input: InspectWebPageInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebPageInspection, AnalysisError>> {
    return await this.#withAdmission("inspect_web_page", () =>
      this.#inspectPage(input, options),
    );
  }

  async #inspectPage(
    input: InspectWebPageInput,
    options: ExecutionOptions,
  ): Promise<Result<WebPageInspection, AnalysisError>> {
    try {
      const captured = await this.#capture(input, options, "inspect_web_page");
      return ok(webPageInspectionSchema.parse(captured.inspection));
    } catch (cause: unknown) {
      return err(providerError(cause, "inspect_web_page", options.signal));
    }
  }

  async analyzeBundle(
    input: AnalyzeWebBundleInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebBundleAnalysis, AnalysisError>> {
    return await this.#withAdmission("analyze_web_bundle", () =>
      this.#analyzeBundle(input, options),
    );
  }

  async #analyzeBundle(
    input: AnalyzeWebBundleInput,
    options: ExecutionOptions,
  ): Promise<Result<WebBundleAnalysis, AnalysisError>> {
    // An invalid setting is refused before capture, never replaced by the default.
    const memberMutationAllowance = this.#memberMutationAllowance();
    if (!memberMutationAllowance.ok) return memberMutationAllowance;
    const admission = await this.#bundleAnalyzer.reserve();
    if (!admission.ok) return admission;
    let captured: CapturedPage | undefined;
    try {
      captured = await this.#capture(input, options, "analyze_web_bundle");
      let sourceMaps: WebSourceMaps | undefined;
      if (input.fetch_source_maps) {
        const fetched = await fetchWebSourceMaps(
          captured.sourceMapRequests,
          {
            ...input,
            allowed_origins:
              input.allowed_origins.length > 0
                ? input.allowed_origins
                : [captured.inspection.target.origin],
          },
          options.signal,
        );
        if (!fetched.ok) {
          const partial = webSourceMapFetchPartialObservationSchema.safeParse(
            fetched.error.partialObservation,
          );
          if (partial.success)
            fetched.error.partialObservation = {
              kind: "web-bundle-acquisition",
              inspection: captured.inspection,
              source_maps: sourceMapsWithCaptureExclusions(
                partial.data.source_maps,
                captured.inspection.completeness.excluded,
              ),
              analysis_status: "not_performed",
            } satisfies WebBundleAcquisitionPartialObservation;
          else fetched.error.retainPartialObservation(captured.inspection);
          return err(fetched.error);
        }
        sourceMaps = sourceMapsWithCaptureExclusions(
          fetched.value,
          captured.inspection.completeness.excluded,
        );
      }
      return await this.#bundleAnalyzer.analyze(
        captured.inspection,
        sourceMaps ?? {
          status: "not_requested",
          requested: 0,
          processed: 0,
          items: [],
        },
        input,
        options.signal,
        memberMutationAllowance.value,
      );
    } catch (cause: unknown) {
      // Capture and analyzer work can still throw the exact caller reason.
      if (options.signal?.aborted === true && cause === options.signal.reason) {
        return err(
          cancelledBy(
            "analyze_web_bundle",
            carriedReason(cause),
            captured === undefined
              ? {}
              : { partialObservation: captured.inspection },
          ),
        );
      }
      return err(providerError(cause, "analyze_web_bundle", options.signal));
    } finally {
      this.#bundleAnalyzer.releaseReservation();
    }
  }

  async observeSession(
    input: ObserveWebSessionInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebObservationSession, AnalysisError>> {
    return await this.#withAdmission("observe_web_session", () =>
      this.#observeSession(input, options),
    );
  }

  async #observeSession(
    input: ObserveWebSessionInput,
    options: ExecutionOptions,
  ): Promise<Result<WebObservationSession, AnalysisError>> {
    try {
      return ok(
        webObservationSessionSchema.parse(
          await withTargetSession(
            input,
            "observe_web_session",
            options,
            observeCdpSession,
            this.#owner,
          ),
        ),
      );
    } catch (cause: unknown) {
      return err(providerError(cause, "observe_web_session", options.signal));
    }
  }

  async discoverWebMcpTools(
    input: DiscoverWebMcpToolsInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebMcpDiscovery, AnalysisError>> {
    return await this.#withAdmission("discover_webmcp_tools", () =>
      this.#discoverWebMcpTools(input, options),
    );
  }

  async #discoverWebMcpTools(
    input: DiscoverWebMcpToolsInput,
    options: ExecutionOptions,
  ): Promise<Result<WebMcpDiscovery, AnalysisError>> {
    try {
      return ok(
        webMcpDiscoverySchema.parse(
          await withTargetSession(
            input,
            "discover_webmcp_tools",
            options,
            discoverWebMcp,
            this.#owner,
          ),
        ),
      );
    } catch (cause: unknown) {
      return err(providerError(cause, "discover_webmcp_tools", options.signal));
    }
  }

  async captureScreenshot(
    input: CaptureWebScreenshotInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebScreenshot, AnalysisError>> {
    return await this.#withAdmission("capture_web_screenshot", async () => {
      try {
        return await this.#unclosedFiles.run(() =>
          this.#captureScreenshot(input, options),
        );
      } catch (cause: unknown) {
        const failure = classifyProviderFailure(
          cause,
          artifactCloseFailureDialect(
            CDP_BROWSER_PROVIDER_IDENTITY.id,
            "capture_web_screenshot",
            "retained browser page files",
          ),
        );
        return err(
          isAborted(options.signal)
            ? analysisErrorWithCancellation(
                failure,
                cancelledBy("capture_web_screenshot", options.signal),
              )
            : failure,
        );
      }
    });
  }

  async #captureScreenshot(
    input: CaptureWebScreenshotInput,
    options: ExecutionOptions,
  ): Promise<Result<WebScreenshot, AnalysisError>> {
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
    const passive: PassiveCaptureWebScreenshotInput = input;
    try {
      return ok(
        webScreenshotSchema.parse(
          await withTargetSession(
            passive,
            "capture_web_screenshot",
            options,
            (context) =>
              captureCdpScreenshot(context, (handle, resource) => {
                this.#unclosedFiles.retain({
                  kind: "file-handle",
                  resource,
                  handle,
                });
              }),
            this.#owner,
            // A cancelled capture keeps the screenshot it already finished.
            (screenshot) => screenshot,
          ),
        ),
      );
    } catch (cause: unknown) {
      return err(
        providerError(cause, "capture_web_screenshot", options.signal),
      );
    }
  }

  async #capture(
    input: InspectWebPageInput,
    options: ExecutionOptions,
    operation: "inspect_web_page" | "analyze_web_bundle",
  ): Promise<CapturedPage> {
    return await withTargetSession(
      input,
      operation,
      options,
      async (session) => await capturePage({ ...session, operation }),
      this.#owner,
      (captured) => captured.inspection,
    );
  }
}

/** Facts and transport handed to one target operation. */
interface CdpTargetOperationSession<Input> {
  readonly connection: CdpTargetSession["connection"];
  readonly sessionId: CdpTargetSession["sessionId"];
  readonly discovery: CdpEndpointDiscovery;
  readonly target: CdpEndpointTarget;
  readonly input: Input;
  readonly signal?: AbortSignal;
  readonly progress?: NonNullable<ExecutionOptions["progress"]>;
}

/** Authorize one discovered target, run work in its session, and release or close REA's socket. */
const withTargetSession = async <
  Input extends Pick<
    InspectWebPageInput,
    | "cdp_endpoint"
    | "target_id"
    | "allowed_origins"
    | "discovery_timeout_ms"
    | "command_timeout_ms"
  >,
  Output,
>(
  input: Input,
  operation: BrowserObservationOperation,
  options: ExecutionOptions,
  work: (session: CdpTargetOperationSession<Input>) => Promise<Output>,
  owner: CdpTargetSessionOwner,
  partialObservation?: (output: Output) => AnalysisPartialObservation,
): Promise<Output> => {
  const discoveryTimeoutMs = selectedCdpDiscoveryTimeoutMs(
    input.discovery_timeout_ms,
  );
  const commandTimeoutMs = selectedCdpCommandTimeoutMs(
    input.command_timeout_ms,
  );
  const endpoint = await openCdpEndpoint(input.cdp_endpoint, operation, {
    signal: options.signal,
    discoveryTimeoutMs,
    owner,
    commandTimeoutMs,
    reuseBrowserSocket: true,
  });
  let targetSession: CdpTargetSession | undefined;
  let attachAttempted = false;
  let attachRejected = false;
  const finalized = await runOwned<Output>(
    async () => {
      try {
        const { target, allowedOrigins } = authorizeCdpTarget(
          endpoint.discovery,
          input,
          operation,
        );
        // The authorization owner already derived the target origin scope,
        // including the scope keys of allowed files.
        const scopedInput =
          input.allowed_origins.length > 0 &&
          !(
            "allowed_file_paths" in input &&
            (input.allowed_file_paths as readonly string[]).length > 0
          )
            ? input
            : { ...input, allowed_origins: [...allowedOrigins] };
        if (endpoint.connection === undefined) {
          targetSession = await openCdpTargetSession(
            endpoint.discovery,
            target,
            operation,
            options.signal,
            { commandTimeoutMs },
            owner,
          );
        } else {
          attachAttempted = true;
          targetSession = await attachCdpTargetSession(
            endpoint.connection,
            target,
            operation,
            options.signal,
            owner,
          );
        }
        return ok(
          await work({
            connection: targetSession.connection,
            sessionId: targetSession.sessionId,
            discovery: endpoint.discovery,
            target,
            input: scopedInput,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(options.progress === undefined
              ? {}
              : { progress: options.progress }),
          }),
        );
      } catch (cause: unknown) {
        attachRejected = cause instanceof CdpCommandRejection;
        return err(providerError(cause, operation));
      }
    },
    {
      providerId: CDP_BROWSER_PROVIDER_IDENTITY.id,
      operation,
      signal: options.signal,
      ...(partialObservation === undefined
        ? { diagnostics: () => undefined }
        : { partial: partialObservation }),
      close: async () => {
        try {
          if (targetSession !== undefined)
            await closeCdpTargetSession(
              targetSession,
              options.signal,
              owner,
              endpoint.reusableBrowserSocket === true,
            );
          if (
            endpoint.connection !== undefined &&
            endpoint.connection !== targetSession?.connection
          ) {
            if (endpoint.reusableBrowserSocket === true) {
              // A correlated rejection confirms this attach created no session.
              // A lost or unusable reply can leave an attachment on the socket.
              if (attachAttempted && !attachRejected)
                await owner.evictBrowserSocket(endpoint.connection);
              else await owner.releaseBrowserSocket(endpoint.connection);
            } else {
              await owner.finish(endpoint.connection);
            }
          }
        } catch (cause: unknown) {
          const failure = cause instanceof AnalysisError ? cause : undefined;
          throw bindCdpTransportCleanup(
            cause,
            new ProviderCleanupError(
              CDP_BROWSER_PROVIDER_IDENTITY.id,
              failure?.cleanupResources ?? [input.target_id],
              { cleanup_error: failure?.message ?? errorMessage(cause) },
              { operation, cause },
            ),
          );
        }
      },
    },
  );
  const result = finalizedResult(finalized);
  if (!result.ok) throw result.error;
  return result.value;
};

const selectTargets = (
  discovery: CdpEndpointDiscovery,
  allowedOrigins: ReadonlySet<string> | undefined,
  allowedFiles: ReadonlySet<string>,
): {
  readonly allowed: readonly BrowserTargetList["targets"][number][];
  readonly excluded: BrowserTargetList["excluded"];
  readonly unconnectable: number;
} => {
  const allowed = [];
  let disallowedOrigin = 0;
  let unsupportedUrl = 0;
  let nonPage = 0;
  let unconnectable = 0;
  for (const target of discovery.targets) {
    if (target.type !== "page") {
      nonPage += 1;
      continue;
    }
    const url = sanitizeBrowserUrl(target.url);
    let origin = url.origin;
    if (origin === null) {
      const fileKey = fileUrlScopeKey(target.url);
      if (fileKey === undefined || !allowedFiles.has(fileKey)) {
        unsupportedUrl += 1;
        continue;
      }
      origin = FILE_PAGE_ORIGIN;
    } else if (allowedOrigins !== undefined && !allowedOrigins.has(origin)) {
      disallowedOrigin += 1;
      continue;
    }
    if (!hasCdpTargetWebSocket(discovery, target)) {
      unconnectable += 1;
      continue;
    }
    allowed.push({
      target_id: target.id,
      type: target.type,
      title: target.title,
      url: url.url,
      origin,
      attached: target.attached,
    });
  }
  allowed.sort((left, right) =>
    compareUnicodeCodePoints(left.target_id, right.target_id),
  );
  return {
    allowed,
    excluded: {
      disallowed_origin: disallowedOrigin,
      unsupported_url: unsupportedUrl,
      non_page: nonPage,
    },
    unconnectable,
  };
};

const providerError = (
  cause: unknown,
  operation: BrowserObservationOperation,
  signal?: AbortSignal,
): AnalysisError =>
  cause instanceof BrowserObservationError
    ? cause.forOperation(operation)
    : cause instanceof AnalysisError
      ? cause
      : signal?.aborted === true
        ? cancelledBy(operation, carriedReason(cause))
        : new ProviderAdapterError(
            CDP_BROWSER_PROVIDER_IDENTITY.id,
            operation,
            {
              cause,
            },
          );
