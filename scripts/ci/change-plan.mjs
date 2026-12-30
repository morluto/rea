import { matchesGlob } from "node:path";
import { verifiedCommentRemovals } from "./comment-removals.mjs";
import { CI_WORKFLOW, verifiedWorkflowSteps } from "./workflow-steps.mjs";
import { isLivingProsePath } from "../lib/docs-facts.mjs";
import {
  mayGateTestToDarwin,
  mayGateTestToWindows,
} from "./darwin-gate-candidates.mjs";
import {
  CI_FLAGS as flags,
  MANUAL_VERIFIERS,
  AUTOMATIC_VERIFIERS,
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
  CI_TEST_DOCS,
  LANE_PATHS,
  PLATFORM_GATE_INPUTS,
  SQLITE_TEST_INPUTS,
  TEST_OWNERS,
  TEST_REFERENCES,
} from "./scopes.mjs";
import { SELECTION_CAP, testShards } from "./test-plan.mjs";
import {
  isNixCheckInput,
  isTestHelperModule,
  planTestSelection,
} from "./test-selection.mjs";

const GUARDED_WORKFLOWS = new Set([
  ".github/workflows/codeql.yml",
  ".github/workflows/pr-title.yml",
  ".github/workflows/ci-full-pr.yml",
  ".github/workflows/release.yml",
  ".github/workflows/release-recovery.yml",
  ".github/workflows/release-abandon.yml",
  ".github/workflows/real-ghidra-windows.yml",
  ".github/workflows/sqlite-runtime.yml",
  ".github/workflows/ci-timings.yml",
  CACHE_RETENTION_WORKFLOW,
  ".github/workflows/mutation.yml",
]);
const FIXTURE_SOURCES = [
  "scripts/build-conformance-fixtures.mjs",
  "scripts/verify-conformance-fixtures.mjs",
  "scripts/lib/conformance-fixtures.mjs",
  "tests/conformance/c/**",
  "tests/conformance/napi/**",
  "tests/conformance/objc/**",
  "tests/conformance/swift/**",
  "tests/conformance/versions/**",
];
const CI_ROUTING_SCRIPTS = new Set([
  LANE_PATHS,
  TEST_OWNERS,
  TEST_REFERENCES,
  "scripts/ci/test-selection.mjs",
  "scripts/ci/test-selection.d.mts",
  "scripts/ci/test-plan.mjs",
  "scripts/ci/test-plan.d.mts",
  ...CHANGE_PLAN_INPUTS,
  ...PLATFORM_GATE_INPUTS,
  CACHE_RETENTION_SCRIPT,
]);
const PORTABLE_CI_REPORTERS = new Set([
  "scripts/ci/artifacts.d.mts",
  "scripts/ci/artifacts.mjs",
  ...FULL_COVERAGE_REPORT_INPUTS,
  ...TIMING_BATCH_REPORT_INPUTS,
  "scripts/ci/test-blob-reporter.mjs",
  "scripts/ci/github-api.d.mts",
  "scripts/ci/github-api.mjs",
  JOB_TIMINGS,
  "scripts/ci/junit-reporter.mjs",
  ...PR_CI_HEALTH_INPUTS,
  "scripts/ci/summary-text.mjs",
  "scripts/ci/test-progress-reporter.mjs",
  "scripts/ci/test-timing-reporter.mjs",
  ...TEST_REPORT_INPUTS,
]);
const STATIC_CODE_ONLY_INPUTS = [
  ...STATIC_REPORT_INPUTS,
  "scripts/ci/static-task-context.d.mts",
  "scripts/ci/static-task-context.mjs",
  "scripts/lib/module-layers.baseline.json",
  "scripts/lib/module-layers.*",
  "scripts/lib/module-boundaries.*",
  "scripts/verify-module-boundaries.mjs",
  "scripts/verify/architecture-guards.mjs",
  "scripts/verify/*-guard.*",
  "scripts/verify/rea-numeric-limits.mjs",
  "scripts/verify/source-tokens.*",
  "scripts/verify/keyed-first-match.*",
  "scripts/verify/reason-marker.*",
  "scripts/verify/baselines/*.json",
  "scripts/lint/**",
  ".oxlintrc.json",
  ".oxfmtrc.json",
  ".jscpd.json",
  "knip.json",
  "tsconfig.scripts.json",
  "scripts/verify-advertised-schemas.mjs",
  "scripts/verify/advertised-schemas/**",
  "scripts/verify/mcp-client-validation.*",
  "scripts/verify-test-discovery.mjs",
  "scripts/verify-test-temp-hygiene.mjs",
  "scripts/lib/test-projects.mjs",
];
const DOCS_AND_CODE_INPUTS = [
  "scripts/check-doc-facts.mjs",
  "scripts/generate-completion-ledger.mjs",
  "scripts/lib/completion-ledger-generation.mts",
  "scripts/generate-error-schema.mjs",
  "scripts/generate-third-party-inventory.mjs",
  "scripts/lib/product-catalog.*",
  "scripts/lib/catalog-core.*",
  "scripts/lib/catalog-cli.*",
];
const DOCS_CHECK_SCRIPTS = [
  "artifacts:error-schema",
  "artifacts:managed-evidence",
  "artifacts:product-catalog",
  "docs:check",
  "docs:check:built",
  "docs:build",
  "docs:generate",
  "docs:prepare",
  "test:local",
  "verify:docs:routes",
];
const isLiteralPath = (path) =>
  /^[\w.-]+(?:\/[\w.-]+)*$/u.test(path) &&
  !/(?:^|\/)\.{1,2}(?:\/|$)/u.test(path);

