import {
  access,
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, matchesGlob, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript6";
import { afterAll, beforeAll, expect, it as sequentialIt } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import { planChanges } from "../../../scripts/ci/change-plan.mjs";
import { gitRepository } from "../../../scripts/ci/git-repository.mjs";
import {
  parseTestSelection,
  SELECTION_CAP,
} from "../../../scripts/ci/test-selection.mjs";
import {
  executeWorkflowFixture as execFileAsync,
  workflowGit as git,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";

async function commit(directory: string) {
  await git(directory, ["add", "."]);
  return commitIndex(directory);
}

async function commitIndex(directory: string) {
  const summary = await git(directory, [
    "-c",
    "core.abbrev=no",
    "commit",
    "-m",
    "fix: fixture change",
  ]);
  const created = /^\[[^\]]* ([0-9a-f]{40})\]/u.exec(summary)?.[1];
  if (created === undefined)
    throw new Error(`Git did not report the fixture commit: ${summary}`);
  return created;
}

async function change(
  directory: string,
  paths: readonly string[],
  content = "Changed fixture content\n",
) {
  for (const path of paths) {
    const file = join(directory, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  return commit(directory);
}

const it = sequentialIt.concurrent;

let seed:
  | { readonly root: string; readonly directory: string; readonly base: string }
  | undefined;
let workspaceRoot: string | undefined;

beforeAll(async () => {
  const workspace = await createTestWorkspace("rea-ci-scope-seed-");
  workspaceRoot = workspace.root;
  const directory = await workspace.mkdir("repository");
  await git(directory, ["init", "--initial-branch=main", "--template="]);
  const base = await change(
    directory,
    ["src/provider.ts", "README.md"],
    "Initial fixture content\n",
  );
  seed = { root: workspace.root, directory, base };
});

afterAll(async () => {
  if (workspaceRoot !== undefined) await removeTestWorkspace(workspaceRoot);
});

async function fixture() {
  const initial = seed;
  if (initial === undefined)
    throw new Error("CI scope seed was not initialized");
  const directory = await mkdtemp(join(initial.root, "case-"));
  await cp(initial.directory, directory, { recursive: true });
  return { directory, base: initial.base };
}

async function runPlanScript(
  directory: string,
  base: string,
  head: string,
  {
    event = "pull_request",
    full = false,
    skipFull = false,
    commentMerge = "",
    summaryPath = "",
  } = {},
) {
  const output = join(directory, "scope-output");
  await writeFile(output, "");
  const result = await execFileAsync(
    process.execPath,
    [fileURLToPath(new URL("../../../scripts/ci/plan.mjs", import.meta.url))],
    {
      cwd: directory,
      env: {
        ...workflowFixtureEnvironment(),
        BASE_SHA: base,
        HEAD_SHA: head,
        GITHUB_SHA: head,
        CI_COMMENT_MERGE: commentMerge,
        CI_RECORD_TEST_SHADOW: "true",
        GITHUB_EVENT_NAME: event,
        CI_FULL: String(full),
        CI_SKIP_FULL: String(skipFull),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
    },
  );
  return z.record(z.string(), z.unknown()).parse(JSON.parse(result.stdout));
}

it("plans documentation changes before npm install", async () => {
  const { directory, base } = await fixture();
  const head = await change(directory, ["README.md"]);
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
        import { registerHooks } from "node:module";
        registerHooks({
          resolve(specifier, context, next) {
            const result = next(specifier, context);
            if (result.url.includes("/node_modules/"))
              throw new Error("Planner loaded an installed package: " + specifier);
            return result;
          },
        });
        await import(process.argv[1]);
      `,
      new URL("../../../scripts/ci/plan.mjs", import.meta.url).href,
    ],
    {
      cwd: directory,
      env: workflowFixtureEnvironment({
        BASE_SHA: base,
        HEAD_SHA: head,
        GITHUB_EVENT_NAME: "pull_request",
      }),
    },
  );
  expect(JSON.parse(stdout)).toMatchObject({ docs: true, code: false });
});

it("keeps line breaks in changed paths out of the selected-lanes summary", async ({
  skip,
}) => {
  skip(
    process.platform === "win32",
    "the fixture uses a newline in a filename",
  );
  const { directory, base } = await fixture();
  const path = "src/provider\nfixture.ts";
  const head = await change(directory, [path]);
  const summaryPath = join(directory, "step-summary.md");
  const result = await runPlanScript(directory, base, head, { summaryPath });
  const plan = z
    .object({
      reasons: z.array(z.string()),
      testSelection: z.object({ mode: z.literal("full"), reason: z.string() }),
    })
    .parse(result);

  expect(plan.reasons).toContain("Unowned runtime source: " + path);
  expect(plan.testSelection.reason).toBe(
    "Input is not traced to tests: " + path,
  );
  const lines = (await readFile(summaryPath, "utf8")).split("\n");
  expect(lines).toContain("Unowned runtime source: src/provider fixture.ts");
  expect(lines).toContain(
    "Portable tests (full): Input is not traced to tests: src/provider fixture.ts",
  );
});

it("prepares the parser only for regular TypeScript files losing lines", async () => {
  const { directory } = await fixture();
  const paths = ["src/provider.ts"];
  const base = await change(directory, paths, "// prose\nexport {};\n");
  const head = await change(directory, paths, "export {};\n");
  const workflow = stepRuns.parse(await workflowFile("ci.yml"));
  const script = z
    .string()
    .parse(
      workflow.jobs.changes?.steps?.find((step) =>
        step.run?.includes("git diff --no-renames --raw"),
      )?.run,
    );
  const prepare = async (sha: string) => {
    const output = join(directory, ".git", "comment-output");
    await writeFile(output, "");
    await execFileAsync(
      "bash",
      [
        "-eo",
        "pipefail",
        "-c",
        'npm() { test "$*" = "ci --omit=dev --ignore-scripts --no-audit --no-fund"; }\n' +
          script,
      ],
      {
        cwd: directory,
        env: workflowFixtureEnvironment({
          BASE_SHA: base,
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: output,
        }),
      },
    );
    return (await readFile(output, "utf8")).trim();
  };
  expect(await prepare(head)).toBe(`merge=${head}`);
  await git(directory, ["update-index", "--chmod=+x", "src/provider.ts"]);
  await git(directory, ["commit", "-m", "fixture mode"]);
  expect(await prepare("HEAD")).toBe("");
  expect(
    await prepare(await change(directory, paths, "export const a = 1;\n")),
  ).toBe("");
  await rm(join(directory, "src/provider.ts"));
  expect(await prepare(await commit(directory))).toBe("");
});

it("keeps static validation but omits runtime work for verified prose deletions on fast PRs", async () => {
  const { directory } = await fixture();
  const paths = ["src/provider.ts", "tests/example.test.ts"];
  const code = "export const example = 1;\n";
  const base = await change(
    directory,
    paths,
    "// prose\n/** more\n * prose */\n\n" + code,
  );
  const head = await change(directory, paths, code);
  const plan = await runPlanScript(directory, base, head, {
    commentMerge: head,
  });
  expect(plan).toMatchObject({
    code: false,
    runtime: false,
    apple: false,
    files: paths,
    tier: "fast",
  });
  expect(plan.reasons).toContain(
    "Verified standalone TypeScript comment removals",
  );
  expect(
    await runPlanScript(directory, base, head, {
      full: true,
      commentMerge: head,
    }),
  ).toMatchObject({ code: true, tier: "full" });
  expect(
    await runPlanScript(directory, base, head, {
      event: "push",
      commentMerge: head,
    }),
  ).toMatchObject({ code: true });
  await rm(join(directory, "scope-output"));
  const merge = await change(directory, paths, "export const example = 2;\n");
  expect(
    await runPlanScript(directory, base, head, { commentMerge: merge }),
  ).toMatchObject({ code: true });
});

it("recognizes a removed CRLF blank line following standalone prose", async () => {
  const { directory } = await fixture();
  const paths = ["src/provider.ts"];
  const code = "export const example = 1;\r\n";
  await mkdir(join(directory, ".git/info"), { recursive: true });
  await writeFile(
    join(directory, ".git/info/attributes"),
    "src/provider.ts -text\n",
  );
  const base = await change(directory, paths, "// prose\r\n\r\n" + code);
  expect(await git(directory, ["show", `${base}:src/provider.ts`])).toContain(
    "// prose\r\n\r\nexport",
  );
  const head = await change(directory, paths, code);
  expect(
    await runPlanScript(directory, base, head, { commentMerge: head }),
  ).toMatchObject({ code: false, runtime: false });
});

it.each([
  ["directive", "// @ts-expect-error fixture\n", ""],
  ["reason marker", "// sample-cap: representative only\n", ""],
  ["template", "const text = `\n// data\n`;\n", "const text = `\n`;\n"],
  ["executable code", "// prose\nrun();\n", ""],
  ["partial block", "/* keep\nremove\n*/\n", "/* keep\n*/\n"],
  ["compiler reference", '/// <reference types="node" />\n', ""],
  ["legal notice", "/* Copyright 2025 */\n", ""],
  ["invalid syntax", "// prose\nconst =\n", "const =\n"],
])(
  "keeps the normal plan for a deletion involving %s",
  async (_, before, after) => {
    const { directory } = await fixture();
    const paths = ["src/provider.ts"];
    const base = await change(directory, paths, before + "export {};\n");
    const head = await change(directory, paths, after + "export {};\n");
    expect(
      await runPlanScript(directory, base, head, { commentMerge: head }),
    ).toMatchObject({ code: true });
  },
);

function classify(
  directory: string,
  base: string,
  head: string,
  event = "pull_request",
  full = false,
  skipFull = false,
): Promise<Record<string, unknown>> {
  return Promise.resolve().then(() =>
    planChanges(
      { event, full, skipFull, base, head },
      gitRepository(directory),
    ),
  );
}

const PATH_BASE = "1".repeat(40);
const PATH_HEAD = "2".repeat(40);

function classifyCommit(
  paths: readonly string[],
  event = "pull_request",
  full = false,
  packageJson?: { readonly before: string; readonly after: string },
): Promise<Record<string, unknown>> {
  return Promise.resolve().then(() =>
    planChanges(
      { event, full, skipFull: false, base: PATH_BASE, head: PATH_HEAD },
      {
        mergeBase: (base) => base,
        isAncestor: () => true,
        changedFiles: () => paths,
        listFiles: () => [],
        readFiles: () => new Map(),
        readFile: (revision, path) => {
          if (path === "package.json" && packageJson !== undefined)
            return revision === PATH_BASE
              ? packageJson.before
              : packageJson.after;
          throw new Error(`${path} at ${revision} needs the Git fixture`);
        },
      },
    ),
  );
}

const classifyPaths = (
  paths: readonly string[],
  event?: string,
  full?: boolean,
) => classifyCommit(paths, event, full);

it("preserves Node glob results when selecting lanes by directory", async () => {
  for (const path of [
    "scripts/verify-package-platform.mjs",
    "other/verify-package-platform.mjs",
    "other/../scripts/verify-package-platform.mjs",
    "README_fr.md",
    "other/README_fr.md",
    "other/../README_fr.md",
  ]) {
    expect(await classifyPaths([path]), path).toMatchObject({
      package: matchesGlob(path, "scripts/verify-package-*"),
      website: matchesGlob(path, "README*.md"),
    });
  }
});

it("keeps packaged schema validation for inputs beyond fast PR test files", async () => {
  const testPath = "tests/boundary/filesystem/elfDebugLink.test.ts";
  const sourceTest = "src/domain/elfFormat.test.ts";
  expect(await classifyPaths([testPath, sourceTest])).toMatchObject({
    tier: "fast",
    code: true,
    advertisedSchemaChecks: false,
  });

  for (const input of [
    "src/domain/elfFormat.spec.ts",
    "src/contracts/toolContracts.ts",
    "scripts/verify-advertised-schemas.mjs",
    "scripts/verify/advertised-schemas/requirements.txt",
    "package-lock.json",
    ".github/workflows/ci.yml",
  ]) {
    expect(await classifyPaths([testPath, input]), input).toMatchObject({
      code: true,
      advertisedSchemaChecks: true,
    });
  }

  expect(await classifyPaths([testPath], "pull_request", true)).toMatchObject({
    tier: "full",
    advertisedSchemaChecks: true,
  });
  expect(await classifyPaths([testPath], "schedule")).toMatchObject({
    tier: "full",
    advertisedSchemaChecks: true,
  });
});

const classifyPackage = (before: string, after: string) =>
  classifyCommit(["package.json"], "pull_request", false, { before, after });

it.each([
  ["src/resources/AnalysisCleanupLease.ts", "apk_signature"],
  ["src/resources/readStableArtifact.ts", "sqlite"],
  ["src/resources/readStableArtifact.ts", "browser"],
  ["src/resources/readStableArtifact.ts", "binary_layout"],
  ["src/resources/readStableArtifact.ts", "evm"],
  ["src/resources/readStableArtifact.ts", "recorded_crash"],
  ["src/resources/readStableArtifact.ts", "web_network"],
  ["src/resources/readStableArtifact.ts", "web_source_map"],
  ["src/resources/ArtifactResourceScope.ts", "sqlite"],
  ["src/resources/ArtifactResourceScope.ts", "agentenv"],
  ["src/resources/ArtifactReader.ts", "sqlite"],
  ["src/resources/ArtifactReader.ts", "binary_layout"],
  ["src/resources/ArtifactReader.ts", "evm"],
  ["src/resources/ArtifactReader.ts", "web_network"],
  ["src/ports/WebNetworkCapturePort.ts", "web_network"],
  ["src/hopperPaths/HopperLauncherDiscovery.ts", "package"],
  ["src/config/pwntoolsInputLimit.ts", "binary_layout"],
  ["src/config/pwntoolsInputLimit.ts", "recorded_crash"],
  ["bridge/native/rea_lldb_tracer.py", "python"],
  ["bridge/pwndbg/test_core_context.py", "python"],
  ["tests/support/analysis-efficiency/test_catalog_eval.py", "python"],
  ["scripts/run-python-tests.py", "python"],
  ["scripts/verify-browser-request.mjs", "browser"],
  ["scripts/verify-screenshot-regions.mjs", "browser"],
  ["scripts/fixtures/visual-coding-page.html", "browser"],
  ["src/domain/pngVisualDiff.ts", "browser"],
  ["src/domain/screenshotRegion.ts", "browser"],
  ["src/domain/screenshotRegionDiff.ts", "browser"],
  ["src/application/BrowserEvidence.ts", "browser"],
  ["src/contracts/browserToolContracts.ts", "browser"],
  ["src/cli/browserAdvancedCommands.ts", "browser"],
  ["scripts/lib/browser-request-e2e.mjs", "browser"],
  ["scripts/fixtures/browser-request-site.mjs", "browser"],
  ["scripts/lib/browser-nested-source-map-e2e.mjs", "web_source_map"],
  ["scripts/lib/browser-runtime-fixture-lifecycle.mjs", "web_source_map"],
  ["src/cli/browserScenarioCommands.ts", "browser"],
  ["src/cli/webScriptCommands.ts", "browser"],
  ["src/cli/browserScenarioCommands.ts", "web_source_map"],
  ["src/cli/webScriptCommands.ts", "web_source_map"],
  ["src/application/BrowserScenarioCaptureService.ts", "browser"],
  ["src/application/PublishWebScripts.ts", "browser"],
  ["src/application/WebScriptExportService.ts", "browser"],
  ["src/application/PublishWebScripts.ts", "web_source_map"],
  ["src/application/WebScriptExportService.ts", "web_source_map"],
  ["src/composition/browserScenario.ts", "browser"],
  ["src/cli/environmentCommands.ts", "browser"],
  ["src/application/environment/environmentBuild.ts", "browser"],
  ["src/domain/analysisView/environmentCoverageView.ts", "browser"],
  ["src/domain/analysisView/scenarioCaptureRecords.ts", "browser"],
  ["src/domain/analysisView/recordedResponseBody.ts", "browser"],
  ["src/domain/analysisView/recordedExchangeBody.ts", "browser"],
  ["src/domain/analysisView/recordedMediaType.ts", "browser"],
  ["src/domain/analysisView/webNetworkRouteTemplates.ts", "browser"],
  ["src/domain/analysisView/EnvironmentManifestAccumulator.ts", "browser"],
  ["src/domain/analysisView/EnvironmentStateAccumulator.ts", "browser"],
  ["src/domain/analysisView/WebNetworkProjectionAccumulator.ts", "browser"],
  ["src/captures/CaptureProvider.ts", "packet_capture"],
  ["tests/boundary/mcp/packetCaptureMcp.test.ts", "packet_capture"],
  ["tests/acceptance/pcapVerifier.test.ts", "packet_capture"],
  ["tests/fixtures/pcap/offlineHttpCapture.ts", "packet_capture"],
  ["scripts/verify-pcap.mjs", "packet_capture"],
  [".github/actions/ubuntu-archive/action.yml", "signal_recording"],
  ["src/signals/RecordingProvider.ts", "signal_recording"],
  ["tests/boundary/mcp/signalRecordingMcp.test.ts", "signal_recording"],
  ["src/process/LinuxResourceLimits.ts", "packet_capture"],
  ["src/process/LinuxResourceLimits.ts", "signal_recording"],
  ["scripts/ci/require-provider-tests.mjs", "packet_capture"],
  ["scripts/ci/require-provider-tests.mjs", "signal_recording"],
  ["src/ports/sqlite/SqliteDatabasePort.ts", "sqlite"],
  ["src/ports/BrowserScenarioCapturePort.ts", "browser"],
  ["src/ports/WebModulePorts.ts", "browser"],
  ["src/ports/binaryDiagnostics/ElfNotesPort.ts", "binary_layout"],
  ["src/ports/binaryDiagnostics/RecordedCrashPort.ts", "recorded_crash"],
  ["src/ports/evm/EvmInterfacePort.ts", "evm"],
  ["src/ports/apkSignature/ApkSignaturePort.ts", "apk_signature"],
  ["src/ports/javascript/JavaScriptRecoveryPort.ts", "javascript_recovery"],
  ["src/ports/WebRuntimePort.ts", "web_runtime"],
  ["src/server/browserToolBindings.ts", "browser"],
  ["src/server/browserToolBindings.ts", "web_runtime"],
  ["src/go/GoBinaryProvider.ts", "go_binary"],
  ["scripts/verify-go-binary.mjs", "go_binary"],
  ["src/process/ownedDebuggerSession.ts", "rizin_provider"],
  ["src/process/ownedDebuggerSession.ts", "reverse_tools"],
  ["bridge/android/ReaJadxBridge.java", "android_metadata"],
  ["src/android/JadxRelease.ts", "android_metadata"],
  [
    "tests/conformance/android/ReaJadxMetadataRegression.java",
    "android_metadata",
  ],
  ["src/ports/WebSourceLocationPorts.ts", "web_source_map"],
  ["src/ports/captures/PacketCapturePort.ts", "packet_capture"],
  ["src/ports/signals/SignalRecordingPort.ts", "signal_recording"],
])("selects %s for %s", async (path, scope) => {
  expect(await classifyPaths([path])).toMatchObject({
    [scope]: true,
  });
});

it("selects the real Rizin lane for its gates and every file they import", async () => {
  const root = new URL("../../../", import.meta.url);
  const workflow = await readFile(
    new URL(".github/workflows/real-rizin.yml", root),
    "utf8",
  );
  const gates = [...new Set(workflow.match(/tests\/\S+\.test\.ts/gu))];
  expect(gates).not.toEqual([]);
  const inputs = new Set(gates);
  for (const gate of gates)
    for (const { fileName } of ts.preProcessFile(
      await readFile(new URL(gate, root), "utf8"),
    ).importedFiles)
      if (fileName.startsWith("."))
        inputs.add(
          posix
            .join(posix.dirname(gate), fileName)
            .replace(/\.(m?)js$/u, ".$1ts"),
        );
  const unselected: string[] = [];
  for (const input of inputs)
    if ((await classifyPaths([input])).rizin_provider !== true)
      unselected.push(input);
  expect(unselected).toEqual([]);
});

it.each(["src/domain/webCaptureDiffSchemas.ts", "src/domain/webScreenshot.ts"])(
  "selects real browser verification for %s without capture lanes",
  async (path) => {
    expect(await classifyPaths([path])).toMatchObject({
      browser: true,
      packet_capture: false,
      signal_recording: false,
    });
  },
);

it.each([
  "src/server/captures/packetCaptureToolBindings.ts",
  "src/cli/pcapCommands.ts",
  "src/composition/pcap.ts",
  "src/domain/analysisView/summarySchemas/pcapCaptureSummarySchema.ts",
])("selects the packet-capture lane for %s", async (path) => {
  expect(await classifyPaths([path])).toMatchObject({
    packet_capture: true,
    signal_recording: false,
  });
});

it("selects only the signal capture lane for its MCP bindings", async () => {
  expect(
    await classifyPaths(["src/server/signals/signalRecordingToolBindings.ts"]),
  ).toMatchObject({
    signal_recording: true,
    packet_capture: false,
  });
});

it("selects real source-map verification for its MCP binding", async () => {
  expect(
    await classifyPaths(["src/server/webSourceLocationToolBindings.ts"]),
  ).toMatchObject({
    web_source_map: true,
    browser: false,
    web_runtime: false,
    web_network: false,
  });
});

it("reuses only scheduled qualification and preserves every explicit full request", async () => {
  const { directory, base } = await fixture();
  const reused = await classify(directory, base, base, "schedule", false, true);
  expect(reused.tier).toBe("reused");
  const { CI_FLAGS } = await loadScopes();
  for (const flag of CI_FLAGS) expect(reused[flag]).toBe(false);
  for (const event of ["workflow_dispatch", "pull_request", "schedule"])
    expect(
      (await classify(directory, base, base, event, true, true)).tier,
    ).toBe("full");
  expect(
    (await classify(directory, base, base, "push", false, true)).tier,
  ).toBe("fast");
});

it("keeps every translated README and authored guide on the documentation lane", async () => {
  const { directory, base } = await fixture();
  const readmes = (await readdir(new URL("../../../", import.meta.url))).filter(
    (name) => /^README(?:_.*)?\.md$/u.test(name),
  );
  const translated = (
    await readdir(new URL("../../../docs/readme/", import.meta.url))
  )
    .filter((name) => /^README_.*\.md$/u.test(name))
    .map((name) => `docs/readme/${name}`);
  expect(readmes).toContain("README.md");
  expect(translated.length).toBeGreaterThan(0);
  const head = await change(directory, [
    ...readmes,
    ...translated,
    "docs/guide.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
  ]);
  expect(await classify(directory, base, head)).toMatchObject({
    code: false,
    package: false,
    docs: true,
  });
});

it("runs documentation verification when only its published-route verifier changes", async () => {
  expect(
    await classifyPaths(["scripts/verify-documentation-routes.mjs"]),
  ).toMatchObject({
    docs: true,
  });
});

it.each(["cjs", "cts", "js", "jsx", "mjs", "mts", "ts", "tsx"])(
  "selects static checks for authored documentation code (%s) without provider lanes",
  async (extension) => {
    const plan = await classifyPaths([
      `docs/.vitepress/helpers/navigation.${extension}`,
    ]);
    const { CI_FLAGS } = await loadScopes();
    expect(plan).toMatchObject({ tier: "fast", code: true, docs: true });
    for (const flag of CI_FLAGS)
      if (flag !== "code" && flag !== "docs") expect(plan[flag]).toBe(false);
  },
);

const docsAndCodeScope = () => ({
  code: true,
  docs: true,
  runtime: false,
  package: false,
});

it("retains code checks when documentation code is removed or renamed to Markdown", async () => {
  const { directory } = await fixture();
  const base = await change(directory, ["docs/.vitepress/config.ts"]);
  await git(directory, [
    "mv",
    "docs/.vitepress/config.ts",
    "docs/configuration.md",
  ]);
  const head = await commit(directory);
  expect(await classify(directory, base, head)).toMatchObject(
    docsAndCodeScope(),
  );
});

it("selects code checks for documentation filenames containing line separators", async () => {
  expect(
    await classifyPaths(["docs/.vitepress/navigation\u2028menu.ts"]),
  ).toMatchObject(docsAndCodeScope());
});

it.each([
  "artifacts.d.mts",
  "artifacts.mjs",
  "coverage-blob-reporter.mjs",
  "coverage-merge-provider.mjs",
  "coverage-ranges.mjs",
  "failure-report.d.mts",
  "failure-report.mjs",
  "github-api.d.mts",
  "github-api.mjs",
  "job-timings.mjs",
  "job-timings-batch.mjs",
  "pr-ci-health.d.mts",
  "pr-ci-health.mjs",
  "test-progress-reporter.mjs",
  "test-report.mjs",
  "test-timing-reporter.mjs",
  "test-history.mjs",
])(
  "keeps portable CI reporter %s on static checks and portable tests",
  async (name) => {
    const plan = await classifyPaths([`scripts/ci/${name}`]);
    const { CI_FLAGS } = await loadScopes();
    expect(plan.code).toBe(true);
    for (const flag of CI_FLAGS)
      if (flag !== "code") expect(plan[flag]).toBe(false);
  },
);

it("keeps Markdown summary formatting portable without narrowing changes to the planner", async () => {
  const summary = "scripts/ci/summary-text.mjs";
  const planner = "scripts/ci/plan.mjs";
  expect(
    await classifyPaths([
      summary,
      "tests/boundary/filesystem/ciSummaryText.test.ts",
    ]),
  ).toMatchObject({
    code: true,
    runtime: false,
    testSelection: { mode: "full" },
  });
  for (const paths of [[planner], [summary, planner]]) {
    expect(await classifyPaths(paths)).toMatchObject({
      code: true,
      runtime: true,
    });
  }
});

it.each([
  "scripts/ci/static-check-report.mjs",
  "scripts/ci/duplicate-report-path.mjs",
])(
  "keeps static check input %s on code checks and portable tests",
  async (file) => {
    expect(
      await classifyPaths([
        file,
        "tests/boundary/filesystem/staticCheckReports.test.ts",
      ]),
    ).toMatchObject({
      code: true,
      runtime: false,
      package: false,
      testSelection: { mode: "full" },
    });
  },
);

it.each([
  "scripts/ci/static-task-context.mjs",
  "scripts/ci/static-task-context.d.mts",
])(
  "keeps the static task context input %s on code checks without native qualification",
  async (file) => {
    expect(
      await classifyPaths([
        file,
        "tests/boundary/filesystem/ciFeedback.test.ts",
      ]),
    ).toMatchObject({
      code: true,
      runtime: false,
      package: false,
      testSelection: { mode: "full" },
    });
  },
);

it("retains runtime checks for unknown static task context inputs", async () => {
  expect(
    await classifyPaths(["scripts/ci/static-task-context.reader.mjs"]),
  ).toMatchObject({
    code: true,
    runtime: true,
    testSelection: { mode: "full" },
  });
});

it("retains runtime checks when the static task context recorder changes with the planner", async () => {
  expect(
    await classifyPaths([
      "scripts/ci/static-task-context.mjs",
      "scripts/ci/plan.mjs",
    ]),
  ).toMatchObject({
    code: true,
    runtime: true,
    testSelection: { mode: "full" },
  });
});

it.each([
  ["scripts/ci/static-check-report.mjs", "scripts/ci/plan.mjs"],
  ["scripts/ci/duplicate-report-path.mjs", "scripts/ci/new-qualification.mjs"],
])("retains runtime checks when %s changes with %s", async (file, shared) => {
  expect(await classifyPaths([file, shared])).toMatchObject({
    code: true,
    runtime: true,
    testSelection: { mode: "full" },
  });
});

it("selects PR CI health tests while preserving the full suite for shared CI inputs", async () => {
  const { directory } = await fixture();
  await mkdir(join(directory, ".git", "info"), { recursive: true });
  await writeFile(join(directory, ".git", "info", "exclude"), "scope-output\n");
  const owners = [
    "tests/boundary/filesystem/ciChangeScope.test.ts",
    "tests/boundary/filesystem/ciFeedback.test.ts",
    "tests/boundary/filesystem/ciPrHealth.test.ts",
    "tests/boundary/filesystem/ciPrHealthHeadLookup.test.ts",
  ];
  const shared = "scripts/ci/plan.mjs";
  const reporter = [
    "scripts/ci/pr-ci-health.d.mts",
    "scripts/ci/pr-ci-health.mjs",
  ];
  const base = await change(directory, [...owners, shared, ...reporter]);
  const head = await change(directory, reporter, "Reporter update\n");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    code: true,
    runtime: false,
    testSelection: { mode: "selected", files: owners, shards: 1 },
    testShards: ["1/1"],
  });
  expect(
    await runPlanScript(directory, base, head, { full: true }),
  ).toMatchObject({
    testSelection: { mode: "full" },
  });
  const mixed = await change(directory, [shared], "Shared update\n");
  expect(await runPlanScript(directory, base, mixed)).toMatchObject({
    testSelection: { mode: "full", reason: "Shared boundary: " + shared },
    testShards: expect.arrayContaining(["10/10"]),
  });
});

it("preserves a provider lane when a portable CI reporter changes with provider source", async () => {
  expect(
    await classifyPaths(["scripts/ci/test-report.mjs", "src/evm/Example.ts"]),
  ).toMatchObject({
    code: true,
    evm: true,
    browser: false,
    package: false,
  });
});

it("keeps unknown CI scripts on the fast Linux baseline", async () => {
  const plan = await classifyPaths(["scripts/ci/new-qualification.mjs"]);
  const { CI_FLAGS } = await loadScopes();
  expect(plan).toMatchObject({ tier: "fast", code: true, runtime: true });
  for (const flag of CI_FLAGS)
    if (flag !== "code" && flag !== "runtime") expect(plan[flag]).toBe(false);
  expect(plan.matrix).toEqual({
    include: [{ os: "ubuntu-latest", platform: "linux", architecture: "x64" }],
  });
  const full = await classifyPaths(
    ["scripts/ci/new-qualification.mjs"],
    "pull_request",
    true,
  );
  for (const flag of CI_FLAGS) expect(full[flag]).toBe(true);
});

it.for([
  [`it.skipIf(process.platform !== "darwin")("runs", () => {});\n`, true],
  [`it.skipIf(process.platform === "linux")("runs", () => {});\n`, true],
  [`it("runs everywhere", () => {});\n`, false],
] as const)(
  "selects the macOS lane for a changed test that may be gated to it: %j",
  async ([source, apple]) => {
    const { directory, base } = await fixture();
    const test = "tests/boundary/filesystem/gated.test.ts";
    const head = await change(directory, [test], source);
    expect(await classify(directory, base, head)).toMatchObject({
      apple,
      appleTestFiles: apple ? [test] : [],
    });
  },
);

const portableTest = 'it("runs everywhere", () => {});';
const macOSTest = 'it.skipIf(process.platform !== "darwin")("runs", () => {});';

it("checks macOS gate candidates without listing unrelated repository files", async () => {
  const { directory } = await fixture();
  const unrelated = Array.from(
    { length: 20 },
    (_, index) => `tests/boundary/filesystem/unrelated${index}.test.ts`,
  );
  for (const file of unrelated) {
    const absolute = join(directory, file);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, `${portableTest}\n`);
  }
  const base = await commit(directory);
  const test = "tests/boundary/filesystem/gated.test.ts";
  const head = await change(directory, [test], `${macOSTest}\n`);
  const repository = gitRepository(directory);
  const listedAtHead: (readonly string[])[] = [];
  const plan = await Promise.resolve().then(() =>
    planChanges(
      { event: "pull_request", full: false, skipFull: false, base, head },
      {
        ...repository,
        listFiles: (revision, directories) => {
          const files = repository.listFiles(revision, directories);
          if (revision === head) listedAtHead.push(files);
          return files;
        },
      },
    ),
  );
  expect(listedAtHead).toEqual([[test]]);
  expect(plan).toMatchObject({ apple: true, appleTestFiles: [test] });
});

it.for([
  [[macOSTest], true],
  [[portableTest], false],
  [[portableTest, macOSTest], true],
] as const)(
  "checks for macOS coverage when a source change selects %j",
  async ([tests, apple]) => {
    const { directory } = await fixture();
    const source = "src/example/Probe.ts";
    const files = tests.map(
      (_, index) => `tests/boundary/filesystem/probe${index}.test.ts`,
    );
    for (const [index, file] of files.entries())
      await change(
        directory,
        [file],
        `import "../../../src/example/Probe.js";\n${tests[index]}\n`,
      );
    const base = await change(directory, [source]);
    const head = await change(directory, [source], "changed\n");
    expect(await classify(directory, base, head)).toMatchObject({
      apple,
      appleTestFiles: files.filter((_, index) => tests[index] === macOSTest),
      testSelection: { mode: "selected", files },
    });
  },
);

it.for([
  [portableTest, false],
  [macOSTest, true],
] as const)(
  "uses test gates to select macOS for a Lua parser change: %j",
  async ([body, apple]) => {
    const { directory } = await fixture();
    const source = "src/domain/luaBytecode.ts";
    const test = "src/artifacts/LuaBytecodeArtifactReader.test.ts";
    await change(
      directory,
      [test],
      'import "../domain/luaBytecode.js";\n' + body,
    );
    const base = await change(directory, [source]);
    const head = await change(directory, [source], "changed\n");
    expect(await classify(directory, base, head)).toMatchObject({
      apple,
      appleTestFiles: apple ? [test] : [],
      runtime: true,
      testSelection: { mode: "selected", files: [test] },
    });
  },
);

it.for([
  [`const example = '${macOSTest}';`, false],
  [macOSTest, true],
] as const)(
  "confirms changed macOS candidates even when the portable plan is full: %j",
  async ([body, gated]) => {
    const { directory, base } = await fixture();
    await change(directory, [".github/workflows/ci.yml"]);
    const test = "tests/boundary/filesystem/changedGate.test.ts";
    const head = await change(directory, [test], body);
    const scopes = await runPlanScript(directory, base, head);
    expect(scopes).toMatchObject({
      apple: true,
      appleTestFiles: [test],
      testSelection: { mode: "full" },
    });
    const outputs = Object.fromEntries(
      (await readFile(join(directory, "scope-output"), "utf8"))
        .trimEnd()
        .split("\n")
        .map((line) => [
          line.slice(0, line.indexOf("=")),
          line.slice(line.indexOf("=") + 1),
        ]),
    );
    expect(outputs.confirm_apple_tests).toBe("true");
    const result = await execFileAsync(
      process.execPath,
      [
        fileURLToPath(
          new URL(
            "../../../scripts/ci/darwin-gated-tests.mjs",
            import.meta.url,
          ),
        ),
        "--confirm-selected",
      ],
      {
        cwd: directory,
        env: {
          ...workflowFixtureEnvironment(),
          CI_TEST_SELECTION: outputs.apple_test_selection,
        },
      },
    );
    expect(result.stdout).toBe(`apple=${gated}\n`);
  },
);

async function confirmWindowsCandidates(directory: string) {
  const outputs = await readFile(join(directory, "scope-output"), "utf8");
  const candidates =
    /^windows_test_candidates=(.+)$/mu.exec(outputs)?.[1] ?? "";
  const confirmed = await execFileAsync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../../scripts/ci/darwin-gated-tests.mjs", import.meta.url),
      ),
      "--confirm-selected-windows",
    ],
    {
      cwd: directory,
      env: {
        ...workflowFixtureEnvironment(),
        CI_TEST_SELECTION: candidates,
      },
    },
  );
  return {
    candidates: parseTestSelection(candidates),
    confirmed: parseTestSelection(
      confirmed.stdout.trim().slice("selection=".length),
    ),
  };
}

