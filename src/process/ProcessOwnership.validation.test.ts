import {
  ProcessOwnershipInspectionCancelled,
  assertProcessOwnershipInspectionActive,
} from "./ProcessInspectionCancellation.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupOwnedProcessGroup,
  cleanupWindowsProcessTree,
  type ProcessOwnershipHost,
  type ProcessTableEntry,
  type WindowsProcessTreeHost,
} from "./ProcessOwnership.js";
import {
  observeOwnedProcessGroups,
  observeOwnedProcessLineage,
} from "./ProcessOwnershipObservation.js";
import {
  createOwnership,
  host,
  processRow as row,
  tableHost,
} from "./ProcessOwnership.fixture.js";

let ownership = createOwnership();
beforeEach(() => {
  ownership = createOwnership();
});

const launcher: ProcessTableEntry = {
  pid: 100,
  parentPid: 1,
  processGroupId: 100,
  state: "S",
  command: "fixture",
};
const nonSignalingObserver = (
  listProcesses: ProcessOwnershipHost["listProcesses"],
): ProcessOwnershipHost => ({
  listProcesses,
  environment: () => Promise.resolve({}),
  signalGroup: () => {
    throw new Error("Observation must never signal processes");
  },
});
const expectUnownedLineage = (adapter: ProcessOwnershipHost) =>
  expect(observeOwnedProcessLineage(ownership, adapter)).resolves.toEqual({
    status: "unavailable",
    observedAt: expect.any(String),
    runId: "run-token",
    launcherPid: 100,
    processGroupId: 100,
    reason: expect.stringMatching(/unowned.*PID.reused/iu),
  });

