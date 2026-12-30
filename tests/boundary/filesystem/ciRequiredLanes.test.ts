import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { expect, it } from "vitest";
import { minVersion, subset } from "semver";
import { parse } from "yaml";
import { z } from "zod";
import {
  linuxX64TestShards,
  planFastBuiltShard,
  testShards,
  type TestSelectionPlan,
} from "../../../scripts/ci/test-plan.mjs";
import { LINUX_X64_BUILT_TEST_FILES } from "../../../scripts/lib/test-projects.mjs";
import {
  NUMERIC_LIMIT_REGISTRY,
  type NumericLimitRegistryEntry,
} from "../../../src/domain/numericLimitRegistry.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  executeWorkflowFixture,
  gateOutputs,
  runRequiredGate,
  scopeFlags,
  sparseCheckoutFiles,
  trackedWorkflowFiles,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  packageVerificationCommand,
  readWorkflow,
  stepConditionValue,
  stepsSchema,
  workflowCheckoutRules,
  workflowTestPaths,
} from "../../support/workflowSteps.js";

const readRepoFile = (path: string): Promise<string> =>
  readFile(new URL(path, import.meta.url), "utf8");

const workflow = async (filename?: string) =>
  z
    .object({
      on: z.record(z.string(), z.unknown()),
      jobs: z.record(
        z.string(),
        z
          .object({
            needs: z.union([z.string(), z.array(z.string())]).optional(),
          })
          .passthrough(),
      ),
    })
    .parse(await readWorkflow(filename));

it("tunes only warm Linux ARM64 provider installs and reuses the selected build without saving npm caches", async () => {
  const { runs } = z
    .object({ runs: z.object({ steps: stepsSchema }) })
    .parse(await action("prepare-provider-verification"));
  const stepUsing = (action: string) =>
    runs.steps.find(({ uses }) => uses === action)?.with;
  expect(stepUsing("./.github/actions/npm-cache")?.save ?? "false").toBe(
    "false",
  );
  expect(stepUsing("./.github/actions/portable-build-cache")).toEqual({
    build_cache_artifact: "${{ inputs.build_cache_artifact }}",
  });
  const install = runs.steps.find(({ run }) => run?.includes("npm ci"));
  expect(install?.env?.CACHE_HIT).toBe(
    "${{ steps.npm-cache.outputs.cache-hit }}",
  );
  const run = z.string().parse(install?.run);
  const limit = "--max-old-space-size=768";
  for (const [os, arch, hit, workers, options] of [
    ["Linux", "ARM64", "true", "1", `--max-semi-space-size=16 ${limit}`],
    ["Linux", "ARM64", "false", "2", limit],
    ["Linux", "X64", "true", "2", limit],
    ["macOS", "ARM64", "true", "2", limit],
  ] as const) {
    const { stdout } = await executeWorkflowFixture(
      "bash",
      ["-ec", 'npm() { echo "$*|$UV_THREADPOOL_SIZE|$NODE_OPTIONS"; }\n' + run],
      {
        env: {
          RUNNER_OS: os,
          RUNNER_ARCH: arch,
          CACHE_HIT: hit,
          UV_THREADPOOL_SIZE: "2",
          NODE_OPTIONS: limit,
        },
      },
    );
    expect(stdout.trim()).toBe(`ci|${workers}|${options}`);
  }
});

const action = async (name: string): Promise<unknown> =>
  parse(await readRepoFile(`../../../.github/actions/${name}/action.yml`));

const toolSummary = "scripts/verify/advertised-schemas/tools/example.json";
const unusedPublicationInputs = [
  "CHANGELOG.md",
  "assets/rea-plugin.png",
  "scripts/test-website.py",
  toolSummary,
];
const unusedVerificationInputs = [
  ...unusedPublicationInputs,
  "tests/conformance/unrelated.ts",
  "tests/fixtures/unrelated/example.ts",
  "tests/fixtures/unrelated.test.ts",
  "tests/support/cli/unrelated.test.ts",
];

const providerBuildScripts = [
  "scripts/ci/portable-build-cache.mjs",
  "scripts/ci/static-task-context.mjs",
  "scripts/fixtures/managed/pe.mjs",
  "scripts/verify/managed/manifest.mjs",
];

const unusedProviderInputs = [
  "scripts/verify-jvm.mjs",
  "scripts/ci/plan.mjs",
  "scripts/verify/clients/workspace.mjs",
  "scripts/lint/new-comments.mjs",
  ...unusedVerificationInputs,
  ".cursor-plugin/plugin.json",
  ".github/workflows/ci.yml",
  "licenses/npm-dependencies.txt",
  "tests/support/analysis-efficiency/corpus.json",
];

it("keeps each provider's focused tests and their build inputs in the checkout", async () => {
  for (const [file, job, fixtures] of [
    [
      "real-evm-interface.yml",
      "compiler-artifact-portability",
      [
        "scripts/verify-evm-interface.mjs",
        "scripts/verify-evm-instructions.mjs",
        "scripts/verify-solc-artifacts.mjs",
        "scripts/verify-solidity-abi.mjs",
        "scripts/verify-solidity-metadata.mjs",
        "scripts/verify-solidity-source-map.mjs",
        "tests/fixtures/evm/interface.ts",
        "scripts/fixtures/evm-fixture-toolchain/package-lock.json",
        "scripts/fixtures/solidity/compiler-artifacts.mjs",
      ],
    ],
    [
      "real-packet-capture.yml",
      "tshark",
      [
        "scripts/verify-packet-capture.mjs",
        "scripts/verify-pcap.mjs",
        "tests/fixtures/pcap/offlineHttpCapture.ts",
        "tests/fixtures/pcap/pcapTestTools.ts",
      ],
    ],
    [
      "real-signal-recording.yml",
      "sigrok",
      [
        "scripts/verify-signal-recording.mjs",
        "tests/fixtures/descriptorCloseFailure.ts",
        "tests/fixtures/cliToolDescriptorCleanup.ts",
      ],
    ],
    [
      "real-rizin.yml",
      "real-rizin",
      [
        "tests/boundary/providers/RizinTestInferiorTty.ts",
        "tests/boundary/providers/RizinDebugSessionCoverage.fixtures.ts",
      ],
    ],
  ] as const) {
    const { jobs } = await workflow(file);
    const steps = stepsSchema.parse(jobs[job]?.steps);
    const checkout = (name: string) =>
      stepsSchema
        .parse(jobs[name]?.steps)
        .find((step) => step.uses?.startsWith("actions/checkout@"))?.with;
    const options = checkout(job);
    if (job === "compiler-artifact-portability")
      expect(checkout("real-evm-interface")).toEqual(options);
    expect(options?.["sparse-checkout-cone-mode"], file).toBe(false);
    const rules = z.string().parse(options?.["sparse-checkout"]);
    const requested = workflowTestPaths(steps);
    expect(requested.length, file).toBeGreaterThan(0);
    const inputs = new Set([
      ...requested,
      ...fixtures,
      "tests/ciTestSequencer.ts",
      "tests/processOwnershipRunner.ts",
      ...steps.flatMap((step) =>
        step.uses?.startsWith("./.github/actions/")
          ? [`${step.uses.slice(2)}/action.yml`]
          : [],
      ),
      ".npmrc",
      ".nvmrc",
      ".agents/skills/reverse-engineer-anything/SKILL.md",
      "package.json",
      "package-lock.json",
      ...providerBuildScripts,
      "scripts/ci/require-provider-tests.mjs",
      "scripts/prepare.mjs",
      "scripts/run-exact-tests.mjs",
      "scripts/verify-windows-native-artifact.mjs",
      "bridge/process/ProcessRunTokenReader.swift",
      "native/windows/src/addon.cc",
      "src/main.ts",
      "tests/fixtures/temporaryDirectory.ts",
      "tests/support/testDeadlines.ts",
      "turbo.json",
      "vitest.config.ts",
    ]);
    const root = await createTestTempDirectory("rea-focused-checkout-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...inputs,
      ...unusedProviderInputs,
      "docs/releases/notes.json",
      "src/domain/unrelated.test.ts",
      "tests/acceptance/unrelated.test.ts",
      "website/worker.mjs",
    ]);
    expect(selected, file).toEqual([...inputs].toSorted());
  }
});

