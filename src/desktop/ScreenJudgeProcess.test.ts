import { existsSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { dirname } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi } from "vitest";

import {
  OwnedCommandFailure,
  runOwnedCommand,
} from "../process/OwnedCommand.js";
import type {
  ProviderProcessStopResult,
  ProviderProcessSupervisor,
} from "../process/ProviderProcess.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { AnalysisCancelledError } from "../domain/analysisErrorCore.js";
import { ScreenJudgeProcess } from "./ScreenJudgeProcess.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";
import { waitFor } from "../../tests/support/testWait.js";

vi.mock("./AgentEnvComputerHelper.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./AgentEnvComputerHelper.js")>()),
  agentEnvInterpreter: vi.fn(async () => "/python"),
}));
vi.mock("../process/OwnedCommand.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../process/OwnedCommand.js")>()),
  runOwnedCommand: vi.fn(),
}));

const terminated = { status: "terminated" } satisfies ProviderProcessStopResult;
const stillRunning = {
  status: "incomplete",
  reason: "still running",
} satisfies ProviderProcessStopResult;

const processOwner = (...stops: readonly ProviderProcessStopResult[]) => {
  const stop = vi.fn<ProviderProcessSupervisor["stop"]>();
  for (const result of stops) stop.mockResolvedValueOnce(result);
  const dispose = vi.fn();
  return {
    stop,
    dispose,
    owner: { stop, dispose } as unknown as ProviderProcessSupervisor,
  };
};

const output = (text: string, lost = 0) => ({
  text,
  bytes: Buffer.byteLength(text),
  observedBytes: Buffer.byteLength(text) + lost,
});

const commandOutput = (stdout: string, { stderr = "", lost = 0 } = {}) => ({
  exitCode: 0,
  stdout: output(stdout, lost),
  stderr: output(stderr),
  signal: null,
});

const passed = (description: string) =>
  JSON.stringify({ id: "x", result: true, description });

const askJudge = (
  judge: ScreenJudgeProcess,
  signal = new AbortController().signal,
) =>
  judge.judge(
    "/verifier",
    { id: "x", kind: "screen_judge", question: "ready?" },
    new Uint8Array([1]),
    signal,
  );

const judgeFailure = (...args: Parameters<typeof askJudge>) =>
  askJudge(...args).then(
    () => {
      throw new Error("Expected the judge to fail");
    },
    (cause: unknown) => cause,
  );

it("retains the screenshot and process owner after cancelled cleanup until retry succeeds", async () => {
  const { stop, dispose, owner } = processOwner(stillRunning, terminated);
  const cancelled = new OwnedCommandFailure(
    "cancelled",
    "cancelled",
    null,
    "still running",
    undefined,
    ["run"],
    owner,
  );
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(cancelled);
  const judge = new ScreenJudgeProcess({});
  const controller = new AbortController();
  const failure: unknown = await judgeFailure(judge, controller.signal);
  expect(failure).toBeInstanceOf(ProviderCleanupError);
  expect((failure as ProviderCleanupError).cause).toBe(cancelled);
  expect((failure as ProviderCleanupError).cleanupPrimary?._tag).toBe(
    "AnalysisCancelledError",
  );
  const call = vi.mocked(runOwnedCommand).mock.calls.at(-1);
  if (call === undefined) throw new Error("judge was not launched");
  const folder = dirname(call[0].arguments[3]!);
  expect(existsSync(folder)).toBe(true);
  expect(await judge.close()).toMatchObject({
    verified: false,
    resources: ["run", folder],
  });
  expect(existsSync(folder)).toBe(true);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await chmod(folder, 0o500);
    try {
      expect(await judge.close()).toMatchObject({
        verified: false,
        resources: [folder],
      });
      expect((failure as ProviderCleanupError).cleanupResources).toEqual([
        folder,
      ]);
    } finally {
      await chmod(folder, 0o700);
    }
  }
  expect(await judge.close()).toMatchObject({ verified: true });
  expect(existsSync(folder)).toBe(false);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(dispose).toHaveBeenCalledTimes(1);
  expect((failure as ProviderCleanupError).cleanupIncomplete).toBe(false);
});

