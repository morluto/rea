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
  return observation.cleanup_owner === undefined;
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
  let cleanupFailure = null;
  if (failure?.cleanupOwner !== undefined) {
    try {
      const result = await failure.cleanupOwner.stop();
      cleanupFailure =
        result.status === "incomplete"
          ? (result.reason ?? result.status)
          : null;
    } catch (cause) {
      cleanupFailure = String(cause);
    }
  }
  const retainedOwner = keepsCleanupOwner(failure, cleanupFailure)
    ? failure.cleanupOwner
    : null;
  if (failure !== null && guard === null)
    guard =
      failure.reason === "timeout"
        ? "worker-wall-time-budget"
        : failure.reason === "output-limit"
          ? "worker-output-budget"
          : "worker-launch-failure";
  let remaining = [];
  try {
    remaining = (
      await processes(commands, new AbortController().signal)
    ).filter((row) => known.has(row.identity));
  } catch (error) {
    samplingError ??= String(error);
  }
  try {
    await commands.close();
  } catch (error) {
    cleanupFailure ??= `sampler: ${String(error)}`;
  }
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
  if (retainedOwner !== null)
    Object.defineProperty(observation, "cleanup_owner", {
      value: retainedOwner,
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
