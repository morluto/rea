import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import { gitRepository } from "../../../scripts/ci/git-repository.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  commitWorkflowInputs,
  executeWorkflowFixture,
  filteredWorkflowCheckout,
  sparseCheckoutFiles,
  workflowFixtureEnvironment,
  workflowGit,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  stepConditionValue,
} from "../../support/workflowSteps.js";

async function workflow(name: string) {
  return z
    .object({
      on: z.record(z.string(), z.unknown()),
      permissions: z.record(z.string(), z.string()),
      concurrency: z.object({ group: z.string() }).optional(),
      jobs: z.record(
        z.string(),
        z
          .object({
            env: z.record(z.string(), z.string()).optional(),
            name: z.string().optional(),
            if: z.string().optional(),
            uses: z.string().optional(),
            with: z.record(z.string(), z.string()).optional(),
            steps: z
              .array(
                z.object({
                  id: z.string().optional(),
                  if: z.string().optional(),
                  run: z.string().optional(),
                  uses: z.string().optional(),
                  with: z.record(z.string(), z.unknown()).optional(),
                  env: z.record(z.string(), z.string()).optional(),
                }),
              )
              .optional(),
          })
          .passthrough(),
      ),
    })
    .parse(
      parse(
        await readFile(
          new URL(`../../../.github/workflows/${name}`, import.meta.url),
          "utf8",
        ),
      ),
    );
}

it("uses only explicit color settings in workflow fixtures", ({
  onTestFinished,
}) => {
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv("NO_COLOR", "1");
  vi.stubEnv("FORCE_COLOR", "3");
  const { NO_COLOR, FORCE_COLOR } = workflowFixtureEnvironment();
  expect(NO_COLOR).toBeUndefined();
  expect(FORCE_COLOR).toBeUndefined();
  expect(workflowFixtureEnvironment({ NO_COLOR: "1" }).NO_COLOR).toBe("1");
});

it("runs title validation on edits and reviews without cancelling other checks", async () => {
  const title = await workflow("pr-title.yml");
  expect(title.on.pull_request).toMatchObject({
    types: ["opened", "synchronize", "reopened", "edited"],
  });
  expect(title.on.pull_request_review).toEqual({
    types: ["submitted", "dismissed"],
  });
  expect(title.permissions).toEqual({ "pull-requests": "read" });
  expect(title.concurrency).toBeUndefined();
  const jobs = Object.values(title.jobs);
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.name).toBe("Conventional PR title");
  expect(jobs[0]?.if).toBeUndefined();
  const steps = jobs[0]?.steps ?? [];
  expect(steps).toHaveLength(2);
  expect(steps.every((step) => step.uses === undefined)).toBe(true);
  expect(steps[0]?.if).toBeUndefined();
  expect(steps[0]?.env).toEqual({
    PR_TITLE: "${{ github.event.pull_request.title }}",
  });
  const command = z.string().parse(steps[0]?.run);
  for (const title of [
    "fix(ci): repair workflow",
    "feat!: changed contract",
    "docs: literal $(exit 91) `exit 92` text",
  ]) {
    await expect(
      executeWorkflowFixture("bash", ["-c", command], {
        env: workflowFixtureEnvironment({ PR_TITLE: title }),
      }),
    ).resolves.toMatchObject({ stderr: "" });
  }
  for (const title of ["", "Fix CI", "feat: "]) {
    await expect(
      executeWorkflowFixture("bash", ["-c", command], {
        env: workflowFixtureEnvironment({ PR_TITLE: title }),
      }),
    ).rejects.toMatchObject({ code: 1 });
  }
  expect((await workflow("ci.yml")).jobs["pr-title"]).toBeUndefined();
});

