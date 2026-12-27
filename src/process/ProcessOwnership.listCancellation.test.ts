import { expect, it, vi } from "vitest";

const processList = vi.hoisted(() => vi.fn());
vi.mock("./ExecFileOutput.js", async (original) => ({
  ...(await original<typeof import("./ExecFileOutput.js")>()),
  execFileOutput: processList,
}));

import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { ExecFileOutputCancelledError } from "./ExecFileOutput.js";
import { ProcessOwnershipInspectionCancelled } from "./ProcessInspectionCancellation.js";
import {
  createSystemProcessOwnershipHost,
  ProcessTableInspectionError,
} from "./ProcessOwnershipObservation.js";
import { readRunTokenCarriers } from "./ProcessRunTokenObservations.js";

const observer = 42010;
const sibling = 42011;
it.each([
  {
    case: "completed observer",
    completedPid: observer,
    parent: process.pid,
    group: observer,
    expected: [sibling],
  },
  {
    case: "unreported PID",
    completedPid: undefined,
    parent: process.pid,
    group: observer,
    expected: [observer, sibling],
  },
  {
    case: "different parent",
    completedPid: observer,
    parent: process.pid + 1,
    group: observer,
    expected: [observer, sibling],
  },
  {
    case: "different group",
    completedPid: observer,
    parent: process.pid,
    group: sibling,
    expected: [observer, sibling],
  },
])(
  "checks the inventory process against its own listing ($case)",
  async ({ completedPid, parent, group, expected }) => {
    const host = createSystemProcessOwnershipHost("linux", {});
    const stdout = [
      `${observer} ${parent} ${group} 501 R ps -axo`,
      `${sibling} ${process.pid} ${sibling} 501 R ps -axo`,
    ].join("\n");
    processList.mockReset().mockResolvedValue({ stdout, completedPid });
    const processes = await host.listProcesses();
    expect(processList).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ includeCompletedPid: true }),
    );
    expect(processes.map(({ pid }) => pid)).toEqual(expected);
  },
);

const routes = ["list", "carriers"] as const;
const reasons = [
  null,
  { caller: "opaque" },
  new AnalysisOutputError("authored-read", "opaque error"),
] as const;

it.each(
  routes.flatMap((route) => reasons.map((reason) => ({ route, reason }))),
)(
  "retains explicit native command cancellation before $route parsing with opaque reason $reason",
  async ({ route, reason }) => {
    const controller = new AbortController();
    controller.abort(reason);
    const native = new ExecFileOutputCancelledError(reason);
    processList.mockReset().mockRejectedValue(native);
    const host = createSystemProcessOwnershipHost("linux", {});
    const pending =
      route === "list"
        ? host.listProcesses(controller.signal)
        : readRunTokenCarriers(host, "authored-run", controller.signal);
    const failure = await pending.catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ProcessOwnershipInspectionCancelled);
    if (!(failure instanceof ProcessOwnershipInspectionCancelled))
      throw failure;
    expect(failure.reason).toBe(reason);
    expect(failure.cause).toBe(native);
    expect(processList).toHaveBeenCalledTimes(1);
    expect(processList.mock.calls[0]?.[0]).toMatch(/(?:^|\/)ps$/u);
    expect(processList.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
  },
);

it.each(routes)(
  "preserves an independent physical AbortError-shaped rejection before %s parsing when reused as the abort reason",
  async (route) => {
    const controller = new AbortController();
    const physical = Object.assign(
      new Error("physical process table read failed"),
      {
        name: "AbortError",
        cause: { native: "independent fault" },
      },
    );
    controller.abort(physical);
    processList.mockReset().mockRejectedValue(physical);
    const host = createSystemProcessOwnershipHost("linux", {});
    const pending =
      route === "list"
        ? host.listProcesses(controller.signal)
        : readRunTokenCarriers(host, "authored-run", controller.signal);
    const failure = await pending.catch((cause: unknown) => cause);
    expect(failure).toBeInstanceOf(ProcessTableInspectionError);
    expect(failure).not.toBeInstanceOf(ProcessOwnershipInspectionCancelled);
    if (!(failure instanceof ProcessTableInspectionError)) throw failure;
    expect(failure.cause).toBe(physical);
    expect(failure.inspection).toMatchObject({
      capability: "process_table",
      command: expect.stringMatching(/(?:^|\/)ps$/u),
      system_code: null,
      reason: physical.message,
    });
  },
);
