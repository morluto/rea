import { performance } from "node:perf_hooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupFailureFollowedSignal,
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
  type ProcessIdentityObservation,
  type ProcessOwnershipHost,
  type ProcessTableEntry,
} from "./ProcessOwnership.js";
import { PROCESS_CLEANUP_VERIFICATION_GRACE_MS } from "./ProcessLifecycle.js";
import { ProcessOwnershipInspectionCancelled } from "./ProcessInspectionCancellation.js";
import { parseProcessEnvironment } from "./ProcessOwnershipObservation.js";
import { selectCapturedProcessGroupIds } from "./ProcessOwnershipProcessTree.js";
import { matchesOwnedProcessCommand } from "./ProcessCommandIdentity.js";
import {
  createOwnership,
  host,
  processRow,
} from "./ProcessOwnership.fixture.js";

let ownership = createOwnership();
beforeEach(() => {
  ownership = createOwnership();
});

const identitiesWithRelations = (
  processes: readonly ProcessTableEntry[],
): ReadonlyMap<number, ProcessIdentityObservation> =>
  new Map(
    processes.map((entry) => [
      entry.pid,
      {
        state: "readable" as const,
        identity: `start-${String(entry.pid)}`,
        relation: {
          state: "observed" as const,
          parentPid: entry.parentPid,
          processGroupId: entry.processGroupId,
        },
      },
    ]),
  );
