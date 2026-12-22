import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  executeWorkflowFixture,
  workflowFixtureEnvironment,
} from "../../support/workflowGit.js";
import { normalizeWorkflowRun } from "../../../scripts/ci/workflow-run.mjs";

import {
  classifyFailure,
  isEligibleMainRun,
  pullRequestBaseSha,
  readStaticCheckArtifact,
  selectStaticCheckArtifact,
  type CiRun,
  type CiJob,
} from "../../../scripts/ci/artifacts.mjs";
import {
  createGitHubApi,
  reportCiFailures,
  type FailureReportApi,
} from "../../../scripts/ci/failure-report.mjs";

const sha = (digit: string) => digit.repeat(40);
const diagnostic = {
  kind: "lint",
  path: "src/example.ts",
  code: "no-debugger",
  message: "Unexpected debugger statement.",
  severity: "error",
} as const;
const context = (
  sourceSha: string,
  taskHash = "a".repeat(16),
  prHeadSha?: string,
) => ({
  version: 1 as const,
  sourceSha,
  ...(prHeadSha ? { prHeadSha } : {}),
  sourceClean: true,
  nodeVersion: "v24.18.0",
  npmVersion: "11.16.0",
  turboVersion: "2.11.7",
  platform: "linux",
  architecture: "x64",
  taskHashes: { lint: taskHash },
});
const run = (overrides: Partial<CiRun> = {}) =>
  normalizeWorkflowRun({
    id: 10,
    run_attempt: 1,
    status: "completed",
    conclusion: "failure",
    event: "pull_request",
    path: ".github/workflows/ci.yml@main",
    head_sha: sha("a"),
    head_branch: "feature",
    repository: { full_name: "owner/rea" },
    pull_requests: [
      { base: { sha: sha("b"), repo: { full_name: "owner/rea" } } },
    ],
    ...overrides,
  });
it("requires string commit identities for main and pull request attribution", () => {
  const main = { ...run({ event: "push", head_branch: "main" }) };
  expect(isEligibleMainRun(main, "main", "owner/rea")).toBe(true);
  expect(
    isEligibleMainRun({ ...main, head_sha: [sha("a")] }, "main", "owner/rea"),
  ).toBe(false);
  const pull = { ...run() };
  expect(pullRequestBaseSha(pull, "owner/rea")).toBe(sha("b"));
  const base = { repo: { full_name: "owner/rea" }, sha: [sha("b")] };
  expect(
    pullRequestBaseSha({ ...pull, pull_requests: [{ base }] }, "owner/rea"),
  ).toBeNull();
  expect(
    pullRequestBaseSha({ ...pull, pull_requests: [null] }, "owner/rea"),
  ).toBeNull();
});

it("requires consistent identity for a workflow run's compact base repository", () => {
  const base = (repo: { id?: number; full_name?: string }) =>
    pullRequestBaseSha(
      run({
        repository: { id: 42, full_name: "owner/rea" },
        pull_requests: [{ base: { sha: sha("b"), repo } }],
      }),
      "owner/rea",
    );
  expect(base({ id: 42 })).toBe(sha("b"));
  expect(base({ id: 41 })).toBeNull();
  expect(base({})).toBeNull();
  expect(base({ id: 42, full_name: "other/rea" })).toBeNull();
  expect(base({ id: 41, full_name: "owner/rea" })).toBeNull();
});

const job = (overrides: Partial<CiJob> = {}) => ({
  name: "Static checks",
  status: "completed",
  conclusion: "failure",
  ...overrides,
});

const comparison = (): Parameters<typeof classifyFailure>[0] => ({
  repository: "owner/rea",
  defaultBranch: "main",
  run: run(),
  job: job(),
  diagnostics: [diagnostic],
  context: context(sha("a")),
  mainRun: run({
    id: 20,
    event: "push",
    head_sha: sha("c"),
    head_branch: "main",
    pull_requests: [],
  }),
  mainJob: job(),
  mainDiagnostics: [diagnostic],
  mainContext: context(sha("c")),
  executionSourcesVerified: true,
  ancestry: { status: "ahead", mergeBaseSha: sha("c") },
  blobs: { "src/example.ts": true },
});

it("attributes a deep duplication failure when both gates record the same jscpd task", () => {
  const duplicate = { kind: "jscpd" as const, paths: ["src/a.ts", "src/b.ts"] };
  const deepContext = (sourceSha: string) => ({
    ...context(sourceSha),
    taskHashes: { jscpd: "c".repeat(16) },
  });
  expect(
    classifyFailure({
      ...comparison(),
      job: job({ name: "Deep static checks" }),
      mainJob: job({ name: "Deep static checks" }),
      diagnostics: [duplicate],
      mainDiagnostics: [duplicate],
      context: deepContext(sha("a")),
      mainContext: deepContext(sha("c")),
      blobs: { "src/a.ts": true, "src/b.ts": true },
    }),
  ).toEqual({
    classification: "matching-main-diagnostics",
    reason:
      "supported_diagnostics_match_failed_task_and_source_on_verified_main_ancestor",
  });
});

it("attributes only an identical structured lint failure with matching task, context, ancestry, and source blob", () => {
  const result = classifyFailure(comparison());
  expect(result).toEqual({
    classification: "matching-main-diagnostics",
    reason:
      "supported_diagnostics_match_failed_task_and_source_on_verified_main_ancestor",
  });
});

it.each(["context", "mainContext"] as const)(
  "keeps mixed legacy and canonical lint receipts unknown when %s uses the old task",
  (side) => {
    const input = comparison();
    const receipt = input[side]!;
    expect(
      classifyFailure({
        ...input,
        [side]: {
          ...receipt,
          taskHashes: { "lint:built": "a".repeat(16) },
        },
      }),
    ).toEqual({
      classification: "unknown",
      reason: "owning_task_hash_differs",
    });
  },
);

it.each([
  ...[
    "nodeVersion",
    "npmVersion",
    "turboVersion",
    "platform",
    "architecture",
  ].map((field) => [field, { [field]: "" }] as const),
  ["optional head hash", { prHeadSha: "bad" }],
  [
    "unrelated task hash",
    { taskHashes: { lint: "a".repeat(16), typecheck: "bad" } },
  ],
] as const)(
  "keeps malformed %s provenance unknown on either side",
  (_label, invalid) => {
    for (const side of ["context", "mainContext"] as const) {
      const input = comparison();
      expect(
        classifyFailure({
          ...input,
          [side]: { ...input[side], ...invalid },
        }),
      ).toEqual({
        classification: "unknown",
        reason: "static_task_context_missing_or_invalid",
      });
    }
  },
);

it.each(["path", "code"] as const)(
  "keeps applicability unknown when the lint %s is unavailable on both runs",
  (missing) => {
    const { [missing]: _omitted, ...retained } = diagnostic;
    expect(
      classifyFailure({
        ...comparison(),
        diagnostics: [retained],
        mainDiagnostics: [retained],
      }),
    ).toEqual({
      classification: "unknown",
      reason: "diagnostic_shape_not_supported",
    });
  },
);

