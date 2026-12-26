import type { Result } from "../domain/result.js";

export interface LinuxHopperLauncherRejection extends Error {
  readonly reason: string;
}

export interface LinuxHopperLauncherVerification {
  readonly inspect: (
    path: string,
    environment: Readonly<NodeJS.ProcessEnv>,
    signal?: AbortSignal,
  ) => Promise<
    Result<{ readonly sha256: string }, LinuxHopperLauncherRejection>
  >;
  readonly retryCleanup: () => Promise<void>;
}