it("prepares matching Windows controls before EVM portability setup", async () => {
  const ci = await workflow();
  expect(ci.jobs.evm?.needs).toContain("windows-native-build");
  expect(ci.jobs.evm?.with).toMatchObject({
    windows_native_artifact: "windows-native-controls",
  });
  expect(ci.jobs["windows-native-build"]?.if).toBe(
    "needs.changes.outputs.runtime == 'true' || needs.build.outputs.windows_curated == 'true' || needs.changes.outputs.evm == 'true'",
  );
  const evm = await workflow("real-evm-interface.yml");
  const steps = z
    .array(
      z.object({
        uses: z.string().optional(),
        run: z.string().optional(),
        if: z.string().optional(),
        with: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .parse(evm.jobs["compiler-artifact-portability"]?.steps);
  const download = steps.findIndex((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  const verify = steps.findIndex(
    (step) => step.run === "npm run verify:windows-native:artifact",
  );
  const cache = steps.findIndex(
    (step) => step.uses === "./.github/actions/portable-build-cache",
  );
  expect(download).toBeGreaterThan(-1);
  expect(verify).toBeGreaterThan(download);
  expect(cache).toBeGreaterThan(verify);
  expect(steps[download]).toMatchObject({
    if: "runner.os == 'Windows'",
    with: {
      name: "${{ inputs.windows_native_artifact || 'evm-windows-native-controls' }}",
      path: "native/windows/build/",
    },
  });
  expect(steps[verify]?.if).toBe("runner.os == 'Windows'");
  expect(evm.jobs["compiler-artifact-portability"]?.needs).toBe(
    "real-evm-interface",
  );
  const producer = z
    .array(
      z.object({
        uses: z.string().optional(),
        if: z.string().optional(),
        with: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .parse(evm.jobs["real-evm-interface"]?.steps);
  expect(
    producer.find((step) => step.uses?.startsWith("actions/upload-artifact@")),
  ).toMatchObject({
    if: "inputs.windows_native_artifact == ''",
    with: {
      name: "evm-windows-native-controls",
      path: "native/windows/build/",
    },
  });
});

it("opts only the Noble binary-layout toolchain into the Ubuntu Azure archive fallback", async () => {
  const archive = "./.github/actions/ubuntu-archive";
  const input = "noble-azure-fallback";
  const steps = z.array(
    z.object({
      uses: z.string().optional(),
      with: z.record(z.string(), z.unknown()).optional(),
      "continue-on-error": z.unknown().optional(),
      if: z.union([z.string(), z.boolean()]).optional(),
    }),
  );
  const layout = (await workflow("real-binary-layout.yml")).jobs[
    "real-binary-layout"
  ];
  const jobMinutes = z
    .number()
    .int()
    .positive()
    .parse(layout?.["timeout-minutes"]);
  const install = "./.github/actions/host-apt-packages";
  const provisioning = steps
    .parse(layout?.steps)
    .filter(({ uses }) => uses === archive || uses === install);
  expect(provisioning.map(({ uses }) => uses)).toEqual([archive, install]);
  for (const step of provisioning) {
    expect(step["continue-on-error"] ?? false).toBe(false);
    const condition = String(step.if ?? true)
      .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/u, "$1")
      .trim();
    expect(condition).toMatch(/^(?:true|success\(\s*\))$/iu);
  }
  const [refresh, toolchain] = provisioning;
  expect(refresh?.with?.[input]).toBe("true");
  expect([layout?.["runs-on"]].flat()).toEqual(["ubuntu-24.04"]);
  expect(toolchain?.with).toMatchObject({ "install-recommends": "false" });
  const attemptSeconds = Number(toolchain?.with?.["download-timeout-seconds"]);
  expect(attemptSeconds).toBeGreaterThan(0);
  expect(3 * (attemptSeconds + 5) + 15).toBeLessThanOrEqual(
    jobMinutes * 60 - 300,
  );
  const windowsSteps = z
    .object({ runs: z.object({ steps }) })
    .parse(await action("windows-cross-compiler")).runs.steps;
  expect(windowsSteps.filter((step) => step.uses === archive)).toEqual([
    { uses: archive },
  ]);
  expect(
    windowsSteps.find((step) => step.uses === install)?.with,
  ).toMatchObject({
    "download-timeout-seconds": "120",
    "retry-canonical-archive": "true",
  });
  expect(
    steps
      .parse((await workflow("real-signal-recording.yml")).jobs.sigrok?.steps)
      .filter((step) => step.uses === archive),
  ).toEqual([{ uses: archive }]);
  expect(
    z
      .object({
        inputs: z.record(z.string(), z.object({ default: z.string() })),
      })
      .parse(await action("ubuntu-archive")).inputs[input]?.default,
  ).toBe("false");
});

it.skipIf(process.platform === "win32").each([
  ["noble", "true", [0], 0],
  ["noble", "true", [124, 100, 0], 0],
  ["noble", "true", [124, 100, 124], 1],
  ["resolute", "true", [], 1],
  ["resolute", "false", [0], 0],
] as const)(
  "Ubuntu archive refresh on %s with Noble fallback %s and APT exits %j",
  async (release, fallback, statuses, exit) => {
    const step = z.object({
      run: z.string(),
      env: z.object({ REA_NOBLE_AZURE_FALLBACK: z.string() }),
    });
    const { run, env } = z
      .object({ runs: z.object({ steps: z.tuple([step]) }) })
      .parse(await action("ubuntu-archive")).runs.steps[0];
    const etc = await createTestTempDirectory("rea-ubuntu-archive-");
    await writeFile(
      join(etc, "os-release"),
      `ID=ubuntu\nVERSION_CODENAME=${release}\n`,
    );

    const mock = `
      PATH=/dev/null
      budget=165
      charge() {
        [[ $1 =~ ^[1-9][0-9]*$ ]] || exit 97
        budget=$((budget - $1))
        ((budget >= 0)) || exit 98
      }
      sleep() { charge "$1"; }
      read -r -a statuses <<< "$fixture_statuses"
      calls=0
      sudo() {
        [[ $1 == timeout && $2 == --kill-after=*s && $3 == *s && $4 == apt-get ]] || exit 99
        grace=\${2#--kill-after=}
        charge "\${grace%s}"
        charge "\${3%s}"
        shift 4
        printf 'refresh'
        printf '\\0%s' "$@"
        echo
        calls=$((calls + 1))
        return "\${statuses[calls - 1]:-99}"
      }
    `;
    const result = await executeWorkflowFixture(
      "bash",
      ["-e", "-c", mock + run.replaceAll("/etc/", '"$fixture_etc"/')],
      {
        env: {
          fixture_etc: etc,
          fixture_statuses: statuses.join(" "),
          REA_NOBLE_AZURE_FALLBACK: env.REA_NOBLE_AZURE_FALLBACK.replace(
            /^\$\{\{\s*inputs\.noble-azure-fallback\s*\}\}$/u,
            fallback,
          ),
        },
      },
    ).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (cause: unknown) =>
        z.object({ code: z.number(), stdout: z.string() }).parse(cause),
    );
    expect(result.code).toBe(exit);
    const refreshes = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("refresh\0"));
    expect(refreshes).toHaveLength(statuses.length);
    for (const refresh of refreshes) {
      const { values, positionals } = parseArgs({
        args: refresh.split("\0").slice(1),
        allowPositionals: true,
        options: {
          option: { type: "string", short: "o", multiple: true },
          "error-on": { type: "string" },
        },
      });
      expect(positionals).toEqual(["update"]);
      expect(values["error-on"]).toBe("any");
      const options = values.option ?? [];
      expect(
        options.findLast((arg) => arg.startsWith("Acquire::Retries=")),
      ).toMatch(/^Acquire::Retries=[1-9]\d*$/u);
      expect(
        options.findLast((arg) => arg.startsWith("Acquire::Languages=")),
      ).toBe("Acquire::Languages=none");
    }
  },
);

const recordedCrashRefresh = "refresh --kill-after=5s 150s";
const recordedCrashNobleRefresh = "refresh --kill-after=5s 75s";
const recordedCrashDownload = "download --kill-after=5s 180s";

it.skipIf(process.platform === "win32").each([
  [
    "ok",
    "debian",
    0,
    [recordedCrashRefresh, recordedCrashDownload, "install untimed"],
  ],
  ["refresh", "debian", 100, [recordedCrashRefresh]],
  ["download", "debian", 124, [recordedCrashRefresh, recordedCrashDownload]],
  [
    "noble-fallback",
    "noble",
    0,
    [
      recordedCrashNobleRefresh,
      recordedCrashNobleRefresh,
      recordedCrashDownload,
      "install untimed",
    ],
  ],
  [
    "noble-download-fallback",
    "noble",
    0,
    [
      recordedCrashNobleRefresh,
      recordedCrashDownload,
      recordedCrashNobleRefresh,
      "download --kill-after=5s 100s",
      "install untimed",
    ],
  ],
  [
    "noble-budget-exhausted",
    "noble",
    124,
    [
      recordedCrashNobleRefresh,
      recordedCrashDownload,
      recordedCrashNobleRefresh,
    ],
  ],
  [
    "noble-download-fail",
    "noble",
    100,
    [
      recordedCrashNobleRefresh,
      recordedCrashDownload,
      recordedCrashNobleRefresh,
      recordedCrashDownload,
    ],
  ],
  [
    "noble-refresh-fail",
    "noble",
    124,
    [recordedCrashNobleRefresh, recordedCrashNobleRefresh],
  ],
] as const)(
  "recorded-crash APT runs the expected stages and deadlines for the %s outcome",
  async (mode, distro, code, expected) => {
    const root = await createTestTempDirectory("rea-recorded-crash-apt-");
    const osRelease = join(root, "os-release");
    const aptRoot = join(root, "apt");
    const sourcesDir = join(aptRoot, "sources.list.d");
    const ubuntuSources = join(sourcesDir, "ubuntu.sources");
    const defaultArchive = join(aptRoot, "archives");
    const privateArchiveParent = join(root, "apt archives");
    await mkdir(sourcesDir, { recursive: true });
    await mkdir(defaultArchive);
    await mkdir(privateArchiveParent);
    await writeFile(
      osRelease,
      distro === "noble"
        ? "ID=ubuntu\nVERSION_CODENAME=noble\n"
        : "ID=debian\nVERSION_CODENAME=trixie\n",
    );
    await writeFile(
      ubuntuSources,
      [
        "Types: deb",
        "URIs: http://archive.ubuntu.com/ubuntu/",
        "Suites: noble noble-updates",
        "Components: main universe",
        "",
        "Types: deb",
        "URIs: http://security.ubuntu.com/ubuntu/",
        "Suites: noble-security",
        "Components: main universe",
        "",
      ].join("\n"),
    );
    const steps = z
      .array(z.object({ run: z.string().optional() }))
      .parse(
        (await workflow("real-recorded-crash.yml")).jobs["real-recorded-crash"]
          ?.steps,
      );
    const matches = steps.filter(
      ({ run }) =>
        run?.includes("REA_OS_RELEASE") && run.includes("REA_APT_SOURCES_ROOT"),
    );
    const provision = matches[0]?.run;
    if (matches.length !== 1 || !provision)
      throw new Error("Expected exactly one recorded-crash APT step");
    const mock = `
      mode=$1
      REA_OS_RELEASE=$2
      REA_APT_SOURCES_ROOT=$3
      default_archive=$4
      export TMPDIR="$5"
      refresh_calls=0
      unset SECONDS
      SECONDS=0
      timeout() {
        local args="$1 $2"
        shift 2
        apt_timeout="$args" "$@"
      }
      record_stage() { printf '%s %s\\n' "$1" "\${apt_timeout:-untimed}"; }
      apt-get() {
        local archives="$default_archive" option
        for option in "$@"; do
          if [[ "$option" == Dir::Cache::archives=* ]]; then
            archives=\${option#Dir::Cache::archives=}
          fi
        done
        case " $* " in
          *" update "*)
            rm -f -- "$default_archive/dependency.deb"
            refresh_calls=$((refresh_calls + 1))
            record_stage refresh
            case "$mode" in
              noble-download-fallback) SECONDS=$((SECONDS + 65)) ;;
              noble-budget-exhausted) SECONDS=$((SECONDS + 75)) ;;
            esac
            [[ " $* " == *" Acquire::Languages=none "* ]] || return 98
            [[ " $* " != *" -qq "* ]] || return 99
            if [[ $mode == refresh && " $* " == *" --error-on=any "* ]]; then
              return 100
            fi
            if [[ $mode == noble-fallback && $refresh_calls -eq 1 ]]; then
              return 124
            fi
            if [[ $mode == noble-refresh-fail ]]; then
              return 124
            fi
            ;;
          *" --download-only "*)
            record_stage download
            if [[ $mode == download ]]; then return 124; fi
            if [[ $mode == noble-download-fail ]]; then return 100; fi
            if [[ $mode == noble-download-fallback ]] &&
              ! grep -Fq azure.archive.ubuntu.com "$REA_APT_SOURCES_ROOT/sources.list.d/ubuntu.sources"; then
              printf "verified package" > "$archives/dependency.deb" || return 96
              SECONDS=$((SECONDS + 100))
              return 100
            fi
            if [[ $mode == noble-download-fallback && ! -f "$archives/dependency.deb" ]]; then
              return 96
            fi
            if [[ $mode == noble-budget-exhausted ]]; then
              SECONDS=$((SECONDS + 180))
              return 100
            fi
            ;;
          *" --no-download "*)
            if [[ $mode == noble-download-fallback && ! -f "$archives/dependency.deb" ]]; then
              return 96
            fi
            record_stage install
            ;;
          *) record_stage unexpected-install ;;
        esac
      }
    `;
    const outcome = await executeWorkflowFixture("bash", [
      "-e",
      "-c",
      mock + provision,
      "fixture",
      mode,
      osRelease,
      aptRoot,
      defaultArchive,
      privateArchiveParent,
    ])
      .then(({ stdout }) => ({ code: 0, stdout }))
      .catch((cause: unknown) =>
        z.object({ code: z.number(), stdout: z.string() }).parse(cause),
      );
    expect(outcome.code).toBe(code);
    expect(await readdir(privateArchiveParent)).toEqual([]);
    const lines = outcome.stdout.trim().split("\n");
    expect(lines.filter((line) => !line.startsWith("::error::"))).toEqual(
      expected,
    );
    if (distro === "noble") {
      const rewritten = await readFile(ubuntuSources, "utf8");
      expect(rewritten).toContain(
        "URIs: http://azure.archive.ubuntu.com/ubuntu/",
      );
      expect(rewritten).not.toContain("http://archive.ubuntu.com/ubuntu/");
      expect(rewritten).not.toContain("http://security.ubuntu.com/ubuntu/");
    }
    if (code !== 0)
      expect(lines.at(-1)).toContain(
        mode === "refresh" || mode === "noble-refresh-fail"
          ? "index refresh failed"
          : "package download failed",
      );
  },
);

it("uses bounded APT provisioning before verifying packet captures", async () => {
  const job = (await workflow("real-packet-capture.yml")).jobs.tshark;
  const steps = z
    .array(
      z.object({
        uses: z.string().optional(),
        run: z.string().optional(),
        with: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .parse(job?.steps);
  const archive = steps.findIndex(
    (step) => step.uses === "./.github/actions/ubuntu-archive",
  );
  expect(archive).toBeGreaterThanOrEqual(0);
  const provision = steps.findIndex(
    (step) => step.uses === "./.github/actions/host-apt-packages",
  );
  expect(provision).toBeGreaterThan(archive);
  const packages = z.string().parse(steps[provision]?.with?.packages);
  expect(packages.trim().split(/\s+/u)).toEqual(
    expect.arrayContaining(["tshark", "util-linux", "python3"]),
  );
  const focused = steps.findIndex(({ run }) =>
    run?.includes("require-provider-tests.mjs packet"),
  );
  const verifier = steps.findIndex(({ run }) =>
    run?.includes("node scripts/verify-packet-capture.mjs"),
  );
  expect(focused).toBeGreaterThan(provision);
  expect(verifier).toBeGreaterThan(focused);
});

it("keeps every SQLite runtime selector inside the published package engine range", async () => {
  const { engines } = z
    .object({ engines: z.object({ node: z.string() }) })
    .parse(JSON.parse(await readRepoFile("../../../package.json")));
  const { strategy } = z
    .object({
      "runs-on": z.literal("${{ matrix.runner }}"),
      strategy: z.object({
        matrix: z.object({
          include: z.array(z.object({ node: z.string(), runner: z.string() })),
        }),
      }),
    })
    .parse((await workflow("sqlite-runtime.yml")).jobs.sqlite);
  const matrix = strategy.matrix.include;
  const pinned = (await readRepoFile("../../../.nvmrc")).trim();
  expect(matrix.filter(({ runner }) => runner === "ubuntu-latest")).toEqual([
    { node: pinned, runner: "ubuntu-latest" },
  ]);
  const rolling = matrix.filter(({ node }) => node !== pinned);
  expect(rolling).toHaveLength(3);
  for (const { runner } of rolling) expect(runner).toBe("ubuntu-24.04-arm");
  const selectors = matrix.map(({ node }) => node);
  expect(
    new Set(selectors.map((selector) => minVersion(selector)?.major)),
  ).toEqual(new Set([22, 24, 26]));
  for (const selector of selectors)
    expect(subset(selector, engines.node), selector).toBe(true);
});

it("delivers the built distribution to both shard jobs and SQLite while keeping release files loose", async () => {
  const { jobs } = await workflow();
  const build = stepsSchema.element
    .passthrough()
    .array()
    .parse(jobs.build?.steps);
  const uploads = build.filter(
    (step) => step.with?.name === "rea-test-runtime",
  );
  expect(uploads).toHaveLength(1);
  const upload = uploads[0]!;
  expect(upload.uses).toMatch(/^actions\/upload-artifact@/u);
  const prepareData = build.find((step) =>
    step.run?.includes("scripts/ci/prepare-fast-test-data.mjs"),
  );
  const built = stepsSchema
    .parse(jobs["test-shard"]?.steps)
    .find((step) => step.run?.includes("test-group.mjs fast-built"));
  const preparesData = (code: string, tier: string, mode: string) =>
    stepConditionValue(prepareData?.if, {
      needs: { changes: { outputs: { code, tier, test_mode: mode } } },
    });
  expect(preparesData("true", "fast", "full")).toBe(true);
  expect(preparesData("false", "fast", "full")).toBe(false);
  expect(preparesData("true", "fast", "selected")).toBe(false);
  expect(preparesData("true", "full", "full")).toBe(false);
  expect(built?.env?.REA_CI_FAST_TEST_DATA).toBe("1");
  expect(z.string().parse(upload.with?.path).split("\n")).toContain(
    ".cache/ci-fast-test-data.json.zst",
  );
  const pack = build[build.indexOf(upload) - 1]!;
  expect(pack.id).toBe("runtime");
  expect(pack.if).toBe(upload.if);
  expect(pack.env?.RELEASE_SOURCE).toBe("${{ inputs.source_sha }}");
  expect(z.string().parse(upload.with?.path).split("\n")).toContain(
    "${{ steps.runtime.outputs.path }}",
  );
  expect(upload.with?.["compression-level"]).toBe(
    "${{ steps.runtime.outputs.zip_level || '6' }}",
  );
  expect(jobs.build?.outputs).toMatchObject({
    packed_runtime: "${{ steps.runtime.outputs.path == 'rea-test-dist.tar' }}",
  });
  expect(jobs["sqlite-runtime"]?.with).toMatchObject({
    packed_runtime: "${{ needs.build.outputs.packed_runtime == 'true' }}",
  });
  const sqlite = (await workflow("sqlite-runtime.yml")).jobs.sqlite;
  const restore = [jobs["test-shard"], jobs["test-shard-broad"], sqlite].map(
    (job) => {
      const steps = stepsSchema.parse(job?.steps);
      const downloads = steps.filter((step) =>
        step.uses?.startsWith("actions/download-artifact@"),
      );
      expect(downloads).toHaveLength(1);
      const download = downloads[0]!;
      expect(download.with).toEqual({ name: "rea-test-runtime", path: "." });
      const unpack = steps[steps.indexOf(download) + 1]!;
      expect(unpack.if).toBe(
        job === sqlite
          ? "inputs.packed_runtime"
          : "needs.build.outputs.packed_runtime == 'true'",
      );
      return z.string().parse(unpack.run);
    },
  );
  expect(new Set(restore).size).toBe(1);
  const root = await createTestTempDirectory("rea-ci-dist-");
  const prepare = async (source: string, setup = "") => {
    const output = join(root, source || "ci");
    await writeFile(output, "");
    await executeWorkflowFixture(
      "bash",
      ["-ec", setup + z.string().parse(pack.run)],
      {
        cwd: root,
        env: workflowFixtureEnvironment({
          RELEASE_SOURCE: source,
          GITHUB_OUTPUT: output,
        }),
      },
    );
    return (await readFile(output, "utf8")).trim();
  };
  const run = () =>
    executeWorkflowFixture("bash", ["-ec", restore[0]!], { cwd: root });
  await expect(run()).rejects.toMatchObject({ code: expect.any(Number) });
  await mkdir(join(root, "dist", "nested"), { recursive: true });
  const file = join("dist", "nested", "built file.js");
  await writeFile(join(root, file), "export default 42;");
  expect(await prepare("release")).toBe("path=dist/");
  expect(await readdir(root)).not.toContain("rea-test-dist.tar");
  const isolated = `
    PATH=/dev/null
    tar() {
      if [[ $1 == '--use-compress-program=zstd -3 -T4 --long=26 --zstd=ldmHashLog=22,ldmMinMatch=24' ]]; then zstd
      else [[ $1 == -cf ]]; fi
    }
  `;
  expect(await prepare("", isolated)).toBe("path=rea-test-dist.tar");
  const withZstd = (status: number) =>
    prepare("", isolated + `zstd() { return ${status}; }\n`);
  await expect(withZstd(42)).rejects.toMatchObject({ code: 42 });
  expect(await readFile(join(root, "ci"), "utf8")).toBe("");
  const compressed = "zip_level=1\npath=rea-test-dist.tar";
  expect(await withZstd(0)).toBe(compressed);
  const { stdout: zstd } = await executeWorkflowFixture("bash", [
    "-c",
    "command -v zstd || true",
  ]);
  expect(await prepare("")).toBe(zstd ? compressed : "path=rea-test-dist.tar");
  if (zstd) {
    const archive = await readFile(join(root, "rea-test-dist.tar"));
    expect(archive.subarray(0, 4).toString("hex")).toBe("28b52ffd");
  }
  await rm(join(root, "dist"), { recursive: true });
  await run();
  expect(await readFile(join(root, file), "utf8")).toBe("export default 42;");
  expect(await readdir(root)).not.toContain("rea-test-dist.tar");
});

it("requires each named SQLite compatibility test while retaining both directory suites", async () => {
  const { scripts } = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(JSON.parse(await readRepoFile("../../../package.json")));
  const commands = z
    .string()
    .parse(scripts["test:sqlite:run"])
    .split("&&")
    .map((command) => command.trim().split(/\s+/u));
  const exact = commands.find(
    (command) =>
      command[0] === "node" &&
      command[1] === "scripts/run-exact-tests.mjs" &&
      command[2] === "run",
  );
  expect(exact).toEqual(
    expect.arrayContaining([
      "tests/acceptance/sqliteDatabaseCli.test.ts",
      "tests/boundary/mcp/serverLifecycleMcp.test.ts",
    ]),
  );
  const directories = commands.find(
    (command) => command[0] === "vitest" && command[1] === "run",
  );
  expect(directories).toEqual(
    expect.arrayContaining([
      "src/application/sqlite/",
      "tests/boundary/sqlite/",
    ]),
  );
  const steps = stepsSchema.parse(
    (await workflow("sqlite-runtime.yml")).jobs.sqlite?.steps,
  );
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  )?.with;
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const suites = directories?.slice(2) ?? [];
  const inputs = [
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    ".npmrc",
    ".github/actions/npm-cache/action.yml",
    ...(await trackedWorkflowFiles("patches")),
    "scripts/prepare.mjs",
    "scripts/rea.mjs",
    "scripts/lib/cli-process-environment.mjs",
    "scripts/lib/release-proposal.mjs",
    "scripts/run-exact-tests.mjs",
    "scripts/lib/test-projects.mjs",
    "vitest.config.ts",
    "src/main.ts",
    "tests/ciTestSequencer.ts",
    "tests/processOwnershipRunner.ts",
    "tests/fixtures/temporaryDirectory.ts",
    "tests/fixtures/providerProcess.ts",
    "tests/fixtures/providerProcess.mjs",
    ...(await trackedWorkflowFiles("tests/fixtures/sqlite")),
    "tests/support/testDeadlines.ts",
    ...(exact?.slice(3) ?? []),
    ...suites.flatMap((dir) => [
      `${dir}example.test.ts`,
      `${dir}nested/example.test.ts`,
    ]),
  ];
  const root = await createTestTempDirectory("rea-sqlite-checkout-");
  const selected = await sparseCheckoutFiles(root, rules, [
    ...inputs,
    ...unusedVerificationInputs,
    "scripts/ci/plan.mjs",
    "scripts/generate-completion-ledger.mjs",
    "scripts/verify/managed/manifest.mjs",
    "src/domain/desktop/zipArchive.fixture.ts",
    "src/application/unrelated.test.ts",
    "src/domain/jsonValue.test.ts",
    "src/sqlite/SqliteDatabaseFailures.test.ts",
    "tests/acceptance/unrelated.test.ts",
    "tests/boundary/mcp/unrelated.test.ts",
    "docs/releases/notes.json",
    "website/worker.mjs",
  ]);
  expect(selected).toEqual(inputs.toSorted());
  const sqlite = steps.find((step) =>
    step.run?.includes("npm run test:sqlite:run"),
  );
  expect(sqlite?.env?.NODE_COMPILE_CACHE).toBe(
    "${{ runner.temp }}/sqlite-bytecode",
  );
  expect(sqlite?.run?.trim().split("\n")).toEqual([
    "npm run --ignore-scripts --if-present pretest:sqlite",
    "npm run test:sqlite:run",
    "npm run --ignore-scripts --if-present posttest:sqlite",
  ]);
});

it("keeps documentation inputs and every numeric limit witness in the docs checkout", async () => {
  const { jobs } = await workflow();
  const checkout = stepsSchema
    .parse(jobs.docs?.steps)
    .find((step) => step.uses?.startsWith("actions/checkout@"))?.with;
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  const manual = await workflow("pages.yml");
  const steps = stepsSchema.parse(manual.jobs.build?.steps);
  expect(
    steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with,
  ).toEqual(checkout);
  expect(steps.some((step) => step.run === "npm run verify:docs:routes")).toBe(
    true,
  );
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const provenance = NUMERIC_LIMIT_REGISTRY.flatMap(
    (entry: NumericLimitRegistryEntry) => {
      if (!entry.provenance) return [];
      const { source, witness, generator, generatorWitness } = entry.provenance;
      return [source, witness, generator, generatorWitness].filter(
        (path) => path !== undefined,
      );
    },
  );
  const scripts = await scriptImportClosure([
    "scripts/ci/portable-build-cache.mjs",
    "scripts/verify/rea-numeric-limits.mjs",
    "scripts/verify-documentation-routes.mjs",
    "tests/processOwnershipRunner.ts",
  ]);
  const inputs = [
    ...new Set([...provenance, ...scripts]),
    ".nvmrc",
    ".github/actions/npm-cache/action.yml",
    ".github/actions/portable-build-cache/action.yml",
    "package.json",
    "package-lock.json",
    "scripts/check-doc-facts.mjs",
    "scripts/fixtures/apple/macos-bundle.mjs",
    "scripts/fixtures/managed/pe.mjs",
    "scripts/lib/docs-facts.mjs",
    "scripts/verify/apple/dispatch.mjs",
    "scripts/verify/managed/conformance.mjs",
    "src/contracts/example.test.ts",
    "src/contracts/advertisedSchemaValidator.fixture.ts",
    "tests/ciTestSequencer.ts",
    "tests/conformance/readmeConsistency.test.ts",
    "tests/fixtures/temporaryDirectory.ts",
    "tests/support/process/processFixture.ts",
    "tests/support/analysis-efficiency/mcp-integer-report.mjs",
    "docs/.vitepress/config.ts",
    "docs/assets/readme/hero.jpg",
    "docs/releases/notes.md",
    "docs/verification/analysis-efficiency/mcp-integer-allocation.json",
    "website/locales/languages.json",
    "website/public/index.html",
    "website/public/contributors/avatars.png",
  ];
  const root = await createTestTempDirectory("rea-docs-checkout-");
  const selected = await sparseCheckoutFiles(root, rules, [
    ...inputs,
    ...unusedVerificationInputs,
    "scripts/ci/plan.mjs",
    "scripts/lint/new-comments.mjs",
    "scripts/verify/clients/workspace.mjs",
    "scripts/verify-jvm.mjs",
    "src/domain/binaryTarget.fixture.ts",
    "tests/fixtures/asarHeader.ts",
    "docs/releases/7.1.0.contributions.json",
    "src/application/unrelated.test.ts",
    "tests/boundary/unrelated.test.ts",
    "website/artwork/rea-social-preview.png",
    "website/locales/fr/messages.po",
    "website/locales/messages.pot",
    "website/public/assets/showcase-tabs/aegis.jpg",
    "website/public/assets/hero/paper-boat.mp4",
  ]);
  expect(selected).toEqual(inputs.toSorted());
});

it.each([
  {
    tier: "fast",
    arch: "ARM64",
    shard: "1/10",
    command: "test-group.mjs fast-built",
  },
  { tier: "full", arch: "X64", shard: "1/12", command: "test:ci:shard:run" },
])(
  "runs only the assigned tests in a $tier checkout with extra inputs",
  async ({ tier, arch, shard, command }) => {
    const { jobs } = await workflow();
    const build = stepsSchema.parse(jobs.build?.steps);
    const plan = build.find(
      (step) =>
        step.run === 'node scripts/ci/plan-test-shards.mjs >> "$GITHUB_OUTPUT"',
    );
    expect(plan?.env?.CI_TIMING_TIER).toBe("${{ needs.changes.outputs.tier }}");
    const plansTests = (mode: string, history: string[]) =>
      stepConditionValue(plan?.if, {
        needs: { changes: { outputs: { tier, test_mode: mode } } },
        steps: { history: { outputs: { "run-ids": JSON.stringify(history) } } },
        fromJSON: JSON.parse,
      });
    expect(plansTests("full", ["42"])).toBe(true);
    expect(plansTests("full", [])).toBe(false);
    expect(plansTests("selected", ["42"])).toBe(false);
    expect(plan?.env?.REA_CI_TEST_HISTORY_DIRECTORY).toBe(
      ".cache/ci-test-samples",
    );
    expect(jobs.build?.outputs).toMatchObject({
      test_shard_inputs: "${{ steps.shards.outputs.inputs }}",
    });
    const files = [
      "tests/boundary/filesystem/ciChangeScope.test.ts",
      "tests/acceptance/example.test.ts",
    ];
    const support = "tests/boundary/extra.test.ts";
    const unrelated = "tests/acceptance/unrelated.test.ts";
    const plans = JSON.stringify({
      [shard]: { files: files.join("\n"), inputs: support },
    });
    const steps = stepsSchema.parse(jobs["test-shard"]?.steps);
    const checkout = steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    const run = steps.find((step) => step.run?.includes(command));
    const selection = z.string().parse(checkout?.env?.SHARD_TESTS);
    expect(run?.env?.REA_CI_SHARD_TESTS).toBe(selection);
    const context = (architecture: string, output = plans) => ({
      github: { job: "test-shard" },
      runner: { arch: architecture },
      matrix: { shard },
      fromJSON: JSON.parse,
      needs: {
        build: { outputs: { test_shard_inputs: output } },
        changes: { outputs: { test_shard_job: "test-shard", tier } },
      },
    });
    if (tier === "fast")
      expect(conditionValue(selection, context("X64"))).toBe("");
    expect(conditionValue(selection, context(arch, ""))).toBe("");
    const runner = context(arch);
    const env = {
      SHARD_TESTS: conditionValue(selection, runner),
      SHARD_INPUTS: conditionValue(checkout?.env?.SHARD_INPUTS, runner),
    };
    expect(env.SHARD_TESTS).toBe(files.join("\n"));
    const rules = workflowCheckoutRules(
      z.string().parse(checkout?.with?.["sparse-checkout"]),
      { ...runner, env },
    );
    const root = await createTestTempDirectory("rea-timed-shard-");
    expect(
      await sparseCheckoutFiles(root, rules, [...files, support, unrelated]),
    ).toEqual([...files, support].toSorted());
  },
);

const appleTests = [
  "tests/acceptance/inesContainer.test.ts",
  "src/application/Doctor.test.ts",
] as const;
const siteRuntimeInputs = [
  "website/worker.mjs",
  "website/wrangler.toml",
  "website/public/assets/main.js",
  "website/public/assets/theme.js",
  "website/public/assets/licenses/dinosaur.txt",
  "website/public/examples/notes-electron/renderer.js",
];
const portableInputs = [
  "docs/apk-signature.md",
  "docs/ci-analysis.md",
  "docs/guides/runtime/process-capture.md",
  "docs/guides/web/browser-scenario-contract.md",
  ...siteRuntimeInputs,
];
const siteInputs = [
  "docs/agent-environments.md",
  "scripts/website.py",
  "scripts/test-website-files.py",
  "docs/guides/native/native-investigation.md",
  "website/public/index.html",
  "website/public/contributors/index.html",
];
const nativeCheckoutInputs = [
  ...portableInputs,
  "tests/conformance/native/keyed-archive.swift",
  "tests/fixtures/golden/keyed-archive/graph.json",
  "scripts/verify/apple/keyed-archive.mjs",
  "scripts/verify-windows-package.mjs",
  "scripts/package-portable-windows.mjs",
  "native/windows/src/addon.cc",
  "src/main.ts",
];

it("checks out the Apple test files assigned to each macOS job", async () => {
  const { jobs } = await workflow();
  const job = jobs["apple-artifacts"];
  const checkout = stepsSchema
    .parse(job?.steps)
    .find((step) => step.uses?.startsWith("actions/checkout@"));
  const rules = z.string().parse(checkout?.with?.["sparse-checkout"]);
  const settings = z.record(z.string(), z.string()).parse(job?.env);
  const phases = {
    apple_compiler_checkout: JSON.stringify("/" + appleTests[0]),
    apple_packaged_checkout: JSON.stringify("/" + appleTests[1]),
  };
  const selection = (
    suite: string,
    suites: string[],
    outputs = phases,
    shards = "",
  ) => {
    const context = {
      github: { job: "apple-artifacts" },
      matrix: { suite },
      needs: {
        build: { outputs },
        changes: {
          outputs: {
            apple_suites: JSON.stringify(suites),
            test_shard_job: "test-shard",
            test_shard_checkout: shards,
          },
        },
      },
      contains: (rows: string[], name: string) => rows.includes(name),
      fromJSON: JSON.parse,
    };
    const env = Object.fromEntries(
      Object.entries(settings).map(([key, expression]) => [
        key,
        conditionValue(expression, context),
      ]),
    );
    return workflowCheckoutRules(rules, { ...context, env });
  };
  const both = ["tests", "formats"];
  const combined = selection("tests", ["tests"]);
  const selected = JSON.stringify(
    ["!/**/*.test.ts", ...appleTests.map((path) => "/" + path)].join("\n"),
  );
  const empty = { apple_compiler_checkout: "", apple_packaged_checkout: "" };
  expect(selection("selected", ["selected"], empty, selected)).toBe(combined);
  const all = selection("selected", ["selected"], empty);
  expect(
    selection("formats", both, { ...phases, apple_compiler_checkout: "" }),
  ).toBe(all);
  expect(
    selection("tests", both, { ...phases, apple_packaged_checkout: "" }),
  ).toBe(all);
  for (const [patterns, files] of [
    [selection("formats", both), [appleTests[0]]],
    [selection("tests", both), [appleTests[1]]],
    [combined, appleTests],
    [all, [...appleTests, "tests/boundary/filesystem/unrelated.test.ts"]],
  ] as const) {
    const root = await createTestTempDirectory("rea-apple-checkout-");
    const actual = await sparseCheckoutFiles(root, patterns, [
      ...nativeCheckoutInputs,
      toolSummary,
      ...siteInputs,
      ...appleTests,
      "tests/boundary/filesystem/unrelated.test.ts",
    ]);
    expect(actual).toEqual([...nativeCheckoutInputs, ...files].toSorted());
  }
});

it("keeps formatter, build and provider inputs for each test group", async () => {
  const { jobs } = await workflow();
  const checkout = (job: string, suite = "") => {
    const active = stepsSchema
      .parse(jobs[job]?.steps)
      .filter(
        (step) =>
          step.uses?.startsWith("actions/checkout@") &&
          (!step.if || stepConditionValue(step.if, { matrix: { suite } })),
      );
    expect(active).toHaveLength(1);
    return active[0]?.with;
  };
  const source = checkout("test-source");
  for (const job of [
    "test-shard",
    "test-shard-broad",
    "test-shard-source",
    "apple-artifacts",
  ])
    expect(checkout(job)).toEqual(source);
  for (const suite of ["capabilities", "portable", "package"])
    expect(checkout("windows-curated", suite)).toEqual(source);
  const deep = checkout("static-deep");
  expect(checkout("static")).toEqual({
    ...deep,
    "fetch-depth": expect.any(String),
  });
  const build = checkout("build");
  expect(checkout("windows-curated", "typecheck")).toEqual(build);
  for (const profile of [source, build, deep])
    expect(profile?.["sparse-checkout-cone-mode"]).toBe(false);
  const output = join(await createTestTempDirectory("rea-shard-plan-"), "plan");
  await executeWorkflowFixture(process.execPath, ["scripts/ci/plan.mjs"], {
    env: workflowFixtureEnvironment({
      GITHUB_EVENT_NAME: "schedule",
      CI_SCHEDULE_FAST: "true",
      BASE_SHA: "",
      GITHUB_OUTPUT: output,
    }),
  });
  const plan = await readFile(output, "utf8");
  const shardRules = z
    .string()
    .min(1)
    .parse(plan.match(/^test_shard_checkout=(.+)$/mu)?.[1]);
  const x64Rules = z
    .string()
    .min(1)
    .parse(plan.match(/^test_x64_checkout=(.+)$/mu)?.[1]);
  const sourceRules = z
    .string()
    .min(1)
    .parse(plan.match(/^test_source_checkout=(.+)$/mu)?.[1]);
  const windowsRules = z
    .string()
    .min(1)
    .parse(plan.match(/^test_windows_checkout=(.+)$/mu)?.[1]);
  const windowsPackageRules = z
    .string()
    .min(1)
    .parse(plan.match(/^test_windows_package_checkout=(.+)$/mu)?.[1]);
  expect(jobs.changes?.outputs).toMatchObject({
    test_shard_checkout: "${{ steps.plan.outputs.test_shard_checkout }}",
    test_source_checkout: "${{ steps.plan.outputs.test_source_checkout }}",
    test_x64_checkout: "${{ steps.plan.outputs.test_x64_checkout }}",
    test_windows_checkout: "${{ steps.plan.outputs.test_windows_checkout }}",
    test_windows_package_checkout:
      "${{ steps.plan.outputs.test_windows_package_checkout }}",
  });
  const selection = (
    job: string,
    {
      shards = shardRules,
      arch = "ARM64",
      patterns = "",
      sources = sourceRules,
      windows = windowsRules,
      windowsPackage = windowsPackageRules,
      suite = "",
    } = {},
  ) => {
    const context = {
      github: { job },
      env: { NATIVE_SUITE: suite },
      runner: { arch },
      fromJSON: JSON.parse,
      needs: {
        changes: {
          outputs: {
            test_shard_checkout: shards,
            test_source_checkout: sources,
            test_x64_checkout: patterns,
            test_windows_checkout: windows,
            test_windows_package_checkout: windowsPackage,
            test_shard_job: job.startsWith("test-shard") ? job : "test-shard",
          },
        },
      },
    };
    return workflowCheckoutRules(
      z.string().parse(checkout(job, suite)?.["sparse-checkout"]),
      context,
    );
  };
  const all = selection("test-shard", { shards: "" });
  const built = selection("test-shard");
  const x64Inputs = { arch: "X64", patterns: x64Rules };
  const x64 = selection("test-shard", x64Inputs);
  expect(selection("apple-artifacts", x64Inputs)).toBe(all);
  expect(selection("test-shard", { shards: "", arch: "X64" })).toBe(all);
  expect(selection("test-shard", { arch: "X64" })).toBe(built);
  expect(selection("test-shard-broad", { patterns: x64Rules })).toBe(built);
  expect(selection("test-shard-broad", x64Inputs)).toBe(x64);
  expect(selection("test-shard-source", { shards: sourceRules })).toBe(
    selection("test-shard", { shards: sourceRules }),
  );
  const sourceOnly = selection("test-source");
  expect(selection("test-source", { sources: "" })).toBe(all);
  const allocationReport =
    "docs/verification/analysis-efficiency/mcp-integer-allocation.json";
  const sourcePublications = [
    "CHANGELOG.md",
    "assets/rea-plugin.png",
    ".cursor-plugin/plugin.json",
    allocationReport,
  ];
  const sharedDocs = [
    "docs/readme/README_zh.md",
    "docs/getting-started/installation.md",
    "docs/getting-started/portable-windows.md",
    "docs/providers/raw-binary.md",
    "docs/reference/mcp-contracts.md",
  ];
  const development = "docs/development/testing.md";
  const notices = "licenses/npm-dependencies.txt";
  const noticeInputs = [
    notices,
    "licenses/upstream-sources.json",
    "licenses/README.md",
  ];
  const sourceInputs = [
    ...sourcePublications,
    ...sharedDocs,
    ...portableInputs,
    "src/application/Update.test.ts",
    "tests/evaluation/providerLifecycleCoverage.test.ts",
    "tests/conformance/providerCapabilityConformance.test.ts",
    "tests/composition/example.test.ts",
    "tests/boundary/support.ts",
    "tests/boundary/mcp/adbDeviceProperties.test.ts",
    "tests/boundary/providers/adb/adbServerLifetime.test.ts",
    "tests/conformance/providerCapabilityCases.ts",
    "tests/support/providerLifecycleCoverage.ts",
  ];
  expect(
    await sparseCheckoutFiles(
      await createTestTempDirectory("rea-source-checkout-"),
      sourceOnly,
      [
        ...sourceInputs,
        ...noticeInputs,
        development,
        toolSummary,
        ...siteInputs,
        "tests/acceptance/unrelated.test.ts",
        "tests/boundary/filesystem/unrelated.test.ts",
        "tests/conformance/providers/hopper/realHopperSearch.test.ts",
        "tests/process-global/unrelated.test.ts",
      ],
    ),
  ).toEqual(sourceInputs.toSorted());
  for (const job of ["apple-artifacts", "windows-curated"])
    expect(jobs[job]?.env).toMatchObject({
      NATIVE_SUITE: "${{ matrix.suite }}",
    });
  const portable = selection("windows-curated", { suite: "portable" });
  const typecheck = selection("windows-curated", { suite: "typecheck" });
  const buildRules = selection("build");
  const windows = selection("windows-curated", { suite: "capabilities" });
  const packaged = selection("windows-curated", { suite: "package" });
  expect(
    selection("windows-curated", { suite: "capabilities", windows: "" }),
  ).toBe(all);
  expect(
    selection("windows-curated", { suite: "package", windowsPackage: "" }),
  ).toBe(all);
  const steps = stepsSchema.parse(jobs["windows-curated"]?.steps);
  const windowsTests = workflowTestPaths(steps);
  const nodeTests = workflowTestPaths(
    steps.filter((step) => step.if === "matrix.suite == 'package'"),
  );
  expect(nodeTests.length).toBeGreaterThan(0);
  const shipped = [
    "assets/rea-plugin.png",
    ".cursor-plugin/plugin.json",
    "licenses/npm-runtime-notices.txt",
    "scripts/lib/portable-launcher.ps1",
    "docs/getting-started/portable-windows.md",
  ];
  const support = [
    "tests/ciTestSequencer.ts",
    "tests/support/testDeadlines.ts",
    "tests/fixtures/temporaryDirectory.ts",
    "tests/fixtures/asarHeader.ts",
  ];
  const windowsInputs = [
    ...nativeCheckoutInputs.filter(
      (path) =>
        !path.startsWith("tests/") &&
        !path.startsWith("docs/") &&
        !path.startsWith("scripts/verify/"),
    ),
    ...shipped,
  ];
  const capabilityInputs = [
    ...nativeCheckoutInputs,
    ...shipped,
    ...support,
    "CHANGELOG.md",
    "scripts/ci/plan.mjs",
    "src/domain/desktop/zipArchive.fixture.ts",
  ];
  for (const [paths, expected] of [
    [portable, windowsInputs],
    [packaged, [...windowsInputs, ...support, ...nodeTests]],
    [windows, [...capabilityInputs, ...windowsTests]],
  ] as const) {
    const root = await createTestTempDirectory("rea-native-checkout-");
    const selected = await sparseCheckoutFiles(root, paths, [
      ...capabilityInputs,
      toolSummary,
      ...siteInputs,
      ...appleTests,
      ...windowsTests,
      "tests/boundary/filesystem/unrelated.test.ts",
      "tests/boundary/process/unrelated.test.ts",
      "tests/boundary/mcp/unrelated.test.ts",
    ]);
    expect(selected).toEqual(expected.toSorted());
  }
  const sourceTests = [
    "src/domain/example.test.ts",
    "src/application/other.test.ts",
    "src/application/Setup.test.ts",
    "src/contracts/unrelated.test.ts",
    "tests/composition/unrelated.test.ts",
    "tests/evaluation/ciTestSelection.test.ts",
  ];
  const inputs = [
    ".github/actions/npm-cache/action.yml",
    "package-lock.json",
    ...(await trackedWorkflowFiles("patches")),
    "scripts/ci/test-group.mjs",
    "scripts/ci/darwin-gated-tests.mjs",
    "scripts/verify-test-discovery.mjs",
    "scripts/verify-advertised-schemas.mjs",
    "scripts/verify/advertised-schemas/requirements.txt",
    "knip.json",
    "knip.production.json",
    ...LINUX_X64_BUILT_TEST_FILES,
    "tests/boundary/support.ts",
    "src/domain/support.ts",
    "tests/fixtures/worker.mjs",
    "tests/conformance/native/helper.mts",
    "tests/support/example.jsx",
    "tests/support/package.json",
    "tests/fixtures/data.json",
    "docs/.vitepress/config.ts",
    "docs/.vitepress/documentation.ts",
    "README.md",
  ];
  const siteChecks = [
    "website/fragment-links.test.mjs",
    "website/templates/contributors.html.tmpl",
  ];
  const sharedSiteInputs = [
    "docs/assets/rea-showcases.svg",
    "website/README.md",
    "website/locales/languages.json",
  ];
  const runtimeFixtures = [
    "tests/fixtures/images/example.jpg",
    "tests/fixtures/openapi/example.txt",
    "tests/conformance/android/Example.java",
    "tests/support/example.py",
  ];
  const publicationInputs = [
    ...runtimeFixtures,
    ...portableInputs,
    "assets/README.md",
    "docs/releases/notes.md",
    ...sharedSiteInputs,
  ];
  const otherTests = [
    "src/application/Update.test.ts",
    "src/contracts/sessionPathInputs.test.ts",
    "src/ghidra/GhidraInstallation.test.ts",
    "src/process/ExecFileOutput.test.ts",
    "src/process/capture/FilesystemSnapshot.test.ts",
    "src/windows/WindowsNativeLoader.test.ts",
    "tests/acceptance/example.test.ts",
    "tests/boundary/example.test.ts",
    "tests/composition/reverseEngineering.test.ts",
    "tests/conformance/providers/hopper/realHopperSearch.test.ts",
    "tests/evaluation/package/nativeAotDiagnostics.test.ts",
    "tests/process-global/example.test.ts",
  ];
  const contributions = "docs/releases/7.1.0.contributions.json";
  const published = [
    "docs/assets/readme/hero.jpg",
    "docs/assets/rea-hopper-analysis.png",
    contributions,
    "website/artwork/rea-social-preview.png",
    "website/locales/fr/messages.po",
    "website/locales/messages.pot",
    "website/public/assets/showcase-tabs/aegis.jpg",
    "website/public/assets/hero/paper-boat.mp4",
    "website/public/contributors/avatars.png",
  ];
  const builtInputs = [
    ...publicationInputs,
    ...sharedDocs,
    development,
    ...noticeInputs,
    ...otherTests,
  ];
  const complete = [...builtInputs, ...sourcePublications, ...sourceTests];
  const staticInputs = [...siteInputs, ...siteChecks, toolSummary, ...complete];
  const formatter = z
    .object({ ignorePatterns: z.array(z.string()) })
    .parse(JSON.parse(await readRepoFile("../../../.oxfmtrc.json")));
  expect(formatter.ignorePatterns).toContain("CHANGELOG.md");
  const formatted = staticInputs.filter(
    (path) =>
      !["CHANGELOG.md", "assets/rea-plugin.png", notices].includes(path),
  );
  for (const [paths, suites] of [
    [selection("static", x64Inputs), [contributions, ...formatted]],
    [
      selection("static-deep", x64Inputs),
      [
        ...runtimeFixtures,
        ...siteRuntimeInputs,
        ...siteChecks,
        ...sharedSiteInputs,
        allocationReport,
        ...sourceTests,
        ...otherTests,
      ],
    ],
    [buildRules, [toolSummary, ...sourceTests, ...otherTests]],
    [typecheck, [...sourceTests, ...otherTests]],
    [all, complete],
    [built, builtInputs],
    [x64, publicationInputs],
  ] as const) {
    const root = await createTestTempDirectory("rea-portable-checkout-");
    const selected = await sparseCheckoutFiles(root, paths, [
      ...inputs,
      ...staticInputs,
      ...published,
    ]);
    expect(selected).toEqual([...inputs, ...suites].toSorted());
  }
});

it("exports every canonical scope with read authority for admission and keeps telemetry outside the gate", async () => {
  const { jobs } = await workflow();
  const CI_FLAGS = await scopeFlags();
  const outputs = z.record(z.string(), z.string()).parse(jobs.changes?.outputs);
  expect(jobs.changes?.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
  expect(jobs.build?.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
  for (const flag of CI_FLAGS)
    expect(outputs[flag]).toBe(`\${{ steps.plan.outputs.${flag} }}`);
  const steps = z
    .array(
      z.object({
        run: z.string().optional(),
        if: z.string().optional(),
      }),
    )
    .parse(jobs.required?.steps);
  const telemetry = steps.find((step) =>
    step.run?.includes("scripts/ci/job-timings.mjs"),
  );
  expect(telemetry).toBeUndefined();
  const timings = z
    .object({
      on: z.object({
        schedule: z.array(z.object({ cron: z.string() })),
        workflow_dispatch: z.unknown(),
        workflow_run: z.unknown().optional(),
      }),
      permissions: z.record(z.string(), z.string()),
      jobs: z.object({
        report: z.object({
          steps: z.array(
            z.object({
              uses: z.string().optional(),
              run: z.string().optional(),
              with: z.record(z.string(), z.unknown()).optional(),
              env: z.record(z.string(), z.unknown()).optional(),
            }),
          ),
        }),
      }),
    })
    .parse(await readWorkflow("ci-timings.yml"));
  expect(timings.on.workflow_run).toBeUndefined();
  expect(timings.on.schedule).toHaveLength(1);
  expect(timings.permissions).toEqual({
    contents: "read",
    actions: "read",
    "pull-requests": "read",
  });
  const checkout = timings.jobs.report.steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  expect(checkout?.with).toEqual({
    ref: "${{ github.event.repository.default_branch }}",
    "persist-credentials": false,
    "sparse-checkout": expect.any(String),
    "sparse-checkout-cone-mode": false,
  });
  const report = timings.jobs.report.steps.find((step) =>
    step.run?.includes("scripts/ci/job-timings-batch.mjs"),
  );
  expect(report?.env?.CI_REPOSITORY).toBe("${{ github.repository }}");
});

it.each([
  {
    filename: "ci.yml",
    job: "required",
    scripts: ["scripts/ci/required.mjs"],
    files: ["scripts/ci/install-required-node.sh"],
    excluded: "scripts/ci/plan.mjs",
  },
  {
    filename: "codeql.yml",
    job: "scope",
    scripts: ["scripts/ci/codeql-scope.mjs"],
    files: [
      "scripts/ci/check-pr-history.sh",
      "scripts/ci/install-required-node.sh",
    ],
    excluded: "scripts/ci/required.mjs",
  },
  {
    filename: "ci-timings.yml",
    job: "report",
    scripts: [
      "scripts/ci/pr-ci-health.mjs",
      "scripts/ci/job-timings-batch.mjs",
      "scripts/ci/failure-report.mjs",
    ],
    files: [".gitattributes", ".npmrc", "package.json", "package-lock.json"],
    excluded: "scripts/generate-nativeaot-fixtures.mjs",
  },
  {
    filename: "nativeaot-fixtures.yml",
    job: "windows-fixture",
    scripts: ["scripts/generate-nativeaot-fixtures.mjs"],
    files: [
      ".gitattributes",
      "package.json",
      "tests/fixtures/nativeaot/NativeAotFixture.csproj",
      "tests/fixtures/nativeaot/Program.cs",
    ],
    excluded: "scripts/ci/job-timings.mjs",
  },
])(
  "checks out the standalone scripts and their inputs for $filename",
  async ({ filename, job, scripts, files, excluded }) => {
    const { jobs } = await workflow(filename);
    const steps = stepsSchema.parse(jobs[job]?.steps);
    const checkout = steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )?.with;
    expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
    const rules = z.string().parse(checkout?.["sparse-checkout"]);
    const inputs = [
      ".nvmrc",
      ...files,
      ...(await scriptImportClosure(scripts)),
    ];
    const root = await createTestTempDirectory("rea-script-checkout-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...inputs,
      excluded,
      "scripts/prepare.mjs",
      "scripts/lib/fixture-download.mjs",
      "tests/fixtures/temporaryDirectory.ts",
      "README.md",
    ]);
    expect(selected).toEqual(inputs.toSorted());
  },
);

const requiredNeeds = async () => {
  const { jobs } = await workflow();
  return { jobs, needs: z.array(z.string()).parse(jobs.required?.needs) };
};

it("passes every lane result and only the required outputs to the gate", async () => {
  const { jobs, needs } = await requiredNeeds();
  expect(new Set(needs)).toEqual(
    new Set(Object.keys(jobs).filter((name) => name !== "required")),
  );
  const gate = stepsSchema
    .parse(jobs.required?.steps)
    .find((step) => step.run === "node scripts/ci/required.mjs");
  const template = z.string().parse(gate?.env?.CI_JOBS);
  const fields = {
    changes: [
      "tier",
      "test_mode",
      "test_shard_job",
      "confirm_apple_tests",
      "qualification_run_id",
      ...(await scopeFlags()),
    ],
    build: ["apple_test_gate", "windows_curated"],
    test: ["windows_test_files"],
  };
  const expected = Object.fromEntries(
    needs.map((job) => [job, { result: `needs.${job}.result` }]),
  );
  for (const [job, keys] of Object.entries(fields))
    Object.assign(expected[job]!, {
      outputs: Object.fromEntries(
        keys.map((key) => [key, `needs.${job}.outputs.${key}`]),
      ),
    });
  const bindings = template.replace(
    /\$\{\{ toJSON\((needs\.[\w.-]+)\) \}\}/gu,
    '"$1"',
  );
  expect(JSON.parse(bindings)).toEqual(expected);
});

it("runs architecture guards after installing their dependencies", async () => {
  const steps = z
    .array(
      z
        .object({
          run: z.string().optional(),
          uses: z.string().optional(),
          if: z.string().optional(),
        })
        .passthrough(),
    )
    .parse((await workflow()).jobs.static?.steps);
  const guard = steps.findIndex(
    (step) => step.run === "node scripts/verify/architecture-guards.mjs",
  );
  const setup = steps.findIndex((step) =>
    step.uses?.startsWith("actions/setup-node@"),
  );
  const install = steps.findIndex((step) => step.run === "npm ci");
  expect(setup).toBeGreaterThanOrEqual(0);
  expect(install).toBeGreaterThan(setup);
  expect(guard).toBeGreaterThan(install);
  expect(steps[guard]?.if).toBe(
    "needs.changes.outputs.code == 'true' || needs.changes.outputs.comment_merge != ''",
  );
  expect(steps[guard]?.["continue-on-error"]).toBeUndefined();
});

it("holds broad PR shards and native checks behind static validation", async () => {
  const { jobs } = await workflow();
  const earlyJobs = new Set([
    "changes",
    "static",
    "static-deep",
    "python",
    "build",
    "test-shard",
    "test-shard-source",
    "test-source",
    "test",
    "docs",
    "required",
  ]);
  for (const [name, job] of Object.entries(jobs)) {
    if (earlyJobs.has(name)) continue;
    expect(job.needs, `${name} must wait for static validation`).toContain(
      "static",
    );
    expect(job.if).not.toMatch(/always\(/u);
    if (typeof job.if === "string" && job.if.includes("cancelled(")) {
      for (const result of ["failure", "cancelled", "skipped"])
        expect(
          stepConditionValue(job.if, {
            cancelled: () => false,
            needs: { static: { result } },
          }),
          name,
        ).toBe(false);
    }
  }
  expect(jobs["test-shard"]?.needs).not.toContain("static");
  const source = jobs["test-shard-source"];
  expect(source?.needs).toBe("changes");
  expect(source?.strategy).toEqual(jobs["test-shard"]?.strategy);
  expect(
    stepsSchema
      .parse(source?.steps)
      .some((step) => step.uses?.startsWith("actions/download-artifact@")),
  ).toBe(false);
  const stepRuns = z.array(z.object({ run: z.string().optional() }));
  expect(jobs["static-deep"]?.needs).toBe("changes");
  const staticRuns = stepRuns.parse(jobs.static?.steps);
  const deepRuns = stepRuns.parse(jobs["static-deep"]?.steps);
  expect(staticRuns.some((step) => step.run === "npm run check:ci:fast")).toBe(
    true,
  );
  expect(
    staticRuns.some(
      (step) =>
        step.run?.startsWith("npm run check:ci:deep") ||
        step.run === "npm run test:python",
    ),
  ).toBe(false);
  expect(
    deepRuns.some((step) => step.run === "npm run check:ci:deep:job"),
  ).toBe(true);
  for (const [name, job] of Object.entries(jobs)) {
    if (
      name === "required" ||
      name === "static-deep" ||
      job.needs === undefined
    )
      continue;
    expect(job.needs, `${name} must not wait for deep static`).not.toContain(
      "static-deep",
    );
  }
});

const trustedRemoteCacheWrite =
  "${{ inputs.remote_cache_write == true || (github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && (github.event_name == 'push' || github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')) }}";

async function assertProviderCacheCallers(
  jobs: Awaited<ReturnType<typeof workflow>>["jobs"],
  consumers: readonly string[],
) {
  for (const name of consumers) {
    const caller = jobs[name];
    expect(caller?.needs).toContain("build");
    expect(caller?.secrets).toEqual({
      TURBO_TOKEN: "${{ secrets.TURBO_TOKEN }}",
    });
    expect(caller?.with).toEqual({
      build_cache_artifact: "rea-build-cache",
      remote_cache_write: trustedRemoteCacheWrite,
      ...(name === "evm"
        ? { windows_native_artifact: "windows-native-controls" }
        : {}),
    });
    const path = z.string().parse(caller?.uses);
    const called = z
      .object({
        on: z.object({
          workflow_call: z.object({
            inputs: z.record(z.string(), z.unknown()),
            secrets: z.object({
              TURBO_TOKEN: z.object({ required: z.literal(false) }),
            }),
          }),
          workflow_dispatch: z.unknown(),
        }),
        jobs: z.record(
          z.string(),
          z.object({
            steps: z.array(
              z.object({
                uses: z.string().optional(),
                with: z.record(z.string(), z.unknown()).optional(),
              }),
            ),
          }),
        ),
      })
      .parse(parse(await readRepoFile(`../../../${path}`)));
    expect(called.on.workflow_call.inputs.build_cache_artifact).toMatchObject({
      type: "string",
      default: "",
    });
    expect(called.on.workflow_call.inputs.remote_cache_write).toMatchObject({
      type: "boolean",
      required: false,
      default: false,
    });
    expect(Object.hasOwn(called.on, "workflow_dispatch")).toBe(true);
    for (const job of Object.values(called.jobs))
      expect(
        job.steps.find(
          (step) =>
            step.uses === "./.github/actions/portable-build-cache" ||
            step.uses === "./.github/actions/prepare-provider-verification",
        )?.with,
      ).toEqual({
        build_cache_artifact: "${{ inputs.build_cache_artifact }}",
      });
  }
  for (const name of [
    "sqlite-runtime",
    "nativeaot",
    "android_metadata",
    "website",
  ])
    expect(jobs[name]?.secrets, name).toBeUndefined();
}

it("requires the planned Apple rows and keeps failures independent", async () => {
  const { jobs } = await workflow();
  const apple = jobs["apple-artifacts"];
  expect(apple?.strategy).toEqual({
    "fail-fast": false,
    matrix: { suite: "${{ fromJSON(needs.changes.outputs.apple_suites) }}" },
  });
  expect(jobs.required?.needs).toContain("apple-artifacts");
});

it("binds provider build reuse to the current run while keeping standalone dispatches independent", async () => {
  const { jobs } = await workflow();
  const buildSteps = z
    .array(
      z.object({
        id: z.string().optional(),
        run: z.string().optional(),
        uses: z.string().optional(),
        shell: z.string().optional(),
        if: z.string().optional(),
        with: z.record(z.string(), z.unknown()).optional(),
        "continue-on-error": z.boolean().optional(),
      }),
    )
    .parse(jobs.build?.steps);
  const prepare = buildSteps.findIndex(
    (step) => step.run === "node --run test:prepare",
  );
  const stage = buildSteps.findIndex((step) =>
    step.run?.includes("portable-build-cache.mjs snapshot"),
  );
  const upload = buildSteps.findIndex(
    (step) => step.with?.name === "rea-build-cache",
  );
  expect(prepare).toBeGreaterThanOrEqual(0);
  expect(stage).toBeGreaterThan(prepare);
  expect(upload).toBeGreaterThan(stage);
  expect(buildSteps[upload]?.id).toBe("portable_upload");
  expect(jobs.build?.outputs).toMatchObject({
    build_cache_artifact:
      "${{ steps.portable_upload.outcome == 'success' && 'rea-build-cache' || '' }}",
  });
  expect(buildSteps[stage]?.run).toContain(
    "node scripts/ci/portable-build-cache.mjs snapshot .cache/ci-build-plan.json",
  );
  const appleCondition = z.string().parse(jobs["apple-artifacts"]?.if);
  expect(appleCondition).toBe(
    "needs.changes.outputs.apple == 'true' && needs.build.outputs.apple_test_gate != 'false'",
  );
  const windowsCondition = z.string().parse(jobs["windows-curated"]?.if);
  expect(windowsCondition).toBe(
    "needs.build.outputs.windows_curated == 'true'",
  );
  const windowsCacheCondition = "steps.windows-tests.outputs.selection != ''";
  expect(jobs.build?.outputs).toMatchObject({
    apple_test_gate: "${{ steps.apple-tests.outputs.apple }}",
    windows_test_selection: "${{ steps.windows-tests.outputs.selection }}",
    windows_curated: `\${{ needs.changes.outputs.package == 'true' || ${windowsCacheCondition} }}`,
  });
  const appleCacheCondition = appleCondition.replace(
    "needs.build.outputs.apple_test_gate",
    "steps.apple-tests.outputs.apple",
  );
  expect(buildSteps[stage]?.if).toBe(
    `needs.changes.outputs.build_cache == 'true' || (${appleCacheCondition}) || ${windowsCacheCondition}`,
  );
  expect(buildSteps[stage]?.shell).toBe("bash");
  expect(buildSteps[stage]?.["continue-on-error"]).not.toBe(true);
  expect(buildSteps[upload]?.if).toBe(buildSteps[stage]?.if);
  expect(buildSteps[upload]?.with).toMatchObject({
    path: ".cache/ci-build-cache/",
    "compression-level": 0,
    "if-no-files-found": "error",
  });
  const consumers = [
    "browser",
    "binary_layout",
    "evm",
    "apk_signature",
    "javascript_recovery",
    "recorded_crash",
    "web_network",
    "web_runtime",
    "web_source_map",
    "agentenv",
    "packet_capture",
    "signal_recording",
    "go_binary",
    "rizin_provider",
    "ghidra_bridge",
  ];
  const { build_cache: cacheOutput } = z
    .object({ build_cache: z.string() })
    .parse(jobs.changes?.outputs);
  const downloadStep = z.object({
    uses: z.string().optional(),
    with: z.object({ name: z.string().optional() }).optional(),
  });
  const cacheConsumers = z
    .array(
      z.object({
        if: z.string().optional(),
        with: z
          .object({ build_cache_artifact: z.string().optional() })
          .optional(),
        steps: z.array(downloadStep).optional(),
      }),
    )
    .parse(Object.values(jobs))
    .filter(
      (job) =>
        job.with?.build_cache_artifact === "rea-build-cache" ||
        job.steps?.some(
          (step) =>
            step.uses?.startsWith("actions/download-artifact@") &&
            step.with?.name === "rea-build-cache",
        ),
    );
  const cacheConditions = cacheConsumers.map((job) => z.string().parse(job.if));
  expect(cacheConditions).toContain(appleCondition);
  expect(cacheConditions).toContain(windowsCondition);
  const earlyCacheConditions = cacheConditions
    .filter(
      (condition) =>
        condition !== appleCondition && condition !== windowsCondition,
    )
    .map((condition) => condition.replace("needs.changes.", "steps.plan."));
  earlyCacheConditions.push("steps.plan.outputs.package == 'true'");
  expect(cacheOutput.startsWith("${{ ") && cacheOutput.endsWith(" }}")).toBe(
    true,
  );
  expect(new Set(cacheOutput.slice(4, -3).split(/\s*\|\|\s*/u))).toEqual(
    new Set(earlyCacheConditions),
  );
  expect(jobs.build?.if).toBe(
    "needs.changes.outputs.code == 'true' || needs.changes.outputs.build_cache == 'true' || needs.changes.outputs.apple == 'true'",
  );
  for (const name of ["test-shard", "test-shard-broad", "test-shard-source"])
    expect(jobs[name]?.if).toBe(
      `needs.changes.outputs.code == 'true' && needs.changes.outputs.tier != 'warm' && needs.changes.outputs.test_shard_job == '${name}'`,
    );
  expect(jobs["test-shard-broad"]?.steps).toEqual(jobs["test-shard"]?.steps);
  expect(jobs["test-shard-broad"]?.strategy).toEqual(
    jobs["test-shard"]?.strategy,
  );
  await assertProviderCacheCallers(jobs, consumers);
});

it("keeps standalone build-cache lookup separate from current-run artifacts", async () => {
  const action = z
    .object({
      runs: z.object({
        steps: z.array(
          z.object({
            id: z.string().optional(),
            uses: z.string().optional(),
            if: z.string().optional(),
            with: z.record(z.string(), z.unknown()).optional(),
            "continue-on-error": z.boolean().optional(),
            run: z.string().optional(),
          }),
        ),
      }),
    })
    .parse(
      parse(
        await readRepoFile(
          "../../../.github/actions/portable-build-cache/action.yml",
        ),
      ),
    );
  const download = action.runs.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  expect(download?.with).toEqual({
    name: "${{ inputs.build_cache_artifact }}",
    path: ".turbo/cache/",
  });
  expect(download?.if).toBe("inputs.build_cache_artifact != ''");
  expect(download?.["continue-on-error"]).not.toBe(true);
  const planRun = action.runs.steps.find((step) => step.id === "plan")?.run;
  expect(planRun).toContain(
    "node --run test:prepare -- --dry=json > .cache/ci-build-plan.json",
  );
  expect(planRun).toContain(
    'node scripts/ci/portable-build-cache.mjs key .cache/ci-build-plan.json >> "$GITHUB_OUTPUT"',
  );
  for (const step of action.runs.steps.filter(
    (step) => step.id === "plan" || step.uses?.startsWith("actions/cache"),
  ))
    expect(step.if).toContain("inputs.build_cache_artifact == ''");
});

it("leaves cancellation ownership with CI so child lanes cannot cancel another tier", async () => {
  const { jobs } = await workflow();
  const children = Object.values(jobs).flatMap((job) =>
    typeof job.uses === "string" && job.uses.startsWith("./.github/workflows/")
      ? [job.uses]
      : [],
  );
  expect(children.length).toBeGreaterThan(0);
  for (const path of children) {
    const child = z
      .object({ concurrency: z.unknown().optional() })
      .parse(parse(await readRepoFile(`../../../${path}`)));
    expect(
      child.concurrency,
      `${path} must use caller scheduling`,
    ).toBeUndefined();
  }
});

it.each([
  ["ci.yml", null],
  ["ci-full-pr.yml", { types: ["labeled"] }],
  ["pr-title.yml", { types: ["opened", "synchronize", "reopened", "edited"] }],
] as const)(
  "admits PRs targeting stack branches in %s",
  async (file, trigger) => {
    const { on } = await workflow(file);
    expect(on.pull_request).toEqual(trigger);
    if (file === "ci.yml") expect(on.push).toEqual({ branches: ["main"] });
  },
);

it("keeps fast feedback separate from complete qualification", async () => {
  const ci = z
    .object({
      on: z.object({
        push: z.unknown(),
        pull_request: z.unknown(),
        schedule: z.array(z.object({ cron: z.string() })),
        workflow_call: z.object({
          inputs: z.object({
            source_sha: z.object({
              required: z.literal(true),
              type: z.literal("string"),
            }),
            remote_cache_write: z.object({
              required: z.literal(false),
              type: z.literal("boolean"),
              default: z.literal(false),
            }),
          }),
          secrets: z.object({
            TURBO_TOKEN: z.object({ required: z.literal(false) }),
          }),
        }),
      }),
      concurrency: z.object({
        group: z.string(),
        "cancel-in-progress": z.string(),
      }),
      jobs: z.record(
        z.string(),
        z.object({
          if: z.string().optional(),
          steps: z
            .array(
              z.object({
                run: z.string().optional(),
                if: z.string().optional(),
                with: z.record(z.string(), z.unknown()).optional(),
              }),
            )
            .optional(),
        }),
      ),
    })
    .parse(await readWorkflow());
  expect(ci.on.schedule).toEqual([
    { cron: "23 1,5,7,11,13,17,19,23 * * *" },
    { cron: "23 9,15,21 * * *" },
    { cron: "23 3 * * *" },
  ]);
  expect(ci.concurrency.group).toContain("'qualification' || 'feedback'");
  expect(ci.concurrency.group).toContain("inputs.source_sha ||");
  expect(ci.concurrency.group).toContain("github.ref");
  expect(ci.concurrency["cancel-in-progress"]).toBe(
    "${{ github.event_name == 'pull_request' && inputs.source_sha == '' && !contains(github.event.pull_request.labels.*.name, 'ci:full') }}",
  );
  expect(ci.jobs.required?.if).toBe("${{ !cancelled() }}");
  const shards = ci.jobs["test-shard"]?.steps ?? [];
  const fast = shards.find((step) =>
    step.run?.includes(
      'node scripts/ci/test-group.mjs fast-built "${MATRIX_SHARD}"',
    ),
  );
  const full = shards.find((step) => step.run?.includes("test:ci:shard:run"));
  expect(fast?.if).toBe(
    "needs.changes.outputs.tier == 'fast' && needs.changes.outputs.test_mode == 'full'",
  );
  expect(fast?.run).toContain("--reporter=./scripts/ci/test-blob-reporter.mjs");
  expect(fast?.run).toContain(
    "--reporter=./scripts/ci/test-progress-reporter.mjs",
  );
  expect(fast?.run).not.toContain("--coverage");
  expect(full?.if).toBe("needs.changes.outputs.tier == 'full'");
  expect(full?.run).toBe(
    "node --run test:ci:shard:run -- --shard=${{ matrix.shard }} --coverage.reporter=text-summary",
  );
});

it("keeps producer and readiness inputs while package verification gets every tracked file", async () => {
  const { jobs } = await workflow();
  const checkout = (name: string) => {
    const steps = stepsSchema
      .parse(jobs[name]?.steps)
      .filter((step) => step.uses?.startsWith("actions/checkout@"));
    expect(steps, name).toHaveLength(1);
    expect(steps[0]?.if, name).toBeUndefined();
    return steps[0]?.with;
  };
  expect(checkout("package-e2e")?.["sparse-checkout"]).toBeUndefined();
  const options = checkout("python");
  expect(checkout("reconstruction-readiness")).toEqual(options);
  expect(options?.["sparse-checkout-cone-mode"]).toBe(false);
  const rules = z.string().parse(options?.["sparse-checkout"]);
  const inputs = [
    ...(await trackedWorkflowFiles(
      "patches",
      "scripts/fixtures/managed",
      "scripts/verify/managed",
      "bridge",
      "tests/support/analysis-efficiency",
      "tests/conformance",
      ":(exclude,glob)**/*.test.ts",
    )),
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    ".github/actions/npm-cache/action.yml",
    ".github/actions/portable-build-cache/action.yml",
    ".npmrc",
    ".nvmrc",
    "package.json",
    "package-lock.json",
    "scripts/ci/portable-build-cache.mjs",
    "scripts/ci/static-task-context.mjs",
    "scripts/generate-completion-ledger.mjs",
    "scripts/lib/conformance-fixtures.mjs",
    "scripts/prepare.mjs",
    "scripts/run-python-tests.py",
    "scripts/verify-conformance-fixtures.mjs",
    "scripts/verify-reconstruction-readiness.mjs",
    "src/main.ts",
    "turbo.json",
  ];
  const root = await createTestTempDirectory("rea-verifier-checkout-");
  const selected = await sparseCheckoutFiles(root, rules, [
    ...inputs,
    ...unusedPublicationInputs,
    "scripts/ci/plan.mjs",
    "scripts/fixtures/browser-network-site.mjs",
    "scripts/verify/clients/workspace.mjs",
    "scripts/verify-jvm.mjs",
    "src/domain/desktop/zipArchive.fixture.ts",
    "docs/releases/notes.json",
    "tests/fixtures/temporaryDirectory.ts",
    "tests/support/cli/cliCommandSession.ts",
    "tests/conformance/unrelated.test.ts",
    "src/domain/unrelated.test.ts",
    "tests/evaluation/package/nativeAotDiagnostics.test.ts",
    "website/worker.mjs",
  ]);
  expect(selected).toEqual(inputs.toSorted());
});

it("retains and uploads the verified package only on full Linux x64 runs", async () => {
  const { jobs } = await workflow();
  const steps = stepsSchema.parse(jobs["package-e2e"]?.steps);
  const verifiers = steps.filter(
    (step) => step.run?.trim() === packageVerificationCommand,
  );
  const uploads = steps.filter(
    (step) => step.with?.name === "verified-release-package",
  );
  expect(verifiers).toHaveLength(1);
  expect(uploads).toHaveLength(1);
  const verifier = verifiers[0]!;
  const upload = uploads[0]!;
  expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(verifier));
  expect(upload.uses).toMatch(/^actions\/upload-artifact@/u);
  expect(upload.with?.["compression-level"]).toBe(0);
  expect(upload.with?.["if-no-files-found"]).toBe("error");
  for (const step of [verifier, upload])
    expect(step["continue-on-error"] ?? false).toBe(false);
  const path = z.string().min(1).parse(upload.with?.path);
  const directory = verifier.env?.REA_VERIFIED_PACKAGE_DIRECTORY?.trim();
  expect(directory ?? "").toMatch(/^\$\{\{.*\}\}$/su);

  for (const [platform, architecture, writer] of [
    ["linux", "x64", true],
    ["linux", "arm64", false],
    ["darwin", "x64", false],
    ["darwin", "arm64", false],
  ] as const) {
    for (const tier of ["full", "fast", "warm", "reused"]) {
      const context = {
        matrix: { platform, architecture },
        needs: { changes: { outputs: { tier } } },
      };
      const host = `${tier} ${platform} ${architecture}`;
      const retain = writer && tier === "full";
      const output = z.string().parse(conditionValue(directory, context));
      if (retain) {
        expect(output, host).not.toBe("");
        expect(join(output, "package.tgz"), host).toBe(
          join(path, "package.tgz"),
        );
      } else expect(output, host).toBe("");
      for (const status of ["success", "failure", "cancelled"]) {
        const uploadsPackage = stepConditionValue(upload.if, {
          ...context,
          success: () => status === "success",
          failure: () => status === "failure",
          cancelled: () => status === "cancelled",
          always: () => true,
        });
        expect(uploadsPackage, `${host} ${status}`).toBe(
          retain && status === "success",
        );
      }
    }
  }
});

it.each([
  ["true", "missing", false],
  ["false", "skipped", true],
  ["false", "failure", false],
  ["false", "cancelled", false],
] as const)(
  "enforces the gate for selected=%s and result=%s",
  async (selected, result, passes) => {
    const lane = "sqlite-runtime";
    const { needs } = await requiredNeeds();
    const jobs: Record<string, unknown> = Object.fromEntries(
      needs.map((name) => [name, { result: "success" }]),
    );
    jobs.changes = {
      result: "success",
      outputs: await gateOutputs(selected === "true" ? ["sqlite"] : []),
    };
    if (result === "missing") delete jobs[lane];
    else jobs[lane] = { result };
    const execution = runRequiredGate(jobs);
    if (passes) await expect(execution).resolves.toMatchObject({ stderr: "" });
    else
      await expect(execution).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(`CI lanes did not pass: ${lane}`),
      });
  },
);

it("matches Windows test coverage using the case-insensitive checkout path", async () => {
  const root = await createTestTempDirectory("rea-ci-required-windows-case-");
  const reportDirectory = join(root, ".cache/ci-windows-test-report");
  await mkdir(reportDirectory, { recursive: true });
  const reportPath = join(reportDirectory, "test-timings.json");
  const windowsRoot = "D:\\a\\rea\\rea";
  const jobs = {
    changes: {
      result: "success",
      outputs: { ...(await gateOutputs(["code"])), test_mode: "selected" },
    },
    static: { result: "success" },
    build: { result: "success", outputs: { windows_curated: "true" } },
    "test-shard": { result: "success" },
    test: {
      result: "success",
      outputs: {
        windows_test_files: JSON.stringify(["tests/Launcher.test.ts"]),
      },
    },
    "windows-curated": { result: "success" },
  };
  const verify = (name: string) => {
    const write = writeFile(
      reportPath,
      JSON.stringify({
        version: 1,
        success: true,
        root: windowsRoot,
        files: [{ name, state: "passed" }],
      }),
    );
    return write.then(() =>
      runRequiredGate(jobs, { cwd: root, event: "pull_request" }),
    );
  };
  await expect(
    verify(windowsRoot + "\\Tests\\Launcher.test.ts"),
  ).resolves.toMatchObject({
    stdout: expect.stringContaining("Every selected CI lane passed"),
  });
  await expect(
    verify(windowsRoot + "\\tests\\Other.test.ts"),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Selected tests did not pass on Windows"),
  });
});

it("rejects incomplete or malformed classification even when available jobs succeeded", async () => {
  const flags = await scopeFlags();
  const valid = await gateOutputs();
  const run = (outputs: unknown) =>
    runRequiredGate({
      changes: { result: "success", outputs },
      static: { result: "success" },
      test: { result: "skipped" },
    });
  await expect(run(valid)).resolves.toMatchObject({ stderr: "" });
  await expect(
    run({ ...valid, qualification_run_id: "true" }),
  ).resolves.toMatchObject({ stderr: "" });
  for (const outputs of [undefined, { ...valid, tier: "unknown" }]) {
    await expect(run(outputs)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("valid tier"),
    });
  }
  await expect(run({ tier: "fast", test_mode: "full" })).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(`scope outputs: ${flags.join(", ")}\n`),
  });
  for (const value of ["", "TRUE", true, null]) {
    await expect(run({ ...valid, sqlite: value })).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("scope outputs: sqlite"),
    });
  }
  for (const tier of ["full", "reused"]) {
    await expect(
      run({ ...valid, tier, sqlite: undefined }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("scope outputs: sqlite"),
    });
  }
});