it.each([
  ["task hash", { mainContext: context(sha("c"), "b".repeat(16)) }],
  ["dirty source", { context: { ...context(sha("a")), sourceClean: false } }],
  [
    "toolchain",
    { mainContext: { ...context(sha("c")), turboVersion: "other" } },
  ],
  [
    "source sha",
    { context: context(sha("d")), executionSourcesVerified: false },
  ],
  [
    "diagnostic",
    { mainDiagnostics: [{ ...diagnostic, message: "different message" }] },
  ],
  ["content", { blobs: { "src/example.ts": false } }],
  ["ancestry", { ancestry: { status: "diverged", mergeBaseSha: sha("e") } }],
  ["canceled job", { job: job({ conclusion: "cancelled" }) }],
  ["not a static job", { job: job({ name: "Test shard (1)" }) }],
  [
    "deep gate compared with the fast gate",
    { job: job({ name: "Deep static checks" }) },
  ],
] as const)("does not attribute on mismatched %s", (_label, overrides) => {
  const result = classifyFailure({ ...comparison(), ...overrides });
  expect(result.classification).toBe("unknown");
});

it.each([
  [{}, "diagnostic_source_blob_identity_unavailable"],
  [
    { "src/example.ts": false },
    "diagnostic_source_content_not_identical_at_main_and_tested_base",
  ],
] as const)(
  "distinguishes unavailable blob identity from verified differences (%s)",
  (blobs, reason) => {
    expect(classifyFailure({ ...comparison(), blobs })).toEqual({
      classification: "unknown",
      reason,
    });
  },
);

it("reuses complete collector pages for the requested attempt and falls back to GitHub otherwise", async () => {
  const directory = await createTestTempDirectory("rea-ci-collected-jobs-");
  const runDirectory = join(directory, "10-2");
  await mkdir(runDirectory);
  const job = {
    id: 7,
    run_id: 10,
    run_attempt: 2,
    name: "Static checks",
    status: "completed",
    conclusion: "failure",
  };
  const remote = { ...job, id: 8 };
  const requests: string[] = [];
  const api = createGitHubApi({
    token: "fixture-token",
    collectedJobsDirectory: directory,
    apiRequest: async (_method, endpoint) => {
      requests.push(endpoint);
      return { total_count: 1, jobs: [remote] };
    },
  });
  const path = join(runDirectory, "jobs.json");
  await writeFile(path, JSON.stringify([{ total_count: 1, jobs: [job] }]));
  await expect(api.getJobs("owner/rea", 10, 2)).resolves.toEqual([job]);
  const full = Array.from({ length: 100 }, (_, index) => ({
    ...job,
    id: index + 1,
  }));
  await writeFile(
    path,
    JSON.stringify([
      { total_count: 101, jobs: full },
      { total_count: 101, jobs: [{ ...job, id: 101 }] },
    ]),
  );
  await expect(api.getJobs("owner/rea", 10, 2)).resolves.toHaveLength(101);
  expect(requests).toEqual([]);

  for (const page of [
    { total_count: 0, jobs: [] },
    { total_count: 1, jobs: [{ ...job, conclusion: "success" }] },
    { total_count: 1, jobs: [{ ...job, conclusion: null }] },
    { jobs: [job] },
    { total_count: 2, jobs: [job] },
    { total_count: 1, jobs: [{ ...job, run_attempt: 1 }] },
    { total_count: 1, jobs: [{ ...job, run_id: 11 }] },
    { total_count: 1, jobs: [{ ...job, status: "in_progress" }] },
    { total_count: 2, jobs: [job, job] },
    { total_count: 1, jobs: [{ ...job, id: null }] },
  ]) {
    await writeFile(path, JSON.stringify([page]));
    await expect(api.getJobs("owner/rea", 10, 2)).resolves.toEqual([remote]);
    expect(requests.pop()).toBe(
      "repos/owner/rea/actions/runs/10/attempts/2/jobs?per_page=100&page=1",
    );
  }
  await expect(api.getJobs("owner/rea", 10, 3)).rejects.toThrow(/attempt/u);
  expect(requests).toEqual([
    "repos/owner/rea/actions/runs/10/attempts/3/jobs?per_page=100&page=1",
  ]);
});

it("shares immutable blob reads within a failure report without spending the request budget twice", async () => {
  const calls: string[] = [];
  const client = () =>
    createGitHubApi({
      token: "fixture",
      async apiRequest(_method, endpoint) {
        calls.push(endpoint);
        return {
          type: "file",
          sha: endpoint.includes(sha("c")) ? sha("e") : sha("d"),
        };
      },
    });
  const api = client();
  const paths = Array.from({ length: 50 }, (_, i) => `src/file-${i}.ts`);
  for (let i = 0; i < 3; i++) {
    const result = await api.getBlobIdentity(
      "owner/rea",
      sha("a"),
      sha("b"),
      paths,
    );
    expect(Object.values(result)).toEqual(paths.map(() => true));
  }
  expect(calls).toHaveLength(100);
  const path = "src/file-0.ts";
  expect(
    await api.getBlobIdentity("owner/rea", sha("a"), sha("c"), [path]),
  ).toEqual({ [path]: false });
  expect(calls).toHaveLength(101);
  await api.getBlobIdentity("other/rea", sha("a"), sha("b"), [path]);
  await client().getBlobIdentity("owner/rea", sha("a"), sha("b"), [path]);
  expect(calls).toHaveLength(105);
});

it("keeps the request budget for later failures after a decisive source mismatch", async () => {
  let requests = 0;
  const api = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      requests++;
      const differs =
        endpoint.includes("/changed-") && endpoint.endsWith(sha("b"));
      return { type: "file", sha: differs ? sha("e") : sha("f") };
    },
  });
  const paths = Array.from({ length: 50 }, (_, i) => `src/matched-${i}.ts`);
  for (let group = 0; group < 3; group++) {
    const files = paths.map((_, i) => `src/changed-${group}-${i}.ts`);
    const diagnostics = files.map((path) => ({ ...diagnostic, path }));
    const blobs = await api.getBlobIdentity(
      "owner/rea",
      sha("c"),
      sha("b"),
      files,
    );
    expect(
      classifyFailure({
        ...comparison(),
        diagnostics,
        mainDiagnostics: diagnostics,
        blobs,
      }),
    ).toMatchObject({
      classification: "unknown",
      reason: "diagnostic_source_content_not_identical_at_main_and_tested_base",
    });
  }
  const matched = await api.getBlobIdentity(
    "owner/rea",
    sha("c"),
    sha("b"),
    paths,
  );
  expect(Object.values(matched)).toEqual(paths.map(() => true));
  expect(requests).toBe(106);
});

it("retries failed blob reads and never caches mutable refs", async () => {
  let calls = 0;
  const api = createGitHubApi({
    token: "fixture",
    async apiRequest() {
      calls++;
      if (calls === 1) throw new Error("temporary failure");
      return { type: "file", sha: sha("a") };
    },
  });
  const compare = (ref: string) =>
    api.getBlobIdentity("owner/rea", ref, ref, ["src/example.ts"]);
  await expect(compare(sha("a"))).rejects.toThrow("temporary failure");
  await expect(compare(sha("a"))).resolves.toEqual({ "src/example.ts": true });
  expect(calls).toBe(2);
  await compare("main");
  await compare("main");
  expect(calls).toBe(6);
});

