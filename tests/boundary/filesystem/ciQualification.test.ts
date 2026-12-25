import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { writeCommandStub } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { conditionValue } from "../../support/workflowSteps.js";
import {
  executeWorkflowFixture,
  workflowGit,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";

const qualificationScript = fileURLToPath(
  new URL("../../../scripts/ci/qualification.mjs", import.meta.url),
);
const requiredScript = fileURLToPath(
  new URL("../../../scripts/ci/required.mjs", import.meta.url),
);
const now = Date.now();
const validSha = "a".repeat(40);
const repository = "example/rea";

function artifact(overrides: Record<string, unknown> = {}) {
  return {
    id: 42,
    name: "ci-full-qualification-v1",
    expired: false,
    created_at: new Date(now - 60_000).toISOString(),
    workflow_run: {
      id: 7,
      repository_id: 1,
      head_repository_id: 1,
      head_branch: "main",
      head_sha: validSha,
    },
    ...overrides,
  };
}

function run(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/ci.yml@main",
    event: "schedule",
    run_attempt: 1,
    created_at: new Date(now - 120_000).toISOString(),
    head_sha: validSha,
    head_branch: "main",
    head_repository: { full_name: repository },
    ...overrides,
  };
}

async function admissionFixture(
  candidate: Record<string, unknown> = artifact(),
  candidateRun: Record<string, unknown> = run(),
  options: {
    apiError?: boolean;
    malformed?: boolean;
    force?: boolean;
    missingFirstRun?: boolean;
    artifactPages?: unknown[];
  } = {},
) {
  const directory = await createTestTempDirectory("rea-ci-qualification-");
  const bin = join(directory, "bin");
  await mkdir(bin);
  if (options.malformed) {
    await writeFile(join(directory, "artifacts.json"), "not-json");
  } else if (options.artifactPages) {
    for (const [index, page] of options.artifactPages.entries())
      await writeFile(
        join(directory, `artifacts-${index + 1}.json`),
        JSON.stringify(page),
      );
  } else {
    const artifacts = options.missingFirstRun
      ? [
          {
            ...artifact(),
            workflow_run: { ...artifact().workflow_run, id: 8 },
          },
          candidate,
        ]
      : [candidate];
    await writeFile(
      join(directory, "artifacts.json"),
      JSON.stringify({ artifacts, run: candidateRun }),
    );
  }
  await writeFile(join(directory, "run.json"), JSON.stringify(candidateRun));
  await writeCommandStub(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      'echo "$4" >> requests.log',
      'if [ "$GH_API_ERROR" = "true" ]; then exit 1; fi',
      'case "$*" in',
      "  *actions/artifacts*)",
      "    if [ -f artifacts.json ]; then exec cat artifacts.json; fi",
      "    page=1",
      '    for argument in "$@"; do',
      '      case "$argument" in page=*) page="${argument#page=}" ;; esac',
      "    done",
      '    cat "artifacts-$page.json" ;;',
      "  *actions/runs/7*) cat run.json ;;",
      '  *actions/runs/8*) echo "$GH_FIRST_RUN_ERROR" >&2; exit 1 ;;',
      "  *) exit 2 ;;",
      "esac",
      "",
    ].join("\n"),
  );
  const output = join(directory, "github-output");
  await writeFile(output, "");
  const env = {
    ...workflowFixtureEnvironment(),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GH_API_ERROR: String(options.apiError ?? false),
    CI_REPOSITORY: repository,
    CI_REPOSITORY_ID: "1",
    CI_DEFAULT_BRANCH: "main",
    HEAD_SHA: validSha,
    GITHUB_RUN_ID: "100",
    GITHUB_OUTPUT: output,
    ...(options.force ? { CI_FORCE_FULL: "true" } : {}),
  };
  return { directory, output, env };
}

async function decide(
  candidate?: Record<string, unknown>,
  candidateRun?: Record<string, unknown>,
  options?: {
    apiError?: boolean;
    malformed?: boolean;
    force?: boolean;
    missingFirstRun?: boolean;
    artifactPages?: unknown[];
  },
) {
  const fixture = await admissionFixture(candidate, candidateRun, options);
  const result = await executeWorkflowFixture(
    process.execPath,
    [qualificationScript],
    {
      cwd: fixture.directory,
      env: fixture.env,
    },
  );
  return {
    ...fixture,
    decision: z
      .record(z.string(), z.unknown())
      .parse(JSON.parse(result.stdout)),
    outputText: await readFile(fixture.output, "utf8"),
  };
}

