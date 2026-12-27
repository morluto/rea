import { describe, expect, it, vi } from "vitest";
import {
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
  type ProcessOwnershipHost,
} from "./ProcessOwnership.js";
import {
  createOwnership,
  processRow,
  tableHost,
} from "./ProcessOwnership.fixture.js";

describe("owned process-group cleanup discovery", () => {
  it("signals token-owned groups that were reparented outside the launcher tree", async () => {
    let processes = [
      processRow(100, 1, 100, "fixture"),
      processRow(900, 1, 900, "detached-helper"),
      processRow(901, 900, 900, "detached-worker"),
    ];
    const signalGroup = vi.fn((processGroupId: number) => {
      processes = processes.filter(
        (entry) => entry.processGroupId !== processGroupId,
      );
    });
    const adapter: ProcessOwnershipHost = {
      listProcesses: () => Promise.resolve(processes),
      environment: () => Promise.resolve({ REA_PROCESS_RUN_ID: "run-token" }),
      signalGroup,
    };

    await expect(
      cleanupOwnedProcessGroup(
        { ...createOwnership(), sweepTokenOwnedProcesses: true },
        adapter,
      ),
    ).resolves.toEqual({ cleaned: true, signaled: true });
    expect(signalGroup.mock.calls).toEqual([
      [100, "SIGKILL"],
      [900, "SIGKILL"],
    ]);
  });

  it("fails closed when a token-owned process remains after cleanup", async () => {
    const { adapter, signalGroup } = tableHost([
      [processRow(900, 1, 900, "detached-helper")],
    ]);
    await expect(
      verifyNoTokenOwnedProcesses("run-token", adapter),
    ).resolves.toEqual({
      cleaned: false,
      reason: "token-owned process remained after cleanup",
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });

  it("fails before signaling when any descendant-group member is unowned", async () => {
    const { adapter, signalGroup } = tableHost(
      [
        [
          processRow(100, 1, 100, "fixture"),
          processRow(101, 100, 101, "child-session"),
          processRow(104, 101, 101, "child-helper"),
        ],
      ],
      (pid) => (pid === 104 ? "other-run" : "run-token"),
    );
    await expect(
      cleanupOwnedProcessGroup(createOwnership(), adapter),
    ).resolves.toEqual({
      cleaned: false,
      reason: expect.stringMatching(/ownership token mismatch.*\b104\b/i),
      failures: [{ pid: 104, reason: "run-token-mismatch" }],
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
  it("fails before signaling when a descendant group leader is not rooted", async () => {
    const { adapter, signalGroup } = tableHost([
      [
        processRow(100, 1, 100, "fixture"),
        processRow(105, 100, 101, "descendant"),
        processRow(101, 999, 101, "unrelated-group-leader"),
      ],
    ]);
    await expect(
      cleanupOwnedProcessGroup(createOwnership(), adapter),
    ).resolves.toEqual({
      cleaned: false,
      reason: expect.stringMatching(
        /descendant.*leader identity.*not be verified/iu,
      ),
    });
    expect(signalGroup).not.toHaveBeenCalled();
  });
});

describe("process environment permission diagnostics", () => {
  it.each(["EACCES", "EPERM"])(
    "preserves %s while refusing to signal an unverifiable live process",
    async (code) => {
      const diagnostic = `${code}: permission denied, open '/proc/900/environ'`;
      const { adapter, signalGroup } = tableHost(
        [[processRow(900, 1, 900, "unverifiable-process")]],
        () => new Error(diagnostic),
      );
      await expect(
        cleanupOwnedProcessGroup(
          { ...createOwnership(), sweepTokenOwnedProcesses: true },
          adapter,
        ),
      ).resolves.toMatchObject({
        cleaned: false,
        reason: `process ownership token could not be read for 1 live process(es): environment_errno_${code}=1; live candidates 900=environment_errno_${code}`,
        failures: [{ pid: 900, reason: "environment-unreadable", diagnostic }],
      });
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );

  it.skipIf(typeof process.getuid !== "function")(
    "records a foreign-uid unreadable candidate as unverified without signaling",
    async () => {
      const foreignUid = process.getuid?.() === 0 ? 1 : 0;
      const { adapter, signalGroup } = tableHost(
        [
          [
            {
              ...processRow(900, 1, 900, "unverifiable-process"),
              uid: foreignUid,
            },
          ],
        ],
        () => new Error("EINVAL: sysctl failed"),
      );
      await expect(
        cleanupOwnedProcessGroup(
          { ...createOwnership(), sweepTokenOwnedProcesses: true },
          adapter,
        ),
      ).resolves.toMatchObject({
        cleaned: true,
        signaled: false,
        unverified: [{ pid: 900, diagnostic: "EINVAL: sysctl failed" }],
      });
      expect(signalGroup).not.toHaveBeenCalled();
    },
  );
});
