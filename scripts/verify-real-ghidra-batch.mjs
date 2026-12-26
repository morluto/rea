import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateTokenCount } from "tokenx";
import { createWindowsGhidraFixtures } from "./create-ghidra-windows-fixture.mjs";
import { windowsGhidraFixtureOptions } from "./lib/ghidra-windows-fixture-options.mjs";
import { requireVerifierGhidraInstallation } from "./lib/ghidra-installation-inspection.mjs";
import {
  completeEvidenceCliArguments,
  completeEvidenceToolArguments,
} from "./lib/complete-evidence.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";
import { bindVerifierCommandInterruption } from "./lib/verifier-command-interruption.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import {
  createVerifierRun,
  completeVerifierCommandCleanup,
} from "./lib/verifier-run.mjs";

assert.equal(process.argv.length, 2);
assert.ok(process.platform === "darwin" || process.platform === "linux");
const installation = await requireVerifierGhidraInstallation(process.env);
const { filename } = windowsGhidraFixtureOptions(["--x86"]);
const fixture = createWindowsGhidraFixtures().find(
  (entry) => entry.filename === filename,
);
assert.ok(fixture);
const run = createVerifierRun();
const owner = await createVerifierCommands();
const workspaceFixture = await VerifierFixture.open({
  prefix: "rea-ghidra-batch-",
});
const commands = bindVerifierCommandInterruption(owner);
const workspace = workspaceFixture.path;
const runtime = join(workspace, "runtime");
const target = join(workspace, filename);
const calls = join(workspace, "calls.json");
const snapshot = join(workspace, "analysis.json");
const entrypoint = fileURLToPath(new URL("./rea.mjs", import.meta.url));
const environment = {
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: workspace,
  TMPDIR: runtime,
  REA_LOG_LEVEL: "silent",
  REA_PROCESS_RUN_ID: run.run_id,
  REA_ANALYSIS_PROVIDER: "ghidra",
  GHIDRA_INSTALL_DIR: installation.installDir,
  JAVA_HOME: installation.javaHome,
  JDK_JAVA_OPTIONS: `-Duser.home=${workspace}`,
};
const timed = async (label, arguments_) => {
  const started = performance.now();
  const { stdout, stderr } = await commands.exec(
    "/usr/bin/time",
    [
      process.platform === "darwin" ? "-l" : "-v",
      process.execPath,
      entrypoint,
      ...(await completeEvidenceCliArguments(arguments_)),
    ],
    { env: environment, timeout: 240000, maxBuffer: 16 * 1024 * 1024 },
  );
  const decimal = (expression) => {
    const match = stderr.match(expression);
    return match === null ? null : Number(match[1]);
  };
  return {
    label,
    stdout,
    measurement: {
      elapsed_ms: performance.now() - started,
      cpu_user_seconds: decimal(
        process.platform === "darwin"
          ? /([\d.]+) user/u
          : /User time \(seconds\): ([\d.]+)/u,
      ),
      cpu_system_seconds: decimal(
        process.platform === "darwin"
          ? /([\d.]+) sys/u
          : /System time \(seconds\): ([\d.]+)/u,
      ),
      peak_individual_rss_bytes:
        process.platform === "darwin"
          ? decimal(/(\d+)\s+maximum resident set size/u)
          : (() => {
              const kb = decimal(
                /Maximum resident set size \(kbytes\): (\d+)/u,
              );
              return kb === null ? null : kb * 1024;
            })(),
      stdout_bytes: Buffer.byteLength(stdout),
      estimated_output_tokens: estimateTokenCount(stdout),
      process_family_peak_memory:
        "Unmeasured. The time utility reports an individual process maximum.",
    },
  };
};

const verify = async () => {
  await mkdir(runtime);
  await writeFile(target, fixture.bytes);
  const digest = createHash("sha256").update(fixture.bytes).digest("hex");
  const requests = [
    {
      id: "function",
      tool: "analyze_function",
      arguments: { procedure: "0x401000" },
    },
    {
      id: "code",
      tool: "procedure_pseudo_code",
      arguments: { procedure: "0x401010" },
    },
    {
      id: "bytes",
      tool: "read_bytes",
      arguments: { address: "0x401000", length: 8 },
    },
  ];
  const complete = await Promise.all(
    requests.map(async (request) => ({
      ...request,
      arguments: await completeEvidenceToolArguments(
        request.tool,
        request.arguments,
      ),
    })),
  );
  await writeFile(calls, JSON.stringify(complete));
  const single = [];
  for (const arguments_ of [
    ["function", target, "0x401000"],
    ["decompile", target, "0x401010"],
    ["read-bytes", target, "0x401000", "--length", "8"],
  ])
    single.push(
      await timed("one-shot", [
        ...arguments_,
        "--provider",
        "ghidra",
        "--json",
      ]),
    );
  const batch = await timed("batch-after-three-one-shots", [
    "batch",
    calls,
    "--target",
    target,
    "--provider",
    "ghidra",
    "--snapshot",
    snapshot,
  ]);
  const records = batch.stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map(({ id, status }) => ({ id, status })),
    ["batch-open", ...requests.map(({ id }) => id)].map((id) => ({
      id,
      status: "ok",
    })),
  );
  for (const [index, standalone] of single.entries()) {
    const expected = JSON.parse(standalone.stdout).normalized_result;
    const actual = records[index + 1].result;
    assert.deepEqual(actual.normalized_result, expected);
    assert.equal(actual.subject.digest.sha256, digest);
  }
  const saved = JSON.parse(await readFile(snapshot, "utf8"));
  assert.ok(saved);
  assert.ok((await readFile(target)).equals(fixture.bytes));
  return {
    host: `${process.platform}/${process.arch}`,
    provider: { id: "ghidra", version: installation.providerVersion },
    target_sha256: digest,
    standalone: single.map(({ measurement }) => measurement),
    batch: batch.measurement,
    timing_scope:
      "The three standalone commands ran first. Filesystem and JVM caches could benefit the batch.",
    token_scope:
      "tokenx estimates output only. Input schemas and live model usage were unmeasured.",
    checks: [
      "one_open_then_three_calls",
      "equal_normalized_results",
      "snapshot_saved",
      "target_immutable",
      "runtime_cleanup",
      "process_lineage",
    ],
  };
};
let report;
let primaryFailure;
try {
  report = await verify();
} catch (cause) {
  primaryFailure = cause;
}
try {
  const completed = await completeVerifierCommandCleanup(
    {
      run,
      workspaceFixture,
      closeCommands: () => owner.close(),
      primaryFailure,
      label: "Ghidra batch",
    },
    async (completed) => {
      try {
        if (primaryFailure !== undefined) throw primaryFailure;
        assert.deepEqual(await readdir(runtime), []);
        commands.throwIfInterrupted();
        commands.retainWorkspaceIfInterrupted(workspaceFixture);
        await workspaceFixture.release();
        return completed;
      } catch (cause) {
        throw workspaceFixture.retainedError(
          `Ghidra batch verification failed. Inspect ${workspace}`,
          { cause },
        );
      }
    },
  );
  commands.throwIfInterrupted();
  console.log(
    JSON.stringify({ ...report, status: "passed", verifier_run: completed }),
  );
} finally {
  commands.finish();
}
