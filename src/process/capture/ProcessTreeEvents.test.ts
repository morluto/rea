import { expect, it } from "vitest";

import { processScenarioSchema } from "../../domain/process/processScenario.js";
import {
  comparableProcessTreeHistories,
  processTreeIssue,
} from "../../domain/process/processTreeEvents.js";
import {
  projectProcessTreeRecording,
  type ProcessTreeRecord,
  type ProcessTreeRecording,
} from "./ProcessTreeEvents.js";

const ROOT = 100;
const HOST = 90;
const INIT = 1;
type Step = readonly [
  kind: ProcessTreeRecord["kind"],
  pid: number,
  parent?: number,
  tid?: number,
  name?: string,
];

const observe = (
  steps: readonly Step[],
  recording: Partial<ProcessTreeRecording> = {},
  options: { readonly interrupted?: boolean; readonly pids?: boolean } = {},
) => {
  const { observation: tree, pids } = projectProcessTreeRecording(
    {
      records: steps.map(
        ([kind, pid, parent = 0, tid = pid, name = ""], at) => ({
          kind,
          time_ns: BigInt(at + 1) * 1_000_000n,
          pid,
          parent_pid: parent,
          tid,
          name,
        }),
      ),
      end_ns: BigInt(steps.length + 1) * 1_000_000n,
      lost_records: 0,
      omitted_records: 0,
      cpu_set_stable: true,
      ...recording,
    },
    {
      rootPid: ROOT,
      startedNs: 0n,
      scenario: processScenarioSchema.parse({
        executable: "/fixture",
        normalization: { pids: options.pids ?? true, time_bucket_ms: 1 },
      }),
      interrupted: options.interrupted ?? false,
    },
  );
  expect(processTreeIssue(tree, options.pids ?? true)).toBeUndefined();
  if (tree.coverage.state !== "observed") throw new Error("Expected coverage");
  return {
    coverage: tree.coverage,
    events: tree.events.map(
      ({ kind, process }) => `${kind}:${String(process)}`,
    ),
    tree,
    pids,
  };
};
const started = [
  ["e", ROOT, 0, ROOT, "fixture"],
  ["m", ROOT],
] as const satisfies readonly Step[];

it("starts at the target exec and reports no events for a childless target", () => {
  const observed = observe([...started, ["x", ROOT, HOST]]);
  expect(observed.events).toEqual([]);
  expect(observed.coverage).toMatchObject({
    completeness: "complete",
    start_ms: 1,
    gaps: [],
  });
});

it("gives a reused PID a new process instance", () => {
  const observed = observe([
    ...started,
    ["f", 101, ROOT],
    ["x", 101, ROOT],
    ["f", 101, ROOT],
    ["x", 101, ROOT],
  ]);
  expect(observed.events).toEqual(["spawn:2", "exit:2", "spawn:3", "exit:3"]);
  expect(observed.coverage.completeness).toBe("complete");
});

it("retains a child's events when its ancestor's spawn record was lost", () => {
  const { tree, coverage } = observe(
    [...started, ["f", 102, 101], ["x", 102, 101], ["x", 101, ROOT]],
    { lost_records: 1 },
  );
  expect(coverage).toMatchObject({
    completeness: "partial",
    gaps: ["missing_history", "records_lost"],
  });
  expect(tree.events).toMatchObject([
    { kind: "spawn", process: 3, creator: "unknown" },
    { kind: "exit", process: 3, parent: "unknown" },
    { kind: "exit", process: 2, parent: 1 },
  ]);
});

it("keeps threads out of the process tree and exits with the last thread", () => {
  const observed = observe([
    ...started,
    ["f", 101, ROOT],
    ["f", 101, 101, 102],
    ["x", 101, ROOT, 101],
    ["f", 103, 101],
    ["x", 103, 101],
    ["x", 101, ROOT, 102],
  ]);
  expect(observed.events).toEqual(["spawn:2", "spawn:3", "exit:3", "exit:2"]);
});

it("keeps one instance when a secondary thread replaces the image", () => {
  const observed = observe([
    ...started,
    ["f", 101, ROOT],
    ["f", 101, 101, 102],
    ["x", 101, ROOT, 101],
    ["e", 101, 0, 101, "next"],
    ["m", 101],
    ["x", 101, ROOT, 101],
  ]);
  expect(observed.events).toEqual(["spawn:2", "exec:2", "exit:2"]);
});