it("reserves blob requests for failures that fit the comparison path limit", async () => {
  const directory = await createTestTempDirectory("rea-ci-path-budget-");
  const { run: pr, mainRun } = comparison();
  const groups = [51, 51, 51, 50].map((count, index) =>
    Array.from({ length: count }, (_, file) => ({
      ...diagnostic,
      path: `src/group-${index}/file-${file}.ts`,
    })),
  );
  const last = groups[3]!;
  last.push(last[0]!);
  let requests = 0;
  const { getBlobIdentity } = createGitHubApi({
    token: "fixture",
    async apiRequest() {
      requests++;
      return { type: "file", sha: sha("f") };
    },
  });
  const api: FailureReportApi = {
    async getRun(_repo, id) {
      return id === 20 ? mainRun : { ...pr, id };
    },
    async getJobs(_repo, id) {
      return [{ ...job(), run_id: Number(id), run_attempt: 1 }];
    },
    async getStaticEvidence(_repo, selected) {
      return {
        context: context(selected.head_sha!),
        diagnostics:
          selected.id === 20
            ? groups.flat()
            : groups[Number(selected.id) - 10]!,
      };
    },
    async getAncestry() {
      return { status: "ahead", mergeBaseSha: sha("c") };
    },
    async verifyExecutionSource() {
      return true;
    },
    getBlobIdentity,
  };
  const report = await reportCiFailures({
    repository: "owner/rea",
    defaultBranch: "main",
    api,
    outputDirectory: directory,
    batchManifest: {
      repository: "owner/rea",
      runs: [10, 11, 12, 13, 20].map((id) => ({
        id,
        runAttempt: 1,
        workflow: "CI",
        event: id === 20 ? "push" : "pull_request",
        headBranch: id === 20 ? "main" : "feature",
        conclusion: "failure",
        status: "collected",
      })),
    },
  });
  expect(report.failures[3]?.classification).toBe("matching-main-diagnostics");
  expect(requests).toBe(100);
  for (const failure of report.failures.slice(0, 3))
    expect(failure).toMatchObject({
      classification: "unknown",
      reason: "diagnostic_path_limit_exceeded",
    });
});

it("writes informational JSON and Markdown from the supplied manifest using only read API calls", async () => {
  const directory = await createTestTempDirectory("rea-ci-failure-test-");
  const calls: string[] = [];
  const manifest = {
    repository: "owner/rea",
    truncation: [],
    coverage: { exhaustive: false },
    runs: [
      {
        id: 10,
        runAttempt: 1,
        workflow: "CI",
        event: "pull_request",
        conclusion: "failure",
        status: "collected",
      },
      {
        id: 11,
        runAttempt: 1,
        workflow: "CI",
        event: "pull_request",
        conclusion: "success",
        status: "collected",
      },
    ],
  };
  const failedRun = run();
  const api: FailureReportApi = {
    async getRun(_repository, id) {
      calls.push(`run:${id}`);
      return failedRun;
    },
    async getJobs(_repository, id) {
      calls.push(`jobs:${id}`);
      return [{ ...job(), run_id: Number(id), run_attempt: 1 }];
    },
    async getStaticEvidence() {
      calls.push("artifact");
      return null;
    },
    async getAncestry() {
      throw new Error("must not compare without evidence");
    },
    async verifyExecutionSource() {
      throw new Error("must not verify source without evidence");
    },
    async getBlobIdentity() {
      throw new Error("must not inspect blobs without evidence");
    },
  };
  const report = await reportCiFailures({
    repository: "owner/rea",
    defaultBranch: "main",
    batchManifest: manifest,
    api,
    outputDirectory: directory,
  });
  expect(calls).toEqual(["run:10", "jobs:10"]);
  expect(report).toMatchObject({
    informationalOnly: true,
    gateEffect: "none; this report never changes CI conclusions",
    counts: { unknown: 1 },
  });
  const json = JSON.parse(
    await readFile(join(directory, "report.json"), "utf8"),
  );
  const markdown = await readFile(join(directory, "report.md"), "utf8");
  expect(json.failures[0]).toMatchObject({
    classification: "unknown",
    reason: "no_matching_verified_main_failure",
  });
  expect(markdown).toContain("Informational only");
  expect(markdown).toContain("Unknown means evidence was incomplete");
});

it.each(["failure", "timed_out"])(
  "recovers displaced default-branch evidence from a full %s page",
  async (conclusion) => {
    const createdAt = "2026-12-16T11:00:00.000Z";
    const branch = "release/current";
    const calls: URLSearchParams[] = [];
    const main = {
      ...run({ id: 900, event: "push", head_branch: branch, conclusion }),
      created_at: createdAt,
    };
    const api = createGitHubApi({
      token: "fixture",
      async apiRequest(_method, endpoint) {
        const query = new URL(endpoint, "https://fixture.invalid").searchParams;
        calls.push(query);
        if (query.get("status") !== conclusion)
          return { total_count: 0, workflow_runs: [] };
        if (query.has("branch"))
          return {
            total_count: 4,
            workflow_runs: [
              main,
              { ...main, id: 901, head_branch: "other" },
              { ...main, id: 902, event: "pull_request" },
              main,
            ],
          };
        return {
          total_count: 105,
          workflow_runs: Array.from({ length: 100 }, (_, i) => ({
            ...run({ id: i + 1, conclusion }),
            created_at: createdAt,
          })),
        };
      },
    });
    const index = await api.listRecentFailures("owner/rea", createdAt, branch);
    expect(index.truncated).toBe(true);
    expect(
      index.runs.filter((item) => item.event === "push").map((item) => item.id),
    ).toEqual([900]);
    expect(index.runs).toHaveLength(101);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.get("branch")).toBe(branch);
    expect(calls[2]?.get("created")).toBe(`>=${createdAt}`);
    expect(calls[2]?.get("status")).toBe(conclusion);
  },
);

it("recovers the default branch when unrelated pushes fill the live index", async () => {
  const created = "2026-12-16T11:00:00.000Z";
  const calls: URLSearchParams[] = [];
  const api = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      const query = new URL(endpoint, "https://fixture.invalid").searchParams;
      calls.push(query);
      if (query.get("status") !== "failure")
        return { total_count: 0, workflow_runs: [] };
      if (query.get("branch") === "main")
        return {
          total_count: 1,
          workflow_runs: [
            {
              ...run({ id: 900, event: "push", head_branch: "main" }),
              created_at: created,
            },
          ],
        };
      expect(query.get("exclude_pull_requests")).toBe("true");
      return {
        total_count: 101,
        workflow_runs: Array.from({ length: 100 }, (_, i) => ({
          ...run({
            id: i + 1,
            event: "push",
            head_branch: `release/${i}`,
          }),
          created_at: created,
        })),
      };
    },
  });
  const index = await api.listRecentFailures("owner/rea", created, "main");
  expect(index.truncated).toBe(true);
  expect(index.runs.some((item) => item.headBranch === "main")).toBe(true);
  expect(calls).toHaveLength(3);
  expect(calls[2]?.get("branch")).toBe("main");
});