it("selects only affected Windows candidates from a mixed test plan", async () => {
  const { directory } = await fixture();
  const source = "src/example/WindowsProbe.ts";
  const portable = "tests/boundary/filesystem/probe.test.ts";
  const windows = "tests/boundary/filesystem/probeWindows.test.ts";
  const sourceImport = 'import "../../../src/example/WindowsProbe.js";\n';
  await change(
    directory,
    [portable],
    sourceImport +
      'export const example = "win32";\nit.runIf(true)("runs everywhere", () => {});\n',
  );
  await change(
    directory,
    [windows],
    sourceImport +
      'it.runIf(process.platform === "win32")("runs on Windows", () => {});\n',
  );
  const base = await change(directory, [source]);
  const head = await change(directory, [source], "changed\n");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    package: false,
    testSelection: { mode: "selected", files: [portable, windows] },
    windowsTestFiles: [portable, windows],
  });
  expect(await confirmWindowsCandidates(directory)).toMatchObject({
    candidates: { mode: "selected", files: [portable, windows], shards: 1 },
    confirmed: { mode: "selected", files: [windows], shards: 1 },
  });
});

const windowsOnlyTest =
  'it.skipIf(process.platform !== "win32")("runs on Windows", () => {});\n';

it("queues changed Windows-gated tests when the portable suite uses a full plan", async () => {
  const { directory } = await fixture();
  const shared = "src/process/ExecutableLookup.ts";
  const windows =
    "src/process/capture/ProcessScenarioRuntimeValidation.test.ts";
  const portable = "src/process/ExecutableLookup.test.ts";
  const unchanged = "tests/boundary/filesystem/unchangedWindows.test.ts";
  const deleted = "tests/boundary/filesystem/deletedWindows.test.ts";
  await change(directory, [unchanged, deleted], windowsOnlyTest);
  const base = await change(directory, [shared]);
  await rm(join(directory, deleted));
  await change(directory, [portable], portableTest);
  await change(directory, [windows], windowsOnlyTest);
  const head = await change(directory, [shared], "changed\n");

  expect(await runPlanScript(directory, base, head)).toMatchObject({
    package: false,
    testSelection: { mode: "full", reason: "Shared boundary: " + shared },
    windowsTestFiles: [windows],
  });
});

