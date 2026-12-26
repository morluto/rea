import { beforeEach, expect, it, vi } from "vitest";

const inspect = vi.hoisted(() => vi.fn());
vi.mock("./ExecFileOutput.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: inspect,
}));

import { ExecFileOutputCancelledError } from "./ExecFileOutput.js";
import { createSystemProcessOwnershipHost } from "./ProcessOwnershipObservation.js";
import {
  cleanupOwnedProcessGroup,
  verifyNoTokenOwnedProcesses,
} from "./ProcessOwnership.js";

beforeEach(() => {
  inspect.mockReset();
});

const linuxHost = () =>
  createSystemProcessOwnershipHost("linux", {}, { linuxPsLocations: [] });

it("directs Termux to its PATH when ps runs but exits nonzero", async () => {
  inspect.mockRejectedValue(
    Object.assign(new Error("unsupported ps option"), {
      code: 1,
      stdout: "",
      stderr: "unsupported ps option",
    }),
  );
  const termux = createSystemProcessOwnershipHost("android", {
    TERMUX_VERSION: "0.118.3",
  });
  await expect(termux.prepare?.()).rejects.toMatchObject({
    userMessage: expect.stringContaining("could not obtain the process table"),
    diagnostics: { ps_command: "ps", ps_source: "path" },
    remediationAction:
      "Install a procps-compatible ps in REA's PATH, then retry.",
  });

  const linux = createSystemProcessOwnershipHost(
    "linux",
    {},
    { linuxPsLocations: ["/nonexistent-rea-ps-fixture/ps"] },
  );
  await expect(linux.prepare?.()).rejects.toMatchObject({
    diagnostics: { ps_source: "path" },
    remediationAction: expect.stringContaining("procps-ng"),
  });
});

const deniedInspection = (command: string, syscall: string | null) => ({
  capability: "process_table",
  command,
  arguments: ["-axo", "pid=,ppid=,pgid=,uid=,stat=,command="],
  system_code: "EPERM",
  syscall,
  reason: "spawn EPERM",
  remediation_action: expect.stringContaining("host context permits"),
});

it.each(["darwin", "linux"] as const)(
  "preserves the denied inspector at the %s host and cleanup boundaries",
  async (platform) => {
    inspect.mockRejectedValue(
      Object.assign(new Error("spawn EPERM"), {
        code: "EPERM",
        syscall: "spawn ps",
      }),
    );
    const signalGroup = vi.fn();
    const host = {
      ...createSystemProcessOwnershipHost(
        platform,
        {},
        { linuxPsLocations: [] },
      ),
      signalGroup,
    };
    const command = platform === "darwin" ? "/bin/ps" : "ps";
    const diagnostic = deniedInspection(command, "spawn ps");
    await expect(host.listProcesses()).rejects.toMatchObject({
      inspection: diagnostic,
    });
    for (const outcome of [
      await cleanupOwnedProcessGroup(
        { leaderPid: 100, processGroupId: 100, runId: "fixture" },
        host,
      ),
      await verifyNoTokenOwnedProcesses("fixture", host),
    ]) {
      expect(outcome).toMatchObject({ cleaned: false, inspection: diagnostic });
    }
    expect(signalGroup).not.toHaveBeenCalled();
  },
);

it.each([
  {
    phase: "launcher exit",
    expectedParentPid: 2,
    syscall: null,
    reason: expect.stringContaining("parent"),
  },
  {
    phase: "pre-signal",
    expectedParentPid: undefined,
    syscall: "spawn ps",
    reason:
      "process ownership could not be revalidated: ps process-table inspection failed: spawn EPERM",
  },
] as const)(
  "retains denied inspection and the primary failure at $phase refresh",
  async ({ expectedParentPid, syscall, reason }) => {
    inspect
      .mockResolvedValueOnce({ stdout: "100 1 100 501 S fixture\n" })
      .mockRejectedValueOnce(
        Object.assign(new Error("spawn EPERM"), {
          code: "EPERM",
          ...(syscall === null ? {} : { syscall }),
        }),
      );
    const signalGroup = vi.fn();
    const signalPid = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      const result = await cleanupOwnedProcessGroup(
        {
          leaderPid: 100,
          processGroupId: 100,
          runId: "fixture",
          ...(expectedParentPid === undefined ? {} : { expectedParentPid }),
        },
        {
          listProcesses: linuxHost().listProcesses,
          environment: async () => ({ REA_PROCESS_RUN_ID: "fixture" }),
          signalGroup,
        },
      );
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(signalGroup).not.toHaveBeenCalled();
      expect(signalPid).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        cleaned: false,
        reason,
        inspection: deniedInspection("ps", syscall),
      });
    } finally {
      signalPid.mockRestore();
    }
  },
);

it("keeps unclassified revalidation failures unchanged without inferring inspector facts", async () => {
  const signalGroup = vi.fn();
  const listProcesses = vi
    .fn()
    .mockResolvedValueOnce([
      {
        pid: 100,
        parentPid: 1,
        processGroupId: 100,
        state: "S",
        command: "fixture",
      },
    ])
    .mockRejectedValueOnce(
      Object.assign(new Error("custom inspector failure"), { code: "EPERM" }),
    );
  expect(
    await cleanupOwnedProcessGroup(
      { leaderPid: 100, processGroupId: 100, runId: "fixture" },
      {
        listProcesses,
        environment: async () => ({ REA_PROCESS_RUN_ID: "fixture" }),
        signalGroup,
      },
    ),
  ).toEqual({
    cleaned: false,
    reason:
      "process ownership could not be revalidated: custom inspector failure",
  });
  expect(listProcesses).toHaveBeenCalledTimes(2);
  expect(signalGroup).not.toHaveBeenCalled();
});

it("keeps caller cancellation distinct from an inspection refusal", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped inspection");
  controller.abort(reason);
  inspect.mockRejectedValueOnce(new ExecFileOutputCancelledError(reason));
  const host = linuxHost();
  await expect(host.listProcesses(controller.signal)).rejects.toMatchObject({
    _tag: "ProcessOwnershipInspectionCancelled",
    reason,
  });
});