it("derives a parent change only from both observed parents", () => {
  const { tree } = observe([
    ...started,
    ["f", 101, ROOT],
    ["f", 102, 101],
    ["x", 101, ROOT],
    ["x", 102, INIT],
    ["x", ROOT, HOST],
  ]);
  expect(tree.events.slice(-2)).toEqual([
    {
      sequence: 3,
      at_ms: 6,
      process: 3,
      kind: "reparent",
      basis: "derived",
      from: 2,
      to: "external",
      not_before_ms: 5,
    },
    {
      sequence: 4,
      at_ms: 6,
      process: 3,
      kind: "exit",
      basis: "reported",
      parent: "external",
    },
  ]);
});

it.each([
  ["a child created for its creator's parent", ["x", 102, ROOT]],
  ["an orphan that is still running", undefined],
] as const)("leaves the parent unresolved for %s", (_name, last) => {
  const observed = observe([
    ...started,
    ["f", 101, ROOT],
    ["f", 102, 101],
    ["x", 101, ROOT],
    ...(last === undefined ? [] : [last]),
  ]);
  expect(observed.events).not.toContain("reparent:3");
  expect(observed.coverage).toMatchObject({
    completeness: "partial",
    gaps: ["parent_unresolved"],
  });
});

it("reports an exec that ended observation instead of an exit", () => {
  const observed = observe([
    ...started,
    ["f", 101, ROOT],
    ["e", 101, 0, 101, "sudo"],
    ["x", 101, ROOT],
  ]);
  expect(observed.events).toEqual(["spawn:2", "exec:2"]);
  expect(observed.coverage.gaps).toEqual(["privileged_exec"]);
});

it("keeps later facts when a spawn record is missing", () => {
  const observed = observe([...started, ["x", 101, ROOT]], { lost_records: 1 });
  expect(observed.events).toEqual(["exit:2"]);
  expect(observed.coverage).toMatchObject({
    completeness: "partial",
    lost_records: 1,
    gaps: ["missing_history", "records_lost"],
  });
});

it.each([
  ["records_lost", { lost_records: 1 }, {}],
  ["record_limit", { omitted_records: 1 }, {}],
  ["cpu_set_changed", { cpu_set_stable: false }, {}],
  ["capture_interrupted", {}, { interrupted: true }],
] as const)("never calls %s complete", (gap, recording, options) => {
  const observed = observe([...started, ["x", ROOT, HOST]], recording, options);
  expect(observed.coverage).toMatchObject({
    completeness: "partial",
    gaps: [gap],
  });
});

it("does not mistake the launcher for the target when exec never happens", () => {
  const observed = observe([["x", ROOT, HOST]]);
  expect(observed.events).toEqual([]);
  expect(observed.coverage.gaps).toEqual(["target_start_unobserved"]);
});

it("compares lineage rather than PIDs, timing or interleaving", () => {
  const first = observe([
    ...started,
    ["f", 101, ROOT],
    ["f", 102, ROOT],
    ["x", 101, ROOT],
    ["x", 102, ROOT],
  ]);
  const second = observe([
    ...started,
    ["m", ROOT],
    ["f", 7_001, ROOT],
    ["f", 6_002, ROOT],
    ["x", 6_002, ROOT],
    ["x", 7_001, ROOT],
  ]);
  expect(comparableProcessTreeHistories(second.tree)).toEqual(
    comparableProcessTreeHistories(first.tree),
  );
});

it("discloses raw child PIDs only when the caller keeps PIDs", () => {
  const steps = [...started, ["f", 101, ROOT], ["x", 101, ROOT]] as const;
  expect(observe(steps, {}, { pids: false }).tree.events[0]).toMatchObject({
    pid: 101,
  });
  expect(JSON.stringify(observe(steps).tree)).not.toContain("101");
});

it.each([211, 322])(
  "normalizes the observed child PID %i in its exec image",
  (pid) => {
    const image = `worker-${pid}-2110`;
    const steps = [
      ...started,
      ["f", pid, ROOT],
      ["e", pid, 0, pid, image],
      ["m", pid],
      ["x", pid, ROOT],
    ] as const;
    expect(observe(steps).tree.events[1]).toMatchObject({
      kind: "exec",
      image: "worker-<pid>-2110",
    });
    expect(observe(steps).pids).toEqual([ROOT, pid]);
    expect(observe(steps, {}, { pids: false }).tree.events[1]).toMatchObject({
      kind: "exec",
      image,
    });
  },
);
