import { QueuedProviderClose } from "../providers/QueuedProviderClose.js";
import { finalizedResult, runOwned } from "../providers/runOwned.js";
import {
  withPlaywrightExecutionBoundary,
  PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
} from "./PlaywrightExecutionBoundary.js";
import {
  analysisErrorWithCleanupDependencies,
  providerCleanupErrorFromFailures,
} from "../domain/analysisErrorCleanup.js";
import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
} from "../resources/index.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import type { BrowserScenarioCapturePort } from "../ports/BrowserScenarioCapturePort.js";
import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../ports/AnalysisProvider.js";
import type { BrowserScenario } from "../domain/browserScenario.js";
import type {
  OwnedCaptureWebScreenshotInput,
  WebScreenshot,
} from "../domain/webScreenshot.js";
import {
  BROWSER_SCENARIO_START_STEP_ID,
  type BrowserScenarioAction,
} from "../domain/browserScenarioValues.js";
import {
  browserScenarioCaptureSchema,
  type BrowserScenarioCapture,
  type BrowserScenarioPartialObservation,
} from "../domain/browserScenarioCapture.js";
import {
  classifyBrowserScenarioCompleteness,
  type BrowserScenarioCompleteness,
  type BrowserScenarioCompletenessSection,
  type BrowserScenarioStep,
  type BrowserScenarioStepOutcome,
  type BrowserStepArtifacts,
} from "../domain/browserScenarioCaptureValues.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import {
  BrowserObservationError,
  browserCleanupObservation,
} from "../domain/browserObservationError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import type {
  RetainBrowserScenarioCleanup,
  BrowserScenarioSessionOpener,
  BrowserScenarioSessionPort,
} from "./BrowserScenarioSessionPort.js";
import {
  notExecutedActionError,
  type ScenarioActionStop,
} from "./ScenarioActionSequence.js";
import {
  browserScenarioCaptureData,
  browserScenarioGlobalCompleteness,
  completedCaptureWithIncompleteCleanup,
} from "./BrowserScenarioPartialObservation.js";

const OPERATION = "capture_browser_scenario" as const;
import { PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY } from "./providerIdentities.js";

type SnapshotKind = BrowserScenario["capture"]["after_each_step"][number];
const SNAPSHOT_KINDS = [
  "screenshot",
  "dom",
  "accessibility",
  "url",
  "history",
  "storage",
] as const satisfies readonly SnapshotKind[];

const requestedForStep = (
  scenario: BrowserScenario,
  stepIndex: number,
): ReadonlySet<SnapshotKind> =>
  new Set([
    ...scenario.capture.after_each_step,
    ...(stepIndex === scenario.actions.length ? scenario.capture.at_end : []),
  ]);

const unavailableArtifacts = (
  requested: ReadonlySet<SnapshotKind>,
  reason: string,
): BrowserStepArtifacts => {
  const state = (kind: SnapshotKind) =>
    requested.has(kind)
      ? { state: "missing" as const, reason }
      : { state: "not_requested" as const };
  return {
    screenshot: state("screenshot"),
    dom: state("dom"),
    accessibility: state("accessibility"),
    url: state("url"),
    history: state("history"),
    storage: state("storage"),
  };
};

const stepCompleteness = (
  artifacts: BrowserStepArtifacts,
  status: BrowserScenarioStep["status"],
): BrowserScenarioCompleteness => {
  const missing: BrowserScenarioCompletenessSection[] = SNAPSHOT_KINDS.filter(
    (section) => artifacts[section].state === "missing",
  );
  const truncated = SNAPSHOT_KINDS.filter(
    (section) => artifacts[section].state === "truncated",
  );
  if (status !== "completed") missing.push("action");
  return classifyBrowserScenarioCompleteness(missing, truncated);
};

