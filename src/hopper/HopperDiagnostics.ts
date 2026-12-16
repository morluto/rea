import type { HopperDiagnosticType } from "./HopperErrors.js";
import type { ProcessCleanupResult } from "../process/ProcessOwnership.js";
import type {
  ProviderProcessLaunch,
  ProviderProcessStopResult,
} from "../process/ProviderProcess.js";

export type HopperDiagnostic =
  | { readonly type: "launcher-stderr"; readonly bytes: number }
  | { readonly type: "launcher-exit"; readonly code: number | null }
  | {
      readonly type: "bridge-diagnostic";
      readonly request_id: number;
      readonly code: number;
      readonly category: HopperDiagnosticType;
      readonly message: string;
    }
  | {
      readonly type: "owned-shutdown";
      readonly status: ProviderProcessStopResult["status"];
      readonly launcher_pid: number | null;
      readonly process_group_id: number | null;
      readonly cleanup_signaled: boolean | null;
      readonly reason: string | null;
    };

export const createOwnedHopperShutdownDiagnostic = (
  launch: ProviderProcessLaunch,
  stopped: ProviderProcessStopResult,
  cleanup: ProcessCleanupResult | undefined,
): Extract<HopperDiagnostic, { readonly type: "owned-shutdown" }> => ({
  type: "owned-shutdown",
  status: stopped.status,
  launcher_pid: launch.ownership?.leaderPid ?? launch.process.pid ?? null,
  process_group_id: launch.ownership?.processGroupId ?? null,
  cleanup_signaled: cleanup?.cleaned === true ? cleanup.signaled : null,
  reason: stopped.status === "incomplete" ? stopped.reason : null,
});

export const providerCleanupFailure = (
  _cause: unknown,
): ProcessCleanupResult => ({
  cleaned: false,
  reason: "owned provider cleanup failed",
});
