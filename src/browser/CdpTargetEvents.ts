import type {
  CdpConnection,
  CdpReceivedEvent,
  CdpTransportEvent,
} from "./CdpConnection.js";

const targetEventMatches = (
  event: CdpReceivedEvent,
  sessionId: string | undefined,
): boolean => {
  if (event.registered?.method !== "Target.detachedFromTarget")
    return event.sessionId === sessionId;
  return (
    sessionId !== undefined && event.registered.payload.sessionId === sessionId
  );
};

export const onCdpTargetEvent = (
  connection: Pick<CdpConnection, "onEvent">,
  sessionId: string | undefined,
  listener: (event: CdpTransportEvent) => void,
): (() => void) =>
  connection.onEvent((event) => {
    if (targetEventMatches(event, sessionId)) listener(event);
  });
