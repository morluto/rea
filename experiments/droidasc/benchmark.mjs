import assert from "node:assert/strict";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { writeFile, mkdir, stat, mkdtemp, rm } from "node:fs/promises";
import os, { tmpdir } from "node:os";
import { dirname, isAbsolute, resolve, join } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  hashFile,
  oracle,
  verifyAscClassOracle,
  oracleSelfTest,
} from "./benchmark-oracle.mjs";
import { createVerifierCommands } from "../../scripts/lib/verify-commands.mjs";
import {
  measuredWorker,
  nextRoundAllowed,
  retainedCleanupOwners,
  processCpuSeconds,
  profileSelfTest,
} from "./benchmark-profile.mjs";

const SELF = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(SELF), "../..");
const now = () => performance.now();
const json = (value) => JSON.stringify(value, null, 2) + "\n";

export function exactClassHits(names, query) {
  return names.filter((name) => name === query).sort();
}

async function runtimeFingerprint() {
  const paths = [
    "dist/application/android/AndroidAnalysisService.js",
    "dist/android/JadxProvider.js",
    "dist/android/AscProvider.js",
    "dist/android/AscProtocol.js",
    "dist/android/AscConfiguration.js",
    "dist/composition/android.js",
    "dist/application/android/AndroidBackendRouter.js",
    "bridge/android/ReaJadxBridge.java",
    "bridge/android/rea_asc.py",
    "experiments/droidasc/benchmark.mjs",
    "experiments/droidasc/benchmark-oracle.mjs",
    "experiments/droidasc/benchmark-profile.mjs",
  ];
  return await Promise.all(
    paths.map(async (path) => ({
      path,
      sha256: await hashFile(join(ROOT, path)),
    })),
  );
}

function options(args) {
  const selected = {};
  for (let index = 0; index < args.length; index += 2) {
    assert(
      args[index]?.startsWith("--") && args[index + 1] !== undefined,
      "Each option requires a value",
    );
    selected[args[index].slice(2)] = args[index + 1];
  }
  return selected;
}

async function worker(config) {
  const started = now(),
    phases = [],
    results = [];
  let provider,
    service,
    closeError = null,
    failure = null;
  const phase = async (name, action) => {
    const at = now(),
      usage = process.cpuUsage();
    try {
      return await action();
    } finally {
      const used = process.cpuUsage(usage),
        end = now();
      phases.push({
        name,
        start_ms: at - started,
        end_ms: end - started,
        wall_ms: end - at,
        worker_cpu_seconds: (used.user + used.system) / 1e6,
      });
    }
  };
  const cancellation = new AbortController();
  process.once("SIGTERM", () =>
    cancellation.abort(new Error("benchmark guard cancelled workflow")),
  );
  try {
    const { AndroidAnalysisService } =
      await import("../../dist/application/android/AndroidAnalysisService.js");
    assert(["asc", "jadx"].includes(config.backend), "Choose jadx or asc");
    const { createAndroidAnalysisProvider } =
      await import("../../dist/composition/android.js");
    provider = createAndroidAnalysisProvider({
      ...process.env,
      REA_JADX_MCP_JAR: config.jadx_jar,
      JAVA_HOME: config.java_home,
      REA_JADX_HEAP_MIB: String(config.jadx_heap_mib),
      REA_JADX_OPERATION_TIMEOUT_MS: String(config.timeout_ms),
      ...(config.python === undefined ? {} : { REA_ASC_PYTHON: config.python }),
      REA_ASC_OPERATION_TIMEOUT_MS: String(config.timeout_ms),
      REA_ASC_MAX_APK_BYTES: String(config.max_apk_bytes),
      REA_ASC_MAX_DEX_BYTES: String(config.max_dex_bytes),
      REA_ASC_MAX_OUTPUT_BYTES: String(config.max_output_bytes),
    });
    service = new AndroidAnalysisService(provider);
    phases.push({
      name: "worker-import-and-construction",
      start_ms: 0,
      end_ms: now() - started,
      wall_ms: now() - started,
    });
    for (let index = 0; index <= config.warm_runs; index++) {
      const value = await phase(
        index === 0 ? "first-query-in-fresh-worker" : `repeat-query-${index}`,
        () => searchClassPages(service, config, cancellation.signal),
      );
      results.push(value);
      if (!value.ok) break;
    }
  } catch (error) {
    failure = { message: String(error), stack: error?.stack ?? null };
  } finally {
    if (provider) {
      try {
        await phase("provider-close", () => provider.close());
      } catch (error) {
        closeError = String(error);
      }
    }
  }
  const usage = process.resourceUsage();
  process.stdout.write(
    JSON.stringify({
      backend: config.backend,
      phases,
      results,
      failure,
      close_error: closeError,
      worker_cpu_seconds: (usage.userCPUTime + usage.systemCPUTime) / 1e6,
      worker_max_rss_kib: usage.maxRSS,
      reuse:
        config.backend === "jadx"
          ? "One real REA AndroidAnalysisService/JadxProvider; repeated queries reuse its validated retained JVM session"
          : "One real REA AndroidAnalysisService/AscProvider with a fresh Python worker per request; only the Node service is warm",
      phase_limitations: [
        "First query combines target admission, input hashing, provider/engine initialization, indexing, projection and Evidence; these internal subphases are not independently instrumented",
        "Per-phase CPU covers the Node worker only; use sampled family total for the engine plus worker",
      ],
    }),
  );
  if (failure || closeError) process.exitCode = 1;
}