it("fails fast only for ordinary PR matrices and rejects partial portable feedback", async () => {
  const { jobs } = await workflow();
  expect(jobs["test-shard"]?.strategy).toMatchObject({
    "fail-fast":
      "${{ github.event_name == 'pull_request' && needs.changes.outputs.tier == 'fast' }}",
  });
  expect(jobs["package-e2e"]?.strategy).toMatchObject({ "fail-fast": false });
  for (const result of ["skipped", "missing"])
    await expect(
      runRequiredGate({
        changes: { result: "success", outputs: await gateOutputs(["code"]) },
        static: { result: "success" },
        build: { result: "success" },
        test: { result: "success" },
        ...(result === "missing" ? {} : { "test-shard": { result } }),
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("test-shard"),
    });
});

it("runs a selected PR subset in planner-owned groups and still gates it", async () => {
  const { jobs } = await workflow();
  expect(jobs.test?.if).toBe(
    "${{ !cancelled() && (needs.changes.result != 'success' || (needs.changes.outputs.code == 'true' && needs.changes.outputs.tier != 'warm')) }}",
  );
  expect(jobs["test-shard"]?.strategy).toMatchObject({
    matrix: { shard: "${{ fromJSON(needs.changes.outputs.test_shards) }}" },
  });
  expect(jobs["test-source"]).toMatchObject({
    if: expect.stringContaining("needs.changes.outputs.test_mode == 'full'"),
  });
  const selected = z
    .array(
      z.object({
        if: z.string().optional(),
        run: z.string().optional(),
        env: z.record(z.string(), z.string()).optional(),
      }),
    )
    .parse(jobs["test-shard"]?.steps)
    .find(
      (step) => step.if === "needs.changes.outputs.test_mode == 'selected'",
    );
  expect(selected?.run).toBe(
    'node scripts/ci/test-group.mjs selected "${MATRIX_SHARD}" --reporter=default --reporter=./scripts/ci/test-blob-reporter.mjs',
  );
  expect(selected?.env).toEqual({
    MATRIX_SHARD: "${{ matrix.shard }}",
    CI_TEST_SELECTION: "${{ needs.changes.outputs.test_selection }}",
    NODE_COMPILE_CACHE: expect.any(String),
    REA_CI_TEST_HISTORY_DIRECTORY: ".cache/ci-test-history",
  });

  const planned = await gateOutputs(["code"]);
  const gate = (
    outputs: Record<string, unknown>,
    results: Record<
      string,
      string | { result: string; outputs: Record<string, string> }
    >,
    event = "pull_request",
  ) =>
    runRequiredGate(
      {
        changes: {
          result: "success",
          outputs: { ...planned, test_mode: "selected", ...outputs },
        },
        static: { result: "success" },
        test: { result: "success" },
        ...Object.fromEntries(
          Object.entries(results).map(([name, result]) => [
            name,
            typeof result === "string" ? { result } : result,
          ]),
        ),
      },
      { event },
    );
  const ran = { build: "success", "test-shard": "success" };
  const applePlan = { apple: "true", confirm_apple_tests: "true" };
  const portableBuild = {
    result: "success",
    outputs: { apple_test_gate: "false" },
  };
  const skippedApple = { ...ran, "apple-artifacts": "skipped" };
  await expect(
    gate(applePlan, { ...skippedApple, build: portableBuild }),
  ).resolves.toMatchObject({ stderr: "" });
  for (const build of [
    "success",
    { result: "success", outputs: { apple_test_gate: "true" } },
    { result: "success", outputs: { apple_test_gate: "invalid" } },
  ])
    await expect(
      gate(applePlan, { ...skippedApple, build }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("apple-artifacts"),
    });
  await expect(
    gate({ apple: "true" }, { ...skippedApple, build: portableBuild }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("apple-artifacts"),
  });
  await expect(gate({}, ran)).resolves.toMatchObject({ stderr: "" });
  const early = { test_shard_job: "test-shard-source" };
  const reported = { build: "success", "test-shard-source": "success" };
  await expect(gate(early, reported)).resolves.toMatchObject({ stderr: "" });
  await expect(gate(early, ran)).rejects.toMatchObject({
    stderr: expect.stringContaining("test-shard-source"),
  });
  for (const result of ["skipped", "failure", "cancelled"])
    await expect(
      gate(early, { ...ran, "test-shard-source": result }),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("test-shard-source"),
    });
  await expect(
    gate(early, { ...reported, build: "skipped" }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("build"),
  });
  await expect(
    gate({ ...early, ...applePlan }, reported),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("requires test shard job"),
  });
  for (const name of ["test-shard", "build", "test"])
    await expect(gate({}, { ...ran, [name]: "skipped" })).rejects.toMatchObject(
      {
        code: 1,
        stderr: expect.stringContaining(name),
      },
    );
  const broad = { ...ran, "test-source": "success", "test-shard": "skipped" };
  await expect(
    gate(
      { ...applePlan, test_mode: "full" },
      { ...broad, build: portableBuild, "test-shard-broad": "success" },
    ),
  ).resolves.toMatchObject({ stderr: "" });
  await expect(
    gate({ test_mode: "full" }, { ...broad, "test-shard-broad": "success" }),
  ).resolves.toMatchObject({ stderr: "" });
  await expect(
    gate({ test_mode: "full" }, { ...broad, "test-shard": "success" }),
  ).rejects.toMatchObject({
    stderr: expect.stringContaining("test-shard-broad"),
  });
  await expect(gate({ test_mode: "full" }, ran)).rejects.toMatchObject({
    stderr: expect.stringContaining("test-source"),
  });
  for (const [outputs, event] of [
    [{ test_mode: undefined }, "pull_request"],
    [{ test_mode: "candidate" }, "pull_request"],
    [{}, "push"],
    [{ code: "false" }, "pull_request"],
  ] as const)
    await expect(gate(outputs, ran, event)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("valid test mode"),
    });
});

