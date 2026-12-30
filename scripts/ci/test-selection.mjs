import { matchesGlob, posix } from "node:path";

import {
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import {
  CI_LANES,
  FULL_COVERAGE_REPORT_INPUTS,
  JOB_TIMINGS,
  PR_CI_HEALTH_INPUTS,
  SHARED_BOUNDARY,
  STATIC_REPORT_INPUTS,
  TEST_REPORT_INPUTS,
  TIMING_BATCH_REPORT_INPUTS,
} from "./lanes.mjs";
import {
  CACHE_RETENTION_SCRIPT,
  CACHE_RETENTION_WORKFLOW,
  CHANGE_PLAN_INPUTS,
  CI_CHANGE_SCOPE_TEST,
  CI_TEST_DOCS,
  CI_TEST_SELECTION_TEST,
  CURATED_WINDOWS_TEST,
  LANE_PATHS,
  PLATFORM_GATE_INPUTS,
  SELECTION_TEST_FIXTURES,
  TEST_OWNERS,
  TEST_REFERENCES,
} from "./scopes.mjs";
import { MODULE_TEST_OWNERS } from "./test-owners.mjs";
import {
  isFixturePath,
  mayImport,
  mayNameFixtureDirectory,
  referencesOf,
} from "./test-references.mjs";
import { CI_WORKFLOW } from "./workflow-steps.mjs";

export async function providerCoverageTests(selected) {
  const references = new Set();
  if (
    selected === undefined ||
    selected.includes("tests/conformance/providerCapabilityConformance.test.ts")
  ) {
    const { PROVIDER_CAPABILITY_CONFORMANCE } =
      await import("../../tests/conformance/providerCapabilityCases.ts");
    for (const entry of Object.values(PROVIDER_CAPABILITY_CONFORMANCE))
      for (const path of entry.cases ?? []) references.add(path);
  }
  if (
    selected === undefined ||
    selected.includes("tests/evaluation/providerLifecycleCoverage.test.ts")
  ) {
    const { PROVIDER_LIFECYCLE_COVERAGE } =
      await import("../../tests/support/providerLifecycleCoverage.ts");
    for (const { stages } of Object.values(PROVIDER_LIFECYCLE_COVERAGE))
      for (const stage of Object.values(stages))
        if (stage.kind === "covered")
          for (const { path } of stage.tests) references.add(path);
  }
  return [...references];
}

export async function additionalCheckoutTests(files, listTests) {
  const inputs = new Set(workflowCheckoutTests(files, listTests));
  if (files.includes(CI_TEST_SELECTION_TEST))
    for (const path of Object.values(SELECTION_TEST_FIXTURES)) inputs.add(path);
  for (const path of await providerCoverageTests(files)) inputs.add(path);
  for (const path of files) inputs.delete(path);
  return [...inputs];
}

export function workflowCheckoutTests(files, listTests) {
  const testsIn = ({ paths }) =>
    paths.filter((pattern) => pattern.startsWith("tests/") || isTest(pattern));
  const patterns = [];
  if (files.includes(CI_CHANGE_SCOPE_TEST))
    patterns.push(
      ...testsIn(CI_LANES.reverse_tools),
      ...testsIn(CI_LANES.packet_capture),
      ...testsIn(CI_LANES.rizin_provider),
    );
  if (files.includes(CURATED_WINDOWS_TEST))
    patterns.push(
      ...testsIn(CI_LANES.package),
      ...CI_LANES.package.earlyInputs,
      "tests/evaluation/package/**/*.test.ts",
    );
  if (!patterns.length) return [];
  const rules = patterns.map((pattern) => ({
    pattern,
    prefix: pattern.split(/[*?[{(!]/u, 1)[0],
  }));
  return listTests().filter((path) =>
    rules.some(
      ({ pattern, prefix }) =>
        path.startsWith(prefix) && matchesGlob(path, pattern),
    ),
  );
}

export const isCheckoutTest = (path) =>
  /^(src|tests)\/[\w./-]+\.test\.ts$/u.test(path);

const releaseConfiguration = "tests/conformance/releaseConfiguration.test.ts";
const cursorPlugin = "tests/conformance/cursorPlugin.test.ts";
const readmeConsistency = "tests/conformance/readmeConsistency.test.ts";
const productCatalog = "tests/boundary/filesystem/productCatalog.test.ts";
const cliParity = "tests/boundary/cli/cliParityGoldens.test.ts";
const testResources = {
  "CHANGELOG.md": [releaseConfiguration],
  "assets/rea-plugin.png": [cursorPlugin],
  ".cursor-plugin/": [releaseConfiguration, cursorPlugin],
  "licenses/": ["tests/boundary/process/packageNoticeLinks.test.ts"],
  "docs/readme/": [readmeConsistency, productCatalog, CI_CHANGE_SCOPE_TEST],
  "docs/verification/analysis-efficiency/": [readmeConsistency],
  "docs/development/": [productCatalog],
  "docs/getting-started/": [
    productCatalog,
    readmeConsistency,
    releaseConfiguration,
    cursorPlugin,
  ],
  "docs/providers/": [
    productCatalog,
    "tests/conformance/architectureVariantDocs.test.ts",
  ],
  "docs/reference/": [
    productCatalog,
    "src/domain/numericLimitRegistry.test.ts",
    "tests/conformance/artifactComparisonDocs.test.ts",
  ],
  "tests/fixtures/cli-parity/": [cliParity],
  "tests/support/analysis-efficiency/": [
    readmeConsistency,
    "tests/boundary/browser/electronActiveHook.test.ts",
    "tests/boundary/cli/nativeEfficiencyComparison.test.ts",
    "tests/evaluation/analysisEfficiencyComparison.test.ts",
  ],
};

export function testResourceRules(includesTest, inherited = []) {
  return Object.entries(testResources)
    .filter(([, readers]) => !readers.some(includesTest))
    .map(([path]) => "!/" + path)
    .filter((rule) => !inherited.includes(rule));
}

export const builtTestResourceRules = () =>
  testResourceRules((test) => projectForTest(test).group === "built");

export function testCheckout(rules, files = []) {
  if (!files.every(isCheckoutTest)) return "";
  return JSON.stringify(
    [...rules, ...files.map((path) => "/" + path)].join("\n"),
  );
}

export const SELECTION_CAP = 400;
const SHADOW_CAP = 600;
const FILES_PER_SHARD = 50;
const FILES_PER_PACKAGE_SHARD = 100;
const MAX_SHARDS = 8;

const OWNERS = [
  "adb",
  "apktool",
  "dotnet",
  "evm",
  "firmware",
  "flutter",
  "ghidra",
  "hopper",
  "ida",
  "jeb",
  "pcap",
  "sqlite",
  "wasm",
];
const namedAdapterTestGlobs = (owner) => [
  `tests/**/${owner}/**/*.test.ts`,
  `tests/**/${owner}*.test.ts`,
];
const adapterTestGlobs = (owner) => [
  `src/${owner}/**/*.test.ts`,
  ...namedAdapterTestGlobs(owner),
];
const PACKAGED_BRIDGE_TESTS = [
  "tests/boundary/process/packedBridgeVerification.test.ts",
  "tests/boundary/process/packageTarListing.test.ts",
  "tests/conformance/package/packedTarListing.test.ts",
];
const BRIDGE_OWNERS = [
  {
    patterns: ["bridge/ghidra/*.java"],
    explicitTests: PACKAGED_BRIDGE_TESTS,
    ownerGlobs: adapterTestGlobs("ghidra"),
  },
  {
    patterns: ["bridge/hopper_bridge.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/providers/hopper/hopperBridgeFacade.test.ts",
    ],
    ownerGlobs: adapterTestGlobs("hopper"),
  },
  {
    patterns: ["bridge/test_hopper_bridge.py"],
    explicitTests: [
      "tests/boundary/providers/hopper/hopperBridgeFacade.test.ts",
    ],
    ownerGlobs: adapterTestGlobs("hopper"),
  },
  {
    patterns: ["bridge/ida/*.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "src/ida/IdaHexRaysProtocol.test.ts",
    ],
    ownerGlobs: adapterTestGlobs("ida"),
  },
  {
    patterns: ["bridge/cutter/*.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/providers/CutterBridgeClient.test.ts",
    ],
    ownerGlobs: [...adapterTestGlobs("cutter"), "tests/**/*Cutter*.test.ts"],
  },
  {
    patterns: ["bridge/android/*.java"],
    explicitTests: PACKAGED_BRIDGE_TESTS,
    ownerGlobs: [
      "src/android/**/*.test.ts",
      "tests/**/android/**/*.test.ts",
      "tests/**/jadx*.test.ts",
    ],
  },
  {
    patterns: ["bridge/agentenv/*.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/providers/agentEnvCapture.test.ts",
      "src/desktop/BuildComputerController.test.ts",
    ],
    ownerGlobs: [
      "src/desktop/**/*.test.ts",
      "tests/**/agentEnv*.test.ts",
      "tests/**/agentenv/**/*.test.ts",
      "tests/**/desktop*.test.ts",
    ],
  },
  {
    patterns: ["bridge/mitmproxy/*.py"],
    explicitTests: PACKAGED_BRIDGE_TESTS,
    ownerGlobs: [
      "tests/**/mitmproxy*.test.ts",
      "tests/**/webNetwork*.test.ts",
      "tests/**/networkCapture*.test.ts",
    ],
  },
  {
    patterns: ["bridge/native/*.swift", "bridge/native/*.py"],
    explicitTests: PACKAGED_BRIDGE_TESTS,
    ownerGlobs: [...adapterTestGlobs("native"), "tests/**/lldb*.test.ts"],
  },
  {
    patterns: ["bridge/process/*.swift"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/process/darwinProcessRunTokenReader.test.ts",
    ],
    ownerGlobs: [],
  },
  {
    patterns: ["bridge/pwndbg/*.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/native/PwndbgCoreContext.test.ts",
    ],
    ownerGlobs: ["tests/**/pwndbg*.test.ts", "tests/**/recordedCrash*.test.ts"],
  },
  {
    patterns: ["bridge/pwntools/*.py"],
    explicitTests: [
      ...PACKAGED_BRIDGE_TESTS,
      "tests/boundary/binaryDiagnostics/pwntoolsDecoderOwnership.test.ts",
    ],
    ownerGlobs: [
      "tests/**/pwntools*.test.ts",
      "tests/**/binaryLayout*.test.ts",
      "tests/**/recordedCrash*.test.ts",
    ],
  },
  {
    patterns: ["bridge/nativeaot/*.java"],
    explicitTests: ["tests/boundary/filesystem/ghidraBridgeSources.test.ts"],
    ownerGlobs: [
      "tests/**/nativeAot*.test.ts",
      "tests/**/ghidra/**/*.test.ts",
      "tests/**/ghidra*.test.ts",
    ],
  },
];
const bridgeOwnersFor = (path) =>
  BRIDGE_OWNERS.filter(({ patterns }) =>
    patterns.some((pattern) => matchesGlob(path, pattern)),
  );
const ownedTests = (path) => [
  ...OWNERS.filter((owner) => path.startsWith(`src/${owner}/`)).flatMap(
    namedAdapterTestGlobs,
  ),
  ...bridgeOwnersFor(path).flatMap(({ ownerGlobs }) => ownerGlobs),
];

const TEST_SUFFIX = ".test.ts";
const isTest = (path) => path.endsWith(TEST_SUFFIX);
const isPresentationOwner = (path) =>
  !isTest(path) &&
  /^src\/(?:server|contracts|main|cli)\/|^src\/(?:main|cli)\.ts$/u.test(path);
const LAUNCHES_BUILT_RUNTIME =
  /scripts\/rea\.mjs|["'`]scripts["'`]\s*,\s*["'`]rea\.mjs["'`]|\bdist\/(?:main|cli)\.js|["'`]dist["'`]\s*,\s*["'`](?:main|cli)\.js/u;
const isCheckerInput = (path) =>
  /\.d\.m?ts$/u.test(path) ||
  path === "scripts/lib/module-layers.baseline.json" ||
  path === "scripts/check-doc-facts.mjs" ||
  path === ".git-blame-ignore-revs" ||
  path === "scripts/run-python-tests.py" ||
  /^tests\/support\/analysis-efficiency\/.+\.py$/u.test(path) ||
  /^scripts\/verify\/baselines\/[^/]+\.json$/u.test(path) ||
  path === "scripts/verify/fixed-ceiling-registry.json" ||
  path === "scripts/verify/untyped-budget-refusal-baseline.json" ||
  /^scripts\/verify\/advertised-schemas\/tools\/[^/]+\.json$/u.test(path);
const PR_CI_HEALTH_TESTS = [
  CI_CHANGE_SCOPE_TEST,
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciPrHealth.test.ts",
  "tests/boundary/filesystem/ciPrHealthHeadLookup.test.ts",
];
const NIX_CHECK_INPUTS = new Set([
  "nix/check-addon.nix",
  "nix/check-development.nix",
  "nix/check-module.nix",
  "nix/check-npm-sources.mjs",
  "nix/check-profile.nix",
  "nix/installed-mcp.mjs",
  "nix/installed.nix",
  "nix/next-profile.nix",
  "nix/terminal.mjs",
  "nix/test-home-manager-vm.nix",
  "nix/test-home-manager.nix",
  "nix/test-vm.nix",
]);
export const isNixCheckInput = (path) => NIX_CHECK_INPUTS.has(path);
const BUILD_ARCHIVE = "scripts/ci/archive-build-sources.sh";
const BUILD_ARCHIVE_TEST = "tests/boundary/filesystem/ciBuildArchives.test.ts";
const NIX_CHECK_TESTS = [
  BUILD_ARCHIVE_TEST,
  "tests/boundary/filesystem/nixRegistration.test.ts",
  "tests/boundary/filesystem/nixToolchain.test.ts",
  "tests/boundary/filesystem/nixWorkflow.test.ts",
];
const PORTABLE_REPORT_TESTS = [
  "tests/boundary/filesystem/ciSummaryText.test.ts",
  "tests/boundary/filesystem/ciTestHistory.test.ts",
  "tests/boundary/filesystem/ciTestReports.test.ts",
  "tests/boundary/filesystem/ciTestReportSourceContainment.test.ts",
  "tests/boundary/filesystem/ciTestSequencer.test.ts",
];
const TIMING_REPORT_TESTS = [
  "tests/boundary/filesystem/ciFailureReport.test.ts",
  "tests/boundary/filesystem/ciFailureReportBudget.test.ts",
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciJobTimingsBatch.test.ts",
];
const SHARED_WORKFLOW_TESTS = [
  "tests/boundary/filesystem/ciCachePolicy.test.ts",
  CI_CHANGE_SCOPE_TEST,
  "tests/boundary/filesystem/ciJobTimings.test.ts",
  "tests/boundary/filesystem/ciRequiredLanes.test.ts",
  "tests/boundary/filesystem/workflowActionPinning.test.ts",
];
const RELEASE_WORKFLOW_TESTS = [
  ...SHARED_WORKFLOW_TESTS,
  "tests/boundary/filesystem/ciVerifiedPackage.test.ts",
  "tests/boundary/filesystem/mcpRegistryPublication.test.ts",
  "tests/boundary/filesystem/releaseCheckpoint.test.ts",
  "tests/boundary/filesystem/releaseRecovery.test.ts",
  "tests/boundary/filesystem/releaseWorkflow.test.ts",
];
const ROUTING_TESTS = [
  "tests/boundary/filesystem/ciChangePlanLifecycleScripts.test.ts",
  CI_CHANGE_SCOPE_TEST,
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciPrEvents.test.ts",
  "tests/boundary/filesystem/ciQualification.test.ts",
  "tests/boundary/filesystem/ciRequiredLanes.test.ts",
  "tests/boundary/filesystem/ciTestReports.test.ts",
  CI_TEST_SELECTION_TEST,
  CURATED_WINDOWS_TEST,
];
const workflowPath = (name) => `.github/workflows/${name}.yml`;
const CI_WORKFLOW_READER = "tests/support/workflowSteps.ts";
const CI_COMPANION_WORKFLOWS = {
  mutation: [
    "tests/boundary/filesystem/ciFeedback.test.ts",
    "tests/boundary/filesystem/mutationWorkflow.test.ts",
    "tests/boundary/filesystem/reverseToolsMutationConfig.test.ts",
  ],
  pages: [],
};
const CI_TEST_GROUPS = [
  {
    kind: "CI workflow",
    inputs: [CI_WORKFLOW],
    companions: [
      CI_WORKFLOW_READER,
      ...Object.keys(CI_COMPANION_WORKFLOWS).map(workflowPath),
    ],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      ...ROUTING_TESTS,
      "tests/boundary/filesystem/ciDarwinGatedTests.test.ts",
      "tests/boundary/filesystem/ciStaticArtifacts.test.ts",
      "tests/boundary/filesystem/ciVerifiedPackage.test.ts",
      "tests/boundary/filesystem/releaseWorkflow.test.ts",
    ],
  },
  {
    kind: "release workflow",
    inputs: [
      ".github/workflows/release.yml",
      ".github/workflows/release-recovery.yml",
    ],
    companions: [
      "docs/development/releasing.md",
      "tests/support/workflowGit.ts",
    ],
    tests: RELEASE_WORKFLOW_TESTS,
  },
  {
    kind: "release recovery",
    inputs: ["scripts/ci/release-recovery.mjs"],
    tests: [
      ...RELEASE_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciCodeqlScope.test.ts",
      CURATED_WINDOWS_TEST,
    ],
  },
  {
    kind: "comment checker",
    inputs: [
      "scripts/lint/new-comments.mjs",
      "scripts/lint/fixture-comments.mjs",
    ],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciPrEvents.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      "tests/boundary/filesystem/newComments.test.ts",
    ],
  },
  {
    kind: "module owners",
    inputs: [TEST_OWNERS],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      ...ROUTING_TESTS,
      ...Object.values(MODULE_TEST_OWNERS).flat(),
    ],
  },
  {
    kind: "test references",
    inputs: [TEST_REFERENCES],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      ...ROUTING_TESTS,
      "tests/boundary/filesystem/nixWorkflow.test.ts",
    ],
  },
  {
    kind: "change planner",
    inputs: CHANGE_PLAN_INPUTS,
    tests: [...SHARED_WORKFLOW_TESTS, ...ROUTING_TESTS],
  },
  {
    kind: "portable report",
    inputs: TEST_REPORT_INPUTS,
    tests: [...SHARED_WORKFLOW_TESTS, ...PORTABLE_REPORT_TESTS],
  },
  {
    kind: "static report",
    inputs: STATIC_REPORT_INPUTS,
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciFailureReport.test.ts",
      "tests/boundary/filesystem/ciFeedback.test.ts",
      "tests/boundary/filesystem/ciStaticArtifacts.test.ts",
      "tests/boundary/filesystem/staticCheckReports.test.ts",
      "tests/boundary/filesystem/staticTaskCache.test.ts",
      "tests/boundary/filesystem/typedLintRules.test.ts",
    ],
  },
  {
    kind: "timing report",
    inputs: [".github/workflows/ci-timings.yml", ...TIMING_BATCH_REPORT_INPUTS],
    tests: [...SHARED_WORKFLOW_TESTS, ...TIMING_REPORT_TESTS],
  },
  {
    kind: "cache retention",
    inputs: [CACHE_RETENTION_WORKFLOW, CACHE_RETENTION_SCRIPT],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciCacheRetention.test.ts",
    ],
  },
  {
    kind: "platform gate",
    inputs: PLATFORM_GATE_INPUTS,
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/cli/developmentTests.test.ts",
      "tests/boundary/filesystem/ciDarwinGatedTests.test.ts",
      "tests/boundary/filesystem/ciTestProjects.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      CI_TEST_SELECTION_TEST,
      CURATED_WINDOWS_TEST,
    ],
  },
  {
    kind: "job timings",
    inputs: [JOB_TIMINGS],
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      ...PORTABLE_REPORT_TESTS,
      ...TIMING_REPORT_TESTS,
    ],
  },
];
const ciTestGroupFor = (path) =>
  CI_TEST_GROUPS.find(({ inputs }) => inputs.includes(path));
const EXPLICIT_TEST_OWNERS = [
  ...ROUTING_TESTS.map((test) => [LANE_PATHS, test]),
  ...Object.values(SELECTION_TEST_FIXTURES).map((path) => [
    path,
    CI_TEST_SELECTION_TEST,
  ]),
  ...FULL_COVERAGE_REPORT_INPUTS.flatMap((path) =>
    [
      CI_CHANGE_SCOPE_TEST,
      "tests/boundary/filesystem/ciCoverageReports.test.ts",
      "tests/boundary/filesystem/ciFeedback.test.ts",
      "tests/boundary/filesystem/ciRequiredLanes.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      "tests/boundary/filesystem/knipBuild.test.ts",
    ].map((test) => [path, test]),
  ),
  ...PR_CI_HEALTH_INPUTS.flatMap((path) =>
    PR_CI_HEALTH_TESTS.map((test) => [path, test]),
  ),
  ...[
    CI_CHANGE_SCOPE_TEST,
    "tests/boundary/filesystem/ciPrEvents.test.ts",
    "tests/boundary/filesystem/ciRequiredLanes.test.ts",
    "tests/boundary/filesystem/workflowActionPinning.test.ts",
  ].map((owner) => [".github/workflows/pr-title.yml", owner]),
  ...[
    "tests/boundary/pcap/pcapProviderCrossPlatform.test.ts",
    "tests/boundary/pcap/pcapProviderWindowsStubs.test.ts",
  ].map((owner) => ["tests/fixtures/pcap/{tshark,capinfos}-stub.cmd", owner]),
  ["tests/fixtures/cli-parity/*.txt", cliParity],
  [
    "tests/boundary/cli/cliContractSchemaParity.uncomparable.json",
    "tests/boundary/cli/cliContractSchemaParity.test.ts",
  ],
  ...Object.entries(MODULE_TEST_OWNERS).flatMap(([pattern, tests]) =>
    tests.map((test) => [pattern, test]),
  ),
];
const PROVIDER_CHECKOUT_TEST =
  "tests/boundary/filesystem/ciProviderCheckouts.test.ts";
const WEBSITE_WORKFLOW_TEST =
  "tests/boundary/filesystem/releaseWorkflow.test.ts";
const VERIFIER_WORKFLOW_OWNERS = new Map(
  Object.entries({
    ...CI_COMPANION_WORKFLOWS,
    codeql: ["tests/boundary/filesystem/ciCodeqlScope.test.ts"],
    "ghidra-bridge-sources": [
      PROVIDER_CHECKOUT_TEST,
      "tests/boundary/filesystem/ghidraBridgeSources.test.ts",
    ],
    nix: NIX_CHECK_TESTS,
    "real-agentenv": [PROVIDER_CHECKOUT_TEST],
    "real-android-metadata": [],
    "real-apk-signature": [PROVIDER_CHECKOUT_TEST],
    "real-binary-layout": [PROVIDER_CHECKOUT_TEST],
    "real-browser": [PROVIDER_CHECKOUT_TEST],
    "real-client-registration": [BUILD_ARCHIVE_TEST],
    "real-cutter": [
      PROVIDER_CHECKOUT_TEST,
      "tests/boundary/cli/cutterVerifierPlatform.test.ts",
    ],
    "real-evm-interface": [],
    "real-ghidra-windows": [
      PROVIDER_CHECKOUT_TEST,
      "tests/conformance/providers/ghidra/realGhidraWindowsWorkflow.test.ts",
    ],
    "real-go-binary": [PROVIDER_CHECKOUT_TEST],
    "real-hopper": [PROVIDER_CHECKOUT_TEST],
    "real-hopper-linux": [PROVIDER_CHECKOUT_TEST],
    "real-javascript-recovery": [PROVIDER_CHECKOUT_TEST],
    "real-jvm-archives": [
      "tests/boundary/filesystem/realJvmArchivesWorkflow.test.ts",
    ],
    "real-jvm-class-identity": [],
    "real-jvm-source": [],
    "real-packet-capture": ["tests/evaluation/providerRequiredCases.test.ts"],
    "real-recorded-crash": [PROVIDER_CHECKOUT_TEST],
    "real-rizin": [],
    "real-signal-recording": ["tests/evaluation/providerRequiredCases.test.ts"],
    "real-termux": [BUILD_ARCHIVE_TEST],
    "real-web-network-captures": [
      PROVIDER_CHECKOUT_TEST,
      "tests/boundary/filesystem/nativeProfileDownload.test.ts",
    ],
    "real-web-runtime": [PROVIDER_CHECKOUT_TEST],
    "real-web-source-map": [PROVIDER_CHECKOUT_TEST],
    "sqlite-runtime": [],
    "website-check": [WEBSITE_WORKFLOW_TEST],
    "website-contributors": [WEBSITE_WORKFLOW_TEST],
    "website-pages": [WEBSITE_WORKFLOW_TEST],
  }).map(([name, owners]) => [
    workflowPath(name),
    [...SHARED_WORKFLOW_TESTS, ...owners],
  ]),
);
const ARCHIVE_WORKFLOWS = new Map(
  [...VERIFIER_WORKFLOW_OWNERS].filter(([, tests]) =>
    tests.includes(BUILD_ARCHIVE_TEST),
  ),
);
const TEST_INVENTORY_OWNER = "tests/boundary/filesystem/ciTestProjects.test.ts";
const explicitTestOwners = (path) => [
  ...new Set([
    ...(isNixCheckInput(path) ? NIX_CHECK_TESTS : []),
    ...(path === BUILD_ARCHIVE ? [...ARCHIVE_WORKFLOWS.values()].flat() : []),
    ...(VERIFIER_WORKFLOW_OWNERS.get(path) ?? []),
    ...(ciTestGroupFor(path)?.tests ?? []),
    ...EXPLICIT_TEST_OWNERS.filter(([pattern]) =>
      matchesGlob(path, pattern),
    ).map(([, owner]) => owner),
    ...bridgeOwnersFor(path).flatMap(({ explicitTests }) => explicitTests),
  ]),
];
const isVerifier = (path) =>
  /^scripts\/(verify-[^/]+|verify\/.+)\.m[jt]s$/u.test(path);
const isTypedVerifier = (path) => path.endsWith(".mts") && isVerifier(path);
const isScriptLibrary = (path) =>
  !isCheckerInput(path) &&
  /^scripts\/(?:lib|fixtures)\/.+\.m?[jt]s$/u.test(path);
const isModule = (path) =>
  !isCheckerInput(path) &&
  (/^(src|tests)\/.+\.m?ts$/u.test(path) ||
    isVerifier(path) ||
    isScriptLibrary(path));
const isHelper = (path) =>
  !isTest(path) &&
  !isCheckerInput(path) &&
  (/^tests\/.+\.(?:[cm]?[jt]s|d\.m?ts)$/u.test(path) ||
    /^src\/.+\.fixture[^/]*\.ts$/u.test(path) ||
    isVerifier(path) ||
    isScriptLibrary(path));
const STATIC_CHECKER_CONFIG =
  /^(?:tsconfig(?:\..+)?\.json|\.oxlintrc\.json|\.oxfmtrc\.json|\.jscpd\.json|knip\.json|stryker(?:\..+)?\.config\.mjs)$/u;
const isScriptConsumer = (path) =>
  (!isHelper(path) || isTypedVerifier(path)) &&
  !isCheckerInput(path) &&
  !STATIC_CHECKER_CONFIG.test(path) &&
  !path.startsWith(".github/ISSUE_TEMPLATE/") &&
  (/^scripts\/.+\.(?:m?[jt]s|cjs)$/u.test(path) ||
    (/^[^/]+\.(?:m?[jt]s|cjs|json)$/u.test(path) &&
      path !== "package-lock.json") ||
    /^\.github\/.+\.ya?ml$/u.test(path) ||
    /^\.husky\/[^/]+$/u.test(path));
const DOCS_CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
// Prose and documentation/license metadata that tests may read by path. Other
// non-module inputs (unmapped fixtures, data, scripts, workflows, package
// metadata) are not traced, so they run everything.
const isProse = (path) =>
  path === "LICENSE" ||
  path.startsWith(".github/ISSUE_TEMPLATE/") ||
  (path.endsWith(".md") && !/^(src|tests)\//u.test(path)) ||
  (path.startsWith("docs/") &&
    !DOCS_CODE.test(path) &&
    !path.endsWith("/package.json")) ||
  path.startsWith("licenses/");
const requiresTestConsumer = (path) =>
  (isFixturePath(path) ||
    isTypedVerifier(path) ||
    (path.startsWith("tests/support/") && path.endsWith(".ts"))) &&
  !isTest(path) &&
  !isProse(path) &&
  !isCheckerInput(path) &&
  explicitTestOwners(path).length === 0;
export const isTestHelperModule = (path) =>
  path.endsWith(".ts") && requiresTestConsumer(path);
const isNonModuleFixture = (path) =>
  requiresTestConsumer(path) && !isModule(path);
const ERROR_CLASSIFICATION = /^src\/domain\/analysisError/u;
const untracedInput = (path) =>
  !isTest(path) &&
  SHARED_BOUNDARY.test(path) &&
  path !== LANE_PATHS &&
  path !== BUILD_ARCHIVE &&
  !FULL_COVERAGE_REPORT_INPUTS.includes(path) &&
  !ciTestGroupFor(path) &&
  !PR_CI_HEALTH_INPUTS.includes(path)
    ? `Shared boundary: ${path}`
    : !isTest(path) && ERROR_CLASSIFICATION.test(path)
      ? `Error classification: ${path}`
      : !isModule(path) &&
          !isProse(path) &&
          !isCheckerInput(path) &&
          !isNonModuleFixture(path) &&
          explicitTestOwners(path).length === 0
        ? `Input is not traced to tests: ${path}`
        : undefined;

export function traceAffectedTests({ files, snapshot }) {
  const untraced = files.flatMap((path) => untracedInput(path) ?? []);

  const tracked = snapshot.list();
  const trackedSet = new Set(tracked);
  for (const path of files)
    if (FULL_COVERAGE_REPORT_INPUTS.includes(path) && !trackedSet.has(path))
      untraced.push(`Missing coverage reporter ${path}`);
  const tests = tracked.filter(isTest);
  const helpers = tracked.filter(isHelper);
  const checkCompanions = (kind, allowed) => {
    for (const path of files) {
      if (!trackedSet.has(path))
        untraced.push(`Missing ${kind} change input: ${path}`);
      else if (!isTest(path) && !allowed(path))
        untraced.push(`Mixed ${kind} change: ${path}`);
    }
  };
  const isOwnedWorkflow = (path) => VERIFIER_WORKFLOW_OWNERS.has(path);
  const changesPathTable = files.includes(LANE_PATHS);
  if (changesPathTable)
    checkCompanions(
      "lane path",
      (path) =>
        path === LANE_PATHS || path === "CHANGELOG.md" || isOwnedWorkflow(path),
    );
  for (const { kind, inputs, companions = [] } of CI_TEST_GROUPS) {
    if (!files.some((path) => inputs.includes(path))) continue;
    for (const input of inputs)
      if (!trackedSet.has(input))
        untraced.push(`Missing ${kind} input: ${input}`);
    checkCompanions(
      kind,
      (path) =>
        inputs.includes(path) ||
        companions.includes(path) ||
        CI_TEST_DOCS.has(path),
    );
  }
  if (files.some(isNixCheckInput)) {
    if (!trackedSet.has(".github/workflows/nix.yml"))
      untraced.push("Missing Nix check workflow");
    checkCompanions(
      "Nix check",
      (path) =>
        isNixCheckInput(path) ||
        path === "CHANGELOG.md" ||
        path === "CONTRIBUTING.md" ||
        path === "docs/getting-started/installation.md",
    );
  }
  const changesArchive = files.includes(BUILD_ARCHIVE);
  if (changesArchive)
    for (const workflow of ARCHIVE_WORKFLOWS.keys())
      if (!trackedSet.has(workflow))
        untraced.push(`Missing build archive workflow: ${workflow}`);
  const isWorkflowInput = changesArchive
    ? (path) => path === BUILD_ARCHIVE || ARCHIVE_WORKFLOWS.has(path)
    : isOwnedWorkflow;
  const changesWorkflow = files.includes(CI_WORKFLOW);
  if (!changesPathTable && !changesWorkflow && files.some(isWorkflowInput))
    checkCompanions(
      changesArchive ? "build archive" : "verifier workflow",
      (path) =>
        isWorkflowInput(path) ||
        CI_TEST_DOCS.has(path) ||
        path === "tests/support/workflowGit.ts" ||
        path === CI_WORKFLOW_READER,
    );
  const sources = snapshot.read([...tests, ...helpers]);
  const references = new Map();
  const sourceOf = (file) => sources.get(file) ?? "";
  const referencesFor = (file) => {
    if (!references.has(file))
      references.set(file, referencesOf(file, sourceOf(file)));
    return references.get(file);
  };
  const candidateImports = (file, targets, kind) =>
    references.has(file) || mayImport(file, sourceOf(file), targets, kind)
      ? referencesFor(file).imports
      : undefined;
  const importsAny = (file, targets, pending = targets) =>
    candidateImports(file, pending)?.some((target) => targets.has(target));

  const selected = new Map();
  const select = (path, reason) => {
    if (trackedSet.has(path) && !selected.has(path)) selected.set(path, reason);
  };
  const changedModules = files.filter(
    (path) => isModule(path) && !isTest(path),
  );
  const changedNonModuleFixtures = files.filter(isNonModuleFixture);
  const changedTests = files.filter(isTest);
  for (const path of changedTests) select(path, "changed");
  if (changesWorkflow) {
    if (!trackedSet.has(CI_WORKFLOW_READER))
      untraced.push(`Missing CI workflow reader: ${CI_WORKFLOW_READER}`);
    if (!changedModules.includes(CI_WORKFLOW_READER))
      changedModules.push(CI_WORKFLOW_READER);
    for (const path of tests)
      if (
        path.startsWith("tests/boundary/filesystem/ci") ||
        sourceOf(path).includes("ci.yml")
      )
        select(path, "owner");
  }

  const removedTests = changedTests.filter((path) => !trackedSet.has(path));
  if (removedTests.length) {
    if (!trackedSet.has(TEST_INVENTORY_OWNER))
      untraced.push(
        `Missing test owner ${TEST_INVENTORY_OWNER} for ${removedTests[0]}`,
      );
    else select(TEST_INVENTORY_OWNER, "inventory");
    const directories = new Set(
      removedTests.map((path) => posix.dirname(path)),
    );
    for (const test of tests)
      if (
        directories.has(posix.dirname(test)) &&
        /\breaddir(?:Sync)?\s*\(/u.test(sourceOf(test))
      )
        select(test, "beside");
  }

  const isNamedTarget = (path) =>
    isTest(path) || path.startsWith("scripts/") || isFixturePath(path);
  const mentionsPath = (file, path) =>
    sourceOf(file).includes(path) ||
    (isFixturePath(path) &&
      mayNameFixtureDirectory(file, sourceOf(file)) &&
      referencesFor(file).fixtureDirectories.some((directory) =>
        path.startsWith(directory),
      ));
  const hasLiteralPath = (file, path) =>
    sourceOf(file).includes(path) && referencesFor(file).literalPaths.has(path);
  const matchNames = (paths, matches = mentionsPath) => {
    let marker = TEST_SUFFIX;
    let otherPaths = paths.filter(
      (path) => !isTest(path) || isFixturePath(path),
    );
    if (paths.length > 1 && paths.length - otherPaths.length < 2) {
      marker = "scripts/";
      otherPaths = paths.filter((path) => !path.startsWith(marker));
    }
    const multiple = paths.length - otherPaths.length > 1;
    return (file) => {
      const candidates =
        multiple && !sourceOf(file).includes(marker) ? otherPaths : paths;
      return candidates.some((path) => matches(file, path));
    };
  };

  const throughHelpers = (seed, matches = mentionsPath) => {
    const reached = new Set(seed);
    for (let scanned = 0; scanned < reached.size;) {
      const added = [...reached].slice(scanned);
      const pending = new Set(added);
      const namesReached = matchNames(added.filter(isNamedTarget), matches);
      scanned = reached.size;
      for (const helper of helpers) {
        if (reached.has(helper)) continue;
        if (importsAny(helper, reached, pending) || namesReached(helper)) {
          reached.add(helper);
          pending.add(helper);
        }
      }
    }
    return reached;
  };
  const affected = throughHelpers([
    ...changedModules,
    ...changedNonModuleFixtures,
    ...changedTests,
  ]);
  for (const path of new Set([...files, ...affected])) {
    for (const owner of explicitTestOwners(path)) {
      if (!trackedSet.has(owner))
        untraced.push(`Missing test owner ${owner} for ${path}`);
      else select(owner, "owner");
    }
  }
  for (const test of tests)
    if (importsAny(test, affected)) select(test, "imports");
  const named = (reached) => [
    ...new Set([...files, ...[...reached].filter(isNamedTarget)]),
  ];

  const hasTestConsumer = (path) => {
    const reached = throughHelpers([path], hasLiteralPath);
    const namesReached = matchNames(
      [...reached].filter(isNamedTarget),
      hasLiteralPath,
    );
    return tests.some(
      (test) => importsAny(test, reached) || namesReached(test),
    );
  };

  for (const input of files.filter(requiresTestConsumer))
    if (
      (isTypedVerifier(input) && !trackedSet.has(input)) ||
      !hasTestConsumer(input)
    )
      untraced.push(`Input is not traced to tests: ${input}`);
  for (const library of changedModules.filter(isScriptLibrary))
    if (!hasTestConsumer(library))
      untraced.push(`No test reaches shared script module: ${library}`);

  const namesScriptBasename = (source, libraryPath) => {
    const code = source.replace(/^\s*(?:\/\/|#).*$/gmu, "");
    const escaped = posix
      .basename(libraryPath)
      .replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`(?<![\\w-])${escaped}(?![\\w.-])`, "u").test(code);
  };
  const libraries = [...affected].filter(isScriptLibrary);
  if (libraries.length) {
    const consumers = tracked.filter(isScriptConsumer);
    const consumerSources = snapshot.read(consumers);
    for (const consumer of consumers) {
      const source = consumerSources.get(consumer) ?? "";
      if (!mayImport(consumer, source, libraries)) continue;
      const targets = new Set(referencesOf(consumer, source).imports);
      const library = libraries.find(
        (path) =>
          targets.has(path) ||
          (consumer !== LANE_PATHS && namesScriptBasename(source, path)),
      );
      if (library !== undefined)
        untraced.push(
          `Script consumer is not traced: ${consumer} uses ${library}`,
        );
    }
  }

  const changedOwners = new Set(
    changedModules
      .filter(isPresentationOwner)
      .map((path) => posix.dirname(path)),
  );
  if (changedOwners.size) {
    const launchers = throughHelpers(
      helpers.filter((path) => LAUNCHES_BUILT_RUNTIME.test(sourceOf(path))),
    );
    for (const test of tests) {
      const targets = candidateImports(test, changedOwners, "directory");
      if (
        targets?.some((target) => changedOwners.has(posix.dirname(target))) &&
        (LAUNCHES_BUILT_RUNTIME.test(sourceOf(test)) ||
          targets.some((target) => launchers.has(target)))
      )
        select(test, "built");
    }
  }

  for (const path of changedModules) {
    const stem = path.replace(/\.m?[jt]s$/u, "");
    for (const test of tests)
      if (
        posix.dirname(test) === posix.dirname(path) &&
        (test.startsWith(`${stem}.`) ||
          /\breaddir(?:Sync)?\s*\(/u.test(sourceOf(test)))
      )
        select(test, "beside");
  }
  const checkedGlobs = new Set();
  for (const path of files) {
    const patterns = ownedTests(path).filter((glob) => !checkedGlobs.has(glob));
    if (!patterns.length) continue;
    for (const glob of patterns) checkedGlobs.add(glob);
    for (const test of tests)
      if (patterns.some((glob) => matchesGlob(test, glob)))
        select(test, "owner");
  }
  const namesAffected = matchNames(named(affected));
  for (const test of tests) if (namesAffected(test)) select(test, "names");
  if (
    selected.size > 0 &&
    files.some((path) => /^scripts\/.+\.(?:m?js|ts)$/u.test(path))
  )
    select("tests/evaluation/verifierCdpCommands.test.ts", "owner");
  return { selected, untraced };
}

const full = (reason) => ({ version: 3, mode: "full", reason });

export function planTestSelection({
  files,
  event,
  tier,
  code,
  packageChecks,
  workflowStepsOnly = false,
  snapshot,
}) {
  if (event !== "pull_request" || tier !== "fast")
    return full("Main, ci:full and qualification runs execute every test");
  if (!code) return full("No portable tests run for this change");
  if (!files.length) return full("No changed paths available");
  if (files.includes(CI_WORKFLOW) && !workflowStepsOnly)
    return full(`Input is not traced to tests: ${CI_WORKFLOW}`);
  const untracedPath = files.map(untracedInput).find(Boolean);
  if (untracedPath !== undefined) return full(untracedPath);
  const { selected, untraced } = traceAffectedTests({ files, snapshot });
  if (untraced.length) return full(untraced[0]);
  const paths = [...selected.keys()].sort();
  if (!paths.length)
    return full("No test imports, names or sits beside a changed path");
  const overCap = paths.length > SELECTION_CAP;
  const capReason = `${paths.length} affected test files exceed the ${SELECTION_CAP}-file selection cap`;
  if (paths.length > SHADOW_CAP) return full(capReason);
  for (const path of paths)
    try {
      projectForTest(path);
    } catch {
      return full(overCap ? capReason : `No single test project runs ${path}`);
    }
  if (overCap) return { ...full(capReason), shadowFiles: paths };
  const reasons = Object.groupBy([...selected.values()], (reason) => reason);
  const filesPerShard = packageChecks
    ? FILES_PER_PACKAGE_SHARD
    : FILES_PER_SHARD;
  return {
    version: 3,
    mode: "selected",
    reason: `Affected tests: ${Object.entries(reasons)
      .map(([reason, entries]) => `${entries.length} ${reason}`)
      .join(", ")}`,
    files: paths,
    shards: Math.min(MAX_SHARDS, Math.ceil(paths.length / filesPerShard)),
  };
}

export function parseTestSelection(value) {
  const plan = typeof value === "string" ? JSON.parse(value) : value;
  const files = plan?.files;
  const valid =
    plan?.version === 3 &&
    typeof plan.reason === "string" &&
    (plan.mode === "full"
      ? files === undefined && plan.shards === undefined
      : plan.mode === "selected" &&
        Array.isArray(files) &&
        files.length > 0 &&
        files.length <= SELECTION_CAP &&
        new Set(files).size === files.length &&
        files.every(
          (path) =>
            typeof path === "string" &&
            isTest(path) &&
            /^(src|tests)\//u.test(path) &&
            !path.split("/").some((part) => ["", ".", ".."].includes(part)),
        ) &&
        Number.isInteger(plan.shards) &&
        plan.shards >= 1 &&
        plan.shards <= Math.min(MAX_SHARDS, files.length));
  if (!valid) throw new Error("Invalid portable test selection plan");
  return plan;
}

export function linuxX64TestShards(tier, plan) {
  if (tier !== "fast") return [];
  const shards = testShards(tier, plan);
  if (plan.mode === "full") return shards.slice(-1);
  return plan.files.some((path) => LINUX_X64_BUILT_TEST_FILES.includes(path))
    ? shards
    : [];
}

export function planFastBuiltShard(shard) {
  const selection = { mode: "full" };
  const shards = testShards("fast", selection);
  const index = shards.indexOf(shard);
  if (index < 0) throw new Error(`Invalid fast built shard: ${shard ?? ""}`);
  if (linuxX64TestShards("fast", selection).includes(shard))
    return { architecture: "x64" };
  return { architecture: "arm64", shard: `${index + 1}/${shards.length - 1}` };
}

const shardsOf = (count) =>
  Array.from({ length: count }, (_, index) => `${index + 1}/${count}`);

export function testShards(tier, plan) {
  if (plan.mode === "selected") return shardsOf(plan.shards);
  return shardsOf(tier === "fast" ? 10 : 12);
}
