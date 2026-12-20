export interface FirmwareDeadline {
  readonly phase: "analysis" | "publication";
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly expiresAtMs: number;
}

export const startFirmwareDeadline = (
  phase: FirmwareDeadline["phase"],
  timeoutMs: number,
): FirmwareDeadline => ({
  phase,
  expiresAtMs: performance.now() + timeoutMs,
  signal: AbortSignal.timeout(timeoutMs),
  timeoutMs,
});

export const firmwareDeadlineElapsed = (deadline: FirmwareDeadline): boolean =>
  performance.now() >= deadline.expiresAtMs;