function checkedResult(observation, query, expected, independent) {
  assert.equal(observation.guard, null, "No benchmark resource stop");
  assert.equal(observation.completion.code, 0, "Worker exit status");
  assert.equal(observation.parse_error, null, "Worker JSON");
  assert.equal(
    observation.sampling_error,
    null,
    "Process sampling stayed available",
  );
  assert(Array.isArray(observation.profile.remaining_observed_processes));
  assert.equal(
    observation.profile.remaining_observed_processes.length,
    0,
    "No observed descendants remain",
  );
  assert.equal(observation.result.failure, null, "Worker workflow");
  assert.equal(observation.result.close_error, null, "Provider cleanup");
  assert.equal(
    observation.cleanup_failure ?? null,
    null,
    "Owned benchmark worker cleanup",
  );
  const checked = observation.result.results.map((value) => {
    assert(value.ok, `Provider error: ${JSON.stringify(value.error)}`);
    assert.equal(
      value.value.subject.identity.sha256,
      observation.sha256,
      "Evidence APK SHA-256",
    );
    assert.equal(
      value.value.provider.id,
      observation.backend,
      "Selected provider identity",
    );
    const normalized = value.aggregate.normalized_result;
    assert.equal(normalized.coverage, "complete");
    assert.equal(
      value.later_pages.length,
      value.aggregate.pages.length - 1,
      "Every page after the first is archived as its own Evidence",
    );
    assert.equal(
      value.value.normalized_result.matches.length,
      value.aggregate.pages[0].matches,
      "The archived Evidence is the unmodified first page",
    );
    const names = normalized.matches,
      total = normalized.total_classes,
      identity = value.value.provider;
    const scope =
      observation.backend === "jadx"
        ? "JADX bridge class inventory; not guaranteed to equal raw DEX class_def inventory"
        : "Raw root-DEX class_def definitions; not equivalent to JADX's rewritten/top-level inventory";
    const hits = exactClassHits(names, query);
    if (observation.backend === "asc")
      assert.deepEqual(
        [...names].sort(),
        verifyAscClassOracle(value.value.raw_result, independent, query),
        "Normalized ASC query agrees with source definitions",
      );
    assert.deepEqual(
      hits,
      expected,
      "Exact selected class agrees with independent DEX class_def oracle",
    );
    return {
      exact_hits: hits,
      returned_matches: names,
      reported_inventory_total: total,
      scope,
      provider: identity,
    };
  });
  assert.equal(
    checked.length,
    observation.warm_runs + 1,
    "All requested repeats completed",
  );
  return checked;
}

export function mergedPageCoverage(pages, requested) {
  const last = pages.length - 1;
  const results = pages.map((page) => page.normalized_result);
  if (results[last].next_offset !== null || pages.length < 2) {
    return {
      coverage: results[last].coverage,
      reason: results[last].next_offset !== null ? "unfinished" : "single-page",
    };
  }
  const reason = results.some(
    (result, index) =>
      result.total_classes !== results[0].total_classes ||
      (index < last &&
        (result.next_offset <= requested[index] ||
          result.next_offset !== requested[index] + result.matches.length)),
  )
    ? "discontinuous"
    : null;
  return {
    coverage: reason === null ? "complete" : results[last].coverage,
    reason,
  };
}

export async function searchClassPages(service, config, signal) {
  const request = (offset) =>
    service.execute(
      "search_android_classes",
      offset === undefined
        ? { path: config.apk, query: config.query, backend: config.backend }
        : {
            path: config.apk,
            query: config.query,
            backend: config.backend,
            offset,
          },
      { signal },
    );
  const first = await request();
  if (!first.ok) return first;
  const pages = [first.value];
  const requested = [0];
  const matches = [...first.value.normalized_result.matches];
  let page = first.value;
  let previous = 0;
  while (page.normalized_result.next_offset !== null) {
    const offset = page.normalized_result.next_offset;
    if (offset <= previous || pages.length >= 4096) break;
    const next = await request(offset);
    if (!next.ok) return next;
    pages.push(next.value);
    requested.push(offset);
    matches.push(...next.value.normalized_result.matches);
    previous = offset;
    page = next.value;
  }
  return {
    ok: true,
    value: first.value,
    later_pages: pages.slice(1),
    aggregate: {
      normalized_result: {
        ...page.normalized_result,
        ...mergedPageCoverage(pages, requested),
        matches,
        next_offset: page.normalized_result.next_offset,
      },
      pages: pages.map(({ normalized_result: result }) => ({
        matches: result.matches.length,
        coverage: result.coverage,
        next_offset: result.next_offset,
      })),
    },
  };
}

export function resolveBenchmarkPython(selected, environment, backends) {
  if (!backends.includes("asc")) return undefined;
  const source = selected.python !== undefined ? "--python" : "REA_ASC_PYTHON";
  const python = selected.python ?? environment.REA_ASC_PYTHON;
  if (python === undefined)
    throw new Error(
      "ASC benchmark requires --python /absolute/path/to/python or REA_ASC_PYTHON, or select --backends jadx to skip ASC.",
    );
  if (python.length === 0 || !isAbsolute(python) || python.includes("\0"))
    throw new Error(
      `${source} must select one explicit absolute Python executable path without NUL characters.`,
    );
  try {
    accessSync(python, fsConstants.X_OK);
    if (!statSync(python).isFile()) throw new Error("not a regular file");
  } catch (cause) {
    throw new Error(
      `${source} is not an existing executable regular Python file: ${python}`,
      { cause },
    );
  }
  return python;
}