it("retries retained cleanup before launching another judge", async () => {
  const { owner } = processOwner(stillRunning, terminated);
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure(
      "cancelled",
      "cancelled",
      null,
      "still running",
      undefined,
      ["run"],
      owner,
    ),
  );
  const judge = new ScreenJudgeProcess({});
  const first = await judgeFailure(judge);
  const launches = vi.mocked(runOwnedCommand).mock.calls.length;
  try {
    await expect(askJudge(judge)).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    expect(vi.mocked(runOwnedCommand).mock.calls).toHaveLength(launches);
    expect((first as ProviderCleanupError).cleanupIncomplete).toBe(true);
  } finally {
    const released = await judge.close();
    if (!released.verified) await judge.close();
  }
  expect((first as ProviderCleanupError).cleanupIncomplete).toBe(false);
});

it("starts a later judge once retained cleanup succeeds", async () => {
  const { owner } = processOwner(terminated);
  const text = passed("ready");
  vi.mocked(runOwnedCommand)
    .mockRejectedValueOnce(
      new OwnedCommandFailure(
        "process",
        "failed",
        null,
        "running",
        undefined,
        ["run"],
        owner,
      ),
    )
    .mockResolvedValueOnce(commandOutput(text));
  const judge = new ScreenJudgeProcess({});
  const first: unknown = await judgeFailure(judge);
  expect(first).toBeInstanceOf(ProviderCleanupError);
  expect(await askJudge(judge)).toEqual({
    id: "x",
    passed: true,
    description: "ready",
  });
  expect((first as ProviderCleanupError).cleanupIncomplete).toBe(false);
  expect(await judge.close()).toMatchObject({ verified: true });
});

it.each([0, 1])("requires complete stdout (%i lost)", async (missing) => {
  const text = passed("observed");
  const snapshot = commandOutput(text, { lost: missing });
  const { owner } = processOwner(terminated);
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure(
      "process",
      "cleanup failed",
      snapshot,
      "still running",
      undefined,
      ["run"],
      owner,
    ),
  );
  const judge = new ScreenJudgeProcess({});
  const failure: unknown = await judgeFailure(judge);
  expect(failure).toBeInstanceOf(ProviderCleanupError);
  const details = projectAnalysisError(failure as ProviderCleanupError).details;
  if (missing === 0) {
    expect(details).toHaveProperty("diagnostics.completed_judge_result", {
      id: "x",
      passed: true,
      description: "observed",
    });
  } else {
    expect(details).not.toHaveProperty("diagnostics.completed_judge_result");
  }
  expect(await judge.close()).toMatchObject({ verified: true });
});

it("waits for final process cleanup after cancellation and keeps its owner", async () => {
  const controller = new AbortController();
  const reason = new Error("cancel during cleanup");
  const { owner } = processOwner(terminated);
  let rejectCommand: (cause: unknown) => void = () => {};
  vi.mocked(runOwnedCommand).mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectCommand = reject;
      }),
  );
  const judge = new ScreenJudgeProcess({});
  let settled = false;
  const running = judgeFailure(judge, controller.signal).finally(() => {
    settled = true;
  });
  await waitFor(() =>
    expect(vi.mocked(runOwnedCommand).mock.calls.at(-1)?.[2]?.signal).toBe(
      controller.signal,
    ),
  );
  controller.abort(reason);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  rejectCommand(
    new OwnedCommandFailure(
      "cancelled",
      "cancelled",
      null,
      "still running",
      { cancellation: { reason } },
      ["run"],
      owner,
    ),
  );
  const failure = await running;
  expect(failure).toBeInstanceOf(ProviderCleanupError);
  expect((failure as ProviderCleanupError).cleanupPrimary?.cause).toBe(reason);
  expect(await judge.close()).toMatchObject({ verified: true });
});

it("keeps a completed answer when cancellation arrives during successful cleanup", async () => {
  const text = passed("completed");
  const snapshot = commandOutput(text);
  const reason = new Error("cancel during cleanup");
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure("cancelled", "cancelled", snapshot, null, {
      cancellation: { reason },
    }),
  );
  const judge = new ScreenJudgeProcess({});
  const failure: unknown = await judgeFailure(judge);
  expect(
    projectAnalysisError(
      failure as import("../domain/analysisErrorBase.js").AnalysisError,
    ),
  ).toMatchObject({
    code: "cancelled",
    details: {
      diagnostics: {
        completed_judge_result: {
          id: "x",
          passed: true,
          description: "completed",
        },
      },
    },
  });
  expect((failure as Error).cause).toBe(reason);
  expect(await judge.close()).toMatchObject({ verified: true });
});

