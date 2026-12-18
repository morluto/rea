import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisTimeoutError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import { currentAnalysisOperationSnapshot } from "../domain/analysisOperationSnapshot.js";
import { DEFAULT_JEB_MCP_TIMEOUT_MS } from "../domain/analysisResourceLimits.js";
import { ProviderStartupDeadline } from "../process/ProviderDeadline.js";

export type JebMcpDeadlinePhase = "discovery" | "tools/call";

export type JebMcpTimeoutSource = "default" | "setting" | "runtime";

export const selectedJebMcpTimeout = (
  launchMs: number | undefined,
): { readonly ms: number; readonly source: JebMcpTimeoutSource } => {
  const override =
    currentAnalysisOperationSnapshot()?.overrides["jeb.mcp_timeout_ms"];
  if (override !== undefined) return { ms: override, source: "runtime" };
  if (launchMs !== undefined) return { ms: launchMs, source: "setting" };
  return { ms: DEFAULT_JEB_MCP_TIMEOUT_MS, source: "default" };
};

export const jebMcpTimeoutGuidance = (
  phase: JebMcpDeadlinePhase,
  timeoutMs: number,
  source: JebMcpTimeoutSource,
) => {
  const limit = analysisSettingLimit("jeb.mcp_timeout_ms", timeoutMs, source);
  return {
    userMessage: `This request reached REA's configured JEB ${phase === "discovery" ? "catalog discovery" : phase} deadline of ${String(timeoutMs)} ms (deadlineExpired).`,
    remediationAction: `jeb.mcp_timeout_ms is ${String(timeoutMs)} ms (source ${source}; default ${String(DEFAULT_JEB_MCP_TIMEOUT_MS)} ms, floor ${String(limit.minimum)} ms, maximum ${String(limit.maximum)} ms). It can be changed at runtime with update_analysis_settings. The launch seed is REA_JEB_MCP_TIMEOUT_MS. The same setting raises catalog discovery and each tools/call. Allow execution, cleanup and delivery headroom in the outer MCP client deadline. Confirm outstanding work and cleanup before retrying.`,
    limit,
  };
};

export type JebMcpCancellation = "caller" | "owner";

export class JebMcpDeadline {
  readonly #deadline: ProviderStartupDeadline;
  readonly #controller = new AbortController();
  readonly #interruption = new SdkError(
    SdkErrorCode.RequestTimeout,
    "JEB MCP interrupted",
  );
  readonly #caller: AbortSignal | undefined;
  #reported: AnalysisError | undefined;
  #cancelledBy: JebMcpCancellation | undefined;
  readonly #onAbort = (): void => {
    if (this.#deadline.interruption === "timeout")
      this.#reported = this.#timeout(this.#deadline.signal.reason);
    else {
      this.#cancelledBy = this.#caller?.aborted === true ? "caller" : "owner";
      this.#reported = cancelledBy(this.operation, this.#deadline.signal);
    }
    this.#controller.abort(this.#interruption);
  };

  readonly timeoutMs: number;
  readonly source: JebMcpTimeoutSource;

  constructor(
    selected: ReturnType<typeof selectedJebMcpTimeout>,
    readonly phase: JebMcpDeadlinePhase,
    readonly operation: string,
    signals: {
      readonly caller?: AbortSignal | undefined;
      readonly owner: AbortSignal;
    },
  ) {
    this.timeoutMs = selected.ms;
    this.source = selected.source;
    this.#caller = signals.caller;
    this.#deadline = new ProviderStartupDeadline(
      selected.ms,
      signals.caller === undefined
        ? signals.owner
        : AbortSignal.any([signals.caller, signals.owner]),
    );
    if (this.#deadline.signal.aborted) this.#onAbort();
    else
      this.#deadline.signal.addEventListener("abort", this.#onAbort, {
        once: true,
      });
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }
  remainingMs(): number {
    return this.#deadline.remainingMs();
  }
  get cancelledBy(): JebMcpCancellation | undefined {
    return this.#cancelledBy;
  }

  #timeout(cause: unknown): AnalysisTimeoutError {
    return new AnalysisTimeoutError(this.operation, this.timeoutMs, {
      cause,
      ...jebMcpTimeoutGuidance(this.phase, this.timeoutMs, this.source),
    });
  }

  interruption(rejection: SdkError): AnalysisError | undefined {
    if (rejection === this.#interruption) return this.#reported;
    if (rejection.code === SdkErrorCode.RequestTimeout)
      return this.#timeout(rejection);
    return undefined;
  }

  dispose(): void {
    this.#deadline.signal.removeEventListener("abort", this.#onAbort);
    this.#deadline.dispose();
  }
}