export function benchmarkConfiguration(
  selected,
  target,
  environment = process.env,
) {
  const { apk, before, query, descriptor } = target;
  const rounds = Number(selected.rounds ?? 3),
    backends = (selected.backends ?? "asc,jadx").split(",");
  const python = resolveBenchmarkPython(selected, environment, backends);
  const config = {
    apk,
    sha256: before,
    query,
    descriptor,
    ...(python === undefined ? {} : { python }),
    jadx_jar: resolve(
      selected["jadx-jar"] ??
        "_reference/apk-integration/jadx-headless-mcp-0.7.1-all.jar",
    ),
    java_home: selected["java-home"] ?? environment.JAVA_HOME,
    jadx_heap_mib: Number(selected["jadx-heap-mib"] ?? 2048),
    max_apk_bytes: Number(selected["max-apk-bytes"] ?? 256 * 1024 * 1024),
    max_dex_bytes: Number(selected["max-dex-bytes"] ?? 512 * 1024 * 1024),
    max_output_bytes: Number(selected["max-output-bytes"] ?? 32 * 1024 * 1024),
    max_rss_mib: Number(selected["max-rss-mib"] ?? 4096),
    timeout_ms: Number(selected["timeout-ms"] ?? 300000),
    sample_interval_ms: Number(selected["sample-interval-ms"] ?? 25),
    warm_runs: Number(selected["warm-runs"] ?? 2),
  };
  for (const value of [
    rounds,
    config.warm_runs,
    config.sample_interval_ms,
    config.timeout_ms,
    config.max_apk_bytes,
    config.max_dex_bytes,
    config.max_output_bytes,
    config.max_rss_mib,
    config.jadx_heap_mib,
  ])
    assert(
      Number.isSafeInteger(value) && value > 0,
      "Positive integral benchmark options",
    );
  assert(rounds >= 3, "At least three alternating rounds are required");
  return { config, rounds, backends };
}

export const needsJadxJar = (backends) => backends.includes("jadx");

const GIT_COMMAND_TIMEOUT_MS = 10000;

export async function gitRevision(
  commands,
  timeoutMs = GIT_COMMAND_TIMEOUT_MS,
) {
  const { stdout } = await commands.exec("git", ["rev-parse", "HEAD"], {
    cwd: ROOT,
    timeout: timeoutMs,
  });
  return stdout.trim();
}

async function initialSummary(config, selected, sample, backends, commands) {
  const { info, independent, expected } = sample;
  const { apk, sha256: before, query, descriptor } = config;
  return {
    schema_version: 1,
    started_at: new Date().toISOString(),
    revision: await gitRevision(commands),
    harness_sha256: await hashFile(SELF),
    environment: {
      platform: process.platform,
      architecture: process.arch,
      os_release: os.release(),
      cpu_model: os.cpus()[0]?.model ?? null,
      logical_cpus: os.cpus().length,
      total_memory_bytes: os.totalmem(),
      node: process.version,
    },
    sample: {
      path: apk,
      sha256: before,
      bytes: info.size,
      source_url: selected["source-url"] ?? null,
    },
    task: {
      description:
        "Discover one exact named top-level class using the provider's substring query then exact selection; compare identical oracle-confirmed hits, not unequal whole class inventories",
      query,
      descriptor,
      expected_exact_hits: expected,
      oracle_raw_definition_count: independent.dexes.reduce(
        (sum, dex) => sum + dex.descriptors.length,
        0,
      ),
      oracle_dexes: independent.dexes.map(
        ({ descriptors: _descriptors, ...identity }) => identity,
      ),
    },
    cache_conditions: [
      "Fresh Node worker and provider for every recorded backend/round",
      "JADX repeat queries reuse the same retained JVM; ASC reuse is reported by its worker and observable process samples",
      "OS disk/page caches are NOT flushed; fresh-process does not mean cold filesystem cache",
      "Backend order alternates each round; sampler and host load may affect timings",
    ],
    jadx_jar_sha256: needsJadxJar(backends)
      ? await hashFile(config.jadx_jar)
      : null,
    runtime_fingerprint_scope:
      "Selected built/shared-service/provider and bridge entrypoints, not the entire transitive dependency tree or executed-byte identity",
    runtime_file_hashes_before: await runtimeFingerprint(),
    runs: [],
    complete: false,
    failures: [],
  };
}