it("reuses only a recent trusted full qualification for the exact default-branch SHA", async () => {
  const { decision, outputText } = await decide(
    undefined,
    run({
      repository: { id: 1, full_name: "Example/REA" },
      head_repository: { id: 1, full_name: repository },
    }),
  );
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
  expect(Object.keys(decision).sort()).toEqual([
    "reason",
    "run_full",
    "run_id",
  ]);
  expect(outputText).toContain("run_full=false\n");
  expect(outputText).toContain("run_id=7\n");
});

it("reuses the next verified qualification after a run disappears", async () => {
  const { decision } = await decide(undefined, undefined, {
    missingFirstRun: true,
  });
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
});

it("reuses a verified qualification beyond the first artifact page", async () => {
  const unrelated = Array.from({ length: 100 }, (_, index) => ({
    ...artifact({ id: 1_000 + index }),
    workflow_run: {
      ...artifact().workflow_run,
      id: 20 + index,
      head_sha: "b".repeat(40),
    },
  }));
  const { decision, directory } = await decide(undefined, undefined, {
    artifactPages: [
      { total_count: 101, artifacts: unrelated },
      { total_count: 101, artifacts: [artifact()] },
    ],
  });
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
  expect(
    (await readFile(join(directory, "requests.log"), "utf8"))
      .trim()
      .split("\n")
      .filter((line) => line === "repos/example/rea/actions/artifacts"),
  ).toHaveLength(2);
});

it("reuses a trusted receipt before requesting a later page", async () => {
  const expired = Array.from({ length: 99 }, (_, index) =>
    artifact({ id: 1_000 + index, expired: true }),
  );
  const { decision, directory } = await decide(undefined, undefined, {
    artifactPages: [
      { total_count: 101, artifacts: [artifact(), ...expired] },
      null,
    ],
  });
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
  expect(
    (await readFile(join(directory, "requests.log"), "utf8"))
      .trim()
      .split("\n"),
  ).toEqual([
    "repos/example/rea/actions/artifacts",
    "repos/example/rea/actions/runs/7",
  ]);
});

it.each([
  "gh: API rate limit exceeded for fixture (HTTP 403)",
  "gh: Too Many Requests (HTTP 429)",
])(
  "runs fresh validation when the receipt lookup is throttled: %s",
  async (error) => {
    const fixture = await admissionFixture(undefined, undefined, {
      missingFirstRun: true,
    });
    const result = await executeWorkflowFixture(
      process.execPath,
      [qualificationScript],
      {
        cwd: fixture.directory,
        env: {
          ...fixture.env,
          GH_FIRST_RUN_ERROR: error,
          CI_QUALIFICATION_TIER: "fast",
        },
      },
    );
    expect(
      (await readFile(join(fixture.directory, "requests.log"), "utf8"))
        .trim()
        .split("\n"),
    ).toEqual([
      "repos/example/rea/actions/artifacts",
      "repos/example/rea/actions/runs/8",
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      run_full: true,
      reason: "Qualification lookup unavailable; running full validation",
    });
  },
);

const rejectedCandidates: Array<
  [string, () => Record<string, unknown>, () => Record<string, unknown>]