it("routes fast portable shards while preserving Linux x64 test coverage", async () => {
  const { jobs } = await workflow();
  const full: TestSelectionPlan = {
    version: 3,
    mode: "full",
    reason: "full inventory",
  };
  const portable: TestSelectionPlan = {
    version: 3,
    mode: "selected",
    reason: "affected files",
    files: ["tests/boundary/filesystem/ciRequiredLanes.test.ts"],
    shards: 1,
  };
  const x64: TestSelectionPlan = {
    ...portable,
    files: [
      ...portable.files,
      "tests/boundary/binaryDiagnostics/pwntoolsDecoderOwnership.test.ts",
    ],
    shards: 2,
  };
  const broadShards = testShards("fast", full);
  expect(linuxX64TestShards("fast", full)).toEqual(broadShards.slice(-1));
  expect(broadShards.map(planFastBuiltShard)).toEqual([
    ...broadShards.slice(0, -1).map((_, index) => ({
      architecture: "arm64",
      shard: `${index + 1}/${broadShards.length - 1}`,
    })),
    { architecture: "x64" },
  ]);
  expect(linuxX64TestShards("fast", portable)).toEqual([]);
  expect(linuxX64TestShards("fast", x64)).toEqual(testShards("fast", x64));
  for (const job of ["test-shard", "test-shard-broad", "test-shard-source"]) {
    const runner = z.string().parse(jobs[job]?.["runs-on"]);
    const context = (tier: string, shard: string, x64Shards: string) => ({
      needs: { changes: { outputs: { tier, test_x64_shards: x64Shards } } },
      matrix: { shard },
      fromJSON: JSON.parse,
      contains: (shards: string[], expected: string) =>
        shards.includes(expected),
    });
    const host = (tier: string, plan: TestSelectionPlan, shard: string) =>
      conditionValue(
        runner,
        context(tier, shard, JSON.stringify(linuxX64TestShards(tier, plan))),
      );
    for (const [index, shard] of broadShards.entries())
      expect(host("fast", full, shard), job).toBe(
        index === broadShards.length - 1 ? "ubuntu-latest" : "ubuntu-24.04-arm",
      );
    expect(host("fast", portable, "1/1"), job).toBe("ubuntu-24.04-arm");
    expect(host("fast", x64, "1/2"), job).toBe("ubuntu-latest");
    expect(host("fast", x64, "2/2"), job).toBe("ubuntu-latest");
    expect(host("full", full, "1/12"), job).toBe("ubuntu-latest");
    expect(conditionValue(runner, context("fast", "1/12", "")), job).toBe(
      "ubuntu-latest",
    );
  }
});

