import { addAbortListener } from "node:events";
import { cancelledBy, carriedReason } from "../../domain/analysisErrorCore.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { WebExecution } from "../../domain/webExecution.js";
import type { CdpReceivedEvent } from "../CdpConnection.js";
import type { CdpRuntimeSession } from "./CdpRuntimeSession.js";
import { BrowserObservationError } from "../../domain/browserObservationError.js";
import type {
  CdpRootNavigation,
  CdpTargetDocument,
} from "../CdpTargetDocument.js";
import { cdpFrameEvent } from "../protocol/CdpEvents.js";

type EndReason = WebExecution["window"]["end_reason"];
export class CdpExecutionWindow {
  armedAt: string | undefined;
  endedAt: string | undefined;
  reason: EndReason | undefined;
  #timer: NodeJS.Timeout | undefined;
  #resolve: ((reason: EndReason) => void) | undefined;
  #reject: ((error: AnalysisError) => void) | undefined;
  #failure: AnalysisError | undefined;
  #abortListener: ReturnType<typeof addAbortListener> | undefined;
  readonly #removeNavigation: () => void;
  constructor(
    readonly session: Pick<CdpRuntimeSession, "operation" | "options"> & {
      readonly target: { readonly frame_id: string };
      readonly document: Pick<CdpTargetDocument, "onNavigation">;
    },
  ) {
    this.#removeNavigation = session.document.onNavigation((navigation) =>
      this.#rootNavigation(navigation),
    );
  }

  #rootNavigation(navigation: CdpRootNavigation): void {
    if (!this.active) return;
    if (
      navigation.kind === "unidentified" ||
      navigation.kind === "unreadable_child"
    ) {
      this.fail(
        new BrowserObservationError(this.session.operation, "protocol_error"),
      );
      return;
    }
    if (navigation.kind === "navigated" && navigation.comparison !== "same")
      this.end("document_changed");
  }

  ingest(event: CdpReceivedEvent): void {
    const method = event.registered?.method;
    if (method === "Target.detachedFromTarget") {
      this.end("session_detached");
      return;
    }
    if (method === "Inspector.targetCrashed") {
      this.end("target_terminated");
      return;
    }
    if (!this.active) return;
    if (method === "Runtime.executionContextsCleared")
      this.end("document_changed");
    const frame = cdpFrameEvent(event)?.facts;
    if (
      frame?.kind === "detached" &&
      frame.frameId === this.session.target.frame_id
    )
      this.end("document_changed");
  }
  get active(): boolean {
    return (
      this.armedAt !== undefined &&
      this.reason === undefined &&
      this.endedAt === undefined
    );
  }

  start(duration: number): Promise<EndReason> {
    if (this.#failure !== undefined) return Promise.reject(this.#failure);
    if (this.reason !== undefined) return Promise.resolve(this.reason);
    this.armedAt = new Date().toISOString();
    return new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
      this.#timer = setTimeout(() => this.end("window_elapsed"), duration);
      const signal = this.session.options.signal;
      const abort = (): void => {
        this.fail(
          cancelledBy(this.session.operation, carriedReason(signal?.reason)),
        );
      };
      if (signal?.aborted) abort();
      else if (signal !== undefined)
        this.#abortListener = addAbortListener(signal, abort);
    });
  }

  end(reason: EndReason): void {
    if (this.reason !== undefined || this.#failure !== undefined) return;
    this.reason = reason;
    this.endedAt = new Date().toISOString();
    this.dispose();
    this.#resolve?.(reason);
  }
  fail(error: AnalysisError): void {
    if (this.reason !== undefined || this.#failure !== undefined) return;
    this.#failure = error;
    this.endedAt = new Date().toISOString();
    this.dispose();
    this.#reject?.(error);
  }
  check(): void {
    if (this.#failure !== undefined) throw this.#failure;
  }
  dispose(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#abortListener?.[Symbol.dispose]();
    this.#removeNavigation();
  }
}