it("quotes the last three stderr lines and reads the last stdout line without splitting", async () => {
  const text = `judge log\n${passed("observed")}\n`;
  const stderr = "first\nsecond\nthird\nfourth\n";
  const snapshot = commandOutput(text, { stderr });
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure("process", "exited 1", snapshot, null),
  );
  const judge = new ScreenJudgeProcess({});
  const split = vi.spyOn(String.prototype, "split");
  let failure: unknown;
  try {
    failure = await judgeFailure(judge);
  } finally {
    const calls: unknown[][] = split.mock.calls;
    const newlineSplits = calls.filter(([separator]) => separator === "\n");
    split.mockRestore();
    expect(newlineSplits).toEqual([]);
  }
  const adapter = failure as ProviderAdapterError;
  expect(adapter).toBeInstanceOf(ProviderAdapterError);
  expect(projectAnalysisError(adapter).details?.diagnostics).toMatchObject({
    completed_judge_result: { id: "x", passed: true },
  });
  expect(adapter.userMessage).toBe(
    "The bundle's screen judge failed: second third fourth",
  );
  expect(await judge.close()).toMatchObject({ verified: true });
});

it("falls back to the failure message when the judge wrote no stderr", async () => {
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure("process", "exited 2", null, null),
  );
  const judge = new ScreenJudgeProcess({});
  const failure: unknown = await judgeFailure(judge);
  const adapter = failure as ProviderAdapterError;
  expect(adapter).toBeInstanceOf(ProviderAdapterError);
  expect(adapter.userMessage).toBe(
    "The bundle's screen judge failed: exited 2",
  );
  expect(await judge.close()).toMatchObject({ verified: true });
});

it("cancels a judge that waits for retained cleanup to settle", async () => {
  const stop = vi.fn<ProviderProcessSupervisor["stop"]>();
  const dispose = vi.fn();
  const owner = { stop, dispose } as unknown as ProviderProcessSupervisor;
  stop.mockResolvedValueOnce(stillRunning);
  vi.mocked(runOwnedCommand).mockRejectedValueOnce(
    new OwnedCommandFailure(
      "cancelled",
      "cancelled",
      null,
      "still running",
      undefined,
      ["run"],
      owner,
    ),
  );
  const judge = new ScreenJudgeProcess({});
  const first: unknown = await judgeFailure(judge);
  expect(first).toBeInstanceOf(ProviderCleanupError);
  expect((first as ProviderCleanupError).cleanupIncomplete).toBe(true);
  expect(await judge.close()).toMatchObject({ verified: false });
  const gate = phaseGate();
  stop.mockImplementationOnce(async () => {
    await gate.hold();
    return terminated;
  });
  const launches = vi.mocked(runOwnedCommand).mock.calls.length;
  const controller = new AbortController();
  const reason = new Error("cancel while retained judge cleanup settles");
  const waiting = judgeFailure(judge, controller.signal);
  await gate.reached(waiting, "retained screen judge cleanup");
  controller.abort(reason);
  const settled = await Promise.race([
    waiting,
    nextTurn("waiting for retained screen judge cleanup" as const),
  ]);
  if (typeof settled === "string") throw new Error(settled);
  expect(settled).toBeInstanceOf(AnalysisCancelledError);
  expect((settled as AnalysisCancelledError).cause).toBe(reason);
  expect(projectAnalysisError(settled as AnalysisCancelledError).code).toBe(
    "cancelled",
  );
  expect(vi.mocked(runOwnedCommand).mock.calls).toHaveLength(launches);
  expect((first as ProviderCleanupError).cleanupIncomplete).toBe(true);
  gate.release();
  expect(await judge.close()).toMatchObject({ verified: true });
  expect((first as ProviderCleanupError).cleanupIncomplete).toBe(false);
});