> = [
  [
    "old",
    () =>
      artifact({
        created_at: new Date(now - 24 * 60 * 60 * 1000 - 1).toISOString(),
      }),
    run,
  ],
  [
    "future",
    () => artifact({ created_at: new Date(now + 60_000).toISOString() }),
    run,
  ],
  ["expired", () => artifact({ expired: true }), run],
  [
    "foreign run repository ID",
    artifact,
    () => run({ repository: { id: 2, full_name: repository } }),
  ],
  [
    "foreign run repository name",
    artifact,
    () => run({ repository: { id: 1, full_name: "other/rea" } }),
  ],
  [
    "foreign run head repository ID",
    artifact,
    () => run({ head_repository: { id: 2, full_name: repository } }),
  ],
  [
    "foreign repository",
    () =>
      artifact({
        workflow_run: { ...artifact().workflow_run, repository_id: 2 },
      }),
    run,
  ],
  [
    "foreign branch",
    () =>
      artifact({
        workflow_run: { ...artifact().workflow_run, head_branch: "other" },
      }),
    run,
  ],
  [
    "foreign SHA",
    () =>
      artifact({
        workflow_run: { ...artifact().workflow_run, head_sha: "b".repeat(40) },
      }),
    run,
  ],
  [
    "untrusted workflow",
    artifact,
    () => run({ path: ".github/workflows/release.yml" }),
  ],
  [
    "receipt older than the workflow",
    () => artifact({ created_at: new Date(now - 180000).toISOString() }),
    run,
  ],
  [
    "receipt left over from a previous attempt",
    artifact,
    () =>
      run({
        run_attempt: 2,
        run_started_at: new Date(now - 30000).toISOString(),
      }),
  ],
  ["rerun without a verifiable start", artifact, () => run({ run_attempt: 2 })],
  [
    "receipt without a verified producer attempt",
    artifact,
    () => run({ run_attempt: undefined }),
  ],
  ["failed run", artifact, () => run({ conclusion: "failure" })],
  [
    "old producer rerun with a fresh artifact",
    artifact,
    () =>
      run({ created_at: new Date(now - 25 * 60 * 60 * 1000).toISOString() }),
  ],
  ["wrong workflow event", artifact, () => run({ event: "push" })],
];

it.each(rejectedCandidates)(
  "runs full qualification for a %s candidate",
  async (_name, makeArtifact, makeRun) => {
    const { decision } = await decide(makeArtifact(), makeRun());
    expect(decision.run_full).toBe(true);
  },
);

it.each([
  ["API error", { apiError: true }],
  ["malformed query response", { malformed: true }],
] as const)("fails closed on %s", async (_name, options) => {
  const { decision } = await decide(undefined, undefined, options);
  expect(decision.run_full).toBe(true);
});

it("lets the daily force-full setting bypass the GitHub API", async () => {
  const { decision } = await decide(undefined, undefined, {
    force: true,
    apiError: true,
  });
  expect(decision).toMatchObject({ run_full: true });
  expect(decision.reason).toContain("Forced");
});

it("keeps the forced daily qualification out of the routine pending slot", async () => {
  const { concurrency } = await workflowContract();
  const ref = "refs/heads/main";
  const routing = (
    eventName: string,
    schedule = "",
    options: {
      number?: number;
      labelNames?: string[];
      sourceSha?: string;
    } = {},
  ) => {
    const evaluate = (part: string) =>
      conditionValue(
        part.replaceAll(
          "github.event.pull_request.labels.*.name",
          "pullRequestLabelNames",
        ),
        {
          github: {
            event_name: eventName,
            event: { schedule, pull_request: { number: options.number } },
            ref,
          },
          inputs: { source_sha: options.sourceSha ?? "" },
          pullRequestLabelNames: options.labelNames ?? [],
          contains: (labels: string[], label: string) => labels.includes(label),
        },
      );
    return {
      group: concurrency.group.replace(/\$\{\{[\s\S]*?\}\}/gu, (part) =>
        String(evaluate(part)),
      ),
      cancel: evaluate(concurrency["cancel-in-progress"]),
    };
  };

  expect(routing("schedule", "23 3 * * *")).toEqual({
    group: `ci-qualification-daily-${ref}`,
    cancel: false,
  });
  for (const schedule of [
    "23 1,5,7,11,13,17,19,23 * * *",
    "23 9,15,21 * * *",
  ]) {
    expect(routing("schedule", schedule)).toEqual({
      group: `ci-qualification-${ref}`,
      cancel: false,
    });
  }
  expect(routing("workflow_dispatch", "23 3 * * *")).toEqual({
    group: `ci-qualification-${ref}`,
    cancel: false,
  });
  expect(routing("push")).toEqual({
    group: `ci-feedback-${ref}`,
    cancel: false,
  });
  expect(routing("pull_request", "", { number: 23 })).toEqual({
    group: "ci-feedback-23",
    cancel: true,
  });
  expect(
    routing("pull_request", "", { number: 23, labelNames: ["ci:full"] }),
  ).toEqual({ group: "ci-qualification-23", cancel: false });
  expect(routing("push", "", { sourceSha: validSha })).toEqual({
    group: `ci-qualification-${validSha}`,
    cancel: false,
  });
});