it("runs real Android CLI and MCP on x64 only when the Android verifier lane is selected", async () => {
  const { jobs } = await workflow();
  const call = z
    .object({
      if: z.string(),
      with: z.object({
        verify_x64: z.string(),
        windows_native_artifact: z.string(),
      }),
    })
    .parse(jobs.android_metadata);
  expect(jobs.android_metadata?.needs).toContain("windows-native-build");
  expect(jobs.android_metadata?.needs).toContain("build");
  expect(jobs.android_metadata?.with).toMatchObject({
    build_cache_artifact: "${{ needs.build.outputs.build_cache_artifact }}",
  });
  expect(jobs.changes?.outputs).toMatchObject({
    android_cli_mcp: "${{ steps.plan.outputs.android_cli_mcp }}",
  });
  const android = await workflow("real-android-metadata.yml");
  expect(android.on.workflow_call).toMatchObject({
    inputs: {
      verify_x64: { type: "boolean", default: false },
      build_cache_artifact: { type: "string", default: "" },
      windows_native_artifact: { type: "string", default: "" },
    },
  });
  const metadata = z
    .object({
      if: z.string(),
      env: z.object({ VERIFY_REA: z.string() }),
      steps: stepsSchema,
      strategy: z.object({
        matrix: z.object({
          include: z.array(
            z.object({ os: z.string(), architecture: z.string() }),
          ),
        }),
      }),
    })
    .parse(android.jobs["android-metadata"]);
  const verify = metadata.steps.findIndex(
    (step) => step.run === "npm run verify:android",
  );
  const nativeBuild = z
    .object({ if: z.string() })
    .parse(android.jobs["windows-native"]);
  const download = metadata.steps.findIndex((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  const verifyNative = metadata.steps.findIndex(
    (step) => step.run === "npm run verify:windows-native:artifact",
  );
  expect(download).toBeGreaterThanOrEqual(0);
  expect(verifyNative).toBeGreaterThan(download);
  expect(verify).toBeGreaterThan(verifyNative);
  const restore = metadata.steps.findIndex(
    (step) => step.uses === "./.github/actions/portable-build-cache",
  );
  expect(restore).toBeGreaterThan(verifyNative);
  expect(restore).toBeLessThan(verify);
  expect(metadata.steps[restore]).toMatchObject({
    if: "env.VERIFY_REA == 'true' && inputs.build_cache_artifact != ''",
    with: { build_cache_artifact: "${{ inputs.build_cache_artifact }}" },
  });
  const artifact = z.string().parse(metadata.steps[download]?.with?.name);
  for (const [android_metadata, android_cli_mcp, result, starts] of [
    ["true", "false", "skipped", true],
    ["false", "true", "skipped", true],
    ["false", "true", "success", true],
    ["true", "true", "success", true],
    ["true", "true", "failure", false],
    ["true", "true", "cancelled", false],
    ["false", "false", "success", false],
  ] as const) {
    const context = {
      cancelled: () => false,
      success: () => result === "success",
      needs: {
        changes: { outputs: { android_metadata, android_cli_mcp } },
        static: { result: "success" },
        "windows-native-build": { result },
      },
    };
    expect(stepConditionValue(call.if, context)).toBe(starts);
    if (!starts) continue;
    expect(
      stepConditionValue(call.if, { ...context, cancelled: () => true }),
    ).toBe(false);
    const verifyX64 = conditionValue(call.with.verify_x64, context);
    const inputs = {
      verify_arm: false,
      verify_x64: verifyX64,
      verify_additional_x64: false,
      windows_native_artifact: conditionValue(
        call.with.windows_native_artifact,
        context,
      ),
    };
    const buildLocally = conditionValue(nativeBuild.if, { inputs });
    expect(buildLocally).toBe(verifyX64 && result === "skipped");
    expect(
      stepConditionValue(metadata.if, {
        inputs,
        cancelled: () => false,
        success: () => buildLocally,
      }),
    ).toBe(true);
    expect(conditionValue(artifact, { inputs })).toBe(
      result === "success"
        ? "windows-native-controls"
        : "android-windows-native",
    );
    const hosts = metadata.strategy.matrix.include.filter((matrix) =>
      stepConditionValue(metadata.steps[verify]?.if, {
        env: {
          VERIFY_REA: String(
            conditionValue(metadata.env.VERIFY_REA, { inputs, matrix }),
          ),
        },
        matrix,
        runner: { os: matrix.os.startsWith("windows-") ? "Windows" : "Linux" },
      }),
    );
    expect(hosts.map(({ os }) => os)).toEqual(
      android_cli_mcp === "true" ? ["ubuntu-24.04", "windows-2025"] : [],
    );
  }
  const inputs = { verify_x64: false, verify_additional_x64: true };
  expect(conditionValue(nativeBuild.if, { inputs })).toBe(true);
  expect(conditionValue(artifact, { inputs })).toBe("android-windows-native");
});

it("checks out the Android bridge once and adds the REA build only on verification hosts", async () => {
  const { jobs } = await workflow("real-android-metadata.yml");
  const steps = stepsSchema.parse(jobs["android-metadata"]?.steps);
  expect(jobs["android-additional-x64"]?.steps).toEqual(
    jobs["android-metadata"]?.steps,
  );
  expect(steps.map((step) => step.run).join("\n")).not.toContain(
    "git sparse-checkout",
  );
  const bridge = [
    ".gitattributes",
    ".nvmrc",
    "package.json",
    ...(await scriptImportClosure(["scripts/fixtures/android/fetch.mjs"])),
    ...(await trackedWorkflowFiles(
      "bridge/android",
      "tests/conformance/android",
      "tests/fixtures/android",
    )),
  ];
  const runtime = [
    ".github/actions/portable-build-cache/action.yml",
    ".npmrc",
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    "docs/apk-signature.md",
    "package-lock.json",
    ...(await trackedWorkflowFiles("patches")),
    "scripts/prepare.mjs",
    "scripts/run-exact-tests.mjs",
    ...providerBuildScripts,
    "scripts/verify/android/analysis.mjs",
    "scripts/verify-windows-native-artifact.mjs",
    "src/main.ts",
    "tests/ciTestSequencer.ts",
    "tests/processOwnershipRunner.ts",
    "tests/fixtures/temporaryDirectory.ts",
    "tests/support/testDeadlines.ts",
    ...(await trackedWorkflowFiles("tests/fixtures/apkSignature")),
    "tests/acceptance/apkSignatureViewsCliMcp.test.ts",
    "tsconfig.build.json",
    "turbo.json",
    "vitest.config.ts",
  ];
  const install = steps.find((step) => step.run === "npm ci");
  for (const verify of [false, true]) {
    const context = { env: { VERIFY_REA: String(verify) } };
    expect(stepConditionValue(install?.if, context)).toBe(verify);
    const checkouts = steps.filter(
      (step) =>
        step.uses?.startsWith("actions/checkout@") &&
        stepConditionValue(step.if, context),
    );
    expect(checkouts).toHaveLength(1);
    const options = checkouts[0]!.with;
    expect(options?.["sparse-checkout-cone-mode"]).toBe(false);
    const rules = z.string().parse(options?.["sparse-checkout"]);
    const root = await createTestTempDirectory("rea-android-checkout-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...bridge,
      ...runtime,
      ...unusedProviderInputs,
      "docs/releases/notes.json",
      "src/android/AndroidNativeInventory.test.ts",
      "tests/acceptance/other.test.ts",
      "website/worker.mjs",
    ]);
    expect(selected).toEqual(
      (verify ? [...bridge, ...runtime] : bridge).toSorted(),
    );
  }
});

it("binds each canonical lane to its explicit fast and full workflow jobs", async () => {
  const { jobs, needs } = await requiredNeeds();
  const CI_FLAGS = await scopeFlags();
  const { CI_LANES } = await import(
    new URL("../../../scripts/ci/lanes.mjs", import.meta.url).href
  );
  const expected: Record<string, { fast: string[]; full: string[] }> = {
    code: {
      fast: ["build", "test-shard", "test-source", "test"],
      full: ["build", "test-shard", "test"],
    },
    runtime: {
      fast: ["windows-native-build", "package-e2e"],
      full: ["windows-native-build", "package-e2e"],
    },
    package: { fast: ["windows-curated"], full: ["windows-curated"] },
    apple: { fast: ["apple-artifacts"], full: ["apple-artifacts"] },
    readiness: {
      fast: ["reconstruction-readiness"],
      full: ["reconstruction-readiness"],
    },
    docs: { fast: ["docs"], full: ["docs"] },
    workflows: { fast: ["static"], full: ["static"] },
    python: { fast: ["python"], full: ["static-deep"] },
    reverse_tools: {
      fast: ["reverse-tools-quality"],
      full: ["reverse-tools-quality"],
    },
    sqlite: { fast: ["sqlite-runtime"], full: ["sqlite-runtime"] },
    android_cli_mcp: { fast: ["android_metadata"], full: ["android_metadata"] },
    ...Object.fromEntries(
      [
        "packet_capture",
        "signal_recording",
        "browser",
        "binary_layout",
        "evm",
        "apk_signature",
        "javascript_recovery",
        "recorded_crash",
        "web_network",
        "web_runtime",
        "web_source_map",
        "agentenv",
        "go_binary",
        "rizin_provider",
        "nativeaot",
        "ghidra_bridge",
        "android_metadata",
        "website",
      ].map((name) => [name, { fast: [name], full: [name] }]),
    ),
  };
  const sharedJobs = new Set([
    "static",
    "build",
    "windows-native-build",
    "android_metadata",
  ]);
  const flags = Object.keys(expected);
  expect(Object.keys(CI_LANES).sort()).toEqual([...flags].sort());
  const plan = (
    tier: "fast" | "full",
    selected: string[],
  ): Record<string, string> => ({
    ...Object.fromEntries(
      flags.map((flag) => [flag, String(selected.includes(flag))]),
    ),
    tier,
    test_mode: "full",
    test_shard_job: "test-shard",
  });
  const full = plan("full", flags);
  const empty = plan("fast", []);
  for (const [scope, required] of Object.entries(expected)) {
    expect(CI_LANES[scope].required, scope).toEqual(required);
    const only = plan("fast", [scope]);
    const others = plan(
      "fast",
      flags.filter((flag) => flag !== scope),
    );
    for (const name of new Set([...required.fast, ...required.full])) {
      const job = jobs[name];
      expect(needs, `${scope}: ${name}`).toContain(name);
      expect([job?.needs].flat(), name).toContain("changes");
      const condition = z.string().parse(job?.if);
      for (const [scenario, outputs, admitted] of [
        ["only", only, required.fast.includes(name)],
        ["others", others, sharedJobs.has(name)],
        ["empty", empty, name === "static"],
        ["full", full, required.full.includes(name)],
      ] as const) {
        const context = {
          needs: {
            changes: { result: "success", outputs },
            static: { result: "success" },
            build: { outputs: { windows_curated: outputs.package } },
            "windows-native-build": { result: "success" },
          },
          cancelled: () => false,
        };
        expect(
          conditionValue(condition, context),
          `${scope}: ${name} (${scenario})`,
        ).toBe(admitted);
      }
    }
  }

  const executeGate = (outputs: Record<string, string>, passed: string[]) =>
    runRequiredGate(
      {
        ...Object.fromEntries(
          needs.map((name) => [
            name,
            { result: passed.includes(name) ? "success" : "skipped" },
          ]),
        ),
        changes: { result: "success", outputs },
      },
      { event: "push" },
    );
  for (const [scope, { fast }] of Object.entries(expected)) {
    const outputs = plan("fast", [scope]);
    await expect(
      executeGate(outputs, ["static", ...fast]),
      scope,
    ).resolves.toMatchObject({ stderr: "" });
    await expect(executeGate(outputs, []), scope).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        `CI lanes did not pass: ${[...new Set(["static", ...fast])].join(", ")}\n`,
      ),
    });
  }
  const lanes = [
    ...new Set([
      "static",
      "static-deep",
      ...CI_FLAGS.flatMap((flag) => expected[flag]?.full ?? []),
    ]),
  ];
  await expect(executeGate(full, lanes)).resolves.toMatchObject({ stderr: "" });
  await expect(executeGate(full, [])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(
      `CI lanes did not pass: ${lanes.join(", ")}\n`,
    ),
  });
});

