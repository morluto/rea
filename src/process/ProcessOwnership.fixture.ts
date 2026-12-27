import { expect, vi } from "vitest";
import type {
  ProcessOwnershipHost,
  ProcessTableEntry,
} from "./ProcessOwnership.js";
import { ProcessOwnershipEvidenceOwner } from "./ProcessOwnershipEvidence.js";

export const verifiedLineage = (
  descendants: readonly {
    readonly pid: number;
    readonly parentPid: number;
    readonly processGroupId: number;
  }[],
) => ({
  status: "verified",
  observedAt: expect.any(String),
  lineage: {
    runId: "run-token",
    launcherPid: 100,
    launcherParentPid: 1,
    processGroupId: 100,
    descendants,
  },
});

export const createOwnership = () => ({
  runId: "run-token",
  leaderPid: 100,
  processGroupId: 100,
  evidenceOwner: new ProcessOwnershipEvidenceOwner(),
});

export const host = (
  environments: Readonly<Record<number, Readonly<Record<string, string>>>>,
): {
  readonly adapter: ProcessOwnershipHost;
  readonly signalGroup: ReturnType<typeof vi.fn>;
} => {
  const livePids = new Set(Object.keys(environments).map(Number));
  const signalGroup = vi.fn((processGroupId: number) => {
    if (processGroupId === 100) livePids.clear();
  });
  return {
    adapter: {
      listProcesses: () =>
        Promise.resolve(
          [...livePids].map((pid) => ({
            pid,
            parentPid: pid === 100 ? 1 : 100,
            processGroupId: 100,
            state: "S",
            command: "fixture",
          })),
        ),
      environment: (pid) => Promise.resolve(environments[pid] ?? {}),
      signalGroup,
    },
    signalGroup,
  };
};

export const byPid = <Entry extends { readonly pid: number }, Observation>(
  entries: readonly Entry[],
  observe: (entry: Entry) => Observation,
): Map<number, Observation> =>
  new Map(entries.map((entry) => [entry.pid, observe(entry)]));

export const processRow = (
  pid: number,
  parentPid = 1,
  processGroupId = pid,
  command = `pid-${String(pid)}`,
): ProcessTableEntry => ({
  pid,
  parentPid,
  processGroupId,
  state: "S",
  command,
});

export const tableHost = (
  tables: readonly (readonly ProcessTableEntry[])[],
  tokenAt: (pid: number, read: number) => string | undefined | Error = () =>
    "run-token",
) => {
  let snapshot = 0;
  const reads = new Map<number, number>();
  const signalGroup = vi.fn<ProcessOwnershipHost["signalGroup"]>();
  const adapter: ProcessOwnershipHost = {
    listProcesses: () => {
      const table = tables[Math.min(snapshot, tables.length - 1)];
      snapshot += 1;
      return Promise.resolve(table ?? []);
    },
    environment: (pid) => {
      const read = (reads.get(pid) ?? 0) + 1;
      reads.set(pid, read);
      const token = tokenAt(pid, read);
      if (token instanceof Error) return Promise.reject(token);
      return Promise.resolve(
        token === undefined ? {} : { REA_PROCESS_RUN_ID: token },
      );
    },
    signalGroup,
  };
  return { adapter, reads, signalGroup };
};