it.for([
  [false, "selected"],
  [true, "full"],
] as const)(
  "routes Windows candidate overflow with confirmed mode %s / %s",
  async ([windowsGated, expected]) => {
    const { directory } = await fixture();
    const shared = "src/process/ExecutableLookup.ts";
    const windows = "tests/boundary/filesystem/nativeWindows.test.ts";
    const base = await change(directory, [shared, windows], windowsOnlyTest);
    const candidates = Array.from(
      { length: SELECTION_CAP + 1 },
      (_, index) => `tests/boundary/filesystem/candidate${index}.test.ts`,
    );
    await change(
      directory,
      candidates,
      windowsGated
        ? windowsOnlyTest
        : 'export const os = "win32";\nit.runIf(true)("runs everywhere", () => {});\n',
    );
    const head = await change(directory, [shared]);

    expect(await runPlanScript(directory, base, head)).toMatchObject({
      package: false,
      testSelection: { mode: "full" },
      windowsTestFiles: candidates.toSorted(),
    });
    expect(await confirmWindowsCandidates(directory)).toMatchObject({
      candidates: { mode: "full" },
      confirmed:
        expected === "full"
          ? {
              mode: "full",
              reason: "Confirmed Windows tests exceed the selection cap",
            }
          : { mode: "selected", files: [windows], shards: 1 },
    });
  },
);

it("uses selected Apple tests only for fast test-only pull requests", async () => {
  const { directory, base } = await fixture();
  const test = "tests/boundary/filesystem/inesArtifact.test.ts";
  const source = "src/domain/inesContainer.ts";
  const head = await change(
    directory,
    [test],
    'import "../../../src/domain/inesContainer.js";\nit.skipIf(process.platform === "linux")("runs", () => {});\n',
  );
  expect(await classify(directory, base, head)).toMatchObject({
    apple: true,
    appleTestFiles: [],
    appleSuites: ["selected"],
  });
  const runtimeHead = await change(directory, [source]);
  expect(await classify(directory, base, runtimeHead)).toMatchObject({
    apple: true,
    appleSuites: ["tests", "formats"],
    testSelection: { mode: "selected", files: [test] },
  });
  expect(
    await runPlanScript(directory, base, head, { full: true }),
  ).toMatchObject({
    appleSuites: ["tests", "formats"],
  });
});

it("does not select the macOS lane for a deleted macOS-gated test", async () => {
  const { directory } = await fixture();
  const test = "tests/boundary/filesystem/gated.test.ts";
  const base = await change(
    directory,
    [test],
    `it.skipIf(process.platform !== "darwin")("runs", () => {});\n`,
  );
  await rm(join(directory, test));
  const head = await commit(directory);
  expect(await classify(directory, base, head)).toMatchObject({
    apple: false,
  });
});

it("does not credit a fixture test as coverage for an unrelated shared script", async () => {
  const { directory } = await fixture();
  const module = "scripts/lib/uncovered.mjs";
  const data = "tests/fixtures/independent.txt";
  const test = "tests/boundary/filesystem/independent.test.ts";
  await mkdir(dirname(join(directory, test)), { recursive: true });
  await writeFile(join(directory, test), `readFileSync("${data}");\n`);
  const base = await change(directory, [module, data]);
  const head = await change(
    directory,
    [module, data],
    "Updated fixture content\n",
  );
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: {
      mode: "full",
      reason: `No test reaches shared script module: ${module}`,
    },
  });
});

it("does not let an unrelated changed test mask an untraced fixture module", async () => {
  const { directory } = await fixture();
  const implementation = "tests/fixtures/dynamic/provider.ts";
  const consumer = "tests/boundary/filesystem/dynamicFixture.test.ts";
  const unrelated = "tests/boundary/filesystem/unrelated.test.ts";
  await change(
    directory,
    [consumer],
    "await import(`../../fixtures/dynamic/${fixtureName}.js`);\n",
  );
  const base = await change(directory, [implementation, unrelated]);
  const head = await change(
    directory,
    [implementation, unrelated],
    "changed\n",
  );
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: {
      mode: "full",
      reason: `Input is not traced to tests: ${implementation}`,
    },
  });
});

it("keeps selection narrow when a changed fixture module has a traced consumer", async () => {
  const { directory } = await fixture();
  const implementation = "tests/fixtures/dynamic/provider.ts";
  const consumer = "tests/boundary/filesystem/dynamicFixture.test.ts";
  const unrelated = "tests/boundary/filesystem/unrelated.test.ts";
  await change(
    directory,
    [consumer],
    'await import("../../fixtures/dynamic/provider.js");\n',
  );
  const base = await change(directory, [implementation, unrelated]);
  const head = await change(
    directory,
    [implementation, unrelated],
    "changed\n",
  );
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: {
      mode: "selected",
      files: [consumer, unrelated],
    },
  });
});

it("traces an exact template import alongside an unrelated changed test", async () => {
  const { directory } = await fixture();
  const source = "src/example/Probe.ts";
  const test = "tests/boundary/filesystem/templateImport.test.ts";
  const unrelated = "tests/boundary/filesystem/unrelated.test.ts";
  await change(
    directory,
    [test],
    "await import(`../../../src/example/Probe.js`);\n",
  );
  const base = await change(directory, [source, unrelated]);
  const head = await change(directory, [source, unrelated], "changed\n");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { mode: "selected", files: [test, unrelated] },
  });
});