const createStep = (
  input: {
    readonly stepIndex: number;
    readonly stepId: string;
    readonly action: string;
    readonly elapsedMs: number;
    readonly beforeUrl: ReturnType<BrowserScenarioSessionPort["sanitizeUrl"]>;
    readonly afterUrl: ReturnType<BrowserScenarioSessionPort["sanitizeUrl"]>;
    readonly eventStart: number;
    readonly eventEnd: number;
    readonly artifacts: BrowserStepArtifacts;
  } & BrowserScenarioStepOutcome,
): BrowserScenarioStep => {
  const base = {
    step_index: input.stepIndex,
    step_id: input.stepId,
    action: input.action,
    elapsed_ms: input.elapsedMs,
    before_url: input.beforeUrl,
    after_url: input.afterUrl,
    event_sequence_start: input.eventStart,
    event_sequence_end: input.eventEnd,
    artifacts: input.artifacts,
    completeness: stepCompleteness(input.artifacts, input.status),
  };
  return input.status === "completed"
    ? { ...base, status: "completed", error: null }
    : { ...base, status: input.status, error: input.error };
};

const initialStep = async (input: {
  readonly session: BrowserScenarioSessionPort;
  readonly scenario: BrowserScenario;
  readonly elapsedMs: number;
  readonly signal: AbortSignal | undefined;
}): Promise<BrowserScenarioStep> => {
  const { session, scenario, elapsedMs, signal } = input;
  const artifacts = await session.capture(
    requestedForStep(scenario, 0),
    signal,
  );
  return createStep({
    stepIndex: 0,
    stepId: BROWSER_SCENARIO_START_STEP_ID,
    action: "goto_start",
    status: "completed",
    elapsedMs,
    beforeUrl: session.sanitizeUrl(session.initialUrl),
    afterUrl: session.sanitizeUrl(session.currentUrl()),
    error: null,
    eventStart: 1,
    eventEnd: session.lastEventSequence(),
    artifacts,
  });
};

const executeStep = async (input: {
  readonly session: BrowserScenarioSessionPort;
  readonly scenario: BrowserScenario;
  readonly action: BrowserScenarioAction;
  readonly stepIndex: number;
  readonly stoppedBy: ScenarioActionStop | undefined;
  readonly signal: AbortSignal | undefined;
}): Promise<BrowserScenarioStep> => {
  const { session, scenario, action, stepIndex, stoppedBy, signal } = input;
  const beforeUrl = session.sanitizeUrl(session.currentUrl());
  const eventStart = session.nextEventSequence();
  const requested = requestedForStep(scenario, stepIndex);
  if (stoppedBy !== undefined) {
    const error = notExecutedActionError(stoppedBy);
    return createStep({
      stepIndex,
      stepId: action.step_id,
      action: action.action,
      status: "cancelled",
      elapsedMs: 0,
      beforeUrl,
      afterUrl: beforeUrl,
      error,
      eventStart,
      eventEnd: session.lastEventSequence(),
      artifacts: unavailableArtifacts(requested, error),
    });
  }

  const actionStartedAt = performance.now();
  session.setStep(stepIndex);
  const requestCancelled = (): boolean => signal?.aborted === true;
  let outcome: BrowserScenarioStepOutcome = {
    status: "completed",
    error: null,
  };
  if (requestCancelled()) {
    outcome = { status: "cancelled", error: "scenario request cancelled" };
  } else {
    try {
      await session.perform(action, signal);
    } catch (cause: unknown) {
      outcome = {
        status:
          cause instanceof AnalysisCancelledError ||
          (cause instanceof AnalysisError && cause.userCategory === "cancelled")
            ? "cancelled"
            : "failed",
        error: session.redactError(cause),
      };
    }
  }
  const artifacts =
    outcome.status === "cancelled" || requestCancelled()
      ? unavailableArtifacts(requested, "scenario request cancelled")
      : await session.capture(requested, signal);
  return createStep({
    stepIndex,
    stepId: action.step_id,
    action: action.action,
    ...outcome,
    elapsedMs: Math.max(0, Math.round(performance.now() - actionStartedAt)),
    beforeUrl,
    afterUrl: session.sanitizeUrl(session.currentUrl()),
    eventStart,
    eventEnd: session.lastEventSequence(),
    artifacts,
  });
};