async function recordRun(config, summary, output, independent) {
  assert.equal(
    await hashFile(config.apk),
    config.sha256,
    "APK unchanged before each run",
  );
  const rawFile = `${config.round}-${config.backend}.json`;
  process.stderr.write(
    `round ${config.round} ${config.backend}: ${config.apk}\n`,
  );
  const observation = await measuredWorker(config, SELF, ROOT);
  return writingObservation(
    observation,
    summary,
    { round: config.round, backend: config.backend },
    async () => {
      await writeFile(join(output, rawFile), json(observation));
      let correctness = null,
        failure = null;
      try {
        assert.deepEqual(
          await runtimeFingerprint(),
          summary.runtime_file_hashes_before,
          "Benchmark runtime entrypoint files unchanged during runs",
        );
        await verifyArchivedPages(observation);
        correctness = checkedResult(
          observation,
          config.query,
          summary.task.expected_exact_hits,
          independent,
        );
      } catch (error) {
        failure = String(error);
        summary.failures.push({
          round: config.round,
          backend: config.backend,
          failure,
        });
      }
      summary.runs.push({
        backend: config.backend,
        round: config.round,
        raw_file: rawFile,
        wall_ms: observation.wall_ms,
        phases: observation.result?.phases ?? [],
        peak_sampled_family_rss_kib:
          observation.profile.peak_sampled_family_rss_kib,
        observed_family_cpu_seconds_lower_bound:
          observation.profile.observed_family_cpu_seconds_lower_bound,
        correctness,
        failure,
      });
      summary.sample.sha256_after = await hashFile(config.apk);
      assert.equal(
        summary.sample.sha256_after,
        config.sha256,
        "APK unchanged after each run",
      );
      await writeFile(join(output, "summary.json"), json(summary));
      return observation;
    },
  );
}

export async function releaseObservedCleanup(observation) {
  const owners = observation === null ? [] : retainedCleanupOwners(observation);
  if (owners.length === 0) return;
  const summary = { failures: [] };
  const record = await settleRetainedCleanup(
    { round: 0, backend: "self-test", owners },
    summary,
  );
  assert.equal(
    record.status,
    "closed",
    summary.failures.map((failure) => failure.failure).join("; "),
  );
}

export async function verifyArchivedPages(observation) {
  const { parseEvidence } = await import("../../dist/domain/evidence.js");
  const read = (record) =>
    parseEvidence(JSON.parse(JSON.stringify(record))).normalized_result;
  for (const value of observation.result?.results ?? []) {
    if (!value.ok) continue;
    const archived = [value.value, ...value.later_pages].map(read);
    const ordered = archived.flatMap((result) => result.matches);
    const aggregate = value.aggregate.normalized_result;
    assert.deepEqual(
      ordered,
      aggregate.matches,
      "Archived pages reproduce the aggregate matches in page order",
    );
    assert.equal(archived.length, value.aggregate.pages.length);
    for (const [index, result] of archived.entries()) {
      assert.equal(result.total_classes, aggregate.total_classes);
      if (index < archived.length - 1)
        assert.equal(
          result.next_offset,
          archived
            .slice(0, index + 1)
            .reduce((sum, page) => sum + page.matches.length, 0),
          "Archived pages are contiguous",
        );
    }
    assert.equal(archived.at(-1).next_offset, aggregate.next_offset);
  }
}

export async function writingObservation(observation, summary, context, write) {
  const owners = retainedCleanupOwners(observation);
  try {
    return await write();
  } catch (error) {
    if (owners.length > 0)
      await settleRetainedCleanup({ ...context, owners }, summary);
    throw error;
  }
}

export async function settleRetainedCleanup(retained, summary) {
  const record = {
    round: retained.round,
    backend: retained.backend,
    owners: [],
  };
  summary.retained_cleanup = record;
  for (const [kind, owner, action] of retained.owners) {
    try {
      const result = await owner[action]();
      const incomplete = action === "stop" && result.status === "incomplete";
      record.owners.push({
        kind,
        status: incomplete ? "incomplete" : "closed",
        reason: action === "stop" ? (result.reason ?? null) : null,
      });
      if (incomplete)
        summary.failures.push({
          round: retained.round,
          backend: retained.backend,
          failure: `Owned benchmark ${kind} cleanup remains incomplete.`,
        });
    } catch (cause) {
      record.owners.push({ kind, status: "failed", reason: String(cause) });
      summary.failures.push({
        round: retained.round,
        backend: retained.backend,
        failure: `Owned benchmark ${kind} cleanup failed: ${String(cause)}`,
      });
    }
  }
  record.status = record.owners.some((owner) => owner.status !== "closed")
    ? "incomplete"
    : "closed";
  return record;
}