it.for([
  [
    "src/domain/zipPackageFormat.ts",
    [
      "tests/boundary/filesystem/artifactZipIntegrity.test.ts",
      "tests/boundary/filesystem/zipDetection.test.ts",
    ],
  ],
  [
    "src/resources/ZipArtifactReader.ts",
    ["tests/boundary/filesystem/artifactZipIntegrity.test.ts"],
  ],
  [
    "src/resources/AsarHeader.ts",
    ["tests/boundary/filesystem/zipDetection.test.ts"],
  ],
] as const)(
  "keeps container inventory consumers selected when %s changes",
  async ([input, consumers]) => {
    const { directory } = await fixture();
    const producer = "tests/boundary/filesystem/containerProducer.test.ts";
    const module = input.replace(/\.ts$/u, ".js");
    await change(directory, [producer], `import "../../../${module}";\n`);
    const base = await change(directory, [input, ...consumers]);
    const head = await change(directory, [input], "Container reader update\n");
    expect(await runPlanScript(directory, base, head)).toMatchObject({
      testSelection: {
        mode: "selected",
        files: [...consumers, producer].sort(),
        shards: 1,
      },
      testShards: ["1/1"],
    });
  },
);

it.for([
  "src/domain/jsonStringByteLength.ts",
  "src/domain/jsonValueByteLength.ts",
  "src/domain/jsonSerialization.ts",
])(
  "runs the full portable suite for shared JSON sizing changes in %s",
  async (path) => {
    const { directory } = await fixture();
    const owner = path.replace(/\.ts$/u, ".test.ts");
    const module = posix.basename(path, ".ts");
    await change(directory, [owner], 'import "./' + module + '.js";\n');
    const base = await change(directory, [path], "export const value = 1;\n");
    const head = await change(directory, [path], "export const value = 2;\n");
    expect(await runPlanScript(directory, base, head)).toMatchObject({
      testSelection: { mode: "full", reason: "Shared boundary: " + path },
      testShards: expect.arrayContaining(["10/10"]),
    });
  },
);

it("selects the tests a pull request affects and runs everything when it cannot decide", async () => {
  const { directory } = await fixture();
  await mkdir(join(directory, ".git", "info"), { recursive: true });
  await writeFile(join(directory, ".git", "info", "exclude"), "scope-output\n");
  const write = async (path: string, content: string) => {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  };
  const imports = (specifier: string) =>
    `import { value } from "${specifier}";\nvoid value;\n`;
  await write("src/evm/Example.ts", "export const value = 1;\n");
  await write("src/evm/Example.test.ts", imports("./Example.js"));
  await write("src/evm/Other.ts", "export const value = 2;\n");
  await write(
    "tests/support/evmHelper.ts",
    imports("../../src/evm/Example.js"),
  );
  await write(
    "tests/composition/helped.test.ts",
    imports("../support/evmHelper.js"),
  );
  await write("tests/boundary/evm/cli.test.ts", "// spawns the built CLI\n");
  await write(
    "tests/conformance/named.test.ts",
    'readFileSync("src/evm/Example.ts");\n',
  );
  await write(
    "tests/composition/unrelated.test.ts",
    imports("../../src/provider.js"),
  );
  const base = await commit(directory);
  const head = await change(
    directory,
    ["src/evm/Example.ts"],
    "export const value = 3;\n",
  );
  const selected = [
    "src/evm/Example.test.ts",
    "tests/boundary/evm/cli.test.ts",
    "tests/composition/helped.test.ts",
    "tests/conformance/named.test.ts",
  ];
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { version: 3, mode: "selected", files: selected, shards: 1 },
    testShards: ["1/1"],
  });
  const output = await readFile(join(directory, "scope-output"), "utf8");
  expect(output).toContain("test_mode=selected\n");
  expect(output).toContain("test_shard_job=test-shard\n");
  expect(output).toContain('test_shards=["1/1"]\n');

  expect(
    await runPlanScript(directory, base, head, { full: true }),
  ).toMatchObject({
    testSelection: { version: 3, mode: "full" },
    testShards: expect.arrayContaining(["12/12"]),
  });
  expect(await classify(directory, base, head, "push")).toMatchObject({
    tier: "fast",
    testSelection: { mode: "full" },
    testShards: expect.arrayContaining(["10/10"]),
  });
  let previous = head;
  for (const path of [
    "src/process/Shared.ts",
    "scripts/build-something.mjs",
    "tests/fixtures/data.bin",
  ]) {
    const parent = previous;
    previous = await change(directory, [path]);
    expect(await runPlanScript(directory, parent, previous)).toMatchObject({
      testSelection: { mode: "full", reason: expect.stringContaining(path) },
    });
    expect(await readFile(join(directory, "scope-output"), "utf8")).toContain(
      "test_shard_job=test-shard-broad\n",
    );
  }
  const unreached = await change(
    directory,
    ["src/evm/Other.ts"],
    "export const value = 4;\n",
  );
  expect(await classify(directory, previous, unreached)).toMatchObject({
    testSelection: {
      mode: "selected",
      files: ["tests/boundary/evm/cli.test.ts"],
    },
  });
  const isolated = await change(directory, ["src/unowned/Lonely.ts"]);
  expect(await classify(directory, unreached, isolated)).toMatchObject({
    testSelection: {
      mode: "full",
      reason: "No test imports, names or sits beside a changed path",
    },
  });
});

it("records an over-cap prediction separately and shards a smaller change", async () => {
  const { directory, base } = await fixture();
  const commitTests = async (paths: readonly string[], content: string) => {
    const source = join(directory, ".git", "test-content");
    await writeFile(source, content);
    const blob = (await git(directory, ["hash-object", "-w", source])).trim();
    const stage = execFileAsync("git", ["update-index", "--index-info"], {
      cwd: directory,
    });
    stage.child.stdin?.end(
      paths.map((path) => `100644 ${blob}\t${path}\n`).join(""),
    );
    await stage;
    return commitIndex(directory);
  };
  const many = Array.from(
    { length: 401 },
    (_, index) => `tests/composition/many${String(index)}.test.ts`,
  );
  const wide = await commitTests(many, "// initial\n");
  const widePlan = await runPlanScript(directory, base, wide);
  const activeSelection = {
    version: 3,
    mode: "full",
    reason: "401 affected test files exceed the 400-file selection cap",
  };
  expect(widePlan.testSelection).toEqual(activeSelection);
  const wideOutput = await readFile(join(directory, "scope-output"), "utf8");
  expect(wideOutput).toContain("test_shadow=true\n");
  expect(wideOutput).toContain(
    `test_selection=${JSON.stringify(activeSelection)}\n`,
  );
  expect(
    JSON.parse(
      await readFile(
        join(directory, ".git", "test-selection-shadow.json"),
        "utf8",
      ),
    ),
  ).toEqual({
    version: 1,
    sha: wide,
    files: [...many].sort(),
  });
  const capped = await commitTests(many.slice(0, 101), "// edited\n");
  expect(await classify(directory, wide, capped)).toMatchObject({
    testSelection: { mode: "selected" },
    testShards: ["1/3", "2/3", "3/3"],
  });
});

it("routes license inventories to docs checks and keeps blame-ignore edits formatting-only", async () => {
  expect(await classifyPaths([".git-blame-ignore-revs"])).toMatchObject({
    code: false,
    docs: false,
    runtime: false,
    package: false,
  });
  expect(await classifyPaths(["licenses/npm-dependencies.txt"])).toMatchObject(
    docsAndCodeScope(),
  );
  expect(await classifyPaths(["THIRD_PARTY_NOTICES.md"])).toMatchObject(
    docsAndCodeScope(),
  );
  expect(await classifyPaths(["LICENSE"])).toMatchObject(docsAndCodeScope());
  for (const staticOnly of [
    "scripts/lib/module-layers.baseline.json",
    "scripts/verify/architecture-guards.mjs",
    "scripts/verify/baselines/cleanup-dependency-binding.json",
    "tsconfig.scripts.json",
  ]) {
    expect(await classifyPaths([staticOnly]), staticOnly).toMatchObject({
      code: true,
      docs: false,
      runtime: false,
      package: false,
    });
  }
  for (const docsAndCode of [
    "scripts/check-doc-facts.mjs",
    "scripts/lib/product-catalog.mjs",
    "scripts/generate-completion-ledger.mjs",
    "scripts/lib/completion-ledger-generation.mts",
  ]) {
    expect(await classifyPaths([docsAndCode]), docsAndCode).toMatchObject(
      docsAndCodeScope(),
    );
  }
  expect(
    await classifyPaths([
      ".cursor-plugin/skills/reverse-engineer-anything/SKILL.md",
    ]),
  ).toMatchObject({
    docs: true,
    runtime: true,
    package: false,
  });
});

it("checks README locale links when the website language inventory changes", async () => {
  expect(await classifyPaths(["website/locales/languages.json"])).toMatchObject(
    {
      docs: true,
      website: true,
      runtime: false,
      package: false,
    },
  );
});

it("passes the workflow environment through the entrypoint unchanged", async () => {
  const { directory, base } = await fixture();
  const head = await change(directory, ["src/evm/Example.ts"]);
  const { CI_FLAGS } = await loadScopes();
  for (const [event, skipFull, tier] of [
    ["pull_request", false, "fast"],
    ["push", false, "fast"],
    ["schedule", true, "reused"],
  ] as const) {
    const expected = await classify(
      directory,
      base,
      head,
      event,
      false,
      skipFull,
    );
    expect(expected.tier).toBe(tier);
    expect(
      await runPlanScript(directory, base, head, { event, skipFull }),
    ).toEqual(expected);
    const output = await readFile(join(directory, "scope-output"), "utf8");
    for (const flag of CI_FLAGS)
      expect(output).toContain(`${flag}=${String(expected[flag])}\n`);
    expect(output).toContain(`tier=${tier}\n`);
  }
});

it("does not charge a documentation PR for unrelated implementation updates on main", async () => {
  const { directory, base } = await fixture();
  await git(directory, ["switch", "-c", "docs/change"]);
  const head = await change(directory, ["docs/readme/README_zh-TW.md"]);
  await git(directory, ["switch", "main"]);
  const advancedBase = await change(directory, ["src/anotherProvider.ts"]);
  expect(advancedBase).not.toBe(base);
  expect(await classify(directory, advancedBase, head)).toMatchObject({
    code: false,
    package: false,
  });
});

it.each(["modify", "delete", "rename"])(
  "keeps the packaged portable guide on the package lane after %s",
  async (operation) => {
    const { directory } = await fixture();
    const path = "docs/getting-started/portable-windows.md";
    const base = await change(directory, [path], "Portable artifact input\n");
    if (operation === "modify")
      await writeFile(join(directory, path), "Updated portable guide\n");
    else if (operation === "delete") await rm(join(directory, path));
    else await rename(join(directory, path), join(directory, "docs/moved.md"));
    const head = await commit(directory);
    expect(await classify(directory, base, head)).toMatchObject({
      code: true,
      package: true,
      runtime: true,
      docs: true,
      apple: false,
      browser: false,
      evm: false,
    });
  },
);

it.each([
  "src/gdb/GdbSessionManager.ts",
  "src/rizin/RizinDebugSessionManager.ts",
  "src/cutter/CutterBridgeClient.ts",
  "src/objdump/ObjdumpCommand.ts",
  "tests/boundary/providers/GdbSessionManagerCoverage.test.ts",
  "tests/boundary/providers/GdbCommandQueue.test.ts",
  "tests/boundary/providers/RizinDebugSessionCoverage.part3.test.ts",
  "tests/boundary/providers/GdbSessionReviewRegressions.test.ts",
  "tests/boundary/providers/gdbTestHelpers.ts",
  "tests/boundary/providers/RizinDebugSessionReviewRegressions.test.ts",
  "tests/boundary/mcp/gdbCancellationMcp.test.ts",
  "tests/boundary/mcp/rizinDebuggerCancellationMcp.test.ts",
  "tests/boundary/mcp/rizinPendingOutput.test.ts",
  "tests/composition/reverseEngineeringAdmission.test.ts",
  "tests/support/reverseEngineeringMcpHarness.ts",
  "tests/support/reverseEngineeringCompositionEdgeCases.ts",
  "tests/support/reverseEngineeringCompositionFixtures.ts",
  "tests/support/reverseEngineeringService.ts",
  "tests/support/ownedRizinCommandEvidenceTests.ts",
  "tests/support/reverseDebuggerMcpTestHelpers.ts",
  "tests/boundary/cli/debuggerOneShotExit.test.ts",
  "tests/boundary/cli/gdbStartupCleanupCli.test.ts",
  "vitest.reverse-tools.config.ts",
  "vitest.reverse-tools-semantics.config.ts",
  "stryker.config.mjs",
  "stryker.semantics.config.mjs",
  "tsconfig.reverse-tools-mutation.json",
  "scripts/prepare-reverse-tools-mutation.mjs",
  "scripts/verify/mutation-target-tsconfig.mjs",
  "scripts/lib/reverse-tools-mutation-targets.mjs",
])(
  "selects the reverse-tool coverage and mutation gate for %s",
  async (path) => {
    expect(await classifyPaths([path])).toMatchObject({
      code: true,
      reverse_tools: true,
    });
  },
);

const reverseToolsVitestInputs = (
  await Promise.all(
    [
      "vitest.reverse-tools.config.ts",
      "vitest.reverse-tools-semantics.config.ts",
    ].map((name) =>
      readFile(new URL(`../../../${name}`, import.meta.url), "utf8"),
    ),
  )
).flatMap((source) =>
  Array.from(
    source.matchAll(/"((?:\.\/)?(?:src|tests)\/[^"]+)"/gu),
    ([, path]) => path!.replace(/^\.\//u, ""),
  ),
);
const reverseToolsRoot = fileURLToPath(new URL("../../../", import.meta.url));
const reverseToolsMutationConfig = ts.getParsedCommandLineOfConfigFile(
  join(reverseToolsRoot, "tsconfig.reverse-tools-mutation.json"),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(
        ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
      );
    },
  },
)!;
const reverseToolsInputs = [
  ...new Set([
    ...reverseToolsVitestInputs,
    ...reverseToolsMutationConfig.fileNames.map((path) =>
      relative(reverseToolsRoot, path).split(sep).join("/"),
    ),
  ]),
];