const runScenario = async (
  openSession: BrowserScenarioSessionOpener,
  scenario: BrowserScenario,
  options: ExecutionOptions,
  retainCleanup: RetainBrowserScenarioCleanup,
): Promise<BrowserScenarioCapture> => {
  if (options.signal?.aborted)
    throw new BrowserObservationError(OPERATION, "cancelled", {
      cause: options.signal.reason,
    });
  const startedAt = performance.now();
  const session = await openSession(scenario, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    retainCleanup,
  });
  const steps: BrowserScenarioStep[] = [];
  let cleanup: BrowserScenarioPartialObservation["capture"]["browser"]["cleanup"] =
    "incomplete";
  let incompleteCleanup:
    | {
        readonly reason: string;
        readonly resources: readonly string[];
      }
    | undefined;
  const completeCapture = (): BrowserScenarioCapture => {
    if (incompleteCleanup !== undefined)
      return completedCaptureWithIncompleteCleanup({
        session,
        scenario,
        startedAt,
        steps,
        cleanup: incompleteCleanup,
      });
    const completeness = browserScenarioGlobalCompleteness(session, steps);
    return browserScenarioCaptureSchema.parse({
      ...browserScenarioCaptureData({
        session,
        scenario,
        startedAt,
        steps,
        cleanup,
      }),
      completeness,
    });
  };
  const partial = (limitation: string): BrowserScenarioPartialObservation => ({
    kind: "browser-scenario-observation",
    capture: browserScenarioCaptureData({
      session,
      scenario,
      startedAt,
      steps,
      cleanup,
      limitations: [limitation],
    }),
  });
  const cleanupLimitation =
    "Scenario observations are partial because browser cleanup could not be confirmed.";
  const finalized = await runOwned(
    async () => {
      steps.push(
        await initialStep({
          session,
          scenario,
          elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
          signal: options.signal,
        }),
      );
      let stoppedBy: ScenarioActionStop | undefined;
      for (const [offset, action] of scenario.actions.entries()) {
        const step = await executeStep({
          session,
          scenario,
          action,
          stepIndex: offset + 1,
          stoppedBy,
          signal: options.signal,
        });
        steps.push(step);
        if (stoppedBy === undefined && step.status !== "completed")
          stoppedBy = step.status;
      }
      return ok(undefined);
    },
    {
      providerId: PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      signal: options.signal,
      close: async (result) => {
        const primary = result.ok ? undefined : result.error;
        try {
          cleanup = await session.close();
        } catch (cause: unknown) {
          primary?.retainPartialObservation(partial(cleanupLimitation));
          const observation = browserCleanupObservation(cause);
          const redactText = (value: string) =>
            session.redactError(new Error(value));
          retainCleanup(session.cleanupLease, redactText);
          if (
            primary === undefined &&
            options.signal?.aborted !== true &&
            steps.every(({ status }) => status === "completed") &&
            session.captureFinalized?.() === true
          ) {
            incompleteCleanup = {
              reason: redactText(observation.reason),
              resources: observation.resources.map(redactText),
            };
            return;
          }
          const failure = new BrowserObservationError(
            OPERATION,
            "cleanup_failed",
            {
              cause,
              cleanup: observation,
              detail: `Browser scenario cleanup could not be confirmed: ${observation.reason}. Collected steps and events are retained in partial_observation. Review the reported resources before retrying.`,
            },
          );
          new AnalysisCleanupLeaseGroup(failure, [session.cleanupLease]);
          throw failure;
        }
        primary?.retainPartialObservation(
          partial(
            "Scenario capture ended after an operation failed; uncollected steps are not represented.",
          ),
        );
      },
      partial: () => {
        if (cleanup === "incomplete") return partial(cleanupLimitation);
        const capture = completeCapture();
        return {
          kind: "browser-scenario-observation",
          capture: {
            ...capture,
            limitations: [
              ...capture.limitations,
              "Scenario capture was cancelled; collected steps, observations, and cleanup state are retained.",
            ],
          },
        };
      },
    },
  );
  const result = finalizedResult(finalized);
  if (!result.ok) throw result.error;
  return completeCapture();
};