it("requires every client schema engine and adds meta-validation only for full builds", async () => {
  const { jobs } = await workflow();
  const steps = stepsSchema.parse(jobs.build?.steps);
  expect(jobs.changes?.outputs).toMatchObject({
    advertised_schema_checks:
      "${{ steps.plan.outputs.advertised_schema_checks }}",
  });
  const gate = "needs.changes.outputs.advertised_schema_checks == 'true'";
  for (const [name, cacheMissOnly] of [
    ["Identify advertised schema engine versions", false],
    ["Restore advertised schema engines", false],
    ["Install advertised schema engines", true],
    ["Save advertised schema engines", true],
  ] as const) {
    const conditions = steps
      .filter((step) => step.name === name)
      .map((step) => step.if);
    expect(conditions, name).toEqual([
      cacheMissOnly
        ? `${gate} && steps.schema-engines.outputs.cache-hit != 'true'`
        : gate,
    ]);
  }

  const script = "scripts/verify-advertised-schemas.mjs";
  const checks = steps.filter((step) => step.run?.includes(script));
  expect(checks).toHaveLength(1);
  const check = checks[0]!;
  const restore = steps.find(
    (step) => step.name === "Restore advertised schema engines",
  )!;
  const save = steps.find(
    (step) => step.name === "Save advertised schema engines",
  )!;
  expect(restore.with?.path).toBe("~/.cache/rea-schema-engines");
  expect(restore.with?.key).toContain("steps.schema-versions.outputs.go");
  expect(restore.with?.key).toContain(
    "scripts/verify/advertised-schemas/regexp.go",
  );
  expect(save.with?.path).toBe(restore.with?.path);
  expect(steps.indexOf(restore)).toBeLessThan(steps.indexOf(check));
  expect(steps.indexOf(save)).toBeGreaterThan(steps.indexOf(check));
  expect(check["continue-on-error"] ?? false).toBe(false);
  expect(check.env?.REA_REQUIRE_SCHEMA_ENGINES).toBe("1");
  const options = check.env?.SCHEMA_CHECK_OPTIONS?.trim();
  expect(options).toMatch(/^\$\{\{.*\}\}$/su);

  const context = (tier: string, advertisedSchemaChecks: string) => ({
    needs: {
      changes: {
        outputs: {
          tier,
          code: "true",
          advertised_schema_checks: advertisedSchemaChecks,
        },
      },
    },
  });
  expect(stepConditionValue(check.if, context("fast", "false"))).toBe(false);
  for (const tier of ["fast", "warm", "full"]) {
    const build = context(tier, "true");
    expect(stepConditionValue(check.if, build), tier).toBe(true);
    expect(
      stepConditionValue(check.if, { ...build, success: () => false }),
      tier,
    ).toBe(false);
    const value = z.string().parse(conditionValue(options, build));
    const args = tier === "full" ? ["--complete"] : [];
    expect(value, tier).toBe(args.join(" "));
    if (process.platform === "win32") continue;

    const mock = `
      PATH=/dev/null
      node() {
        printf '%s\\0' "$REA_REQUIRE_SCHEMA_ENGINES" "$GOCACHE" "$@"
        return "$fixture_exit"
      }
    `;
    const run = (exit: number) =>
      executeWorkflowFixture("bash", ["-e", "-c", mock + check.run], {
        env: {
          ...check.env,
          HOME: "/runner",
          SCHEMA_CHECK_OPTIONS: value,
          fixture_exit: String(exit),
        },
      });
    const stdout = [
      "1",
      "/runner/.cache/rea-schema-engines/go-build",
      script,
      ...args,
      "",
    ].join("\0");
    await expect(run(0), tier).resolves.toMatchObject({ stdout });
    await expect(run(17), tier).rejects.toMatchObject({ code: 17, stdout });
  }
});