it("requires an independent writer to approve the current fork revision", async ({
  onTestFinished,
}) => {
  const title = await workflow("pr-title.yml");
  const step = title.jobs["pr-title"]?.steps?.[1];
  expect(step?.if).toBe(
    "github.event.pull_request.head.repo.id != github.event.repository.id",
  );
  const command = z.string().parse(step?.run);
  const eventPath = join(
    await createTestTempDirectory("pr-approval-"),
    "event.json",
  );
  await writeFile(
    eventPath,
    JSON.stringify({
      pull_request: { number: 12, user: { id: 20 }, head: { sha: "current" } },
    }),
  );
  const approval = {
    state: "APPROVED",
    commit_id: "current",
    user: { id: 21, type: "User", login: "reviewer" },
  };
  let reviews: (typeof approval)[] = [];
  let permission = "write";
  const server = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    switch (request.url) {
      case "/repos/test/fixture/pulls/12/reviews?per_page=100&page=1":
        response.end(JSON.stringify(reviews));
        break;
      case "/repos/test/fixture/collaborators/reviewer/permission":
        response.end(JSON.stringify({ permission }));
        break;
      default:
        response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  const address = z.object({ port: z.number() }).parse(server.address());
  const run = () =>
    executeWorkflowFixture("bash", ["-c", command], {
      env: workflowFixtureEnvironment({
        GH_TOKEN: "fixture",
        GITHUB_API_URL: `http://127.0.0.1:${address.port}`,
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "test/fixture",
      }),
    });

  for (const unapproved of [
    [],
    [{ ...approval, commit_id: "old" }],
    [{ ...approval, user: { ...approval.user, id: 20 } }],
    [approval, { ...approval, state: "DISMISSED" }],
    [approval, { ...approval, state: "CHANGES_REQUESTED" }],
  ]) {
    reviews = unapproved;
    await expect(run()).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "must approve the current fork PR commit",
      ),
    });
  }
  reviews = [approval];
  permission = "read";
  await expect(run()).rejects.toMatchObject({ code: 1 });
  permission = "write";
  reviews.push({ ...approval, state: "COMMENTED" });
  await expect(run()).resolves.toMatchObject({ stderr: "" });
});

it("qualifies only ci:full label additions at the caller's merge revision", async () => {
  const full = await workflow("ci-full-pr.yml");
  expect(full.on.pull_request).toMatchObject({ types: ["labeled"] });
  expect(full.permissions).toEqual({ contents: "read", actions: "read" });
  expect(Object.values(full.jobs)).toEqual([
    {
      name: "Qualify labeled PR revision",
      if: "github.event.label.name == 'ci:full'",
      uses: "./.github/workflows/ci.yml",
      with: { source_sha: "${{ github.sha }}" },
    },
  ]);
  expect(full.jobs.qualification).not.toHaveProperty("secrets");
  expect(full.jobs.required).toBeUndefined();
  expect(full.concurrency).toBeUndefined();
});

async function fetchRequests(trace: string) {
  const entry = z.object({
    event: z.string(),
    argv: z.array(z.string()).optional(),
  });
  return (await readFile(trace, "utf8"))
    .trim()
    .split("\n")
    .filter((row) => {
      const { event, argv } = entry.parse(JSON.parse(row));
      return event === "child_start" && argv?.includes("fetch");
    });
}

const commentPrefetch = (base: string) =>
  `git diff --cached --no-renames --shortstat ${base} -- ":(exclude)*.md" ":(exclude)*.po" ":(exclude)*.pot" ":(exclude)*.json" ":(exclude)*.png"`;

it("checks new comments against the tested merge parent before restoring the static cache", async () => {
  const steps = (await workflow("ci.yml")).jobs.static!.steps!;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  const depth = z.string().parse(checkout?.with?.["fetch-depth"]);
  for (const [event, source, expected] of [
    ["pull_request", "", 2],
    ["push", "", 2],
    ["push", "release", 1],
    ["schedule", "", 1],
  ] as const) {
    const context = {
      github: { event_name: event },
      inputs: { source_sha: source },
    };
    expect(conditionValue(depth, context)).toBe(expected);
  }
  const lintIndex = steps.findIndex((step) =>
    step.run?.includes("lint:comments"),
  );
  expect(steps[lintIndex]).toMatchObject({
    if: "github.event_name == 'pull_request'",
    env: { PR_HEAD: "${{ github.event.pull_request.head.sha }}" },
    run: expect.stringContaining(
      [
        'test "$(git rev-parse HEAD^2)" = "${PR_HEAD:?}"',
        commentPrefetch("HEAD^1"),
        "node --run lint:comments -- --staged HEAD^1",
      ].join("\n"),
    ),
  });
  expect(steps.findIndex((step) => step.id === "static-cache")).toBeGreaterThan(
    lintIndex,
  );
});

