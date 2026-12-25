import { rethrowProcessInspectionFailure } from "./ProcessInspectionCleanup.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { execFile } from "node:child_process";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

import {
  ProcessTableInspectionError,
  readNativeProcessIdentityMap,
  readProcessOwnershipFacts,
  reobserveUnavailableTokenFacts,
  settleExitingProcessIdentities,
  settleVanishedTokenFacts,
  systemProcessOwnershipHost as systemHost,
  TOKEN_READ_RETRY_ATTEMPTS,
  TOKEN_READ_RETRY_DELAY_MS,
} from "./ProcessOwnershipObservation.js";
import { launcherIdentityFailure } from "./ProcessOwnershipIdentity.js";
import { descendantsOf, liveProcesses } from "./ProcessOwnershipProcessTree.js";
import {
  processRunIdFromEnvironment,
  readProcessRunTokens,
} from "./ProcessRunTokenObservations.js";
import { compareUnicodeCodePoints } from "../domain/unicodeCodePointOrder.js";
import type { LinuxEnvironmentRestriction } from "./LinuxProcessStatus.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";

import {
  PROCESS_CLEANUP_VERIFICATION_GRACE_MS,
  PROCESS_CLEANUP_VERIFICATION_INTERVAL_MS,
  processIdentityHasExited,
  processIdentityIsExiting,
  type ProcessLifecycleObservation,
  type ProcessExitSettlementBudget,
} from "./ProcessLifecycle.js";
import { errorMessage } from "../kernel/errorMessage.js";

const execFileAsync = promisify(execFile);

interface OwnedProcessGroupFacts {
  readonly runId: string;
  readonly leaderPid: number;
  readonly processGroupId: number;
  readonly expectedCommand?: string;
  readonly expectedParentPid?: number;
  readonly captureBaseline?: ProcessOwnershipBaseline;
  readonly sampledProcessGroupIds?: readonly number[];
  readonly launchGroupHeld?: () => boolean;
}

export type OwnedProcessGroup = OwnedProcessGroupFacts &
  (
    | {
        readonly sweepTokenOwnedProcesses: true;
        readonly evidenceOwner: ProcessOwnershipEvidenceOwner;
      }
    | {
        readonly sweepTokenOwnedProcesses?: false;
        readonly evidenceOwner?: ProcessOwnershipEvidenceOwner;
      }
  );

export type PersistentOwnedProcessGroup = OwnedProcessGroup & {
  readonly evidenceOwner: ProcessOwnershipEvidenceOwner;
};

export type ProcessOwnershipBaseline = readonly {
  readonly pid: number;
  readonly identity: string | null;
}[];

export interface ProcessTableEntry {
  readonly pid: number;
  readonly parentPid: number;
  readonly processGroupId: number;
  readonly uid?: number;
  readonly state: string;
  readonly command: string;
}

/** Native process start identity; unavailable identities must never be skipped. */
export type ProcessIdentityObservation =
  | {
      readonly state: "readable";
      readonly identity: string;
      readonly effectiveUid?: number;
      readonly environmentRestriction?: LinuxEnvironmentRestriction;
      readonly lifecycle?: ProcessLifecycleObservation;
      readonly relation?: ProcessNativeRelationObservation;
      readonly name?: string;
      readonly kernelThread?: true;
    }
  | {
      readonly state: "absent";
      readonly reason: "not-found-in-caller-pid-namespace" | "not-in-snapshot";
    }
  | { readonly state: "unavailable"; readonly reason: string };

export type ProcessNativeRelationObservation =
  | {
      readonly state: "observed";
      readonly parentPid: number;
      readonly processGroupId: number;
    }
  | { readonly state: "unavailable"; readonly reason: string };

interface ProcessOwnershipFactSnapshot {
  readonly process: ProcessTableEntry;
  readonly state: "same-generation" | "replaced" | "absent" | "unavailable";
  readonly identityBefore: ProcessIdentityObservation;
  readonly token: ProcessRunTokenObservation;
  readonly identityAfter: ProcessIdentityObservation;
}

export interface ProcessOwnershipFact extends ProcessOwnershipFactSnapshot {
  readonly beforeExitSettlement?: ProcessOwnershipFactSnapshot;
}

export interface OwnedProcessLineage {
  readonly runId: string;
  readonly launcherPid: number;
  readonly launcherParentPid: number;
  readonly processGroupId: number;
  readonly descendants: readonly {
    readonly pid: number;
    readonly parentPid: number;
    readonly processGroupId: number;
  }[];
}

export type ProcessLineageObservation =
  | {
      readonly status: "verified";
      readonly observedAt: string;
      readonly lineage: OwnedProcessLineage;
    }
  | {
      readonly status: "unavailable";
      readonly observedAt: string;
      readonly runId: string;
      readonly launcherPid: number;
      readonly processGroupId: number;
      readonly reason: string;
    };

export type ProcessInspectionPurpose = "launch" | "discovery";

export interface ProcessOwnershipHost {
  readonly platform?: NodeJS.Platform;
  prepare?(
    signal?: AbortSignal,
    purpose?: ProcessInspectionPurpose,
  ): Promise<readonly ProcessTableEntry[] | void>;
  close?(): Promise<void>;
  listProcesses(signal?: AbortSignal): Promise<readonly ProcessTableEntry[]>;
  environment(
    pid: number,
    signal?: AbortSignal,
  ): Promise<Readonly<Record<string, string>>>;
  runTokens?(
    processes: readonly Pick<ProcessTableEntry, "pid">[],
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<number, ProcessRunTokenObservation>>;
  processIdentities?(
    processes: readonly Pick<ProcessTableEntry, "pid">[],
    signal?: AbortSignal,
    credentialPids?: ReadonlySet<number>,
  ): Promise<ReadonlyMap<number, ProcessIdentityObservation>>;
  captureBaseline?(signal?: AbortSignal): Promise<ProcessOwnershipBaseline>;
  signalGroup(processGroupId: number, signal: NodeJS.Signals): void;
}

export type ProcessRunTokenObservation =
  | { readonly state: "readable"; readonly runId: string | undefined }
  | {
      readonly state: "unavailable";
      readonly reason: string;
      readonly code?: string;
    };

export interface WindowsProcessTreeHost {
  terminateTree(rootPid: number): Promise<"terminated" | "missing">;
}

interface ProcessOwnershipValidationFailure {
  readonly pid: number;
  readonly reason:
    | "environment-unreadable"
    | "run-token-mismatch"
    | "process-identity-unavailable";
  readonly tokenAbsent?: true;
  readonly diagnostic?: string;
  readonly identityAfter?: Extract<
    ProcessIdentityObservation,
    { readonly state: "readable" }
  >;
}

export interface OwnershipSweepUnverifiedProcess {
  readonly pid: number;
  readonly diagnostic: string;
}

export interface OwnershipSweepRelation {
  readonly leaderPid: number;
  readonly processGroupId: number;
  readonly sampledProcessGroupIds?: readonly number[];
  readonly launchGroupHeld?: () => boolean;
  readonly evidenceOwner: ProcessOwnershipEvidenceOwner;
}

export type ProcessCleanupResult =
  | {
      readonly cleaned: true;
      readonly signaled: boolean;
      readonly unverified?: readonly OwnershipSweepUnverifiedProcess[];
    }
  | ProcessCleanupFailure;

export interface ProcessCleanupFailure {
  readonly cleaned: false;
  readonly reason: string;
  readonly signaled?: boolean;
  readonly failures?: readonly ProcessOwnershipValidationFailure[];
  readonly unverified?: readonly OwnershipSweepUnverifiedProcess[];
  readonly inspection?: ProcessInspectionDiagnostic;
}

export interface ProcessInspectionDiagnostic {
  readonly capability: "process_table";
  readonly command: string;
  readonly arguments: readonly string[];
  readonly system_code: string | number | null;
  readonly syscall: string | null;
  readonly reason: string;
  readonly remediation_action: string;
}

export type ProcessGroupObservation =
  | { readonly state: "empty" }
  | { readonly state: "alive" }
  | { readonly state: "unverifiable"; readonly reason: string };

export const cleanupWindowsProcessTree = async (
  rootPid: number,
  host: WindowsProcessTreeHost = systemWindowsProcessTreeHost,
): Promise<ProcessCleanupResult> => {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0)
    return { cleaned: false, reason: "Windows process-tree PID is invalid" };
  try {
    const result = await host.terminateTree(rootPid);
    return { cleaned: true, signaled: result === "terminated" };
  } catch (cause: unknown) {
    return {
      cleaned: false,
      reason: `Windows process-tree termination failed for PID ${String(rootPid)}: ${errorMessage(cause)}`,
    };
  }
};

