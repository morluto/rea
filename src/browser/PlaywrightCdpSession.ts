import type { BrowserContext, CDPSession, Page } from "playwright-core";

import { BrowserObservationError } from "../domain/browserObservationError.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import {
  admitCdpReply,
  assertCdpCommand,
  type CdpCommand,
  type CdpCommandParams,
  type CdpCommandResult,
  type CdpProtocolMethod,
} from "./protocol/CdpCommands.js";
import {
  assertCdpEvent,
  registeredCdpEvent,
  type CdpEventName,
  type CdpRegisteredEventOf,
} from "./protocol/CdpEvents.js";

export interface PlaywrightCdpSession {
  send<M extends CdpCommand>(
    method: M,
    params?: CdpCommandParams<M>,
  ): Promise<CdpCommandResult<M>>;
  on<E extends CdpEventName>(
    event: E,
    listener: (event: CdpRegisteredEventOf<E>) => void,
  ): () => void;
  detach(): Promise<void>;
}

const registeredSession = (
  session: CDPSession,
  operation: BrowserObservationOperation,
): PlaywrightCdpSession => {
  // Playwright emits events from its connection's message callback, so a
  // listener exception must not propagate into it.
  let failure: BrowserObservationError | undefined;
  let closed = false;
  session.once("close", () => {
    closed = true;
  });
  return {
    send: async (method, params) => {
      if (failure !== undefined) throw failure;
      assertCdpCommand(method, operation);
      return admitCdpReply(
        method,
        await session.send(method satisfies CdpProtocolMethod, params as never),
        operation,
      );
    },
    on: (event, listener) => {
      assertCdpEvent(event, operation);
      const receive = (params: unknown): void => {
        if (failure !== undefined) return;
        const registered = registeredCdpEvent(event, params);
        if (registered?.method !== event) return;
        try {
          listener(registered as CdpRegisteredEventOf<typeof event>);
        } catch (cause: unknown) {
          failure = new BrowserObservationError(operation, "protocol_error", {
            cause,
          });
        }
      };
      session.on(event, receive);
      return () => {
        session.off(event, receive);
      };
    },
    detach: async () => {
      if (closed) return;
      try {
        await session.detach();
        closed = true;
      } catch (cause: unknown) {
        if (!closed) throw cause;
      }
    },
  };
};

export const newPlaywrightCdpSession = async (
  context: Pick<BrowserContext, "newCDPSession">,
  page: Page,
  operation: BrowserObservationOperation,
): Promise<PlaywrightCdpSession> =>
  registeredSession(await context.newCDPSession(page), operation);
