import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  cancelledBy,
  carriedReason,
  isAborted,
} from "../domain/analysisErrorCore.js";
import type { BrowserObservationOperation } from "../domain/browserObservationErrors.js";
import { waitForAbortableDelay } from "../process/ProviderDeadline.js";
import { sanitizeBrowserUrl } from "../domain/browserObservation.js";
import { createWebTextArtifact } from "../domain/webContentArtifact.js";
import { err, ok, type Result } from "../domain/result.js";
import { isRecord } from "../kernel/isRecord.js";
import type { ProgressReporter } from "../ports/ProgressReporter.js";

export type UnknownRecord = Readonly<Record<string, unknown>>;

export const recordValue = (value: unknown): UnknownRecord | undefined =>
  isRecord(value) ? value : undefined;

export const admitRecords = (value: unknown): readonly unknown[] | undefined =>
  Array.isArray(value) ? value : undefined;

export const recordsValue = (value: unknown): readonly UnknownRecord[] =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        const record = recordValue(item);
        return record === undefined ? [] : [record];
      })
    : [];

export const cdpStringValue = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const numberValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const resourceContentSize = (
  value: unknown,
): Result<number | null, { readonly _tag: "InvalidCdpResourceSize" }> => {
  if (value === undefined) return ok(null);
  const size = numberValue(value);
  return size !== undefined && size >= 0
    ? ok(size)
    : err({ _tag: "InvalidCdpResourceSize" });
};

export const isHttpUrl = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};

export const allowedSanitizedUrl = (
  value: unknown,
  allowedOrigins: ReadonlySet<string>,
): ReturnType<typeof sanitizeBrowserUrl> | undefined => {
  const text = cdpStringValue(value);
  if (text === undefined) return undefined;
  const sanitized = sanitizeBrowserUrl(text);
  return sanitized.origin !== null && allowedOrigins.has(sanitized.origin)
    ? sanitized
    : undefined;
};

export const sourceResult = (
  source: string,
): { included: true; artifact: ReturnType<typeof createWebTextArtifact> } => ({
  included: true,
  artifact: createWebTextArtifact(source, "text/javascript"),
});

export const sourceExcluded = (
  reason: string,
): { included: false; reason: string } => ({ included: false, reason });

export const throwIfElectronInspectionCancelled = (
  signal?: AbortSignal,
): void => {
  if (isAborted(signal)) throw cancelledBy("inspect_electron_page", signal);
};

export const delayWithCancellation = async (
  durationMs: number,
  operation: BrowserObservationOperation,
  signal?: AbortSignal,
): Promise<void> => {
  let remaining = durationMs;
  while (remaining > 0) {
    if (isAborted(signal)) throw cancelledBy(operation, signal);
    const delay = Math.min(remaining, MAX_NODE_TIMER_DELAY_MS);
    if ((await waitForAbortableDelay(delay, signal)) === "aborted")
      throw cancelledBy(operation, carriedReason(signal?.reason));
    remaining -= delay;
  }
};

export const browserObservationReadyPhase = "browser_observation_ready";

export const reportCapture = async (
  progress: ProgressReporter | undefined,
  completed: number,
  message: string,
  phase = "browser_observation",
): Promise<void> =>
  await progress?.report({
    phase,
    completed,
    total: 3,
    message,
    ...(completed === 3 ? { terminal: true } : {}),
  });