it.each(reverseToolsInputs)(
  "keeps configured reverse-tool input %s on disk and in the quality gate",
  async (path) => {
    await access(new URL(`../../../${path}`, import.meta.url));
    expect(await classifyPaths([path])).toMatchObject({
      code: true,
      reverse_tools: true,
    });
  },
);

it.each([
  "src/README.md",
  "README.md.ts",
  "bridge/ghidra/provider.py",
  "tests/fixture.test.ts",
  ".github/workflows/ci.yml",
  "unknown-file",
])(
  "retains complete checks when documentation is mixed with %s",
  async (path) => {
    expect(await classifyPaths(["README.md", path])).toMatchObject({
      code: true,
    });
  },
);

it("retains complete checks when implementation is renamed into documentation", async () => {
  const { directory, base } = await fixture();
  await mkdir(join(directory, "docs"));
  await rename(
    join(directory, "src/provider.ts"),
    join(directory, "docs/provider.md"),
  );
  const head = await commit(directory);
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    runtime: true,
  });
});

it("keeps main pushes scoped when a successful ancestor baseline is available", async () => {
  expect(
    await classifyPaths(["docs/readme/README_ja.md"], "push"),
  ).toMatchObject({
    tier: "fast",
    code: false,
    package: false,
    docs: true,
    matrix: {
      include: [
        { os: "ubuntu-latest", platform: "linux", architecture: "x64" },
      ],
    },
  });
});

it("includes changes from earlier cancelled pushes since the last successful baseline", async () => {
  const { directory, base } = await fixture();
  await change(directory, ["src/evm/client.ts"]);
  const head = await change(directory, ["README.md"]);
  expect(await classify(directory, base, head, "push")).toMatchObject({
    tier: "fast",
    code: true,
    evm: true,
    runtime: true,
    package: false,
  });
});

it.each(["", "not-a-commit"])(
  "fails closed to the fast Linux baseline for a missing or invalid push baseline (%s)",
  async (base) => {
    const { directory } = await fixture();
    const head = await change(directory, ["README.md"]);
    const plan = await classify(directory, base, head, "push");
    expect(plan).toMatchObject({
      tier: "fast",
      code: true,
      runtime: true,
      package: false,
      evm: false,
      browser: false,
      reasons: ["No valid successful baseline ancestor"],
    });
    const { CI_FLAGS } = await loadScopes();
    for (const flag of CI_FLAGS)
      if (flag !== "code" && flag !== "runtime") expect(plan[flag]).toBe(false);
    expect(plan.matrix).toEqual({
      include: [
        { os: "ubuntu-latest", platform: "linux", architecture: "x64" },
      ],
    });
  },
);

it.for([
  {
    scenario: "recent ancestor",
    sameHeadRuns: 0,
    includeBase: true,
    calls: [5],
  },
  {
    scenario: "older ancestor",
    sameHeadRuns: 2,
    includeBase: true,
    calls: [5, 100],
  },
  {
    scenario: "short list exhausted",
    sameHeadRuns: 0,
    includeBase: false,
    calls: [5],
  },
  {
    scenario: "ancestor outside search window",
    sameHeadRuns: 97,
    includeBase: true,
    calls: [5, 100],
  },
  {
    scenario: "last push already checked",
    push: "current",
    sameHeadRuns: 0,
    includeBase: true,
    calls: [5],
  },
  {
    scenario: "cancelled push outside the shallow checkout",
    push: "gap",
    sameHeadRuns: 0,
    includeBase: true,
    calls: [5, 1],
  },
  {
    scenario: "successful push on divergent history",
    push: "diverged",
    sameHeadRuns: 0,
    includeBase: true,
    calls: [5, 1],
  },
  {
    scenario: "unverified merge base for an earlier push",
    push: "mismatch",
    sameHeadRuns: 0,
    includeBase: true,
    calls: [5, 1],
  },
])(
  "looks up the trusted CI baseline for $scenario",
  async ({ sameHeadRuns, includeBase, calls, push }, { skip }) => {
    skip(process.platform === "win32", "the fake gh uses a POSIX shebang");
    const { directory, base } = await fixture();
    const foreignBase = await change(directory, ["README.md"]);
    const head = await change(directory, ["src/evm/client.ts"]);
    let checkout = directory;
    if (push) {
      checkout = join(directory, "classifier");
      await git(directory, [
        "clone",
        "--no-local",
        "--depth=1",
        "--template=",
        ".",
        checkout,
      ]);
      expect(await git(checkout, ["rev-list", "HEAD"])).toBe(head);
      await expect(
        git(checkout, ["cat-file", "-e", base]),
      ).rejects.toMatchObject({ code: 1 });
    }
    const bin = join(directory, "fake-bin");
    await mkdir(bin);
    const gh = join(bin, "gh");
    await writeFile(
      gh,
      `#!${process.execPath}
const fs = require("node:fs");
const size = Number(process.argv.find((arg) => arg.startsWith("per_page=")).slice(9));
fs.appendFileSync(process.env.GH_REQUEST_LOG, size + "\\n");
if (process.argv.includes(process.env.GH_COMPARE_PATH)) {
  console.log(process.env.GH_COMPARISON);
} else {
  console.log(JSON.stringify({ workflow_runs: JSON.parse(process.env.GH_FIXTURE_RUNS).slice(0, size) }));
}
`,
    );
    await chmod(gh, 0o755);
    const candidate = {
      status: "completed",
      path: ".github/workflows/ci.yml@refs/heads/main",
      event: "push",
      conclusion: "success",
      head_branch: "main",
      head_repository: { full_name: "owner/repo" },
      head_sha: foreignBase,
    };
    const runs = [
      { ...candidate, head_repository: { full_name: "untrusted/fork" } },
      { ...candidate, status: "in_progress" },
      { ...candidate, path: ".github/workflows/release.yml@refs/heads/main" },
      ...Array.from({ length: sameHeadRuns }, () => ({
        ...candidate,
        head_sha: head,
      })),
    ];
    if (includeBase) runs.push({ ...candidate, head_sha: base });
    const output = join(directory, "baseline-output");
    const log = join(directory, "request-log");
    const result = await execFileAsync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../../scripts/ci/baseline.mjs", import.meta.url),
        ),
      ],
      {
        cwd: checkout,
        env: {
          ...workflowFixtureEnvironment(),
          PATH: `${bin}:${process.env.PATH}`,
          GH_FIXTURE_RUNS: JSON.stringify(runs),
          GH_REQUEST_LOG: log,
          GH_COMPARE_PATH: `repos/owner/repo/compare/${base}...${foreignBase}`,
          GH_COMPARISON: JSON.stringify({
            status: push === "diverged" ? "diverged" : "ahead",
            merge_base_commit: { sha: push === "mismatch" ? head : base },
          }),
          ...(push && {
            CI_PUSH_BEFORE: push === "current" ? base : foreignBase,
          }),
          CI_REPOSITORY: "owner/repo",
          CI_DEFAULT_BRANCH: "main",
          HEAD_SHA: head,
          GITHUB_OUTPUT: output,
        },
      },
    );
    const expectedBase =
      includeBase &&
      runs.length <= 100 &&
      push !== "diverged" &&
      push !== "mismatch"
        ? base
        : "";
    const reason = expectedBase
      ? ""
      : "No trusted successful CI push baseline is an ancestor of this head";
    expect(JSON.parse(result.stdout)).toEqual({ base: expectedBase, reason });
    expect(await readFile(output, "utf8")).toBe(
      `base=${expectedBase}\nreason=${reason}\n`,
    );
    expect(
      (await readFile(log, "utf8")).trim().split("\n").map(Number),
    ).toEqual(calls);
  },
);

it("returns an empty baseline when GitHub lookup fails", async ({ skip }) => {
  skip(process.platform === "win32", "the fake gh is a POSIX shell script");
  const { directory, base } = await fixture();
  const head = await change(directory, ["src/evm/client.ts"]);
  const bin = join(directory, "fake-bin");
  await mkdir(bin);
  const gh = join(bin, "gh");
  await writeFile(gh, "#!/bin/sh\nexit 1\n");
  await chmod(gh, 0o755);
  const result = await execFileAsync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../../scripts/ci/baseline.mjs", import.meta.url),
      ),
    ],
    {
      cwd: directory,
      env: {
        ...workflowFixtureEnvironment(),
        PATH: `${bin}:${process.env.PATH}`,
        CI_REPOSITORY: "owner/repo",
        CI_DEFAULT_BRANCH: "main",
        CI_BASELINE_EVENT: "schedule",
        HEAD_SHA: head,
      },
    },
  );
  expect(JSON.parse(result.stdout)).toMatchObject({
    base: "",
    reason: "Could not read a successful CI schedule baseline from GitHub",
  });
  expect(head).not.toBe(base);
});

it("fails closed when the successful push baseline is not an ancestor", async () => {
  const { directory, base } = await fixture();
  await git(directory, ["switch", "-c", "unrelated"]);
  const unrelated = await change(directory, ["other.txt"]);
  await git(directory, ["switch", "main"]);
  const head = await change(directory, ["README.md"]);
  expect(await classify(directory, unrelated, head, "push")).toMatchObject({
    tier: "fast",
    code: true,
    runtime: true,
    package: false,
    evm: false,
    browser: false,
  });
  expect(head).not.toBe(base);
});

it("fails classification rather than treating an invalid Git comparison as a scope", async () => {
  const { directory, base } = await fixture();
  await expect(
    runPlanScript(directory, "missing-ref", base),
  ).rejects.toMatchObject({ code: 1 });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toBe("");
});

it("retains native Inspector verification on every documented package host", async () => {
  const stepSchema = z.object({
    run: z.string().optional(),
    if: z.string().optional(),
  });
  const steps = z.array(stepSchema);
  const workflow = z
    .object({
      jobs: z.object({
        "package-e2e": z.object({
          steps,
        }),
        "windows-curated": z.object({ steps }),
      }),
    })
    .parse(
      parse(
        await readFile(
          new URL("../../../.github/workflows/ci.yml", import.meta.url),
          "utf8",
        ),
      ),
    );
  const inspector = "node scripts/verify/inspector/runtime-observation.mjs";
  const packageSteps = workflow.jobs["package-e2e"].steps;
  const verifyPackage = packageSteps.findIndex(
    ({ run }) => run === "npm run verify:package",
  );
  expect(verifyPackage).toBeGreaterThanOrEqual(0);
  expect(packageSteps[verifyPackage]?.if).toBeUndefined();
  const packageInspector = packageSteps.findIndex(
    ({ run }) => run === inspector,
  );
  expect(packageInspector).toBeGreaterThan(verifyPackage);
  expect(packageSteps[packageInspector]?.if).toBeUndefined();
  expect(
    (await classify((await fixture()).directory, "", "", "workflow_dispatch"))
      .matrix,
  ).toEqual({
    include: [
      { os: "ubuntu-latest", platform: "linux", architecture: "x64" },
      { os: "ubuntu-24.04-arm", platform: "linux", architecture: "arm64" },
      { os: "macos-15", platform: "darwin", architecture: "arm64" },
      { os: "macos-15-intel", platform: "darwin", architecture: "x64" },
    ],
  });
  const windowsSteps = workflow.jobs["windows-curated"].steps;
  const windowsBuild = windowsSteps.findIndex(
    (step) => step.run === "npm run build:cached",
  );
  expect(windowsBuild).toBeGreaterThanOrEqual(0);
  expect(windowsSteps[windowsBuild]?.if).toBe("matrix.suite != 'typecheck'");
  for (const [verifier, condition] of [
    [
      inspector,
      "matrix.suite == 'capabilities' && needs.changes.outputs.package == 'true'",
    ],
    ["node scripts/verify-windows-package.mjs", "matrix.suite == 'package'"],
  ]) {
    const step = windowsSteps.findIndex(({ run }) => run === verifier);
    expect(step).toBeGreaterThan(windowsBuild);
    expect(windowsSteps[step]?.if).toBe(condition);
  }
});

const scopeCases = (expected: Record<string, boolean>, ...paths: string[]) =>
  paths.map((path): [string, Record<string, boolean>] => [path, expected]);

const appleVerificationCase = (path: string) =>
  [
    path,
    { code: true, apple: true, package: false, runtime: false },
  ] satisfies [string, object];