let workflow: ReturnType<typeof readWorkflowContract> | undefined;

function workflowContract() {
  return (workflow ??= readWorkflowContract());
}

async function readWorkflowContract() {
  const workflowPath = new URL(
    "../../../.github/workflows/ci.yml",
    import.meta.url,
  );
  const parsed = parse(await readFile(workflowPath, "utf8"));
  return z
    .object({
      concurrency: z.object({
        group: z.string(),
        "cancel-in-progress": z.string(),
      }),
      jobs: z.record(
        z.string(),
        z.object({ needs: z.unknown().optional() }).passthrough(),
      ),
    })
    .parse(parsed);
}

async function requiredRun(
  changes: Record<string, string>,
  overrides: {
    failed?: string;
    runId?: string;
    runAttempt?: string;
    event?: string;
  } = {},
) {
  const directory = await createTestTempDirectory("rea-ci-receipt-");
  await workflowGit(directory, ["init", "--initial-branch=main"]);
  await writeFile(join(directory, "fixture.txt"), "qualified source\n");
  await workflowGit(directory, ["add", "."]);
  await workflowGit(directory, ["commit", "-m", "fixture source"]);
  const head = await workflowGit(directory, ["rev-parse", "HEAD"]);
  const { jobs } = await workflowContract();
  const results: Record<
    string,
    { result: string; outputs?: Record<string, string> }
  > = {};
  for (const name of z.array(z.string()).parse(jobs.required?.needs)) {
    results[name] = {
      result:
        name === overrides.failed
          ? "failure"
          : changes.tier === "reused"
            ? "skipped"
            : "success",
    };
  }
  results.changes = {
    result: "success",
    outputs: { test_mode: "full", ...changes },
  };
  const receiptDirectory = join(directory, ".cache", "receipt");
  const output = join(directory, "github-output");
  await writeFile(output, "");
  const env = {
    ...workflowFixtureEnvironment(),
    CI_JOBS: JSON.stringify(results),
    CI_QUALIFICATION_DIRECTORY: receiptDirectory,
    GITHUB_EVENT_NAME: overrides.event ?? "schedule",
    GITHUB_SHA: head,
    GITHUB_RUN_ID: overrides.runId ?? "100",
    GITHUB_RUN_ATTEMPT: overrides.runAttempt ?? "1",
    GITHUB_REPOSITORY: repository,
    GITHUB_OUTPUT: output,
  };
  const result = executeWorkflowFixture(process.execPath, [requiredScript], {
    cwd: directory,
    env,
  });
  return { directory, head, output, result };
}

it("writes a full receipt only after every canonical flag and workflow need pass", async () => {
  const scopesPath = new URL("../../../scripts/ci/scopes.mjs", import.meta.url);
  const { CI_FLAGS } = await import(scopesPath.href);
  const changes = Object.fromEntries(
    CI_FLAGS.map((flag: string) => [flag, "true"]),
  );
  changes.tier = "full";
  const { directory, head, output, result } = await requiredRun(changes);
  await expect(result).resolves.toMatchObject({ stderr: "" });
  const receiptPath = join(directory, ".cache", "receipt", "receipt.json");
  const receipt = z
    .object({
      sourceSha: z.string(),
      runId: z.number(),
      runAttempt: z.number(),
    })
    .parse(JSON.parse(await readFile(receiptPath, "utf8")));
  expect(receipt).toMatchObject({ sourceSha: head, runId: 100, runAttempt: 1 });
  expect(await readFile(output, "utf8")).toContain(
    `receipt_path=${receiptPath}\n`,
  );
  expect(await readFile(output, "utf8")).toContain(
    "receipt_name=ci-full-qualification-v1\n",
  );
});