it.each(["already covered", "unrelated pushes", "lookup failed"])(
  "bounds supplementary failure reads when %s",
  async (scenario) => {
    const created = "2026-12-16T11:00:00.000Z";
    let requests = 0;
    const api = createGitHubApi({
      token: "fixture",
      async apiRequest(_method, endpoint) {
        requests++;
        if (endpoint.includes("branch=")) throw new Error("branch unavailable");
        if (endpoint.includes("status=timed_out"))
          return { total_count: 0, workflow_runs: [] };
        return {
          total_count: 101,
          workflow_runs: Array.from({ length: 100 }, (_, i) => ({
            ...run({
              id: i + 1,
              event:
                scenario === "unrelated pushes" ||
                (scenario === "already covered" && i === 0)
                  ? "push"
                  : "pull_request",
              head_branch:
                scenario === "already covered" && i === 0 ? "main" : "feature",
            }),
            created_at: created,
          })),
        };
      },
    });
    const index = await api.listRecentFailures("owner/rea", created, "main");
    expect(index.runs).toHaveLength(100);
    expect(requests).toBe(scenario === "already covered" ? 2 : 3);
    expect(index.errors).toEqual(
      scenario === "already covered"
        ? []
        : [{ conclusion: "failure", reason: "branch unavailable" }],
    );
  },
);

it("reports live CI failures that fall outside the timing sample once per attempt", async () => {
  const directory = await createTestTempDirectory("rea-ci-failure-index-");
  const createdAfter = "2026-12-15T12:00:00.000Z";
  const createdAt = "2026-12-16T11:00:00.000Z";
  const indexCalls: string[] = [];
  const attemptCalls: [number, number][] = [];
  const api = createGitHubApi({
    token: "fixture",
    async apiRequest(method, endpoint) {
      expect(method).toBe("GET");
      const url = new URL(`https://api.github.com/${endpoint}`);
      const attempt =
        /^\/repos\/owner\/rea\/actions\/runs\/(\d+)\/attempts\/(\d+)$/u.exec(
          url.pathname,
        );
      if (attempt) {
        attemptCalls.push([Number(attempt[1]), Number(attempt[2])]);
        return run({ id: Number(attempt[1]), run_attempt: Number(attempt[2]) });
      }
      expect(url.pathname).toBe(
        "/repos/owner/rea/actions/workflows/ci.yml/runs",
      );
      indexCalls.push(endpoint);
      const query = url.searchParams;
      expect(query.get("created")).toBe(`>=${createdAfter}`);
      expect(query.get("per_page")).toBe("100");
      if (query.get("status") === "timed_out")
        throw new Error("timed out\r\n- listing unavailable");
      const failure = { ...run(), created_at: createdAt };
      return {
        total_count: 7,
        workflow_runs: [
          failure,
          { ...failure, id: 51, created_at: "2027-02-30T00:00:00Z" },
          { ...failure, id: 52, created_at: { toString: null, valueOf: null } },
          { ...failure, id: 21, run_attempt: 2 },
          { ...failure, id: 30, repository: { full_name: "another/rea" } },
          { ...failure, id: 31, created_at: "2026-12-15T11:59:59.000Z" },
          { ...failure, id: 32, path: ".github/workflows/release.yml" },
        ],
      };
    },
  });
  const failureIndex = await api.listRecentFailures("owner/rea", createdAfter);
  expect(indexCalls).toHaveLength(2);
  expect(failureIndex.runs.map(({ id }) => id)).toEqual([10, 21]);
  const jobCalls: [number, number][] = [];
  const report = await reportCiFailures({
    repository: "owner/rea",
    defaultBranch: "main",
    batchManifest: {
      repository: "owner/rea",
      runs: [
        {
          id: 10,
          runAttempt: 1,
          workflow: "CI",
          event: "pull_request",
          conclusion: "failure",
          status: "collected",
          createdAt,
        },
        {
          id: 21,
          runAttempt: 1,
          workflow: "CI",
          event: "pull_request",
          conclusion: "failure",
          status: "collected",
          createdAt,
        },
      ],
    },
    failureIndex,
    api: {
      ...api,
      async getJobs(_repository, id, attempt) {
        jobCalls.push([Number(id), attempt]);
        return [
          {
            ...job({ name: "Test shard\n(1/12)" }),
            run_id: Number(id),
            run_attempt: attempt,
          },
        ];
      },
    },
    outputDirectory: directory,
    summaryPath: join(directory, "summary.md"),
  });
  const expectedAttempts = [
    [10, 1],
    [21, 1],
    [21, 2],
  ];
  // The listing already returned both attempts of run 21 and run 10; only the
  // manifest-only attempt still needs a per-attempt metadata read.
  expect(attemptCalls).toEqual([[21, 1]]);
  expect(jobCalls).toEqual(expectedAttempts);
  expect(
    report.failures.map(({ runId, runAttempt }) => [runId, runAttempt]),
  ).toEqual(expectedAttempts);
  expect(report.boundedInput.failureIndex).toEqual({
    indexedRuns: 2,
    truncated: true,
    errors: [
      { conclusion: "timed_out", reason: "timed out\r\n- listing unavailable" },
    ],
  });
  const markdown = await readFile(join(directory, "report.md"), "utf8");
  expect(markdown).toContain(
    "- Failure listing (timed_out): timed out - listing unavailable.",
  );
  expect(markdown).toContain("attempt 1, Test shard (1/12):");
  expect(await readFile(join(directory, "summary.md"), "utf8")).toBe(markdown);
  const json = JSON.parse(
    await readFile(join(directory, "report.json"), "utf8"),
  );
  expect(json.failures[0].job).toBe("Test shard\n(1/12)");
});

