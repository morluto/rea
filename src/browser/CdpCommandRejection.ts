import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";

export class CdpCommandRejection extends BrowserObservationError {
  constructor(
    operation: BrowserObservationOperation,
    readonly command: string,
    readonly code: number | null,
    readonly reportedMessage: string | null,
  ) {
    super(operation, "protocol_error", {
      detail:
        reportedMessage === null
          ? "CDP returned a malformed command error."
          : `CDP ${command} failed (${code === null ? "unknown code" : String(code)}): ${reportedMessage}`,
    });
  }
}

export const isCdpSessionGoneRejection = (cause: unknown): boolean =>
  cause instanceof CdpCommandRejection &&
  (cause.code === -32_001 ||
    (cause.reportedMessage !== null &&
      /no session with given id|session with given id not found/iu.test(
        cause.reportedMessage,
      )));

export const isCdpSessionNotFoundRejection = (cause: unknown): boolean =>
  cause instanceof CdpCommandRejection &&
  cause.code === -32_001 &&
  cause.reportedMessage !== null &&
  /^Session with given id not found\.?$/iu.test(cause.reportedMessage);