describe("owned process-group cleanup validation: ownership and lineage", () => {
  it("settles unreadable observations for Darwin processes exiting in the kernel", async () => {
    let snapshots = 0;
    const child = {
      pid: 101,
      parentPid: 100,
      processGroupId: 100,
      state: "?E",
      command: "fixture-child",
    };
    const adapter: ProcessOwnershipHost = {
      platform: "darwin",
      listProcesses: () => {
        snapshots += 1;
        return Promise.resolve(
          snapshots === 1
            ? [launcher, child]
            : snapshots === 2
              ? [launcher, child]
              : [launcher, { ...child, state: "Z" }],
        );
      },
      environment: (pid) =>
        pid === 100
          ? Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" })
          : Promise.reject(new Error("sysctl_errno_22")),
      signalGroup: vi.fn(),
    };

    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      { cleaned: true, signaled: true },
    );
    expect(snapshots).toBeGreaterThanOrEqual(3);
  });

  it("fails closed when a descendant in another process group lacks the token", async () => {
    const adapter: ProcessOwnershipHost = {
      listProcesses: () =>
        Promise.resolve([
          launcher,
          {
            pid: 101,
            parentPid: 100,
            processGroupId: 101,
            state: "S",
            command: "child-session",
          },
        ]),
      environment: (pid) =>
        Promise.resolve({
          REA_PROCESS_RUN_ID: pid === 100 ? "run-token" : "other-run",
        }),
      signalGroup: vi.fn(),
    };
    await expectUnownedLineage(adapter);
  });
  it("does not publish lineage when any member fails ownership checks", async () => {
    const { adapter } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
      101: { REA_PROCESS_RUN_ID: "other-run" },
    });
    await expectUnownedLineage(adapter);
  });
  it("fails closed for stale metadata or an unrelated concurrent process", async () => {
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
      101: { REA_PROCESS_RUN_ID: "different-run" },
    });
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toEqual({
      cleaned: false,
      reason: expect.stringMatching(/ownership token mismatch.*\b101\b/i),
      failures: [{ pid: 101, reason: "run-token-mismatch" }],
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it.each([false, true])(
    "reports an absent token independently of a foreign token: %s",
    async (mixed) => {
      const { adapter, signalGroup } = host({
        100: { REA_PROCESS_RUN_ID: "run-token" },
        101: {},
        ...(mixed ? { 102: { REA_PROCESS_RUN_ID: "different-run" } } : {}),
      });
      const result = await cleanupOwnedProcessGroup(ownership, adapter);
      if (result.cleaned)
        throw new Error("expected cleanup to retain ownership");
      const absent =
        "REA_PROCESS_RUN_ID was absent from the readable environment for PID(s): 101";
      expect(result.reason).toBe(
        mixed
          ? absent + "; process ownership token mismatch for PID(s): 102"
          : absent,
      );
      expect(result.failures).toEqual([
        { pid: 101, reason: "run-token-mismatch", tokenAbsent: true },
        ...(mixed ? [{ pid: 102, reason: "run-token-mismatch" }] : []),
      ]);
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );

  it("checks every member and aggregates ownership read failures", async () => {
    const environment = vi.fn((pid: number) => {
      if (pid === 100)
        return Promise.reject(new Error("transient procfs read"));
      return Promise.resolve(
        pid === 101
          ? { REA_PROCESS_RUN_ID: "different-run" }
          : { REA_PROCESS_RUN_ID: "run-token" },
      );
    });
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () =>
        Promise.resolve(
          [100, 101, 102].map((pid) => ({
            pid,
            parentPid: pid === 100 ? 1 : 100,
            processGroupId: 100,
            state: "S",
            command: "fixture",
          })),
        ),
      environment,
      signalGroup,
    };
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toEqual({
      cleaned: false,
      reason: expect.stringMatching(/ownership token mismatch.*\b101\b/i),
      failures: [
        expect.objectContaining({
          pid: 100,
          reason: "environment-unreadable",
          diagnostic: "transient procfs read",
        }),
        { pid: 101, reason: "run-token-mismatch" },
      ],
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("owned process-group cleanup liveness rechecks", () => {
  it("reports fixed malformed procargs stages and sanitizes the cleanup summary", async () => {
    const reasons = [
      "malformed_procargs_header",
      "malformed_procargs_argument_count",
      "malformed_procargs_executable_path",
      "malformed_procargs_pointer_size",
      "malformed_procargs_path_padding",
      "malformed_procargs_arguments",
      "malformed_procargs_terminator",
      "malformed_procargs_trailing_entries",
      "malformed_procargs_private-data",
    ];
    const members = reasons.map((_, index) => ({
      pid: 100 + index,
      parentPid: 100,
      processGroupId: 100,
      state: "S",
      command: "fixture",
    }));
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: async () => members,
      environment: async (pid) => {
        throw new Error(reasons[pid - 100]);
      },
      signalGroup,
    };
    const result = await cleanupOwnedProcessGroup(ownership, adapter);
    expect(result.cleaned).toBe(false);
    if (result.cleaned) throw new Error("expected cleanup to retain ownership");
    for (const reason of reasons.slice(0, -1))
      expect(result.reason).toContain(reason);
    expect(result.reason).toContain("108=other_unavailable");
    expect(result.reason).not.toContain("private-data");
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it("rechecks all unreadable members after the token phase in one fresh snapshot", async () => {
    const members = [100, 101, 102, 103].map((pid) => ({
      pid,
      parentPid: pid === 100 ? 1 : 100,
      processGroupId: 100,
      state: "S",
      command: "fixture",
    }));
    const tokenReads: number[] = [];
    const listProcesses = vi.fn(async () => {
      if (tokenReads.length > 0)
        expect(tokenReads).toEqual([100, 101, 102, 103]);
      return members;
    });
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses,
      environment: async (pid) => {
        tokenReads.push(pid);
        throw new Error(`unreadable ${pid}`);
      },
      signalGroup,
    };
    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      {
        cleaned: false,
        reason: expect.stringMatching(
          /token could not be read.*4 live process.*other_unavailable=4.*100=other_unavailable.*101=other_unavailable.*102=other_unavailable.*103=other_unavailable/iu,
        ),
        failures: members.map(({ pid }) => ({
          pid,
          reason: "environment-unreadable",
          diagnostic: `unreadable ${pid}`,
        })),
      },
    );
    expect(listProcesses).toHaveBeenCalledTimes(2);
    expect(signalGroup).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "retains mismatches and fails closed when the liveness recheck fails: %s",
    async (recheckFails) => {
      const members = [100, 101, 102].map((pid) => ({
        pid,
        parentPid: pid === 100 ? 1 : 100,
        processGroupId: 100,
        state: "S",
        command: "fixture",
      }));
      const listProcesses = vi
        .fn<ProcessOwnershipHost["listProcesses"]>()
        .mockResolvedValueOnce(members);
      if (recheckFails)
        listProcesses.mockRejectedValue(new Error("process table denied"));
      else listProcesses.mockResolvedValue([]);
      const signalGroup = vi.fn();
      const adapter: ProcessOwnershipHost = {
        listProcesses,
        environment: async (pid) => {
          if (pid === 101) return { REA_PROCESS_RUN_ID: "other-run" };
          throw new Error(`unreadable ${pid}`);
        },
        signalGroup,
      };
      await expect(
        cleanupOwnedProcessGroup(ownership, adapter),
      ).resolves.toEqual({
        cleaned: false,
        reason: expect.stringMatching(/ownership token mismatch.*\b101\b/i),
        failures: recheckFails
          ? [
              {
                pid: 100,
                reason: "environment-unreadable",
                diagnostic:
                  "unreadable 100; process liveness recheck failed: process table denied",
              },
              { pid: 101, reason: "run-token-mismatch" },
              {
                pid: 102,
                reason: "environment-unreadable",
                diagnostic:
                  "unreadable 102; process liveness recheck failed: process table denied",
              },
            ]
          : [{ pid: 101, reason: "run-token-mismatch" }],
      });
      expect(listProcesses).toHaveBeenCalledTimes(2);
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );

  it("accepts a member that exits during ownership revalidation", async () => {
    const listProcesses = vi
      .fn<ProcessOwnershipHost["listProcesses"]>()
      .mockResolvedValueOnce([launcher])
      .mockResolvedValue([]);
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses,
      environment: () =>
        Promise.reject(new Error("process exited before environment read")),
      signalGroup,
    };
    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      {
        cleaned: true,
        signaled: false,
      },
    );
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("owned process-group cleanup validation: refreshed descendant lineage", () => {
  it.each(["planning", "signaling"])(
    "retains cleanup uncertainty for newly detached descendants during %s",
    async (phase) => {
      const child = { ...launcher, pid: 101, parentPid: 100 };
      const stale = { ...launcher, command: "[MainThread]" };
      const signalGroup = vi.fn();
      let reads = 0;
      const adapter: ProcessOwnershipHost = {
        listProcesses: () => {
          reads += 1;
          if (phase === "signaling" && reads === 1)
            return Promise.resolve([launcher, child]);
          if (reads === (phase === "planning" ? 1 : 2))
            return Promise.resolve([stale, child]);
          return Promise.resolve([
            { ...child, parentPid: 1 },
            { ...child, pid: 102, parentPid: 101 },
            { ...child, pid: 103, parentPid: 102, processGroupId: 103 },
          ]);
        },
        environment: () =>
          Promise.resolve({ REA_PROCESS_RUN_ID: ownership.runId }),
        signalGroup,
      };
      await expect(
        cleanupOwnedProcessGroup(
          { ...ownership, expectedCommand: "fixture" },
          adapter,
        ),
      ).resolves.toMatchObject({ cleaned: false });
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );
});

const stale = { ...launcher, command: "[MainThread]" };
const exitingTable = [stale, row(101, 100, 100)];
const unreadable = new Error("environment unavailable");
const cleanupAcross = async (
  tables: readonly (readonly ProcessTableEntry[])[],
  tokenAt?: (pid: number, read: number) => string | undefined | Error,
) => {
  const { adapter, reads, signalGroup } = tableHost(tables, tokenAt);
  return {
    result: await cleanupOwnedProcessGroup(
      { ...ownership, expectedCommand: "fixture" },
      adapter,
    ),
    reads,
    signals: signalGroup.mock.calls,
  };
};

describe("identityless exit refresh", () => {
  it("signals a token-owned replacement without token-reading rows already outside the exited snapshot", async () => {
    const { result, reads, signals } = await cleanupAcross(
      [
        [...exitingTable, row(50)],
        [row(50), row(102)],
      ],
      (pid) => (pid === 102 ? "run-token" : "other-run"),
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(reads.has(102)).toBe(true);
    expect(reads.has(50)).toBe(false);
    expect(signals).toEqual([[102, "SIGKILL"]]);
  });

  it.each([
    ["foreign", "other-run"],
    ["absent", undefined],
  ] as const)(
    "does not signal a %s replacement row after the launcher exits",
    async (_label, runId) => {
      const { result, reads, signals } = await cleanupAcross(
        [exitingTable, [row(102)]],
        () => runId,
      );
      expect(result).toEqual({ cleaned: true, signaled: false });
      expect(reads.has(102)).toBe(true);
      expect(signals).toEqual([]);
    },
  );

  it("keeps cleanup unresolved when a replacement row's token cannot be read", async () => {
    const { result, signals } = await cleanupAcross(
      [exitingTable, [row(102)]],
      () => unreadable,
    );
    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(
        /ownership.*could not be revalidated.*PID 102.*environment unavailable/i,
      ),
    });
    expect(signals).toEqual([]);
  });

  it("does not signal a token-owned replacement whose group leader is absent", async () => {
    const { result, signals } = await cleanupAcross([
      exitingTable,
      [row(102, 1, 999)],
    ]);
    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(
        /descendant.*leader identity.*not be verified/iu,
      ),
    });
    expect(signals).toEqual([]);
  });

  it("token-checks a replacement born in the liveness table after an unreadable row exits", async () => {
    const { result, reads, signals } = await cleanupAcross(
      [exitingTable, [row(102)], [row(103)]],
      (pid) => (pid === 102 ? unreadable : "run-token"),
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(reads.has(103)).toBe(true);
    expect(signals).toEqual([[103, "SIGKILL"]]);
  });

  it("signals an escaped group discovered while revalidating the planned group", async () => {
    const { result, signals } = await cleanupAcross([
      [launcher],
      [stale],
      [row(102)],
    ]);
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(signals).toEqual([[102, "SIGKILL"]]);
  });

  it("stays unresolved when exit-refresh confirmations do not settle", async () => {
    const { result, signals } = await cleanupAcross(
      [
        exitingTable,
        ...Array.from({ length: 20 }, (_unused, index) => [row(200 + index)]),
      ],
      () => unreadable,
    );
    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(
        /could not be revalidated.*exit refresh.*8 reads.*exceeded.*no runtime override/iu,
      ),
    });
    expect(signals).toEqual([]);
  });

  it("signals the group a token-owned member joins during confirmation", async () => {
    const { result, signals } = await cleanupAcross(
      [
        exitingTable,
        [row(102), row(103, 102, 102), row(104)],
        [row(102), row(103)],
      ],
      (pid) => (pid === 104 ? unreadable : "run-token"),
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(signals).toEqual([
      [102, "SIGKILL"],
      [103, "SIGKILL"],
    ]);
  });

  it("token-checks a pre-existing PID after its parent changes", async () => {
    const { result, reads, signals } = await cleanupAcross(
      [
        [...exitingTable, row(50, 999), row(60)],
        [row(50), row(60)],
      ],
      (pid) => (pid === 50 ? "run-token" : "other-run"),
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(reads.has(50)).toBe(true);
    expect(reads.has(60)).toBe(false);
    expect(signals).toEqual([[50, "SIGKILL"]]);
  });

  it("rechecks a matched helper after it returns to its original group", async () => {
    const { result, reads, signals } = await cleanupAcross(
      [
        [...exitingTable, row(50), row(70)],
        [row(60), row(50, 60, 60), row(104), row(70)],
        [row(60), row(50), row(70)],
      ],
      (pid) => (pid === 104 ? unreadable : "run-token"),
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(reads.has(70)).toBe(false);
    expect(signals).toEqual([
      [50, "SIGKILL"],
      [60, "SIGKILL"],
    ]);
  });

  it("token-checks a PID again after a foreign row exits into an owned replacement", async () => {
    const { result, reads, signals } = await cleanupAcross(
      [exitingTable, [row(102), row(104)], [row(102)]],
      (pid, read) =>
        pid === 104
          ? unreadable
          : pid === 102 && read === 1
            ? "other-run"
            : "run-token",
    );
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(reads.get(102)).toBeGreaterThan(1);
    expect(signals).toEqual([[102, "SIGKILL"]]);
  });
});

describe("identityless cleanup revalidates a group that reappears", () => {
  const child = (pid: number) => row(pid, 100, pid, "fixture");
  const firstReappearance = [
    [launcher, child(101)],
    [launcher],
    [stale],
    [child(102)],
    [stale],
    [child(101)],
  ];

  it("signals a token-owned group that reappears after it was already processed", async () => {
    const { result, signals } = await cleanupAcross(firstReappearance);
    expect(result).toEqual({ cleaned: true, signaled: true });
    expect(signals).toEqual([
      [100, "SIGKILL"],
      [101, "SIGKILL"],
    ]);
  });

  it("stays unresolved when a processed group keeps reappearing", async () => {
    const { result, signals } = await cleanupAcross([
      ...firstReappearance,
      [stale],
      [child(102)],
      [stale],
      [child(101)],
    ]);
    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(
        /process group 101 reappeared.*2 revalidation passes.*no runtime override/iu,
      ),
    });
    expect(signals).toEqual([[100, "SIGKILL"]]);
  });
});

describe("owned process-group cleanup validation: launcher exit races", () => {
  it.each([101, 999])(
    "retains cleanup uncertainty for a detached descendant in group %s after launcher exit",
    async (processGroupId) => {
      const child = {
        ...launcher,
        pid: 101,
        parentPid: 100,
        processGroupId: 101,
      };
      const signalGroup = vi.fn();
      const listProcesses = vi
        .fn<ProcessOwnershipHost["listProcesses"]>()
        .mockResolvedValueOnce([
          { ...launcher, command: "[MainThread]" },
          child,
        ])
        .mockResolvedValue([{ ...child, parentPid: 1, processGroupId }]);
      await expect(
        cleanupOwnedProcessGroup(
          {
            ...ownership,
            expectedCommand: "fixture",
          },
          {
            listProcesses,
            environment: () =>
              Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" }),
            signalGroup,
          },
        ),
      ).resolves.toMatchObject({ cleaned: false });
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );
  it.each(["planning", "signaling"])(
    "settles a stale launcher command during %s without skipping surviving group ownership",
    async (phase) => {
      for (const remaining of ["absent", "zombie", "owned", "foreign"]) {
        const stale = { ...launcher, command: "[MainThread]" };
        const child = { ...launcher, pid: 101, command: "child" };
        let reads = 0;
        const signalGroup = vi.fn();
        const adapter: ProcessOwnershipHost = {
          listProcesses: () => {
            reads += 1;
            if (phase === "signaling" && reads === 1)
              return Promise.resolve([launcher]);
            if (reads === (phase === "planning" ? 1 : 2))
              return Promise.resolve([stale]);
            return Promise.resolve(
              remaining === "absent"
                ? []
                : remaining === "zombie"
                  ? [{ ...stale, state: "Z" }]
                  : [child],
            );
          },
          environment: () =>
            Promise.resolve({
              REA_PROCESS_RUN_ID:
                remaining === "foreign" && reads > 1
                  ? "other-run"
                  : "run-token",
            }),
          signalGroup,
        };
        const result = await cleanupOwnedProcessGroup(
          { ...ownership, expectedCommand: "fixture" },
          adapter,
        );
        if (remaining === "foreign")
          expect(result).toMatchObject({
            cleaned: false,
            reason: expect.stringMatching(/ownership token mismatch.*\b101\b/i),
          });
        else
          expect(result).toEqual({
            cleaned: true,
            signaled: remaining === "owned",
          });
        if (remaining === "owned")
          expect(signalGroup).toHaveBeenCalledWith(100, "SIGKILL");
        else expect(signalGroup).not.toHaveBeenCalled();
      }
    },
  );
  it("fails closed when a mismatched launcher's exit cannot be inspected", async () => {
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
    });
    const listProcesses = vi
      .fn<ProcessOwnershipHost["listProcesses"]>()
      .mockResolvedValueOnce(await adapter.listProcesses())
      .mockRejectedValue(new Error("process table unavailable"));
    await expect(
      cleanupOwnedProcessGroup(
        { ...ownership, expectedCommand: "/owned/hopper" },
        { ...adapter, listProcesses },
      ),
    ).resolves.toMatchObject({
      cleaned: false,
      reason: expect.stringContaining("command identity did not match"),
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it.each(["planning", "signaling"])(
    "rejects a surviving launcher PID in another group during %s",
    async (phase) => {
      let reads = 0;
      const signalGroup = vi.fn();
      const adapter: ProcessOwnershipHost = {
        listProcesses: () => {
          reads += 1;
          return Promise.resolve([
            phase === "signaling" && reads === 1
              ? launcher
              : reads === (phase === "planning" ? 1 : 2)
                ? { ...launcher, command: "[MainThread]" }
                : { ...launcher, processGroupId: 999 },
          ]);
        },
        environment: () => Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" }),
        signalGroup,
      };
      await expect(
        cleanupOwnedProcessGroup(
          { ...ownership, expectedCommand: "fixture" },
          adapter,
        ),
      ).resolves.toMatchObject({
        cleaned: false,
        reason: expect.stringContaining("command identity did not match"),
      });
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );
});

describe("owned process-group cleanup validation: exited members", () => {
  it("preserves cancellation during process-table observation instead of reporting unverifiable ownership", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled process observation");
    const adapter = nonSignalingObserver(async (signal) => {
      controller.abort(reason);
      assertProcessOwnershipInspectionActive(signal);
      return [];
    });
    const failure: unknown = await observeOwnedProcessGroups(
      ownership.runId,
      [ownership.processGroupId],
      adapter,
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ProcessOwnershipInspectionCancelled);
    if (!(failure instanceof ProcessOwnershipInspectionCancelled))
      throw failure;
    expect(failure.reason).toBe(reason);
  });
  it("does not inspect a process group after observation was cancelled", async () => {
    const controller = new AbortController();
    const reason = new Error("already cancelled observation");
    controller.abort(reason);
    const adapter = nonSignalingObserver(() => {
      throw new Error("Cancelled observation must not inspect processes");
    });
    const failure: unknown = await observeOwnedProcessGroups(
      ownership.runId,
      [ownership.processGroupId],
      adapter,
      controller.signal,
    ).catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ProcessOwnershipInspectionCancelled);
    if (!(failure instanceof ProcessOwnershipInspectionCancelled))
      throw failure;
    expect(failure.reason).toBe(reason);
  });
  it("ignores exited zombie members during live ownership checks", async () => {
    const environment = vi.fn((pid: number) =>
      Promise.resolve(pid === 101 ? {} : { REA_PROCESS_RUN_ID: "run-token" }),
    );
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () =>
        Promise.resolve([
          launcher,
          {
            pid: 101,
            parentPid: 100,
            processGroupId: 100,
            state: "Z",
            command: "[node] <defunct>",
          },
        ]),
      environment,
      signalGroup,
    };
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toEqual({
      cleaned: true,
      signaled: true,
    });
    expect(environment).not.toHaveBeenCalledWith(101);
    expect(signalGroup).toHaveBeenCalledWith(100, "SIGKILL");
  });
  it("observes a zombie-only group as settled", async () => {
    const environment = vi.fn(() => Promise.resolve({}));
    const adapter: ProcessOwnershipHost = {
      listProcesses: () =>
        Promise.resolve([
          {
            pid: 101,
            parentPid: 1,
            processGroupId: 100,
            state: "Z+",
            command: "[node] <defunct>",
          },
        ]),
      environment,
      signalGroup: vi.fn(),
    };
    expect(
      await observeOwnedProcessGroups(
        ownership.runId,
        [ownership.processGroupId],
        adapter,
      ),
    ).toEqual(new Map([[ownership.processGroupId, { state: "empty" }]]));
    expect(environment).not.toHaveBeenCalled();
  });
  it("is idempotent when the owned group has already exited", async () => {
    const { adapter, signalGroup } = host({});
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toEqual({
      cleaned: true,
      signaled: false,
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it("fails closed when the launcher command identity changes", async () => {
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
    });
    expect(
      await cleanupOwnedProcessGroup(
        {
          ...ownership,
          expectedCommand: "/owned/hopper",
          expectedParentPid: 1,
        },
        adapter,
      ),
    ).toEqual({
      cleaned: false,
      reason: expect.stringMatching(
        /command identity did not match.*observed=fixture.*expected=\/owned\/hopper/iu,
      ),
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it("fails closed when the launcher parent identity changes", async () => {
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
    });
    expect(
      await cleanupOwnedProcessGroup(
        { ...ownership, expectedCommand: "fixture", expectedParentPid: 999 },
        adapter,
      ),
    ).toEqual({
      cleaned: false,
      reason: "owned launcher parent identity did not match",
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("owned process-group cleanup token batches", () => {
  const root = {
    pid: 100,
    parentPid: 1,
    processGroupId: 100,
    state: "S",
    command: "fixture",
  };

  it("batches validation and falls back only for a missing member row", async () => {
    const child = { ...root, pid: 101, parentPid: root.pid };
    const runTokens = vi.fn(() =>
      Promise.resolve(
        new Map([
          [root.pid, { state: "readable" as const, runId: ownership.runId }],
        ]),
      ),
    );
    const environment = vi.fn(() =>
      Promise.resolve({ REA_PROCESS_RUN_ID: ownership.runId }),
    );
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve([root, child]),
      environment,
      runTokens,
      signalGroup,
    };

    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      { cleaned: true, signaled: true },
    );
    expect(runTokens).toHaveBeenCalledTimes(2);
    expect(runTokens).toHaveBeenNthCalledWith(1, [root, child]);
    expect(environment.mock.calls).toEqual([[child.pid], [child.pid]]);
    expect(signalGroup).toHaveBeenCalledWith(root.processGroupId, "SIGKILL");
  });

  it("keeps explicit unreadable rows fail-closed without environment fallback", async () => {
    const environment = vi.fn(() =>
      Promise.resolve({ REA_PROCESS_RUN_ID: ownership.runId }),
    );
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve([root]),
      environment,
      runTokens: () =>
        Promise.resolve(
          new Map([
            [
              root.pid,
              { state: "unavailable" as const, reason: "fixture unreadable" },
            ],
          ]),
        ),
      signalGroup,
    };

    await expect(
      cleanupOwnedProcessGroup(ownership, adapter),
    ).resolves.toMatchObject({
      cleaned: false,
      failures: [
        {
          pid: root.pid,
          reason: "environment-unreadable",
          diagnostic: "fixture unreadable",
        },
      ],
    });
    expect(environment).not.toHaveBeenCalled();
    expect(signalGroup).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "falls back from a failed batch without signaling an unreadable member's group (sweep %s)",
    async (sweep) => {
      const child = { ...root, pid: 101, parentPid: root.pid };
      const group = sweep
        ? { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] }
        : ownership;
      let live = true;
      let childReadable = false;
      const signalGroup = vi.fn(() => {
        live = false;
      });
      const adapter: ProcessOwnershipHost = {
        listProcesses: async () => (live ? [root, child] : []),
        environment: async (pid) => {
          if (pid === child.pid && !childReadable)
            throw new Error("individual unreadable");
          return { REA_PROCESS_RUN_ID: group.runId };
        },
        runTokens: async () => {
          throw new Error("batch reader unavailable");
        },
        signalGroup,
      };

      await expect(
        cleanupOwnedProcessGroup(group, adapter),
      ).resolves.toMatchObject({
        cleaned: false,
        failures: [
          {
            pid: child.pid,
            reason: "environment-unreadable",
            diagnostic: expect.stringMatching(
              /individual unreadable.*batch reader unavailable/iu,
            ),
          },
        ],
      });
      expect(signalGroup).not.toHaveBeenCalled();

      childReadable = true;
      await expect(cleanupOwnedProcessGroup(group, adapter)).resolves.toEqual({
        cleaned: true,
        signaled: true,
      });
      expect(signalGroup).toHaveBeenCalledExactlyOnceWith(
        root.processGroupId,
        "SIGKILL",
      );
    },
  );
});

describe("Windows P0 process-tree cleanup", () => {
  it("reports whether taskkill signaled or found an exited tree", async () => {
    const terminated: WindowsProcessTreeHost = {
      terminateTree: () => Promise.resolve("terminated"),
    };
    const missing: WindowsProcessTreeHost = {
      terminateTree: () => Promise.resolve("missing"),
    };
    await expect(cleanupWindowsProcessTree(42, terminated)).resolves.toEqual({
      cleaned: true,
      signaled: true,
    });
    await expect(cleanupWindowsProcessTree(42, missing)).resolves.toEqual({
      cleaned: true,
      signaled: false,
    });
  });
  it("keeps invalid identity and termination failures explicit", async () => {
    const failing: WindowsProcessTreeHost = {
      terminateTree: () => Promise.reject(new Error("taskkill failed")),
    };
    await expect(cleanupWindowsProcessTree(0, failing)).resolves.toEqual({
      cleaned: false,
      reason: "Windows process-tree PID is invalid",
    });
    await expect(cleanupWindowsProcessTree(42, failing)).resolves.toEqual({
      cleaned: false,
      reason: expect.stringMatching(
        /Windows process-tree termination failed.*PID 42.*taskkill failed/i,
      ),
    });
  });
});
