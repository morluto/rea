import {
  bridgeReplyOversizeError,
  type BridgeMaxReplyBytes,
  type BridgeReplyPeer,
} from "../config/bridgeMaxReplyBytes.js";
import type { AnalysisResourceConstraintError } from "../domain/analysisErrorCore.js";
import type { JsonLineBridgeFailure } from "../process/JsonLineBridgeReader.js";

type BridgeReplyFailure =
  | {
      readonly kind: "protocol";
      readonly message: string;
      readonly cause?: Error;
    }
  | {
      readonly kind: "reply_oversize";
      readonly message: string;
      readonly cause: AnalysisResourceConstraintError;
    };

export const bridgeReplyFailure = (
  peer: BridgeReplyPeer,
  failure: JsonLineBridgeFailure,
  source: BridgeMaxReplyBytes["source"],
): BridgeReplyFailure => {
  switch (failure.kind) {
    case "reply_oversize": {
      const cause = bridgeReplyOversizeError(
        peer,
        { maximumBytes: failure.maximumBytes, source },
        failure.observedBytes,
      );
      return { kind: failure.kind, message: cause.message, cause };
    }
    case "utf8":
      return {
        kind: "protocol",
        message: `${peer} bridge response is not valid UTF-8`,
        cause: failure.cause,
      };
    case "envelope":
      return {
        kind: "protocol",
        message: failure.cause.message,
        cause: failure.cause,
      };
    case "unknown_id":
      return {
        kind: "protocol",
        message: `${peer} returned an unknown response id`,
      };
    case "connection_rejected":
      return {
        kind: "protocol",
        message: `${peer} rejected the connection: ${failure.cause.message}`,
        cause: failure.cause,
      };
  }
};
