import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createVerifierCommands } from "../../scripts/lib/verify-commands.mjs";
const now = () => performance.now();
const SAMPLE_COMMAND_TIMEOUT_MS = 5000;

export function processCpuSeconds(value) {
  const [days, clock] = value.includes("-") ? value.split("-") : ["0", value];
  return (
    Number(days) * 86400 +
    clock.split(":").reduce((total, part) => total * 60 + Number(part), 0)
  );
}

function parseProcesses(output) {
  return output
    .trim()
    .split("\n")
    .map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      assert(match, "Unexpected ps output");
      return {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        rss_kib: Number(match[3]),
        cpu_seconds: processCpuSeconds(match[4]),
        identity: `${match[1]}:${match[5]}`,
      };
    });
}

const pause = (ms, signal) =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });

async function processes(commands, signal) {
  const { stdout } = await commands.exec(
    "ps",
    ["-axo", "pid=,ppid=,rss=,time=,lstart="],
    { signal, timeout: SAMPLE_COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  );
  return parseProcesses(stdout);
}

function profileSnapshot(config, samples, cpu, remaining) {
  return {
    method: "ps PID/PPID ancestry with retained pid+lstart identities",
    requested_interval_ms: config.sample_interval_ms,
    actual_max_interval_ms: samples
      .slice(1)
      .reduce(
        (max, sample, index) =>
          Math.max(max, sample.elapsed_ms - samples[index].elapsed_ms),
        0,
      ),
    peak_sampled_family_rss_kib: Math.max(
      0,
      ...samples.map((sample) => sample.rss_kib),
    ),
    observed_family_cpu_seconds_lower_bound: [...cpu.values()].reduce(
      (sum, value) => sum + value,
      0,
    ),
    remaining_observed_processes: remaining,
    samples,
    limitations: [
      "RSS is sampled, not a kernel high-water mark; short-lived or between-sample peaks can be missed",
      "Summed RSS double-counts shared pages; family CPU omits unobserved short-lived children",
      "The separate benchmark supervisor, oracle, ps sampler and OS file cache are excluded",
      "CPU values from ps are rounded; sampling perturbs execution; no hard OS memory cap is installed",
    ],
  };
}

export function keepsCleanupOwner(failure, cleanupFailure) {
  return failure?.cleanupOwner !== undefined && cleanupFailure !== null;
}

export function nextRoundAllowed(observation) {
  return retainedCleanupOwners(observation).length === 0;
}

export function retainedCleanupOwners(observation) {
  return [
    ["worker", observation.cleanup_owner, "stop"],
    ["sampler", observation.sampler_owner, "close"],
    ["acquisition", observation.acquisition_owner, "close"],
  ].filter(([, owner]) => owner !== undefined);
}

export async function acquisitionOwner(cause) {
  if (cause === null || cause === undefined) return null;
  const { retainOwnedCommandCleanup } =
    await import("../../dist/providers/OwnedCommandCleanup.js");
  const { ArtifactResourceScope } =
    await import("../../dist/resources/ArtifactResourceScope.js");
  const scope = new ArtifactResourceScope();
  let retained;
  try {
    retained = retainOwnedCommandCleanup(
      cause,
      scope.forCloseOwners(),
      "benchmark-worker",
      "node",
    ).length;
  } catch {
    retained = 0;
  }
  return retained > 0 ? scope : null;
}

export async function measuredWorker(
  config,
  entrypoint,
  root,
  dependencies = {},
) {
  const { prepareOwnedCommand, runOwnedCommand } =
    await import("../../dist/process/OwnedCommand.js");
  const { spawnOwnedProviderProcess } =
    await import("../../dist/process/ProviderProcess.js");
  const started = now();
  const known = new Set(),
    cpu = new Map(),
    samples = [];
  let samplingError = null,
    guard = null,
    busy = false,
    leader = null,
    failure = null,
    commands = null;
  const controller = new AbortController();
  const sampler = new AbortController();
  function stop(reason) {
    if (guard !== null) return;
    guard = reason;
    controller.abort(new Error(`benchmark guard: ${reason}`));
  }
  async function sample(signal) {
    if (busy) return;
    busy = true;
    try {
      const rows = await processes(commands, signal),
        family = new Set(leader === null ? [] : [leader]);
      let changed = true;
      while (changed) {
        changed = false;
        for (const row of rows)
          if (
            !family.has(row.pid) &&
            (family.has(row.ppid) || known.has(row.identity))
          ) {
            family.add(row.pid);
            changed = true;
          }
      }
      const live = rows.filter((row) => family.has(row.pid));
      for (const row of live) {
        known.add(row.identity);
        cpu.set(
          row.identity,
          Math.max(cpu.get(row.identity) ?? 0, row.cpu_seconds),
        );
      }
      const rss = live.reduce((sum, row) => sum + row.rss_kib, 0);
      samples.push({
        elapsed_ms: now() - started,
        rss_kib: rss,
        process_count: live.length,
      });
      if (rss > config.max_rss_mib * 1024) stop("sampled-family-rss-budget");
    } catch (error) {
      if (!signal.aborted) {
        samplingError = String(error);
        stop("sampler-failure");
      }
    } finally {
      busy = false;
    }
  }
  commands = await (dependencies.createCommands ?? createVerifierCommands)();
  const sampling = (async () => {
    while (!sampler.signal.aborted) {
      await sample(sampler.signal);
      await pause(config.sample_interval_ms, sampler.signal);
    }
  })();
  let snapshot = null;
  try {
    await prepareOwnedCommand(controller.signal);
    snapshot = await runOwnedCommand(
      {
        command: process.execPath,
        arguments: [entrypoint, "--worker", JSON.stringify(config)],
        cwd: root,
        hostEnvironment: process.env,
        expectedCommand: null,
        runId: `rea-droidasc-benchmark-${randomUUID()}`,
        sweepTokenOwnedProcesses: true,
      },
      {
        timeoutMs: config.timeout_ms,
        diagnosticBytes: {
          stdout: config.max_output_bytes,
          stderr: 1024 * 1024,
        },
        acceptNonZeroExit: true,
      },
      {
        signal: controller.signal,
        launcher: async (input) => {
          const spawned = await spawnOwnedProviderProcess(input);
          leader = spawned.ownership.leaderPid;
          return spawned;
        },
      },
    );
  } catch (cause) {
    failure = cause;
    snapshot ??= cause?.snapshot ?? null;
  } finally {
    sampler.abort();
    await sampling;
  }
  const cleanupFailures = [];
  if (failure?.cleanupOwner !== undefined) {
    try {
      const result = await failure.cleanupOwner.stop();
      if (result.status === "incomplete")
        cleanupFailures.push(result.reason ?? result.status);
    } catch (cause) {
      cleanupFailures.push(String(cause));
    }
  }
  const retainedOwner = keepsCleanupOwner(
    failure,
    cleanupFailures.length === 0 ? null : cleanupFailures[0],
  )
    ? failure.cleanupOwner
    : null;
  if (failure !== null && guard === null)
    guard =
      failure.reason === "timeout"
        ? "worker-wall-time-budget"
        : failure.reason === "output-limit"
          ? "worker-output-budget"
          : "worker-launch-failure";
  const retainedAcquisition = await acquisitionOwner(failure);
  if (retainedAcquisition !== null)
    cleanupFailures.push("process ownership inspection cleanup retained");
  let remaining = null;
  try {
    remaining = (
      await processes(commands, new AbortController().signal)
    ).filter((row) => known.has(row.identity));
  } catch (error) {
    samplingError ??= String(error);
  }
  if (remaining === null)
    cleanupFailures.push("final process inventory unavailable");
  let retainedSampler = null;
  try {
    await commands.close();
  } catch (error) {
    cleanupFailures.push(`sampler: ${String(error)}`);
    retainedSampler = commands;
  }
  const cleanupFailure =
    cleanupFailures.length === 0 ? null : cleanupFailures.join("; ");
  const elapsed = now() - started;
  let result = null,
    parseError = null;
  const text = snapshot?.stdout.text ?? "";
  try {
    result = JSON.parse(text);
  } catch (error) {
    parseError = String(error);
  }
  const observation = {
    ...config,
    completion: {
      code: snapshot?.exitCode ?? null,
      signal: snapshot?.signal ?? null,
    },
    wall_ms: elapsed,
    guard,
    worker_failure: failure === null ? null : String(failure),
    cleanup_failure: cleanupFailure,
    sampling_error: samplingError,
    parse_error: parseError,
    result,
    stderr: snapshot?.stderr.text ?? "",
    stderr_truncated: snapshot?.diagnosticTruncated === true,
    profile: profileSnapshot(config, samples, cpu, remaining),
  };
  for (const [name, owner] of [
    ["cleanup_owner", retainedOwner],
    ["sampler_owner", retainedSampler],
    ["acquisition_owner", retainedAcquisition],
  ])
    if (owner !== null)
      Object.defineProperty(observation, name, {
        value: owner,
        enumerable: false,
      });
  return observation;
}

export async function profileSelfTest() {
  const directory = await mkdtemp(join(tmpdir(), "rea-droidasc-profile-"));
  try {
    const completing = join(directory, "completing.mjs"),
      stalling = join(directory, "stalling.mjs");
    await writeFile(
      completing,
      "process.stdout.write(JSON.stringify({ ok: true }), () => process.exit(0));\n",
    );
    await writeFile(
      stalling,
      'process.on("SIGTERM", () => {});\nsetTimeout(() => process.exit(0), 8000);\nsetInterval(() => {}, 1000);\nprocess.stderr.write("stalled-worker-marker\\n");\n',
    );
    const config = {
      max_output_bytes: 1024 * 1024,
      max_rss_mib: 4096,
      sample_interval_ms: 25,
      timeout_ms: 60000,
    };
    const complete = await measuredWorker(config, completing, directory);
    assert.equal(
      complete.guard,
      null,
      "A completing worker runs without a guard",
    );
    assert.equal(
      complete.completion.code,
      0,
      "A completing worker exits cleanly",
    );
    assert.deepEqual(
      complete.result,
      { ok: true },
      "Owned worker stdout is captured",
    );
    assert.equal(
      complete.profile.remaining_observed_processes.length,
      0,
      "No owned process remains after completion",
    );
    const started = now();
    const stalled = await measuredWorker(
      { ...config, timeout_ms: 500 },
      stalling,
      directory,
    );
    const elapsed = now() - started;
    assert.equal(
      stalled.guard,
      "worker-wall-time-budget",
      "The wall-time guard is recorded",
    );
    assert.match(
      stalled.stderr,
      /stalled-worker-marker/u,
      "A guarded round keeps the worker's captured diagnostics",
    );
    assert(
      stalled.completion.code !== null || stalled.completion.signal !== null,
      "A guarded round keeps the worker's exit outcome",
    );
    assert.notEqual(
      stalled.completion.code,
      0,
      "A guarded worker does not report success",
    );
    let active = 0,
      peak = 0,
      calls = 0,
      closed = 0;
    const table = "  1     0  100 0:00.01 Mon Dec 21 10:00:00 2026\n";
    const slowSampler = {
      exec: async (_command, _arguments_, options) => {
        calls += 1;
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(done, 300);
          options.signal.addEventListener("abort", done, { once: true });
          if (options.signal.aborted) done();
        });
        active -= 1;
        return { stdout: table, stderr: "" };
      },
      close: async () => {
        closed += 1;
      },
    };
    const slowStarted = now();
    const slow = await measuredWorker(
      { ...config, timeout_ms: 150, sample_interval_ms: 5 },
      stalling,
      directory,
      { createCommands: async () => slowSampler },
    );
    const slowElapsed = now() - slowStarted;
    assert.equal(
      slow.guard,
      "worker-wall-time-budget",
      "A slow sampler does not hold back the wall-time guard",
    );
    assert(
      slowElapsed < 4000,
      `A slow sampler must not delay the guarded stop (${String(slowElapsed)} ms)`,
    );
    assert.equal(peak, 1, "Samples never overlap");
    assert.equal(closed, 1, "The sampler command owner is closed once");
    assert.equal(
      slow.sampling_error,
      null,
      "An aborted slow sample is not a sampler failure",
    );
    assert.equal(
      slow.sampler_owner,
      undefined,
      "A closed sampler owner is not retained",
    );
    let failedCloses = 0;
    const failingClose = {
      exec: slowSampler.exec,
      close: async () => {
        failedCloses += 1;
        throw new Error("sampler-cleanup-failed");
      },
    };
    const samplerFailure = await measuredWorker(
      { ...config, timeout_ms: 5000 },
      completing,
      directory,
      { createCommands: async () => failingClose },
    );
    assert.match(
      samplerFailure.cleanup_failure,
      /sampler: Error: sampler-cleanup-failed/u,
      "A failed sampler close is reported",
    );
    assert.equal(
      samplerFailure.sampler_owner,
      failingClose,
      "A failed sampler close keeps its owner",
    );
    assert.equal(
      samplerFailure.cleanup_owner,
      undefined,
      "A cleaned worker keeps no owner",
    );
    assert.equal(
      nextRoundAllowed(samplerFailure),
      false,
      "An unclosed sampler owner stops further rounds",
    );
    assert.equal(failedCloses, 1, "The sampler owner is closed once per round");
    assert.equal(
      JSON.parse(JSON.stringify(samplerFailure)).sampler_owner,
      undefined,
      "A retained sampler owner is not serialized",
    );
    const seen = [];
    const failingInventory = {
      exec: async (_command, _arguments_, options) => {
        seen[0] ??= options.signal;
        if (options.signal !== seen[0])
          throw new Error("inventory unavailable");
        return { stdout: table, stderr: "" };
      },
      close: async () => {},
    };
    const unknown = await measuredWorker(
      { ...config, sample_interval_ms: 1, timeout_ms: 5000 },
      completing,
      directory,
      { createCommands: async () => failingInventory },
    );
    assert.ok(seen.length === 1, "The sampler ran before the final inventory");
    assert.match(
      unknown.sampling_error,
      /inventory unavailable/u,
      "A failed final inventory is reported",
    );
    assert.equal(
      unknown.profile.remaining_observed_processes,
      null,
      "A failed final inventory is not an empty process list",
    );
    assert.match(
      unknown.cleanup_failure,
      /final process inventory unavailable/u,
      "A failed final inventory fails the round",
    );
    assert.equal(
      stalled.profile.remaining_observed_processes.length,
      0,
      "A worker that absorbs SIGTERM is still cleaned up",
    );
    assert.equal(
      complete.cleanup_owner,
      undefined,
      "A cleaned successful round retains no cleanup owner",
    );
    assert.equal(
      stalled.cleanup_owner,
      undefined,
      "A cleaned guarded round retains no cleanup owner",
    );
    assert.equal(
      nextRoundAllowed(complete),
      true,
      "A normal round allows the next round",
    );
    assert.equal(
      nextRoundAllowed(stalled),
      true,
      "A cleaned guarded round still allows the next round",
    );
    const owner = { stop: async () => ({ status: "incomplete" }) };
    const incomplete = { guard: "worker-wall-time-budget" };
    Object.defineProperty(incomplete, "cleanup_owner", {
      value: owner,
      enumerable: false,
    });
    assert.equal(
      nextRoundAllowed(incomplete),
      false,
      "An outstanding cleanup owner stops further rounds",
    );
    assert.equal(
      keepsCleanupOwner({ cleanupOwner: owner }, "still-owned"),
      true,
      "An incomplete stop keeps its owner",
    );
    assert.equal(
      keepsCleanupOwner({ cleanupOwner: owner }, null),
      false,
      "A completed stop keeps no owner",
    );
    assert.equal(
      keepsCleanupOwner(new Error("launch"), "failed"),
      false,
      "A failure without an owner keeps no owner",
    );
    assert.equal(
      JSON.parse(JSON.stringify(incomplete)).cleanup_owner,
      undefined,
      "A retained owner is not serialized into recorded observations",
    );
    assert(
      elapsed < 8000,
      `The guarded stop must not wait for the worker's own exit (${String(elapsed)} ms)`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