describe("owned process-group cleanup discovery", () => {
  it("excludes sampled groups whose leader was outside the captured tree", () => {
    expect(
      selectCapturedProcessGroupIds(100, [
        { pid: 100, process_group_id: 42 },
        { pid: 100, process_group_id: 100 },
        { pid: 101, process_group_id: 42 },
        { pid: 102, process_group_id: 102 },
        { pid: 103, process_group_id: 102 },
      ]),
    ).toEqual([100, 102]);
  });
  it("preserves only named source entries in the Linux environment", () => {
    const environment = parseProcessEnvironment(
      "=ignored\0REA_PROCESS_RUN_ID=earlier\0EMPTY=\0REA_PROCESS_RUN_ID=owned\0constructor=source\0__proto__=retained\0VALUE=a=b\0",
    );
    expect(environment).toEqual({
      REA_PROCESS_RUN_ID: "owned",
      EMPTY: "",
      constructor: "source",
      ["__proto__"]: "retained",
      VALUE: "a=b",
    });
    expect(environment["toString"]).toBeUndefined();
  });
  it("matches macOS executable names after process-table normalization", () => {
    expect(
      matchesOwnedProcessCommand(
        "node /tmp/fake-launcher.mjs",
        "/opt/node/bin/node",
        "darwin",
      ),
    ).toBe(true);
    expect(
      matchesOwnedProcessCommand("(node)", "/opt/node/bin/node", "darwin"),
    ).toBe(true);
    expect(
      matchesOwnedProcessCommand(
        "node /tmp/fake-launcher.mjs",
        "/opt/python/bin/python3",
        "darwin",
      ),
    ).toBe(false);
    expect(
      matchesOwnedProcessCommand(
        "node /tmp/fake-launcher.mjs",
        "/opt/node/bin/node",
        "linux",
      ),
    ).toBe(false);
    expect(
      matchesOwnedProcessCommand("(node)", "/opt/node/bin/node", "linux"),
    ).toBe(false);
  });
  it("signals only a group whose every member carries the run token", async () => {
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: "run-token" },
      101: { REA_PROCESS_RUN_ID: "run-token" },
    });
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toEqual({
      cleaned: true,
      signaled: true,
    });
    expect(signalGroup).toHaveBeenCalledWith(100, "SIGKILL");
  });
  it("does not signal a group when a member only inherits its matching token", async () => {
    const inherited: Record<string, string> = Object.create({
      REA_PROCESS_RUN_ID: ownership.runId,
    });
    const { adapter, signalGroup } = host({
      100: { REA_PROCESS_RUN_ID: ownership.runId },
      101: inherited,
    });
    expect(await cleanupOwnedProcessGroup(ownership, adapter)).toMatchObject({
      cleaned: false,
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("opaque process neighbors during cleanup", () => {
  it.each([
    "platform_binary_environment_withheld",
    "restricted_process_environment_withheld",
  ])(
    "cleans verified run-owned groups and records an unrelated %s neighbor",
    async (diagnostic) => {
      const processes = [
        { pid: 100, parentPid: 1, processGroupId: 100, command: "capture" },
        {
          pid: 200,
          parentPid: 1,
          processGroupId: 200,
          command: "detached-child",
        },
        {
          pid: 900,
          parentPid: 1,
          processGroupId: 900,
          command: "/usr/bin/opaque-neighbor",
        },
      ].map((process) => ({ ...process, state: "S" }));
      const signalGroup = vi.fn((processGroupId: number) => {
        for (let index = processes.length - 1; index >= 0; index -= 1)
          if (processes[index]?.processGroupId === processGroupId)
            processes.splice(index, 1);
      });
      const adapter: ProcessOwnershipHost = {
        platform: "darwin",
        listProcesses: () => Promise.resolve(processes),
        environment: (pid) =>
          Promise.resolve({
            REA_PROCESS_RUN_ID: pid === 900 ? "unowned" : "run-token",
          }),
        processIdentities: (entries) =>
          Promise.resolve(
            new Map(
              entries.map((entry) => {
                const current = processes.find(({ pid }) => pid === entry.pid);
                return [
                  entry.pid,
                  current === undefined
                    ? {
                        state: "absent" as const,
                        reason: "not-in-snapshot" as const,
                      }
                    : identitiesWithRelations([current]).get(entry.pid)!,
                ];
              }),
            ),
          ),
        runTokens: (members) =>
          Promise.resolve(
            new Map(
              members.map(({ pid }) => [
                pid,
                pid === 900
                  ? {
                      state: "unavailable" as const,
                      reason: diagnostic,
                    }
                  : { state: "readable" as const, runId: "run-token" },
              ]),
            ),
          ),
        signalGroup,
      };

      const result = await cleanupOwnedProcessGroup(
        {
          ...ownership,
          sweepTokenOwnedProcesses: true,
          captureBaseline: [],
        },
        adapter,
      );

      expect(result).toMatchObject({
        cleaned: true,
        signaled: true,
        unverified: [{ pid: 900, diagnostic }],
      });
      expect(signalGroup.mock.calls).toEqual([
        [100, "SIGKILL"],
        [200, "SIGKILL"],
      ]);
      expect(signalGroup).not.toHaveBeenCalledWith(900, "SIGKILL");
    },
  );

  it("fails closed for an unrelated candidate with an ordinary unavailable environment", async () => {
    const diagnostic = "environment_unavailable";
    const processes = [
      { pid: 100, parentPid: 1, processGroupId: 100, command: "capture" },
      {
        pid: 900,
        parentPid: 1,
        processGroupId: 900,
        command: "opaque-neighbor",
      },
    ].map((process) => ({ ...process, state: "S" }));
    const signalGroup = vi.fn();
    const identities = identitiesWithRelations(processes);
    const adapter: ProcessOwnershipHost = {
      platform: "darwin",
      listProcesses: () => Promise.resolve(processes),
      environment: (pid) =>
        Promise.resolve({
          REA_PROCESS_RUN_ID: pid === 900 ? "unowned" : "run-token",
        }),
      processIdentities: () => Promise.resolve(identities),
      runTokens: (members) =>
        Promise.resolve(
          new Map(
            members.map(({ pid }) => [
              pid,
              pid === 900
                ? {
                    state: "unavailable" as const,
                    reason: diagnostic,
                  }
                : { state: "readable" as const, runId: "run-token" },
            ]),
          ),
        ),
      signalGroup,
    };

    const result = await cleanupOwnedProcessGroup(
      {
        ...ownership,
        sweepTokenOwnedProcesses: true,
        captureBaseline: [],
      },
      adapter,
    );

    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringContaining(`${diagnostic}=1`),
    });
    if (result.cleaned)
      throw new Error("Expected unknown ownership to fail closed");
    expect(result.reason).toContain(`live candidates 900=${diagnostic}`);
    expect(result.reason).not.toContain("unowned");
    expect(result.reason).not.toContain("run-token");
    expect(signalGroup.mock.calls).toEqual([[100, "SIGKILL"]]);
    expect(signalGroup).not.toHaveBeenCalledWith(900, "SIGKILL");
  });
});

describe("related sweep candidates during cleanup", () => {
  it("counts each unreadable live member once", async () => {
    const processes = [
      processRow(100, 1, 100, "capture"),
      processRow(101, 100, 100, "child-a"),
      processRow(102, 100, 100, "child-b"),
    ];
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: async () => processes,
      environment: async () => ({}),
      runTokens: async (members) =>
        new Map(
          members.map(({ pid }) => [
            pid,
            pid === 100
              ? { state: "readable" as const, runId: ownership.runId }
              : {
                  state: "unavailable" as const,
                  reason: "environment_unavailable",
                },
          ]),
        ),
      signalGroup,
    };
    const result = await cleanupOwnedProcessGroup(
      { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] },
      adapter,
    );
    if (result.cleaned) throw new Error("expected cleanup failure");
    expect(signalGroup).not.toHaveBeenCalled();
    expect(result.failures?.map(({ pid }) => pid).sort()).toEqual([101, 102]);
    expect(result.reason).toContain("2 live process(es)");
  });

  it("upgrades unreadable evidence when later group validation finds a foreign token", async () => {
    const processes = [
      processRow(100, 1, 100, "capture"),
      processRow(200, 100, 200, "detached-child"),
    ];
    const signalGroup = vi.fn();
    let elapsed = 0;
    let childReads = 0;
    const adapter: ProcessOwnershipHost = {
      listProcesses: async () => {
        if (signalGroup.mock.calls.length > 0)
          elapsed = PROCESS_CLEANUP_VERIFICATION_GRACE_MS;
        return processes;
      },
      processIdentities: async (members) =>
        identitiesWithRelations(
          processes.filter(({ pid }) =>
            members.some((member) => member.pid === pid),
          ),
        ),
      environment: async () => ({}),
      runTokens: async (members) =>
        new Map(
          members.map(({ pid }) => [
            pid,
            pid === 100
              ? { state: "readable" as const, runId: ownership.runId }
              : ++childReads <= 4
                ? {
                    state: "unavailable" as const,
                    reason: "environment_unavailable",
                  }
                : { state: "readable" as const, runId: "foreign-token" },
          ]),
        ),
      signalGroup,
    };
    const clock = vi
      .spyOn(performance, "now")
      .mockImplementation(() => elapsed);
    let result;
    try {
      result = await cleanupOwnedProcessGroup(
        { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] },
        adapter,
      );
    } finally {
      clock.mockRestore();
    }
    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(/ownership token mismatch.*\b200\b/i),
      failures: [{ pid: 200, reason: "run-token-mismatch" }],
    });
    expect(signalGroup).not.toHaveBeenCalledWith(200, "SIGKILL");
  });
});

