import { expect, it, onTestFinished, vi } from "vitest";
import { JavaScriptAnalysisWorker } from "./JavaScriptAnalysisWorker.js";
import { javaScriptWorkerSource } from "../../../tests/fixtures/javascriptWorkerSource.js";
import {
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisTimeoutError,
} from "../../domain/analysisErrorCore.js";
import { primaryAnalysisError } from "../../domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { spawnOwnedProviderProcess } from "../../process/ProviderProcess.js";
import { WorkerFrameSignal } from "../../process/WorkerFrameSignal.js";
import { EventEmitter } from "node:events";
import { phaseArrival } from "../../../tests/support/lifecycleHarness.js";
import { processHasStopped } from "../../../tests/support/process/observePosixProcess.js";

const file = javaScriptWorkerSource("app.mjs", "export const observed = 1;");
const budget = { nodes: 100, unknowns: 100 };

/** Launch a stand-in worker script under the real owned-process launcher. */
const standInWorker = (script: string) => {
  const pids: number[] = [];
  const spawned = phaseArrival();
  const launcher: typeof spawnOwnedProviderProcess = async (options) => {
    const owned = await spawnOwnedProviderProcess({
      ...options,
      arguments: ["-e", script],
    });
    if (owned.process.pid !== undefined) pids.push(owned.process.pid);
    spawned.arrive();
    return owned;
  };
  return { launcher, pids, spawned };
};

it("refuses a worker that emits facts before its ready frame and stops it", async () => {
  const fixture = standInWorker(
    `process.stdout.write(JSON.stringify({ kind: "phase", id: "00000000-0000-4000-8000-000000000000", phase: "parse" }) + "\\n"); setInterval(() => {}, 1000);`,
  );
  const worker = new JavaScriptAnalysisWorker(
    { heapMb: 128, timeoutMs: 30_000 },
    fixture.launcher,
  );
  onTestFinished(() => worker.close());

  const refused = await worker.analyze(file, budget);
  if (refused.ok) throw new Error("Expected a handshake refusal");
  const primary = primaryAnalysisError(refused.error.error);
  expect(primary).toBeInstanceOf(AnalysisOutputError);
  expect(refused.error.error.cleanupIncomplete).toBe(false);
  expect(worker.canReuse()).toBe(false);
  // The refusal itself stops the child; close() is only teardown.
  expect(fixture.pids).toHaveLength(1);
  expect(fixture.pids.length).toBeGreaterThan(0);
  for (const pid of fixture.pids)
    expect(await processHasStopped(pid)).toBe(true);
});

const expectWorkerTimeout = async (
  phase: "startup" | "parse",
  script: string,
): Promise<void> => {
  const fixture = standInWorker(script);
  const timeoutMs = 500;
  const worker = new JavaScriptAnalysisWorker(
    { heapMb: 128, timeoutMs },
    fixture.launcher,
  );
  onTestFinished(() => worker.close());

  // Hold the deadline clock until the worker is running or REA observes its
  // parse phase. A slow process launch must not decide what this test covers.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const announced = phaseArrival();
  const analysis = worker.analyze(file, budget, undefined, async (observed) => {
    expect(observed).toBe(phase);
    announced.arrive();
  });
  const reached = phase === "startup" ? fixture.spawned : announced;
  await reached.reached(analysis, phase);
  vi.advanceTimersByTime(timeoutMs);
  vi.useRealTimers();

  const refused = await analysis;
  if (refused.ok) throw new Error("Expected a source deadline");
  const primary = primaryAnalysisError(refused.error.error);
  expect(primary).toBeInstanceOf(AnalysisTimeoutError);
  expect(projectAnalysisError(primary)).toMatchObject({
    code: "provider_timeout",
    message: expect.stringContaining(`The last observed phase was ${phase}.`),
    details: { diagnostics: { phase } },
  });
  expect(refused.error.error.cleanupIncomplete).toBe(false);
  // The refusal itself stops the child; close() is only teardown.
  expect(fixture.pids).toHaveLength(1);
  expect(fixture.pids.length).toBeGreaterThan(0);
  for (const pid of fixture.pids)
    expect(await processHasStopped(pid)).toBe(true);
};

it("times out a worker whose ready frame never arrives and stops it", () =>
  expectWorkerTimeout("startup", "setInterval(() => {}, 1000);"));

it("reports the parse phase and stops the worker on timeout", () =>
  expectWorkerTimeout(
    "parse",
    String.raw`
      const { createInterface } = require("node:readline");
      const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
      send({ kind: "ready", heap_limit_bytes: process.versions.bun ? null : 128 * 1024 * 1024 });
      createInterface({ input: process.stdin }).once("line", (line) => {
        const { id } = JSON.parse(line);
        send({ kind: "phase", id, phase: "parse" });
      });
  `,
  ));

it("wakes a silent worker on an owned memory refusal before the deadline", async () => {
  const fixture = standInWorker("setInterval(() => {}, 1000);");
  let notify: (() => void) | undefined;
  const worker = new JavaScriptAnalysisWorker(
    { heapMb: 128, timeoutMs: 30_000 },
    async (options) => {
      const owned = await fixture.launcher(options);
      let reached = false;
      Object.defineProperty(owned.process, "memoryLimitReached", {
        get: () => reached,
      });
      if (!(owned.process instanceof EventEmitter))
        throw new Error("Expected an event-emitting worker");
      const child = owned.process;
      notify = () => {
        reached = true;
        child.emit("memory-limit");
      };
      return owned;
    },
  );
  onTestFinished(() => worker.close());
  const waiting = phaseArrival();
  const original = WorkerFrameSignal.prototype.wait;
  const wait = vi
    .spyOn(WorkerFrameSignal.prototype, "wait")
    .mockImplementation(function (this: WorkerFrameSignal, signal) {
      const pending = original.call(this, signal);
      waiting.arrive();
      return pending;
    });
  onTestFinished(() => {
    wait.mockRestore();
  });
  const analysis = worker.analyze(file, budget);
  await waiting.reached(analysis, "silent worker waiting for a frame");
  if (notify === undefined) throw new Error("Worker was not launched");
  notify();
  const refused = await analysis;
  if (refused.ok) throw new Error("Expected a memory refusal");
  const primary = primaryAnalysisError(refused.error.error);
  expect(primary).toBeInstanceOf(AnalysisResourceConstraintError);
  expect(primary).toMatchObject({ resource: "memory" });
  expect(refused.error.error.cleanupIncomplete).toBe(false);
});