it.each([
  [
    "src/evm/client.ts",
    {
      code: true,
      runtime: true,
      evm: true,
      browser: false,
      package: false,
      sqlite: false,
    },
  ],
  [
    "scripts/verify-solidity-metadata.mjs",
    { code: true, evm: true, browser: false, package: false },
  ],
  [
    "src/browser/execution/evaluate.ts",
    {
      code: true,
      runtime: true,
      browser: true,
      web_runtime: true,
      evm: false,
      package: false,
    },
  ],
  [
    "tests/module/example.test.ts",
    { code: true, runtime: false, browser: false, package: false },
  ],
  ...scopeCases(
    { code: true, runtime: true, package: true },
    "tests/process-global/curatedWindowsLane.test.ts",
    "tests/fixtures/fakeHopper.mjs",
    "tests/fixtures/fakeHopperReplies.mjs",
    "src/hopper/HopperReplyContracts.ts",
    "src/domain/native/nativeSegments.ts",
  ),
  ...scopeCases(
    { code: true, runtime: true, package: true },
    "src/domain/native/functionBody.ts",
    "src/domain/native/nativeSymbol.ts",
  ),
  ["src/domain/native/functionBody.test.ts", { code: true, package: false }],
  ...scopeCases(
    { code: true, package: true },
    "scripts/lib/release-proposal.mjs",
    "scripts/lib/release-proposal.d.mts",
    "scripts/lib/release-pull-request.mjs",
    "patches/release-please+17.11.2.patch",
    "tests/boundary/filesystem/releaseProposal.test.ts",
  ),
  ["website/src/index.ts", { code: false, website: true, package: false }],
  [
    "website/public/examples/notes-electron/preload.js",
    { code: true, website: true, package: false },
  ],
  [
    "website/public/index.html",
    { code: false, docs: true, website: true, package: false },
  ],
  [
    "website/locales/zh-CN/messages.po",
    { code: false, website: true, package: false },
  ],
  ["scripts/website_i18n.py", { code: false, website: true, package: false }],
  [
    "docs/assets/rea-showcases.svg",
    { code: false, docs: true, website: true, package: false },
  ],
  [
    "docs/assets/rea-showcases-dark.svg",
    { code: false, docs: true, website: false, package: false },
  ],
  ["scripts/read-authored-skill-manifest.mjs", { website: true }],
  ["src/domain/skillManifest.ts", { website: true }],
  ["src/domain/safeNonNegativeInteger.ts", { website: true }],
  [
    "docs/readme/README_ja.md",
    { code: false, docs: true, website: true, package: false },
  ],
  [
    ".github/workflows/website-pages.yml",
    { code: false, website: true, package: false },
  ],
  ...scopeCases(
    {
      code: true,
      runtime: true,
      package: true,
      apple: true,
      evm: false,
      browser: false,
      sqlite: false,
    },
    "src/platform/HostPlatform.ts",
    "src/process/ProviderProcess.ts",
    "src/process/OwnedCommand.ts",
    "src/process/ProcessOwnership.ts",
    "src/process/ProcessOwnershipObservation.ts",
    "src/providers/ownedProcessAvailability.ts",
    "src/process/capture/ProcessCaptureCapability.ts",
  ),
  ...scopeCases(
    { code: true, runtime: true, apple: true, package: false },
    "src/process/DarwinProcessRunTokenReader.ts",
    "src/process/DarwinHelperCache.ts",
    "src/process/packagedDarwinHelper.ts",
    "src/process/ProcessRunTokenObservations.ts",
    "src/process/capture/ProcessHarness.ts",
  ),
  [
    "src/process/capture/ProcessCaptureLifecycle.ts",
    {
      code: true,
      runtime: true,
      apple: true,
      web_network: true,
      package: false,
    },
  ],
  ...scopeCases(
    { code: true, runtime: true, package: true, apple: false },
    "src/process/WindowsAuthority.ts",
    "src/process/JavaScriptWorkerMemoryLimit.ts",
    "src/process/PrivateRuntimeRoot.ts",
    "src/process/WindowsBatchCommand.ts",
    "src/application/DoctorDiagnostics.ts",
    "src/ghidra/GhidraNativePlatform.ts",
  ),
  [
    "package-lock.json",
    {
      code: true,
      runtime: true,
      website: true,
      package: true,
      evm: false,
      browser: false,
    },
  ],
  [
    ".github/workflows/real-evm-interface.yml",
    { code: false, evm: true, browser: false, package: false },
  ],
  [
    "unknown-input",
    {
      code: true,
      runtime: true,
      package: false,
      evm: false,
      browser: false,
    },
  ],
  [
    "src/application/Example.ts",
    {
      code: true,
      runtime: true,
      package: false,
      apple: false,
      evm: false,
      browser: false,
    },
  ],
  ...scopeCases(
    { code: true, ghidra_bridge: true, runtime: false, package: false },
    "scripts/verify-real-ghidra-arm.mjs",
    "tests/conformance/ghidra/arm-fixture.mjs",
  ),
  [
    "src/application/ArmElfAttributes.ts",
    { code: true, ghidra_bridge: true, runtime: true, package: false },
  ],
  ...scopeCases(
    { code: true, ghidra_bridge: true, runtime: false, package: false },
    "scripts/verify-ghidra-bridge-sources.mjs",
    "scripts/verify-real-ghidra-project-coverage.mjs",
    "tests/conformance/ghidra/selected-project-coverage.c",
    "tests/conformance/ghidra/ReaSelectedProjectSeeds.java",
    "scripts/verify-ghidra-loader-relocation.mjs",
    "scripts/verify-ghidra-prototype-conflicts.mjs",
    "tests/conformance/ghidra/ReaLoaderRelocationProbe.java",
    "tests/conformance/ghidra/loader-relocation-provider.c",
  ),
  [
    "src/ghidra/GhidraBridgeSources.ts",
    { code: true, ghidra_bridge: true, runtime: true, package: true },
  ],
  [
    "src/ghidra/GhidraJavaProperties.ts",
    { code: true, ghidra_bridge: true, runtime: true, package: false },
  ],
  [
    "src/ghidra/GhidraReleasePolicy.ts",
    { code: true, ghidra_bridge: true, runtime: true },
  ],
  [
    ".github/workflows/ghidra-bridge-sources.yml",
    { code: false, ghidra_bridge: true, runtime: false, package: false },
  ],
  ...scopeCases(
    { ghidra_bridge: true, runtime: false, package: false },
    "tests/conformance/ghidra/ReaInstructionContextProbe.java",
    "tests/conformance/ghidra/ReaComputedCallCoverageProbe.java",
    "tests/conformance/ghidra/ReaDecodeProbe.java",
    "tests/conformance/ghidra/ReaPrototypeConflictProbe.java",
  ),
  [
    "bridge/ghidra/Example.java",
    {
      code: true,
      runtime: true,
      ghidra_bridge: true,
      package: false,
      apple: false,
    },
  ],
  ...scopeCases(
    { code: true, runtime: true, apple: true, package: false, evm: false },
    "src/native/AppleExample.ts",
    "src/artifacts/NativeDmgArtifactReader.ts",
  ),
  appleVerificationCase(
    "tests/acceptance/artifactDmgAttachmentRecoveryCli.test.ts",
  ),
  appleVerificationCase("tests/process-global/dmgCancellationReason.test.ts"),
  appleVerificationCase(
    "tests/boundary/providers/native/nativeDmgArtifactReader.test.ts",
  ),
  appleVerificationCase("scripts/verify/apple/example.mjs"),
  ...scopeCases(
    { code: true, apple: true, package: false, runtime: true },
    "scripts/ci/apple-native-test-inventory.mjs",
    "scripts/ci/prepare-apple-test-helper.mjs",
  ),
  ...scopeCases(
    { code: true, runtime: true, package: true },
    "src/process/WindowsExecutable.ts",
    "src/process/WindowsExecutable.test.ts",
    "src/adb/AdbConfiguration.ts",
    "src/application/binaryDiagnostics/ByteEntropyService.ts",
    "tests/acceptance/byteEntropyWindowsIdentity.test.ts",
    "src/apktool/ApktoolConfiguration.ts",
    "src/application/UpdateCommandRunner.ts",
    "tests/boundary/process/windowsExecutableSelection.test.ts",
  ),
  ...scopeCases(
    { code: true, apple: true },
    "src/hopper/BridgeLauncher.ts",
    "src/hopper/HopperErrors.ts",
    "tests/boundary/providers/hopper/hopperMacLaunchArguments.test.ts",
    "tests/boundary/providers/hopper/hopperClient.helperFailure.test.ts",
  ),
  [
    "src/windows/Example.ts",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  ...scopeCases(
    { code: true, runtime: true, package: true },
    "src/domain/windowsNativeArtifact.ts",
    ".github/actions/windows-cross-compiler/action.yml",
  ),
  ...scopeCases(
    {
      code: true,
      runtime: false,
      workflows: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
      evm: false,
    },
    ".github/actions/prepare-google-chrome/action.yml",
    ".github/actions/prepare-google-chrome/action.yaml",
  ),
  [
    ".github/actions/ubuntu-archive/action.yml",
    { code: true, runtime: true, package: true, binary_layout: true },
  ],
  [
    ".github/actions/ubuntu-archive/action.yaml",
    {
      code: true,
      runtime: true,
      package: true,
      binary_layout: true,
      signal_recording: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
      workflows: true,
    },
  ],
  ...scopeCases(
    {
      code: true,
      runtime: true,
      package: true,
      binary_layout: true,
      signal_recording: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
      packet_capture: true,
      recorded_crash: false,
      workflows: true,
    },
    ".github/actions/host-apt-packages/action.yml",
    ".github/actions/host-apt-packages/action.yaml",
  ),
  ["src/domain/peCoffHeader.ts", { code: true, runtime: true, package: true }],
  ["src/domain/dosMz.ts", { code: true, runtime: true, package: true }],
  [
    "scripts/lib/verifier-source-loader.mjs",
    { code: true, runtime: true, package: true },
  ],
  ...scopeCases(
    { code: true, package: true },
    "tests/boundary/process/windowsNativeArtifactVerifier.test.ts",
    "scripts/lib/windows-native-inspection-workspace.mjs",
    "tests/boundary/process/windowsNativeInspectionWorkspace.test.ts",
  ),
  [
    "src/domain/javascript/javascriptRuntimeStaticCandidates.ts",
    { code: true, runtime: true, package: true, javascript_recovery: true },
  ],
  ["install.sh", { code: true, runtime: true, package: true, evm: false }],
  [
    "scripts/package-portable-windows.mjs",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "scripts/verify-portable-windows.mjs",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "scripts/lib/portable-dependencies.mjs",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "scripts/lib/portable-inventory.mjs",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "scripts/lib/portable-launcher.ps1",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "tests/process-global/runnerCancellation.test.ts",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "tests/process-global/portableCommand.test.ts",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    "tests/process-global/portableInventory.test.ts",
    { code: true, runtime: true, package: true, apple: false, evm: false },
  ],
  [
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    {
      code: true,
      runtime: true,
      docs: true,
      website: true,
      package: false,
      evm: false,
    },
  ],
  [
    "scripts/verify-real-ghidra.mjs",
    { code: true, runtime: false, package: false, apple: false, evm: false },
  ],
  [
    "scripts/verify-claude-client.mjs",
    { code: true, runtime: false, package: false, browser: false },
  ],
  appleVerificationCase(
    "tests/boundary/process/darwinProcessRunTokenReader.test.ts",
  ),
  appleVerificationCase("tests/boundary/cli/nativePlistCli.test.ts"),
  appleVerificationCase("tests/boundary/process/nativeUiVerifierLane.test.ts"),
  appleVerificationCase(
    "tests/boundary/providers/native/nativeUiOffscreenWindow.test.ts",
  ),
  appleVerificationCase("tests/conformance/native/ui-offscreen.swift"),
  [
    "src/artifacts/InesArtifactReader.ts",
    { code: true, apple: true, package: false, runtime: true },
  ],
  [
    "src/domain/inesContainer.ts",
    { code: true, apple: true, docs: true, package: false, runtime: true },
  ],
  appleVerificationCase("tests/fixtures/ines.ts"),
  appleVerificationCase("tests/acceptance/inesContainer.test.ts"),
  appleVerificationCase("tests/boundary/filesystem/inesArtifact.test.ts"),
  appleVerificationCase("tests/boundary/filesystem/inesCancellation.test.ts"),
  ...scopeCases(
    { code: true, package: true, runtime: true, apple: false },
    "scripts/ci/qualified-package-envelope.mjs",
    "scripts/ci/prepare-npm-publication.mjs",
    "scripts/ci/npm-release-state.mjs",
    "tests/boundary/filesystem/windowsNpxRegistration.test.ts",
    "tests/boundary/filesystem/clientConfigurationEnvironment.test.ts",
    "tests/boundary/filesystem/clientConfigurationLayeredEnvironment.test.ts",
    "tests/acceptance/setup/registrationRuntimeEnvironmentCli.test.ts",
    "src/application/ClientRegistrationEnvironment.ts",
    "src/application/ClientRegistrationStatus.ts",
    "src/application/ClientRegistrationIdentity.ts",
    "src/application/ClientConfigurationDocument.ts",
    "src/application/ClientConfigurationFiles.ts",
    "src/application/ClientConfigurationPublication.ts",
    "src/application/ClientConfigurationCleanup.ts",
    "src/application/SupportedClients.ts",
    "src/application/SupportedClientLocations.ts",
    "src/application/ClientConfigRoots.ts",
    "src/application/MsixPackageStorage.ts",
    "scripts/lib/packaged-skill.mjs",
    "scripts/lib/plugin-package.mjs",
    "scripts/lib/verify-package-commands.mjs",
    "scripts/lib/verify-package-listing.mjs",
    "scripts/lib/verifier-cleanup.mjs",
    "scripts/lib/verifier-fixture.mjs",
    "scripts/lib/verifier-run.mjs",
    "src/application/DshCordisPatch.ts",
    "src/application/DshCordisYaml.ts",
    "src/desktop/AgentEnvBridgeSources.ts",
  ),
  ...scopeCases(
    {
      code: true,
      package: true,
      runtime: true,
      apple: false,
      evm: false,
      browser: false,
    },
    "scripts/verify-packed-bridge.mjs",
    "scripts/verify-packed-bridge.d.mts",
    "tests/boundary/process/packedBridgeVerification.test.ts",
  ),
  [
    "src/process/ProcessOwnership.test.ts",
    { code: true, package: true, apple: false, evm: false, browser: false },
  ],
  [
    "src/sqlite/SqliteDatabaseProvider.ts",
    { code: true, sqlite: true, runtime: true, package: false },
  ],
  ...scopeCases(
    { code: true, sqlite: true, runtime: false },
    "src/application/sqlite/SqliteDatabaseService.test.ts",
    "tests/boundary/sqlite/sqliteDatabaseProvider.test.ts",
    "tests/fixtures/sqlite/database.ts",
  ),
  ["tests/acceptance/sqliteDatabaseCli.test.ts", { code: true, sqlite: true }],
  [
    "tests/boundary/mcp/serverLifecycleMcp.test.ts",
    { code: true, sqlite: true },
  ],
  [
    "src/process/RegularFileRead.ts",
    {
      code: true,
      runtime: true,
      agentenv: true,
      javascript_recovery: false,
      recorded_crash: false,
      web_source_map: false,
      package: false,
    },
  ],
  [
    "src/process/ownedDebuggerSession.ts",
    {
      code: true,
      runtime: true,
      reverse_tools: true,
      javascript_recovery: false,
      package: false,
    },
  ],
  ...scopeCases(
    {
      code: true,
      sqlite: false,
      runtime: true,
      package: false,
      browser: false,
    },
    "src/process/ProviderDeadline.ts",
    "src/server/createServer.ts",
    "src/contracts/toolContracts.ts",
  ),
  [
    "src/domain/analysisErrorProjection.ts",
    { code: true, sqlite: true, runtime: true },
  ],
  [
    "src/application/environment/environmentExport.ts",
    {
      code: true,
      runtime: true,
      agentenv: true,
      browser: true,
      package: false,
    },
  ],
  [
    "scripts/verify-agentenv-environment.mjs",
    { code: true, agentenv: true, runtime: false, package: false },
  ],
  ...scopeCases(
    { code: true, agentenv: true, runtime: true, package: false },
    "src/domain/analysisView/scenarioCaptureRecords.ts",
    "src/domain/analysisView/WebNetworkProjectionAccumulator.ts",
    "src/domain/analysisView/analysisViewDataAdmission.ts",
    "src/application/OwnedJsonInput.ts",
  ),
  [
    "src/resources/SafeOutputTree.ts",
    { code: true, agentenv: true, runtime: true },
  ],
  [
    "src/cli/cliJsonInput.ts",
    { code: true, agentenv: true, runtime: true, package: false },
  ],
  [
    "tests/boundary/process/agentenvVerifierIdentity.test.ts",
    { code: true, agentenv: false, runtime: false, package: false },
  ],
  [
    ".github/workflows/real-agentenv.yml",
    { code: false, agentenv: true, workflows: true, package: false },
  ],
  [
    "src/domain/javascript/example.ts",
    { code: true, sqlite: false, ghidra_bridge: false, agentenv: false },
  ],
])("selects the appropriate lanes for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

it("scopes package script edits while retaining broad dependency checks", async () => {
  const { directory } = await fixture();
  const before = {
    name: "fixture",
    scripts: { "verify:evm": "node scripts/verify-evm-interface.mjs" },
  };
  const base = await change(
    directory,
    ["package.json"],
    JSON.stringify(before),
  );
  const after = {
    ...before,
    scripts: {
      "verify:evm": "node scripts/verify-evm-interface.mjs --verbose",
    },
  };
  const head = await change(directory, ["package.json"], JSON.stringify(after));
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    evm: true,
    browser: false,
    package: false,
  });
  const dependency = await change(
    directory,
    ["package.json"],
    JSON.stringify({ ...after, dependencies: { example: "1.0.0" } }),
  );
  expect(await classify(directory, head, dependency)).toMatchObject({
    code: true,
    runtime: true,
    browser: false,
    package: false,
    evm: false,
  });
});

