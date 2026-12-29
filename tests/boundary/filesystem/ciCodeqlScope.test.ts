import { readFile } from "node:fs/promises";
import { matchesGlob } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { sparseCheckoutFiles } from "../../support/workflowGit.js";
import {
  conditionValue,
  stepConditionValue,
} from "../../support/workflowSteps.js";
import {
  CODEQL_LANGUAGES,
  planCodeqlLanguages,
} from "../../../scripts/ci/codeql-scope.mjs";

const github = new URL("../../../.github/", import.meta.url);
const configuration = z
  .strictObject({
    name: z.string(),
    "threat-models": z.array(z.string()),
    paths: z.array(z.string()),
    "paths-ignore": z.array(z.string()),
  })
  .parse(
    parse(await readFile(new URL("codeql/production.yml", github), "utf8")),
  );

const triggerPathsSchema = z.object({
  branches: z.array(z.string()),
  "paths-ignore": z.array(z.string()),
});
const workflowDocument = z
  .object({
    on: z.object({
      push: triggerPathsSchema,
      pull_request: z.strictObject({ branches: z.array(z.string()) }),
      schedule: z.array(z.object({ cron: z.string() })),
      workflow_dispatch: z.unknown(),
    }),
    permissions: z.object({ contents: z.literal("read") }),
    concurrency: z.object({
      group: z.string(),
      "cancel-in-progress": z.string(),
    }),
    jobs: z.object({
      scope: z.object({
        if: z.string(),
        outputs: z.object({
          languages: z.string(),
        }),
        steps: z.array(
          z.object({
            id: z.string().optional(),
            if: z.string().optional(),
            env: z.record(z.string(), z.string()).optional(),
            uses: z.string().optional(),
            run: z.string().optional(),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      }),
      analyze: z.object({
        needs: z.literal("scope"),
        if: z.string(),
        permissions: z.object({
          contents: z.literal("read"),
          "security-events": z.literal("write"),
        }),
        strategy: z.object({
          "max-parallel": z.literal(1),
          matrix: z.object({ language: z.string() }),
        }),
        steps: z.array(
          z.object({
            uses: z.string(),
            with: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
      }),
    }),
  })
  .parse(
    parse(await readFile(new URL("workflows/codeql.yml", github), "utf8")),
  );

const matchesPatterns = (path: string, patterns: readonly string[]): boolean =>
  patterns.some(
    (pattern) =>
      path === pattern ||
      path.startsWith(`${pattern}/`) ||
      matchesGlob(path, pattern),
  );

const excluded = (path: string): boolean =>
  matchesPatterns(path, configuration["paths-ignore"]);

const triggerIgnored = (path: string): boolean =>
  matchesPatterns(path, workflowDocument.on.push["paths-ignore"]);

const omittedTests = [
  "tests/fixtures/fakeHopper.mjs",
  "tests/conformance/ghidra/riscv-checks.mjs",
  "tests/support/analysis-efficiency/resource-run.py",
  "src/process/ExecFileOutput.test.ts",
  "src/example.test.ts",
  "src/process/ProcessOwnership.fixture.ts",
  "scripts/verify/advertised-schemas/tools/address_name.json",
];

it.each([
  ...omittedTests,
  "scripts/fixtures/http3-lab.py",
  "scripts/fixtures/managed/pe.mjs",
  "scripts/verify/advertised-schemas/engines.py",
  "scripts/verify-real-browser.mjs",
  "scripts/verify-qwen-client.mjs",
  "scripts/lib/http3-verifier-lifecycle.test.mjs",
  "bridge/pwndbg/test_core_context.py",
  "bridge/example_test.py",
])("excludes test-only input %s", (path) => {
  expect(excluded(path)).toBe(true);
  expect(triggerIgnored(path)).toBe(true);
});

const omittedAssets = [
  "docs/assets/readme/th04.jpg",
  "docs/assets/rea-logo.png",
  "website/public/assets/showcase-tabs/aegis.jpg",
  "website/artwork/rea-social-preview.png",
  "website/locales/fr/messages.po",
  "website/locales/messages.pot",
];

const productionInputs = [
  "src/process/ExecFileOutput.ts",
  "src/filesystem/RegularFile.ts",
  "src/application/ClientConfigurationPublication.ts",
  "bridge/pwndbg/launch.py",
  "bridge/pwntools/layout_impl.py",
  "bridge/native/rea_lldb_tracer.py",
  "bridge/ghidra/ReaGhidraBridge.java",
  "install.sh",
  "scripts/rea.mjs",
  "scripts/prepack.mjs",
  "scripts/hopper-demo-x11.py",
  "scripts/ci/release-recovery.mjs",
  "scripts/verify-package-install.mjs",
  "scripts/verify-package-update.mjs",
  "scripts/verify-windows-native-artifact.mjs",
  "docs/.vitepress/config.ts",
  "docs/.vitepress/documentation.ts",
  "docs/releases/7.1.0.contributions.json",
  "website/locales/languages.json",
  "website/public/assets/main.js",
  "website/public/index.html",
  "website/worker.mjs",
  ".github/codeql/production.yml",
  ".github/workflows/codeql.yml",
  ".github/workflows/release.yml",
  ".github/actions/publish-mcp/action.yml",
];

it.each(productionInputs)("retains production or release input %s", (path) => {
  expect(excluded(path)).toBe(false);
  expect(triggerIgnored(path)).toBe(false);
});

it("keeps production inputs while skipping tests, images and translation catalogs", async () => {
  const checkout = workflowDocument.jobs.analyze.steps.find((step) =>
    step.uses.startsWith("actions/checkout@"),
  )?.with;
  expect(checkout?.["persist-credentials"]).toBe(false);
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const root = await createTestTempDirectory("rea-production-checkout-");
  const selected = await sparseCheckoutFiles(root, rules, [
    ...productionInputs,
    ...omittedTests,
    ...omittedAssets,
  ]);
  expect(selected).toEqual(productionInputs.toSorted());
});

it("retains all packaged entrypoints and the existing local-input threat model", async () => {
  const manifest = z
    .object({ files: z.array(z.string()) })
    .parse(
      JSON.parse(
        await readFile(
          new URL("../../../package.json", import.meta.url),
          "utf8",
        ),
      ),
    );
  expect(manifest.files.filter(excluded)).toEqual([]);
  expect(
    manifest.files
      .filter((path) => !path.endsWith(".md"))
      .filter(triggerIgnored),
  ).toEqual([]);
  expect(configuration["threat-models"]).toEqual(["local"]);
  expect(configuration.paths).toContain(".");
  expect(configuration.paths).toContain("docs/.vitepress");
});

it("queues weekly CodeQL scans independently of main pushes", () => {
  const group = (eventName: string, pullRequest?: number) =>
    conditionValue(workflowDocument.concurrency.group, {
      github: {
        event_name: eventName,
        ref: pullRequest ? "refs/pull/42/merge" : "refs/heads/main",
        event: { pull_request: { number: pullRequest } },
      },
      format: (template: string, value: string | number) =>
        template.replace("{0}", String(value)),
    });

  expect(group("schedule")).toBe("codeql-production-scheduled-refs/heads/main");
  expect(group("push")).toBe("codeql-production-refs/heads/main");
  expect(group("workflow_dispatch")).toBe(group("push"));
  expect(group("pull_request", 42)).toBe("codeql-production-42");
});

it("uses the scope in a bounded workflow gated on administrator activation", () => {
  expect(workflowDocument.concurrency["cancel-in-progress"]).toBe(
    "${{ github.event_name == 'pull_request' }}",
  );
  expect(workflowDocument.on.pull_request).toEqual({ branches: ["main"] });
  const { steps } = workflowDocument.jobs.scope;
  const [initial, fallback] = steps.filter((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  const history = steps.find((step) => step.id === "history");
  const depth = z.string().parse(initial?.with?.["fetch-depth"]);
  for (const fork of [true, false]) {
    const event = { pull_request: { head: { repo: { fork } } } };
    expect(conditionValue(depth, { github: { event } })).toBe(fork ? 1024 : 32);
  }
  expect(initial?.with).toMatchObject({
    "persist-credentials": false,
    filter: "blob:none",
  });
  expect(initial?.with?.["sparse-checkout"]).toContain(
    "/scripts/ci/check-pr-history.sh",
  );
  expect(history?.run).toBe(
    'bash scripts/ci/check-pr-history.sh >> "$GITHUB_OUTPUT"',
  );
  expect(history?.env).toEqual(steps.find((step) => step.id === "scope")?.env);
  expect(fallback?.with).toEqual({ ...initial?.with, "fetch-depth": 0 });
  for (const complete of ["true", "false", ""])
    expect(
      stepConditionValue(fallback?.if, {
        steps: { history: { outputs: { complete } } },
      }),
    ).toBe(complete !== "true");
  const job = workflowDocument.jobs.analyze;
  const init = job.steps.find((step) =>
    step.uses.startsWith("github/codeql-action/init@"),
  );
  expect(init?.with).toMatchObject({
    "config-file": ".github/codeql/production.yml",
    "build-mode": "none",
    threads: 2,
    ram: 4096,
  });
  const analyze = job.steps.find((step) =>
    step.uses.startsWith("github/codeql-action/analyze@"),
  );
  expect(analyze?.with).toMatchObject({
    category: "/language:${{ matrix.language }}",
    threads: 2,
    ram: 4096,
  });
  expect(analyze?.with).not.toHaveProperty("upload");
});

it("allocates a language selector only for active pull requests", () => {
  const { scope, analyze } = workflowDocument.jobs;
  const evaluate = (
    event: string,
    result: string,
    languages: readonly string[],
    {
      enabled = "true",
      cancelled = false,
      repository = "morluto/rea",
      fork = false,
    } = {},
  ) => {
    const context = {
      github: {
        event_name: event,
        repository,
        event: { pull_request: { head: { repo: { fork } } } },
      },
      vars: { REA_CODEQL_ADVANCED: enabled },
      cancelled: () => cancelled,
      needs: {
        scope: {
          result,
          outputs: { languages: JSON.stringify(languages) },
        },
      },
      fromJSON: JSON.parse,
    };
    return [
      conditionValue(scope.if, context),
      conditionValue(analyze.if, context)
        ? conditionValue(analyze.strategy.matrix.language, context)
        : [],
    ];
  };

  const disabled = { enabled: "false" };
  const cancelled = { cancelled: true };
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    expect(evaluate(event, "skipped", [])).toEqual([false, CODEQL_LANGUAGES]);
    expect(evaluate(event, "skipped", [], disabled)).toEqual([false, []]);
    expect(evaluate(event, "skipped", [], cancelled)).toEqual([false, []]);
  }
  const pr = "pull_request";
  expect(evaluate(pr, "success", ["python"])).toEqual([true, ["python"]]);
  expect(evaluate(pr, "success", ["actions"])).toEqual([true, ["actions"]]);
  expect(evaluate(pr, "failure", [])).toEqual([true, []]);
  expect(evaluate(pr, "skipped", [], disabled)).toEqual([false, []]);
  expect(evaluate(pr, "success", ["python"], cancelled)).toEqual([true, []]);

  const fromFork = { enabled: "", fork: true };
  expect(evaluate(pr, "success", ["javascript-typescript"], fromFork)).toEqual([
    true,
    ["javascript-typescript"],
  ]);
  expect(evaluate(pr, "failure", [], fromFork)).toEqual([true, []]);
  for (const inactive of [
    { enabled: "" },
    { ...fromFork, repository: "other/rea" },
    { ...disabled, fork: true },
  ]) {
    expect(evaluate(pr, "skipped", [], inactive)).toEqual([false, []]);
  }
});

const SHA_BASE = "a".repeat(40);
const SHA_HEAD = "b".repeat(40);
const selectPr = (files: readonly string[]) =>
  planCodeqlLanguages(
    { event: "pull_request", base: SHA_BASE, head: SHA_HEAD },
    { mergeBase: (base) => base, changedFiles: () => files },
  );

it("selects affected CodeQL languages on pull requests and fails closed on shared or unknown inputs", () => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    expect(
      planCodeqlLanguages(
        { event, base: undefined, head: SHA_HEAD },
        {
          mergeBase: () => {
            throw new Error("Non-PR events must not diff");
          },
          changedFiles: () => [],
        },
      ),
    ).toMatchObject({ languages: CODEQL_LANGUAGES });
  }
  expect(
    selectPr([
      "tests/boundary/filesystem/ciCodeqlScope.test.ts",
      "src/process/ExecFileOutput.test.ts",
      "docs/development/testing.md",
      "bridge/ghidra/ReaGhidraBridge.java",
      "scripts/verify/advertised-schemas/engines.py",
      "scripts/verify-real-browser.mjs",
      "scripts/verify-qwen-client.mjs",
      ...omittedAssets,
    ]),
  ).toMatchObject({ languages: ["actions"] });
  expect(
    selectPr([
      "src/process/ExecFileOutput.ts",
      "docs/.vitepress/config.ts",
      "scripts/verify/advertised-schemas/engines.py",
    ]),
  ).toMatchObject({
    languages: ["javascript-typescript"],
  });
  expect(
    selectPr([
      "bridge/pwndbg/launch.py",
      "scripts/verify-real-browser.mjs",
      "scripts/verify-qwen-client.mjs",
    ]),
  ).toMatchObject({
    languages: ["python"],
  });
  expect(
    selectPr([
      ".github/workflows/release.yml",
      ".github/actions/publish-mcp/action.yml",
    ]),
  ).toMatchObject({
    languages: ["actions"],
  });
  for (const broad of [
    ".github/codeql/production.yml",
    ".github/workflows/codeql.yml",
    "install.sh",
    "scripts/unknown-entrypoint",
  ]) {
    expect(selectPr([broad]), broad).toMatchObject({
      languages: CODEQL_LANGUAGES,
    });
  }
  expect(
    planCodeqlLanguages(
      { event: "pull_request", base: "not-a-sha", head: SHA_HEAD },
      { mergeBase: (base) => base, changedFiles: () => [] },
    ),
  ).toMatchObject({ languages: CODEQL_LANGUAGES });
});

it("excludes hidden-directory prose while retaining CodeQL coverage for code", () => {
  expect(
    selectPr([
      ".agents/skills/reverse-engineer-anything/SKILL.md",
      ".github/pull_request_template.md",
      ".agents/notes/flow.mermaid",
      ".agents/notes/values.csv",
    ]),
  ).toMatchObject({ languages: ["actions"] });
  expect(
    selectPr([
      ".agents/helper.ts",
      ".agents/helper.py",
      ".github/workflows/check.yml",
    ]),
  ).toMatchObject({ languages: CODEQL_LANGUAGES });
  expect(selectPr(["docs/.vitepress/README.md"])).toMatchObject({
    languages: ["javascript-typescript"],
  });
});
