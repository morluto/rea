import type { CdpConnection } from "../../src/browser/CdpConnection.js";
import {
  admitCdpReply,
  type CdpCommand,
} from "../../src/browser/protocol/CdpCommands.js";

type RawCdpReply = (
  method: string,
  params: Readonly<Record<string, unknown>>,
  sessionId: string | undefined,
  signal: AbortSignal | undefined,
) => unknown;

export const fakeCdpSend = (reply: RawCdpReply): CdpConnection["send"] =>
  (async (
    method: CdpCommand,
    params?: Readonly<Record<string, unknown>>,
    sessionId?: string,
    signal?: AbortSignal,
  ) =>
    admitCdpReply(
      method,
      await reply(method, params ?? {}, sessionId, signal),
      "inspect_web_page",
    )) as CdpConnection["send"];

export const frameTreeReply = (raw: unknown) =>
  admitCdpReply("Page.getFrameTree", raw, "inspect_web_page");

export const resourceTreeReply = (raw: unknown) =>
  admitCdpReply("Page.getResourceTree", raw, "inspect_web_page");
