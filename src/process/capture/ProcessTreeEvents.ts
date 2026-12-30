import type { ProcessScenario } from "../../domain/process/processScenario.js";
import {
  PROCESS_TREE_EVENT_KINDS,
  PROCESS_TREE_ROOT,
  processTreeCompleteness,
  type ProcessTreeEvent,
  type ProcessTreeGap,
  type ProcessTreeObservation,
  type RelatedProcess,
} from "../../domain/process/processTreeEvents.js";
import {
  createProcessTextNormalizer,
  normalizeProcessElapsedTime,
} from "./ProcessNormalization.js";

export interface ProcessTreeRecord {
  readonly kind: "f" | "x" | "e" | "m";
  readonly time_ns: bigint;
  readonly pid: number;
  readonly parent_pid: number;
  readonly tid: number;
  readonly name: string;
}

export interface ProcessTreeRecording {
  readonly records: readonly ProcessTreeRecord[];
  readonly end_ns: bigint;
  readonly lost_records: number;
  readonly omitted_records: number;
  readonly cpu_set_stable: boolean;
}

interface Instance {
  readonly id: number;
  readonly creator: RelatedProcess;
  readonly threads: Set<number>;
  imageUnmapped: boolean;
  exitParentPid?: number;
  observationEnded?: boolean;
}

type EventFacts =
  | {
      readonly kind: "spawn";
      readonly creator: RelatedProcess;
      readonly pid: number;
    }
  | { readonly kind: "exec"; readonly image: string }
  | {
      readonly kind: "exit";
      readonly parent: RelatedProcess;
      readonly compareParentEndpoints: boolean;
    };