it("checks the whole push and comments carried over from a cancelled push", async () => {
  const { jobs } = await workflow("ci.yml");
  const steps = jobs.static!.steps!;
  const index = steps.findIndex((step) => step.env?.PUSH_BASE);
  const step = steps[index];
  expect(step).toMatchObject({
    if: "github.event_name == 'push' && inputs.source_sha == ''",
    env: { PUSH_BASE: "${{ github.event.before }}" },
  });
  expect(step?.run).toContain(commentPrefetch('"$1"'));
  expect(step?.run).toContain('node --run lint:comments -- --staged "$1"');
  expect(steps.findIndex((item) => item.id === "static-cache")).toBeGreaterThan(
    index,
  );
  const origin = await createTestTempDirectory("rea-comment-origin-");
  const checkout = await createTestTempDirectory("rea-comment-checkout-");
  await workflowGit(origin, ["init", "-q", "--template="]);
  const publications = [
    "CHANGELOG.md",
    "messages.po",
    "messages.pot",
    "people.json",
    "avatars.png",
  ];
  const commit = async (source: string, version: number) => {
    await writeFile(join(origin, "inventory.mjs"), source);
    for (const path of publications)
      await writeFile(join(origin, path), path + version);
    await writeFile(
      join(origin, "version.ts"),
      `export const version = ${version};\n`,
    );
    await workflowGit(origin, ["add", "."]);
    await workflowGit(origin, ["commit", "-qm", "update inventory"]);
    return workflowGit(origin, ["rev-parse", "HEAD"]);
  };
  const before = await commit("export const n = 1;\n", 1);
  const parent = await commit("export const n = 1; // note\n", 2);
  await commit("export const n = 2; // note\n", 3);
  await filteredWorkflowCheckout(origin, checkout, "/*", [
    "--depth=2",
    "--filter=blob:none",
  ]);
  const trace = join(checkout, ".git", "trace");
  const run = (base: string, checked = "") =>
    executeWorkflowFixture("bash", ["-ec", z.string().parse(step?.run)], {
      env: workflowFixtureEnvironment({
        GIT_DIR: join(checkout, ".git"),
        GIT_WORK_TREE: checkout,
        GIT_TRACE2_EVENT: trace,
        PUSH_BASE: base,
        CHECKED_BASE: checked,
      }),
    });
  expect((await run(parent, parent)).stdout).not.toContain("::warning::");
  expect(await fetchRequests(trace)).toHaveLength(1);
  const missing = await workflowGit(checkout, [
    "rev-list",
    "--objects",
    "--missing=print",
    "HEAD",
  ]);
  const previous = await workflowGit(origin, [
    "rev-parse",
    ...publications.map((path) => parent + ":" + path),
  ]);
  for (const id of previous.split("\n")) expect(missing).toContain("?" + id);
  expect((await run(parent)).stdout).toContain("::warning::");
  const failure = {
    code: 1,
    stderr: expect.stringContaining("inventory.mjs:1:21: new inline comment"),
  };
  await expect(run(parent, before)).rejects.toMatchObject(failure);
  await expect(run(before)).rejects.toMatchObject(failure);
  expect(step?.env?.CHECKED_BASE).toBe(
    "${{ needs.changes.outputs.comment_base }}",
  );
  expect(jobs.changes!.outputs).toMatchObject({
    comment_base: "${{ steps.comment_baseline.outputs.base }}",
  });
  expect(
    jobs.changes!.steps!.find(({ id }) => id === "comment_baseline"),
  ).toMatchObject({
    if: step?.if,
    env: {
      CI_PUSH_BEFORE: "${{ github.event.before }}",
      CI_BASELINE_EVENT: "push",
    },
    run: "node scripts/ci/baseline.mjs",
  });
});

it("loads the chosen baseline tree only when comparing paths", async () => {
  const source = await createTestTempDirectory("rea-baseline-source-");
  const file = "tests/changed.test.ts";
  await commitWorkflowInputs(source, { ".nvmrc": "24", [file]: "before" });
  const base = await workflowGit(source, ["rev-parse", "HEAD"]);
  const tree = await workflowGit(source, ["rev-parse", "HEAD^{tree}"]);
  await writeFile(join(source, file), "after");
  await workflowGit(source, ["commit", "-qam", "update a test"]);
  const head = await workflowGit(source, ["rev-parse", "HEAD"]);
  const root = await createTestTempDirectory("rea-baseline-checkout-");
  await filteredWorkflowCheckout(source, root, "/.nvmrc", ["--filter=tree:0"]);

  const repository = gitRepository(root);
  const missing = async () => {
    const objects = await workflowGit(root, [
      "rev-list",
      "--objects",
      "--missing=print",
      head,
    ]);
    return objects.split("\n");
  };
  expect(repository.isAncestor(base, head)).toBe(true);
  expect(await missing()).toContain(`?${tree}`);
  expect(repository.changedFiles(base, head)).toEqual([file]);
  expect(await missing()).not.toContain(`?${tree}`);
});