it.each(["test:sqlite", "test:sqlite:run"])(
  "routes %s script changes to the SQLite runtime matrix",
  async (script) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [script]: "vitest run" } }),
        JSON.stringify({
          scripts: { [script]: "vitest run --reporter=default" },
        }),
      ),
    ).toMatchObject({
      code: true,
      sqlite: true,
      evm: false,
      package: false,
    });
  },
);

it.each(
  (
    [
      ["test:coverage:reverse-tools", "reverse_tools"],
      ["test:mutation:reverse-tools", "reverse_tools"],
      ["test:python", "python"],
      ["test:sqlite", "sqlite"],
      ["test:sqlite:run", "sqlite"],
    ] as const
  ).flatMap(([target, scope]) =>
    ["pre", "post"].map((prefix) => [`${prefix}${target}`, scope] as const),
  ),
)("routes a change to %s to the %s lane", async (script, scope) => {
  expect(
    await classifyPackage(
      JSON.stringify({ scripts: { [script]: "node before.mjs" } }),
      JSON.stringify({ scripts: { [script]: "node after.mjs" } }),
    ),
  ).toMatchObject({ code: true, [scope]: true, runtime: false });
});

function workflowScriptNames(
  runs: readonly string[],
  scripts: Readonly<Record<string, string>>,
) {
  const commands = [...runs];
  const names = new Set<string>();
  for (const command of commands) {
    const npmNames = [
      ...command.matchAll(
        /\bnpm\s+run(?:-script)?\s+(?:--?[\w-]+\s+)*["']?([\w][\w:-]*)/gu,
      ),
    ].map((match) => match[1]);
    const turboNames = [
      ...command.matchAll(
        /scripts\/run-turbo\.mjs\s+run\s+([\w][\w:-]*(?:[ \t]+[\w][\w:-]*)*)/gu,
      ),
    ].flatMap((match) => match[1]?.trim().split(/\s+/u) ?? []);
    for (const name of [...npmNames, ...turboNames]) {
      if (name === undefined || names.has(name)) continue;
      const script = scripts[name];
      if (script === undefined)
        throw new Error(`Workflow uses missing package script: ${name}`);
      names.add(name);
      commands.push(
        script,
        scripts[`pre${name}`] ?? "",
        scripts[`post${name}`] ?? "",
      );
    }
  }
  return [...names].sort();
}

async function expectJobScriptsSelected(job: string, scope: string) {
  const workflow = stepRuns.parse(await workflowFile("ci.yml"));
  const scripts = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(
        await readFile(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ),
    ).scripts;
  const shared =
    scope === "readiness"
      ? workflowScriptNames(["npm run build:cached"], scripts)
      : [];
  const names = workflowScriptNames(
    (workflow.jobs[job]?.steps ?? []).flatMap(({ run }) => run ?? []),
    scripts,
  ).filter((name) => !shared.includes(name));
  expect(names.length).toBeGreaterThan(0);
  if (scope === "readiness")
    expect(names).toEqual(
      expect.arrayContaining(["build:fixtures", "verify:fixtures"]),
    );
  for (const name of names) {
    for (const key of [name, `pre${name}`, `post${name}`]) {
      expect(
        await classifyPackage(
          JSON.stringify({ scripts }),
          JSON.stringify({
            scripts: {
              ...scripts,
              [key]: `${scripts[key] ?? "true"} && true`,
            },
          }),
        ),
        key,
      ).toMatchObject({ code: true, [scope]: true });
    }
  }
}

it.each([
  ["docs", "docs"],
  ["reconstruction-readiness", "readiness"],
] as const)(
  "selects %s for its job-specific package scripts",
  expectJobScriptsSelected,
  30_000,
);

it.each([
  ["docs:check", { docs: true }],
  ["verify:fixtures", { readiness: true }],
  ["verify:readiness", { readiness: true }],
] as const)(
  "keeps the owning jobs selected if a metadata edit also removes %s",
  async (name, expected) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [name]: "node check.mjs" } }),
        JSON.stringify({ description: "Updated", scripts: {} }),
      ),
    ).toMatchObject({ code: true, runtime: true, ...expected });
  },
);

it("keeps unrelated test script changes off the SQLite runtime matrix", async () => {
  expect(
    await classifyPackage(
      JSON.stringify({ scripts: { "test:domain": "vitest run src/domain" } }),
      JSON.stringify({
        scripts: { "test:domain": "vitest run src/domain --reporter=default" },
      }),
    ),
  ).toMatchObject({
    code: true,
    docs: false,
    readiness: false,
    sqlite: false,
    evm: false,
  });
});

it("selects all consumers when only provider preparation changes", async () => {
  const plan = await classifyCommit([
    ".github/actions/prepare-provider-verification/action.yml",
  ]);
  expect(plan).toMatchObject({
    apk_signature: true,
    binary_layout: true,
    browser: true,
    web_runtime: true,
    web_source_map: true,
    web_network: false,
  });
});

it.each([
  "src/apkSignature/ApkSignatureProvider.ts",
  "src/domain/apkSignature/apkSignatureSchemes.ts",
  "scripts/verify-apk-signature.mjs",
])("selects the real APK signing lane for %s", async (path) => {
  expect(await classifyPaths([path])).toMatchObject({
    apk_signature: true,
  });
});

it.each([
  ["browser", "real-browser"],
  ["binary_layout", "real-binary-layout"],
  ["evm", "real-evm-interface"],
  ["apk_signature", "real-apk-signature"],
  ["javascript_recovery", "real-javascript-recovery"],
  ["recorded_crash", "real-recorded-crash"],
  ["web_network", "real-web-network-captures"],
  ["web_runtime", "real-web-runtime"],
  ["web_source_map", "real-web-source-map"],
  ["agentenv", "real-agentenv"],
  ["rizin_provider", "real-rizin"],
  ["nativeaot", "nativeaot-fixtures"],
  ["ghidra_bridge", "ghidra-bridge-sources"],
  ["website", "website-check"],
])(
  "routes %s through the selector without a duplicate PR trigger",
  async (scope, name) => {
    const workflow = z
      .object({
        on: z
          .object({ workflow_call: z.object({}).passthrough().nullable() })
          .passthrough(),
      })
      .parse(
        parse(
          await readFile(
            new URL(`../../../.github/workflows/${name}.yml`, import.meta.url),
            "utf8",
          ),
        ),
      );
    expect(workflow.on).not.toHaveProperty("pull_request");
    const ci = z
      .object({
        jobs: z.record(
          z.string(),
          z.object({
            uses: z.string().optional(),
            if: z.string().optional(),
          }),
        ),
      })
      .parse(
        parse(
          await readFile(
            new URL("../../../.github/workflows/ci.yml", import.meta.url),
            "utf8",
          ),
        ),
      );
    expect(ci.jobs[scope]).toMatchObject({
      uses: `./.github/workflows/${name}.yml`,
      if: `needs.changes.outputs.${scope} == 'true'`,
    });
  },
);

it.each(["evm", "browser"])(
  "rejects skipped selected %s work while allowing unselected lanes to skip",
  async (scope) => {
    const command = fileURLToPath(
      new URL("../../../scripts/ci/required.mjs", import.meta.url),
    );
    const { CI_FLAGS } = await loadScopes();
    const jobs = {
      changes: {
        result: "success",
        outputs: {
          ...Object.fromEntries(CI_FLAGS.map((flag) => [flag, "false"])),
          tier: "fast",
          test_mode: "full",
          [scope]: "true",
        },
      },
      static: { result: "success" },
      test: { result: "success" },
      evm: { result: "skipped" },
      browser: { result: "skipped" },
    };
    const run = (result: string) =>
      execFileAsync(process.execPath, [command], {
        env: {
          ...workflowFixtureEnvironment(),
          CI_JOBS: JSON.stringify({ ...jobs, [scope]: { result } }),
        },
      });
    await expect(run("success")).resolves.toMatchObject({ stderr: "" });
    for (const result of ["failure", "cancelled", "skipped"]) {
      await expect(run(result)).rejects.toMatchObject({ code: 1 });
    }
  },
);

it.each([
  [
    ".github/workflows/mutation.yml",
    { workflows: true, code: true, reverse_tools: true, package: false },
  ],
  [
    ".github/workflows/sqlite-runtime.yml",
    { workflows: true, code: true, package: false, website: false },
  ],
  [
    ".github/workflows/real-termux.yml",
    { workflows: true, code: false, package: false, website: false },
  ],
  ...scopeCases(
    { workflows: true, code: true, runtime: true, package: false },
    ".github/actions/npm-cache/action.yml",
    ".github/actions/example/nested/action.yaml",
  ),
  [
    ".github/actions/publish-mcp/registry-state.mjs",
    { workflows: false, code: true, runtime: true, package: true },
  ],
  [
    ".github/actionlint.yml",
    { workflows: true, code: false, runtime: false, package: false },
  ],
  [
    "src/domain/javascript/example.test.ts",
    { code: true, runtime: false, javascript_recovery: false, package: false },
  ],
  [
    "src/process/capture/example.test.ts",
    { code: true, runtime: false, browser: false, package: false },
  ],
  [
    ".nvmrc",
    {
      code: true,
      runtime: true,
      package: true,
      browser: false,
      evm: false,
      sqlite: false,
    },
  ],
  [
    "tsconfig.build.json",
    {
      code: true,
      runtime: true,
      package: true,
      browser: false,
      evm: false,
    },
  ],
  ["docs/.vitepress/config.ts", { code: true, docs: true, package: false }],
  ["docs/package.json", docsAndCodeScope()],
  ["docs/.vitepress/package.json", docsAndCodeScope()],
  ["package-lock.json", { code: true, docs: true, runtime: true }],
  [
    "scripts/generate-third-party-inventory.mjs",
    { code: true, docs: true, runtime: false },
  ],
  ["docs/data.json", { code: false, docs: true, package: false }],
  ["CHANGELOG.md", { code: false, docs: true, package: false }],
  ["SECURITY.md", { code: false, docs: true, package: false }],
  [".github/pull_request_template.md", { code: false, docs: true }],
  [
    ".github/ISSUE_TEMPLATE/bug.yml",
    { code: false, docs: true, workflows: false },
  ],
  ["native/windows/README.md", { code: false, docs: true, package: false }],
  [
    "src/contracts/evm/tools.ts",
    { code: true, docs: true, evm: true, package: false },
  ],
  [
    "scripts/unknown-website-helper.mjs",
    { code: true, runtime: true, package: false, browser: false },
  ],
  [
    ".github/workflows/release.yml",
    { workflows: true, code: true, package: false, website: false },
  ],
  ...scopeCases(
    { workflows: true, code: true, runtime: false, package: false },
    ".github/workflows/codeql.yml",
    ".github/codeql/production.yml",
  ),
  [
    ".github/workflows/real-ghidra-windows.yml",
    { workflows: true, code: true, package: false, website: false },
  ],
  ...scopeCases(
    { code: true, readiness: true, package: false },
    "tests/conformance/c/fixture.c",
    "scripts/lib/conformance-fixtures.mjs",
    "scripts/build-conformance-fixtures.mjs",
    "scripts/verify-conformance-fixtures.mjs",
    "tests/conformance/swift/fixture.swift",
  ),
  [
    "tests/conformance/readiness/javascript-cli/package.json",
    { code: true, readiness: true, package: false },
  ],
  ...scopeCases(
    {
      code: true,
      readiness: true,
      runtime: false,
      package: false,
    },
    "scripts/verify-reconstruction-readiness.mjs",
    "tests/conformance/readiness/report/reconstructionReadiness.ts",
    "tests/conformance/readiness/report/reconstructionReadinessExample.ts",
  ),
  [
    "tests/conformance/readiness/report/reconstructionReadiness.test.ts",
    { code: true, readiness: false, runtime: false, package: false },
  ],
  [
    "tests/conformance/ghidra/no-return.c",
    { code: true, readiness: false, package: false },
  ],
])("preserves scope boundaries for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

it.each([
  "scripts/lib/cli-compiled-runtime.mjs",
  "scripts/lib/cli-process-environment.mjs",
  "scripts/lib/runtime-admission.mjs",
  "scripts/lib/runtime-admission.d.mts",
])("selects packaged CLI runtime checks for %s", async (path) => {
  expect(await classifyPaths([path])).toMatchObject({
    code: true,
    package: true,
    runtime: true,
    javascript_recovery: true,
    readiness: false,
  });
});

it("selects the Windows package lane for ADB snapshot ownership coverage", async () => {
  const { directory, base } = await fixture();
  const head = await change(directory, [
    "tests/boundary/providers/adb/adbInputSnapshotOwnership.test.ts",
  ]);
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    runtime: true,
    package: true,
  });
});

