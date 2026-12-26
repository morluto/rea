import { expect, it } from "vitest";

import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { BuildComputerLongRuns } from "./BuildComputerLongRuns.js";

const RETAINED_JOB = expect.stringMatching(
  /^\.rea-build\/jobs\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u,
);
const STOPPED = { finished: true, exit_code: 130, stdout_bytes: 0 };
const HELD_STDERR =
  "A process outside the supervised group still holds the command's stderr, so its output is incomplete.";

type Reply = (job: string) => object;

const supervisedRuns = (replies: {
  readonly begin?: Reply;
  readonly poll?: Reply;
  readonly cancel?: Reply;
}) => {
  const calls: {
    readonly command: string;
    readonly timeout: number;
    readonly budget: unknown;
  }[] = [];
  const reply: Readonly<Record<string, Reply | undefined>> = {
    "run-begin": replies.begin ?? (() => ({ started: true })),
    "run-poll": replies.poll,
    "run-cancel": replies.cancel,
  };
  const owner = new BuildComputerLongRuns({
    exec: async (argv, timeout) => {
      const command = argv[4] ?? "";
      const input = JSON.parse(argv.slice(5).join("")) as {
        job: string;
        timeout_s?: number;
      };
      calls.push({ command, timeout, budget: input.timeout_s });
      const answer = reply[command];
      if (answer === undefined) throw new Error(`unexpected ${command}`);
      return {
        exit_code: 0,
        stdout: JSON.stringify(answer(input.job)),
        stderr: "",
        timed_out: false,
        truncated: false,
      };
    },
    homeFiles: async () => new Map(),
    redacted: (text) => text,
  });
  const run = (signal = new AbortController().signal, timeoutS = 7080) =>
    owner.run(["export-desktop-application"], {
      work: ".rea-build",
      stdout: ".rea-build/output.json",
      files: {},
      timeoutS,
      signal,
    });
  const retained = async (
    ...input: Parameters<typeof run>
  ): Promise<ProviderCleanupError> => {
    const failure = await run(...input).catch((error: unknown) => error);
    if (!(failure instanceof ProviderCleanupError))
      throw new Error("expected retained cleanup", { cause: failure });
    return failure;
  };
  return {
    owner,
    run,
    retained,
    calls,
    commands: () => calls.map(({ command }) => command),
  };
};

const inOrder = (...answers: readonly object[]): Reply => {
  let next = 0;
  return () => {
    const answer = answers[next++];
    if (answer === undefined) throw new Error("unexpected extra call");
    return answer;
  };
};

const fails = (message: string): Reply => {
  return () => {
    throw new Error(message);
  };
};

const cancels = (controller: AbortController): Reply => {
  return () => {
    controller.abort(new Error("cancelled"));
    throw controller.signal.reason;
  };
};

it("waits through several bounded calls for a command with a longer budget", async () => {
  const { owner, run, calls, commands } = supervisedRuns({
    poll: inOrder(
      { pending: true },
      { pending: true },
      { finished: true, exit_code: 0, stdout_bytes: 17, stderr: "" },
    ),
  });
  expect(await run()).toEqual({ stdoutBytes: 17, exitCode: 0, stderr: "" });
  expect(calls[0]?.budget).toBe(7080);
  expect(commands()).toEqual(["run-begin", "run-poll", "run-poll", "run-poll"]);
  expect(Math.max(...calls.map(({ timeout }) => timeout))).toBeLessThanOrEqual(
    3600,
  );
  expect(owner.cleanupResources).toEqual([]);
});