const SCREENSHOT_OPERATION = "capture_web_screenshot" as const;
type OwnedOperation = typeof OPERATION | typeof SCREENSHOT_OPERATION;

export type OwnedScreenshotCaptureOpener = (
  input: OwnedCaptureWebScreenshotInput,
  options: ExecutionOptions,
  retainCleanup: (
    lease: AnalysisCleanupLease,
    redactText?: (value: string) => string,
  ) => void,
) => Promise<WebScreenshot>;

interface PendingCleanupEntry {
  readonly operation: OwnedOperation;
  readonly redactText: (value: string) => string;
}

interface OwnedCleanupMessages {
  readonly reason: string;
  readonly combinedReason: string;
  readonly combinedMessage: string;
}

const SCENARIO_CLEANUP_MESSAGES: OwnedCleanupMessages = {
  reason: "Browser scenario cleanup capabilities remain retained.",
  combinedReason: "One or more browser scenario resources remain owned.",
  combinedMessage: "Browser scenario cleanup failed",
};

const SCREENSHOT_CLEANUP_MESSAGES: OwnedCleanupMessages = {
  reason: "Owned screenshot browser cleanup capabilities remain retained.",
  combinedReason:
    "One or more owned screenshot browser resources remain owned.",
  combinedMessage: "Owned screenshot browser cleanup failed",
};

/** Controlled Playwright/CDP scenario driver with exact process ownership. */
export class PlaywrightBrowserScenarioProvider implements BrowserScenarioCapturePort {
  readonly #closeState = new QueuedProviderClose();
  readonly #pendingCleanup = new Map<
    AnalysisCleanupLease,
    PendingCleanupEntry
  >();

  constructor(
    private readonly openSession: BrowserScenarioSessionOpener,
    private readonly openScreenshot?: OwnedScreenshotCaptureOpener,
  ) {}

  identity(): ProviderIdentity {
    return PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY;
  }

  captureScenario(
    scenario: BrowserScenario,
    options: ExecutionOptions = {},
  ): Promise<Result<BrowserScenarioCapture, AnalysisError>> {
    return this.#closeState.run(
      () => this.#captureScenario(scenario, options),
      () => err(this.#closedError(OPERATION)),
    );
  }

  captureScreenshot(
    input: OwnedCaptureWebScreenshotInput,
    options: ExecutionOptions = {},
  ): Promise<Result<WebScreenshot, AnalysisError>> {
    return this.#closeState.run(
      () => this.#captureScreenshot(input, options),
      () => err(this.#closedError(SCREENSHOT_OPERATION)),
    );
  }

