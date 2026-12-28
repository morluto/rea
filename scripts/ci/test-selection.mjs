import { matchesGlob, posix } from "node:path";

import {
  LINUX_X64_BUILT_TEST_FILES,
  projectForTest,
} from "../lib/test-projects.mjs";
import {
  callOpenAfterTypeArguments,
  quotedSourceText,
  tokenize,
} from "../verify/source-tokens.mjs";
import {
  FULL_COVERAGE_REPORT_INPUTS,
  PR_CI_HEALTH_INPUTS,
  SHARED_BOUNDARY,
  STATIC_REPORT_INPUTS,
  TEST_REPORT_INPUTS,
  TIMING_BATCH_REPORT_INPUTS,
} from "./lanes.mjs";
import {
  CACHE_RETENTION_SCRIPT,
  CACHE_RETENTION_WORKFLOW,
  LANE_PATHS,
  PLATFORM_GATE_INPUTS,
} from "./scopes.mjs";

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

const isTest = (path) => path.endsWith(".test.ts");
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
  "tests/boundary/filesystem/ciChangeScope.test.ts",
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
const NIX_CHECK_TESTS = [
  "tests/boundary/filesystem/ciBuildArchives.test.ts",
  "tests/boundary/filesystem/nixRegistration.test.ts",
  "tests/boundary/filesystem/nixToolchain.test.ts",
  "tests/boundary/filesystem/nixWorkflow.test.ts",
];
const SHARED_WORKFLOW_TESTS = [
  "tests/boundary/filesystem/ciCachePolicy.test.ts",
  "tests/boundary/filesystem/ciChangeScope.test.ts",
  "tests/boundary/filesystem/ciJobTimings.test.ts",
  "tests/boundary/filesystem/ciRequiredLanes.test.ts",
  "tests/boundary/filesystem/workflowActionPinning.test.ts",
];
const ROUTING_TESTS = [
  "tests/boundary/filesystem/ciChangePlanLifecycleScripts.test.ts",
  "tests/boundary/filesystem/ciChangeScope.test.ts",
  "tests/boundary/filesystem/ciFeedback.test.ts",
  "tests/boundary/filesystem/ciPrEvents.test.ts",
  "tests/boundary/filesystem/ciQualification.test.ts",
  "tests/boundary/filesystem/ciRequiredLanes.test.ts",
  "tests/boundary/filesystem/ciTestReports.test.ts",
  "tests/evaluation/ciTestSelection.test.ts",
  "tests/process-global/curatedWindowsLane.test.ts",
];
const CI_TEST_GROUPS = [
  {
    kind: "change planner",
    inputs: ["scripts/ci/change-plan.mjs", "scripts/ci/change-plan.d.mts"],
    tests: [...SHARED_WORKFLOW_TESTS, ...ROUTING_TESTS],
  },
  {
    kind: "portable report",
    inputs: TEST_REPORT_INPUTS,
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciSummaryText.test.ts",
      "tests/boundary/filesystem/ciTestHistory.test.ts",
      "tests/boundary/filesystem/ciTestReports.test.ts",
      "tests/boundary/filesystem/ciTestReportSourceContainment.test.ts",
      "tests/boundary/filesystem/ciTestSequencer.test.ts",
    ],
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
    tests: [
      ...SHARED_WORKFLOW_TESTS,
      "tests/boundary/filesystem/ciFailureReport.test.ts",
      "tests/boundary/filesystem/ciFailureReportBudget.test.ts",
      "tests/boundary/filesystem/ciFeedback.test.ts",
      "tests/boundary/filesystem/ciJobTimingsBatch.test.ts",
    ],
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
      "tests/evaluation/ciTestSelection.test.ts",
      "tests/process-global/curatedWindowsLane.test.ts",
    ],
  },
];
const ciTestGroupFor = (path) =>
  CI_TEST_GROUPS.find(({ inputs }) => inputs.includes(path));
