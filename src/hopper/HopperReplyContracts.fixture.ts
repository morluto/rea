import type { JsonValue } from "../domain/jsonValue.js";
import {
  hopperReplySchemas,
  parseHopperReply,
  type HopperReplyMethod,
} from "./HopperReplyContracts.js";

export const validatedReply =
  (reply: JsonValue) =>
  (
    method: HopperReplyMethod,
    _arguments?: unknown,
    options?: { readonly operation?: string },
  ) =>
    Promise.resolve(
      parseHopperReply(
        hopperReplySchemas,
        method,
        reply,
        options?.operation ?? method,
      ),
    );

export const procedureIdentity = (address: string) => ({
  address,
  name: address,
  symbol: null,
  classification: null,
  body: { available: false as const, reason: "unknown" },
});
