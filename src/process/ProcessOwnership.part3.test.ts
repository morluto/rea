import { describe, expect, it } from "vitest";
import type { ProcessTableEntry } from "./ProcessOwnership.js";
import { observeOwnedProcessLineage } from "./ProcessOwnershipObservation.js";
import {
  processRow as row,
  tableHost,
  verifiedLineage,
} from "./ProcessOwnership.fixture.js";

const ownership = { runId: "run-token", leaderPid: 100, processGroupId: 100 };
const launcher = row(100);
const exited = new Error("process exited during environment read");

const observeTables = async (
  tables: readonly (readonly ProcessTableEntry[])[],
  tokenAt?: (pid: number, read: number) => string | undefined | Error,
  processOwnership: Parameters<
    typeof observeOwnedProcessLineage
  >[0] = ownership,
) => {
  const { adapter, reads } = tableHost(tables, tokenAt);
  return {
    observation: await observeOwnedProcessLineage(processOwnership, adapter),
    reads,
  };
};
const exitedPids =
  (...pids: number[]) =>
  (pid: number) =>
    pids.includes(pid) ? exited : "run-token";
const unverifiedToken = (pid: number) => ({
  status: "unavailable",
  reason: expect.stringMatching(
    new RegExp(`REA_PROCESS_RUN_ID.*PID ${String(pid)}.*unverified`, "iu"),
  ),
});

describe("owned process lineage", () => {
  it("sorts verified descendants by PID across process-group boundaries", async () => {
    const { observation } = await observeTables(
      [
        [
          row(105, 100, 100),
          row(103, 999, 100),
          row(102, 101),
          launcher,
          row(104, 100, 100),
          row(101, 100),
        ],
      ],
      (pid) => (pid === 103 ? "unrelated-run" : "run-token"),
    );
    expect(observation).toEqual(
      verifiedLineage([
        { pid: 101, parentPid: 100, processGroupId: 101 },
        { pid: 102, parentPid: 101, processGroupId: 102 },
        { pid: 104, parentPid: 100, processGroupId: 100 },
        { pid: 105, parentPid: 100, processGroupId: 100 },
      ]),
    );
  });

  it.each([
    ["a single snapshot", [[launcher], []], [100]],
    [
      "a later refresh",
      [[launcher, row(102, 100), row(101, 100)], [row(102, 100)]],
      [101],
    ],
  ] as const)(
    "does not publish lineage when the launcher is gone after %s",
    async (_case, tables, gone) => {
      const { observation } = await observeTables(tables, exitedPids(...gone));
      expect(observation).toMatchObject({
        status: "unavailable",
        reason: "owned launcher exited during lineage validation",
      });
    },
  );

  it.each([
    [
      "process group",
      row(100, 1, 999, "root"),
      { ...ownership, expectedCommand: "root" },
      "owned launcher process-group identity did not match",
    ],
    [
      "command",
      row(100, 1, 100, "replacement"),
      { ...ownership, expectedCommand: "root" },
      "owned launcher command identity did not match (observed=replacement; expected=root)",
    ],
    [
      "parent",
      row(100, 7, 100, "root"),
      { ...ownership, expectedParentPid: 1, expectedCommand: "root" },
      "owned launcher parent identity did not match",
    ],
  ] as const)(
    "rejects a same-token launcher whose %s changed",
    async (_identity, currentLauncher, processOwnership, reason) => {
      const { observation } = await observeTables(
        [
          [row(100, 1, 100, "root"), row(102, 100), row(101, 100)],
          [currentLauncher, row(102, 100)],
        ],
        exitedPids(101),
        processOwnership,
      );
      expect(observation).toMatchObject({ status: "unavailable", reason });
    },
  );
});