it.skipIf(process.platform === "win32").each([
  ["true", "180", [0], 0, "off", 0, "180"],
  ["false", "120", [0], 0, "azure", 0, "20"],
  ["false", "120", [124, 0], 0, "off", 0, "120"],
  ["false", "120", [124, 0], 0, "canonical", 0, "120"],
  ["false", "15", [124, 0], 0, "azure", 2, "15"],
  ["false", "30", [124, 0], 0, "azure", 2, "20"],
  ["false", "120", [124, 124, 100], 0, "azure", 2, "20"],
  ["false", "120", [100, 124, 0], 0, "azure", 3, "20"],
  ["false", "120", [100, 100, 124], 0, "azure", 0, "20"],
  ["true", "360", [100, 124, 0], 17, "off", 0, "360"],
  ["true", "180", [], 0, "off", 0, "180"],
] as const)(
  "provisions hosted packages with recommends=%s, timeout=%s, downloads=%j, install exit %i and archive fallback=%s",
  async (
    recommends,
    seconds,
    downloads,
    installExit,
    archive,
    canonicalAttempt,
    firstSeconds,
  ) => {
    const step = z.object({
      shell: z.literal("bash"),
      run: z.string(),
      env: z.record(z.string(), z.string()),
    });
    const { run, env } = z
      .object({ runs: z.object({ steps: z.tuple([step]) }) })
      .parse(await action("host-apt-packages")).runs.steps[0];
    const root = await createTestTempDirectory("rea-host-apt-packages-");
    const mirrorList = join(root, "apt-mirrors.txt");
    const azure = "https://azure.archive.ubuntu.com/ubuntu/\tpriority:1";
    const canonical = "https://archive.ubuntu.com/ubuntu/\tpriority:1";
    const security = "https://security.ubuntu.com/ubuntu/\tpriority:2";
    const initial = archive === "canonical" ? canonical : azure;
    await writeFile(mirrorList, `${initial}\n${security}\n`);
    const packages = downloads.length ? ["package-one", "package-two"] : [];
    const inputs: Record<string, string> = {
      packages: packages.join(" "),
      "download-timeout-seconds": seconds,
      "install-recommends": recommends,
      "retry-canonical-archive": String(archive !== "off"),
    };
    const bindings = Object.fromEntries(
      Object.entries(env).map(([key, value]) => [
        key,
        value.replace(
          /\$\{\{\s*inputs\.([\w-]+)\s*\}\}/gu,
          (_, name: string) => inputs[name] ?? "",
        ),
      ]),
    );
    const mock = `
      PATH=/dev/null
      read -r -a statuses <<< "$fixture_downloads"
      attempt_count=0
      sudo() {
        if [[ $1 == sed ]]; then
          shift
          /usr/bin/sed "$@"
          return
        fi
        printf 'call'
        printf '\\0%s' "$@"
        echo
        if [[ $1 == timeout ]]; then
          IFS= read -r mirror < "$fixture_mirror_list"
          printf 'mirror\\0%s\\n' "$mirror"
          attempt_count=$((attempt_count + 1))
          return "\${statuses[attempt_count - 1]:-99}"
        fi
        return "$fixture_install"
      }
      grep() { /usr/bin/grep "$@"; }
      sleep() { :; }
    `;
    const result = await executeWorkflowFixture(
      "bash",
      [
        "-e",
        "-c",
        mock +
          run.replace("/etc/apt/apt-mirrors.txt", '"$fixture_mirror_list"'),
      ],
      {
        env: {
          ...bindings,
          fixture_mirror_list: mirrorList,
          fixture_downloads: downloads.join(" "),
          fixture_install: String(installExit),
        },
      },
    ).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (cause: unknown) =>
        z.object({ code: z.number(), stdout: z.string() }).parse(cause),
    );
    const calls = result.stdout
      .split("\n")
      .filter((line) => line.startsWith("call\0"));
    const last = downloads.at(-1);
    expect(result.code).toBe(last === 0 ? installExit : (last ?? 1));
    expect(calls).toHaveLength(downloads.length + Number(last === 0));
    expect(
      result.stdout
        .split("\n")
        .filter((line) => line.startsWith("mirror\0"))
        .map((line) => line.slice("mirror\0".length)),
    ).toEqual(
      downloads.map((_, index) =>
        canonicalAttempt > 0 && index + 1 >= canonicalAttempt
          ? canonical
          : initial,
      ),
    );
    expect(await readFile(mirrorList, "utf8")).toBe(
      `${canonicalAttempt > 0 ? canonical : initial}\n${security}\n`,
    );
    if (canonicalAttempt > 0)
      expect(await readFile(`${mirrorList}.canonical.bak`, "utf8")).toBe(
        `${azure}\n${security}\n`,
      );
    for (const [index, call] of calls.entries()) {
      const downloading = index < downloads.length;
      const prefix = downloading
        ? [
            "timeout",
            "--kill-after=5s",
            `${index === 0 ? firstSeconds : seconds}s`,
            "apt-get",
          ]
        : ["DEBIAN_FRONTEND=noninteractive", "apt-get"];
      const args = call.split("\0").slice(1);
      expect(args.splice(0, prefix.length)).toEqual(prefix);
      expect(args.slice(-packages.length - 1)).toEqual(["--", ...packages]);
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          option: { type: "string", short: "o", multiple: true },
          yes: { type: "boolean", short: "y" },
          "no-install-recommends": { type: "boolean" },
          "download-only": { type: "boolean" },
          "no-download": { type: "boolean" },
        },
      });
      expect(positionals).toEqual(["install", ...packages]);
      expect(values.yes).toBe(true);
      expect(values["no-install-recommends"] ?? false).toBe(
        recommends === "false",
      );
      expect(values["download-only"] ?? false).toBe(downloading);
      expect(values["no-download"] ?? false).toBe(!downloading);
      if (downloading)
        expect(
          values.option?.findLast((arg) => arg.startsWith("Acquire::Retries=")),
        ).toMatch(/^Acquire::Retries=[1-9]\d*$/u);
    }
    if (last) expect(result.stdout).toContain(`last exit ${last}`);
  },
);