const EXPLICIT_TEST_OWNERS = [
  ...ROUTING_TESTS.map((test) => [LANE_PATHS, test]),
  ...FULL_COVERAGE_REPORT_INPUTS.flatMap((path) =>
    [
      "tests/boundary/filesystem/ciChangeScope.test.ts",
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
    "tests/boundary/filesystem/ciChangeScope.test.ts",
    "tests/boundary/filesystem/ciPrEvents.test.ts",
    "tests/boundary/filesystem/ciRequiredLanes.test.ts",
    "tests/boundary/filesystem/workflowActionPinning.test.ts",
  ].map((owner) => [".github/workflows/pr-title.yml", owner]),
  ...[
    "tests/boundary/pcap/pcapProviderCrossPlatform.test.ts",
    "tests/boundary/pcap/pcapProviderWindowsStubs.test.ts",
  ].map((owner) => ["tests/fixtures/pcap/{tshark,capinfos}-stub.cmd", owner]),
  [
    "tests/fixtures/cli-parity/*.txt",
    "tests/boundary/cli/cliParityGoldens.test.ts",
  ],
  [
    "tests/boundary/cli/cliContractSchemaParity.uncomparable.json",
    "tests/boundary/cli/cliContractSchemaParity.test.ts",
  ],
  [
    "src/application/binaryDiagnostics/ElfDebugLinkService.ts",
    "tests/acceptance/elfDebugLinkCli.test.ts",
  ],
  [
    "tests/support/targetFailure/readers/*.ts",
    "tests/acceptance/targetFailureConformance.test.ts",
  ],
  [
    "src/artifacts/KubernetesAuditLogArtifactReader.ts",
    "tests/acceptance/kubernetesAuditLogCli.test.ts",
  ],
  [
    "src/domain/firmware/devicetreeParser.ts",
    "tests/acceptance/devicetreeCli.test.ts",
  ],
  [
    "src/native/debugMap/DelphiMapParser.ts",
    "tests/acceptance/delphiMapCliMcp.test.ts",
  ],
  [
    "src/application/wasm/WasmInterfaceComparisonService.ts",
    "tests/acceptance/wasmInterfaceComparison.test.ts",
  ],
  [
    "src/domain/managed/managedMemberPointers.ts",
    "src/dotnet/ManagedMemberPointers.test.ts",
  ],
  ...[
    "tests/acceptance/arArchiveExtraction.test.ts",
    "tests/boundary/filesystem/arArchiveExtraction.test.ts",
  ].map((owner) => ["src/artifacts/ArArtifactReader.ts", owner]),
  ...[
    "tests/acceptance/vsixPackageCli.test.ts",
    "tests/boundary/mcp/vsixPackageMcp.test.ts",
  ].map((owner) => ["src/vsix/VsixPackageParser.ts", owner]),
  ...[
    "tests/acceptance/tarArchiveCli.test.ts",
    "tests/boundary/mcp/tarArchiveMcp.test.ts",
  ].map((owner) => ["src/artifacts/tar/TarArtifactReader.ts", owner]),
  [
    "src/domain/zipPackageFormat.ts",
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
  ],
  [
    "src/domain/zipPackageFormat.ts",
    "tests/boundary/filesystem/zipDetection.test.ts",
  ],
  [
    "src/resources/ZipArtifactReader.ts",
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
  ],
  ...[
    "src/artifacts/Zip64TailCompatibility.test.ts",
    "src/artifacts/ZipArtifactReader.test.ts",
    "src/artifacts/ZipMemberRegion.test.ts",
    "tests/acceptance/artifactZipLeadingBytes.test.ts",
    "tests/acceptance/artifactZipOptionalZip64.test.ts",
    "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
    "tests/boundary/filesystem/zip64LeadingBytes.test.ts",
    "tests/boundary/filesystem/zipArchiveContents.test.ts",
    "tests/boundary/providers/desktopEmptyZip.test.ts",
    "tests/boundary/providers/desktopZipComments.test.ts",
    "tests/boundary/providers/desktopZipPython.test.ts",
  ].map((owner) => ["src/resources/Zip64TailReader.ts", owner]),
  [
    "src/domain/il2cpp/il2cppMetadata.ts",
    "tests/boundary/cli/artifactInputLimits.test.ts",
  ],
  [
    "src/il2cpp/Il2cppMetadataProvider.ts",
    "tests/boundary/cli/artifactInputLimits.test.ts",
  ],
  [
    "src/resources/AsarHeader.ts",
    "tests/boundary/filesystem/zipDetection.test.ts",
  ],
];
const PROVIDER_CHECKOUT_TEST =
  "tests/boundary/filesystem/ciProviderCheckouts.test.ts";
const WEBSITE_WORKFLOW_TEST =
  "tests/boundary/filesystem/releaseWorkflow.test.ts";
const VERIFIER_WORKFLOW_OWNERS = new Map(
  Object.entries({
    "ghidra-bridge-sources": [
      PROVIDER_CHECKOUT_TEST,
      "tests/boundary/filesystem/ghidraBridgeSources.test.ts",
    ],
    "real-agentenv": [PROVIDER_CHECKOUT_TEST],
    "real-android-metadata": [],
    "real-apk-signature": [PROVIDER_CHECKOUT_TEST],
    "real-binary-layout": [PROVIDER_CHECKOUT_TEST],
    "real-browser": [PROVIDER_CHECKOUT_TEST],
    "real-client-registration": [
      "tests/boundary/filesystem/ciBuildArchives.test.ts",
    ],
    "real-evm-interface": [],
    "real-go-binary": [PROVIDER_CHECKOUT_TEST],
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
    `.github/workflows/${name}.yml`,
    [...SHARED_WORKFLOW_TESTS, ...owners],
  ]),
);
const TEST_INVENTORY_OWNER = "tests/boundary/filesystem/ciTestProjects.test.ts";
const explicitTestOwners = (path) => [
  ...new Set([
    ...(NIX_CHECK_INPUTS.has(path) ? NIX_CHECK_TESTS : []),
    ...(VERIFIER_WORKFLOW_OWNERS.get(path) ?? []),
    ...(ciTestGroupFor(path)?.tests ?? []),
    ...EXPLICIT_TEST_OWNERS.filter(([pattern]) =>
      matchesGlob(path, pattern),
    ).map(([, owner]) => owner),
    ...bridgeOwnersFor(path).flatMap(({ explicitTests }) => explicitTests),
  ]),
];
const isVerifier = (path) =>
  /^scripts\/(verify-[^/]+|verify\/.+)\.mjs$/u.test(path);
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
  !isHelper(path) &&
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
const isFixturePath = (path) => path.startsWith("tests/fixtures/");
const requiresTestConsumer = (path) =>
  (isFixturePath(path) ||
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

const literalPath = (source, token) => {
  if (source[token.start] !== "`") return quotedSourceText(source, token);
  const end = source.indexOf("`", token.start + 1);
  if (end < 0) return undefined;
  const path = source.slice(token.start + 1, end);
  return path.includes("\\") ? undefined : path;
};

const endsArgument = (tokens, index, allowAdditionalArguments = true) => {
  const next = tokens[index + 1]?.text;
  return (
    next === ")" ||
    (next === "," &&
      (allowAdditionalArguments || tokens[index + 2]?.text === ")"))
  );
};

const isUrlConstructorArgument = (tokens, index) =>
  tokens[index - 3]?.text === "new" &&
  tokens[index - 2]?.text === "URL" &&
  tokens[index - 1]?.text === "(";

const hasModuleUrlBase = (tokens, comma) =>
  [",", "import", ".", "meta", ".", "url"].every(
    (text, offset) => tokens[comma + offset]?.text === text,
  ) && endsArgument(tokens, comma + 5, false);

const relativeUrlPath = (path) =>
  /^[a-z][a-z0-9+.-]*:|^[/\\?#]/iu.test(path)
    ? ""
    : /^\.{1,2}\//u.test(path)
      ? path
      : `./${path}`;

const moduleUrlPath = (specifier) => {
  const suffix = specifier.search(/[?#]/u);
  const path = suffix < 0 ? specifier : specifier.slice(0, suffix);
  if (!path.includes("%")) return path;
  if (!/^\.{1,2}\//u.test(path) || /%(?:2f|5c)/iu.test(path)) return "";
  try {
    return decodeURIComponent(path);
  } catch {
    return "";
  }
};

const moduleSpecifiers = function* (source, tokens, literals, commonJs) {
  for (const [index, path] of literals) {
    const previous = tokens[index - 1]?.text;
    const callee = tokens[index - 2]?.text;
    const resolvesPath =
      callee === "resolve" &&
      tokens[index - 3]?.text === "." &&
      ((commonJs &&
        tokens[index - 4]?.text === "require" &&
        ![".", "?."].includes(tokens[index - 5]?.text)) ||
        (tokens[index - 4]?.text === "meta" &&
          tokens[index - 5]?.text === "." &&
          tokens[index - 6]?.text === "import" &&
          ![".", "?."].includes(tokens[index - 7]?.text)));
    const call =
      previous === "(" &&
      (resolvesPath ||
        callee === "import" ||
        (commonJs &&
          callee === "require" &&
          ![".", "?."].includes(tokens[index - 3]?.text)) ||
        isUrlConstructorArgument(tokens, index));
    if (call) {
      if (!endsArgument(tokens, index, !resolvesPath)) continue;
      if (callee === "URL" && hasModuleUrlBase(tokens, index + 1)) {
        yield moduleUrlPath(relativeUrlPath(path));
        continue;
      }
      const requirePath =
        callee === "require" ||
        (resolvesPath && tokens[index - 4]?.text === "require");
      yield requirePath ? path : moduleUrlPath(path);
    } else if (
      source[tokens[index].start] !== "`" &&
      (previous === "from" || previous === "import")
    ) {
      yield moduleUrlPath(path);
    }
  }
};

const vitestImports = [
  "mock",
  "doMock",
  "unmock",
  "doUnmock",
  "importActual",
  "importMock",
];
const vitestSpecifiers = function* (source, tokens, literals) {
  if (!vitestImports.some((method) => source.includes(method))) return;
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "id" || tokens[index].text !== "vi") continue;
    if (tokens[index + 1]?.text !== ".") continue;
    const method = tokens[index + 2]?.text;
    if (!vitestImports.includes(method)) continue;
    const open = callOpenAfterTypeArguments(tokens, index + 3);
    if (open === undefined || !endsArgument(tokens, open + 1)) continue;
    const specifier = literals.get(open + 1);
    if (specifier !== undefined) yield moduleUrlPath(specifier);
  }
};

const fixtureUrlDirectory = (path, source, tokens, index) => {
  if (
    !isUrlConstructorArgument(tokens, index) ||
    tokens[index + 1]?.kind !== "id" ||
    tokens[index + 2]?.kind !== "substitution-end" ||
    tokens[index + 2].opensSubstitution ||
    !hasModuleUrlBase(tokens, index + 3)
  )
    return undefined;
  const start = tokens[index].start + 1;
  const prefix = relativeUrlPath(
    source.slice(start, source.indexOf("${", start)),
  );
  if (!prefix.endsWith("/") || /[\\?#]/u.test(prefix)) return undefined;
  const decoded = moduleUrlPath(prefix);
  if (!decoded) return undefined;
  const directory = posix.join(posix.dirname(path), decoded);
  return isFixturePath(directory) ? directory : undefined;
};

const referencesOf = (path, source) => {
  const tokens =
    source.includes("/") || source.includes("URL")
      ? tokenize(source).tokens
      : [];
  const literals = new Map();
  const fixtureDirectories = [];
  tokens.forEach((token, index) => {
    if (token.kind !== "string") return;
    if (token.opensSubstitution) {
      const directory = fixtureUrlDirectory(path, source, tokens, index);
      if (directory) fixtureDirectories.push(directory);
      return;
    }
    const value = literalPath(source, token);
    if (
      value !== undefined &&
      (value.includes("/") || isUrlConstructorArgument(tokens, index))
    )
      literals.set(index, value);
  });
  const imports = [
    ...moduleSpecifiers(source, tokens, literals, path.endsWith(".cjs")),
    ...vitestSpecifiers(source, tokens, literals),
  ]
    .filter(
      (specifier) => specifier.startsWith("./") || specifier.startsWith("../"),
    )
    .flatMap((specifier) => {
      const target = posix.normalize(
        posix.join(posix.dirname(path), specifier),
      );
      return [target, target.replace(/\.(m?)js$/u, ".$1ts")];
    });
  return {
    imports,
    literalPaths: new Set(literals.values()),
    fixtureDirectories,
  };
};

const mayImport = (file, source, targets) => {
  if (/%[\da-fA-F]{2}/u.test(source)) return true;
  for (const target of targets) {
    const stem = posix.basename(target).replace(/\.m?ts$/u, ".");
    if (source.includes(stem) || file.includes(stem)) return true;
  }
  return false;
};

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
  if (files.includes(LANE_PATHS))
    checkCompanions(
      "lane path",
      (path) => path === LANE_PATHS || path === "CHANGELOG.md",
    );
  for (const { kind, inputs } of CI_TEST_GROUPS) {
    if (!files.some((path) => inputs.includes(path))) continue;
    for (const input of inputs)
      if (!trackedSet.has(input))
        untraced.push(`Missing ${kind} input: ${input}`);
    checkCompanions(
      kind,
      (path) => inputs.includes(path) || path === "CHANGELOG.md",
    );
  }
  if (files.some((path) => NIX_CHECK_INPUTS.has(path))) {
    if (!trackedSet.has(".github/workflows/nix.yml"))
      untraced.push("Missing Nix check workflow");
    checkCompanions(
      "Nix check",
      (path) =>
        NIX_CHECK_INPUTS.has(path) ||
        path === "CHANGELOG.md" ||
        path === "docs/getting-started/installation.md",
    );
  }
  if (files.some((path) => VERIFIER_WORKFLOW_OWNERS.has(path)))
    checkCompanions(
      "verifier workflow",
      (path) =>
        VERIFIER_WORKFLOW_OWNERS.has(path) ||
        path === "CHANGELOG.md" ||
        path === "tests/support/workflowGit.ts" ||
        path === "tests/support/workflowSteps.ts",
    );
  const sources = snapshot.read([...tests, ...helpers]);
  const references = new Map();
  const sourceOf = (file) => sources.get(file) ?? "";
  const referencesFor = (file) => {
    if (!references.has(file))
      references.set(file, referencesOf(file, sourceOf(file)));
    return references.get(file);
  };
  const candidateImports = (file, targets) =>
    references.has(file) || mayImport(file, sourceOf(file), targets)
      ? referencesFor(file).imports
      : undefined;
  const importsAny = (file, targets) =>
    candidateImports(file, targets)?.some((target) => targets.has(target));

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
      sourceOf(file).includes("URL") &&
      sourceOf(file).includes("${") &&
      referencesFor(file).fixtureDirectories.some((directory) =>
        path.startsWith(directory),
      ));
  const hasLiteralPath = (file, path) =>
    sourceOf(file).includes(path) && referencesFor(file).literalPaths.has(path);
  const names = (file, paths, matches = mentionsPath) =>
    paths.some((path) => matches(file, path));

  const throughHelpers = (seed, matches = mentionsPath) => {
    const reached = new Set(seed);
    for (let scanned = 0; scanned < reached.size;) {
      const namedReached = [...reached].slice(scanned).filter(isNamedTarget);
      scanned = reached.size;
      for (const helper of helpers) {
        if (reached.has(helper)) continue;
        if (importsAny(helper, reached) || names(helper, namedReached, matches))
          reached.add(helper);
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
    const paths = [...reached].filter(isNamedTarget);
    return tests.some(
      (test) => importsAny(test, reached) || names(test, paths, hasLiteralPath),
    );
  };

  for (const input of files.filter(requiresTestConsumer))
    if (!hasTestConsumer(input))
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
      const targets = candidateImports(test, changedOwners);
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
  const reachedPaths = named(affected);
  for (const test of tests)
    if (names(test, reachedPaths)) select(test, "names");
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
  snapshot,
}) {
  if (event !== "pull_request" || tier !== "fast")
    return full("Main, ci:full and qualification runs execute every test");
  if (!code) return full("No portable tests run for this change");
  if (!files.length) return full("No changed paths available");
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