async function plannerPrefetch(version: string) {
  const { steps } = (await workflow("ci.yml")).jobs.changes!;
  const probe = steps!.find((step) => step.id === "backfill");
  const plan = steps!.find((step) => step.id === "plan");
  const output = join(await createTestTempDirectory("rea-backfill-"), "output");
  await writeFile(output, "");
  await executeWorkflowFixture(
    "bash",
    ["-ec", 'git() { echo "$VERSION"; }\n' + z.string().parse(probe?.run)],
    {
      env: workflowFixtureEnvironment({
        VERSION: version,
        GITHUB_OUTPUT: output,
      }),
    },
  );
  const available =
    (await readFile(output, "utf8")).trim() === "available=true" ? "true" : "";
  return conditionValue(plan?.env?.CI_PREFETCH_SOURCES, {
    steps: { backfill: { outputs: { available } } },
  });
}

it("only enables path-limited backfill on supporting runners", async () => {
  expect(await plannerPrefetch("git version 2.54.2")).toBe("");
  expect(await plannerPrefetch("unknown")).toBe("");
  expect(await plannerPrefetch("git version 2.55.0")).toBe("true");
  expect(await plannerPrefetch("git version 3.0.0")).toBe("true");
});

it("fetches unchanged tests together at a sparse PR merge", async ({
  skip,
}) => {
  const source = await createTestTempDirectory("rea-test-sources-");
  const git = (...args: string[]) => workflowGit(source, args);
  const prefetch = z
    .string()
    .parse(await plannerPrefetch(await git("version")));
  skip(!prefetch, "Path-limited backfill requires Git 2.55");
  const file = "src/probe.ts";
  const test = "tests/boundary/probe.test.ts";
  const other = "tests/boundary/other.test.ts";
  await commitWorkflowInputs(source, {
    ".nvmrc": "24",
    [file]: "export const value = 1;",
    [test]: 'import "../../src/probe.js";',
    [other]: "export const other = false;",
    "README.md": "unused",
  });
  const previous = await git("rev-parse", `HEAD:${other}`);
  await writeFile(join(source, other), "export const other = true;");
  await git("commit", "-qam", "update second test");
  const base = await git("rev-parse", "HEAD");
  await writeFile(join(source, file), "export const value = 2;");
  await git("commit", "-qam", "update source only");
  const head = await git("rev-parse", "HEAD");
  const merge = await git(
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    base,
    "-p",
    head,
    "-m",
    "PR merge",
  );
  await git("update-ref", "HEAD", merge);
  const root = await createTestTempDirectory("rea-test-checkout-");
  await filteredWorkflowCheckout(source, root, "/.nvmrc", [
    "--depth=32",
    "--filter=blob:none",
  ]);
  const trace = join(root, "trace");
  const { stdout } = await executeWorkflowFixture(
    process.execPath,
    [fileURLToPath(new URL("../../../scripts/ci/plan.mjs", import.meta.url))],
    {
      cwd: root,
      env: workflowFixtureEnvironment({
        GITHUB_EVENT_NAME: "pull_request",
        BASE_SHA: base,
        HEAD_SHA: head,
        CI_PREFETCH_SOURCES: prefetch,
        GIT_TRACE2_EVENT: trace,
      }),
    },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    testSelection: { mode: "selected", files: [test] },
  });
  expect(await fetchRequests(trace)).toHaveLength(1);
  const missing = await workflowGit(root, [
    "rev-list",
    "--objects",
    "--missing=print",
    "HEAD",
  ]);
  const unused = await git("rev-parse", "HEAD:README.md");
  expect(missing).toContain(`?${unused}`);
  expect(missing).toContain(`?${previous}`);
  await expect(readFile(join(root, test))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("selects history and tree filters for each comparison", async () => {
  const changes = (await workflow("ci.yml")).jobs.changes!;
  const [initial, fallback] = changes.steps!.filter((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  const history = changes.steps!.find((step) => step.id === "history");
  const checkout = initial?.with;
  expect(fallback?.with).toEqual({ ...checkout, "fetch-depth": 0 });
  expect(fallback?.env).toEqual(initial?.env);
  expect(history?.env).toEqual({
    BASE_SHA: "${{ github.event.pull_request.base.sha }}",
    HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
  });
  const sparse = z.string().parse(checkout?.["sparse-checkout"]);
  const depth = z.string().parse(checkout?.["fetch-depth"]);
  const filter = z.string().parse(checkout?.filter);
  const ref = z.string().parse(checkout?.ref);
  const fastSweep = "23 1,5,7,11,13,17,19,23 * * *";
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  expect(checkout?.["persist-credentials"] ?? true).toBe(true);
  const profiles = new Map<boolean, string>();
  for (const [
    event,
    full,
    fullOnPush,
    schedule,
    expectedDepth,
    fastPr,
    fork,
  ] of [
    ["pull_request", false, false, "", 32, true, false],
    ["pull_request", false, false, "", 1024, true, true],
    ["pull_request", true, false, "", 1, false, false],
    ["pull_request", true, false, "", 1, false, true],
    ["push", false, false, "", 1, false],
    ["push", false, true, "", 0, false],
    ["schedule", false, false, fastSweep, 0, false],
    ["schedule", false, false, "23 3 * * *", 1, false],
    ["workflow_dispatch", false, false, "", 1, false],
  ] as const) {
    const trigger = {
      github: {
        event_name: event,
        event: { schedule, pull_request: { head: { repo: { fork } } } },
        sha: "event-sha",
      },
      vars: { REA_CI_FULL_ON_PUSH: String(fullOnPush) },
      inputs: { source_sha: "" },
    };
    const context = {
      ...trigger,
      env: {
        ...changes.env,
        CI_FULL: String(full),
        CI_COMPARE_MAIN: String(
          conditionValue(changes.env?.CI_COMPARE_MAIN, trigger),
        ),
      },
    };
    const expand = (value: string, source = "", available = "true") =>
      value.replace(/\$\{\{[^}]+\}\}/gu, (expression) =>
        String(
          conditionValue(expression, {
            ...context,
            steps: { backfill: { outputs: { available } } },
            inputs: { source_sha: source },
          }),
        ),
      );
    expect(Number(expand(depth))).toBe(expectedDepth);
    expect(expand(filter)).toBe(expectedDepth === 0 ? "tree:0" : "blob:none");
    const probe = stepConditionValue(history?.if, context);
    expect(probe).toBe(fastPr);
    for (const complete of ["true", "false", ""]) {
      const outcome = probe ? "success" : "skipped";
      expect(
        stepConditionValue(fallback?.if, {
          steps: { history: { outcome, outputs: { complete } } },
        }),
      ).toBe(fastPr && complete !== "true");
    }
    expect(expand(ref)).toBe(event === "pull_request" ? "" : "event-sha");
    expect(expand(ref, "caller-sha")).toBe("caller-sha");
    const rules = expand(sparse).trim();
    const older = expand(sparse, "", "").trim();
    if (fastPr) expect(older.split("\n")).toContain("/*");
    else expect(older).toBe(rules);
    if (profiles.has(fastPr)) expect(rules).toBe(profiles.get(fastPr));
    profiles.set(fastPr, rules);
  }
  const common = [
    ".nvmrc",
    "scripts/ci/check-pr-history.sh",
    ...(await scriptImportClosure([
      "scripts/ci/qualification.mjs",
      "scripts/ci/baseline.mjs",
      "scripts/ci/plan.mjs",
    ])),
  ];
  const inputs = [
    ".gitattributes",
    ".npmrc",
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
  ];
  const sources = [
    "vitest.config.ts",
    "stryker.config.mjs",
    ".github/workflows/ci.yml",
    ".husky/pre-commit",
    "scripts/prepare.mjs",
    "scripts/lib/helper.ts",
    "scripts/fixtures/verify.mts",
    "scripts/verify/example.mjs",
    "src/domain/example.test.ts",
    "src/domain/example.fixture.ts",
    "tests/ciTestSequencer.ts",
    "tests/boundary/example.test.ts",
    "tests/fixtures/consumer.cjs",
    "tests/support/runner.cts",
    "tests/support/runner.js",
  ];
  for (const [fastPr, rules] of profiles) {
    const root = await createTestTempDirectory("rea-classifier-inputs-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...common,
      ...inputs,
      ...sources,
      "CHANGELOG.md",
      "scripts/test-website.py",
      "scripts/lib/module-layers.baseline.json",
      "src/main.ts",
      "tests/fixtures/nativeaot/Program.cs",
      "tests/fixtures/data.json",
    ]);
    expect(selected).toEqual(
      (fastPr ? [...common, ...inputs] : common).toSorted(),
    );
  }
});

it("rejects a visible merge base when a shallow side hides the better one", async () => {
  const steps = (await workflow("ci.yml")).jobs.changes!.steps!;
  const probe = z
    .string()
    .parse(steps.find((step) => step.id === "history")?.run);
  const origin = await createTestTempDirectory("rea-history-origin-");
  await workflowGit(origin, ["init", "-q", "--template="]);
  const tree = await workflowGit(origin, ["write-tree"]);
  const commit = (label: string, ...parents: string[]) =>
    workflowGit(origin, [
      "commit-tree",
      tree,
      "-m",
      label,
      ...parents.flatMap((parent) => ["-p", parent]),
    ]);
  const root = await commit("root");
  const shared = await commit("shared", root);
  const side = await commit("side", root);
  const later = await commit("later", shared);
  const base = await commit("base", await commit("latest", later), side);
  const head = await commit("head", shared);
  const merge = await commit("tested", base, head);
  await workflowGit(origin, ["update-ref", "refs/heads/tested", merge]);
  expect(await workflowGit(origin, ["merge-base", base, head])).toBe(shared);
  for (const [depth, visible, complete] of [
    [4, root, false],
    [5, shared, true],
  ] as const) {
    const checkout = await createTestTempDirectory("rea-history-checkout-");
    await workflowGit(checkout, ["init", "-q", "--template="]);
    await workflowGit(checkout, [
      "fetch",
      `--depth=${depth}`,
      pathToFileURL(origin).href,
      "refs/heads/tested",
    ]);
    expect(await workflowGit(checkout, ["merge-base", base, head])).toBe(
      visible,
    );
    const output = join(checkout, "output");
    await executeWorkflowFixture("bash", ["-ec", probe], {
      env: workflowFixtureEnvironment({
        GIT_DIR: join(checkout, ".git"),
        GIT_WORK_TREE: checkout,
        BASE_SHA: base,
        HEAD_SHA: head,
        GITHUB_OUTPUT: output,
      }),
    });
    expect(await readFile(output, "utf8")).toBe(`complete=${complete}\n`);
  }
});

it("rejects a stale PR checkout or mismatched qualification revision before classification", async () => {
  const steps = (await workflow("ci.yml")).jobs.changes!.steps!;
  const index = steps.findIndex((step) => step.env?.SOURCE_SHA);
  expect(index).toBeGreaterThan(
    steps.findIndex((step) => step.uses?.startsWith("actions/checkout@")),
  );
  expect(index).toBeLessThan(steps.findIndex((step) => step.id === "plan"));
  const check = steps[index];
  const checkout = await createTestTempDirectory("rea-classifier-revision-");
  await workflowGit(checkout, ["init", "-q", "--template="]);
  await workflowGit(checkout, ["commit", "--allow-empty", "-qm", "revision"]);
  const head = await workflowGit(checkout, ["rev-parse", "HEAD"]);
  const other = "0".repeat(40);
  const verify = async (event: string, sha: string, source = "") => {
    const context = {
      github: { event_name: event, sha },
      inputs: { source_sha: source },
    };
    if (!stepConditionValue(check?.if, context)) return "skipped";
    await executeWorkflowFixture(
      "bash",
      ["-eo", "pipefail", "-c", z.string().parse(check?.run)],
      {
        cwd: checkout,
        env: workflowFixtureEnvironment({
          GITHUB_SHA: sha,
          SOURCE_SHA: z
            .string()
            .parse(conditionValue(check?.env?.SOURCE_SHA, context)),
        }),
      },
    );
    return "passed";
  };
  expect(await verify("pull_request", head)).toBe("passed");
  expect(await verify("push", head)).toBe("skipped");
  expect(await verify("push", head, head)).toBe("passed");
  await expect(verify("pull_request", other)).rejects.toMatchObject({
    code: 1,
  });
  await expect(verify("push", other, head)).rejects.toMatchObject({ code: 1 });
  await expect(verify("push", head, other)).rejects.toMatchObject({ code: 1 });
});

it("includes release PR qualification in the ordinary required CI gate", async () => {
  const ci = await workflow("ci.yml");
  const full = ci.jobs.changes?.env?.CI_FULL;
  expect(full).toContain("github.event_name == 'pull_request'");
  expect(full).toContain(
    "github.event.pull_request.head.repo.full_name == github.repository",
  );
  expect(full).toContain(
    "startsWith(github.event.pull_request.head.ref, format('release-please--branches--{0}--', github.event.pull_request.base.ref))",
  );
  expect(ci.jobs.required?.name).toBe("CI required");
  expect(ci.jobs.required?.needs).toContain("static-deep");
});