const systemWindowsProcessTreeHost: WindowsProcessTreeHost = {
  async terminateTree(rootPid) {
    try {
      await execFileAsync(
        "taskkill.exe",
        ["/pid", String(rootPid), "/t", "/f"],
        { windowsHide: true, timeout: 5_000 },
      );
      return "terminated";
    } catch (cause: unknown) {
      if (
        cause instanceof Error &&
        "code" in cause &&
        (cause.code === 128 || cause.code === "ESRCH")
      )
        return "missing";
      throw cause;
    }
  },
};

export const readProcessRunId = async (
  pid: number,
  host: ProcessOwnershipHost = systemHost,
  signal?: AbortSignal,
): Promise<string | undefined> =>
  processRunIdFromEnvironment(await host.environment(pid, signal));

const mergeUnverifiedObservations = (
  result: ProcessCleanupResult,
  unverified: readonly OwnershipSweepUnverifiedProcess[],
): ProcessCleanupResult => {
  if (unverified.length === 0) return result;
  const merged = [
    ...new Map(
      [...(result.unverified ?? []), ...unverified].map((item) => [
        JSON.stringify([item.pid, item.diagnostic]),
        item,
      ]),
    ).values(),
  ];
  return { ...result, unverified: merged };
};

const OWNED_GROUP_REVALIDATION_LIMIT = 2;

const implicitEvidenceOwners = new WeakMap<
  OwnedProcessGroup,
  ProcessOwnershipEvidenceOwner
>();

const failuresAfterSignal = new WeakSet<object>();

export const cleanupFailureFollowedSignal = (cause: unknown): boolean =>
  typeof cause === "object" && cause !== null && failuresAfterSignal.has(cause);

export const cleanupOwnedProcessGroup = async (
  ownership: OwnedProcessGroup,
  host: ProcessOwnershipHost = systemHost,
): Promise<ProcessCleanupResult> => {
  const attempt = { signaled: false };
  try {
    return await cleanupOwnedProcessGroupAttempt(ownership, host, attempt);
  } catch (cause: unknown) {
    if (attempt.signaled && typeof cause === "object" && cause !== null)
      failuresAfterSignal.add(cause);
    throw cause;
  }
};

const cleanupOwnedProcessGroupAttempt = async (
  ownership: OwnedProcessGroup,
  host: ProcessOwnershipHost,
  attempt: { signaled: boolean },
): Promise<ProcessCleanupResult> => {
  if (ownership.evidenceOwner === undefined) {
    let evidenceOwner = implicitEvidenceOwners.get(ownership);
    if (evidenceOwner === undefined) {
      evidenceOwner = new ProcessOwnershipEvidenceOwner();
      implicitEvidenceOwners.set(ownership, evidenceOwner);
    }
    ownership = { ...ownership, evidenceOwner };
  }
  const exitSettlement: ProcessExitSettlementBudget = { deadline: undefined };
  const processTable = await readLiveProcessTable(host);
  if (!processTable.available)
    return {
      cleaned: false,
      reason: `process table could not be inspected: ${processTable.reason}`,
      ...(processTable.inspection === undefined
        ? {}
        : { inspection: processTable.inspection }),
    };
  const plan = await createOwnedCleanupPlan(
    ownership,
    processTable.processes,
    host,
    exitSettlement,
  );
  if ("cleaned" in plan) return plan;
  const finish = (
    result: ProcessCleanupResult,
    unverified: readonly OwnershipSweepUnverifiedProcess[] = plan.unverified,
  ): ProcessCleanupResult =>
    mergeUnverifiedObservations(
      attempt.signaled ? { ...result, signaled: true } : result,
      unverified,
    );
  const pendingGroups = [...plan.signalOrder];
  const pending = new Set(pendingGroups);
  const passes = new Map<number, number>();
  while (pendingGroups.length > 0) {
    const processGroupId = pendingGroups.shift();
    if (processGroupId === undefined) break;
    pending.delete(processGroupId);
    const seen = passes.get(processGroupId) ?? 0;
    if (seen >= OWNED_GROUP_REVALIDATION_LIMIT)
      return finish({
        cleaned: false,
        reason: `owned process group ${String(processGroupId)} reappeared after ${String(OWNED_GROUP_REVALIDATION_LIMIT)} revalidation passes. This release has no runtime override.`,
      });
    passes.set(processGroupId, seen + 1);
    const revalidation = await revalidateOwnedProcessGroup(
      processGroupId,
      ownership,
      host,
      plan.tokenOwnedIdentities,
      exitSettlement,
    );
    if ("cleaned" in revalidation) return finish(revalidation);
    for (const groupId of revalidation.escapedProcessGroupIds) {
      if (groupId === processGroupId || pending.has(groupId)) continue;
      if ((passes.get(groupId) ?? 0) >= OWNED_GROUP_REVALIDATION_LIMIT)
        return finish({
          cleaned: false,
          reason: `owned process group ${String(groupId)} reappeared after ${String(OWNED_GROUP_REVALIDATION_LIMIT)} revalidation passes. This release has no runtime override.`,
        });
      pending.add(groupId);
      pendingGroups.push(groupId);
    }
    if (revalidation.empty) continue;
    try {
      host.signalGroup(processGroupId, "SIGKILL");
      attempt.signaled = true;
    } catch (cause: unknown) {
      const code =
        cause instanceof Error && "code" in cause ? cause.code : undefined;
      if (code !== "ESRCH")
        return finish({
          cleaned: false,
          reason: `owned process group signal failed: ${errorMessage(cause)}`,
        });
    }
  }
  if (plan.unresolved.length > 0) {
    const retainedGenerations = new Set(
      ownership.evidenceOwner?.candidates
        .filter(({ identity }) => identity !== undefined)
        .map(({ pid }) => pid),
    );
    if (
      ownership.sweepTokenOwnedProcesses !== true ||
      !attempt.signaled ||
      host.processIdentities === undefined ||
      plan.unresolved.some(
        ({ pid, reason }) =>
          reason !== "run-token-mismatch" || !retainedGenerations.has(pid),
      )
    )
      return finish(cleanupValidationFailure(plan.unresolved));
  }
  if (ownership.sweepTokenOwnedProcesses === true) {
    let verification: ProcessCleanupResult;
    try {
      const relation = {
        leaderPid: ownership.leaderPid,
        processGroupId: ownership.processGroupId,
        evidenceOwner: ownership.evidenceOwner,
        ...(ownership.sampledProcessGroupIds === undefined
          ? {}
          : { sampledProcessGroupIds: ownership.sampledProcessGroupIds }),
        ...(ownership.launchGroupHeld === undefined
          ? {}
          : { launchGroupHeld: ownership.launchGroupHeld }),
      };
      const deadline =
        performance.now() + PROCESS_CLEANUP_VERIFICATION_GRACE_MS;
      verification = await verifyNoTokenOwnedProcesses(
        ownership.runId,
        host,
        ownership.captureBaseline,
        relation,
        exitSettlement,
      );
      while (!verification.cleaned) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        await delay(
          Math.min(PROCESS_CLEANUP_VERIFICATION_INTERVAL_MS, remaining),
        );
        verification = await verifyNoTokenOwnedProcesses(
          ownership.runId,
          host,
          ownership.captureBaseline,
          relation,
          exitSettlement,
        );
      }
    } catch (cause: unknown) {
      rethrowProcessInspectionFailure(cause);
      return finish({
        cleaned: false,
        reason: `final process ownership verification failed: ${errorMessage(cause)}`,
      });
    }
    if (!verification.cleaned) return finish(verification);
    return finish({ cleaned: true, signaled: attempt.signaled }, [
      ...plan.unverified,
      ...(verification.unverified ?? []),
    ]);
  }
  return finish({ cleaned: true, signaled: attempt.signaled });
};

export const verifyNoTokenOwnedProcesses = async (
  runId: string,
  host: ProcessOwnershipHost = systemHost,
  captureBaseline?: ProcessOwnershipBaseline,
  relation?: OwnershipSweepRelation,
  exitSettlement: ProcessExitSettlementBudget = { deadline: undefined },
): Promise<ProcessCleanupResult> => {
  const processTable = await readLiveProcessTable(host);
  if (!processTable.available)
    return {
      cleaned: false,
      reason: `process table could not be inspected: ${processTable.reason}`,
      ...(processTable.inspection === undefined
        ? {}
        : { inspection: processTable.inspection }),
    };
  const scan = await scanTokenOwnedProcesses(
    processTable.processes,
    runId,
    host,
    captureBaseline,
    relation,
    exitSettlement,
  );
  if (scan.failures.length > 0)
    return cleanupValidationFailure(scan.failures, scan.unverified);
  if (scan.owned.length > 0)
    return {
      cleaned: false,
      reason: "token-owned process remained after cleanup",
      ...(scan.unverified.length === 0 ? {} : { unverified: scan.unverified }),
    };
  return {
    cleaned: true,
    signaled: false,
    ...(scan.unverified.length === 0 ? {} : { unverified: scan.unverified }),
  };
};