const literalTopDirectory = (path) =>
  path.includes("..") ? undefined : /^[a-z0-9_-]+\//u.exec(path)?.[0];

const matchesAny = (file, patterns) => {
  const literal = isLiteralPath(file);
  const directory = literalTopDirectory(file);
  return patterns.some((pattern) => {
    const required = literalTopDirectory(pattern);
    if (directory && required && directory !== required) return false;
    if (literal && isLiteralPath(pattern)) return file === pattern;
    return matchesGlob(file, pattern);
  });
};

const isTestFile = (file) =>
  /^(src|tests)\/.*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file);

const isTestFileExcludedFromBuild = (file) =>
  isTestFile(file) && (file.startsWith("tests/") || file.endsWith(".test.ts"));

const TYPED_LINT_FILE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const TYPED_LINT_OUTPUT_MAX_BYTES = 16 * 1024;

const selectTypedLintFiles = (files, isCheckedOut) => {
  const candidates = files.filter((file) =>
    TYPED_LINT_FILE_EXTENSION.test(file),
  );
  if (!candidates.length) return [];
  const selected = candidates.filter(isCheckedOut);
  return Buffer.byteLength(JSON.stringify(selected)) <=
    TYPED_LINT_OUTPUT_MAX_BYTES
    ? selected
    : null;
};

const TEST_PATHSPEC_MAX_BYTES = 8 * 1024;

const readChangedTests = (repository, head, files) => {
  const changedTests = files.filter((file) =>
    /^(src|tests)\/.*\.test\.ts$/u.test(file),
  );
  if (changedTests.length === 0) return new Map();
  const paths = changedTests.join("\0");
  const useLiteralPaths =
    !paths.includes("\uFFFD") &&
    Buffer.byteLength(paths) <= TEST_PATHSPEC_MAX_BYTES;
  const present = new Set(
    repository.listFiles(head, useLiteralPaths ? changedTests : []),
  );
  return repository.readFiles(
    head,
    changedTests.filter((file) => present.has(file)),
  );
};

const testSelectionSnapshot = (repository) => {
  const batches = [];
  let checkout;
  let tracked;
  const view = () =>
    (checkout ??= {
      files: repository.listFiles("HEAD", []),
      read: (paths) => repository.readFiles("HEAD", paths),
    });
  return {
    list() {
      checkout ??= repository.fileSnapshot?.("HEAD");
      return view().files;
    },
    has: (file) => (tracked ??= new Set(view().files)).has(file),
    read(paths) {
      const sources = view().read(paths);
      batches.push(sources);
      return sources;
    },
    selectedSource: (path) => {
      const source = batches.find((batch) => batch.has(path))?.get(path);
      if (source === undefined)
        throw new Error(`Missing selected test source: ${path}`);
      return [path, source];
    },
  };
};

const gatedTestCandidates = (sources, mayGateTest) => [
  ...new Set(
    sources.filter(([, source]) => mayGateTest(source)).map(([file]) => file),
  ),
];