it("retains an interrupted command until a later stop confirms it ended", async () => {
  const controller = new AbortController();
  const { owner, retained } = supervisedRuns({
    poll: cancels(controller),
    cancel: inOrder(
      { pending: true },
      { ...STOPPED, stdout_bytes: 12, stderr: "stopped" },
    ),
  });
  const failure = await retained(controller.signal);
  expect(failure.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
  expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
  expect(await owner.release()).toMatchObject({ verified: true });
  expect(failure.diagnostics).toMatchObject({
    completed_command: { stdout_bytes: 12, exit_code: 130 },
  });
  expect(failure.cleanupIncomplete).toBe(false);
});

it("retains cancellation arriving during failed final cleanup alongside the original error", async () => {
  const controller = new AbortController();
  const stop = inOrder({ pending: true }, STOPPED);
  const { owner, retained } = supervisedRuns({
    poll: fails("connection failed"),
    cancel: (job) => {
      controller.abort(new Error("cancelled"));
      return stop(job);
    },
  });
  const failure = await retained(controller.signal);
  expect(failure.cleanupPrimary).not.toBeInstanceOf(AnalysisCancelledError);
  expect(failure.cleanupPrimary?.userMessage).toContain("connection failed");
  expect(failure.cleanupPrimary?.secondaryFailures).toContainEqual(
    expect.any(AnalysisCancelledError),
  );
  expect(await owner.release()).toMatchObject({ verified: true });
});

it("returns a timeout while retaining a command that is still stopping", async () => {
  const { owner, retained } = supervisedRuns({
    poll: () => ({ pending: true, timed_out: true }),
    cancel: inOrder(
      { pending: true, timed_out: true },
      { ...STOPPED, timed_out: true },
    ),
  });
  expect((await retained()).cleanupPrimary?.userMessage).toContain(
    "exceeded its time budget",
  );
  expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
  expect(await owner.release()).toMatchObject({ verified: true });
});

it("enforces its deadline even if the supervisor never publishes a timeout", async () => {
  const { owner, retained, commands } = supervisedRuns({
    poll: fails("the expired job must not be polled"),
    cancel: () => ({ pending: true }),
  });
  const failure = await retained(undefined, 0);
  expect(failure.cleanupPrimary?.userMessage).toContain(
    "exceeded its time budget",
  );
  expect(commands()).toEqual(["run-begin", "run-cancel"]);
  expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
});

it("claims a not-yet-started job when cancellation interrupts its start", async () => {
  const controller = new AbortController();
  const { owner, run, commands } = supervisedRuns({
    begin: cancels(controller),
    cancel: () => ({ absent: true }),
  });
  await expect(run(controller.signal)).rejects.toBeInstanceOf(
    AnalysisCancelledError,
  );
  expect(commands()).toEqual(["run-begin", "run-cancel"]);
  expect(owner.cleanupResources).toEqual([]);
});

it("retains a job whose cancellation cannot confirm ownership", async () => {
  const { owner, retained } = supervisedRuns({
    begin: fails("response lost"),
    cancel: () => ({ error: "the command job ownership is not confirmed" }),
  });
  await retained();
  expect(await owner.release()).toMatchObject({ verified: false });
  expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
});

it("preserves a completed command's receipt if the supervisor reports a later failure", async () => {
  const receipt = {
    exit_code: 0,
    stdout_bytes: 12,
    error: "stderr close failed",
  };
  const { owner, run } = supervisedRuns({
    poll: () => ({ finished: true, ...receipt }),
  });
  await expect(run()).rejects.toMatchObject({
    diagnostics: { completed_command: receipt },
  });
  expect(owner.cleanupResources).toEqual([]);
});

it("retains an unsettled finished command until computer teardown clears it", async () => {
  const unsettled = () => ({
    finished: true,
    settled: false,
    exit_code: 0,
    stdout_bytes: 4,
    stderr: "partial",
    timed_out: true,
    error: HELD_STDERR,
  });
  const { owner, retained } = supervisedRuns({
    poll: unsettled,
    cancel: unsettled,
  });
  const failure = await retained();
  expect(failure.cleanupPrimary?.userMessage).toContain(
    "outside the supervised group",
  );
  expect(failure.diagnostics).toMatchObject({
    completed_command: { stdout_bytes: 4, exit_code: 0, timed_out: true },
  });
  expect(await owner.release()).toMatchObject({ verified: false });
  expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
  expect(failure.cleanupIncomplete).toBe(true);
  owner.resolveAfterVerifiedComputerTeardown();
  expect(owner.cleanupResources).toEqual([]);
  expect(failure.cleanupIncomplete).toBe(false);
});

it.each([
  { outcome: "pending", exitCode: 0, cancel: () => ({ pending: true }) },
  { outcome: "transport failure", exitCode: 0, cancel: fails("lost") },
  { outcome: "transport failure", exitCode: null, cancel: fails("lost") },
])(
  "keeps a polled command receipt after $outcome (exit: $exitCode)",
  async ({ exitCode, cancel }) => {
    const receipt = {
      settled: false,
      exit_code: exitCode,
      stdout_bytes: 9,
      stderr: "observed output",
      timed_out: true,
      cancelled: false,
    };
    const { owner, retained } = supervisedRuns({
      poll: () => ({
        finished: true,
        ...receipt,
        error: "inherited stderr remains open",
      }),
      cancel,
    });
    const failure = await retained();
    const expected = { completed_command: receipt };
    expect(failure.diagnostics).toMatchObject(expected);
    expect(failure.cleanupPrimary?.diagnostics).toMatchObject(expected);
    expect(owner.cleanupResources).toEqual([RETAINED_JOB]);
    owner.resolveAfterVerifiedComputerTeardown();
    expect(failure.cleanupIncomplete).toBe(false);
    expect(failure.diagnostics).toMatchObject(expected);
  },
);

it("keeps command facts when a later release first sees an unsettled result", async () => {
  const controller = new AbortController();
  const receipt = {
    exit_code: 0,
    stdout_bytes: 9,
    stderr: "partial",
    timed_out: true,
    cancelled: false,
  };
  const { owner, retained, commands } = supervisedRuns({
    poll: cancels(controller),
    cancel: inOrder(
      { pending: true },
      { finished: true, settled: false, ...receipt, error: HELD_STDERR },
    ),
  });
  const failure = await retained(controller.signal);
  expect(failure.diagnostics).not.toHaveProperty("completed_command");
  expect(await owner.release()).toMatchObject({ verified: false });
  expect(commands().filter((command) => command === "run-cancel")).toHaveLength(
    2,
  );
  expect(failure.diagnostics).toMatchObject({ completed_command: receipt });
  owner.resolveAfterVerifiedComputerTeardown();
  expect(owner.cleanupResources).toEqual([]);
  expect(failure.cleanupIncomplete).toBe(false);
  expect(failure.diagnostics).toMatchObject({ completed_command: receipt });
});

it("preserves a new cancellation while retrying a previous job's cleanup", async () => {
  const first = new AbortController();
  const second = new AbortController();
  let stops = 0;
  const { owner, retained, commands } = supervisedRuns({
    poll: cancels(first),
    cancel: () => {
      stops += 1;
      if (stops === 2) second.abort(new Error("second cancelled"));
      return stops < 3 ? { pending: true } : STOPPED;
    },
  });
  await retained(first.signal);
  const failure = await retained(second.signal);
  expect(failure.cleanupPrimary).toBeInstanceOf(AnalysisCancelledError);
  expect(commands().filter((command) => command === "run-begin")).toHaveLength(
    1,
  );
  expect(await owner.release()).toMatchObject({ verified: true });
});

it("keeps a failure naming several jobs incomplete until each job stops", async () => {
  const stopped = new Set<string>();
  const jobs: string[] = [];
  const { owner, retained } = supervisedRuns({
    begin: (job) => {
      jobs.push(job);
      return { started: true };
    },
    poll: fails("connection failed"),
    cancel: (job) => (stopped.has(job) ? STOPPED : { pending: true }),
  });
  const [first] = await Promise.all([retained(), retained()]);
  const both = await retained();
  expect(jobs).toHaveLength(2);
  expect(both.cleanupResources).toHaveLength(2);
  stopped.add(jobs[0] ?? "");
  expect(await owner.release()).toMatchObject({ verified: false });
  expect(first).toMatchObject({ cleanupIncomplete: false });
  expect(both.cleanupIncomplete).toBe(true);
  expect(both.cleanupResources).toHaveLength(1);
  stopped.add(jobs[1] ?? "");
  expect(await owner.release()).toMatchObject({ verified: true });
  expect(both.cleanupIncomplete).toBe(false);
});