it.each([
  ["failed selected lane", { failed: "sqlite-runtime" }],
  ["partial full scope", {}],
] as const)(
  "does not issue a receipt after %s",
  async (caseName, overrides) => {
    const scopesPath = new URL(
      "../../../scripts/ci/scopes.mjs",
      import.meta.url,
    );
    const { CI_FLAGS } = await import(scopesPath.href);
    const changes = Object.fromEntries(
      CI_FLAGS.map((flag: string) => [flag, "true"]),
    );
    changes.tier = "full";
    if (caseName === "partial full scope") changes.sqlite = "false";
    const outcome = await requiredRun(changes, overrides);
    await expect(outcome.result).rejects.toMatchObject({ code: 1 });
    await expect(
      readFile(join(outcome.directory, ".cache", "receipt", "receipt.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(outcome.output, "utf8")).not.toContain("receipt_");
  },
);

it("never writes a fresh receipt for a reused scheduled qualification", async () => {
  const scopesPath = new URL("../../../scripts/ci/scopes.mjs", import.meta.url);
  const { CI_FLAGS } = await import(scopesPath.href);
  const changes = Object.fromEntries(
    CI_FLAGS.map((flag: string) => [flag, "false"]),
  );
  changes.tier = "reused";
  changes.qualification_run_id = "7";
  const outcome = await requiredRun(changes);
  const result = await outcome.result;
  await expect(
    readFile(join(outcome.directory, ".cache", "receipt", "receipt.json")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(result.stdout).toContain("Qualification reused from run 7");
  expect(await readFile(outcome.output, "utf8")).not.toContain("receipt_");
});

it.each([
  ["missing receipt run", { qualification_run_id: "" }, "schedule"],
  [
    "the current run as its own receipt",
    { qualification_run_id: "100" },
    "schedule",
  ],
  ["selected validation lane", { sqlite: "true" }, "schedule"],
  ["manual dispatch", {}, "workflow_dispatch"],
] as const)(
  "rejects qualification reuse with %s",
  async (_name, override, event) => {
    const { CI_FLAGS } = await import(
      new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
    );
    const changes: Record<string, string> = {
      ...Object.fromEntries(CI_FLAGS.map((flag: string) => [flag, "false"])),
      tier: "reused",
      qualification_run_id: "7",
      ...override,
    };
    const outcome = await requiredRun(changes, { event });
    await expect(outcome.result).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("scheduled admission receipt"),
    });
    expect(await readFile(outcome.output, "utf8")).not.toContain("receipt_");
  },
);

it("allows warm main-push tier only on push with code-only cache warming and requires static and build", async () => {
  const { CI_FLAGS } = await import(
    new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
  );
  const warmChanges: Record<string, string> = {
    ...Object.fromEntries(CI_FLAGS.map((flag: string) => [flag, "false"])),
    tier: "warm",
    code: "true",
  };
  const passed = await requiredRun(warmChanges, { event: "push" });
  await expect(passed.result).resolves.toMatchObject({
    stdout: expect.stringContaining("Every selected CI lane passed"),
  });
  expect(await readFile(passed.output, "utf8")).not.toContain("receipt_");

  const missingBuild = await requiredRun(warmChanges, {
    event: "push",
    failed: "build",
  });
  await expect(missingBuild.result).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("build"),
  });

  const onPr = await requiredRun(warmChanges, { event: "pull_request" });
  await expect(onPr.result).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Warm main-push tier"),
  });
  const withProvider = await requiredRun(
    { ...warmChanges, sqlite: "true" },
    { event: "push" },
  );
  await expect(withProvider.result).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("Warm main-push tier"),
  });
});

it("records a fast-sweep receipt on scheduled fast runs without letting it satisfy full qualification", async () => {
  const { CI_FLAGS } = await import(
    new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
  );
  const fastChanges: Record<string, string> = {
    ...Object.fromEntries(CI_FLAGS.map((flag: string) => [flag, "false"])),
    tier: "fast",
    code: "true",
  };
  const outcome = await requiredRun(fastChanges, { event: "schedule" });
  await outcome.result;
  expect(await readFile(outcome.output, "utf8")).toContain(
    "receipt_name=ci-fast-sweep-v1\n",
  );
  const receipt = JSON.parse(
    await readFile(
      join(outcome.directory, ".cache", "receipt", "receipt.json"),
      "utf8",
    ),
  );
  expect(receipt).toMatchObject({ schemaVersion: 1, tier: "fast" });

  const fastArtifact = artifact({ name: "ci-fast-sweep-v1" });
  const fullLookup = await decide(fastArtifact, run());
  expect(fullLookup.decision).toMatchObject({ run_full: true });

  const withoutCode = await requiredRun(
    { ...fastChanges, code: "false", docs: "true" },
    { event: "schedule" },
  );
  await expect(withoutCode.result).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("complete portable test suite"),
  });
  expect(await readFile(withoutCode.output, "utf8")).not.toContain("receipt_");
});