it.each([
  [22, false],
  [6, true],
] as const)(
  "finds verified main evidence after %s newer PR runs (extra incorrect main hint: %s)",
  async (prCount, incorrectMainHints) => {
    const directory = await createTestTempDirectory("rea-ci-main-proof-");
    const mainSha = sha("c");
    const prHeadSha = sha("a");
    const mergeSha = sha("d");
    const mainRun = run({
      id: 20,
      event: "push",
      head_sha: mainSha,
      head_branch: "main",
      pull_requests: [],
    });
    const prRun = run({
      head_sha: prHeadSha,
      pull_requests: [
        { base: { sha: mainSha, repo: { full_name: "owner/rea" } } },
      ],
    });
    const evidence = (sourceSha: string, prHead?: string) => ({
      context: context(sourceSha, undefined, prHead),
      diagnostics: [diagnostic],
    });
    const lookups: number[] = [];
    const api: FailureReportApi = {
      async getRun(_repository, id) {
        lookups.push(Number(id));
        return Number(id) === 20 ? mainRun : { ...prRun, id };
      },
      async getJobs(_repository, id) {
        return [{ ...job(), run_id: Number(id), run_attempt: 1 }];
      },
      async getStaticEvidence(_repository, selectedRun) {
        return Number(selectedRun.id) === 20
          ? evidence(mainSha)
          : evidence(mergeSha, prHeadSha);
      },
      async verifyExecutionSource(_repository, selectedRun, sourceContext) {
        return selectedRun.event === "pull_request"
          ? sourceContext.sourceSha === mergeSha &&
              sourceContext.prHeadSha === selectedRun.head_sha
          : sourceContext.sourceSha === selectedRun.head_sha;
      },
      async getAncestry() {
        return { status: "ahead", mergeBaseSha: mainSha };
      },
      async getBlobIdentity() {
        return { "src/example.ts": true };
      },
    };
    const result = await reportCiFailures({
      repository: "owner/rea",
      defaultBranch: "main",
      batchManifest: {
        repository: "owner/rea",
        runs: [
          ...(incorrectMainHints
            ? [
                {
                  id: 30,
                  runAttempt: 1,
                  workflow: "CI",
                  event: "push",
                  headBranch: "main",
                  conclusion: "failure",
                  status: "collected",
                },
              ]
            : []),
          ...Array.from({ length: prCount }, (_, index) => ({
            id: 100 + index,
            runAttempt: 1,
            workflow: "CI",
            event: "pull_request",
            headBranch: "feature",
            conclusion: "failure",
            status: "collected",
          })),
          {
            id: 20,
            runAttempt: 1,
            workflow: "CI",
            event: "push",
            headBranch: "main",
            conclusion: "failure",
            status: "collected",
          },
        ],
      },
      api,
      outputDirectory: directory,
    });
    expect(result.failures[0]).toMatchObject({
      runId: 100,
      classification: "matching-main-diagnostics",
      reason:
        "supported_diagnostics_match_failed_task_and_source_on_verified_main_ancestor",
    });
    expect(lookups).toHaveLength(
      Math.min(prCount, 20) + 1 + Number(incorrectMainHints),
    );
    expect(lookups[0]).toBe(incorrectMainHints ? 30 : 20);
    expect(new Set(lookups).size).toBe(lookups.length);
    expect(result.boundedInput.mainCandidateRuns).toBe(1);
    expect(result.failures).toHaveLength(Math.min(prCount, 20));
  },
);

it("keeps all twenty PR comparisons within budget across five main commits", async () => {
  const outputDirectory = await createTestTempDirectory("rea-ci-proof-budget-");
  const repository = "owner/rea";
  const commit = (id: number) => id.toString(16).padStart(40, "0");
  const calls: string[] = [];
  const client = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      calls.push(endpoint);
      if (endpoint.includes("/commits/"))
        return { sha: endpoint.split("/").at(-1) };
      if (endpoint.includes("/compare/")) {
        const ancestor = endpoint.split("/").at(-1)?.split("...")[0];
        return { status: "ahead", merge_base_commit: { sha: ancestor } };
      }
      if (endpoint.includes("/contents/"))
        return {
          type: "file",
          sha:
            endpoint.includes(sha("b")) || endpoint.includes(commit(5))
              ? sha("e")
              : sha("f"),
        };
      throw new Error("Unexpected endpoint");
    },
  });
  const report = await reportCiFailures({
    repository,
    defaultBranch: "main",
    outputDirectory,
    batchManifest: {
      repository,
      runs: Array.from({ length: 25 }, (_, i) => ({
        id: i + 1,
        runAttempt: 1,
        workflow: "CI",
        status: "collected",
        conclusion: "failure",
        event: i < 5 ? "push" : "pull_request",
        headBranch: i < 5 ? "main" : "feature",
      })),
    },
    api: {
      ...client,
      async getRun(_repository, id) {
        return run({
          id,
          head_sha: commit(Number(id)),
          ...(Number(id) <= 5
            ? { event: "push", head_branch: "main", pull_requests: [] }
            : {}),
        });
      },
      async getJobs(_repository, id) {
        return [{ ...job(), run_id: Number(id), run_attempt: 1 }];
      },
      async getStaticEvidence(_repository, selected) {
        const source = commit(Number(selected.id));
        return {
          context: context(
            source,
            undefined,
            selected.event === "pull_request" ? source : undefined,
          ),
          diagnostics: [diagnostic],
        };
      },
    },
  });
  expect(report.counts["matching-main-diagnostics"]).toBe(20);
  expect(calls.filter((path) => path.includes("/compare/"))).toHaveLength(5);
  expect(calls.filter((path) => path.includes("/commits/"))).toHaveLength(25);
  expect(calls.filter((path) => path.includes("/contents/"))).toHaveLength(6);
});

it("retries failed comparisons and separates repositories and ancestry direction", async () => {
  const calls: string[] = [];
  const client = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      calls.push(endpoint);
      if (calls.length === 1) throw new Error("temporary failure");
      return { status: "ahead", merge_base_commit: { sha: sha("a") } };
    },
  });
  const a = sha("a"),
    b = sha("b");
  await expect(client.getAncestry("owner/rea", a, b)).rejects.toThrow(
    "temporary failure",
  );
  await client.getAncestry("owner/rea", a, b);
  await client.getAncestry("owner/rea", a, b);
  await client.getAncestry("other/rea", a, b);
  await client.getAncestry("owner/rea", b, a);
  expect(calls).toHaveLength(4);
});

it("retries failed commit reads and isolates the same SHA by repository", async () => {
  const calls: string[] = [];
  const client = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      calls.push(endpoint);
      if (calls.length === 1) throw new Error("temporary failure");
      return { sha: endpoint.startsWith("repos/owner/") ? sha("a") : sha("b") };
    },
  });
  const verify = (repository: string) =>
    client.verifyExecutionSource(
      repository,
      run({ event: "push", repository: { full_name: repository } }),
      context(sha("a")),
    );
  await expect(verify("owner/rea")).rejects.toThrow("temporary failure");
  await expect(verify("owner/rea")).resolves.toBe(true);
  await expect(verify("owner/rea")).resolves.toBe(true);
  await expect(verify("other/rea")).resolves.toBe(false);
  expect(calls).toEqual(
    ["owner", "owner", "other"].map(
      (owner) => `repos/${owner}/rea/commits/${sha("a")}`,
    ),
  );
});

it("proves checkout merge parents in base-then-PR-head order and rejects false identities", async () => {
  const baseSha = sha("b");
  const headSha = sha("a");
  const mergeSha = sha("c");
  const prRun = run({
    head_sha: headSha,
    repository: { id: 42, full_name: "owner/rea" },
    pull_requests: [{ base: { sha: baseSha, repo: { id: 42 } } }],
  });
  const reversed = sha("d");
  const calls: string[] = [];
  const api = createGitHubApi({
    token: "fixture-token",
    apiRequest: async (_method, endpoint) => {
      calls.push(endpoint);
      return {
        sha: endpoint.endsWith(reversed) ? reversed : mergeSha,
        parents: (endpoint.endsWith(reversed)
          ? [headSha, baseSha]
          : [baseSha, headSha]
        ).map((parentSha) => ({ sha: parentSha })),
      };
    },
  });
  const mergeContext = context(mergeSha, undefined, headSha);
  expect(
    await api.verifyExecutionSource("owner/rea", prRun, mergeContext),
  ).toBe(true);
  const otherBase = run({
    head_sha: headSha,
    pull_requests: [
      { base: { sha: sha("f"), repo: { full_name: "owner/rea" } } },
    ],
  });
  expect(
    await api.verifyExecutionSource("owner/rea", otherBase, mergeContext),
  ).toBe(false);
  expect(calls).toEqual([`repos/owner/rea/commits/${mergeSha}`]);

  expect(
    await api.verifyExecutionSource("owner/rea", prRun, {
      ...mergeContext,
      sourceSha: reversed,
    }),
  ).toBe(false);
  expect(
    await api.verifyExecutionSource("owner/rea", prRun, {
      ...mergeContext,
      prHeadSha: sha("e"),
    }),
  ).toBe(false);
});

