import {
  EARLY_INPUTS,
  EARLY_SHARED_VERIFIER_INPUTS,
  PATH_SCOPES,
  RUNTIME_INPUTS,
} from "./scopes.mjs";

export const PR_CI_HEALTH_INPUTS = [
  "scripts/ci/pr-ci-health.d.mts",
  "scripts/ci/pr-ci-health.mjs",
];

export const JOB_TIMINGS = "scripts/ci/job-timings.mjs";

export const TIMING_BATCH_REPORT_INPUTS = [
  "scripts/ci/failure-report.d.mts",
  "scripts/ci/failure-report.mjs",
  "scripts/ci/job-timings-batch.mjs",
];

export const TEST_REPORT_INPUTS = [
  "scripts/ci/test-history.mjs",
  "scripts/ci/test-report.mjs",
];

export const STATIC_REPORT_INPUTS = [
  "scripts/ci/duplicate-report-path.mjs",
  "scripts/ci/static-check-report.mjs",
];

export const FULL_COVERAGE_REPORT_INPUTS = [
  "scripts/ci/coverage-blob-reporter.mjs",
  "scripts/ci/coverage-files-reporter.mjs",
  "scripts/ci/coverage-merge-provider.mjs",
  "scripts/ci/coverage-ranges.mjs",
];

export const SHARED_BOUNDARY =
  /^(src\/process\/|src\/filesystem\/|src\/contracts\/tool|src\/server\/createServer|src\/cli\.ts|scripts\/ci\/|src\/domain\/json(?:StringByteLength|ValueByteLength|Serialization)\.ts$)/;

export function testShardJob(event, tier, mode, sourceOnly = false) {
  if (event === "pull_request" && tier === "fast") {
    if (mode === "full") return "test-shard-broad";
    if (mode === "selected" && sourceOnly) return "test-shard-source";
  }
  return "test-shard";
}

