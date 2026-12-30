import { cpSync } from "node:fs";
import {
  access,
  chmod,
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
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import { planChanges } from "../../../scripts/ci/change-plan.mjs";
import { gitRepository } from "../../../scripts/ci/git-repository.mjs";
import { SELECTION_TEST_FIXTURES } from "../../../scripts/ci/scopes.mjs";
import {
  parseTestSelection,
  SELECTION_CAP,
} from "../../../scripts/ci/test-plan.mjs";
import {
  executeWorkflowFixture as execFileAsync,
  sparseCheckoutFiles,
  workflowGit as git,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";
import {
  packageScriptNames,
  packageVerificationCommand,
  readWorkflow,
  stepsSchema,
  workflowTestPaths,
} from "../../support/workflowSteps.js";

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
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));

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
  cpSync(initial.directory, directory, { recursive: true });
  return { directory, base: initial.base };
}

function shardCheckout(output: string) {
  const value = z
    .string()
    .min(1)
    .parse(/^test_shard_checkout=(.+)$/mu.exec(output)?.[1]);
  return z.string().parse(JSON.parse(value));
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
    workflowMerge = "",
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
        CI_WORKFLOW_MERGE: workflowMerge,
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

it("prepares a parser for TypeScript deletions or changes to the CI workflow", async () => {
  const { directory } = await fixture();
  const paths = ["src/provider.ts"];
  const base = await change(directory, paths, "// prose\nexport {};\n");
  const head = await change(directory, paths, "export {};\n");
  const workflow = stepRuns.parse(await readWorkflow());
  const script = z
    .string()
    .parse(
      workflow.jobs.changes?.steps?.find((step) =>
        step.run?.includes("git diff --no-renames --raw"),
      )?.run,
    );
  const prepare = async (sha: string, target = base) => {
    const output = join(directory, ".git", "comment-output");
    await writeFile(output, "");
    const { stderr } = await execFileAsync(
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
          BASE_SHA: target,
          GITHUB_SHA: sha,
          GITHUB_OUTPUT: output,
        }),
      },
    );
    expect(stderr).toBe("");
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

  await git(directory, ["read-tree", head]);
  await git(directory, [
    "update-index",
    "--cacheinfo",
    `100644,${"a".repeat(40)},README.md`,
  ]);
  const mixed = await git(directory, ["write-tree", "--missing-ok"]);
  expect(await prepare(mixed)).toBe("");
  await git(directory, ["read-tree", head]);
  const ci = [".github/workflows/ci.yml"];
  const added = await change(directory, ci);
  const edited = await change(directory, ci, "jobs: {}\n");
  expect(await prepare(added)).toBe("");
  expect(await prepare(edited, added)).toBe(`workflow_merge=${edited}`);
});

it("focuses CI step edits only when both diffs preserve the portable workflow", async () => {
  const { directory } = await fixture();
  await mkdir(join(directory, ".git", "info"), { recursive: true });
  await writeFile(join(directory, ".git", "info", "exclude"), "scope-output\n");
  const workflow = ".github/workflows/ci.yml";
  const reader = "tests/support/workflowSteps.ts";
  const other = "tests/acceptance/other.test.ts";
  const windows = "tests/process-global/curatedWindowsLane.test.ts";
  const owners = [
    ...[
      "ciCachePolicy",
      "ciChangePlanLifecycleScripts",
      "ciChangeScope",
      "ciDarwinGatedTests",
      "ciFeedback",
      "ciJobTimings",
      "ciPrEvents",
      "ciQualification",
      "ciRequiredLanes",
      "ciStaticArtifacts",
      "ciTestReports",
      "ciVerifiedPackage",
      "releaseWorkflow",
      "workflowActionPinning",
    ].map((name) => `tests/boundary/filesystem/${name}.test.ts`),
    "tests/evaluation/ciTestSelection.test.ts",
    windows,
  ];
  const importer = "tests/acceptance/workflow.test.ts";
  const named = "tests/acceptance/named.test.ts";
  const changed = "tests/acceptance/changed.test.ts";
  const mutationChecks = [
    "tests/boundary/filesystem/mutationWorkflow.test.ts",
    "tests/boundary/filesystem/reverseToolsMutationConfig.test.ts",
  ];
  await change(directory, [reader, ...owners, ...mutationChecks, other]);
  await change(directory, [importer], 'import "../support/workflowSteps.js";');
  await change(directory, [named], 'load("ci.yml");');
  const source = `jobs:
  static:
    steps:
      - run: &shared npm ci
      - run: npm run lint
  test-shard:
    steps:
      - run: *shared
  docs:
    steps:
      - run: npm run docs:check
  windows-native-build:
    steps:
      - run: &native npm run build:windows-native
  windows-curated:
    steps:
      - run: *native
`;
  const base = await change(directory, [workflow], source);
  const candidate = source.replace("npm run lint", "npm run lint:fast");
  await change(directory, [workflow], candidate);
  const head = await change(directory, [
    changed,
    "docs/development/testing.md",
  ]);
  const focused = await runPlanScript(directory, base, head, {
    workflowMerge: head,
  });
  expect(focused).toMatchObject({
    workflows: true,
    code: true,
    runtime: true,
    docs: true,
    testSelection: {
      mode: "selected",
      files: [...owners, changed, importer, named].toSorted(),
    },
    testShards: ["1/1"],
  });
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { mode: "full" },
  });
  const repository = gitRepository(directory);
  const selection = (revision: string, merge = revision) =>
    planChanges(
      {
        event: "pull_request",
        full: false,
        skipFull: false,
        base,
        head: revision,
        workflowMerge: merge,
      },
      repository,
    ).testSelection;
  const editedReader = await change(directory, [reader], "export {};\n");
  expect(selection(editedReader)).toEqual(focused.testSelection);
  expect(selection(head, editedReader)).toMatchObject({ mode: "full" });
  await git(directory, ["rm", "--", reader]);
  expect(selection(await commitIndex(directory))).toMatchObject({
    mode: "full",
  });
  await change(directory, [reader]);

  for (const unsafe of [
    candidate.replace("npm ci", "npm install"),
    candidate.replace("*shared", "npm test"),
    candidate.replace("  docs:", "  docs:\n    needs: static"),
    candidate + "  unknown: [",
  ]) {
    const revision = await change(directory, [workflow], unsafe);
    expect(selection(revision)).toMatchObject({ mode: "full" });
    expect(selection(head, revision)).toMatchObject({ mode: "full" });
    expect(selection(revision, head)).toMatchObject({ mode: "full" });
  }
  const native = source.replace(
    "npm run build:windows-native",
    "node --run build:windows-native",
  );
  const uncovered = await change(directory, [workflow], native);
  expect(selection(uncovered)).toMatchObject({ mode: "full" });
  const covered = await change(directory, [windows], "export {};\n");
  const plan = await runPlanScript(directory, base, covered, {
    workflowMerge: covered,
  });
  expect(plan).toMatchObject({
    package: true,
    runtime: true,
    matrix: {
      include: [
        { platform: "linux", architecture: "x64" },
        { platform: "linux", architecture: "arm64" },
        { platform: "darwin", architecture: "arm64" },
      ],
    },
    windowsSuites: ["capabilities", "package", "portable", "typecheck"],
    testSelection: {
      mode: "selected",
      files: [...owners, changed, importer, named].toSorted(),
    },
    testShards: ["1/1"],
  });
  const shared = await change(
    directory,
    [workflow],
    native.replace("*shared", "npm test"),
  );
  expect(selection(shared)).toMatchObject({ mode: "full" });
  expect(selection(covered, shared)).toMatchObject({ mode: "full" });
  await change(directory, [workflow], candidate);
  const mixed = await change(directory, ["src/value.ts"]);
  expect(selection(mixed)).toMatchObject({ mode: "full" });
  expect(selection(head, mixed)).toMatchObject({ mode: "full" });

  const pairedBase = await change(directory, [workflow], source);
  const steps = await change(directory, [workflow], candidate);
  const paired = await change(directory, [
    ".github/workflows/mutation.yml",
    ".github/workflows/pages.yml",
  ]);
  expect(
    await runPlanScript(directory, pairedBase, paired, {
      workflowMerge: paired,
    }),
  ).toMatchObject({
    reverse_tools: true,
    testSelection: {
      mode: "selected",
      files: [...owners, ...mutationChecks, importer, named].toSorted(),
    },
  });
  expect(
    await runPlanScript(directory, pairedBase, paired, {
      workflowMerge: steps,
    }),
  ).toMatchObject({ testSelection: { mode: "full" } });
  const unrelated = await change(directory, [
    ".github/workflows/real-browser.yml",
  ]);
  expect(
    await runPlanScript(directory, pairedBase, unrelated, {
      workflowMerge: unrelated,
    }),
  ).toMatchObject({ testSelection: { mode: "full" } });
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

