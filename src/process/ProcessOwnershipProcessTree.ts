import { appendToMapList } from "../domain/appendToMapList.js";
import type { ProcessTableEntry } from "./ProcessOwnership.js";

export const liveProcesses = (
  members: readonly ProcessTableEntry[],
): readonly ProcessTableEntry[] =>
  members.filter(({ state }) => !state.startsWith("Z"));

export const descendantsOf = (
  rootPids: readonly number[],
  processes: readonly ProcessTableEntry[],
): ProcessTableEntry[] => {
  const childrenByParent = new Map<number, ProcessTableEntry[]>();
  for (const process of processes)
    appendToMapList(childrenByParent, process.parentPid, process);
  const descendants: ProcessTableEntry[] = [];
  const pending = rootPids.flatMap((pid) => childrenByParent.get(pid) ?? []);
  const visited = new Set<number>(rootPids);
  for (const process of pending) {
    if (visited.has(process.pid)) continue;
    visited.add(process.pid);
    descendants.push(process);
    for (const child of childrenByParent.get(process.pid) ?? [])
      pending.push(child);
  }
  return descendants;
};

export const selectCapturedProcessGroupIds = (
  rootPid: number,
  samples: readonly {
    readonly pid: number;
    readonly process_group_id: number | null;
  }[],
): readonly number[] => {
  const processGroupIds = new Set<number>([rootPid]);
  for (const sample of samples) {
    if (sample.pid === sample.process_group_id) processGroupIds.add(sample.pid);
  }
  return [...processGroupIds];
};