const readLiveProcessTable = async (
  host: ProcessOwnershipHost,
): Promise<
  | {
      readonly available: true;
      readonly processes: readonly ProcessTableEntry[];
    }
  | {
      readonly available: false;
      readonly reason: string;
      readonly inspection?: ProcessInspectionDiagnostic;
    }
> => {
  try {
    return {
      available: true,
      processes: liveProcesses(await host.listProcesses()),
    };
  } catch (cause: unknown) {
    rethrowProcessInspectionFailure(cause);
    return {
      available: false,
      reason: errorMessage(cause),
      ...(cause instanceof ProcessTableInspectionError
        ? { inspection: cause.inspection }
        : {}),
    };
  }
};

interface OwnedCleanupPlan {
  readonly signalOrder: readonly number[];
  readonly tokenOwnedIdentities: ReadonlyMap<number, string | null>;
  readonly unresolved: readonly ProcessOwnershipValidationFailure[];
  readonly unverified: readonly OwnershipSweepUnverifiedProcess[];
}

interface SettledProcessTable {
  readonly processes: readonly ProcessTableEntry[];
  readonly escapedProcessGroupIds: readonly number[];
}

interface ProcessRelationSnapshot {
  readonly currentRelations: readonly ProcessTableEntry[];
  readonly identities: ReadonlyMap<number, ProcessIdentityObservation>;
  readonly failures: readonly ProcessOwnershipValidationFailure[];
}

const readProcessRelationSnapshot = async (
  ownership: OwnedProcessGroup,
  processes: readonly ProcessTableEntry[],
  host: ProcessOwnershipHost,
): Promise<ProcessRelationSnapshot | ProcessCleanupFailure> => {
  if (host.processIdentities === undefined)
    return {
      currentRelations: processes,
      identities: new Map(),
      failures: [],
    };

  const retainedPids =
    ownership.evidenceOwner?.candidates.map(({ pid }) => pid) ?? [];
  const observationRows =
    ownership.evidenceOwner?.rowsForObservation(processes) ?? processes;
  const identities = await readNativeProcessIdentityMap(observationRows, host);
  const possibleDescendants = new Set(
    descendantsOf([ownership.leaderPid], processes).map(({ pid }) => pid),
  );
  const relevantPids = new Set([
    ownership.leaderPid,
    ...retainedPids,
    ...possibleDescendants,
    ...processes
      .filter(
        ({ processGroupId }) =>
          processGroupId === ownership.processGroupId ||
          ownership.sampledProcessGroupIds?.includes(processGroupId),
      )
      .map(({ pid }) => pid),
  ]);
  const currentRelations: ProcessTableEntry[] = [];
  const failures: ProcessOwnershipValidationFailure[] = [];
  const listedPids = new Set(processes.map(({ pid }) => pid));
  const omittedFromListedTable = (pid: number): boolean =>
    processes.length > 0 && !listedPids.has(pid);
  for (const process of observationRows) {
    const identity = identities.get(process.pid);
    if (processIdentityHasExited(identity)) continue;
    if (
      identity?.state === "readable" &&
      identity.relation?.state === "observed"
    ) {
      if (omittedFromListedTable(process.pid)) {
        failures.push({
          pid: process.pid,
          reason: "process-identity-unavailable",
          diagnostic:
            "retained process was omitted from the current process table",
        });
        continue;
      }
      currentRelations.push({
        ...process,
        parentPid: identity.relation.parentPid,
        processGroupId: identity.relation.processGroupId,
      });
      continue;
    }
    if (relevantPids.has(process.pid) && identity?.state !== "absent")
      failures.push({
        pid: process.pid,
        reason: "process-identity-unavailable",
        diagnostic: `native process membership could not be read${identity?.state === "unavailable" ? `: ${identity.reason}` : ""}`,
      });
  }
  const launcher = currentRelations.find(
    ({ pid }) => pid === ownership.leaderPid,
  );
  if (launcher !== undefined) {
    const listedLauncher = processes.find(
      ({ pid }) => pid === ownership.leaderPid,
    );
    const reason = launcherIdentityFailure(
      {
        parentPid: launcher.parentPid,
        processGroupId: launcher.processGroupId,
        ...(listedLauncher === undefined
          ? {}
          : { command: listedLauncher.command }),
      },
      ownership,
    );
    if (reason !== null) return { cleaned: false, reason };
  }
  return { currentRelations, identities, failures };
};

const settledProcessTable = (
  processes: readonly ProcessTableEntry[],
): SettledProcessTable => ({
  processes,
  escapedProcessGroupIds: [],
});

const EXIT_REFRESH_CONFIRMATION_LIMIT = 8;

interface InitialProcessRelation {
  readonly parentPid: number;
  readonly processGroupId: number;
}

const isExitRefreshCandidate = (
  process: ProcessTableEntry,
  ownership: OwnedProcessGroup,
  initialRelations: ReadonlyMap<number, InitialProcessRelation>,
): boolean => {
  if (process.processGroupId === ownership.processGroupId) return false;
  const initial = initialRelations.get(process.pid);
  return (
    initial === undefined ||
    initial.parentPid !== process.parentPid ||
    initial.processGroupId !== process.processGroupId
  );
};

const classifyUnlinkedExitRows = async (
  ownership: OwnedProcessGroup,
  refreshed: readonly ProcessTableEntry[],
  unlinked: readonly ProcessTableEntry[],
  host: ProcessOwnershipHost,
  initialRelations: ReadonlyMap<number, InitialProcessRelation>,
): Promise<
  | { readonly kind: "clear"; readonly processes: readonly ProcessTableEntry[] }
  | { readonly kind: "uncertain"; readonly reason: string }
  | {
      readonly kind: "escaped";
      readonly processes: readonly ProcessTableEntry[];
      readonly groupIds: readonly number[];
    }
> => {
  let current = refreshed;
  let pending = unlinked;
  let confirmations = 0;
  const matched: ProcessTableEntry[] = [];
  const inspected = new Set<number>();
  const tokenRead = new Set<number>();
  while (pending.length > 0) {
    const due = pending.filter((process) => !inspected.has(process.pid));
    if (due.length === 0) break;
    for (const process of due) inspected.add(process.pid);
    const unreadable: { readonly pid: number; readonly reason: string }[] = [];
    for await (const { process, observation } of readProcessRunTokens(
      host,
      due,
    )) {
      if (observation.state === "readable") {
        tokenRead.add(process.pid);
        if (observation.runId === ownership.runId) matched.push(process);
        continue;
      }
      unreadable.push({ pid: process.pid, reason: observation.reason });
    }
    if (unreadable.length === 0) break;
    let liveRows: readonly ProcessTableEntry[] | undefined;
    try {
      liveRows = liveProcesses(await host.listProcesses());
    } catch (cause: unknown) {
      rethrowProcessInspectionFailure(cause);
      liveRows = undefined;
    }
    const live =
      liveRows === undefined
        ? undefined
        : new Set(liveRows.map(({ pid }) => pid));
    const stillLive = unreadable.filter(
      (candidate) => live === undefined || live.has(candidate.pid),
    );
    if (stillLive.length > 0) {
      const only = stillLive.length === 1 ? stillLive[0] : undefined;
      const pids = stillLive
        .map(({ pid }) => pid)
        .sort((left, right) => left - right);
      return {
        kind: "uncertain",
        reason:
          only === undefined
            ? `process ownership could not be revalidated for PID(s): ${pids.join(", ")}`
            : `process ownership could not be revalidated for PID ${String(only.pid)}: ${only.reason}`,
      };
    }
    if (liveRows === undefined) break;
    confirmations += 1;
    if (confirmations > EXIT_REFRESH_CONFIRMATION_LIMIT)
      return {
        kind: "uncertain",
        reason: `process ownership could not be revalidated: the exit refresh confirmation limit of ${String(EXIT_REFRESH_CONFIRMATION_LIMIT)} reads was exceeded. This release has no runtime override.`,
      };
    current = liveRows;
    inspected.clear();
    matched.length = 0;
    pending = current.filter(
      (process) =>
        tokenRead.has(process.pid) ||
        isExitRefreshCandidate(process, ownership, initialRelations),
    );
  }
  const currentByPid = new Map(
    current.map((process) => [process.pid, process]),
  );
  const stillMatched = matched.filter((process) =>
    currentByPid.has(process.pid),
  );
  if (stillMatched.length === 0) return { kind: "clear", processes: current };
  const matchedPids = new Set(stillMatched.map(({ pid }) => pid));
  const groupIds = new Set<number>();
  for (const process of stillMatched) {
    const leader = currentByPid.get(process.processGroupId);
    if (
      leader === undefined ||
      leader.processGroupId !== process.processGroupId ||
      !matchedPids.has(leader.pid)
    )
      return {
        kind: "uncertain",
        reason:
          "descendant process-group leader identity could not be verified",
      };
    groupIds.add(process.processGroupId);
  }
  return {
    kind: "escaped",
    processes: current,
    groupIds: [...groupIds].sort((left, right) => left - right),
  };
};