  async #captureScenario(
    scenario: BrowserScenario,
    options: ExecutionOptions,
  ): Promise<Result<BrowserScenarioCapture, AnalysisError>> {
    return await this.#captureOwned(
      OPERATION,
      SCENARIO_CLEANUP_MESSAGES,
      (retainCleanup) =>
        runScenario(this.openSession, scenario, options, retainCleanup),
    );
  }

  async #captureScreenshot(
    input: OwnedCaptureWebScreenshotInput,
    options: ExecutionOptions,
  ): Promise<Result<WebScreenshot, AnalysisError>> {
    const openScreenshot = this.openScreenshot;
    if (openScreenshot === undefined)
      return err(
        new AnalysisCapabilityUnavailableError(
          PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
          SCREENSHOT_OPERATION,
          "Owned screenshot capture is not configured.",
        ),
      );
    return await this.#captureOwned(
      SCREENSHOT_OPERATION,
      SCREENSHOT_CLEANUP_MESSAGES,
      (retainCleanup) => openScreenshot(input, options, retainCleanup),
    );
  }

  async #captureOwned<T>(
    operation: OwnedOperation,
    messages: OwnedCleanupMessages,
    run: (
      retainCleanup: (
        lease: AnalysisCleanupLease,
        redactText?: (value: string) => string,
      ) => void,
    ) => Promise<T>,
  ): Promise<Result<T, AnalysisError>> {
    const pending = await this.#retryCleanup();
    if (pending !== undefined) return err(pending);
    const retained: AnalysisCleanupLease[] = [];
    try {
      return ok(
        await run((lease, redactText = (value) => value) => {
          this.#pendingCleanup.set(lease, { operation, redactText });
          retained.push(lease);
        }),
      );
    } catch (cause: unknown) {
      const primary =
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(
              PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
              operation,
              { cause },
            );
      // A lease the failed attempt already released is not retained cleanup.
      for (const lease of retained)
        if (lease.released) this.#pendingCleanup.delete(lease);
      const unreleased = retained.filter((lease) => !lease.released);
      if (unreleased.length === 0) return err(primary);
      const cleanup = new ProviderCleanupError(
        PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
        unreleased.flatMap((lease) => {
          const redactText =
            this.#pendingCleanup.get(lease)?.redactText ?? ((value) => value);
          return (lease.cleanupResources ?? []).map(redactText);
        }),
        { reason: messages.reason },
        { operation, cause },
      );
      this.#bindCleanup(cleanup, unreleased);
      return err(
        analysisErrorWithCleanupDependencies(primary, cleanup, operation),
      );
    }
  }

  async close(): Promise<void> {
    return this.#closeState.close(() => this.#retryCleanup());
  }

  #closedError(operation: OwnedOperation): AnalysisError {
    return new AnalysisCapabilityUnavailableError(
      PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
      operation,
      "Browser scenario provider is closing.",
    );
  }

  #bindCleanup(
    error: AnalysisError,
    leases: readonly AnalysisCleanupLease[],
  ): void {
    new AnalysisCleanupLeaseGroup(error, leases);
    const projections = this.#pendingCleanup;
    error.bindCleanupResourceOwner({
      get cleanupResources() {
        const pending = leases.filter((lease) => !lease.released);
        if (pending.some((lease) => lease.cleanupResources === undefined))
          return undefined;
        return [
          ...new Set(
            pending.flatMap((lease) =>
              (lease.cleanupResources ?? []).map(
                projections.get(lease)?.redactText ?? ((value) => value),
              ),
            ),
          ),
        ];
      },
    });
  }

  async #retryCleanup(): Promise<AnalysisError | undefined> {
    const failures: AnalysisError[] = [];
    let combinedOperation: OwnedOperation = OPERATION;
    let combinedReason = SCENARIO_CLEANUP_MESSAGES.combinedReason;
    let combinedMessage = SCENARIO_CLEANUP_MESSAGES.combinedMessage;
    for (const [pending, { operation, redactText }] of this.#pendingCleanup) {
      try {
        await withPlaywrightExecutionBoundary(
          () => pending.release(),
          PLAYWRIGHT_CLEANUP_CONFIRMATION_TIMEOUT_MS,
        );
        this.#pendingCleanup.delete(pending);
      } catch (cause: unknown) {
        const failure = new ProviderCleanupError(
          PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
          (pending.cleanupResources ?? []).map(redactText),
          {
            reason: redactText(browserCleanupObservation(cause).reason),
          },
          { operation, cause },
        );
        this.#bindCleanup(failure, [pending]);
        failures.push(failure);
        combinedOperation = operation;
        const messages =
          operation === OPERATION
            ? SCENARIO_CLEANUP_MESSAGES
            : SCREENSHOT_CLEANUP_MESSAGES;
        combinedReason = messages.combinedReason;
        combinedMessage = messages.combinedMessage;
      }
    }
    if (failures.length === 0) return undefined;
    if (failures.length === 1) return failures[0];
    return providerCleanupErrorFromFailures(
      PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
      failures,
      combinedReason,
      { operation: combinedOperation, message: combinedMessage },
    );
  }
}
