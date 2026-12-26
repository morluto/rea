import { performance } from "node:perf_hooks";
import { expect, it, onTestFinished, vi } from "vitest";

import type {
  ProcessIdentityObservation,
  ProcessOwnershipHost,
} from "./ProcessOwnership.js";
import {
  PROCESS_CLEANUP_VERIFICATION_GRACE_MS,
  PROCESS_CLEANUP_VERIFICATION_INTERVAL_MS,
  type ProcessLifecycle,
} from "./ProcessLifecycle.js";
import {
  observeProcessStartIdentity,
  observeProcessStartIdentityExit,
  signalProcessWithStartIdentity,
} from "./ProcessOwnershipObservation.js";

const pid = 42;
const start = "start-1";
const replacement = "replacement-start";
const runId = "captured-run";
const row = {
  pid,
  parentPid: 1,
  processGroupId: 42,
  uid: 1000,
  state: "S",
  command: "/bin/fixture",
};
const readable = (
  identity = start,
  lifecycle?: ProcessLifecycle,
): ProcessIdentityObservation => ({
  state: "readable",
  identity,
  ...(lifecycle === undefined
    ? {}
    : { lifecycle: { state: "observed", lifecycle } }),
});
const absent = {
  state: "absent",
  reason: "not-found-in-caller-pid-namespace",
} as const satisfies ProcessIdentityObservation;
const unavailable = {
  state: "unavailable",
  reason: "native inspection denied",
} as const satisfies ProcessIdentityObservation;

const host = (
  observe: () => ProcessIdentityObservation,
  listed = true,
): ProcessOwnershipHost => ({
  platform: "linux",
  listProcesses: async () => (listed ? [row] : []),
  environment: async () => ({}),
  processIdentities: async (selected) =>
    new Map(
      selected.filter((item) => item.pid === pid).map(() => [pid, observe()]),
    ),
  signalGroup: () => undefined,
});

it("returns the live process start identity by PID", async () => {
  await expect(
    observeProcessStartIdentity(pid, host(readable)),
  ).resolves.toEqual({
    state: "readable",
    identity: start,
  });
});

it("does not signal when the matching identity completes after cancellation", async () => {
  const controller = new AbortController();
  const reason = new Error("fixture cleanup deadline");
  const processIdentities = vi.fn(async () => {
    controller.abort(reason);
    return new Map([[pid, readable()]]);
  });
  const sendSignal = vi.fn();
  await expect(
    signalProcessWithStartIdentity(pid, start, "SIGTERM", {
      host: { ...host(readable), processIdentities },
      inspectionSignal: controller.signal,
      sendSignal,
    }),
  ).rejects.toMatchObject({
    name: "ProcessOwnershipInspectionCancelled",
    reason,
  });
  expect(processIdentities).toHaveBeenCalledWith([{ pid }], controller.signal);
  expect(sendSignal).not.toHaveBeenCalled();
});

it.each([
  ["absence", absent, true, { exit: "exited", signal: "gone" }],
  [
    "zombie",
    readable(start, "zombie"),
    true,
    { exit: "exited", signal: "gone" },
  ],
  ["dead", readable(start, "dead"), true, { exit: "exited", signal: "gone" }],
  [
    "replacement",
    readable(replacement),
    true,
    { exit: "exited", signal: "identity-changed" },
  ],
  [
    "unavailable",
    unavailable,
    false,
    { exit: "unverified", signal: "unverified" },
  ],
  ["live", readable(), false, { exit: "present", signal: "signaled" }],
] as const)(
  "uses native %s to decide exit and signal authority",
  async (_native, observation, listed, { exit, signal }) => {
    const source = host(() => observation, listed);
    await expect(
      observeProcessStartIdentityExit(pid, start, source),
    ).resolves.toBe(exit);
    const sendSignal = vi.fn();
    await expect(
      signalProcessWithStartIdentity(pid, start, "SIGKILL", {
        host: source,
        sendSignal,
      }),
    ).resolves.toBe(signal);
    if (signal === "signaled")
      expect(sendSignal).toHaveBeenCalledExactlyOnceWith(pid, "SIGKILL");
    else expect(sendSignal).not.toHaveBeenCalled();
  },
);