it("preserves Node path normalization for a literal lane input", async () => {
  const entry = "scripts/read-authored-skill-manifest.mjs";
  for (const path of [
    entry,
    entry + ".old",
    entry + "/",
    entry.replace("/", "//"),
    entry.replace("/", "/./"),
    entry.replace("/", "/nested/../"),
    entry.replace("/", "\\"),
  ]) {
    expect(await classifyPaths([path]), path).toMatchObject({
      website: matchesGlob(path, entry),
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

it("matches every lane input pattern to a tracked file", async () => {
  const files = (await git(repositoryRoot, ["ls-files", "-z"]))
    .split("\0")
    .filter(Boolean);
  const tracked = new Set(files);
  const { CI_LANES, MANUAL_VERIFIERS, AUTOMATIC_VERIFIERS } =
    await loadScopes();
  const patterns = new Set([
    ...Object.values(CI_LANES).flatMap(({ paths, earlyInputs = [] }) => [
      ...paths,
      ...earlyInputs,
    ]),
    ...MANUAL_VERIFIERS,
    ...AUTOMATIC_VERIFIERS,
  ]);
  expect(
    [...patterns].filter((pattern) => {
      if (tracked.has(pattern)) return false;
      const prefix = pattern.split(/[*?[{(!]/u, 1)[0]!;
      return !files.some(
        (file) => file.startsWith(prefix) && matchesGlob(file, pattern),
      );
    }),
  ).toEqual([]);
});

it("selects the real Rizin lane for its gates and every file they import", async () => {
  const root = new URL("../../../", import.meta.url);
  const { jobs } = stepRuns.parse(await readWorkflow("real-rizin.yml"));
  const gates = workflowTestPaths(jobs["real-rizin"]?.steps ?? []);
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
  const plan = await classifyPaths([
    ...readmes,
    ...translated,
    "docs/guide.md",
    "AGENTS.md",
    "CONTRIBUTING.md",
  ]);
  expect(plan).toMatchObject({
    code: false,
    package: false,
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

it("keeps a portable CI reporter on static checks and portable tests", async () => {
  const plan = await classifyPaths(["scripts/ci/test-report.mjs"]);
  const { CI_FLAGS } = await loadScopes();
  expect(plan.code).toBe(true);
  for (const flag of CI_FLAGS)
    if (flag !== "code") expect(plan[flag]).toBe(false);
});

it("selects package verification and reconstruction readiness for changes to the complete Evidence client", async () => {
  expect(
    await classifyPaths(["scripts/lib/complete-evidence.mjs"]),
  ).toMatchObject({
    code: true,
    package: true,
    readiness: true,
  });
});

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
  [
    "scripts/lib/canonical-output-schema.mjs",
    [
      "android_cli_mcp",
      "apple",
      "packet_capture",
      "signal_recording",
      "browser",
      "apk_signature",
      "ghidra_bridge",
      "go_binary",
    ],
  ],
  [
    "scripts/lib/artifact-e2e.mjs",
    ["android_cli_mcp", "apple", "browser", "go_binary"],
  ],
])(
  "selects hosted consumers of shared verifier input %s",
  async (path, lanes) => {
    const plan = await classifyPaths([path]);
    const { CI_FLAGS } = await loadScopes();
    expect(CI_FLAGS.filter((flag) => plan[flag] === true).sort()).toEqual(
      ["code", "runtime", ...lanes].sort(),
    );
    expect(plan.appleSuites).toEqual(["tests", "formats"]);
  },
);

const fixtureLifecycleLanes = {
  apple: true,
  binary_layout: true,
  browser: true,
  evm: true,
  apk_signature: true,
  javascript_recovery: true,
  recorded_crash: true,
  ghidra_bridge: true,
  packet_capture: true,
  signal_recording: true,
  web_network: true,
  agentenv: true,
  go_binary: true,
  android_cli_mcp: true,
};

it.each([
  "scripts/rea.mjs",
  "scripts/lib/cli-compiled-runtime.mjs",
  "scripts/lib/cli-dispatch.mjs",
  "scripts/lib/cli-process-environment.mjs",
  "scripts/lib/runtime-admission.mjs",
  "scripts/lib/runtime-admission.d.mts",
])("routes hosted source-launcher consumers for %s", async (path) => {
  expect(await classifyPaths([path])).toMatchObject({
    code: true,
    runtime: true,
    package: true,
    readiness: true,
    agentenv: true,
    android_cli_mcp: true,
    apple: true,
    appleSuites: expect.arrayContaining(["formats"]),
    apk_signature: true,
    binary_layout: true,
    browser: true,
    evm: true,
    ghidra_bridge: true,
    go_binary: true,
    javascript_recovery: true,
    packet_capture: true,
    recorded_crash: false,
    signal_recording: true,
    web_network: true,
    web_runtime: true,
    web_source_map: true,
  });
});

it.each([
  ["scripts/fixtures/apple/macos-bundle.mjs", { apple: true }],
  ["scripts/lib/verifier-artifact-scope.mjs", { apple: true }],
  [
    "scripts/lib/verifier-cleanup.mjs",
    {
      ...fixtureLifecycleLanes,
      web_runtime: true,
      web_source_map: true,
    },
  ],
  ["scripts/lib/verifier-file-sha256.mjs", { apple: true }],
  ["scripts/lib/verifier-fixture.mjs", fixtureLifecycleLanes],
  ["scripts/lib/fixture-download.mjs", { apple: false, browser: false }],
  ["tests/conformance/interface-builder/Main.xib", { apple: true }],
  ["tests/conformance/interface-builder/fixture.c", { apple: true }],
  ["tests/conformance/native/Assets.xcassets/Contents.json", { apple: true }],
  [
    "tests/conformance/native/Assets.xcassets/FixtureColor.colorset/Contents.json",
    { apple: true },
  ],
  ["tests/conformance/native/dispatch.m", { apple: true }],
  ["tests/conformance/native/dispatch.swift", { apple: true }],
  ["tests/conformance/native/keyed-archive.swift", { apple: true }],
  ["tests/conformance/native/keyed-archive-integers.swift", { apple: true }],
  ["tests/conformance/native/keyed-archive-uid-root.swift", { apple: true }],
  ["tests/conformance/native/keyed-archive-hierarchy.swift", { apple: false }],
])(
  "routes hosted artifact and fixture verifiers for %s",
  async (path, expected) => {
    const plan = await classifyPaths([path]);
    expect(plan).toMatchObject(expected);
    if (expected.apple) expect(plan.appleSuites).toContain("formats");
  },
);

it.each([
  ["src/resources/AnalysisCleanupLease.ts", true],
  ["scripts/lib/verifier-cleanup.mjs", true],
  ["scripts/lib/verifier-fixture.mjs", true],
  ["scripts/verify-go-binary.mjs", true],
  ["scripts/lib/verifier-run.mjs", true],
  ["scripts/lib/release-package-canary.mjs", false],
])("routes real Go verification for %s", async (path, selected) => {
  expect(await classifyPaths([path])).toMatchObject({ go_binary: selected });
});

it("selects PR CI health tests while preserving the full suite for shared CI inputs", async ({
  onTestFinished,
}) => {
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
  const checked = [
    "src/process/ExecFileOutput.test.ts",
    "tests/boundary/mcp/gdbCancellationMcp.test.ts",
    "tests/boundary/pcap/pcapProviderWindowsStubs.test.ts",
    "tests/boundary/providers/RizinDecoderInputs.test.ts",
  ];
  const unrelated = "tests/acceptance/unrelated.test.ts";
  const base = await change(directory, [
    ...owners,
    ...checked,
    unrelated,
    shared,
    ...reporter,
  ]);
  const head = await change(directory, reporter, "Reporter update\n");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    code: true,
    runtime: false,
    testSelection: { mode: "selected", files: owners, shards: 1 },
    testShards: ["1/1"],
  });
  const output = join(directory, "scope-output");
  const builtOutput = await readFile(output, "utf8");
  const inputs = [...owners, ...checked, "docs/readme/README_zh.md"];
  expect(
    await sparseCheckoutFiles(
      await createTestTempDirectory("rea-health-checkout-", onTestFinished),
      ["/*", shardCheckout(builtOutput)].join("\n"),
      [...inputs, unrelated, "docs/development/testing.md"],
    ),
  ).toEqual(inputs.toSorted());
  expect(builtOutput).toContain("test_source_checkout=\n");
  expect(
    await runPlanScript(directory, base, head, { full: true }),
  ).toMatchObject({
    testSelection: { mode: "full" },
  });
  const fullOutput = await readFile(output, "utf8");
  expect(fullOutput).toContain("test_shard_checkout=\n");
  expect(fullOutput).toContain("test_source_checkout=\n");
  const mixed = await change(directory, [shared], "Shared update\n");
  expect(await runPlanScript(directory, base, mixed)).toMatchObject({
    testSelection: { mode: "full", reason: "Shared boundary: " + shared },
    testShards: expect.arrayContaining(["10/10"]),
  });
});

it("keeps nested test inputs, provider references and Windows files in selected checkouts", async ({
  onTestFinished,
}) => {
  const { directory } = await fixture();
  const nested = Object.values(SELECTION_TEST_FIXTURES);
  const windows = [
    "src/process/capture/FilesystemSnapshot.test.ts",
    "tests/process-global/portableInventory.test.ts",
    "tests/evaluation/package/nativeAotDiagnostics.test.ts",
  ];
  const unrelated = [
    "src/domain/unrelated.test.ts",
    "tests/boundary/mcp/example.test.ts",
    "tests/composition/example.test.ts",
  ];
  const base = await change(directory, [...windows, ...nested, ...unrelated]);
  const selected = [
    "src/domain/selected.test.ts",
    "tests/boundary/process/packageNoticeLinks.test.ts",
    "tests/conformance/cursorPlugin.test.ts",
    "tests/conformance/providerCapabilityConformance.test.ts",
    "tests/evaluation/ciTestSelection.test.ts",
    "tests/evaluation/providerLifecycleCoverage.test.ts",
    "tests/process-global/curatedWindowsLane.test.ts",
  ];
  const head = await change(directory, selected);
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { mode: "selected", files: selected },
  });
  const output = join(directory, "scope-output");
  const rules = shardCheckout(await readFile(output, "utf8"));
  const inputs = [
    ...selected,
    ...nested,
    ...windows,
    "assets/rea-plugin.png",
    ".cursor-plugin/plugin.json",
    "licenses/npm-runtime-notices.txt",
    "docs/getting-started/installation.md",
    "src/adb/AdbCommand.test.ts",
    "tests/boundary/mcp/adbDeviceProperties.test.ts",
  ];
  expect(
    await sparseCheckoutFiles(
      await createTestTempDirectory("rea-inventory-checkout-", onTestFinished),
      ["/*", rules].join("\n"),
      [
        ...inputs,
        ...unrelated,
        "CHANGELOG.md",
        "docs/readme/README_zh.md",
        "docs/verification/analysis-efficiency/mcp-integer-allocation.json",
      ],
    ),
  ).toEqual(inputs.toSorted());
});

it("keeps platform checks without packaging for fast CI routing edits", async () => {
  const { directory, base } = await fixture();
  const scripts = [
    "scripts/ci/scopes.mjs",
    "scripts/ci/change-plan.mjs",
    "scripts/ci/change-plan.d.mts",
    "scripts/ci/test-selection.mjs",
    "scripts/ci/test-selection.d.mts",
    "scripts/ci/test-plan.mjs",
    "scripts/ci/test-plan.d.mts",
    "scripts/ci/test-owners.mjs",
    "scripts/ci/test-references.mjs",
    "scripts/ci/darwin-gate-candidates.mjs",
    "scripts/ci/darwin-gated-tests.mjs",
    "scripts/ci/cache-retention.mjs",
  ];
  const head = await change(directory, [
    ...scripts,
    ".github/workflows/cache-retention.yml",
    "CHANGELOG.md",
    "docs/development/testing.md",
    "docs/testing-lanes.md",
    "tests/evaluation/ciTestSelection.test.ts",
  ]);
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    runtime: false,
    package: false,
    workflows: true,
    docs: true,
    apple: true,
    appleSuites: ["tests", "formats"],
    testSelection: { mode: "full" },
  });
  expect(await classify(directory, base, head, "push")).toMatchObject({
    runtime: true,
  });
  expect(
    await classify(directory, base, head, "pull_request", true),
  ).toMatchObject({ runtime: true });
  const mixed = await change(directory, ["README.md"]);
  expect(await classify(directory, base, mixed)).toMatchObject({
    runtime: true,
  });
  const entry = await change(directory, ["scripts/ci/plan.mjs"]);
  expect(await classify(directory, mixed, entry)).toMatchObject({
    runtime: true,
  });
  const packaged = await change(
    directory,
    [
      "scripts/ci/test-selection.mjs",
      "tests/boundary/mcp/packageCatalogVerification.test.ts",
    ],
    "Package check update\n",
  );
  expect(await classify(directory, entry, packaged)).toMatchObject({
    runtime: true,
    package: true,
  });
  await git(directory, ["rm", "--", "scripts/ci/cache-retention.mjs"]);
  const removed = await commitIndex(directory);
  expect(await classify(directory, packaged, removed)).toMatchObject({
    runtime: true,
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

it("keeps native tests without format verifiers for an isolated Ghidra test gate", async () => {
  const { directory } = await fixture();
  const source = "src/ghidra/GhidraJavaOptions.ts";
  const test = "tests/boundary/providers/ghidra/ghidraJavaLaunch.test.ts";
  await change(directory, [test], macOSTest);
  const base = await change(directory, [source]);
  const head = await change(directory, [source, "CHANGELOG.md"], "updated\n");
  expect(await classify(directory, base, head)).toMatchObject({
    apple: true,
    appleTestFiles: [test],
    appleSuites: ["tests"],
    selectApplePackagedTests: false,
    testSelection: { mode: "selected", files: [test] },
    typedLintFiles: [source],
  });
  await rm(join(directory, source));
  const removed = await commit(directory);
  expect(await classify(directory, base, removed)).toMatchObject({
    appleTestFiles: [test],
    appleSuites: ["tests", "formats"],
    testSelection: { mode: "selected", files: [test] },
    typedLintFiles: [],
  });
});

it("keeps packaged bridge coverage and both native phases for a Java-only Ghidra change", async () => {
  const { directory } = await fixture();
  const test = "tests/boundary/cli/ghidraJavaDoctor.test.ts";
  const packaged = [
    "tests/boundary/process/packedBridgeVerification.test.ts",
    "tests/boundary/process/packageTarListing.test.ts",
    "tests/conformance/package/packedTarListing.test.ts",
  ];
  await change(directory, packaged, portableTest);
  const base = await change(directory, [test], macOSTest);
  const head = await change(directory, ["bridge/ghidra/ReaGhidraBridge.java"]);
  expect(await classify(directory, base, head)).toMatchObject({
    apple: true,
    appleTestFiles: [test],
    appleSuites: ["tests"],
    testSelection: { mode: "selected", files: [test, ...packaged].sort() },
  });
});

it.each([
  "src/cli/cliResultOutput.ts",
  "tests/acceptance/inesContainer.test.ts",
  "src/domain/inesContainer.ts",
  "tests/conformance/native/dispatch.swift",
  ".github/workflows/ci.yml",
])("keeps Apple formats when a Ghidra change also touches %s", async (path) => {
  const { directory, base } = await fixture();
  await change(
    directory,
    ["tests/boundary/cli/ghidraJavaDoctor.test.ts"],
    macOSTest,
  );
  const head = await change(directory, [
    "src/ghidra/GhidraJavaOptions.ts",
    path,
  ]);
  expect(await classify(directory, base, head)).toMatchObject({
    apple: true,
    appleSuites: ["tests", "formats"],
  });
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
  const checkout = z
    .string()
    .parse(/^test_windows_checkout=(.*)$/mu.exec(outputs)?.[1]);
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
    checkout: checkout && z.string().parse(JSON.parse(checkout)),
    confirmed: parseTestSelection(
      confirmed.stdout.trim().slice("selection=".length),
    ),
  };
}

it("uses the same checked-out test for selection and platform gates", async () => {
  const { directory } = await fixture();
  const source = "src/example/Probe.ts";
  const test = "tests/boundary/filesystem/probe[mac].test.ts";
  const base = await change(directory, [source]);
  const head = await change(directory, [test], portableTest);
  await change(directory, [test], macOSTest);
  const repository = gitRepository(directory);
  const revisions: string[] = [];
  const lookups: string[][] = [];
  const plan = planChanges(
    { event: "pull_request", base, head, full: false, skipFull: false },
    {
      ...repository,
      listFiles(revision, paths) {
        if (revision === head) lookups.push([...paths]);
        return repository.listFiles(revision, paths);
      },
      fileSnapshot(revision) {
        const snapshot = repository.fileSnapshot(revision);
        return {
          ...snapshot,
          read(paths) {
            if (paths.includes(test)) revisions.push(revision);
            return snapshot.read(paths);
          },
        };
      },
      readFiles(revision, paths) {
        if (paths.includes(test)) revisions.push(revision);
        return repository.readFiles(revision, paths);
      },
    },
  );
  expect(plan.testSelection).toMatchObject({ mode: "selected", files: [test] });
  expect(plan.appleTestFiles).toEqual([test]);
  expect(lookups).toEqual([[test]]);
  expect(revisions).toEqual(["HEAD", head]);
});

it.each([
  ["possibly lossy", ["tests/\uFFFD.test.ts"]],
  [
    "oversized",
    Array.from(
      { length: 100 },
      (_, i) => `tests/${"長".repeat(30)}${i}.test.ts`,
    ),
  ],
] as const)("keeps the full inventory for %s test paths", (_, files) => {
  const plan = planChanges(
    {
      event: "push",
      base: PATH_BASE,
      head: PATH_HEAD,
      full: false,
      skipFull: false,
    },
    {
      ...gitRepository(),
      isAncestor: () => true,
      changedFiles: () => files,
      listFiles(revision, paths) {
        expect(revision).toBe(PATH_HEAD);
        expect(paths).toEqual([]);
        return files;
      },
      readFiles: (_, paths) => new Map(paths.map((path) => [path, macOSTest])),
    },
  );
  expect(plan.apple).toBe(true);
});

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
    checkout: ["!/**/*.test.ts", "/" + portable, "/" + windows].join("\n"),
    confirmed: { mode: "selected", files: [windows], shards: 1 },
  });
});

it.each([
  ["tshark-stub.cmd", true],
  ["capinfos-stub.cmd", true],
  ["tshark-stub.sh", false],
  ["capinfos-stub.sh", false],
] as const)("routes %s changes to its test host", async (stub, windows) => {
  const { directory } = await fixture();
  const suites = [
    "tests/boundary/pcap/pcapProviderCrossPlatform.test.ts",
    "tests/boundary/pcap/pcapProviderWindowsStubs.test.ts",
  ];
  const path = "tests/fixtures/pcap/" + stub;
  for (const suite of suites)
    await change(
      directory,
      [suite],
      await readFile(join(repositoryRoot, suite), "utf8"),
    );
  const base = await change(directory, [path]);
  const head = await change(directory, [path], "updated fixture");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    package: false,
    packet_capture: !windows,
    signal_recording: false,
    windowsTestFiles: windows ? suites : [],
    ...(windows ? { testSelection: { mode: "selected", files: suites } } : {}),
  });
  if (windows)
    expect(await confirmWindowsCandidates(directory)).toMatchObject({
      confirmed: { mode: "selected", files: suites, shards: 1 },
    });
});

it.each([
  ["inspectConfiguredPcapStubs.ts", true],
  ["offlineHttpCapture.ts", true],
  ["README.md", false],
])(
  "routes packet capture fixture %s to hosted verification",
  async (file, selected) => {
    expect(await classifyPaths([`tests/fixtures/pcap/${file}`])).toMatchObject({
      packet_capture: selected,
      signal_recording: false,
    });
  },
);

const windowsOnlyTest =
  'it.skipIf(process.platform !== "win32")("runs on Windows", () => {});\n';

it("retains affected Windows tests alongside package verification", async () => {
  const { directory } = await fixture();
  const windows = "tests/boundary/filesystem/windowsProbe.test.ts";
  const curated = "src/process/WindowsBatchCommand.test.ts";
  await change(directory, [curated], portableTest);
  const base = await change(directory, [".nvmrc"], "24.22.0\n");
  await change(directory, [".nvmrc"], "24.22.1\n");
  const head = await change(
    directory,
    [windows],
    portableTest + windowsOnlyTest,
  );

  expect(await runPlanScript(directory, base, head)).toMatchObject({
    package: true,
    windowsSuites: ["capabilities", "package", "portable", "typecheck"],
    testSelection: { mode: "full" },
    windowsTestFiles: [windows],
  });
  const { checkout, confirmed } = await confirmWindowsCandidates(directory);
  expect(confirmed).toMatchObject({
    mode: "selected",
    files: [windows],
    shards: 1,
  });
  expect(checkout.split("\n")).toEqual(
    expect.arrayContaining(["/" + curated, "/" + windows]),
  );
});

it("skips SQLite runtimes only for selected tests outside the compatibility suites", async () => {
  const { directory, base } = await fixture();
  const paths = [
    "src/domain/jsonValue.test.ts",
    "src/sqlite/SqliteDatabaseFailures.test.ts",
  ];
  const tests = await change(directory, paths, portableTest);
  expect(await classify(directory, base, tests)).toMatchObject({
    code: true,
    sqlite: false,
    testSelection: { mode: "selected", files: paths },
  });
  expect(
    await classify(directory, base, tests, "pull_request", true),
  ).toMatchObject({ sqlite: true });
  const mixed = await change(directory, ["tests/fixtures/deferred.ts"]);
  expect(await classify(directory, base, mixed)).toMatchObject({
    sqlite: true,
  });
});

it.each([
  "src/application/sqlite/SqliteDatabaseService.test.ts",
  "tests/boundary/sqlite/sqliteDatabaseCleanup.test.ts",
  "tests/acceptance/sqliteDatabaseCli.test.ts",
  "tests/boundary/mcp/serverLifecycleMcp.test.ts",
])("keeps SQLite runtimes for selected suite input %s", async (path) => {
  const { directory, base } = await fixture();
  const head = await change(directory, [path], portableTest);
  expect(await classify(directory, base, head)).toMatchObject({
    sqlite: true,
    testSelection: { mode: "selected", files: [path] },
  });
});

it("keeps installed packages, the Windows compiler and affected tests on selected test-only PRs", async () => {
  const { directory, base } = await fixture();
  const path = "src/windows/WindowsOwnedProcess.test.ts";
  const head = await change(directory, [path], portableTest + windowsOnlyTest);
  const suites = ["capabilities", "package", "typecheck"];
  const plan = await runPlanScript(directory, base, head);
  expect(plan).toMatchObject({
    runtime: true,
    package: true,
    testSelection: { mode: "selected", files: [path] },
    windowsTestFiles: [path],
    windowsSuites: suites,
  });
  expect(plan.matrix).toEqual({
    include: [{ os: "ubuntu-latest", platform: "linux", architecture: "x64" }],
  });
  const outputs = await readFile(join(directory, "scope-output"), "utf8");
  expect(outputs).toContain(`windows_suites=${JSON.stringify(suites)}\n`);
  expect(outputs).toContain(`matrix=${JSON.stringify(plan.matrix)}\n`);
  const full = await classify(directory, base, head, "pull_request", true);
  expect(full.windowsSuites).toEqual([
    "capabilities",
    "package",
    "portable",
    "typecheck",
  ]);
  expect(full.matrix).toHaveProperty("include.length", 4);
});

it("keeps native test phases and installed packages when selected tests change with their helpers", async () => {
  const { directory } = await fixture();
  const test = "src/windows/WindowsOwnedProcess.test.ts";
  const helper = "tests/support/probe.ts";
  const input = "tests/fixtures/probe/input.ts";
  const owned = "tests/fixtures/ines.ts";
  const base = await change(directory, [owned], "export const ines = false;");
  await change(directory, [input], "export const probe = true;");
  await change(
    directory,
    [helper],
    'import "../fixtures/probe/input.js";\nimport "../fixtures/ines.js";',
  );
  const head = await change(
    directory,
    [test],
    'import "../../tests/support/probe.js";\n' + windowsOnlyTest + macOSTest,
  );
  expect(await classify(directory, base, head)).toMatchObject({
    package: true,
    matrix: { include: [{ platform: "linux", architecture: "x64" }] },
    testSelection: { mode: "selected", files: [test] },
    appleTestFiles: [test],
    appleSuites: ["tests"],
    selectApplePackagedTests: true,
    windowsTestFiles: [test],
    windowsSuites: ["capabilities", "package", "typecheck"],
    advertisedSchemaChecks: false,
  });
  const mixed = await change(directory, [owned], "export const ines = true;");
  expect(await classify(directory, base, mixed)).toMatchObject({
    testSelection: { mode: "selected", files: [test] },
    appleSuites: ["tests", "formats"],
    selectApplePackagedTests: false,
    windowsSuites: ["capabilities", "package", "portable", "typecheck"],
    advertisedSchemaChecks: true,
  });
});

it("does not credit an unrelated package test for an untraced support helper", async () => {
  const { directory, base } = await fixture();
  const helper = "tests/support/unrelated.ts";
  await change(directory, [helper], "export const value = 1;");
  const head = await change(
    directory,
    ["src/windows/WindowsOwnedProcess.test.ts"],
    macOSTest,
  );
  expect(await classify(directory, base, head)).toMatchObject({
    testSelection: {
      mode: "full",
      reason: `Input is not traced to tests: ${helper}`,
    },
    appleSuites: ["tests", "formats"],
    windowsSuites: ["capabilities", "package", "portable", "typecheck"],
    advertisedSchemaChecks: true,
  });
});

it("retains all package hosts on mixed, removed and host-specific test inputs", async () => {
  const { directory } = await fixture();
  const base = await change(
    directory,
    ["tests/boundary/filesystem/ciTestProjects.test.ts"],
    portableTest,
  );
  const path = "src/windows/WindowsOwnedProcess.test.ts";
  await change(directory, [path], portableTest);
  const ci = stepRuns.parse(await readWorkflow());
  const hostTests = (ci.jobs["package-e2e"]?.steps ?? [])
    .flatMap((step) => step.run?.split(/\s+/) ?? [])
    .filter((token) => token.endsWith(".test.ts"));
  expect(hostTests.length).toBeGreaterThan(0);
  const checkHosts = async (from: string, head: string) => {
    const plan = await classify(directory, from, head);
    expect(plan.windowsSuites).toEqual([
      "capabilities",
      "package",
      "portable",
      "typecheck",
    ]);
    expect(plan.matrix).toHaveProperty("include.length", 3);
    return plan;
  };
  for (const test of hostTests) {
    const previous = await change(directory, [test], portableTest);
    await checkHosts(base, previous);
    await rm(join(directory, test));
    await commit(directory);
  }
  const mixed = await change(directory, ["README.md"]);
  await checkHosts(base, mixed);
  await rename(
    join(directory, path),
    join(directory, "src/windows/moved.test.ts"),
  );
  const renamed = await checkHosts(mixed, await commit(directory));
  expect(renamed.testSelection).toMatchObject({ mode: "selected" });
});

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
    windowsSuites: ["capabilities"],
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
      checkout: "",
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

it("focuses Nix checks while keeping direct Apple and package coverage", async () => {
  const { directory } = await fixture();
  const owners = [
    "tests/boundary/filesystem/ciBuildArchives.test.ts",
    "tests/boundary/filesystem/nixRegistration.test.ts",
    "tests/boundary/filesystem/nixToolchain.test.ts",
    "tests/boundary/filesystem/nixWorkflow.test.ts",
  ];
  const reader = "tests/evaluation/installation.test.ts";
  await change(directory, [".github/workflows/nix.yml", ...owners]);
  const base = await change(
    directory,
    [reader],
    'readFile("docs/getting-started/installation.md");\n' + macOSTest,
  );
  const head = await change(directory, [
    "nix/test-home-manager.nix",
    "CONTRIBUTING.md",
    "docs/getting-started/installation.md",
  ]);
  expect(await classify(directory, base, head)).toMatchObject({
    code: true,
    runtime: false,
    apple: true,
    appleTestFiles: [reader],
    appleSuites: ["selected"],
    testSelection: { mode: "selected", files: [...owners, reader] },
  });
  expect(await classify(directory, base, head, "push")).toMatchObject({
    runtime: true,
  });
  const direct = await change(directory, [
    "tests/boundary/filesystem/inesArtifact.test.ts",
  ]);
  expect(await classify(directory, base, direct)).toMatchObject({
    runtime: false,
    apple: true,
    appleTestFiles: [],
    appleSuites: ["tests", "formats"],
    testSelection: { mode: "selected" },
  });
  const packaged = await change(directory, [
    "tests/boundary/mcp/packageCatalogVerification.test.ts",
  ]);
  expect(await classify(directory, base, packaged)).toMatchObject({
    runtime: true,
    package: true,
  });
  await git(directory, ["rm", "--", "nix/test-home-manager.nix"]);
  const removed = await commitIndex(directory);
  expect(await classify(directory, packaged, removed)).toMatchObject({
    runtime: true,
    testSelection: { mode: "full" },
  });
});

it("keeps test-only Apple selection off runtime changes and full PRs", async () => {
  const { directory } = await fixture();
  const test = "tests/boundary/filesystem/inesArtifact.test.ts";
  const source = "src/domain/inesContainer.ts";
  const helper = "tests/support/inesProbe.ts";
  const base = await change(directory, [helper], "export const value = 1;");
  const head = await change(
    directory,
    [test],
    'import "../../../src/domain/inesContainer.js";\nimport "../../support/inesProbe.js";\nit.skipIf(process.platform === "linux")("runs", () => {});\n',
  );
  expect(await classify(directory, base, head)).toMatchObject({
    apple: true,
    appleTestFiles: [],
    appleSuites: ["selected"],
    selectApplePackagedTests: false,
  });
  const helpers = await change(directory, [helper], "export const value = 2;");
  const runtimeHead = await change(directory, [source]);
  expect(await runPlanScript(directory, base, helpers)).toMatchObject({
    apple: true,
    appleTestFiles: [],
    appleSuites: ["tests"],
    selectApplePackagedTests: true,
    testSelection: { mode: "selected", files: [test] },
  });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toContain(
    "select_apple_packaged_tests=true\n",
  );
  expect(await classify(directory, base, runtimeHead)).toMatchObject({
    apple: true,
    appleSuites: ["tests", "formats"],
    selectApplePackagedTests: false,
    testSelection: { mode: "selected", files: [test] },
  });
  expect(
    await runPlanScript(directory, base, helpers, { full: true }),
  ).toMatchObject({
    appleSuites: ["tests", "formats"],
    selectApplePackagedTests: false,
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
    "src/application/binaryDiagnostics/ElfDebugLinkService.ts",
    ["tests/acceptance/elfDebugLinkCli.test.ts"],
  ],
  [
    "src/domain/il2cpp/il2cppMetadata.ts",
    ["tests/boundary/cli/artifactInputLimits.test.ts"],
  ],
  [
    "src/il2cpp/Il2cppMetadataProvider.ts",
    ["tests/boundary/cli/artifactInputLimits.test.ts"],
  ],
  [
    "src/artifacts/ArArtifactReader.ts",
    [
      "tests/boundary/filesystem/arArchiveExtraction.test.ts",
      "tests/boundary/providers/native/artifactProvider.containerRegions.test.ts",
    ],
  ],
  [
    "src/vsix/VsixPackageParser.ts",
    [
      "tests/acceptance/vsixPackageCli.test.ts",
      "tests/boundary/mcp/vsixPackageMcp.test.ts",
    ],
  ],
  [
    "src/artifacts/tar/TarArtifactReader.ts",
    [
      "tests/boundary/mcp/tarArchiveMcp.test.ts",
      "tests/boundary/providers/native/artifactProvider.containerRegions.test.ts",
    ],
  ],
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
  [
    "src/artifacts/KubernetesAuditLogArtifactReader.ts",
    ["tests/acceptance/kubernetesAuditLogCli.test.ts"],
  ],
  [
    "src/domain/firmware/devicetreeParser.ts",
    ["tests/acceptance/devicetreeCli.test.ts"],
  ],
  [
    "src/native/debugMap/DelphiMapParser.ts",
    ["tests/acceptance/delphiMapCliMcp.test.ts"],
  ],
  [
    "src/application/wasm/WasmInterfaceComparisonService.ts",
    ["tests/acceptance/wasmInterfaceComparison.test.ts"],
  ],
] as const)(
  "keeps explicit runtime consumers selected when %s changes",
  async ([input, consumers]) => {
    const { directory } = await fixture();
    const producer = "tests/boundary/filesystem/explicitOwnerProducer.test.ts";
    const module = input.replace(/\.ts$/u, ".js");
    await change(directory, [producer], `import "../../../${module}";\n`);
    const base = await change(directory, [input, ...consumers]);
    const head = await change(directory, [input], "Producer update\n");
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

it("runs the full portable suite for shared JSON sizing changes", async () => {
  const path = "src/domain/jsonValueByteLength.ts";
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
});

it("selects the tests a pull request affects and runs everything when it cannot decide", async ({
  onTestFinished,
}) => {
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
    "tests/boundary/filesystem/example.test.ts",
    imports("../../../src/evm/Example.js"),
  );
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
    "tests/boundary/filesystem/example.test.ts",
    "tests/composition/helped.test.ts",
    "tests/conformance/named.test.ts",
  ];
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { version: 3, mode: "selected", files: selected, shards: 1 },
    testShards: ["1/1"],
  });
  const output = await readFile(join(directory, "scope-output"), "utf8");
  expect(output).toContain("test_mode=selected\n");
  expect(
    await sparseCheckoutFiles(
      await createTestTempDirectory("rea-mixed-checkout-", onTestFinished),
      ["/*", shardCheckout(output)].join("\n"),
      [
        ...selected,
        "tests/boundary/mcp/adbDeviceProperties.test.ts",
        "src/adb/AdbCommand.test.ts",
        "src/domain/unrelated.test.ts",
        "tests/acceptance/unrelated.test.ts",
      ],
    ),
  ).toEqual(selected.toSorted());
  expect(output).toContain("test_source_checkout=\n");
  expect(output).toContain("test_shard_job=test-shard\n");
  expect(output).toContain('test_shards=["1/1"]\n');
  expect(output).toContain("test_x64_checkout=\n");
  const checkout = JSON.stringify(
    ["!/src/*/", "!/tests/*/", ...selected.map((path) => `/${path}`)].join(
      "\n",
    ),
  );
  expect(output).toContain(`test_report_checkout=${checkout}\n`);

  expect(
    await runPlanScript(directory, base, head, { full: true }),
  ).toMatchObject({
    testSelection: { version: 3, mode: "full" },
    testShards: expect.arrayContaining(["12/12"]),
  });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toContain(
    "test_x64_checkout=\n",
  );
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

it("starts a verified single source shard before build", async () => {
  const { directory, base } = await fixture();
  const source = "src/domain/Item.test.ts";
  const head = await change(directory, [source], "export {};\n");
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    testSelection: { mode: "selected", files: [source], shards: 1 },
  });
  const output = await readFile(join(directory, "scope-output"), "utf8");
  expect(output).toContain("test_shard_job=test-shard-source\n");
});

it("keeps shard and report checkouts broad for symlinks and sparse pattern characters", async () => {
  const { directory, base } = await fixture();
  const source = join(directory, ".git", "target");
  await writeFile(source, "provider.ts");
  const blob = (await git(directory, ["hash-object", "-w", source])).trim();
  let parent = base;
  for (const [mode, path] of [
    ["120000", "tests/composition/link.test.ts"],
    ["100644", "tests/composition/[item].test.ts"],
  ] as const) {
    await git(directory, [
      "update-index",
      "--add",
      "--cacheinfo",
      `${mode},${blob},${path}`,
    ]);
    const head = await commitIndex(directory);
    expect(await runPlanScript(directory, parent, head)).toMatchObject({
      testSelection: { mode: "selected", files: [path] },
    });
    const output = await readFile(join(directory, "scope-output"), "utf8");
    expect(output).toContain("test_report_checkout=\n");
    expect(output).toContain("test_shard_checkout=\n");
    expect(output).toContain("test_shard_job=test-shard\n");
    parent = head;
  }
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
  const expectedShadow = {
    version: 1,
    sha: wide,
    files: [...many].sort(),
  };
  expect(
    JSON.parse(
      await readFile(
        join(directory, ".git", "test-selection-shadow.json"),
        "utf8",
      ),
    ),
  ).toEqual(expectedShadow);

  const worktree = join(directory, "linked-checkout");
  await git(directory, ["worktree", "add", "--detach", worktree, wide]);
  const linkedPlan = await runPlanScript(worktree, base, wide);
  expect(linkedPlan.testSelection).toEqual(activeSelection);
  const linkedOutput = await readFile(join(worktree, "scope-output"), "utf8");
  expect(/^test_shadow=(.*)$/mu.exec(linkedOutput)?.[1]).toBe("true");
  const worktreeShadow = (
    await git(worktree, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "test-selection-shadow.json",
    ])
  ).trimEnd();
  expect(JSON.parse(await readFile(worktreeShadow, "utf8"))).toEqual(
    expectedShadow,
  );
  const capped = await commitTests(many.slice(0, 101), "// edited\n");
  expect(await runPlanScript(directory, wide, capped)).toMatchObject({
    package: false,
    testSelection: { mode: "selected" },
    testShards: ["1/3", "2/3", "3/3"],
  });
  const sourceOutput = await readFile(join(directory, "scope-output"), "utf8");
  expect(sourceOutput).toContain("test_shard_job=test-shard\n");
  expect(sourceOutput).toContain("test_source_checkout=\n");
  expect(shardCheckout(sourceOutput).split("\n")).toEqual([
    "!/**/*.test.ts",
    "!/CHANGELOG.md",
    "!/assets/rea-plugin.png",
    "!/.cursor-plugin/",
    "!/licenses/",
    "!/docs/readme/",
    "!/docs/verification/analysis-efficiency/",
    "!/docs/development/",
    "!/docs/getting-started/",
    "!/docs/providers/",
    "!/docs/reference/",
    "!/tests/fixtures/cli-parity/",
    "!/tests/support/analysis-efficiency/",
    ...many
      .slice(0, 101)
      .toSorted()
      .map((file) => "/" + file),
  ]);
  for (const [count, shards] of [
    [100, ["1/1"]],
    [101, ["1/2", "2/2"]],
    [400, ["1/4", "2/4", "3/4", "4/4"]],
  ] as const) {
    const paths = [
      "src/windows/WindowsOwnedProcess.test.ts",
      ...many.slice(0, count - 1),
    ];
    const head = await commitTests(paths, portableTest);
    expect(await classify(directory, capped, head)).toMatchObject({
      package: true,
      testSelection: {
        mode: "selected",
        files: paths.toSorted(),
        shards: shards.length,
      },
      testShards: shards,
    });
  }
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
const reverseToolsMutationConfig = ts.getParsedCommandLineOfConfigFile(
  join(repositoryRoot, "tsconfig.reverse-tools-mutation.json"),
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
    "tests/fixtures/canonicalOutputSchema.ts",
    ...reverseToolsVitestInputs,
    ...reverseToolsMutationConfig.fileNames.map((path) =>
      relative(repositoryRoot, path).split(sep).join("/"),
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

it("keeps the mutation checker and both suites in the same checkout as their preflight", async ({
  onTestFinished,
}) => {
  const checkout = async (filename: string, name: string) => {
    const { jobs } = stepRuns.parse(await readWorkflow(filename));
    return jobs[name]?.steps?.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )?.with;
  };
  const sweep = await checkout("mutation.yml", "mutation");
  expect(await checkout("ci.yml", "reverse-tools-quality")).toEqual(sweep);
  expect(sweep?.["sparse-checkout-cone-mode"]).toBe(false);
  const inputs = [
    ...reverseToolsInputs,
    ".nvmrc",
    ".npmrc",
    "package.json",
    "package-lock.json",
    ".github/actions/npm-cache/action.yml",
    ".github/actions/portable-build-cache/action.yml",
    "stryker.config.mjs",
    "stryker.semantics.config.mjs",
    "vitest.reverse-tools.config.ts",
    "vitest.reverse-tools-semantics.config.ts",
    "tsconfig.reverse-tools-mutation.json",
    "scripts/ci/portable-build-cache.mjs",
    "scripts/ci/static-task-context.mjs",
    "scripts/fixtures/managed/pe.mjs",
    "scripts/prepare-reverse-tools-mutation.mjs",
    "scripts/verify/managed/manifest.mjs",
    "src/domain/binaryTarget.fixture.ts",
    "scripts/verify-real-cutter.mjs",
    "scripts/verify/mutation-target-tsconfig.mjs",
    "scripts/lib/reverse-tools-mutation-targets.mjs",
    "tests/boundary/providers/gdbTestHelpers.ts",
    "bridge/cutter/rea_bridge.py",
    "tests/fixtures/cutter_bridge_protocol_test.py",
    "tests/fixtures/debuggerMcp.ts",
    "website/README.md",
    "website/public/assets/licenses/dinosaur.txt",
  ];
  const root = await createTestTempDirectory(
    "rea-mutation-inputs-",
    onTestFinished,
  );
  const rules = z.string().parse(sweep?.["sparse-checkout"]);
  const selected = await sparseCheckoutFiles(root, rules, [
    ...inputs,
    "CHANGELOG.md",
    "assets/rea-plugin.png",
    "docs/releases/notes.json",
    "scripts/ci/plan.mjs",
    "scripts/fixtures/android/fetch.mjs",
    "scripts/lint/new-comments.mjs",
    "scripts/test-website.py",
    "scripts/verify/clients/workspace.mjs",
    "scripts/verify-jvm.mjs",
    "scripts/verify/advertised-schemas/tools/example.json",
    "tests/conformance/unrelated.ts",
    "tests/fixtures/unrelated/example.ts",
    "website/public/assets/preview.mp4",
    "src/application/unrelated.test.ts",
    "src/process/unrelated.test.ts",
    "tests/acceptance/unrelated.test.ts",
    "tests/boundary/mcp/unrelated.test.ts",
    "tests/boundary/providers/unrelated.test.ts",
  ]);
  expect(selected).toEqual(inputs.toSorted());
});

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

it.each([
  "scripts/lib/verifier-command-owner.mts",
  "scripts/lib/verifier-source-loader.mjs",
])("retains runtime and AgentEnv coverage for %s", async (path) => {
  expect(await classifyPaths([path])).toMatchObject({
    agentenv: true,
    runtime: true,
  });
});

it.each([
  [
    "scripts/lib/verifier-fixture.mjs",
    {
      packet_capture: true,
      signal_recording: true,
      web_network: true,
      runtime: true,
      package: true,
      agentenv: true,
      go_binary: true,
      android_cli_mcp: true,
    },
  ],
  [
    "scripts/lib/verifier-file-sha256.mjs",
    {
      packet_capture: true,
      signal_recording: false,
      web_network: true,
      android_metadata: true,
      android_cli_mcp: false,
    },
  ],
] as const)("selects real capture checks for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

it.each([
  ["scripts/lib/npm-invocation.mjs", true],
  ["scripts/lib/package-command-owner.mts", true],
  ["scripts/lib/verify-package-commands.mjs", true],
  ["scripts/lib/verify-package-listing.mjs", false],
])("selects direct package verifier consumers for %s", async (path, shared) => {
  expect(await classifyPaths([path])).toMatchObject({
    code: true,
    runtime: true,
    package: true,
    apple: shared,
    browser: shared,
    web_source_map: shared,
    agentenv: shared,
    go_binary: false,
  });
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
    .parse(await readWorkflow());
  const inspector = "node scripts/verify/inspector/runtime-observation.mjs";
  const packageSteps = workflow.jobs["package-e2e"].steps;
  const verifyPackage = packageSteps.findIndex(
    ({ run }) => run === packageVerificationCommand,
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
    (step) => step.run === "node --run build:cached",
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

it.each([
  ...scopeCases(
    { android_metadata: true, android_cli_mcp: false },
    "scripts/lib/fixture-download.mjs",
    "tests/conformance/android/ReaJadxMetadataRegression.java",
  ),
  ...scopeCases(
    { android_cli_mcp: true },
    "scripts/verify/android/analysis.mjs",
    "scripts/verify/android/windows-lifecycle.mjs",
    "src/android/JadxConfiguration.ts",
    "src/cli/androidCommands.ts",
    "src/composition/android.ts",
    "scripts/lib/jadx-configuration-inspection.mjs",
    "scripts/lib/mcp-verifier-results.mjs",
    "scripts/lib/owned-mcp-stdio.mjs",
    "bridge/android/ReaJadxBridge.java",
  ),
  ...scopeCases(
    { runtime: true, android_cli_mcp: true, android_metadata: false },
    "src/platform/HostPlatform.ts",
    "scripts/lib/verifier-source-loader.mjs",
    "scripts/lib/verify-commands.mjs",
    "scripts/lib/verifier-command-owner.mts",
  ),
  [
    "scripts/verify/jvm/outputs.mjs",
    { android_metadata: false, android_cli_mcp: false },
  ],
])("routes real Android checks for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

it.each([
  ["src/browser/CdpCaptureEventHandlers.ts", { web_runtime: true }],
  ["src/browser/assets/PageScriptCapture.ts", { web_runtime: true }],
  [
    "scripts/verify-solc-artifacts.mjs",
    { code: true, evm: true, package: false, browser: false },
  ],
  [
    "scripts/lib/evm-verifier-cancellation.mjs",
    { code: true, evm: true, package: false, browser: false },
  ],
  [
    "scripts/fixtures/solidity/compiler-artifacts.sol",
    { code: true, evm: true, package: false, browser: false },
  ],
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
    "scripts/verify-solidity-source-map.mjs",
    { code: true, evm: true, browser: false, package: false },
  ],
  [
    "scripts/verify-solidity-metadata.mjs",
    { code: true, evm: true, runtime: false, browser: false, package: false },
  ],
  ...scopeCases(
    { code: true, evm: true, browser: false, package: false },
    "scripts/verify-solidity-abi.mjs",
    "scripts/fixtures/solidity-abi.sol",
    "src/composition/solidityAbiPayload.ts",
    "src/composition/solidityMetadata.ts",
    "src/composition/soliditySourceMap.ts",
  ),
  [
    "scripts/lib/verifier-mcp-owner.mjs",
    {
      code: true,
      runtime: true,
      binary_layout: true,
      evm: true,
      ghidra_bridge: true,
      package: true,
      browser: false,
    },
  ],
  [
    "scripts/lib/elf-section-name-fixtures.mjs",
    {
      binary_layout: true,
      evm: false,
      ghidra_bridge: false,
      package: false,
    },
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
    { code: true, runtime: true, sqlite: true },
    "src/domain/sqliteFormat.ts",
    "src/filesystem/OwnedRegularFile.ts",
    "src/filesystem/readFileHandleRange.ts",
  ),
  [
    "src/domain/zipPackageFormat.ts",
    { code: true, runtime: true, sqlite: false },
  ],
  [
    "tests/fixtures/sqlite/database.ts",
    { code: true, sqlite: true, runtime: false },
  ],
  [
    "tests/boundary/sqlite/sqliteDatabaseProvider.test.ts",
    { code: true, sqlite: true, runtime: false },
  ],
  [
    "src/composition/capabilityServices.ts",
    { code: true, runtime: true, sqlite: true },
  ],
  ...scopeCases(
    {
      code: true,
      runtime: true,
      sqlite: true,
      browser: false,
      go_binary: false,
    },
    "scripts/run-exact-tests.mjs",
    "vitest.config.ts",
  ),
  [
    "scripts/lib/test-projects.mjs",
    {
      code: true,
      runtime: false,
      sqlite: true,
      browser: false,
      go_binary: false,
    },
  ],
  [
    "src/application/FirmwareAnalysisService.ts",
    { code: true, runtime: true, sqlite: false },
  ],
  ...scopeCases(
    { code: true, package: true, runtime: true },
    "tests/fixtures/fakeGhidra.mjs",
    "tests/fixtures/ghidraRuntime.ts",
    "tests/boundary/providers/ghidra/ghidraClient.fixture.ts",
  ),
  [
    "tests/process-global/curatedWindowsLane.test.ts",
    { code: true, runtime: true, package: true },
  ],
  [
    "src/domain/native/functionBody.ts",
    { code: true, runtime: true, package: true, go_binary: false },
  ],
  ["src/domain/native/functionBody.test.ts", { code: true, package: false }],
  [
    "src/domain/native/readBinaryContainer.ts",
    { package: true, go_binary: true },
  ],
  ...scopeCases(
    { code: true, go_binary: true },
    "src/domain/binaryContainer.ts",
    "src/domain/native/elfImage.ts",
    "src/domain/native/peImage.ts",
    "src/domain/apple/machoImage.ts",
  ),
  ...(
    [
      ["scripts/lib/verify-commands.mjs", false],
      ["scripts/lib/verifier-command-owner.mts", true],
    ] as const
  ).map(([path, sourceMap]): [string, Record<string, boolean>] => [
    path,
    {
      code: true,
      runtime: true,
      package: true,
      apple: true,
      readiness: true,
      packet_capture: true,
      signal_recording: true,
      browser: true,
      binary_layout: true,
      evm: true,
      ghidra_bridge: true,
      go_binary: true,
      android_metadata: false,
      web_network: false,
      web_runtime: true,
      web_source_map: sourceMap,
      apk_signature: false,
      website: false,
    },
  ]),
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
    "docs/assets/rea-showcases.svg",
    { code: false, docs: true, website: true, package: false },
  ],
  [
    "docs/assets/rea-showcases-dark.svg",
    { code: false, docs: true, website: false, package: false },
  ],
  ["src/domain/skillManifest.ts", { website: true }],
  [
    ".github/workflows/website-pages.yml",
    { code: false, website: true, package: false },
  ],
  [
    ".github/workflows/real-evm-interface.yml",
    {
      code: false,
      evm: true,
      workflows: true,
      browser: false,
      package: false,
    },
  ],
  [
    "src/process/ProviderProcess.ts",
    {
      code: true,
      runtime: true,
      package: true,
      apple: true,
      evm: false,
      browser: false,
      sqlite: false,
    },
  ],
  [
    "src/process/DarwinHelperCache.ts",
    { code: true, runtime: true, apple: true, package: false },
  ],
  [
    "src/process/WindowsAuthority.ts",
    { code: true, runtime: true, package: true, apple: false },
  ],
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
  [
    "scripts/lib/verify-package-core.mjs",
    { package: true, recorded_crash: true },
  ],
  [
    "scripts/lib/verify-package-listing.mjs",
    { package: true, recorded_crash: false },
  ],
  [
    "src/domain/portableBundleName.ts",
    {
      code: true,
      runtime: true,
      agentenv: true,
      go_binary: false,
      web_network: false,
      package: false,
    },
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
  ...scopeCases(
    {
      code: true,
      runtime: true,
      browser: true,
      agentenv: true,
      go_binary: false,
      web_network: true,
    },
    "src/domain/analysisView/recordedExchangeBody.ts",
    "src/domain/analysisView/recordedMediaType.ts",
    "src/domain/analysisView/recordedResponseBody.ts",
    "src/domain/analysisView/webNetworkRouteTemplates.ts",
    "src/domain/analysisView/WebNetworkProjectionAccumulator.ts",
  ),
  [
    "src/domain/analysisView/scenarioCaptureRecords.ts",
    {
      code: true,
      runtime: true,
      browser: true,
      agentenv: true,
      go_binary: false,
      web_network: false,
    },
  ],
  [
    "src/application/FirmwareAnalysisService.ts",
    { code: true, runtime: true, agentenv: false },
  ],
  [
    "src/process/ownedDebuggerSession.ts",
    {
      code: true,
      runtime: true,
      reverse_tools: true,
      rizin_provider: true,
      javascript_recovery: false,
      package: false,
    },
  ],
  [
    "src/server/createServer.ts",
    {
      code: true,
      sqlite: false,
      runtime: true,
      package: false,
      browser: false,
    },
  ],
  [
    "src/process/LinuxResourceLimits.ts",
    { code: true, packet_capture: true, signal_recording: true },
  ],
  [
    "scripts/ci/npm-release-state.mjs",
    { code: true, package: true, runtime: true, apple: false },
  ],
  [
    "package-lock.json",
    {
      code: true,
      docs: true,
      runtime: true,
      website: true,
      package: true,
      evm: false,
      browser: false,
    },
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
  [
    "scripts/verify-real-ghidra.mjs",
    { code: true, runtime: false, package: false, apple: false, evm: false },
  ],
  ...scopeCases(
    { ghidra_bridge: true },
    "tests/conformance/ghidra/fixture-toolchain.mjs",
    "tests/conformance/ghidra/arm-fixture.mjs",
    "scripts/lib/verifier-command-interruption.mjs",
  ),
  ["tests/conformance/ghidra/ppc-fixture.mjs", { ghidra_bridge: false }],
  ["scripts/lib/package-command-owner.mts", { ghidra_bridge: false }],
  [
    "scripts/verify-real-ghidra-xtensa.mjs",
    { code: true, ghidra_bridge: true, runtime: false, package: false },
  ],
  [
    "scripts/verify-real-ghidra-project-coverage.mjs",
    { code: true, ghidra_bridge: true, runtime: false, package: false },
  ],
  [
    "src/ghidra/GhidraBridgeSources.ts",
    { code: true, ghidra_bridge: true, runtime: true, package: true },
  ],
  ...scopeCases(
    { code: true, ghidra_bridge: true, runtime: true, package: false },
    "src/ghidra/GhidraClient.ts",
    "src/providers/BridgeRuntimeRoots.ts",
    "src/providers/BridgeStartupCoordinator.ts",
  ),
  [
    "src/providers/BridgeStartupCoordinator.test.ts",
    { code: true, ghidra_bridge: false, runtime: false, package: false },
  ],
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
  [
    "src/domain/inesContainer.ts",
    { code: true, apple: true, docs: true, package: false, runtime: true },
  ],
  [
    "tests/process-global/dmgCancellationReason.test.ts",
    { code: true, apple: true, package: false, runtime: false },
  ],
  [
    "bridge/native/rea_lldb_tracer.py",
    { code: true, runtime: true, apple: true, python: true },
  ],
  ["tests/conformance/binary-ninja/probe_headless_api.py", { python: true }],
  [
    ".github/actions/prepare-provider-verification/action.yml",
    {
      agentenv: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
      binary_layout: true,
      apk_signature: true,
    },
  ],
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
  ...scopeCases(
    {
      code: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
      web_network: false,
    },
    "scripts/lib/browser-process-startup.mts",
    "src/process/ProviderDeadline.ts",
    "src/domain/deadline.ts",
    "src/kernel/RetryableClose.ts",
    "scripts/lib/browser-runtime-fixture-lifecycle.mjs",
  ),
  [
    "scripts/lib/verifier-source-loader.mjs",
    {
      code: true,
      runtime: true,
      package: true,
      website: true,
      browser: true,
      web_runtime: true,
      web_source_map: true,
    },
  ],
  ...scopeCases(
    {
      code: true,
      runtime: true,
      browser: true,
      web_runtime: false,
      web_source_map: true,
      evm: false,
    },
    "src/application/BrowserObservationService.ts",
    "src/cli/browserCommands.ts",
    "src/cli/browserContractCommands.ts",
    "src/composition/browserObservation.ts",
  ),
  ...scopeCases(
    {
      browser: false,
      web_network: false,
      web_runtime: true,
      web_source_map: false,
    },
    "src/ports/ProgressReporter.ts",
    "src/server/mcpProgress.ts",
  ),
  [
    "scripts/lib/mcp-verifier-results.mjs",
    {
      package: true,
      apple: true,
      readiness: true,
      browser: true,
      packet_capture: true,
      signal_recording: true,
      binary_layout: true,
      evm: true,
      apk_signature: true,
      javascript_recovery: true,
      recorded_crash: true,
      web_network: true,
      web_runtime: true,
      web_source_map: true,
      ghidra_bridge: true,
      go_binary: true,
      agentenv: false,
      sqlite: false,
      nativeaot: false,
    },
  ],
  [
    "scripts/lib/ownership-ps-trace.mjs",
    {
      binary_layout: true,
      evm: true,
      recorded_crash: true,
      browser: false,
      package: false,
    },
  ],
  [
    "scripts/lib/browser-verifier-mcp.mjs",
    {
      browser: true,
      web_runtime: true,
      web_source_map: true,
      evm: false,
    },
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
    "src/server/offlineInspectionToolBindings.ts",
    {
      apk_signature: true,
      apple: true,
      evm: true,
      go_binary: true,
      recorded_crash: true,
      sqlite: true,
      runtime: true,
      package: false,
      browser: false,
      web_runtime: false,
      web_source_map: false,
    },
  ],
  ...scopeCases(
    { javascript_recovery: true },
    "scripts/lib/verifier-source-loader.mjs",
    "src/application/javascript/JavaScriptApplicationService.ts",
    "src/application/javascript/JavaScriptArtifactAnalysis.ts",
    "src/application/javascript/JavaScriptArtifactReconstruction.ts",
    "src/composition/javascriptAnalysisWorkerProcess.ts",
    "src/composition/javascriptSourceAnalysis.ts",
    "src/javascript/analysis/JavaScriptSourceAnalysis.ts",
    "src/javascript/analysis/JavaScriptAnalysisWorkerServer.ts",
    "src/server/javascriptRecoveryToolBindings.ts",
    "src/cli/javascriptRecoveryCommands.ts",
  ),
  [
    "src/server/webSourceLocationToolBindings.ts",
    { javascript_recovery: false },
  ],
  ...scopeCases(
    { docs: true },
    "scripts/documentation-routes.mjs",
    "scripts/verify-documentation-routes.mjs",
  ),
  [
    "scripts/lib/complete-evidence.mjs",
    {
      code: true,
      runtime: true,
      package: true,
      advertisedSchemaChecks: true,
      apple: true,
      packet_capture: true,
      signal_recording: true,
      browser: true,
      binary_layout: true,
      evm: true,
      apk_signature: true,
      javascript_recovery: true,
      recorded_crash: true,
      web_network: true,
      web_runtime: true,
      web_source_map: true,
      go_binary: true,
      ghidra_bridge: true,
      agentenv: false,
      sqlite: false,
    },
  ],
  ["scripts/ci/static-task-context.reader.mjs", { code: true, runtime: true }],
  [
    "website/locales/languages.json",
    { docs: true, website: true, runtime: false, package: false },
  ],
  [
    "scripts/lib/verifier-run.mjs",
    {
      package: true,
      readiness: true,
      ghidra_bridge: true,
      agentenv: true,
      apk_signature: true,
      binary_layout: true,
      browser: true,
      evm: true,
      go_binary: true,
      packet_capture: true,
      recorded_crash: true,
      signal_recording: true,
      web_network: true,
      web_runtime: true,
      web_source_map: true,
      javascript_recovery: false,
      sqlite: false,
    },
  ],
])("selects the appropriate lanes for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

it.each<[string[], object]>([
  [
    ["scripts/ci/test-report.mjs", "src/evm/Example.ts"],
    { code: true, evm: true, browser: false, package: false },
  ],
  [
    [
      "scripts/ci/static-check-report.mjs",
      "tests/boundary/filesystem/staticCheckReports.test.ts",
    ],
    {
      code: true,
      runtime: false,
      package: false,
      testSelection: { mode: "full" },
    },
  ],
  [
    ["scripts/ci/static-check-report.mjs", "scripts/ci/plan.mjs"],
    { code: true, runtime: true, testSelection: { mode: "full" } },
  ],
  ...[
    "src/README.md",
    "README.md.ts",
    "bridge/ghidra/provider.py",
    "tests/fixture.test.ts",
    ".github/workflows/ci.yml",
    "unknown-file",
  ].map((path): [string[], object] => [["README.md", path], { code: true }]),
])("unions the lanes of mixed changes %j", async (paths, expected) => {
  expect(await classifyPaths(paths)).toMatchObject(expected);
});

it.each([
  ...scopeCases(
    {
      browser: true,
      web_runtime: true,
      web_source_map: true,
      web_network: false,
    },
    "src/browser/CdpBrowserProvider.ts",
    "src/browser/CdpConnection.ts",
    "src/browser/CdpEndpoint.ts",
    "src/browser/CdpProviderOperations.ts",
    "src/domain/browserObservation.ts",
  ),
  [
    "src/contracts/browserToolContracts.ts",
    {
      browser: true,
      web_runtime: false,
      web_source_map: true,
      web_network: false,
    },
  ],
  ...scopeCases(
    { web_source_map: true, web_runtime: false, web_network: false },
    "src/domain/decodedSourceMap.ts",
    "src/domain/sourceMapEnvelope.ts",
    "src/domain/sourceMapFormat.ts",
    "src/domain/sourceMapLimits.ts",
  ),
  ...scopeCases(
    {
      browser: true,
      web_runtime: false,
      web_source_map: false,
      web_network: false,
    },
    "scripts/lib/browser-evidence-report-e2e.mjs",
    "scripts/lib/browser-evidence-report-fixture.mts",
    "src/application/evidenceReport/viewer.ts",
    "src/application/evidenceReport/styles.ts",
    "src/application/evidenceReport/html.ts",
    "src/application/EvidenceBundleCommands.ts",
    "src/cli/evidenceCommands.ts",
    "scripts/fixtures/browser-network-site.mjs",
    "scripts/fixtures/browser-request-site.mjs",
    "scripts/lib/verifier-http-server.mjs",
  ),
  [
    "scripts/verify-web-network-captures.mjs",
    { web_runtime: false, web_source_map: false, web_network: true },
  ],
])("routes real Chrome verifiers for %s", async (path, expected) => {
  expect(await classifyPaths([path])).toMatchObject(expected);
});

const verifyEvm = "node scripts/verify-evm-interface.mjs";
const hostChecks = { code: true, runtime: true, package: true };
const noHosts = { code: true, package: false, evm: false, browser: false };
it.each<[string, string, string, Record<string, boolean>]>([
  [
    "verify:evm",
    verifyEvm,
    `${verifyEvm} --verbose`,
    { code: true, evm: true, browser: false, package: false },
  ],
  [
    "verify:evm",
    verifyEvm,
    `${verifyEvm} && npm run compile`,
    { ...noHosts, runtime: true },
  ],
  [
    "verify:android",
    "npm run build:cached && node scripts/verify/android/analysis.mjs",
    "npm run build:cached && node scripts/verify/android/analysis.mjs --verbose",
    {
      code: true,
      android_metadata: false,
      android_cli_mcp: true,
      runtime: false,
    },
  ],
  [
    "verify:keyed-archive",
    "npm run build:cached && node scripts/verify/apple/keyed-archive.mjs",
    "npm run build:cached && node scripts/verify/apple/keyed-archive.mjs --verbose",
    { ...noHosts, apple: true },
  ],
  [
    "verify:inspector",
    "npm run build:cached && node scripts/verify/inspector/runtime-observation.mjs",
    "npm run build:cached && node scripts/verify/inspector/runtime-observation.mjs --verbose",
    { ...noHosts, package: true, apple: false },
  ],
  [
    "verify:windows-native",
    "node scripts/verify-windows-native.mjs",
    "node scripts/verify-windows-native.mjs --verbose",
    { ...noHosts, package: true, apple: false },
  ],
  ...["compile:termux", "build:termux", "build:termux:run"].map(
    (script): [string, string, string, Record<string, boolean>] => [
      script,
      "npm run compile:termux",
      "node scripts/run-exclusive.mjs artifacts npm run compile:termux",
      { ...noHosts, workflows: true, runtime: false },
    ],
  ),
  ...Object.entries({
    "test:sqlite": { ...noHosts, sqlite: true, runtime: false },
    "test:sqlite:run": { ...noHosts, sqlite: true, runtime: false },
    "pretest:sqlite:run": { code: true, sqlite: true, runtime: false },
    "test:domain": {
      ...noHosts,
      docs: false,
      readiness: false,
      sqlite: false,
      runtime: false,
    },
    "pretest:coverage:reverse-tools": {
      code: true,
      reverse_tools: true,
      runtime: false,
    },
    "posttest:mutation:reverse-tools": {
      code: true,
      reverse_tools: true,
      runtime: false,
    },
    "posttest:python": { code: true, python: true, runtime: false },
    "knip:production": { ...noHosts, runtime: false, docs: false },
    "lint:typed": { ...noHosts, runtime: false, docs: false },
    compile: hostChecks,
    typecheck: hostChecks,
    build: hostChecks,
    "build:cached": hostChecks,
    "test:prepare": hostChecks,
    "docs:prepare": hostChecks,
    "verify:frida:bindings": hostChecks,
    "prebuild:cached": hostChecks,
    postcompile: hostChecks,
    pretypecheck: hostChecks,
  }).map(
    ([script, lanes]): [string, string, string, Record<string, boolean>] => [
      script,
      "node scripts/old.mjs",
      "node scripts/new.mjs",
      lanes,
    ],
  ),
])(
  "routes a change to the %s script from %j to %j",
  async (script, before, after, expected) => {
    expect(
      await classifyPackage(
        JSON.stringify({ scripts: { [script]: before } }),
        JSON.stringify({ scripts: { [script]: after } }),
      ),
    ).toMatchObject(expected);
  },
);

it("keeps a dependency change on the shared runtime checks", async () => {
  const before = { name: "fixture", scripts: { "verify:evm": verifyEvm } };
  expect(
    await classifyPackage(
      JSON.stringify(before),
      JSON.stringify({ ...before, dependencies: { example: "1.0.0" } }),
    ),
  ).toMatchObject({ ...noHosts, runtime: true });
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
  const workflow = stepRuns.parse(await readWorkflow());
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
      .parse(await readWorkflow(`${name}.yml`));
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
      .parse(await readWorkflow());
    expect(ci.jobs[scope]).toMatchObject({
      uses: `./.github/workflows/${name}.yml`,
      if: `needs.changes.outputs.${scope} == 'true'`,
    });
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
  ["docs/.vitepress/config.ts", { code: true, docs: true, package: false }],
  ["docs/package.json", docsAndCodeScope()],
  ["docs/.vitepress/package.json", docsAndCodeScope()],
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
  ...scopeCases(
    { workflows: true, code: true, runtime: false, package: false },
    ".github/workflows/codeql.yml",
    ".github/codeql/production.yml",
  ),
  ...scopeCases(
    { code: true, readiness: true, package: false },
    "tests/conformance/c/fixture.c",
    "scripts/verify-conformance-fixtures.mjs",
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
  ),
  [
    "scripts/lib/verifier-cleanup.mjs",
    { code: true, readiness: true, runtime: true, package: true },
  ],
  ...scopeCases(
    {
      code: true,
      runtime: true,
      package: true,
      readiness: true,
      packet_capture: true,
      signal_recording: true,
      apple: true,
      browser: true,
      binary_layout: true,
      evm: true,
      javascript_recovery: true,
      recorded_crash: true,
      web_network: true,
      ghidra_bridge: true,
      go_binary: true,
      android_cli_mcp: true,
      android_metadata: false,
      agentenv: false,
      web_runtime: true,
      web_source_map: false,
    },
    "scripts/lib/owned-mcp-stdio.mjs",
    "src/process/OwnedMcpStdioTransport.ts",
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
  ["workflow_dispatch", false],
  ["schedule", false],
  ["pull_request", true],
] as const)(
  "retains full selection for %s with ci:full %s",
  async (event, full) => {
    expect(await classifyPaths(["README.md"], event, full)).toMatchObject({
      tier: "full",
      code: true,
      package: true,
      sqlite: true,
      evm: true,
      browser: true,
    });
  },
);

const INTEL_HOST = {
  os: "macos-15-intel",
  platform: "darwin",
  architecture: "x64",
};

it("keeps macOS x64 package verification only for full qualification", async () => {
  const matrix = z.object({ include: z.array(z.unknown()) });
  const hosts = async (event: string, full: boolean) =>
    matrix.parse(
      (await classifyPaths(["src/windows/Example.ts"], event, full)).matrix,
    ).include;
  const pullRequest = await hosts("pull_request", false);
  expect(pullRequest).toHaveLength(3);
  expect(pullRequest).not.toContainEqual(INTEL_HOST);
  expect(await hosts("pull_request", true)).toContainEqual(INTEL_HOST);
  expect(await hosts("push", false)).not.toContainEqual(INTEL_HOST);
  for (const event of ["schedule", "workflow_dispatch"])
    expect(await hosts(event, false)).toContainEqual(INTEL_HOST);
});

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
      new URL("../../../scripts/ci/lanes.mjs", import.meta.url).href
    ),
  );

const stepRuns = z.object({
  on: z.unknown(),
  jobs: z.record(
    z.string(),
    z.object({
      steps: stepsSchema.optional(),
    }),
  ),
});

it("selects the JVM source workflow when its shared verification inputs change", async () => {
  const workflow = stepRuns.parse(await readWorkflow("real-jvm-source.yml"));
  const { pull_request } = z
    .object({ pull_request: z.object({ paths: z.array(z.string()) }) })
    .parse(workflow.on);
  expect(pull_request.paths).toContain(
    "scripts/lib/verifier-source-loader.mjs",
  );
  expect(
    [
      ".github/actions/windows-cross-compiler/action.yml",
      "scripts/rea.mjs",
      "scripts/lib/owned-mcp-stdio.mjs",
      "src/process/OwnedMcpStdioTransport.ts",
      "scripts/lib/mcp-verifier-results.mjs",
      "scripts/lib/complete-evidence.mjs",
      "scripts/lib/verifier-cleanup.mjs",
      "scripts/lib/verifier-fixture.mjs",
      "scripts/lib/verifier-run.mjs",
      "scripts/lib/verify-commands.mjs",
      "scripts/lib/verifier-command-owner.mts",
      "scripts/lib/windows-owned-command.mjs",
    ].every((helper) =>
      pull_request.paths.some((path) => matchesGlob(helper, path)),
    ),
  ).toBe(true);
  expect(
    pull_request.paths.some((path) =>
      matchesGlob("scripts/lib/release-package-canary.mjs", path),
    ),
  ).toBe(false);
});

it.each([
  ["src/windows/WindowsNativeLoader.ts", true],
  ["src/windows/WindowsOwnedProcess.ts", true],
  ["native/windows/src/process.cc", true],
  ["src/windows/WindowsOwnedProcess.test.ts", false],
] as const)(
  "checks the JVM source workflow's Windows input %s",
  async (file, selected) => {
    const workflow = stepRuns.parse(await readWorkflow("real-jvm-source.yml"));
    const { pull_request } = z
      .object({ pull_request: z.object({ paths: z.array(z.string()) }) })
      .parse(workflow.on);
    expect(pull_request.paths.some((path) => matchesGlob(file, path))).toBe(
      selected,
    );
  },
);

it.each([
  ["src/cli/artifactCommands.ts", true],
  ["src/contracts/artifactToolContracts.ts", true],
  ["src/artifacts/JvmMemberReader.ts", true],
  ["src/domain/desktop/zipArchive.fixture.ts", true],
  ["tests/fixtures/jvm/Probe.java", true],
  ["tests/fixtures/jvm/ArchiveFixture.java", false],
  [".github/workflows/real-jvm-class-identity.yml", true],
  ["src/cli/artifactComparisonCommand.ts", false],
] as const)(
  "checks the JVM class identity workflow trigger for %s",
  async (file, selected) => {
    const workflow = z
      .object({
        on: z.object({
          pull_request: z.object({ paths: z.array(z.string()) }),
        }),
      })
      .parse(await readWorkflow("real-jvm-class-identity.yml"));
    expect(
      workflow.on.pull_request.paths.some((path) => matchesGlob(file, path)),
    ).toBe(selected);
  },
);

it("selects native MCP registration for Windows build and production entry point changes", async () => {
  const workflow = stepRuns.parse(
    await readWorkflow("real-client-registration.yml"),
  );
  const { pull_request } = z
    .object({ pull_request: z.object({ paths: z.array(z.string()) }) })
    .parse(workflow.on);
  for (const [path, expected] of [
    [".github/actions/windows-cross-compiler/action.yml", true],
    ["scripts/build-windows-native.mjs", true],
    ["scripts/verify-windows-native-artifact.mjs", true],
    ["native/windows/src/process.cc", true],
    ["native/windows/README.md", false],
    ["src/application/Setup.ts", true],
    ["src/application/Setup.fixture.ts", false],
    ["src/application/Setup.fixtureHelper.ts", true],
    ["src/contracts/advertisedTool.ts", true],
    ["src/contracts/advertisedSchemaValidator.fixture.ts", false],
    ["src/cli.ts", true],
    ["src/cliOneShot.ts", true],
    ["src/main.ts", true],
    ["src/main/DrainingStdioTransport.ts", true],
    ["src/server/createServer.ts", true],
    ["src/main/DrainingStdioTransport.test.ts", false],
    ["src/server/createServer.test.ts", false],
    ["docs/getting-started/cli.md", false],
  ] as const) {
    const matched = pull_request.paths.findLast((pattern) =>
      matchesGlob(path, pattern.startsWith("!") ? pattern.slice(1) : pattern),
    );
    expect(matched !== undefined && !matched.startsWith("!"), path).toBe(
      expected,
    );
  }
});

it("runs the browser request journey in the real browser lane", async () => {
  const workflow = stepRuns.parse(await readWorkflow("real-browser.yml"));
  const commands = workflow.jobs["real-browser"]?.steps?.map(
    (step) => step.run,
  );
  expect(commands).toContain("dbus-run-session -- npm run verify:browser");
  expect(commands).toContain(
    "dbus-run-session -- node scripts/verify-browser-request.mjs",
  );
});

it("runs JVM source verification when the retained MCP summary owner changes", async () => {
  const workflow = z
    .object({
      on: z.object({ pull_request: z.object({ paths: z.array(z.string()) }) }),
    })
    .parse(await readWorkflow("real-jvm-source.yml"));
  expect(workflow.on.pull_request.paths).toContain(
    "src/application/analysisView/AnalysisViewService.ts",
  );
});

it("owns every explicit native-host test path with the lane that runs it", async () => {
  const { CI_LANES } = await loadScopes();
  const ci = stepRuns.parse(await readWorkflow());
  const listed = (job: string) => workflowTestPaths(ci.jobs[job]?.steps ?? []);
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
    const workflow = stepRuns.parse(await readWorkflow(name));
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
    for (const script of packageScriptNames(command)) {
      if (seen.has(script)) continue;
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
  "src/filesystem/MsixPackageStorage.ts",
  "scripts/run-turbo.d.mts",
  "turbo.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "tsconfig.frida-verification.json",
  "package-lock.json",
  ".nvmrc",
  ".npmrc",
  "scripts/plugin-mcp-launcher.mjs",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".codex-plugin/mcp.json",
  ".cursor-plugin/plugin.json",
  "mcp.json",
  "assets/rea-plugin.png",
])("selects package hosts when %s changes", async (path) => {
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

it("lists every path when a Git tree exceeds one MiB of names", async () => {
  const { directory, base } = await fixture();
  const blob = await git(directory, ["rev-parse", base + ":README.md"]);
  const paths = Array.from(
    { length: 6000 },
    (_, index) =>
      String(index).padStart(4, "0") + "-" + "a".repeat(170) + ".ts",
  );
  const entries = paths.map((name) =>
    Buffer.concat([
      Buffer.from("100644 " + name + "\0"),
      Buffer.from(blob, "hex"),
    ]),
  );
  await writeFile(join(directory, "large-tree"), Buffer.concat(entries));
  const tree = await git(directory, [
    "hash-object",
    "-w",
    "-t",
    "tree",
    "large-tree",
  ]);
  expect(gitRepository(directory).listFiles(tree, [])).toEqual(paths);
});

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
  const repository = gitRepository(directory);
  const snapshot = repository.fileSnapshot("HEAD");
  expect(snapshot.files).toContain(path);
  await change(directory, [path], "later revision\n");
  expect(snapshot.read([path]).get(path)).toBe("multiline path\n");
  expect(repository.fileSnapshot("HEAD").read([path]).get(path)).toBe(
    "later revision\n",
  );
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
  const repository = gitRepository(directory);
  for (const revision of [tree, `${tree}^{tree}`]) {
    const message = `Git could not read ${revision}:\uFFFD.ts`;
    expect(() => repository.readFiles(revision, ["\uFFFD.ts"])).toThrow(
      message,
    );
    expect(() => repository.fileSnapshot(revision).read(["\uFFFD.ts"])).toThrow(
      message,
    );
  }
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

it("selects typed lint for website JavaScript without running source CI", async () => {
  const { directory, base } = await fixture();
  const script = "website/public/assets/guide-search.js";
  const html = "website/public/get-started/index.html";
  const htmlOnly = await change(directory, [html]);
  expect(
    await classify(directory, base, htmlOnly, "pull_request"),
  ).toMatchObject({
    code: false,
    website: true,
    typedLintFiles: [],
  });

  const head = await change(directory, [script]);
  expect(await runPlanScript(directory, base, head)).toMatchObject({
    code: false,
    website: true,
    typedLintFiles: [script],
  });
  expect(await readFile(join(directory, "scope-output"), "utf8")).toContain(
    `typed_lint_files=${JSON.stringify([script])}\n`,
  );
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