describe("lineage refresh after a descendant exits", () => {
  it("does not publish an empty lineage when the refresh reveals a token-owned replacement", async () => {
    const { observation, reads } = await observeTables(
      [
        [launcher, row(101, 100, 100)],
        [launcher, row(102)],
      ],
      exitedPids(101),
    );
    expect(observation).toMatchObject({
      status: "unavailable",
      reason: expect.stringMatching(
        /lineage refresh.*owned PID.*outside.*observed descendants.*102/i,
      ),
    });
    expect(reads.has(102)).toBe(true);
  });

  it("does not token-read an unrelated row from the prior table", async () => {
    const { observation, reads } = await observeTables(
      [
        [launcher, row(101, 100, 100), row(50)],
        [launcher, row(50)],
      ],
      (pid) =>
        pid === 101
          ? exited
          : pid === 50
            ? new Error("unreadable pre-existing process")
            : "run-token",
    );
    expect(observation).toEqual(verifiedLineage([]));
    expect(reads.has(50)).toBe(false);
  });

  it("omits a validated descendant that is gone from the latest refresh", async () => {
    const { observation } = await observeTables(
      [
        [launcher, row(102, 100), row(101, 100), row(103, 100)],
        [launcher, row(102, 100), row(103, 100)],
        [launcher],
      ],
      exitedPids(101, 103),
    );
    expect(observation).toEqual(verifiedLineage([]));
  });

  it.each([
    [
      "that first appears in the refresh",
      [
        [launcher, row(101, 100, 100)],
        [launcher, row(102, 100)],
      ],
    ],
    [
      "that was outside the launcher tree before",
      [
        [launcher, row(101, 100), row(102)],
        [launcher, row(102, 100)],
      ],
    ],
  ] as const)(
    "token-checks and publishes a descendant %s",
    async (_case, tables) => {
      const { observation, reads } = await observeTables(
        tables,
        exitedPids(101),
      );
      expect(observation).toEqual(
        verifiedLineage([{ pid: 102, parentPid: 100, processGroupId: 102 }]),
      );
      expect(reads.has(102)).toBe(true);
    },
  );
});

describe("lineage refresh token re-reads", () => {
  it("re-reads a tokenless refresh row after it moves under the launcher", async () => {
    const { observation, reads } = await observeTables(
      [
        [launcher, row(101, 100), row(103, 100)],
        [launcher, row(103, 100), row(102)],
        [launcher, row(102, 100)],
      ],
      (pid, read) =>
        pid === 101 || pid === 103
          ? exited
          : pid === 102 && read === 1
            ? undefined
            : "run-token",
    );
    expect(observation).toEqual(
      verifiedLineage([{ pid: 102, parentPid: 100, processGroupId: 102 }]),
    );
    expect(reads.get(102)).toBe(2);
  });

  it("keeps a tokenless cached row unverified after its ancestor joins the launcher", async () => {
    const { observation, reads } = await observeTables(
      [
        [launcher, row(101, 100), row(103, 100), row(50)],
        [launcher, row(103, 100), row(50), row(102, 50)],
        [launcher, row(50, 100), row(102, 50)],
      ],
      (pid) =>
        pid === 101 || pid === 103
          ? exited
          : pid === 102
            ? undefined
            : "run-token",
    );
    expect(observation).toMatchObject(unverifiedToken(102));
    expect(reads.get(102)).toBe(2);
    expect(reads.get(50)).toBe(1);
  });

  it.each([
    [
      "a refreshed descendant",
      102,
      [
        [launcher, row(101, 100), row(103, 100)],
        [launcher, row(103, 100), row(102, 100)],
        [launcher, row(102, 100)],
      ],
    ],
    [
      "an initial descendant",
      102,
      [
        [launcher, row(102, 100), row(101, 100)],
        [launcher, row(102, 100)],
      ],
    ],
    [
      "the launcher",
      100,
      [
        [launcher, row(102, 100), row(101, 100)],
        [launcher, row(102, 100)],
      ],
    ],
  ] as const)(
    "keeps %s unverified when its token goes missing after an earlier match",
    async (_case, target, tables) => {
      const { observation, reads } = await observeTables(tables, (pid, read) =>
        pid === 101 || pid === 103
          ? exited
          : pid === target && read > 1
            ? undefined
            : "run-token",
      );
      expect(observation).toMatchObject(unverifiedToken(target));
      expect(reads.get(target)).toBe(2);
    },
  );

  it("keeps a single row when a descendant returns to its original group", async () => {
    const { observation } = await observeTables(
      [
        [launcher, row(101, 100), row(102, 100, 100), row(104, 100)],
        [launcher, row(102, 100, 102), row(104, 100)],
        [launcher, row(102, 100, 100)],
      ],
      exitedPids(101, 104),
    );
    expect(observation).toEqual(
      verifiedLineage([{ pid: 102, parentPid: 100, processGroupId: 100 }]),
    );
  });
});