it.each([
  ["ci.yml", "required", "gate"],
  ["codeql.yml", "scope", "scope"],
] as const)(
  "uses setup-node in %s only when the pinned Node download fails",
  async (filename, job, consumer) => {
    const lane = (await workflow(filename)).jobs[job];
    expect(lane?.["runs-on"]).toBe("ubuntu-slim");
    const steps = stepsSchema.element
      .extend({
        id: z.string().optional(),
        "continue-on-error": z.boolean().optional(),
      })
      .array()
      .parse(lane?.steps);
    const stepId = `${consumer}-node`;
    const install = steps.findIndex(({ id }) => id === stepId);
    const fallback = steps.findIndex(({ uses }) =>
      uses?.startsWith("actions/setup-node@"),
    );
    expect(install).toBeGreaterThan(0);
    expect(fallback).toBe(install + 1);
    expect(steps.findIndex(({ id }) => id === consumer)).toBeGreaterThan(
      fallback,
    );
    expect(steps[install]).toMatchObject({
      run: "bash scripts/ci/install-required-node.sh",
    });
    expect(steps[install]?.if).toBeUndefined();
    expect(steps[install]?.["continue-on-error"]).toBeUndefined();
    expect(steps[fallback]?.["continue-on-error"]).toBeUndefined();
    expect(steps[fallback]).toMatchObject({
      if: `steps.${stepId}.outputs.fallback == 'true'`,
      with: { "node-version-file": ".nvmrc", "package-manager-cache": false },
    });
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["verified", "transport", "checksum", "missing-binary"] as const)(
  "handles the %s case when provisioning pinned Node",
  async (scenario) => {
    const root = await createTestTempDirectory("rea-required-node-");
    const version = (await readRepoFile("../../../.nvmrc")).trim();
    const release = "node-v" + version + "-linux-x64";
    const archive = join(root, release + ".tar.xz");
    const mockBin = join(root, "mock-bin");
    const runner = join(root, "runner");
    const expectedBin = join(root, release, "bin");
    const execution = join(root, "node-execution");
    for (const directory of [mockBin, runner, expectedBin])
      await mkdir(directory, { recursive: true });
    await writeFile(join(root, ".nvmrc"), version + "\n");
    await writeFile(
      join(expectedBin, scenario === "missing-binary" ? "npm" : "node"),
      '#!/bin/sh\nprintf "invoked\\n" >> "$fixture_execution"\n' +
        "printf 'v" +
        version +
        "\\n'\n",
      { mode: 0o755 },
    );
    await executeWorkflowFixture("tar", ["-cJf", archive, "-C", root, release]);
    const validDigest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
    const digest = scenario === "checksum" ? "0".repeat(64) : validDigest;
    await writeFile(
      join(root, "SHASUMS256.txt"),
      digest + "  " + release + ".tar.xz\n",
    );
    await writeFile(
      join(mockBin, "curl"),
      [
        "#!/bin/sh",
        "set -eu",
        'while [ "$1" != --output ]; do shift; done',
        'case "$3" in',
        '  "https://nodejs.org/dist/v$fixture_version/SHASUMS256.txt") cp "$fixture_root/SHASUMS256.txt" "$2" ;;',
        '  "https://nodejs.org/dist/v$fixture_version/$fixture_archive")',
        '    if [ "$fixture_scenario" = transport ]; then exit 7; fi',
        '    cp "$fixture_root/$fixture_archive" "$2" ;;',
        "  *) exit 99 ;;",
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const output = join(root, "step-output");
    const path = join(root, "step-path");
    for (const file of [output, path, execution]) await writeFile(file, "");
    const install = fileURLToPath(
      new URL("../../../scripts/ci/install-required-node.sh", import.meta.url),
    );
    const verified = executeWorkflowFixture("/bin/bash", [install], {
      cwd: root,
      env: workflowFixtureEnvironment({
        fixture_version: version,
        fixture_execution: execution,
        fixture_root: root,
        fixture_archive: release + ".tar.xz",
        fixture_scenario: scenario,
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "X64",
        RUNNER_TEMP: runner,
        GITHUB_PATH: path,
        GITHUB_OUTPUT: output,
        PATH: mockBin + ":" + (process.env.PATH ?? ""),
      }),
    });
    if (scenario === "checksum") {
      await expect(verified).rejects.toHaveProperty(
        "stderr",
        expect.stringContaining("did not match its SHA-256 checksum"),
      );
    } else if (scenario === "missing-binary") {
      await expect(verified).rejects.toHaveProperty(
        "stderr",
        expect.stringContaining(release + "/bin/node"),
      );
    } else {
      await verified;
    }
    expect(await readFile(output, "utf8")).toBe(
      scenario === "transport" ? "fallback=true\n" : "",
    );
    expect(await readFile(execution, "utf8")).toBe(
      scenario === "verified" ? "invoked\n" : "",
    );
    const addedPath = (await readFile(path, "utf8")).trim();
    if (scenario === "verified") {
      expect(addedPath).toBeTruthy();
      expect(await readFile(join(addedPath, "node"), "utf8")).toContain(
        "printf 'v" + version + "\\n'",
      );
    } else {
      expect(addedPath).toBe("");
      expect(await readdir(runner)).toEqual([]);
    }
  },
);