it("uses static artifacts only when listing is complete, unique, and tied to this run attempt", () => {
  const artifact = {
    id: 12,
    name: "static-check-reports",
    expired: false,
    workflow_run: { id: 10, head_sha: sha("a") },
  };
  const listing = (totalCount: number, ...artifacts: (typeof artifact)[]) => ({
    total_count: totalCount,
    artifacts,
  });
  const runRecord = { id: 10, head_sha: sha("a") };
  const select = (runId: unknown, recordedId: unknown) => {
    const candidate = {
      ...artifact,
      workflow_run: { ...artifact.workflow_run, id: recordedId },
    };
    return selectStaticCheckArtifact(
      { total_count: 1, artifacts: [candidate] },
      { ...runRecord, id: runId as NonNullable<CiRun["id"]> },
      1,
    );
  };
  expect(select([10], 10)).toBeNull();
  expect(select(10, [10])).toBeNull();
  expect(select(10, "10")).toMatchObject({ id: 12 });
  expect(select("10", 10)).toMatchObject({ id: 12 });
  expect(selectStaticCheckArtifact(listing(1, artifact), runRecord, 1)).toBe(
    artifact,
  );
  expect(
    selectStaticCheckArtifact(listing(2, artifact), runRecord, 1),
  ).toBeNull();
  expect(
    selectStaticCheckArtifact(listing(2, artifact, artifact), runRecord, 1),
  ).toBeNull();
  expect(
    selectStaticCheckArtifact(
      listing(1, { ...artifact, workflow_run: { id: 11, head_sha: sha("a") } }),
      runRecord,
      1,
    ),
  ).toBeNull();
  expect(
    selectStaticCheckArtifact(listing(1, artifact), runRecord, 2),
  ).toBeNull();
  const retry = { ...artifact, id: 14, name: "static-check-reports-attempt-2" };
  const history = listing(2, artifact, retry);
  expect(selectStaticCheckArtifact(history, runRecord, 1)).toBe(artifact);
  expect(selectStaticCheckArtifact(history, runRecord, 2)).toBe(retry);
  expect(selectStaticCheckArtifact(history, runRecord, 3)).toBeNull();
  const deep = { ...artifact, id: 13, name: "static-deep-check-reports" };
  expect(
    selectStaticCheckArtifact(
      listing(2, artifact, deep),
      runRecord,
      1,
      "static-deep-check-reports",
    ),
  ).toBe(deep);
  expect(
    selectStaticCheckArtifact(listing(2, artifact, deep), runRecord, 1),
  ).toBe(artifact);
  expect(
    selectStaticCheckArtifact(
      listing(2, deep, deep),
      runRecord,
      1,
      "static-deep-check-reports",
    ),
  ).toBeNull();
});

it.each([
  [1, ""],
  [2, "-attempt-2"],
])(
  "loads each static gate from its own artifact on attempt %i",
  async (attempt, suffix) => {
    const downloads: string[] = [];
    const queries: string[] = [];
    const api = createGitHubApi({
      token: "fixture-token",
      fetchImpl: async (url) => {
        downloads.push(String(url));
        throw new Error("stop-before-download");
      },
      apiRequest: async (_method, endpoint) => {
        const url = new URL(endpoint, "https://api.github.com");
        expect(url.pathname).toBe("/repos/owner/rea/actions/runs/10/artifacts");
        expect(url.searchParams.get("per_page")).toBe("1");
        const name = url.searchParams.get("name");
        queries.push(name ?? "");
        const artifacts = [
          {
            id: 1,
            name: `static-check-reports${suffix}`,
            expired: false,
            workflow_run: { id: 10, head_sha: sha("a") },
          },
          {
            id: 2,
            name: `static-deep-check-reports${suffix}`,
            expired: false,
            workflow_run: { id: 10, head_sha: sha("a") },
          },
        ].filter((artifact) => artifact.name === name);
        return { total_count: artifacts.length, artifacts };
      },
    });
    const runRecord = { id: 10, run_attempt: attempt, head_sha: sha("a") };
    await expect(
      api.getStaticEvidence("owner/rea", runRecord, {
        name: "Deep static checks",
      }),
    ).rejects.toThrow("stop-before-download");
    await expect(
      api.getStaticEvidence("owner/rea", runRecord, { name: "Static checks" }),
    ).rejects.toThrow("stop-before-download");
    expect(
      await api.getStaticEvidence("owner/rea", runRecord, {
        name: "Test shard (1)",
      }),
    ).toBeNull();
    await expect(
      api.getStaticEvidence(
        "owner/rea",
        { ...runRecord, run_attempt: 3 },
        {
          name: "Static checks",
        },
      ),
    ).resolves.toBeNull();
    expect(queries).toEqual([
      `static-deep-check-reports${suffix}`,
      `static-check-reports${suffix}`,
      "static-check-reports-attempt-3",
    ]);
    expect(downloads).toEqual([
      "https://api.github.com/repos/owner/rea/actions/artifacts/2/zip",
      "https://api.github.com/repos/owner/rea/actions/artifacts/1/zip",
    ]);
  },
);

it("rejects artifact redirects that could send the bearer token to a non-HTTPS host", async () => {
  const calls: string[] = [];
  await expect(
    readStaticCheckArtifact({
      repository: "owner/rea",
      artifactId: 12,
      token: "fixture-token",
      fetchImpl: (async (url: string | URL | Request) => {
        calls.push(String(url));
        return new Response(null, {
          status: 302,
          headers: { location: "http://untrusted.example/artifact.zip" },
        });
      }) as typeof fetch,
    }),
  ).rejects.toThrow("static_artifact_redirect_invalid");
  expect(calls).toEqual([
    "https://api.github.com/repos/owner/rea/actions/artifacts/12/zip",
  ]);
});

it("keeps verified static failure attribution across repository casing", () => {
  const input = comparison();
  const owner = { full_name: "Owner/REA" };
  const result = classifyFailure({
    ...input,
    run: run({
      repository: owner,
      pull_requests: [{ base: { sha: sha("b"), repo: owner } }],
    }),
    mainRun: { ...input.mainRun, repository: owner },
  });
  expect(result.classification).toBe("matching-main-diagnostics");
});