describe("withheld process evidence during cleanup", () => {
  it.each(["revalidation", "signal-error"] as const)(
    "retains withheld-process evidence after %s failure",
    async (mode) => {
      const processes = [
        processRow(100, 1, 100, "fixture"),
        processRow(900, 1, 900, "opaque"),
      ];
      let rootReads = 0;
      const signalGroup = vi.fn(() => {
        if (mode === "signal-error")
          throw Object.assign(new Error("signal denied"), { code: "EACCES" });
      });
      const adapter: ProcessOwnershipHost = {
        listProcesses: async () => processes,
        environment: async () => ({}),
        runTokens: async (members) =>
          new Map(
            members.map(({ pid }) => [
              pid,
              pid === 900
                ? {
                    state: "unavailable" as const,
                    reason: "platform_binary_environment_withheld",
                  }
                : {
                    state: "readable" as const,
                    runId:
                      mode === "revalidation" && ++rootReads > 2
                        ? "other-run"
                        : "run-token",
                  },
            ]),
          ),
        signalGroup,
      };

      const result = await cleanupOwnedProcessGroup(
        { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] },
        adapter,
      );

      expect(result.unverified).toEqual([
        { pid: 900, diagnostic: "platform_binary_environment_withheld" },
      ]);
      if (result.cleaned) throw new Error("expected cleanup failure");
      if (mode === "revalidation")
        expect(result.reason).toBe(
          "process ownership token mismatch for PID(s): 100",
        );
      else
        expect(result.reason).toBe(
          "owned process group signal failed: signal denied",
        );
      if (mode === "signal-error") expect(result.signaled).not.toBe(true);
    },
  );

  it.each([
    "environment_unavailable",
    "platform_binary_environment_withheld",
    "restricted_process_environment_withheld",
  ])("fails closed for a related candidate with %s", async (diagnostic) => {
    const processes = [
      processRow(100, 1, 100, "capture"),
      {
        pid: 101,
        parentPid: 100,
        processGroupId: 100,
        state: "S",
        uid:
          diagnostic === "restricted_process_environment_withheld"
            ? (process.getuid?.() ?? 0)
            : process.getuid?.() === 0
              ? 1
              : 0,
        command: "ready-hang",
      },
    ];
    const signalGroup = vi.fn();
    const identities = identitiesWithRelations(processes);
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve(processes),
      environment: (pid) =>
        pid === 100
          ? Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" })
          : Promise.reject(new Error("EACCES: permission denied")),
      processIdentities: () => Promise.resolve(identities),
      runTokens: (members) =>
        Promise.resolve(
          new Map(
            members.map(({ pid }) => [
              pid,
              pid === 100
                ? { state: "readable" as const, runId: "run-token" }
                : {
                    state: "unavailable" as const,
                    reason: diagnostic,
                  },
            ]),
          ),
        ),
      signalGroup,
    };

    const result = await cleanupOwnedProcessGroup(
      {
        ...ownership,
        sweepTokenOwnedProcesses: true,
        captureBaseline: [],
      },
      adapter,
    );

    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringContaining(
        "process ownership token could not be read",
      ),
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

it("retains a missing group until a fresh listing confirms its membership", async () => {
  const worker = processRow(200, 1, 200, "detached");
  const unrelated = processRow(300, 1, 300, "unrelated");
  const identities = identitiesWithRelations([worker, unrelated]);
  let listed = true;
  let exited = false;
  const signalGroup = vi.fn(() => {
    exited = true;
  });
  const adapter: ProcessOwnershipHost = {
    listProcesses: async () =>
      listed && !exited ? [worker, unrelated] : [unrelated],
    processIdentities: async (rows) =>
      new Map(
        rows.map(({ pid }) => [
          pid,
          exited && pid === worker.pid
            ? { state: "absent" as const, reason: "not-in-snapshot" as const }
            : identities.get(pid)!,
        ]),
      ),
    environment: async (pid) => ({
      REA_PROCESS_RUN_ID: pid === worker.pid ? ownership.runId : "foreign",
    }),
    signalGroup,
  };
  const owner = {
    ...ownership,
    sweepTokenOwnedProcesses: true as const,
    sampledProcessGroupIds: [worker.processGroupId],
  };
  await expect(
    verifyNoTokenOwnedProcesses(owner.runId, adapter, undefined, owner),
  ).resolves.toMatchObject({ cleaned: false });
  expect(owner.evidenceOwner.candidates).toContainEqual(
    expect.objectContaining({
      pid: worker.pid,
      applicability: "token-verified",
    }),
  );

  listed = false;
  await expect(cleanupOwnedProcessGroup(owner, adapter)).resolves.toMatchObject(
    {
      cleaned: false,
      failures: [
        expect.objectContaining({
          pid: worker.pid,
          reason: "process-identity-unavailable",
          diagnostic:
            "retained process was omitted from the current process table",
        }),
      ],
    },
  );
  expect(signalGroup).not.toHaveBeenCalled();

  listed = true;
  await expect(cleanupOwnedProcessGroup(owner, adapter)).resolves.toEqual({
    cleaned: true,
    signaled: true,
  });
  expect(signalGroup.mock.calls).toEqual([[worker.processGroupId, "SIGKILL"]]);
});

describe("sampled detached process groups during cleanup", () => {
  it.each(["still live", "omitted by ps", "native exit"] as const)(
    "signals only the owned group while a nested generation is %s",
    async (outcome) => {
      const launcher = processRow(100, 1, 100, "capture");
      const worker = {
        ...launcher,
        pid: 200,
        processGroupId: 200,
        command: "nested-worker",
      };
      let signaled = false;
      let verificationSnapshots = 0;
      let elapsed = 0;
      const signalGroup = vi.fn(() => {
        signaled = true;
      });
      const identities = identitiesWithRelations([launcher, worker]);
      const adapter: ProcessOwnershipHost = {
        listProcesses: async () => {
          if (!signaled) return [launcher, worker];
          verificationSnapshots += 1;
          if (verificationSnapshots > 1)
            elapsed = PROCESS_CLEANUP_VERIFICATION_GRACE_MS;
          return verificationSnapshots === 1 || outcome === "still live"
            ? [worker]
            : [];
        },
        environment: async (pid) => ({
          REA_PROCESS_RUN_ID:
            pid === launcher.pid ? ownership.runId : "nested-token",
        }),
        processIdentities: async (members) =>
          new Map(
            members.map(({ pid }) => [
              pid,
              (signaled && pid === launcher.pid) ||
              (verificationSnapshots > 1 && outcome === "native exit")
                ? {
                    state: "absent" as const,
                    reason: "not-in-snapshot" as const,
                  }
                : identities.get(pid)!,
            ]),
          ),
        signalGroup,
      };

      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => elapsed);
      try {
        const result = await cleanupOwnedProcessGroup(
          {
            ...ownership,
            sweepTokenOwnedProcesses: true,
            sampledProcessGroupIds: [worker.processGroupId],
          },
          adapter,
        );

        expect(signalGroup.mock.calls).toEqual([
          [launcher.processGroupId, "SIGKILL"],
        ]);
        if (outcome === "native exit") {
          expect(result).toEqual({ cleaned: true, signaled: true });
          expect(verificationSnapshots).toBeGreaterThan(1);
        } else {
          expect(result).toMatchObject({
            cleaned: false,
            signaled: true,
            failures: [{ pid: worker.pid, reason: "run-token-mismatch" }],
          });
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("reports a live sampled group after the launcher has exited without signaling it", async () => {
    const process = processRow(200, 1, 200, "sanitized-detached-child");
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve([process]),
      environment: () => Promise.resolve({}),
      runTokens: () =>
        Promise.resolve(
          new Map([[200, { state: "readable" as const, runId: undefined }]]),
        ),
      signalGroup,
    };

    const result = await cleanupOwnedProcessGroup(
      {
        ...ownership,
        sweepTokenOwnedProcesses: true,
        sampledProcessGroupIds: [200],
      },
      adapter,
    );

    expect(result).toMatchObject({
      cleaned: false,
      reason: expect.stringMatching(
        /REA_PROCESS_RUN_ID was absent from the readable environment.*\b200\b/i,
      ),
      failures: [{ pid: 200, reason: "run-token-mismatch", tokenAbsent: true }],
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("rooted process-group cleanup", () => {
  it("retains an earlier signal when a later owned group cannot be signaled", async () => {
    const processes = [
      { pid: 100, parentPid: 1, processGroupId: 100 },
      { pid: 101, parentPid: 100, processGroupId: 101 },
      { pid: 900, parentPid: 1, processGroupId: 900 },
    ].map((entry) => ({ ...entry, state: "S", command: "fixture" }));
    const signalGroup = vi.fn((group: number) => {
      if (group === 101)
        throw Object.assign(new Error("second group denied"), {
          code: "EACCES",
        });
    });
    const result = await cleanupOwnedProcessGroup(ownership, {
      listProcesses: async () => processes,
      environment: async (pid) => ({
        REA_PROCESS_RUN_ID: pid === 900 ? "foreign" : "run-token",
      }),
      signalGroup,
    });
    expect(signalGroup.mock.calls).toEqual([
      [100, "SIGKILL"],
      [101, "SIGKILL"],
    ]);
    expect(result).toMatchObject({ cleaned: false, signaled: true });
    if (result.cleaned) throw new Error("Expected failed cleanup");
    expect(result.reason).toContain("second group denied");
  });

  it("retains a signal when final ownership verification becomes unavailable", async () => {
    const fixture = host({ 100: { REA_PROCESS_RUN_ID: "run-token" } });
    let sent = false;
    const result = await cleanupOwnedProcessGroup(
      { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] },
      {
        ...fixture.adapter,
        listProcesses: async () => {
          if (sent) throw new Error("post-signal inspection unavailable");
          return fixture.adapter.listProcesses();
        },
        signalGroup: (group, signal) => {
          fixture.adapter.signalGroup(group, signal);
          sent = true;
        },
      },
    );
    expect(fixture.signalGroup.mock.calls).toEqual([[100, "SIGKILL"]]);
    expect(result).toMatchObject({ cleaned: false, signaled: true });
    if (result.cleaned) throw new Error("Expected failed verification");
    expect(result.reason).toContain("post-signal inspection unavailable");
  });

  it("marks an inspection failure thrown after a signal so callers keep the intervention", async () => {
    const fixture = host({ 100: { REA_PROCESS_RUN_ID: "run-token" } });
    let sent = false;
    const cancelled = new ProcessOwnershipInspectionCancelled("stopped");
    const attempt = cleanupOwnedProcessGroup(
      { ...ownership, sweepTokenOwnedProcesses: true, captureBaseline: [] },
      {
        ...fixture.adapter,
        listProcesses: async () => {
          if (sent) throw cancelled;
          return fixture.adapter.listProcesses();
        },
        signalGroup: (group, signal) => {
          fixture.adapter.signalGroup(group, signal);
          sent = true;
        },
      },
    );
    await expect(attempt).rejects.toBe(cancelled);
    expect(fixture.signalGroup.mock.calls).toEqual([[100, "SIGKILL"]]);
    expect(cleanupFailureFollowedSignal(cancelled)).toBe(true);
  });

  it("does not mark an inspection failure thrown before any signal", async () => {
    const cancelled = new ProcessOwnershipInspectionCancelled("stopped");
    const signalGroup = vi.fn();
    await expect(
      cleanupOwnedProcessGroup(ownership, {
        listProcesses: async () => {
          throw cancelled;
        },
        environment: async () => ({}),
        signalGroup,
      }),
    ).rejects.toBe(cancelled);
    expect(signalGroup).not.toHaveBeenCalled();
    expect(cleanupFailureFollowedSignal(cancelled)).toBe(false);
  });

  it("validates and signals rooted descendant groups once, root first", async () => {
    const processes = [
      { pid: 100, parentPid: 1, processGroupId: 100 },
      { pid: 110, parentPid: 100, processGroupId: 100 },
      { pid: 101, parentPid: 100, processGroupId: 101 },
      { pid: 102, parentPid: 101, processGroupId: 102 },
      { pid: 103, parentPid: 102, processGroupId: 102 },
    ].map((process) => ({
      ...process,
      state: "S",
      command: "fixture",
    }));
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve(processes),
      environment: () => Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" }),
      signalGroup,
    };
    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      { cleaned: true, signaled: true },
    );
    expect(signalGroup.mock.calls).toEqual([
      [100, "SIGKILL"],
      [101, "SIGKILL"],
      [102, "SIGKILL"],
    ]);
  });
  it("leaves an unrelated Hopper process group outside the rooted tree untouched", async () => {
    const processes = [
      { pid: 100, parentPid: 1, processGroupId: 100, command: "rea-hopper" },
      { pid: 101, parentPid: 100, processGroupId: 101, command: "owned-child" },
      {
        pid: 900,
        parentPid: 1,
        processGroupId: 900,
        command:
          "/Applications/Hopper Disassembler.app/Contents/MacOS/Hopper Disassembler",
      },
    ].map((process) => ({ ...process, state: "S" }));
    const environment = vi.fn((pid: number) =>
      Promise.resolve({
        REA_PROCESS_RUN_ID: pid === 900 ? "unrelated-run" : "run-token",
      }),
    );
    const signalGroup = vi.fn();
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve(processes),
      environment,
      signalGroup,
    };
    await expect(cleanupOwnedProcessGroup(ownership, adapter)).resolves.toEqual(
      { cleaned: true, signaled: true },
    );
    expect(signalGroup.mock.calls).toEqual([
      [100, "SIGKILL"],
      [101, "SIGKILL"],
    ]);
    expect(environment.mock.calls.some(([pid]) => pid === 900)).toBe(false);
  });
});
