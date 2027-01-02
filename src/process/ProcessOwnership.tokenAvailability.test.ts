import { byPid } from "./ProcessOwnership.fixture.js";
import { beforeEach, expect, it, vi } from "vitest";
import type { ProcessRunTokenObservation } from "./ProcessOwnership.js";

const { ps, read } = vi.hoisted(() => ({
  ps: vi.fn(),
  read: vi.fn<(pid: number) => ProcessRunTokenObservation>(),
}));
vi.mock("./ExecFileOutput.js", async (original) => ({
  ...(await original<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: ps,
}));
vi.mock("./DarwinProcessRunTokenReader.js", () => ({
  createDarwinProcessRunTokenReader: () => ({
    read: async (processes: readonly { readonly pid: number }[]) =>
      byPid(processes, ({ pid }) => read(pid)),
    identities: async (processes: readonly { readonly pid: number }[]) =>
      byPid(processes, () => ({ state: "readable", identity: "start-1" })),
  }),
}));

import {
  createSystemProcessOwnershipHost,
  observeProcessStartIdentity,
} from "./ProcessOwnershipObservation.js";
import { ProcessRunTokenReadError } from "./ProcessRunTokenObservations.js";

beforeEach(() => {
  read.mockReset();
  ps.mockReset();
});

it.each([
  { present: false, reason: "unused", availability: "absent" },
  { present: true, reason: "process_not_in_snapshot", availability: "absent" },
  { present: true, reason: "sysctl_failed_13", availability: "unavailable" },
  {
    present: true,
    reason: "process_table_failed_13",
    availability: "unavailable",
  },
])(
  "retains native run-token availability at the host adapter: %j",
  async (state) => {
    ps.mockResolvedValue({
      stdout: state.present ? "100 1 100 501 S fixture" : "",
    });
    read.mockReturnValue({ state: "unavailable", reason: state.reason });
    const host = createSystemProcessOwnershipHost("darwin", {});
    const failure = await host
      .environment(100)
      .catch((cause: unknown) => cause);
    if (state.present) expect(read).toHaveBeenCalledExactlyOnceWith(100);
    else expect(read).not.toHaveBeenCalled();
    expect(failure).toBeInstanceOf(ProcessRunTokenReadError);
    expect(failure).toMatchObject({
      pid: 100,
      availability: state.availability,
      reason: state.present ? state.reason : "process_not_in_snapshot",
    });
  },
);

it("binds an omitted Darwin PID through the native token reader", async () => {
  ps.mockResolvedValue({ stdout: "" });
  read.mockReturnValue({ state: "readable", runId: "captured-run" });
  const host = createSystemProcessOwnershipHost("darwin", {});
  await expect(
    observeProcessStartIdentity(100, host, "captured-run"),
  ).resolves.toEqual({ state: "readable", identity: "start-1" });
  expect(read).toHaveBeenCalledExactlyOnceWith(100);
});