it("reads a full attempt through its final failed job and rejects inconsistent pages", async () => {
  const failed = {
    id: 101,
    run_id: 10,
    run_attempt: 2,
    name: "Static checks",
    status: "completed",
    conclusion: "failure",
  };
  const first = Array.from({ length: 100 }, (_, index) => ({
    ...failed,
    id: index + 1,
    name: `Shard ${index}`,
    conclusion: "success",
  }));
  const requests: string[] = [];
  const read = (total: number, last: unknown) =>
    createGitHubApi({
      token: "fixture-token",
      apiRequest: async (_method, endpoint) => {
        requests.push(endpoint);
        return endpoint.endsWith("page=1")
          ? { total_count: total, jobs: first }
          : last;
      },
    }).getJobs("owner/rea", 10, 2);
  await expect(read(100, null)).resolves.toEqual(first);
  expect(requests).toHaveLength(1);
  await expect(
    read(101, { total_count: 101, jobs: [failed] }),
  ).resolves.toEqual([...first, failed]);
  expect(requests.at(-1)).toBe(
    "repos/owner/rea/actions/runs/10/attempts/2/jobs?per_page=100&page=2",
  );
  await expect(
    read(101, {
      total_count: 101,
      jobs: [{ ...failed, name: "x".repeat(8 * 1024 * 1024 - 1024) }],
    }),
  ).rejects.toThrow(/job_list_too_large/u);
  for (const { last, problem } of [
    {
      last: { total_count: 101, jobs: [first[0]] },
      problem: /duplicate job IDs/u,
    },
    {
      last: { total_count: 101, jobs: [{ ...failed, run_attempt: 3 }] },
      problem: /different workflow run or attempt/u,
    },
    { last: { total_count: 102, jobs: [failed] }, problem: /total_count/u },
    { last: { total_count: 101, jobs: [] }, problem: /total_count/u },
  ])
    await expect(read(101, last)).rejects.toThrow(problem);
});

it("rejects incomplete live job evidence after a collector miss", async () => {
  const item = {
    id: 7,
    run_id: 10,
    run_attempt: 2,
    name: "Static checks",
    status: "completed",
    conclusion: "failure",
  };
  for (const { page, problem } of [
    { page: null, problem: /job_list_incomplete_or_malformed/u },
    { page: { jobs: [item] }, problem: /total_count/u },
    { page: { total_count: 2, jobs: [item] }, problem: /total_count/u },
    {
      page: { total_count: 2, jobs: [item, item] },
      problem: /duplicate job IDs/u,
    },
    {
      page: { total_count: 1, jobs: [{ ...item, run_attempt: 1 }] },
      problem: /different workflow run or attempt/u,
    },
  ]) {
    const api = createGitHubApi({
      token: "fixture-token",
      apiRequest: async () => page,
    });
    await expect(api.getJobs("owner/rea", 10, 2)).rejects.toThrow(problem);
  }
});

it("does not fetch a different run or attempt by coercing malformed IDs", async () => {
  const calls: string[] = [];
  const api = createGitHubApi({
    token: "fixture-token",
    apiRequest: async (_method, endpoint) => {
      calls.push(endpoint);
      return {};
    },
  });
  for (const invalid of ["1e2", "0x10", " 1", "1.0", "01"]) {
    await expect(api.getRun("owner/rea", invalid, 1)).rejects.toThrow(
      /positive safe integers/u,
    );
    await expect(api.getJobs("owner/rea", invalid, 1)).rejects.toThrow(
      /positive safe integers/u,
    );
    await expect(
      api.getJobs("owner/rea", 10, invalid as unknown as number),
    ).rejects.toThrow(/positive safe integers/u);
  }
  expect(calls).toEqual([]);
});

it.each(["run", "job"] as const)(
  "rejects a noncanonical attempt in %s response evidence",
  async (response) => {
    const outputDirectory = await createTestTempDirectory(
      "rea-ci-failure-report-identity-",
    );
    const calls: string[] = [];
    const malformedAttempt = "01" as unknown as number;
    const unexpected = async () => {
      calls.push("unexpected");
      throw new Error("Malformed evidence reached attribution");
    };
    const api: FailureReportApi = {
      async getRun() {
        calls.push("run");
        return run({ run_attempt: response === "run" ? malformedAttempt : 1 });
      },
      async getJobs() {
        calls.push("jobs");
        return [
          {
            ...job(),
            run_id: 10,
            run_attempt: response === "job" ? malformedAttempt : 1,
          },
        ];
      },
      getStaticEvidence: unexpected,
      getAncestry: unexpected,
      verifyExecutionSource: unexpected,
      getBlobIdentity: unexpected,
    };
    const result = await reportCiFailures({
      repository: "owner/rea",
      defaultBranch: "main",
      batchManifest: {
        repository: "owner/rea",
        runs: [
          {
            id: 10,
            runAttempt: 1,
            workflow: "CI",
            event: "pull_request",
            conclusion: "failure",
            status: "collected",
          },
        ],
      },
      outputDirectory,
      api,
    });
    expect(result.failures).toEqual([
      {
        runId: 10,
        runAttempt: 1,
        classification: "unknown",
        reason: `workflow_${response}_identity_mismatch`,
      },
    ]);
    expect(calls).toEqual(response === "run" ? ["run"] : ["run", "jobs"]);
  },
);

it("requires a distinct main occurrence for every repeated diagnostic", () => {
  const repeated = { ...comparison(), diagnostics: [diagnostic, diagnostic] };
  expect(classifyFailure(repeated)).toEqual({
    classification: "unknown",
    reason: "main_run_does_not_contain_the_same_structured_diagnostic",
  });
  expect(
    classifyFailure({ ...repeated, mainDiagnostics: [diagnostic, diagnostic] })
      .classification,
  ).toBe("matching-main-diagnostics");
});

it("rejects coerced artifact IDs before attempting a download", async () => {
  for (const artifactId of ["1e2", "0x10", " 4 ", true, [5]]) {
    let requested = false;
    await expect(
      readStaticCheckArtifact({
        repository: "owner/rea",
        artifactId: artifactId as unknown as number,
        token: "fixture-token",
        fetchImpl: (async () => {
          requested = true;
          throw new Error("unexpected download");
        }) as typeof fetch,
      }),
    ).rejects.toThrow("artifact ID must be a positive integer");
    expect(requested).toBe(false);
  }
});

it("marks inconsistent live failure inventories partial without losing usable runs", async () => {
  const createdAt = "2026-12-16T11:00:00.000Z";
  const failure = { ...run(), created_at: createdAt };
  for (const page of [
    { total_count: 0, workflow_runs: [failure] },
    { total_count: "1", workflow_runs: [failure] },
    { total_count: 2, workflow_runs: [failure, failure] },
    { total_count: 1, workflow_runs: [failure] },
  ]) {
    const api = createGitHubApi({
      token: "fixture",
      async apiRequest(_method, endpoint) {
        return endpoint.includes("status=failure")
          ? page
          : { total_count: 0, workflow_runs: [] };
      },
    });
    const index = await api.listRecentFailures("owner/rea", createdAt);
    expect(index.runs.map(({ id }) => id)).toEqual([10]);
    expect(index.truncated).toBe(page.total_count !== 1);
  }
});

