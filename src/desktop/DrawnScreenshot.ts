import { isAborted } from "../domain/analysisErrorCore.js";
import { setTimeout as delay } from "node:timers/promises";

import { isOneColourPng } from "../domain/pngVisualDiff.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { Deadline } from "../domain/deadline.js";

const DRAWN_POLL_MS = 500;
export const DRAWN_WAIT_MS = 10_000;

interface Screenshot {
  readonly isError: boolean;
  readonly content: readonly Readonly<Record<string, JsonValue>>[];
}

const undrawn = (shot: Screenshot): boolean => {
  const image = shot.content.find(
    (block) => block.type === "image" && block.mimeType === "image/png",
  );
  return typeof image?.data === "string" && isOneColourPng(image.data) === true;
};

export const drawnScreenshot = async <Shot extends Screenshot>(
  take: (signal: AbortSignal) => Promise<Shot>,
  signal: AbortSignal,
  waitMs: number = DRAWN_WAIT_MS,
): Promise<Shot> => {
  const deadline = Deadline.after(waitMs);
  let shot = await take(signal);
  while (!shot.isError && undrawn(shot)) {
    const left = deadline.remainingMs();
    if (left <= 0) break;
    await delay(Math.min(DRAWN_POLL_MS, left), undefined, { signal });
    const retry = AbortSignal.any([
      signal,
      AbortSignal.timeout(Math.max(1, deadline.remainingMs())),
    ]);
    try {
      shot = await take(retry);
    } catch (cause: unknown) {
      if (isAborted(signal) || !isAborted(retry)) throw cause;
      break;
    }
  }
  return shot;
};