async function main(selected) {
  assert(
    selected.apk && selected.query && selected.output,
    "Usage: node benchmark.mjs --apk ABS --query dotted.TopLevelClass --output ABS [--python PYTHON --jadx-jar ABS --java-home ABS --rounds 3 --warm-runs 2 --backends asc,jadx]",
  );
  const apk = resolve(selected.apk),
    output = resolve(selected.output),
    query = selected.query;
  assert(
    !query.includes("$") && query.includes("."),
    "Select an exact named top-level class, not an inner class",
  );
  await mkdir(output, { recursive: true });
  const before = await hashFile(apk),
    info = await stat(apk),
    descriptor = `L${query.replaceAll(".", "/")};`;
  if (selected["expected-sha256"])
    assert.equal(
      before,
      selected["expected-sha256"],
      "Caller-pinned APK digest",
    );
  const { config, rounds, backends } = benchmarkConfiguration(selected, {
    apk,
    before,
    query,
    descriptor,
  });
  assert(
    info.size <= config.max_apk_bytes,
    "APK byte budget before oracle allocation",
  );
  const independent = await oracle(apk, config.max_dex_bytes);
  const expected = independent.dexes
    .flatMap((dex) => dex.descriptors.filter((value) => value === descriptor))
    .map(() => query)
    .sort();
  assert(
    expected.length > 0,
    "Selected exact class must exist in independent DEX oracle",
  );
  await writeFile(join(output, "oracle.json"), json(independent));
  const commands = await createVerifierCommands();
  let summary;
  try {
    summary = await initialSummary(
      config,
      selected,
      { info, independent, expected },
      backends,
      commands,
    );
  } finally {
    await commands.close();
  }
  await writeFile(join(output, "summary.json"), json(summary));
  let retained = null;
  for (let round = 0; round < rounds && retained === null; round++) {
    const order = round % 2 === 0 ? backends : [...backends].reverse();
    for (const backend of order) {
      const observation = await recordRun(
        { ...config, backend, round: round + 1 },
        summary,
        output,
        independent,
      );
      if (!nextRoundAllowed(observation)) {
        retained = {
          round: round + 1,
          backend,
          owners: retainedCleanupOwners(observation),
        };
        break;
      }
    }
  }
  if (retained !== null) {
    await settleRetainedCleanup(retained, summary);
    await writeFile(join(output, "summary.json"), json(summary));
  }
  if (needsJadxJar(backends))
    assert.equal(
      await hashFile(config.jadx_jar),
      summary.jadx_jar_sha256,
      "JADX JAR unchanged",
    );
  summary.finished_at = new Date().toISOString();
  summary.runtime_file_hashes_after = await runtimeFingerprint();
  summary.complete = summary.failures.length === 0;
  await writeFile(join(output, "summary.json"), json(summary));
  process.stdout.write(
    json({
      complete: summary.complete,
      failures: summary.failures,
      summary: join(output, "summary.json"),
    }),
  );
  if (!summary.complete) process.exitCode = 1;
}