const settleLauncherExit = async (
  ownership: OwnedProcessGroup,
  processes: readonly ProcessTableEntry[],
  host: ProcessOwnershipHost,
  exitSettlement: ProcessExitSettlementBudget,
): Promise<
  | SettledProcessTable
  | Extract<ProcessCleanupResult, { readonly cleaned: false }>
> => {
  const launcher = processes.find(({ pid }) => pid === ownership.leaderPid);
  if (launcher === undefined) return settledProcessTable(processes);
  let identityCheckedLauncher = launcher;
  if (host.processIdentities !== undefined) {
    const initialIdentities = await readNativeProcessIdentityMap(
      [launcher],
      host,
    );
    const identities = await settleExitingProcessIdentities(
      [launcher],
      host,
      initialIdentities,
      undefined,
      exitSettlement,
    );
    const identity = identities.get(launcher.pid);
    const initialIdentity = initialIdentities.get(launcher.pid);
    if (
      initialIdentity?.state === "readable" &&
      identity?.state === "readable" &&
      initialIdentity.identity !== identity.identity
    )
      return {
        cleaned: false,
        reason: "owned launcher identity changed while verifying exit",
      };
    if (processIdentityIsExiting(identity))
      return {
        cleaned: false,
        reason: "owned launcher exit could not be confirmed",
      };
    if (processIdentityHasExited(identity))
      return settledProcessTable(
        processes.filter(({ pid }) => pid !== launcher.pid),
      );
    if (
      identity?.state !== "readable" ||
      identity.relation?.state !== "observed"
    )
      return {
        cleaned: false,
        reason: `owned launcher native identity could not be verified${identity?.state === "unavailable" ? `: ${identity.reason}` : ""}`,
      };
    identityCheckedLauncher = {
      ...launcher,
      parentPid: identity.relation.parentPid,
      processGroupId: identity.relation.processGroupId,
    };
  }
  const reason = launcherIdentityFailure(identityCheckedLauncher, ownership);
  if (reason === null) return settledProcessTable(processes);
  if (host.processIdentities !== undefined) return { cleaned: false, reason };
  const refreshed = await readLiveProcessTable(host);
  if (
    refreshed.available &&
    !refreshed.processes.some(({ pid }) => pid === launcher.pid)
  ) {
    // Refreshing must not discard a surviving detached descendant's lineage,
    // including a child that changed groups while the launcher exited.
    const descendants = descendantsOf([launcher.pid], processes);
    const descendantPids = new Set(descendants.map(({ pid }) => pid));
    const descendantGroupIds = new Set(
      descendants.map(({ processGroupId }) => processGroupId),
    );
    const refreshedDescendantPids = new Set(
      descendantsOf(
        descendants.map(({ pid }) => pid),
        refreshed.processes,
      ).map(({ pid }) => pid),
    );
    if (
      refreshed.processes.some(
        (process) =>
          process.processGroupId !== ownership.processGroupId &&
          (refreshedDescendantPids.has(process.pid) ||
            descendantPids.has(process.pid) ||
            descendantGroupIds.has(process.processGroupId)),
      )
    )
      return { cleaned: false, reason };
    const initialRelations = new Map(
      processes.map((process) => [
        process.pid,
        {
          parentPid: process.parentPid,
          processGroupId: process.processGroupId,
        },
      ]),
    );
    const unlinked = refreshed.processes.filter(
      (process) =>
        isExitRefreshCandidate(process, ownership, initialRelations) &&
        !descendantPids.has(process.pid) &&
        !descendantGroupIds.has(process.processGroupId) &&
        !refreshedDescendantPids.has(process.pid),
    );
    const classified = await classifyUnlinkedExitRows(
      ownership,
      refreshed.processes,
      unlinked,
      host,
      initialRelations,
    );
    if (classified.kind === "uncertain")
      return { cleaned: false, reason: classified.reason };
    return {
      processes: classified.processes,
      escapedProcessGroupIds:
        classified.kind === "escaped" ? classified.groupIds : [],
    };
  }
  return {
    cleaned: false,
    reason,
    ...(!refreshed.available && refreshed.inspection !== undefined
      ? { inspection: refreshed.inspection }
      : {}),
  };
};