it.each([
  { listed: false, token: "matches" },
  { listed: false, token: "denied" },
  { listed: true, token: "denied" },
  { listed: false, token: "foreign" },
  { listed: true, token: "foreign" },
  { listed: false, token: "reused" },
  { listed: true, token: "reused" },
] as const)(
  "binds a PID to its native generation and captured token ($token, listed $listed)",
  async ({ listed, token }) => {
    let identity = token === "foreign" ? replacement : start;
    const source = host(() => readable(identity), listed);
    const adapter: ProcessOwnershipHost = {
      ...source,
      ...(listed && token === "denied"
        ? {
            runTokens: async () =>
              new Map([
                [pid, { state: "unavailable", reason: "environment denied" }],
              ]),
          }
        : {}),
      environment: async () => {
        if (!listed && token === "denied")
          throw new Error("environment denied");
        if (token === "reused") identity = replacement;
        return {
          REA_PROCESS_RUN_ID: token === "foreign" ? "another-run" : runId,
        };
      },
    };
    const result = await observeProcessStartIdentity(pid, adapter, runId);
    if (token === "matches")
      expect(result).toEqual({ state: "readable", identity: start });
    else
      expect(result).toMatchObject({
        state: "unavailable",
        reason: expect.stringContaining(
          {
            denied: "environment denied",
            foreign: "token did not match",
            reused: "identity changed",
          }[token],
        ),
      });
  },
);

const useInspectionClock = () => {
  vi.useFakeTimers();
  const clock = vi
    .spyOn(performance, "now")
    .mockImplementation(() => Date.now());
  onTestFinished(() => {
    clock.mockRestore();
    vi.useRealTimers();
  });
};

const exiting = readable(start, "exiting");

it.each([
  ["zombie", readable(start, "zombie"), "exited"],
  ["absent", absent, "exited"],
  ["replaced", readable(replacement), "exited"],
  ["unavailable", unavailable, "unverified"],
] as const)(
  "settles an observed exit in progress that becomes %s",
  async (_mode, final, expected) => {
    useInspectionClock();
    let reads = 0;
    const source = host(() => (++reads < 3 ? exiting : final));
    const observing = observeProcessStartIdentityExit(pid, start, source);
    await vi.advanceTimersByTimeAsync(PROCESS_CLEANUP_VERIFICATION_GRACE_MS);
    await expect(observing).resolves.toBe(expected);
    expect(reads).toBe(3);
  },
);

it("reports exiting only after the cleanup grace expires and skips the wait for a live process", async () => {
  useInspectionClock();
  const exitingOutcome = vi.fn();
  const observing = observeProcessStartIdentityExit(
    pid,
    start,
    host(() => exiting),
  ).then(exitingOutcome);
  let liveReads = 0;
  const liveOutcome = vi.fn();
  const observingLive = observeProcessStartIdentityExit(
    pid,
    start,
    host(() => {
      liveReads += 1;
      return readable(start, "non-zombie");
    }),
  ).then(liveOutcome);
  await vi.advanceTimersByTimeAsync(
    PROCESS_CLEANUP_VERIFICATION_INTERVAL_MS - 1,
  );
  expect(liveOutcome).toHaveBeenCalledExactlyOnceWith("present");
  expect(liveReads).toBe(1);
  await vi.advanceTimersByTimeAsync(
    PROCESS_CLEANUP_VERIFICATION_GRACE_MS -
      PROCESS_CLEANUP_VERIFICATION_INTERVAL_MS,
  );
  expect(exitingOutcome).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(exitingOutcome).toHaveBeenCalledExactlyOnceWith("exiting");
  await Promise.all([observing, observingLive]);
});