it("plans scheduled fast sweeps with code always enabled and all lanes on missing baseline", async () => {
  const { planChanges } = await import(
    new URL("../../../scripts/ci/change-plan.mjs", import.meta.url).href
  );
  const { CI_FLAGS } = await import(
    new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
  );
  const head = "b".repeat(40);
  const base = "a".repeat(40);
  const repo = {
    mergeBase: () => base,
    isAncestor: () => true,
    changedFiles: () => ["docs/testing-lanes.md"],
    readFile: () => "",
    listFiles: () => [],
    readFiles: () => new Map(),
  };
  const proseOnly = planChanges(
    {
      event: "schedule",
      full: false,
      skipFull: false,
      scheduleFast: true,
      base,
      head,
    },
    repo,
  );
  expect(proseOnly.tier).toBe("fast");
  expect(proseOnly.code).toBe(true);
  expect(proseOnly.docs).toBe(true);
  expect(proseOnly.sqlite).toBe(false);

  const missingBaseline = planChanges(
    {
      event: "schedule",
      full: false,
      skipFull: false,
      scheduleFast: true,
      base: "",
      head,
    },
    repo,
  );
  expect(missingBaseline).toMatchObject({
    tier: "fast",
    reasons: ["No valid successful baseline ancestor"],
  });
  for (const flag of CI_FLAGS) expect(missingBaseline[flag]).toBe(true);
});

it("reuses verified qualification when the run reports different repository casing", async () => {
  const { decision } = await decide(
    artifact(),
    run({ head_repository: { full_name: "Example/REA" } }),
  );
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
});

it("reuses a recent receipt uploaded after the rerun began", async () => {
  const { decision } = await decide(
    artifact(),
    run({
      run_attempt: 2,
      run_started_at: new Date(now - 90000).toISOString(),
    }),
  );
  expect(decision.run_full).toBe(false);
});

it("preserves the qualification lookup budget across overlapping artifact pages", async () => {
  const missing = (id: number) =>
    artifact({ id, workflow_run: { ...artifact().workflow_run, id } });
  const unrelated = Array.from({ length: 98 }, (_, i) =>
    artifact({ id: i + 100, expired: true }),
  );
  const { decision, directory } = await decide(undefined, undefined, {
    artifactPages: [
      { total_count: 102, artifacts: [...unrelated, missing(9), missing(8)] },
      { total_count: 102, artifacts: [missing(8), artifact()] },
    ],
  });
  expect(decision).toMatchObject({ run_full: false, run_id: 7 });
  expect(
    (await readFile(join(directory, "requests.log"), "utf8")).match(
      /actions\/runs\/8/gu,
    ),
  ).toHaveLength(1);
});

it.each([
  ["GITHUB_RUN_ID", ""],
  ["GITHUB_RUN_ID", "007"],
  ["CI_REPOSITORY_ID", "1e0"],
] as const)(
  "requires fresh validation for a noncanonical %s=%s",
  async (key, value) => {
    const fixture = await admissionFixture();
    const result = await executeWorkflowFixture(
      process.execPath,
      [qualificationScript],
      { cwd: fixture.directory, env: { ...fixture.env, [key]: value } },
    );
    expect(JSON.parse(result.stdout)).toMatchObject({ run_full: true });
    await expect(
      readFile(join(fixture.directory, "requests.log"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each(["", "007"])(
  "rejects reused receipts when the current workflow identity is ambiguous (%s)",
  async (runId) => {
    const { CI_FLAGS } = await import(
      new URL("../../../scripts/ci/scopes.mjs", import.meta.url).href
    );
    const outcome = await requiredRun(
      {
        ...Object.fromEntries(CI_FLAGS.map((flag: string) => [flag, "false"])),
        tier: "reused",
        qualification_run_id: "7",
      },
      { runId },
    );
    await expect(outcome.result).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("scheduled admission receipt"),
    });
  },
);