const createOwnedCleanupPlan = async (
  ownership: OwnedProcessGroup,
  initialProcesses: readonly ProcessTableEntry[],
  host: ProcessOwnershipHost,
  exitSettlement: ProcessExitSettlementBudget,
): Promise<OwnedCleanupPlan | ProcessCleanupResult> => {
  const settled = await settleLauncherExit(
    ownership,
    initialProcesses,
    host,
    exitSettlement,
  );
  if ("cleaned" in settled) return settled;
  const processes = settled.processes;
  const escapedProcessGroupIds = new Set(settled.escapedProcessGroupIds);
  const relationSnapshot = await readProcessRelationSnapshot(
    ownership,
    processes,
    host,
  );
  if ("cleaned" in relationSnapshot) return relationSnapshot;
  const sampledProcessGroupIds = new Set(
    (ownership.sampledProcessGroupIds ?? []).filter(
      (processGroupId) =>
        Number.isSafeInteger(processGroupId) && processGroupId > 0,
    ),
  );
  const retainedPids = new Set(
    ownership.evidenceOwner?.candidates.map(({ pid }) => pid) ?? [],
  );
  const tokenOwned =
    ownership.sweepTokenOwnedProcesses === true || retainedPids.size > 0
      ? await scanTokenOwnedProcesses(
          ownership.sweepTokenOwnedProcesses === true
            ? processes
            : processes.filter(({ pid }) => retainedPids.has(pid)),
          ownership.runId,
          host,
          ownership.captureBaseline,
          {
            leaderPid: ownership.leaderPid,
            processGroupId: ownership.processGroupId,
            evidenceOwner: ownership.evidenceOwner!,
            ...(sampledProcessGroupIds.size === 0
              ? {}
              : { sampledProcessGroupIds: [...sampledProcessGroupIds] }),
            ...(ownership.launchGroupHeld === undefined
              ? {}
              : { launchGroupHeld: ownership.launchGroupHeld }),
          },
          exitSettlement,
          relationSnapshot.identities,
        )
      : { owned: [], failures: [], unverified: [], identities: new Map() };
  const listedPids = new Set(processes.map(({ pid }) => pid));
  const omittedFromListedTable = (pid: number): boolean =>
    processes.length > 0 && !listedPids.has(pid);
  const signalableOwned = tokenOwned.owned.filter(
    ({ pid }) => !omittedFromListedTable(pid),
  );
  const tokenOwnedGroupIds = new Set(
    signalableOwned.map(({ processGroupId }) => processGroupId),
  );
  const launcher = relationSnapshot.currentRelations.find(
    ({ pid }) => pid === ownership.leaderPid,
  );
  const rootMembers = relationSnapshot.currentRelations.filter(
    ({ processGroupId }) => processGroupId === ownership.processGroupId,
  );
  const unresolved = new Map<number, ProcessOwnershipValidationFailure>();
  for (const failure of tokenOwned.failures)
    mergeProcessOwnershipFailure(unresolved, failure);
  for (const failure of relationSnapshot.failures) {
    if (!unresolved.has(failure.pid)) unresolved.set(failure.pid, failure);
  }
  for (const process of tokenOwned.owned)
    if (omittedFromListedTable(process.pid))
      mergeProcessOwnershipFailure(unresolved, {
        pid: process.pid,
        reason: "process-identity-unavailable",
        diagnostic:
          "retained process was omitted from the current process table",
      });
  if (
    launcher === undefined &&
    rootMembers.length === 0 &&
    signalableOwned.length === 0 &&
    escapedProcessGroupIds.size === 0 &&
    !relationSnapshot.currentRelations.some(({ processGroupId }) =>
      sampledProcessGroupIds.has(processGroupId),
    )
  )
    return unresolved.size > 0
      ? {
          signalOrder: [],
          tokenOwnedIdentities: tokenOwned.identities,
          unresolved: [...unresolved.values()],
          unverified: tokenOwned.unverified,
        }
      : {
          cleaned: true,
          signaled: false,
          ...(tokenOwned.unverified.length === 0
            ? {}
            : { unverified: tokenOwned.unverified }),
        };
  let descendants: readonly ProcessTableEntry[] = [];
  if (launcher !== undefined) {
    descendants = descendantsOf(
      [launcher.pid],
      relationSnapshot.currentRelations,
    );
  }
  const descendantPids = new Set(descendants.map(({ pid }) => pid));
  const processGroupIds = new Set<number>([ownership.processGroupId]);
  for (const descendant of descendants)
    processGroupIds.add(descendant.processGroupId);
  for (const process of signalableOwned)
    processGroupIds.add(process.processGroupId);
  for (const processGroupId of sampledProcessGroupIds)
    processGroupIds.add(processGroupId);
  for (const processGroupId of escapedProcessGroupIds)
    processGroupIds.add(processGroupId);
  const relationsByPid = new Map(
    relationSnapshot.currentRelations.map((process) => [process.pid, process]),
  );
  const signalableGroups = new Set<number>();
  const unverifiableSampledGroups = new Set<number>();
  for (const processGroupId of processGroupIds) {
    if (processGroupId === ownership.processGroupId) continue;
    const candidateLeader = relationsByPid.get(processGroupId);
    const groupLeader =
      candidateLeader !== undefined &&
      candidateLeader.processGroupId === processGroupId
        ? candidateLeader
        : undefined;
    const provenGroup =
      tokenOwnedGroupIds.has(processGroupId) ||
      escapedProcessGroupIds.has(processGroupId);
    if (
      (groupLeader === undefined || !descendantPids.has(groupLeader.pid)) &&
      !provenGroup &&
      !sampledProcessGroupIds.has(processGroupId)
    )
      return {
        cleaned: false,
        reason:
          "descendant process-group leader identity could not be verified",
      };
    if (
      (groupLeader === undefined || !descendantPids.has(groupLeader.pid)) &&
      !provenGroup
    )
      unverifiableSampledGroups.add(processGroupId);
  }
  const liveMembersByGroup = new Map<
    number,
    (typeof relationSnapshot.currentRelations)[number][]
  >();
  for (const relation of relationSnapshot.currentRelations) {
    if (!processGroupIds.has(relation.processGroupId)) continue;
    let bucket = liveMembersByGroup.get(relation.processGroupId);
    if (bucket === undefined) {
      bucket = [];
      liveMembersByGroup.set(relation.processGroupId, bucket);
    }
    bucket.push(relation);
  }
  const tokenFailurePids = new Set(tokenOwned.failures.map(({ pid }) => pid));
  for (const processGroupId of processGroupIds) {
    const members = liveMembersByGroup.get(processGroupId);
    if (members === undefined || members.length === 0) continue;
    const { failures, validatedMembers } = await processOwnershipFailures(
      members,
      ownership,
      host,
      tokenOwned.identities,
      exitSettlement,
    );
    if (
      failures.length === 0 &&
      unverifiableSampledGroups.has(processGroupId)
    ) {
      for (const { pid } of validatedMembers) {
        if (!unresolved.has(pid))
          unresolved.set(pid, {
            pid,
            reason: "process-identity-unavailable",
            diagnostic:
              "sampled process-group leader identity could not be verified",
          });
      }
    }
    let hasScanFailure = false;
    for (const member of members) {
      if (tokenFailurePids.has(member.pid)) {
        hasScanFailure = true;
        break;
      }
    }
    for (const failure of failures)
      mergeProcessOwnershipFailure(unresolved, failure);
    if (
      failures.length === 0 &&
      !hasScanFailure &&
      !unverifiableSampledGroups.has(processGroupId)
    )
      signalableGroups.add(processGroupId);
  }
  const unresolvedFailures = [...unresolved.values()];
  if (
    ownership.sweepTokenOwnedProcesses !== true &&
    unresolvedFailures.length > 0
  )
    return cleanupValidationFailure(unresolvedFailures, tokenOwned.unverified);
  return {
    signalOrder: [...signalableGroups]
      .filter((groupId) => processGroupIds.has(groupId))
      .sort((left, right) =>
        left === ownership.processGroupId
          ? -1
          : right === ownership.processGroupId
            ? 1
            : left - right,
      ),
    tokenOwnedIdentities: tokenOwned.identities,
    unresolved: unresolvedFailures,
    unverified: tokenOwned.unverified,
  };
};

const mergeProcessOwnershipFailure = (
  failures: Map<number, ProcessOwnershipValidationFailure>,
  next: ProcessOwnershipValidationFailure,
): void => {
  const previous = failures.get(next.pid);
  if (
    previous === undefined ||
    ownershipFailurePriority(next.reason) >=
      ownershipFailurePriority(previous.reason)
  )
    failures.set(next.pid, next);
};

const ownershipFailurePriority = (
  reason: ProcessOwnershipValidationFailure["reason"],
): number =>
  reason === "run-token-mismatch"
    ? 3
    : reason === "process-identity-unavailable"
      ? 2
      : reason === "environment-unreadable"
        ? 1
        : 0;

const revalidateOwnedProcessGroup = async (
  processGroupId: number,
  ownership: OwnedProcessGroup,
  host: ProcessOwnershipHost,
  expectedIdentities: ReadonlyMap<number, string | null>,
  exitSettlement: ProcessExitSettlementBudget,
): Promise<
  | {
      readonly empty: boolean;
      readonly escapedProcessGroupIds: readonly number[];
    }
  | ProcessCleanupResult
> => {
  const escapedProcessGroupIds = new Set<number>();
  for (let refresh = 0; ; refresh += 1) {
    let members: readonly ProcessTableEntry[];
    try {
      const settled = await settleLauncherExit(
        ownership,
        liveProcesses(await host.listProcesses()),
        host,
        exitSettlement,
      );
      if ("cleaned" in settled) return settled;
      for (const groupId of settled.escapedProcessGroupIds)
        escapedProcessGroupIds.add(groupId);
      const relationSnapshot = await readProcessRelationSnapshot(
        ownership,
        settled.processes,
        host,
      );
      if ("cleaned" in relationSnapshot) return relationSnapshot;
      if (relationSnapshot.failures.length > 0)
        return cleanupValidationFailure(relationSnapshot.failures);
      members = relationSnapshot.currentRelations.filter(
        ({ processGroupId: observedGroupId }) =>
          observedGroupId === processGroupId,
      );
    } catch (cause: unknown) {
      rethrowProcessInspectionFailure(cause);
      return {
        cleaned: false,
        reason: `process ownership could not be revalidated: ${errorMessage(cause)}`,
        ...(cause instanceof ProcessTableInspectionError
          ? { inspection: cause.inspection }
          : {}),
      };
    }
    const { failures, validatedMembers } = await processOwnershipFailures(
      members,
      ownership,
      host,
      expectedIdentities,
      exitSettlement,
    );
    if (failures.length > 0) return cleanupValidationFailure(failures);
    if (
      processGroupId !== ownership.processGroupId &&
      validatedMembers.length > 0 &&
      !validatedMembers.some(({ pid }) => pid === processGroupId) &&
      ownership.sweepTokenOwnedProcesses !== true
    )
      return {
        cleaned: false,
        reason:
          "descendant process-group leader identity could not be revalidated",
      };
    if (validatedMembers.length > 0 || members.length === 0)
      return {
        empty: validatedMembers.length === 0,
        escapedProcessGroupIds: [...escapedProcessGroupIds],
      };
    if (refresh >= OWNED_GROUP_REVALIDATION_LIMIT)
      return {
        cleaned: false,
        reason: `owned process group ${String(processGroupId)} members exited during revalidation after ${String(OWNED_GROUP_REVALIDATION_LIMIT)} table refreshes. This release has no runtime override.`,
      };
  }
};

const ownedThroughLaunchGroup = (
  fact: ProcessOwnershipFact,
  launch:
    | Pick<OwnedProcessGroupFacts, "processGroupId" | "launchGroupHeld">
    | undefined,
): boolean => {
  const { identityBefore, identityAfter, token } = fact;
  return (
    launch?.launchGroupHeld !== undefined &&
    fact.state === "same-generation" &&
    token.state === "readable" &&
    token.runId === undefined &&
    [identityBefore, identityAfter].every(
      (identity) =>
        identity.state === "readable" &&
        identity.relation?.state === "observed" &&
        identity.relation.processGroupId === launch.processGroupId,
    ) &&
    launch.launchGroupHeld()
  );
};

