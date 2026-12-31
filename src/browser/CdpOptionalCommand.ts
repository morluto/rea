import { err, ok, type Result } from "../domain/result.js";
import {
  CdpMalformedReply,
  type CdpCommand,
  type CdpCommandParams,
  type CdpCommandResult,
} from "./protocol/CdpCommands.js";
import { CdpCommandRejection } from "./CdpCommandRejection.js";
import type { CdpConnection } from "./CdpConnection.js";

export type CdpOptionalCommandGap =
  | { readonly _tag: "CdpCommandUnavailable" }
  | { readonly _tag: "CdpMalformedReply"; readonly reply: CdpMalformedReply };

export const cdpOptionalCommandUnavailableLimitation = (
  method: CdpCommand,
): string => `${method} was unavailable from this browser target.`;

const optionalCommandGap = (cause: unknown): CdpOptionalCommandGap => {
  if (cause instanceof CdpMalformedReply)
    return { _tag: "CdpMalformedReply", reply: cause };
  if (cause instanceof CdpCommandRejection && cause.code === -32_601)
    return { _tag: "CdpCommandUnavailable" };
  throw cause;
};

export const optionalCdpCommand = async <M extends CdpCommand>(
  context: {
    readonly connection: Pick<CdpConnection, "send">;
    readonly sessionId: string | undefined;
    readonly signal?: AbortSignal;
  },
  method: M,
  parameters: CdpCommandParams<M>,
  limitations: string[],
): Promise<Result<CdpCommandResult<M>, CdpOptionalCommandGap>> => {
  try {
    return ok(
      await context.connection.send(
        method,
        parameters,
        context.sessionId,
        context.signal,
      ),
    );
  } catch (cause: unknown) {
    const gap = optionalCommandGap(cause);
    const limitation =
      gap._tag === "CdpMalformedReply"
        ? `${method} returned a malformed result; the section that reads it is incomplete.`
        : cdpOptionalCommandUnavailableLimitation(method);
    if (!limitations.includes(limitation)) limitations.push(limitation);
    return err(gap);
  }
};