const isGhidraSource = (path) =>
  !isTestFile(path) &&
  matchesAny(path, ["src/ghidra/*.ts", "bridge/ghidra/*.java"]);

const owningLanes = (file, namedOnly = false) =>
  Object.entries(CI_LANES)
    .filter(([, { paths }]) =>
      matchesAny(
        file,
        namedOnly ? paths.filter((pattern) => !pattern.includes("**")) : paths,
      ),
    )
    .map(([owner]) => owner);

const isUnscopedTestHelper = (path) =>
  !isTestFile(path) &&
  isTestHelperModule(path) &&
  owningLanes(path).length === 0;

/**
 * @param {import("./change-plan.d.mts").ChangePlanRequest} request
 * @param {import("./change-plan.d.mts").ChangePlanRepository} repository
 * @returns {import("./change-plan.d.mts").ChangePlan}
 */
export function planChanges(request, repository) {
  const selected = Object.fromEntries(flags.map((flag) => [flag, false]));
  const reasons = [];
  const selectAll = (reason) => {
    for (const flag of flags) selected[flag] = true;
    reasons.push(reason);
  };
  const selectRuntime = (reason) => {
    selected.code = true;
    selected.runtime = true;
    reasons.push(reason);
  };
  function classifyPackage(base, head) {
    const before = JSON.parse(repository.readFile(base, "package.json"));
    const after = JSON.parse(repository.readFile(head, "package.json"));
    const { scripts: beforeScripts, ...beforeRest } = before;
    const { scripts: afterScripts, ...afterRest } = after;
    const compilerDependencies = (metadata) => ({
      dependencies: {
        typescript: metadata.dependencies?.typescript,
        tsrs: metadata.dependencies?.tsrs,
      },
      devDependencies: {
        typescript: metadata.devDependencies?.typescript,
        tsrs: metadata.devDependencies?.tsrs,
      },
    });
    const lifecycleChanged = (name) =>
      [name, `pre${name}`, `post${name}`].some(
        (key) => beforeScripts?.[key] !== afterScripts?.[key],
      );
    const compilerScripts = [
      "compile",
      "typecheck",
      "build",
      "build:cached",
      "test:prepare",
      "docs:prepare",
      "verify:frida:bindings",
    ];
    selected.package ||=
      JSON.stringify(compilerDependencies(before)) !==
        JSON.stringify(compilerDependencies(after)) ||
      compilerScripts.some(lifecycleChanged);
    selected.docs ||= DOCS_CHECK_SCRIPTS.some(lifecycleChanged);
    selected.readiness ||= [
      "build:fixtures",
      "verify:fixtures",
      "verify:readiness",
    ].some(lifecycleChanged);
    if (JSON.stringify(beforeRest) !== JSON.stringify(afterRest)) {
      selectRuntime("Package metadata or dependencies changed");
      return;
    }
    selected.code = true;
    const changed = [
      ...new Set([
        ...Object.keys(beforeScripts ?? {}),
        ...Object.keys(afterScripts ?? {}),
      ]),
    ].filter((key) => beforeScripts?.[key] !== afterScripts?.[key]);
    for (const script of changed) {
      const lifecycleTarget = script.replace(
        /^(?:pre|post)(?=(?:test|check|lint|format|knip)(?::|$)|jscpd(?::details)?$)/u,
        "",
      );
      if (/^test:(coverage|mutation):reverse-tools$/.test(lifecycleTarget)) {
        selected.reverse_tools = true;
        continue;
      }
      if (lifecycleTarget === "test:python") {
        selected.python = true;
        continue;
      }
      if (
        lifecycleTarget === "test:sqlite" ||
        lifecycleTarget === "test:sqlite:run"
      ) {
        selected.sqlite = true;
        continue;
      }
      if (
        /^(?:(?:test|check|lint|format|knip)(?::|$)|jscpd(?::details)?$)/u.test(
          lifecycleTarget,
        )
      )
        continue;
      if (
        /^(?:pre|post)?(?:compile:termux|build:termux(?::run)?)$/u.test(script)
      ) {
        selected.workflows = true;
        reasons.push(
          `Android build script changed; real Android verification remains manual: ${script}`,
        );
        continue;
      }
      const entrypoint = (command) =>
        /^(?:npm run build:cached && )?node (scripts\/[\w/-]+\.mjs)(?: [\w./=-]+)*$/.exec(
          command ?? "",
        )?.[1];
      const beforeEntry = entrypoint(beforeScripts?.[script]);
      const afterEntry = entrypoint(afterScripts?.[script]);
      const entries = [beforeEntry, afterEntry].filter(Boolean);
      const simple =
        (!beforeScripts?.[script] || beforeEntry) &&
        (!afterScripts?.[script] || afterEntry);
      const scriptOwners = simple
        ? entries.map((entry) => owningLanes(entry))
        : [];
      if (scriptOwners.length && scriptOwners.every((owners) => owners.length))
        for (const owner of scriptOwners.flat()) selected[owner] = true;
      else selectRuntime(`Shared or unknown package script: ${script}`);
    }
  }

  const { event } = request;
  if (
    !["pull_request", "push", "schedule", "workflow_dispatch"].includes(event)
  )
    throw new Error(`Unsupported CI event: ${event}`);
  const requestedFull =
    (event === "schedule" && !request.scheduleFast) ||
    event === "workflow_dispatch" ||
    request.full;
  const tier =
    event === "schedule" && request.skipFull && !request.full
      ? "reused"
      : event === "push" && request.pushWarmOnly && !request.full
        ? "warm"
        : requestedFull
          ? "full"
          : "fast";
  const fastPullRequest = event === "pull_request" && tier === "fast";
  const snapshot = testSelectionSnapshot(repository);
  const nixChecks = [];
  const classifyFile = (file, base, head, routingOnly) => {
    for (const [owner, { paths, earlyAll, earlyInputs = [] }] of Object.entries(
      CI_LANES,
    ))
      if (matchesAny(file, earlyAll ? paths : earlyInputs))
        selected[owner] = true;
    if (
      isLivingProsePath(file) ||
      file === "package-lock.json" ||
      file === "website/locales/languages.json"
    )
      selected.docs = true;
    if (file === ".git-blame-ignore-revs") return;
    if (
      file.startsWith("licenses/") ||
      file === "THIRD_PARTY_NOTICES.md" ||
      file === "DISCLAIMER.md" ||
      file === "LICENSE"
    ) {
      selected.docs = true;
      selected.code = true;
      return;
    }
    if (
      /^(README(?:_[^/]+)?\.md|AGENTS\.md|CONTRIBUTING\.md|CHANGELOG\.md|SECURITY\.md|native\/windows\/README\.md|\.github\/pull_request_template\.md)$/.test(
        file,
      ) ||
      file.startsWith("docs/") ||
      file === "scripts/documentation-routes.mjs" ||
      file === "scripts/verify-documentation-routes.mjs" ||
      file.startsWith(".github/ISSUE_TEMPLATE/")
    ) {
      selected.docs = true;
      selected.code ||=
        file.startsWith("docs/") &&
        (/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) ||
          file.endsWith("/package.json"));
      const packaged =
        file.startsWith("docs/") && matchesAny(file, CI_LANES.package.paths);
      selected.package ||= packaged;
      selected.code ||= packaged;
      selected.website ||= matchesAny(file, CI_LANES.website.paths);
      return;
    }
    if (isTestFile(file)) {
      selected.code = true;
      for (const [owner, { paths, testInputs }] of Object.entries(CI_LANES))
        if (testInputs && matchesAny(file, paths)) selected[owner] = true;
      return;
    }
    if (
      matchesAny(file, MANUAL_VERIFIERS) &&
      !matchesAny(file, AUTOMATIC_VERIFIERS)
    ) {
      selected.code = true;
      return;
    }
    if (PORTABLE_CI_REPORTERS.has(file)) {
      selected.code = true;
      return;
    }
    if (matchesAny(file, DOCS_AND_CODE_INPUTS)) {
      selected.docs = true;
      selected.code = true;
      return;
    }
    if (matchesAny(file, STATIC_CODE_ONLY_INPUTS)) {
      selected.code = true;
      return;
    }
    if (SHARED_BOUNDARY.test(file)) {
      const owners = owningLanes(file, true);
      if (routingOnly && owners.length <= 1) selected.code = true;
      else selectRuntime(`Shared boundary on fast tier: ${file}`);
      if (owners.length === 1) selected[owners[0]] = true;
      return;
    }
    const owners = owningLanes(file);
    for (const owner of owners) selected[owner] = true;
    selected.workflows ||= /^\.github\/actions\/.+\/action\.ya?ml$/u.test(file);
    if (
      file.startsWith(".github/workflows/") ||
      file.startsWith(".github/codeql/") ||
      /^\.github\/actionlint\.ya?ml$/u.test(file)
    ) {
      selected.workflows = true;
      if (GUARDED_WORKFLOWS.has(file) || file.startsWith(".github/codeql/"))
        selected.code = true;
      if (file !== CI_WORKFLOW) return;
    }
    if (file.startsWith("website/public/examples/notes-electron/"))
      selected.code = true;
    if (owners.length === 1 && owners[0] === "website") return;
    if (/^src\/(contracts|domain)\//.test(file)) selected.docs = true;
    if (file === "package.json") {
      classifyPackage(base, head);
      return;
    }
    selected.code = true;
    if (matchesAny(file, FIXTURE_SOURCES)) selected.readiness = true;
    if (file.startsWith("tests/")) return;
    if (owners.length) {
      if (file.startsWith("src/") || file.startsWith("bridge/"))
        selected.runtime = true;
    } else if (/^(src|bridge)\//.test(file)) {
      selectRuntime(`Unowned runtime source: ${file}`);
    } else if (
      file.startsWith(".agents/skills/") ||
      file.startsWith(".cursor-plugin/skills/")
    ) {
      selected.runtime = true;
      selected.docs = true;
    } else if (fastPullRequest && isNixCheckInput(file)) {
      nixChecks.push(file);
    } else {
      selectRuntime(`Unclassified input: ${file}`);
    }
  };
  let files = [];
  let commentsOnly = false;
  let workflowStepsOnly = false;
  if (tier === "reused") {
    reasons.push(
      "Recent exact-SHA qualification reused; no fresh provider observation",
    );
  } else if (tier === "warm") {
    selected.code = true;
    reasons.push(
      "Main push warms shared static and build caches; scheduled fast sweeps verify full suites",
    );
  } else if (tier === "full") {
    selectAll("Full baseline requested by event or ci:full label");
  } else {
    const { head } = request;
    let base;
    if (event === "pull_request") {
      base = repository.mergeBase(request.base, head);
    } else {
      const candidate = request.base;
      if (candidate && /^[0-9a-f]{40}$/i.test(candidate)) {
        try {
          if (repository.isAncestor(candidate, head)) base = candidate;
        } catch {
          base = undefined;
        }
      }
      if (!base) {
        const selectFallback = event === "schedule" ? selectAll : selectRuntime;
        selectFallback(
          request.baselineReason || "No valid successful baseline ancestor",
        );
      }
    }
    if (base) {
      files = repository.changedFiles(base, head);
      commentsOnly =
        event === "pull_request" &&
        request.commentMerge &&
        verifiedCommentRemovals(
          repository,
          request.base,
          request.commentMerge,
          files,
        );
      if (commentsOnly)
        reasons.push("Verified standalone TypeScript comment removals");
      else {
        const routingOnly =
          fastPullRequest &&
          files.some((path) => CI_ROUTING_SCRIPTS.has(path)) &&
          files.every(
            (path) =>
              snapshot.has(path) &&
              (CI_ROUTING_SCRIPTS.has(path) ||
                path === CACHE_RETENTION_WORKFLOW ||
                CI_TEST_DOCS.has(path) ||
                isTestFileExcludedFromBuild(path)),
          );
        for (const file of files) classifyFile(file, base, head, routingOnly);
        if (
          fastPullRequest &&
          request.workflowMerge &&
          files.includes(CI_WORKFLOW)
        )
          workflowStepsOnly = verifiedWorkflowSteps(repository, request, {
            base,
            files,
            packageChecks: selected.package,
          });
      }
    }
    if (event === "schedule") selected.code = true;
  }
  selected.runtime ||= selected.package;
  const testSelection = planTestSelection({
    files,
    event,
    tier,
    code: selected.code,
    packageChecks: selected.package,
    workflowStepsOnly,
    snapshot,
  });
  if (testSelection.mode !== "selected")
    for (const file of nixChecks) selectRuntime(`Unclassified input: ${file}`);
  const changedTests = commentsOnly
    ? new Map()
    : readChangedTests(repository, request.head, files);
  const selectedTestInputsOnly =
    fastPullRequest &&
    testSelection.mode === "selected" &&
    files.length > 0 &&
    files.every((path) =>
      changedTests.has(path)
        ? testSelection.files.includes(path)
        : snapshot.has(path) && isUnscopedTestHelper(path),
    );
  const selectedTestsOnly =
    selectedTestInputsOnly && changedTests.size === files.length;
  const packageTestsOnly =
    selected.package &&
    selectedTestInputsOnly &&
    !testSelection.files.includes(
      "tests/evaluation/package/nativeAotDiagnostics.test.ts",
    );
  if (packageTestsOnly)
    reasons.push(
      "Selected tests only, keeping Linux x64 and Windows installed package checks",
    );
  const linux = { os: "ubuntu-latest", platform: "linux", architecture: "x64" };
  const intel =
    tier === "full"
      ? [{ os: "macos-15-intel", platform: "darwin", architecture: "x64" }]
      : [];
  const matrix = {
    include:
      selected.package && !packageTestsOnly
        ? [
            linux,
            {
              os: "ubuntu-24.04-arm",
              platform: "linux",
              architecture: "arm64",
            },
            { os: "macos-15", platform: "darwin", architecture: "arm64" },
            ...intel,
          ]
        : [linux],
  };
  const selectedSources =
    testSelection.mode === "selected"
      ? testSelection.files.map(snapshot.selectedSource)
      : [];
  const candidateSources = [...changedTests, ...selectedSources];
  const appleCandidates = selected.apple
    ? []
    : gatedTestCandidates(candidateSources, mayGateTestToDarwin);
  if (appleCandidates.length > 0) {
    selected.apple = true;
    reasons.push(`Test may be gated to macOS: ${appleCandidates[0]}`);
  }
  const appleTestFiles =
    fastPullRequest && appleCandidates.length <= SELECTION_CAP
      ? appleCandidates
      : [];
  const selectApplePackagedTests =
    selected.apple && selectedTestInputsOnly && !selectedTestsOnly;
  const gatedSelection =
    appleTestFiles.length > 0 && testSelection.mode === "selected";
  const ghidraTestGate =
    gatedSelection &&
    files.some(isGhidraSource) &&
    files.every(
      (path) =>
        snapshot.has(path) &&
        (isGhidraSource(path) ||
          changedTests.has(path) ||
          matchesAny(path, [
            "CHANGELOG.md",
            "docs/getting-started/installation.md",
            "docs/providers/ghidra*.md",
          ])),
    );
  const windowsTestFiles = gatedTestCandidates(
    candidateSources,
    mayGateTestToWindows,
  ).sort();
  if (windowsTestFiles.length > 0)
    reasons.push(
      `Affected Windows test candidates: ${windowsTestFiles.length}`,
    );
  const typedLintFiles =
    fastPullRequest && (selected.code || selected.website)
      ? selectTypedLintFiles(files, snapshot.has)
      : [];
  return {
    ...selected,
    sqlite: selectedTestsOnly
      ? files.some((path) => matchesAny(path, SQLITE_TEST_INPUTS))
      : selected.sqlite,
    tier,
    matrix,
    files,
    reasons,
    testSelection,
    advertisedSchemaChecks:
      selected.code &&
      !selectedTestInputsOnly &&
      !(
        fastPullRequest &&
        files.length > 0 &&
        files.every(isTestFileExcludedFromBuild)
      ),
    appleTestFiles,
    selectApplePackagedTests,
    appleSuites:
      (selected.apple && selectedTestsOnly) ||
      (gatedSelection && nixChecks.length > 0)
        ? ["selected"]
        : ghidraTestGate || selectApplePackagedTests
          ? ["tests"]
          : ["tests", "formats"],
    windowsTestFiles,
    windowsSuites: !selected.package
      ? ["capabilities"]
      : packageTestsOnly
        ? ["capabilities", "package", "typecheck"]
        : ["capabilities", "package", "portable", "typecheck"],
    testShards: testShards(tier, testSelection),
    typedLintFiles,
  };
}