it("unions provider scopes across mixed changes and deletions", async () => {
  const { directory } = await fixture();
  const base = await change(directory, ["src/evm/client.ts"]);
  await git(directory, ["rm", "src/evm/client.ts"]);
  const head = await change(directory, ["src/browser/execution/evaluate.ts"]);
  expect(await classify(directory, base, head)).toMatchObject({
    evm: true,
    browser: true,
    runtime: true,
    package: false,
  });
});

it("fails without emitting a plan when package metadata is malformed", async () => {
  const { directory } = await fixture();
  const base = await change(directory, ["package.json"], '{"scripts":{}}');
  const head = await change(directory, ["package.json"], "{broken");
  await expect(runPlanScript(directory, base, head)).rejects.toMatchObject({
    code: 1,
  });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toBe("");
});

it.each([
  [
    "verify:keyed-archive",
    "npm run build:cached && node scripts/verify/apple/keyed-archive.mjs",
    { apple: true, package: false, evm: false, browser: false },
  ],
  [
    "verify:inspector",
    "npm run build:cached && node scripts/verify/inspector/runtime-observation.mjs",
    { package: true, apple: false, evm: false, browser: false },
  ],
  [
    "verify:windows-native",
    "node scripts/verify-windows-native.mjs",
    { package: true, apple: false, evm: false, browser: false },
  ],
])(
  "routes the %s script to its glob-owned lane",
  async (script, command, expected) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [script]: command } }),
        JSON.stringify({ scripts: { [script]: `${command} --verbose` } }),
      ),
    ).toMatchObject({
      code: true,
      ...expected,
    });
  },
);

it.each(["knip:production", "lint:typed"])(
  "keeps the %s analysis command within static checks",
  async (script) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [script]: "node scripts/old.mjs" } }),
        JSON.stringify({ scripts: { [script]: "node scripts/new.mjs" } }),
      ),
    ).toMatchObject({
      code: true,
      runtime: false,
      docs: false,
      package: false,
      evm: false,
      browser: false,
    });
  },
);

it("retains a broad fallback when a provider script adds shared shell work", async () => {
  const { directory } = await fixture();
  const before = {
    scripts: { "verify:evm": "node scripts/verify-evm-interface.mjs" },
  };
  const base = await change(
    directory,
    ["package.json"],
    JSON.stringify(before),
  );
  const after = {
    scripts: {
      "verify:evm": "node scripts/verify-evm-interface.mjs && npm run compile",
    },
  };
  const head = await change(directory, ["package.json"], JSON.stringify(after));
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    runtime: true,
    evm: false,
    browser: false,
    package: false,
  });
});

it.each(["workflow_dispatch", "schedule"])(
  "retains full selection for %s",
  async (event) => {
    const { directory, base } = await fixture();
    expect(await classify(directory, base, base, event)).toMatchObject({
      tier: "full",
      code: true,
      package: true,
      sqlite: true,
      evm: true,
      browser: true,
    });
  },
);

it("honors ci:full for successive PR revisions", async () => {
  const { directory, base } = await fixture();
  const first = await change(directory, ["README.md"]);
  const second = await change(directory, ["docs/readme/README_ja.md"]);
  for (const head of [first, second]) {
    expect(
      await classify(directory, base, head, "pull_request", true),
    ).toMatchObject({
      tier: "full",
      code: true,
      package: true,
      sqlite: true,
      evm: true,
      browser: true,
    });
  }
});

it.each(["compile:termux", "build:termux", "build:termux:run"])(
  "does not expand %s edits into unrelated providers",
  async (script) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [script]: "npm run compile:termux" } }),
        JSON.stringify({
          scripts: {
            [script]:
              "node scripts/run-exclusive.mjs artifacts npm run compile:termux",
          },
        }),
      ),
    ).toMatchObject({
      code: true,
      workflows: true,
      runtime: false,
      package: false,
      browser: false,
      evm: false,
    });
  },
);

const INTEL_HOST = {
  os: "macos-15-intel",
  platform: "darwin",
  architecture: "x64",
};

it("keeps macOS x64 package verification only for full qualification", async () => {
  const { directory, base } = await fixture();
  const head = await change(directory, ["src/windows/Example.ts"]);
  const matrix = z.object({ include: z.array(z.unknown()) });
  const hosts = async (event: string, full: boolean) =>
    matrix.parse((await classify(directory, base, head, event, full)).matrix)
      .include;
  const pullRequest = await hosts("pull_request", false);
  expect(pullRequest).toHaveLength(3);
  expect(pullRequest).not.toContainEqual(INTEL_HOST);
  expect(await hosts("pull_request", true)).toContainEqual(INTEL_HOST);
  expect(await hosts("push", false)).not.toContainEqual(INTEL_HOST);
  for (const event of ["schedule", "workflow_dispatch"])
    expect(await hosts(event, false)).toContainEqual(INTEL_HOST);
});

const workflowFile = async (name: string): Promise<unknown> =>
  parse(
    await readFile(
      new URL(`../../../.github/workflows/${name}`, import.meta.url),
      "utf8",
    ),
  );

const scopesSchema = z.object({
  CI_FLAGS: z.array(z.string()),
  CI_LANES: z.record(
    z.string(),
    z.object({
      paths: z.array(z.string()),
      earlyInputs: z.array(z.string()).optional(),
    }),
  ),
  MANUAL_VERIFIERS: z.array(z.string()),
  AUTOMATIC_VERIFIERS: z.array(z.string()),
});

const loadScopes = async () =>
  scopesSchema.parse(
    await import(
      new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
    ),
  );

const stepRuns = z.object({
  on: z.unknown(),
  jobs: z.record(
    z.string(),
    z.object({
      steps: z.array(z.object({ run: z.string().optional() })).optional(),
    }),
  ),
});

it("runs the browser request journey in the real browser lane", async () => {
  const workflow = stepRuns.parse(await workflowFile("real-browser.yml"));
  const commands = workflow.jobs["real-browser"]?.steps?.map(
    (step) => step.run,
  );
  expect(commands).toContain("dbus-run-session -- npm run verify:browser");
  expect(commands).toContain(
    "dbus-run-session -- node scripts/verify-browser-request.mjs",
  );
});

it("owns every explicit native-host test path with the lane that runs it", async () => {
  const { CI_LANES } = await loadScopes();
  const ci = stepRuns.parse(await workflowFile("ci.yml"));
  const listed = (job: string) =>
    (ci.jobs[job]?.steps ?? [])
      .flatMap((step) => step.run?.split(/\s+/) ?? [])
      .filter((token) => token.endsWith(".test.ts"));
  const { requiredAppleTests } = z
    .object({ requiredAppleTests: z.array(z.string()) })
    .parse(
      await import(
        new URL(
          "../../../scripts/ci/apple-native-test-inventory.mjs",
          import.meta.url,
        ).href
      ),
    );
  const appleTests = [...requiredAppleTests, ...listed("apple-artifacts")];
  const windowsTests = listed("windows-curated");
  const unowned = (tests: readonly string[], scope: string) =>
    tests.filter(
      (path) =>
        ![
          ...(CI_LANES[scope]?.paths ?? []),
          ...(CI_LANES[scope]?.earlyInputs ?? []),
        ].some((pattern) => matchesGlob(path, pattern)),
    );
  expect(appleTests.length).toBeGreaterThan(0);
  expect(windowsTests.length).toBeGreaterThan(0);
  expect(windowsTests).toContain(
    "tests/process-global/portableCommand.test.ts",
  );
  expect(windowsTests).toContain(
    "tests/process-global/portableInventory.test.ts",
  );
  expect(unowned(appleTests, "apple")).toEqual([]);
  expect(unowned(windowsTests, "package")).toEqual([]);
});

it("never runs a manual-only verifier from an automatic workflow", async () => {
  const { MANUAL_VERIFIERS, AUTOMATIC_VERIFIERS, CI_LANES } =
    await loadScopes();
  const ownedAutomaticInputs = Object.values(CI_LANES).flatMap(
    (lane) => lane.earlyInputs ?? [],
  );
  const scripts = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(
        await readFile(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ),
    ).scripts;
  const directory = new URL("../../../.github/workflows/", import.meta.url);
  const commands: string[] = [];
  for (const name of await readdir(directory)) {
    const workflow = stepRuns.parse(await workflowFile(name));
    const triggers = JSON.stringify(workflow.on);
    if (
      name !== "ci.yml" &&
      !triggers.includes("workflow_call") &&
      !triggers.includes("pull_request")
    )
      continue;
    for (const job of Object.values(workflow.jobs))
      for (const step of job.steps ?? []) if (step.run) commands.push(step.run);
  }
  const files = new Set<string>();
  const seen = new Set<string>();
  while (commands.length) {
    const command = commands.pop() ?? "";
    for (const [, file] of command.matchAll(/\b(scripts\/[\w./-]+\.mjs)\b/g))
      if (file) files.add(file);
    for (const [, script] of command.matchAll(/npm run ([\w:.-]+)/g)) {
      if (!script || seen.has(script)) continue;
      seen.add(script);
      const body = scripts[script];
      if (body) commands.push(body);
    }
  }
  expect(files.size).toBeGreaterThan(0);
  expect(
    [...files]
      .filter((file) =>
        AUTOMATIC_VERIFIERS.some((pattern) => matchesGlob(file, pattern)),
      )
      .sort(),
  ).toEqual([...AUTOMATIC_VERIFIERS].sort());
  expect(
    [...files].filter(
      (file) =>
        MANUAL_VERIFIERS.some((pattern) => matchesGlob(file, pattern)) &&
        !AUTOMATIC_VERIFIERS.some((pattern) => matchesGlob(file, pattern)) &&
        !ownedAutomaticInputs.some((pattern) => matchesGlob(file, pattern)),
    ),
  ).toEqual([]);
});

it.each([
  "scripts/run-typescript.mjs",
  "scripts/run-typescript.d.mts",
  "scripts/run-turbo.mjs",
  "scripts/run-turbo.d.mts",
  "turbo.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "tsconfig.frida-verification.json",
  "package-lock.json",
  ".nvmrc",
  ".npmrc",
])("selects package hosts for compiler input %s", async (path) => {
  const plan = await classifyPaths([path]);
  expect(plan).toMatchObject({
    tier: "fast",
    code: true,
    runtime: true,
    package: true,
  });
  expect(plan.matrix).toEqual({
    include: [
      { os: "ubuntu-latest", platform: "linux", architecture: "x64" },
      { os: "ubuntu-24.04-arm", platform: "linux", architecture: "arm64" },
      { os: "macos-15", platform: "darwin", architecture: "arm64" },
    ],
  });
});

it.each(["typescript", "tsrs"])(
  "selects fallback host checks when compiler dependency %s changes",
  async (name) => {
    const before = { name: "fixture", devDependencies: { [name]: "1.0.0" } };
    expect(
      await classifyPackage(
        JSON.stringify(before),
        JSON.stringify({ ...before, devDependencies: { [name]: "2.0.0" } }),
      ),
    ).toMatchObject({
      code: true,
      runtime: true,
      package: true,
    });
  },
);

it.each([
  "compile",
  "typecheck",
  "build",
  "build:cached",
  "test:prepare",
  "docs:prepare",
  "verify:frida:bindings",
  "prebuild:cached",
  "postcompile",
  "pretypecheck",
])(
  "selects fallback host checks when compiler command %s changes",
  async (name) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [name]: "node scripts/old.mjs" } }),
        JSON.stringify({ scripts: { [name]: "node scripts/new.mjs" } }),
      ),
    ).toMatchObject({
      code: true,
      runtime: true,
      package: true,
    });
  },
);

it("reads blobs at the requested revision with tabs and newlines in their paths", async ({
  skip,
}) => {
  skip(
    process.platform === "win32",
    "Windows paths cannot contain tabs or line breaks",
  );
  const { directory } = await fixture();
  const path = "src/tab\ttwo\nlines.test.ts";
  const head = await change(directory, [path], "multiline path\n");
  await change(directory, [path], "later revision\n");
  const repository = gitRepository(directory);
  expect(repository.readFiles(head, [path, "README.md"])).toEqual(
    new Map([
      [path, "multiline path\n"],
      ["README.md", "Initial fixture content\n"],
    ]),
  );
  for (const missing of ["src", "missing.ts"])
    expect(() => repository.readFiles(head, [path, missing])).toThrow(
      `Git could not read ${head}:${missing}`,
    );
});

it("keeps a non-UTF-8 Git name distinct from a literal replacement character", async () => {
  const { directory, base } = await fixture();
  const blob = await git(directory, ["rev-parse", `${base}:README.md`]);
  await writeFile(
    join(directory, "raw-tree"),
    Buffer.concat([
      Buffer.from("100644 "),
      Buffer.from([0xff]),
      Buffer.from(".ts\0"),
      Buffer.from(blob, "hex"),
    ]),
  );
  const tree = await git(directory, [
    "hash-object",
    "-w",
    "-t",
    "tree",
    "raw-tree",
  ]);
  for (const revision of [tree, `${tree}^{tree}`])
    expect(() =>
      gitRepository(directory).readFiles(revision, ["\uFFFD.ts"]),
    ).toThrow(`Git could not read ${revision}:\uFFFD.ts`);
});

it("outputs only changed, tracked JS and TS paths for fast PR typed lint", async () => {
  const { directory, base } = await fixture();
  await git(directory, ["rm", "src/provider.ts"]);
  const selected = ["scripts/ci/helper.mjs", "src/has spaces.ts"];
  const head = await change(directory, [...selected, "docs/guide.md"]);
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    typedLintFiles: selected,
  });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toContain(
    `typed_lint_files=${JSON.stringify(selected)}\n`,
  );
  expect(
    await classify(directory, base, head, "pull_request", true),
  ).toMatchObject({ typedLintFiles: [] });
  expect(await classify(directory, base, head, "push")).toMatchObject({
    typedLintFiles: [],
  });
});

it("requests full typed lint when changed paths exceed the CI output budget", () => {
  const files = Array.from(
    { length: 200 },
    (_, index) => `src/${"長".repeat(40)}-${index}.ts`,
  );
  const plan = planChanges(
    {
      event: "pull_request",
      full: false,
      skipFull: false,
      base: PATH_BASE,
      head: PATH_HEAD,
    },
    {
      mergeBase: () => PATH_BASE,
      isAncestor: () => true,
      changedFiles: () => files,
      readFile: () => "{}",
      listFiles: () => files,
      readFiles: () => new Map(),
    },
  );
  expect(plan).toMatchObject({
    tier: "fast",
    code: true,
    typedLintFiles: null,
  });
});