it("keeps a complete live failure inventory complete at the 100-run page limit", async () => {
  const createdAt = "2026-12-16T11:00:00.000Z";
  const failure = {
    ...run({ event: "push", head_branch: "main" }),
    created_at: createdAt,
  };
  const api = createGitHubApi({
    token: "fixture",
    async apiRequest(_method, endpoint) {
      return endpoint.includes("status=failure")
        ? {
            total_count: 100,
            workflow_runs: Array.from({ length: 100 }, (_, i) => ({
              ...failure,
              id: i + 1,
            })),
          }
        : { total_count: 0, workflow_runs: [] };
    },
  });
  const index = await api.listRecentFailures("owner/rea", createdAt);
  expect(index.runs).toHaveLength(100);
  expect(index.truncated).toBe(false);
});

it.each([true, false])(
  "preserves blob checks after unrelated failures (same content: %s)",
  async (sameContent) => {
    const outputDirectory = await createTestTempDirectory(
      "rea-ci-blob-budget-",
    );
    const repository = "owner/rea";
    const calls: string[] = [];
    const client = createGitHubApi({
      token: "fixture",
      async apiRequest(_method, endpoint) {
        calls.push(endpoint);
        return {
          type: "file",
          sha:
            !sameContent && endpoint.includes(sha("c")) ? sha("f") : sha("e"),
        };
      },
    });
    const main = comparison().mainRun;
    const report = await reportCiFailures({
      repository,
      defaultBranch: "main",
      outputDirectory,
      batchManifest: {
        repository,
        runs: [10, 11, 12, 13, 20].map((id) => ({
          id,
          runAttempt: 1,
          workflow: "CI",
          conclusion: "failure",
          status: "collected",
          event: id === 20 ? "push" : "pull_request",
          headBranch: id === 20 ? "main" : "feature",
        })),
      },
      api: {
        ...client,
        async getRun(_repository, id) {
          return id === 20 ? main : run({ id: Number(id) });
        },
        async getJobs(_repository, id) {
          return [{ ...job(), run_id: Number(id), run_attempt: 1 }];
        },
        async getStaticEvidence(_repository, selected) {
          const id = Number(selected.id);
          return {
            context: context(id === 20 ? sha("c") : sha("a")),
            diagnostics:
              id === 20 || id === 13
                ? [diagnostic]
                : Array.from({ length: 50 }, (_, index) => ({
                    ...diagnostic,
                    path: `src/run-${id}-${index}.ts`,
                  })),
          };
        },
        async getAncestry() {
          return { status: "ahead", mergeBaseSha: sha("c") };
        },
        async verifyExecutionSource() {
          return true;
        },
      },
    });
    expect(report.failures.find(({ runId }) => runId === 13)).toMatchObject({
      classification: sameContent ? "matching-main-diagnostics" : "unknown",
      reason: sameContent
        ? "supported_diagnostics_match_failed_task_and_source_on_verified_main_ancestor"
        : "diagnostic_source_content_not_identical_at_main_and_tested_base",
    });
    expect(report.counts.unknown).toBe(sameContent ? 3 : 4);
    expect(calls).toHaveLength(2);
    expect(
      calls.every((endpoint) => endpoint.includes("/contents/src/example.ts?")),
    ).toBe(true);
  },
);

it("skips the failure index when the manifest cutoff is not a GitHub timestamp", async () => {
  const root = await createTestTempDirectory("rea-ci-cutoff-");
  const manifest = join(root, "batch-manifest.json");
  const output = join(root, "out");
  await writeFile(
    manifest,
    JSON.stringify({
      repository: "owner/rea",
      selection: { createdAfter: "2026-12-16" },
      runs: [],
    }),
  );
  await executeWorkflowFixture(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../../scripts/ci/failure-report.mjs", import.meta.url),
      ),
    ],
    {
      cwd: root,
      env: workflowFixtureEnvironment({
        GH_TOKEN: "fixture",
        PATH: root,
        CI_REPOSITORY: "owner/rea",
        CI_DEFAULT_BRANCH: "main",
        CI_TIMING_MANIFEST: manifest,
        CI_FAILURES_DIRECTORY: output,
      }),
    },
  );
  const report = JSON.parse(
    await readFile(join(output, "report.json"), "utf8"),
  );
  expect(report.boundedInput.failureIndex).toBeNull();
  expect(report.failures).toEqual([]);
});

it("skips main verification when there are no PR failures to compare", async () => {
  const directory = await createTestTempDirectory("rea-ci-main-only-");
  const calls: string[] = [];
  const api = createGitHubApi({
    token: "fixture",
    apiRequest: async (_method, endpoint) => {
      calls.push(endpoint);
      throw new Error("unexpected main lookup");
    },
  });
  const report = await reportCiFailures({
    repository: "owner/rea",
    defaultBranch: "main",
    api,
    outputDirectory: directory,
    batchManifest: {
      repository: "owner/rea",
      runs: Array.from({ length: 100 }, (_, index) => ({
        id: index + 1,
        runAttempt: 1,
        workflow: "CI",
        event: "push",
        headBranch: "main",
        conclusion: "failure",
        status: "collected",
      })),
    },
  });
  expect(calls).toHaveLength(0);
  expect(report.failures).toEqual([]);
  expect(report.boundedInput.mainCandidateRuns).toBe(0);
});

it("releases redirect and error streams even when cancellation rejects", async () => {
  const cancelled: number[] = [];
  const response = (status: number) =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled.push(status);
          if (status === 503) throw new Error("close failed");
        },
      }),
      { status, headers: { location: "https://example.invalid/file.zip" } },
    );
  await expect(
    readStaticCheckArtifact({
      repository: "owner/rea",
      artifactId: 12,
      token: "fixture-token",
      fetchImpl: async (url) =>
        String(url).endsWith("/zip") ? response(302) : response(503),
    }),
  ).rejects.toThrow("github_http_503");
  expect(cancelled).toEqual([302, 503]);
});

it("reuses the run record returned by the failure listing", async () => {
  const outputDirectory = await createTestTempDirectory("rea-ci-listed-run-");
  const listed = run({ id: 10, run_attempt: 2 });
  const unexpected = async () => {
    throw new Error("Unexpected evidence read");
  };
  const result = await reportCiFailures({
    repository: "owner/rea",
    defaultBranch: "main",
    outputDirectory,
    batchManifest: { repository: "owner/rea", runs: [] },
    failureIndex: {
      runs: [
        {
          id: 10,
          runAttempt: 2,
          workflow: "CI",
          event: "pull_request",
          conclusion: "failure",
          status: "indexed",
          run: listed,
        },
      ],
      truncated: false,
      errors: [],
    },
    api: {
      getRun: unexpected,
      async getJobs() {
        return [];
      },
      getStaticEvidence: unexpected,
      getAncestry: unexpected,
      verifyExecutionSource: unexpected,
      getBlobIdentity: unexpected,
    },
  });
  expect(result.failures).toEqual([
    {
      runId: 10,
      runAttempt: 2,
      classification: "unknown",
      reason: "failed_jobs_not_present_in_api_snapshot",
    },
  ]);
});