export const projectProcessTreeRecording = (
  recording: ProcessTreeRecording,
  options: {
    readonly rootPid: number;
    readonly startedNs: bigint;
    readonly scenario: ProcessScenario;
    readonly interrupted: boolean;
  },
): {
  readonly observation: ProcessTreeObservation;
  readonly pids: readonly number[];
} => {
  const { rootPid, scenario } = options;
  const gaps = new Set<ProcessTreeGap>();
  const facts: (EventFacts & { process: number; time: bigint })[] = [];
  const root: Instance = {
    id: PROCESS_TREE_ROOT,
    creator: "external",
    threads: new Set([rootPid]),
    imageUnmapped: false,
  };
  const instances = [root];
  const byPid = new Map<number, Instance>([[rootPid, root]]);
  const reportedPids = new Set([rootPid]);
  let start: bigint | undefined;
  let unresolvedParentEndpoints = false;

  const instanceFor = (pid: number, creator?: RelatedProcess): Instance => {
    const known = byPid.get(pid);
    if (creator === undefined && known !== undefined) return known;
    if (creator === undefined || known !== undefined)
      gaps.add("missing_history");
    const instance: Instance = {
      id: instances.length + 1,
      creator: creator ?? "unknown",
      threads: new Set([pid]),
      imageUnmapped: false,
    };
    instances.push(instance);
    byPid.set(pid, instance);
    return instance;
  };

  const exited = (instance: Instance, record: ProcessTreeRecord): void => {
    const parent = byPid.get(record.parent_pid)?.id ?? "external";
    instance.exitParentPid = record.parent_pid;
    byPid.delete(record.pid);
    if (instance === root) return;
    const { creator } = instance;
    const former =
      typeof creator === "number" ? instances[creator - 1] : undefined;
    let compareParentEndpoints = false;
    if (former?.exitParentPid !== undefined && parent !== former.id) {
      if (record.parent_pid === former.exitParentPid)
        unresolvedParentEndpoints = true;
      else compareParentEndpoints = true;
    }
    facts.push({
      kind: "exit",
      process: instance.id,
      time: record.time_ns,
      parent,
      compareParentEndpoints,
    });
  };

  for (const record of recording.records) {
    if (record.kind === "f" || start !== undefined)
      reportedPids.add(record.pid);
    if (start === undefined) {
      if (record.kind !== "e" || record.pid !== rootPid) continue;
      start = record.time_ns;
      root.imageUnmapped = true;
      continue;
    }
    if (record.kind === "f") {
      if (record.pid === record.parent_pid) {
        instanceFor(record.pid).threads.add(record.tid);
        continue;
      }
      const creator = instanceFor(record.parent_pid);
      const child = instanceFor(record.pid, creator.id);
      facts.push({
        kind: "spawn",
        process: child.id,
        time: record.time_ns,
        creator: creator.id,
        pid: record.pid,
      });
      continue;
    }
    const instance = instanceFor(record.pid);
    if (record.kind === "m") instance.imageUnmapped = false;
    else if (record.kind === "e") {
      instance.threads.clear();
      instance.threads.add(record.pid);
      instance.imageUnmapped = true;
      facts.push({
        kind: "exec",
        process: instance.id,
        time: record.time_ns,
        image: record.name,
      });
    } else {
      if (instance.imageUnmapped) {
        gaps.add("privileged_exec");
        instance.observationEnded = true;
        byPid.delete(record.pid);
        continue;
      }
      instance.threads.delete(record.tid);
      if (instance.threads.size === 0) exited(instance, record);
    }
  }

  if (start === undefined) gaps.add("target_start_unobserved");
  if (recording.lost_records > 0) gaps.add("records_lost");
  if (recording.omitted_records > 0) gaps.add("record_limit");
  if (!recording.cpu_set_stable) gaps.add("cpu_set_changed");
  if (options.interrupted) gaps.add("capture_interrupted");
  for (const { creator, exitParentPid, observationEnded } of instances)
    if (
      exitParentPid === undefined &&
      observationEnded !== true &&
      typeof creator === "number" &&
      instances[creator - 1]?.exitParentPid !== undefined
    )
      unresolvedParentEndpoints = true;

  const milliseconds = (time: bigint): number =>
    normalizeProcessElapsedTime(
      Math.max(0, Number((time - options.startedNs) / 1_000_000n)),
      scenario.normalization.time_bucket_ms,
    );
  const pids = [...reportedPids];
  const imageName = createProcessTextNormalizer(scenario, undefined, pids);
  const observed = new Set([PROCESS_TREE_ROOT]);
  const creators = new Map<number, RelatedProcess>();
  const observedRelation = (relative: RelatedProcess): RelatedProcess => {
    if (typeof relative !== "number" || observed.has(relative)) return relative;
    gaps.add("missing_history");
    return "unknown";
  };
  const events = facts.map((fact, sequence): ProcessTreeEvent => {
    observed.add(fact.process);
    const common = {
      sequence,
      at_ms: milliseconds(fact.time),
      process: fact.process,
    };
    switch (fact.kind) {
      case "spawn": {
        const creator = observedRelation(fact.creator);
        unresolvedParentEndpoints ||= creator === "unknown";
        creators.set(fact.process, creator);
        return {
          ...common,
          kind: "spawn",
          basis: "reported",
          creator,
          ...(scenario.normalization.pids ? {} : { pid: fact.pid }),
        };
      }
      case "exec":
        return {
          ...common,
          kind: "exec",
          basis: "reported",
          image: imageName(fact.image),
        };
      case "exit": {
        const parent = observedRelation(fact.parent);
        const creator = creators.get(fact.process);
        const difference =
          fact.compareParentEndpoints &&
          typeof creator === "number" &&
          parent !== "unknown" &&
          creator !== parent
            ? { basis: "derived" as const, creator }
            : undefined;
        unresolvedParentEndpoints ||=
          parent === "unknown" ||
          (fact.compareParentEndpoints && difference === undefined);
        return {
          ...common,
          kind: "exit",
          basis: "reported",
          parent,
          ...(difference === undefined
            ? {}
            : { parent_endpoint_difference: difference }),
        };
      }
    }
  });
  const orderedGaps = [...gaps].sort();
  return {
    pids,
    observation: {
      coverage: {
        state: "observed",
        source: "linux_perf_task_events",
        completeness: processTreeCompleteness(orderedGaps),
        observed_kinds: [...PROCESS_TREE_EVENT_KINDS],
        parent_history: {
          scope: "endpoints_only",
          unresolved_endpoints: unresolvedParentEndpoints,
        },
        start_ms: milliseconds(start ?? recording.end_ns),
        end_ms: milliseconds(recording.end_ns),
        lost_records: recording.lost_records,
        omitted_records: recording.omitted_records,
        gaps: orderedGaps,
      },
      events,
    },
  };
};