async function selfTest() {
  oracleSelfTest();
  await profileSelfTest();
  assert.deepEqual(
    exactClassHits(["demo.A", "demo.A$Inner", "demo.AA"], "demo.A"),
    ["demo.A"],
  );
  assert.equal(processCpuSeconds("01:02.50"), 62.5);
  assert.equal(processCpuSeconds("1-02:03:04"), 93784);
  const target = {
    apk: "/fixture/app.apk",
    before: "a".repeat(64),
    query: "fixture.Target",
    descriptor: "Lfixture/Target;",
  };
  const originalPython = process.env.REA_ASC_PYTHON;
  try {
    delete process.env.REA_ASC_PYTHON;
    assert.throws(
      () => benchmarkConfiguration({}, target),
      /REA_ASC_PYTHON|--python/,
      "Missing ASC Python must fail before benchmark rounds",
    );
    process.env.REA_ASC_PYTHON = process.execPath;
    assert.equal(
      benchmarkConfiguration({}, target).config.python,
      process.execPath,
      "Ambient REA_ASC_PYTHON is the default ASC interpreter",
    );
    assert.equal(
      benchmarkConfiguration({ python: process.execPath }, target).config
        .python,
      process.execPath,
      "Explicit --python selects the ASC interpreter",
    );
    process.env.REA_ASC_PYTHON = "relative/python";
    assert.throws(
      () => benchmarkConfiguration({}, target),
      /absolute/u,
      "Invalid REA_ASC_PYTHON must fail clearly",
    );
    assert.throws(
      () => benchmarkConfiguration({ python: "relative/python" }, target),
      /absolute/u,
      "Explicit --python must satisfy absolute path validation",
    );
    assert.equal(
      benchmarkConfiguration({ python: process.execPath }, target).config
        .python,
      process.execPath,
      "Explicit --python wins over an invalid ambient setting",
    );
    assert.equal(
      benchmarkConfiguration({ backends: "jadx" }, target).config.python,
      undefined,
      "A JADX-only benchmark does not require ASC Python",
    );
  } finally {
    if (originalPython === undefined) delete process.env.REA_ASC_PYTHON;
    else process.env.REA_ASC_PYTHON = originalPython;
  }

  assert.throws(
    () =>
      checkedResult(
        {
          guard: null,
          completion: { code: 0 },
          parse_error: null,
          sampling_error: null,
          profile: { remaining_observed_processes: [] },
          result: {
            failure: null,
            close_error: null,
            results: [{ ok: false, error: { reason: "producer-failure" } }],
          },
          warm_runs: 2,
          backend: "asc",
        },
        "x",
        ["x"],
      ),
    /producer-failure/,
  );

  const currentSchema = (evidence) => ({
    guard: null,
    completion: { code: 0, signal: null },
    parse_error: null,
    sampling_error: null,
    profile: { remaining_observed_processes: [] },
    result: {
      failure: null,
      close_error: null,
      results: [
        {
          ok: true,
          value: evidence,
          later_pages: [],
          aggregate: {
            normalized_result: evidence.normalized_result,
            pages: [{ matches: 2, coverage: "complete", next_offset: null }],
          },
        },
      ],
    },
    warm_runs: 0,
    backend: "jadx",
    sha256: "b".repeat(64),
  });
  const evidence = {
    subject: {
      identity: { kind: "file", sha256: "b".repeat(64), selection: null },
      name: "sample.apk",
      local_path: "/fixture/sample.apk",
    },
    provider: { id: "jadx" },
    normalized_result: {
      coverage: "complete",
      matches: ["fixture.Target", "fixture.Target$Inner"],
      total_classes: 2,
    },
  };
  assert.deepEqual(
    checkedResult(currentSchema(evidence), "fixture.Target", [
      "fixture.Target",
    ]).map((round) => round.exact_hits),
    [["fixture.Target"]],
    "A current-schema successful round passes the correctness comparison",
  );
  assert.throws(
    () =>
      checkedResult(
        currentSchema({
          ...evidence,
          subject: {
            digest: { sha256: "b".repeat(64) },
            name: "sample.apk",
            local_path: "/fixture/sample.apk",
          },
        }),
        "fixture.Target",
        ["fixture.Target"],
      ),
    /sha256|identity/u,
    "Evidence without the current APK identity is still rejected",
  );
  assert.throws(
    () =>
      checkedResult(currentSchema(evidence), "fixture.Target", [
        "fixture.Target$Inner",
      ]),
    /independent DEX class_def oracle/u,
    "An unexpected exact hit is still detected",
  );
  assert.throws(
    () =>
      checkedResult(currentSchema(evidence), "fixture.Target", [
        "fixture.Target$Inner",
      ]),
    /independent DEX class_def oracle/u,
    "An unexpected exact hit is still detected",
  );
  const names = Array.from(
    { length: 600 },
    (_, index) => `fixture.Page${index}`,
  );
  const pagedService = (plan, total = names.length) => ({
    execute: async (_operation, input) => {
      const rows = names.slice(0, total);
      const step =
        plan[
          Math.min(
            plan.length - 1,
            input.offset === undefined ? 0 : input.offset / 256,
          )
        ];
      if (step instanceof Error)
        return { ok: false, error: { reason: String(step) } };
      const start = input.offset ?? 0;
      const end = Math.min(rows.length, start + 256);
      return {
        ok: true,
        value: {
          ...evidence,
          normalized_result:
            step === "stall"
              ? {
                  coverage: "partial",
                  matches: [],
                  total_classes: rows.length,
                  next_offset: start,
                }
              : {
                  coverage: end - start < rows.length ? "partial" : "complete",
                  matches: rows.slice(start, end),
                  total_classes: rows.length,
                  next_offset: end < rows.length ? end : null,
                },
        },
      };
    },
  });
  const pagedConfig = {
    apk: "/fixture/sample.apk",
    query: "fixture.Page",
    backend: "jadx",
  };
  const threePages = await searchClassPages(
    pagedService([]),
    pagedConfig,
    new AbortController().signal,
  );
  assert.deepEqual(
    threePages.aggregate.normalized_result,
    {
      coverage: "complete",
      reason: null,
      matches: names,
      total_classes: names.length,
      next_offset: null,
    },
    "More than 256 matches are paged to completion in order",
  );
  assert.ok(
    threePages.aggregate.pages.every((page) => page.coverage === "partial"),
    "Every real page stays partial while the merged result is complete",
  );
  const shape = (plan) =>
    plan.map(([rows, next, total = names.length]) => ({
      normalized_result: {
        matches: names.slice(0, rows),
        total_classes: total,
        coverage: "partial",
        next_offset: next,
      },
    }));
  const paged = (plan, offsets = plan.map((_, index) => index * 256)) => ({
    ...mergedPageCoverage(shape(plan), offsets),
  });
  assert.deepEqual(
    paged([
      [256, 256],
      [256, 512],
      [88, null],
    ]),
    { coverage: "complete", reason: null },
    "Contiguous pages that advance by their row count are complete",
  );
  assert.equal(
    paged([
      [256, 512],
      [88, null],
    ]).reason,
    "discontinuous",
    "A cursor that skips rows leaves the merged result incomplete",
  );
  assert.equal(
    paged([
      [200, 256],
      [88, null],
    ]).reason,
    "discontinuous",
    "A short page followed by a further offset leaves the merged result incomplete",
  );
  assert.equal(
    paged(
      [
        [256, 256],
        [256, 256],
        [88, null],
      ],
      [0, 256, 512],
    ).reason,
    "discontinuous",
    "A cursor that does not advance leaves the merged result incomplete",
  );
  assert.equal(
    paged([
      [256, 256],
      [88, null, names.length - 1],
    ]).reason,
    "discontinuous",
    "A changed inventory total between pages leaves the merged result incomplete",
  );
  assert.equal(
    paged([[88, null]]).reason,
    "single-page",
    "A single partial page is never promoted to complete",
  );
  assert.equal(
    paged([
      [256, 256],
      [88, 512],
    ]).reason,
    "unfinished",
    "An unfinished page sequence stays incomplete",
  );
  assert.equal(
    threePages.aggregate.pages.length,
    3,
    "Three pages were requested",
  );
  const single = await searchClassPages(
    pagedService([], 10),
    { ...pagedConfig, query: "fixture.Target" },
    new AbortController().signal,
  );
  assert.equal(
    single.aggregate.pages.length,
    1,
    "A single complete page is not paged further",
  );
  const stalled = await searchClassPages(
    pagedService([null, "stall"]),
    pagedConfig,
    new AbortController().signal,
  );
  assert.equal(
    stalled.aggregate.normalized_result.coverage,
    "partial",
    "A page that makes no offset progress stays incomplete",
  );
  assert.equal(
    stalled.aggregate.pages.length,
    2,
    "No further page is requested without progress",
  );
  const failed = await searchClassPages(
    pagedService([null, new Error("page-two-failed")]),
    pagedConfig,
    new AbortController().signal,
  );
  assert.equal(failed.ok, false, "A failure between pages fails the query");
  assert.throws(
    () =>
      checkedResult(
        {
          ...currentSchema(evidence),
          backend: "jadx",
          sha256: "b".repeat(64),
          result: { failure: null, close_error: null, results: [stalled] },
        },
        "fixture.Page",
        [],
      ),
    /coverage|complete/u,
    "An incomplete paged result is still rejected",
  );
  assert.deepEqual(
    checkedResult(
      {
        ...currentSchema(evidence),
        backend: "jadx",
        sha256: "b".repeat(64),
        result: { failure: null, close_error: null, results: [threePages] },
      },
      "fixture.Page1",
      ["fixture.Page1"],
    )[0].exact_hits,
    ["fixture.Page1"],
    "Exact hits are selected from the paged matches",
  );
  const ownersSummary = () => ({ failures: [], complete: true });
  const failingWorker = {
    stop: async () => ({ status: "incomplete", reason: "busy" }),
  };
  const throwingSampler = {
    close: async () => {
      throw new Error("sampler-cleanup-failed");
    },
  };
  const both = ownersSummary();
  const bothRecord = await settleRetainedCleanup(
    {
      round: 2,
      backend: "asc",
      owners: [
        ["sampler", throwingSampler, "close"],
        ["worker", failingWorker, "stop"],
      ],
    },
    both,
  );
  assert.deepEqual(
    bothRecord.owners.map(({ kind, status }) => ({ kind, status })),
    [
      { kind: "sampler", status: "failed" },
      { kind: "worker", status: "incomplete" },
    ],
    "Each failing owner is settled and recorded on its own",
  );
  assert.equal(bothRecord.status, "incomplete");
  assert.equal(both.failures.length, 2, "Each failed cleanup is reported");
  const samplerOnly = ownersSummary();
  let laterCloses = 0;
  const recoverableSampler = {
    close: async () => {
      laterCloses += 1;
    },
  };
  const samplerRecord = await settleRetainedCleanup(
    {
      round: 1,
      backend: "jadx",
      owners: retainedCleanupOwners({ sampler_owner: recoverableSampler }),
    },
    samplerOnly,
  );
  assert.deepEqual(samplerRecord, {
    round: 1,
    backend: "jadx",
    owners: [{ kind: "sampler", status: "closed", reason: null }],
    status: "closed",
  });
  assert.equal(
    samplerOnly.failures.length,
    0,
    "A recovered sampler owner adds no failure",
  );
  assert.equal(
    laterCloses,
    1,
    "The retained sampler owner is closed once more",
  );
  assert.equal(
    needsJadxJar(["asc"]),
    false,
    "An ASC-only run needs no JADX JAR",
  );
  assert.equal(
    needsJadxJar(["asc", "jadx"]),
    true,
    "A mixed run needs the JADX JAR",
  );
  assert.equal(
    needsJadxJar(["jadx"]),
    true,
    "A JADX-only run needs the JADX JAR",
  );
  assert.equal(
    Object.hasOwn(threePages.value, "aggregate"),
    false,
    "The archived Evidence carries no paging aggregate",
  );
  assert.equal(
    Object.hasOwn(threePages.value, "pages"),
    false,
    "The archived Evidence carries no page list",
  );
  assert.deepEqual(
    Object.keys(threePages.aggregate).sort(),
    ["normalized_result", "pages"],
    "Paging facts live only in the aggregate",
  );
  assert.equal(
    threePages.later_pages.length,
    2,
    "Pages after the first are archived separately",
  );
  assert.equal(
    threePages.later_pages[0].normalized_result.next_offset,
    512,
    "Archived later pages keep their own Evidence result",
  );
  assert.equal(
    single.later_pages.length,
    0,
    "A single page archives nothing else",
  );
  assert.equal(
    stalled.later_pages.length,
    1,
    "A stalled run archives the page it received",
  );
  assert.equal(failed.ok, false, "A failure between pages returns no archive");
  assert.equal(
    Object.hasOwn(threePages.later_pages[0], "aggregate"),
    false,
    "Later pages carry no aggregate",
  );
  assert.equal(
    single.value.normalized_result.coverage,
    single.aggregate.normalized_result.coverage,
    "A single page keeps its Evidence result as the aggregate",
  );
  const failingWrite = new Error("ENOSPC: no space left on device");
  let stops = 0;
  const retainedObservation = {};
  Object.defineProperty(retainedObservation, "cleanup_owner", {
    value: {
      stop: async () => (
        (stops += 1),
        { status: "incomplete", reason: "busy" }
      ),
    },
    enumerable: false,
  });
  const writeSummary = { failures: [], complete: true };
  await assert.rejects(
    writingObservation(
      retainedObservation,
      writeSummary,
      { round: 1, backend: "asc" },
      async () => {
        throw failingWrite;
      },
    ),
    (error) => error === failingWrite,
    "A failed report write rethrows its own error",
  );
  assert.equal(
    stops,
    1,
    "A retained owner is settled when the report write throws",
  );
  assert.equal(
    writeSummary.failures.length,
    1,
    "The unfinished cleanup is still reported",
  );
  const { acquisitionOwner } = await import("./benchmark-profile.mjs");
  const { OwnedCommandFailure } =
    await import("../../dist/process/OwnedCommand.js");
  const { RegularFileCleanupFailure } =
    await import("../../dist/filesystem/OwnedRegularFile.js");
  let closes = 0;
  const handle = {
    close: async () => {
      closes += 1;
    },
  };
  const descriptorFailure = new RegularFileCleanupFailure({
    path: "/fixture/owned-descriptor",
    owner: handle,
    outcome: { kind: "failed", cause: new Error("read failed") },
    cleanupCause: new Error("close failed"),
  });
  const acquisition = await acquisitionOwner(
    new OwnedCommandFailure("cancelled", "Command cancelled.", null, null, {
      preparationFailure: descriptorFailure,
    }),
  );
  assert.notEqual(
    acquisition,
    null,
    "A pending descriptor cleanup keeps an owner",
  );
  const acquisitionObservation = {};
  Object.defineProperty(acquisitionObservation, "acquisition_owner", {
    value: acquisition,
    enumerable: false,
  });
  assert.equal(nextRoundAllowed(acquisitionObservation), false);
  assert.equal(
    closes,
    0,
    "The descriptor stays open until the owner is settled",
  );
  const acquisitionRecord = await settleRetainedCleanup(
    {
      round: 2,
      backend: "jadx",
      owners: retainedCleanupOwners(acquisitionObservation),
    },
    writeSummary,
  );
  assert.deepEqual(
    acquisitionRecord.owners.map(({ kind, status }) => ({ kind, status })),
    [{ kind: "acquisition", status: "closed" }],
  );
  assert.equal(closes, 1, "Settling the owner closes the retained descriptor");
  assert.equal(await acquisitionOwner(new Error("no retention")), null);
  assert.equal(await acquisitionOwner(null), null);
  await assert.rejects(
    gitRevision(
      {
        exec: (_command, _arguments_, options) =>
          new Promise((_resolve, reject) =>
            setTimeout(
              () => reject(new Error("Command deadline elapsed.")),
              options.timeout,
            ),
          ),
      },
      50,
    ),
    /deadline elapsed/u,
    "A stalled Git command is bounded by its deadline",
  );
  const stalledAt = now();
  await gitRevision(
    {
      exec: (_command, _arguments_, options) =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("x")), options.timeout),
        ),
    },
    80,
  ).catch(() => undefined);
  assert(
    now() - stalledAt < 1000,
    "A stalled Git command does not block the parent event loop",
  );
  assert.equal(
    await gitRevision({
      exec: async () => ({ stdout: "abc123\n", stderr: "" }),
    }),
    "abc123",
  );
  await verifyArchivedPages({ result: null });
  await verifyArchivedPages({ result: { results: [] } });
  await verifyArchivedPages({
    result: { results: [{ ok: false, error: {} }] },
  });
  const stalledDirectory = await mkdtemp(
    join(tmpdir(), "rea-droidasc-stalled-"),
  );
  let stopped = null;
  let outcome = null;
  try {
    const stalledWorker = join(stalledDirectory, "stalled.mjs");
    await writeFile(
      stalledWorker,
      'process.on("SIGTERM", () => {});\nsetTimeout(() => process.exit(0), 8000);\nsetInterval(() => {}, 1000);\n',
    );
    stopped = await measuredWorker(
      {
        max_output_bytes: 1048576,
        max_rss_mib: 4096,
        sample_interval_ms: 25,
        timeout_ms: 500,
      },
      stalledWorker,
      stalledDirectory,
    );
    assert.equal(stopped.result, null);
    assert.equal(stopped.guard, "worker-wall-time-budget");
    await verifyArchivedPages(stopped);
    assert.throws(
      () => checkedResult(stopped, "x", []),
      /No benchmark resource stop/u,
      "A stopped round reports why it stopped, not a missing result",
    );
  } catch (error) {
    outcome = error;
  }
  try {
    await releaseObservedCleanup(stopped);
  } catch (cleanup) {
    await rm(stalledDirectory, { recursive: true, force: true });
    throw outcome === null ? cleanup : new AggregateError([outcome, cleanup]);
  }
  await rm(stalledDirectory, { recursive: true, force: true });
  if (outcome !== null) throw outcome;
  const unfinished = {};
  Object.defineProperty(unfinished, "sampler_owner", {
    value: { close: async () => {} },
    enumerable: false,
  });
  await releaseObservedCleanup(unfinished);
  await releaseObservedCleanup(null);
  const incomplete = {};
  Object.defineProperty(incomplete, "cleanup_owner", {
    value: { stop: async () => ({ status: "incomplete", reason: "busy" }) },
    enumerable: false,
  });
  await assert.rejects(
    releaseObservedCleanup(incomplete),
    /remains incomplete/u,
  );
  const throwing = {};
  Object.defineProperty(throwing, "cleanup_owner", {
    value: {
      stop: async () => {
        throw new Error("stop failed");
      },
    },
    enumerable: false,
  });
  await assert.rejects(releaseObservedCleanup(throwing), /cleanup failed/u);
  process.stdout.write("benchmark self-test passed\n");
}

if (process.argv[1] === SELF) {
  if (process.argv.includes("--self-test")) await selfTest();
  else if (process.argv[2] === "--worker")
    await worker(JSON.parse(process.argv[3]));
  else await main(options(process.argv.slice(2)));
}
