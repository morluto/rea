import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import { onCdpTargetEvent } from "../CdpTargetEvents.js";
import { CdpExecutionWindow } from "./CdpExecutionWindow.js";
import { CdpRuntimeRequests } from "./CdpRuntimeRequests.js";
import type { CdpRuntimeSources } from "./CdpRuntimeSources.js";

export class CdpExecutionCollection {
  readonly window: CdpExecutionWindow;
  readonly requests: CdpRuntimeRequests;
  readonly #unsubscribers: readonly (() => void)[];
  #metadataOpen = true;

  constructor(readonly sources: CdpRuntimeSources) {
    const session = sources.session;
    this.window = new CdpExecutionWindow(session);
    this.requests = new CdpRuntimeRequests(sources);
    this.#unsubscribers = [
      onCdpTargetEvent(
        session.transport.connection,
        session.transport.sessionId,
        (event) => {
          try {
            if (
              this.#metadataOpen &&
              (this.window.reason === undefined ||
                this.window.reason === "window_elapsed")
            )
              sources.ingest(event);
            else if (this.window.reason === "window_elapsed")
              sources.verifyKnownIdentity(event);
            if (this.window.active) this.requests.ingest(event);
            sources.check();
            this.requests.check();
          } catch (cause: unknown) {
            this.window.fail(
              cause instanceof AnalysisError
                ? cause
                : new AnalysisOutputError(session.operation, String(cause)),
            );
          }
          this.window.ingest(event);
        },
      ),
      session.transport.connection.onDisconnect((error) =>
        this.window.fail(error),
      ),
      session.transport.connection.onProtocolFailure((error) =>
        this.window.fail(error),
      ),
    ];
  }

  freezeMetadata(): void {
    this.#metadataOpen = false;
    this.sources.check();
  }

  close(): void {
    this.#metadataOpen = false;
    this.window.dispose();
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
  }
}