const runTokenFailure = (
  pid: number,
  observedRunId: string | undefined,
): ProcessOwnershipValidationFailure => ({
  pid,
  reason: "run-token-mismatch",
  ...(observedRunId === undefined ? { tokenAbsent: true } : {}),
});

const cleanupValidationFailure = (
  failures: readonly ProcessOwnershipValidationFailure[],
  unverified: readonly OwnershipSweepUnverifiedProcess[] = [],
): ProcessCleanupResult => {
  const unverifiedEntry = unverified.length === 0 ? {} : { unverified };
  const unreadable = failures.filter(
    ({ reason }) => reason === "environment-unreadable",
  );
  const absent = new Set<number>();
  const mismatched = new Set<number>();
  for (const failure of failures) {
    if (failure.reason === "run-token-mismatch")
      (failure.tokenAbsent ? absent : mismatched).add(failure.pid);
  }
  if (absent.size > 0 || mismatched.size > 0) {
    const pidList = (pids: Set<number>) =>
      [...pids].sort((left, right) => left - right).join(", ");
    const diagnostics: string[] = [];
    if (absent.size > 0)
      diagnostics.push(
        `REA_PROCESS_RUN_ID was absent from the readable environment for PID(s): ${pidList(absent)}`,
      );
    if (mismatched.size > 0)
      diagnostics.push(
        `process ownership token mismatch for PID(s): ${pidList(mismatched)}`,
      );
    return {
      cleaned: false,
      reason: diagnostics.join("; "),
      failures,
      ...unverifiedEntry,
    };
  }
  if (failures.some(({ reason }) => reason === "process-identity-unavailable"))
    return {
      cleaned: false,
      reason: "process identity could not be revalidated",
      failures,
      ...unverifiedEntry,
    };
  if (unreadable.length > 0) {
    const counts = new Map<string, number>();
    for (const { diagnostic } of unreadable) {
      const category = sanitizedTokenReadFailure(diagnostic);
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
    const breakdown = [...counts]
      .sort(([left], [right]) => compareUnicodeCodePoints(left, right))
      .map(([category, count]) => `${category}=${String(count)}`)
      .join(", ");
    const candidates = unreadable
      .map(
        ({ pid, diagnostic, identityAfter }) =>
          `${String(pid)}=${sanitizedTokenReadFailure(diagnostic)}${unreadableCandidateFacts(identityAfter)}`,
      )
      .sort((left, right) => compareUnicodeCodePoints(left, right));
    return {
      cleaned: false,
      reason: `process ownership token could not be read for ${String(unreadable.length)} live process(es): ${breakdown}; live candidates ${candidates.join(", ")}`,
      failures,
      ...unverifiedEntry,
    };
  }
  return {
    cleaned: false,
    reason: "process ownership could not be revalidated",
    failures,
    ...unverifiedEntry,
  };
};

const unreadableTokenFailure = (
  fact: ProcessOwnershipFact,
  diagnostic: string,
): ProcessOwnershipValidationFailure => ({
  pid: fact.process.pid,
  reason: "environment-unreadable",
  diagnostic,
  ...(fact.identityAfter.state === "readable"
    ? { identityAfter: fact.identityAfter }
    : {}),
});

const unreadableCandidateFacts = (
  identity: ProcessOwnershipValidationFailure["identityAfter"],
): string => {
  if (identity === undefined) return "";
  const facts = [
    ...(identity.name === undefined
      ? []
      : [`name ${JSON.stringify(identity.name)}`]),
    ...(identity.relation?.state === "observed"
      ? [
          `ppid ${String(identity.relation.parentPid)}`,
          `pgid ${String(identity.relation.processGroupId)}`,
        ]
      : []),
    `identity ${identity.identity}`,
  ];
  return ` (${facts.join(", ")})`;
};

const sanitizedTokenReadFailure = (diagnostic: string | undefined): string => {
  if (diagnostic === "environment_unavailable") return diagnostic;
  if (diagnostic === "platform_binary_environment_withheld") return diagnostic;
  if (diagnostic === "restricted_process_environment_withheld")
    return diagnostic;
  const environmentErrno = /^(EACCES|EPERM|ENOENT|ESRCH):/u.exec(
    diagnostic ?? "",
  );
  if (environmentErrno?.[1] !== undefined)
    return `environment_errno_${environmentErrno[1]}`;
  if (diagnostic === "apple_vector_unavailable") return diagnostic;
  if (diagnostic === "ambiguous_environment_boundary") return diagnostic;
  if (diagnostic === "malformed_procargs") return diagnostic;
  if (
    diagnostic === "malformed_procargs_header" ||
    diagnostic === "malformed_procargs_argument_count" ||
    diagnostic === "malformed_procargs_executable_path" ||
    diagnostic === "malformed_procargs_pointer_size" ||
    diagnostic === "malformed_procargs_path_padding" ||
    diagnostic === "malformed_procargs_arguments" ||
    diagnostic === "malformed_procargs_terminator" ||
    diagnostic === "malformed_procargs_trailing_entries"
  )
    return diagnostic;
  if (diagnostic === "process_identity_changed_during_token_read")
    return diagnostic;
  if (diagnostic === "process_not_in_snapshot") return diagnostic;
  const processTableFailure = /^process_table_failed_(\d+)$/u.exec(
    diagnostic ?? "",
  );
  if (processTableFailure?.[1] !== undefined)
    return `process_table_errno_${processTableFailure[1]}`;
  const sysctlFailure = /^sysctl_failed_(\d+)$/u.exec(diagnostic ?? "");
  if (sysctlFailure?.[1] !== undefined)
    return `sysctl_errno_${sysctlFailure[1]}`;
  if (diagnostic === "reader_failure") return diagnostic;
  if (diagnostic === "duplicate_run_token") return diagnostic;
  if (diagnostic === "invalid_run_token_encoding") return diagnostic;
  return "other_unavailable";
};

const processOwnershipFailures = async (
  members: readonly ProcessTableEntry[],
  ownership: OwnedProcessGroup,
  host: ProcessOwnershipHost,
  expectedIdentities: ReadonlyMap<number, string | null>,
  exitSettlement: ProcessExitSettlementBudget,
): Promise<{
  readonly failures: readonly ProcessOwnershipValidationFailure[];
  readonly validatedMembers: readonly ProcessTableEntry[];
}> => {
  const runId = ownership.runId;
  if (host.processIdentities !== undefined) {
    // Re-read transiently unreadable tokens before signaling, as the sweep
    // does; one exec-time read must not decide this group's cleanup.
    const facts = await settleVanishedTokenFacts(
      await reobserveUnavailableTokenFacts(
        await readProcessOwnershipFacts(members, host, undefined, {
          exitSettlement,
        }),
        host,
        exitSettlement,
        { generation: "first-observed", runId },
      ),
      host,
      exitSettlement,
    );
    const failures: ProcessOwnershipValidationFailure[] = [];
    const validatedMembers: ProcessTableEntry[] = [];
    for (const fact of facts) {
      if (processIdentityHasExited(fact.identityAfter)) continue;
      if (processIdentityIsExiting(fact.identityAfter)) {
        failures.push({
          pid: fact.process.pid,
          reason: "process-identity-unavailable",
          diagnostic:
            "native process exit could not be confirmed before signal",
        });
        continue;
      }
      const relation =
        fact.identityAfter.state === "readable" &&
        fact.identityAfter.relation?.state === "observed"
          ? fact.identityAfter.relation
          : undefined;
      if (
        relation !== undefined &&
        relation.processGroupId !== fact.process.processGroupId
      ) {
        ownership.evidenceOwner?.reconcile([fact], {
          runId,
          listedRows: 1,
          listedPids: new Set([fact.process.pid]),
          leaderPid: ownership.leaderPid,
          processGroupIds: new Set([fact.process.processGroupId]),
          scopeFacts: [fact],
        });
        failures.push({
          pid: fact.process.pid,
          reason: "process-identity-unavailable",
          diagnostic: "process group changed during ownership validation",
        });
        continue;
      }
      if (fact.state !== "same-generation") {
        failures.push({
          pid: fact.process.pid,
          reason: "process-identity-unavailable",
          diagnostic:
            "process identity changed or became unavailable before signal",
        });
        continue;
      }
      const expected = expectedIdentities.get(fact.process.pid);
      if (
        (expected !== undefined &&
          expected !== null &&
          fact.identityAfter.state === "readable" &&
          fact.identityAfter.identity !== expected) ||
        expected === null ||
        relation === undefined
      ) {
        failures.push({
          pid: fact.process.pid,
          reason: "process-identity-unavailable",
          diagnostic:
            "process identity or group membership could not be revalidated before signal",
        });
        continue;
      }
      if (fact.token.state === "unavailable") {
        failures.push(unreadableTokenFailure(fact, fact.token.reason));
      } else if (
        fact.token.runId !== runId &&
        !ownedThroughLaunchGroup(fact, ownership)
      ) {
        failures.push(runTokenFailure(fact.process.pid, fact.token.runId));
      } else {
        validatedMembers.push(fact.process);
      }
    }
    return { failures, validatedMembers };
  }

  return {
    failures: await processRunTokenFailures(members, runId, host),
    validatedMembers: members,
  };
};

const processRunTokenFailures = async (
  members: readonly ProcessTableEntry[],
  runId: string,
  host: ProcessOwnershipHost,
): Promise<readonly ProcessOwnershipValidationFailure[]> => {
  const failures: ProcessOwnershipValidationFailure[] = [];
  for await (const { process: member, observation } of readProcessRunTokens(
    host,
    members,
  )) {
    if (observation.state === "readable") {
      if (observation.runId !== runId)
        failures.push(runTokenFailure(member.pid, observation.runId));
      continue;
    }
    failures.push({
      pid: member.pid,
      reason: "environment-unreadable",
      diagnostic: observation.reason,
    });
  }
  return recheckOwnershipFailures(failures, host);
};

/**
 * Take a fresh liveness snapshot after each ownership-read phase. Only an
 * absent PID resolves an unreadable observation; a readable token mismatch
 * remains a failure. Never reuse this snapshot across identity/token reads.
 */
const recheckOwnershipFailures = async (
  failures: readonly ProcessOwnershipValidationFailure[],
  host: ProcessOwnershipHost,
): Promise<readonly ProcessOwnershipValidationFailure[]> => {
  if (!failures.some(({ reason }) => reason !== "run-token-mismatch"))
    return failures;
  try {
    let processes = await host.listProcesses();
    const isDarwin = (host.platform ?? HOST_PLATFORM.platform) === "darwin";
    const retryableFailurePids = isDarwin
      ? new Set(
          failures
            .filter((failure) => failure.reason !== "run-token-mismatch")
            .map((failure) => failure.pid),
        )
      : undefined;
    for (
      let attempt = 0;
      retryableFailurePids !== undefined &&
      retryableFailurePids.size > 0 &&
      attempt < TOKEN_READ_RETRY_ATTEMPTS &&
      processes.some(
        ({ pid, state }) =>
          retryableFailurePids.has(pid) && state.slice(1).includes("E"),
      );
      attempt += 1
    ) {
      await delay(TOKEN_READ_RETRY_DELAY_MS);
      processes = await host.listProcesses();
    }
    const live = new Set(liveProcesses(processes).map(({ pid }) => pid));
    return failures.filter(
      ({ pid, reason }) => reason === "run-token-mismatch" || live.has(pid),
    );
  } catch (cause: unknown) {
    rethrowProcessInspectionFailure(cause);
    return failures.map((failure) =>
      failure.reason === "run-token-mismatch"
        ? failure
        : {
            ...failure,
            diagnostic: `${failure.diagnostic}; process liveness recheck failed: ${errorMessage(cause)}`,
          },
    );
  }
};

interface TokenOwnedProcessScan {
  readonly owned: readonly ProcessTableEntry[];
  readonly failures: readonly ProcessOwnershipValidationFailure[];
  readonly unverified: readonly OwnershipSweepUnverifiedProcess[];
  readonly identities: ReadonlyMap<number, string | null>;
}

interface UnreadableTokenCandidate {
  readonly process: ProcessTableEntry;
  readonly diagnostic: string;
}

const PLATFORM_BINARY_ENVIRONMENT_WITHHELD =
  "platform_binary_environment_withheld";
const RESTRICTED_PROCESS_ENVIRONMENT_WITHHELD =
  "restricted_process_environment_withheld";

const currentProcessUid = (): number | undefined =>
  typeof process.getuid === "function" ? process.getuid() : undefined;

const environmentWithheldFromInspection = (
  diagnostic: string,
  observedUid: number | undefined,
  restriction?: LinuxEnvironmentRestriction,
): boolean => {
  if (restriction === "user-namespace")
    return /^(?:environment_errno_)?(?:EACCES|EPERM)(?::|\b)/u.test(diagnostic);
  if (restriction !== undefined) return true;
  const uid = currentProcessUid();
  if (uid !== undefined && observedUid !== undefined && observedUid !== uid)
    return true;
  return (
    diagnostic === PLATFORM_BINARY_ENVIRONMENT_WITHHELD ||
    diagnostic === RESTRICTED_PROCESS_ENVIRONMENT_WITHHELD
  );
};

const scanTokenOwnedProcesses = async (
  processes: readonly ProcessTableEntry[],
  runId: string,
  host: ProcessOwnershipHost,
  captureBaseline: ProcessOwnershipBaseline | undefined,
  relation: OwnershipSweepRelation | undefined,
  exitSettlement: ProcessExitSettlementBudget,
  initialIdentities?: ReadonlyMap<number, ProcessIdentityObservation>,
): Promise<TokenOwnedProcessScan> => {
  if (host.processIdentities !== undefined)
    return scanWithOwnershipEvidence(
      processes,
      runId,
      host,
      captureBaseline,
      relation,
      exitSettlement,
      initialIdentities,
    );

  const candidates = processes;
  const failures: ProcessOwnershipValidationFailure[] = [];
  const owned: ProcessTableEntry[] = [];
  const ownedIdentities = new Map<number, string | null>();
  const recordOwned = (process: ProcessTableEntry): void => {
    owned.push(process);
    ownedIdentities.set(process.pid, null);
  };
  const unreadable: UnreadableTokenCandidate[] = [];
  for await (const { process, observation } of readProcessRunTokens(
    host,
    candidates,
  )) {
    if (observation.state === "readable") {
      if (observation.runId === runId) recordOwned(process);
    } else unreadable.push({ process, diagnostic: observation.reason });
  }
  const remaining = await settleUnreadableTokenCandidates(
    unreadable,
    runId,
    host,
    recordOwned,
  );
  const relatedPids = new Set<number>();
  const relatedGroupIds = new Set<number>();
  if (relation !== undefined) {
    relatedPids.add(relation.leaderPid);
    for (const descendant of descendantsOf([relation.leaderPid], processes))
      relatedPids.add(descendant.pid);
    relatedGroupIds.add(relation.processGroupId);
    for (const processGroupId of relation.sampledProcessGroupIds ?? [])
      if (Number.isSafeInteger(processGroupId) && processGroupId > 0)
        relatedGroupIds.add(processGroupId);
    for (const process of owned) relatedGroupIds.add(process.processGroupId);
  }
  const unverified: OwnershipSweepUnverifiedProcess[] = [];
  const strict: UnreadableTokenCandidate[] = [];
  const withheld: UnreadableTokenCandidate[] = [];
  for (const candidate of remaining) {
    const isRelated =
      relation === undefined ||
      relatedPids.has(candidate.process.pid) ||
      relatedGroupIds.has(candidate.process.processGroupId);
    if (
      !isRelated &&
      environmentWithheldFromInspection(
        candidate.diagnostic,
        candidate.process.uid,
      )
    ) {
      withheld.push(candidate);
      continue;
    }
    strict.push(candidate);
  }
  let finalLive: ReadonlySet<number> | undefined;
  try {
    finalLive = new Set(
      liveProcesses(await host.listProcesses()).map(({ pid }) => pid),
    );
  } catch (cause: unknown) {
    rethrowProcessInspectionFailure(cause);
    finalLive = undefined;
  }
  for (const candidate of strict) {
    if (finalLive !== undefined && !finalLive.has(candidate.process.pid))
      continue;
    failures.push({
      pid: candidate.process.pid,
      reason: "environment-unreadable",
      diagnostic: candidate.diagnostic,
    });
  }
  for (const candidate of withheld) {
    if (finalLive !== undefined && !finalLive.has(candidate.process.pid))
      continue;
    unverified.push({
      pid: candidate.process.pid,
      diagnostic: candidate.diagnostic,
    });
  }
  return { owned, failures, unverified, identities: ownedIdentities };
};

const scanWithOwnershipEvidence = async (
  listedProcesses: readonly ProcessTableEntry[],
  runId: string,
  host: ProcessOwnershipHost,
  captureBaseline: ProcessOwnershipBaseline | undefined,
  relation: OwnershipSweepRelation | undefined,
  exitSettlement: ProcessExitSettlementBudget,
  initialIdentities?: ReadonlyMap<number, ProcessIdentityObservation>,
): Promise<TokenOwnedProcessScan> => {
  const evidenceOwner =
    relation === undefined
      ? new ProcessOwnershipEvidenceOwner()
      : relation.evidenceOwner;
  if (evidenceOwner === undefined)
    return {
      owned: [],
      failures: [
        {
          pid: relation?.leaderPid ?? -1,
          reason: "process-identity-unavailable",
          diagnostic:
            "persistent process ownership evidence owner is required for scoped token scan",
        },
      ],
      unverified: [],
      identities: new Map(),
    };
  const observationRows = evidenceOwner.rowsForObservation(listedProcesses);
  const listedPids = new Set(listedProcesses.map(({ pid }) => pid));
  const baseline = new Map(
    (captureBaseline ?? []).map(({ pid, identity }) => [pid, identity]),
  );
  const retainedPids = new Set(evidenceOwner.candidates.map(({ pid }) => pid));
  let firstIdentities: ReadonlyMap<number, ProcessIdentityObservation>;
  if (initialIdentities !== undefined && initialIdentities.size > 0) {
    const missingRows = observationRows.filter(
      ({ pid }) => !initialIdentities.has(pid),
    );
    if (missingRows.length === 0) {
      firstIdentities = initialIdentities;
    } else {
      const fetched = await readNativeProcessIdentityMap(missingRows, host);
      const merged = new Map(initialIdentities);
      for (const [pid, observation] of fetched) merged.set(pid, observation);
      firstIdentities = merged;
    }
  } else {
    firstIdentities = await readNativeProcessIdentityMap(observationRows, host);
  }
  const candidates = observationRows.filter((process) => {
    if (retainedPids.has(process.pid)) return true;
    if (!baseline.has(process.pid)) return true;
    const before = baseline.get(process.pid);
    const now = firstIdentities.get(process.pid);
    if (before === null || now?.state !== "readable") {
      return true;
    }
    return now.identity !== before;
  });

  const initialFacts = await readProcessOwnershipFacts(
    candidates,
    host,
    undefined,
    {
      identityBefore: firstIdentities,
      exitSettlement,
    },
  );
  const facts = await settleVanishedTokenFacts(
    await reobserveUnavailableTokenFacts(initialFacts, host, exitSettlement, {
      generation: "current",
    }),
    host,
    exitSettlement,
  );

  const processGroupIds = new Set<number>([
    ...(relation === undefined ? [] : [relation.processGroupId]),
    ...(relation?.sampledProcessGroupIds ?? []),
  ]);
  const retained = evidenceOwner.reconcile(facts, {
    runId,
    listedRows: listedProcesses.length,
    listedPids,
    leaderPid: relation?.leaderPid ?? -1,
    processGroupIds,
    scopeFacts: initialFacts,
  });
  const factsByPid = new Map(facts.map((fact) => [fact.process.pid, fact]));
  const retainedByPid = new Map(
    retained.map((candidate) => [candidate.pid, candidate]),
  );
  const failures = new Map<number, ProcessOwnershipValidationFailure>();
  const unverified: OwnershipSweepUnverifiedProcess[] = [];
  const owned: ProcessTableEntry[] = [];
  const identities = new Map<number, string | null>();

  for (const fact of facts) {
    if (processIdentityHasExited(fact.identityAfter)) continue;
    if (fact.state === "replaced")
      mergeProcessOwnershipFailure(failures, {
        pid: fact.process.pid,
        reason: "process-identity-unavailable",
        diagnostic: "process identity changed during token validation",
      });
    else if (fact.state === "unavailable")
      mergeProcessOwnershipFailure(failures, {
        pid: fact.process.pid,
        reason: "process-identity-unavailable",
        diagnostic: "process identity was unavailable during token validation",
      });

    const retainedCandidate = retainedByPid.get(fact.process.pid);
    if (
      fact.state === "same-generation" &&
      fact.token.state === "readable" &&
      fact.token.runId !== runId &&
      retainedCandidate !== undefined &&
      !ownedThroughLaunchGroup(fact, relation)
    )
      mergeProcessOwnershipFailure(
        failures,
        retainedCandidate.applicability === "identity-unresolved"
          ? { pid: fact.process.pid, reason: "process-identity-unavailable" }
          : runTokenFailure(fact.process.pid, fact.token.runId),
      );
    if (fact.token.state !== "unavailable") continue;
    const relationBefore =
      fact.identityBefore.state === "readable"
        ? fact.identityBefore.relation
        : undefined;
    const relationAfter =
      fact.identityAfter.state === "readable"
        ? fact.identityAfter.relation
        : undefined;
    const knownUnrelated =
      relation !== undefined &&
      retainedCandidate === undefined &&
      fact.state === "same-generation" &&
      relationBefore?.state === "observed" &&
      relationAfter?.state === "observed" &&
      relationBefore.parentPid === relationAfter.parentPid &&
      relationBefore.processGroupId === relationAfter.processGroupId;
    const observed =
      fact.state === "same-generation" &&
      fact.identityAfter.state === "readable"
        ? fact.identityAfter
        : undefined;
    if (
      knownUnrelated &&
      (observed?.kernelThread === true ||
        environmentWithheldFromInspection(
          fact.token.reason,
          observed?.effectiveUid,
          observed?.environmentRestriction,
        ))
    ) {
      unverified.push({
        pid: fact.process.pid,
        diagnostic: fact.token.reason,
      });
      continue;
    }
    if (
      fact.state === "same-generation" ||
      (retainedCandidate?.applicability === "related-ownership-unresolved" &&
        fact.identityAfter.state === "readable" &&
        fact.identityAfter.identity === retainedCandidate.identity)
    )
      mergeProcessOwnershipFailure(
        failures,
        unreadableTokenFailure(fact, fact.token.reason),
      );
  }

  for (const candidate of retained) {
    const fact = factsByPid.get(candidate.pid);
    if (fact?.state !== "same-generation") {
      if (
        fact?.identityAfter.state !== "absent" &&
        !failures.has(candidate.pid)
      )
        failures.set(candidate.pid, {
          pid: candidate.pid,
          reason: "process-identity-unavailable",
          diagnostic: "retained candidate identity is not currently verified",
        });
      continue;
    }
    const identity = fact.identityAfter;
    if (
      identity.state !== "readable" ||
      candidate.identity === undefined ||
      identity.identity !== candidate.identity
    )
      continue;
    if (
      (candidate.applicability !== "token-verified" ||
        fact.token.state !== "readable" ||
        fact.token.runId !== runId) &&
      !ownedThroughLaunchGroup(fact, relation)
    )
      continue;
    if (identity.relation?.state !== "observed") {
      mergeProcessOwnershipFailure(failures, {
        pid: candidate.pid,
        reason: "process-identity-unavailable",
        diagnostic: "native process membership was unavailable",
      });
      continue;
    }
    owned.push({
      ...fact.process,
      parentPid: identity.relation.parentPid,
      processGroupId: identity.relation.processGroupId,
    });
    identities.set(candidate.pid, candidate.identity);
  }

  return { owned, failures: [...failures.values()], unverified, identities };
};

const settleUnreadableTokenCandidates = async (
  pending: readonly UnreadableTokenCandidate[],
  runId: string,
  host: ProcessOwnershipHost,
  recordOwned: (process: ProcessTableEntry) => void,
): Promise<readonly UnreadableTokenCandidate[]> => {
  let remaining = pending;
  for (
    let attempt = 0;
    attempt < TOKEN_READ_RETRY_ATTEMPTS && remaining.length > 0;
    attempt += 1
  ) {
    await delay(TOKEN_READ_RETRY_DELAY_MS);
    let live: ReadonlySet<number> | undefined;
    try {
      live = new Set(
        liveProcesses(await host.listProcesses()).map(({ pid }) => pid),
      );
    } catch (cause: unknown) {
      rethrowProcessInspectionFailure(cause);
      live = undefined;
    }
    const stillUnreadable: UnreadableTokenCandidate[] = [];
    const candidates = remaining
      .map(({ process }) => process)
      .filter(({ pid }) => live === undefined || live.has(pid));
    for await (const { process, observation } of readProcessRunTokens(
      host,
      candidates,
    )) {
      if (observation.state === "readable") {
        if (observation.runId === runId) recordOwned(process);
        continue;
      }
      stillUnreadable.push({
        process,
        diagnostic: observation.reason,
      });
    }
    remaining = stillUnreadable;
  }
  return remaining;
};