const sameJobs = (paths, jobs, { earlyInputs = [], ...selection } = {}) => ({
  paths,
  required: { fast: jobs, full: jobs },
  ...selection,
  earlyInputs: [
    ...earlyInputs,
    ...EARLY_SHARED_VERIFIER_INPUTS.filter((input) => paths.includes(input)),
  ],
});
export const CI_LANES = {
  code: {
    paths: [],
    required: {
      fast: ["build", "test-shard", "test-source", "test"],
      full: ["build", "test-shard", "test"],
    },
    selectedTests: ["build", "test-shard", "test"],
  },
  runtime: sameJobs(RUNTIME_INPUTS, ["windows-native-build", "package-e2e"]),
  package: sameJobs(PATH_SCOPES.package, ["windows-curated"], {
    testInputs: true,
    earlyInputs: EARLY_INPUTS.package,
  }),
  apple: sameJobs(PATH_SCOPES.apple, ["apple-artifacts"], {
    testInputs: true,
    earlyInputs: EARLY_INPUTS.apple,
  }),
  readiness: sameJobs(PATH_SCOPES.readiness, ["reconstruction-readiness"]),
  docs: sameJobs([], ["docs"]),
  workflows: sameJobs([], ["static"]),
  python: {
    paths: PATH_SCOPES.python,
    earlyAll: true,
    required: { fast: ["python"], full: ["static-deep"] },
  },
  packet_capture: sameJobs(PATH_SCOPES.packet_capture, ["packet_capture"], {
    testInputs: true,
    earlyInputs: EARLY_INPUTS.packet_capture,
  }),
  signal_recording: sameJobs(
    PATH_SCOPES.signal_recording,
    ["signal_recording"],
    {
      testInputs: true,
      earlyInputs: EARLY_INPUTS.signal_recording,
    },
  ),
  reverse_tools: sameJobs(
    PATH_SCOPES.reverse_tools,
    ["reverse-tools-quality"],
    { earlyAll: true },
  ),
  sqlite: sameJobs(PATH_SCOPES.sqlite, ["sqlite-runtime"], {
    earlyInputs: EARLY_INPUTS.sqlite,
    testInputs: true,
  }),
  browser: sameJobs(PATH_SCOPES.browser, ["browser"], {
    earlyInputs: EARLY_INPUTS.browser,
  }),
  binary_layout: sameJobs(PATH_SCOPES.binary_layout, ["binary_layout"]),
  evm: sameJobs(PATH_SCOPES.evm, ["evm"]),
  apk_signature: sameJobs(PATH_SCOPES.apk_signature, ["apk_signature"], {
    earlyInputs: EARLY_INPUTS.apk_signature,
  }),
  javascript_recovery: sameJobs(
    PATH_SCOPES.javascript_recovery,
    ["javascript_recovery"],
    { earlyInputs: EARLY_INPUTS.javascript_recovery },
  ),
  recorded_crash: sameJobs(PATH_SCOPES.recorded_crash, ["recorded_crash"], {
    earlyInputs: EARLY_INPUTS.recorded_crash,
  }),
  web_network: sameJobs(PATH_SCOPES.web_network, ["web_network"]),
  web_runtime: sameJobs(PATH_SCOPES.web_runtime, ["web_runtime"], {
    earlyInputs: EARLY_INPUTS.web_runtime,
  }),
  web_source_map: sameJobs(PATH_SCOPES.web_source_map, ["web_source_map"], {
    earlyInputs: EARLY_INPUTS.web_source_map,
  }),
  agentenv: sameJobs(PATH_SCOPES.agentenv, ["agentenv"], {
    earlyInputs: EARLY_INPUTS.agentenv,
  }),
  nativeaot: sameJobs(PATH_SCOPES.nativeaot, ["nativeaot"]),
  ghidra_bridge: sameJobs(PATH_SCOPES.ghidra_bridge, ["ghidra_bridge"], {
    earlyInputs: EARLY_INPUTS.ghidra_bridge,
  }),
  go_binary: sameJobs(PATH_SCOPES.go_binary, ["go_binary"], {
    earlyInputs: EARLY_INPUTS.go_binary,
  }),
  rizin_provider: sameJobs(PATH_SCOPES.rizin_provider, ["rizin_provider"], {
    testInputs: true,
    earlyInputs: EARLY_INPUTS.rizin_provider,
  }),
  android_metadata: sameJobs(
    PATH_SCOPES.android_metadata,
    ["android_metadata"],
    {
      testInputs: true,
      earlyInputs: EARLY_INPUTS.android_metadata,
    },
  ),
  android_cli_mcp: sameJobs(PATH_SCOPES.android_cli_mcp, ["android_metadata"], {
    earlyInputs: EARLY_INPUTS.android_cli_mcp,
  }),
  website: sameJobs(PATH_SCOPES.website, ["website"], {
    earlyInputs: EARLY_INPUTS.website,
  }),
};
for (const [name, paths] of Object.entries(PATH_SCOPES))
  if (!Object.hasOwn(CI_LANES, name) || CI_LANES[name].paths !== paths)
    throw new Error(`CI lane registry does not own input scope: ${name}`);
for (const [name, paths] of Object.entries(EARLY_INPUTS))
  if (!paths.every((path) => CI_LANES[name]?.earlyInputs?.includes(path)))
    throw new Error(`CI lane registry does not own early input scope: ${name}`);
export const CI_FLAGS = Object.keys(CI_LANES);

export const MANUAL_VERIFIERS = [
  "scripts/verify-real-electron.mjs",
  "scripts/verify-real-ghidra*.mjs",
  "scripts/verify-real-hopper*.mjs",
  "scripts/verify-real-ida.mjs",
  "scripts/verify-real-binary-ninja.mjs",
  "scripts/verify-*-client.mjs",
  "scripts/verify-native-agent-client.mjs",
  "scripts/verify-jeb.mjs",
  "scripts/verify-apktool.mjs",
  "scripts/verify-adb.mjs",
  "scripts/verify-agent-experience.mjs",
  "scripts/verify-packaged-ghidra-windows.mjs",
  "scripts/verify-wasm-artifact.mjs",
  "scripts/verify-packaged-wasm-artifact.mjs",
  "scripts/lib/ghidra-*-snapshot-e2e.mjs",
  "scripts/lib/real-ghidra-snapshot-lifecycle.mjs",
];

export const AUTOMATIC_VERIFIERS = [
  "scripts/verify-opencode-client.mjs",
  "scripts/verify-real-ghidra-arm.mjs",
  "scripts/verify-real-ghidra-xtensa.mjs",
];
