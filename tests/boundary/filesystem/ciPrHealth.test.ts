import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  classifyPrCi,
  collectPrCiHealth,
  matchRunToPullRequest,
  writePrCiHealthReport,
} from "../../../scripts/ci/pr-ci-health.mjs";
import type {
  PrCiPullRequest,
  PrCiWorkflowRun,
} from "../../../scripts/ci/pr-ci-health.mjs";
import { executeWorkflowFixture } from "../../support/workflowGit.js";

const reporter = fileURLToPath(
  new URL("../../../scripts/ci/pr-ci-health.mjs", import.meta.url),
);
const observedAt = Date.parse("2026-10-14T00:00:00Z");
const collectFixtureHealth = (
  apiRequest: NonNullable<
    Parameters<typeof collectPrCiHealth>[0]["apiRequest"]
  >,
  now = observedAt,
) =>
  collectPrCiHealth({
    repository: "owner/rea",
    repositoryId: 11,
    defaultBranch: "main",
    now,
    apiRequest,
  });
const headSha = "a".repeat(40);
const mergeSha = "b".repeat(40);

it("classifies workflow states without confusing absent, pending, and completed CI", () => {
  const pull = validPull();
  const cases = [
    [
      "startup_failure",
      run({ status: "completed", conclusion: "startup_failure" }),
    ],
    [
      "queued_pending_executing",
      run({ status: "in_progress", conclusion: null }),
    ],
    ["approval_required", run({ status: "waiting", conclusion: null })],
    ["completed_failure", run({ status: "completed", conclusion: "failure" })],
    [
      "completed_canceled",
      run({ status: "completed", conclusion: "cancelled" }),
    ],
    ["completed_success", run({ status: "completed", conclusion: "success" })],
    ["completed_other", run({ status: "completed", conclusion: "neutral" })],
    [
      "completed_other",
      run({ status: "completed", conclusion: "constructor" }),
    ],
  ] as const;
  for (const [category, evidence] of cases) {
    for (const runsComplete of [true, false]) {
      const result = classifyPrCi({
        pull,
        runs: [
          {
            run: { ...evidence, run_attempt: 1 },
            basis: "event_pr_number_and_head_sha",
          },
        ],
        runsComplete,
        pullRequestInventoryComplete: true,
        ambiguousRuns: [],
      });
      expect(result).toMatchObject({
        category: runsComplete ? category : "unknown",
        ...(runsComplete
          ? {}
          : { reason: "workflow_run_inventory_incomplete" }),
        runs: [
          {
            id: 77,
            attempt: 1,
            status: evidence.status,
            conclusion: evidence.conclusion,
          },
        ],
      });
    }
  }
  for (const runsComplete of [true, false]) {
    expect(
      classifyPrCi({
        pull: { ...pull, mergeable: false },
        runs: [],
        runsComplete,
        pullRequestInventoryComplete: true,
        ambiguousRuns: [],
      }).category,
    ).toBe("merge_conflict");
  }
});

it("requires complete inventories, known mergeability, and immutable head identity to report missing", () => {
  const pull = validPull({ mergeable: true });
  const classify = (overrides = {}) =>
    classifyPrCi({
      pull,
      runs: [],
      runsComplete: true,
      pullRequestInventoryComplete: true,
      ambiguousRuns: [],
      ...overrides,
    });

  expect(classify().category).toBe("missing");
  expect(classify({ runsComplete: false })).toMatchObject({
    category: "deferred",
    reason: "lookup_inventory_incomplete",
  });
  expect(classify({ pullRequestInventoryComplete: false }).category).toBe(
    "deferred",
  );
  expect(
    classify({
      ambiguousRuns: [{ run: run(), basis: "ambiguous_head_identity" }],
    }).category,
  ).toBe("unknown");
  expect(classify({ pull: { ...pull, mergeable: undefined } }).category).toBe(
    "unknown",
  );
  expect(classify({ pull: { ...pull, identityValid: false } }).category).toBe(
    "unknown",
  );
});

it("accepts event PR/head evidence for merge-SHA runs and refuses ambiguous branch identities", () => {
  const pull = { ...validPull(), base: { ref: "main", repositoryId: 11 } };
  const matchSingleHead = (candidate: PrCiWorkflowRun) =>
    matchRunToPullRequest({
      run: candidate,
      pull,
      identityCounts: new Map([["73\u0000feature", 1]]),
    });
  const associatedMergeRun = run({
    head_sha: mergeSha,
    pull_requests: [
      {
        number: pull.number!,
        head: { sha: headSha, repo: { id: pull.head.repositoryId } },
      },
    ],
  });
  expect(matchSingleHead(associatedMergeRun)).toEqual({
    kind: "match",
    basis: "event_pr_number_and_head_sha",
  });
  expect(
    matchSingleHead(
      run({
        pull_requests: [
          { number: pull.number!, head: { sha: "c".repeat(40) } },
        ],
      }),
    ).kind,
  ).toBe("none");

  const exact = {
    number: pull.number!,
    head: { sha: headSha, repo: { id: pull.head.repositoryId } },
  };
  const stale = { number: pull.number!, head: { sha: "c".repeat(40) } };
  for (const associations of [
    [exact, stale],
    [stale, exact],
  ])
    expect(matchSingleHead(run({ pull_requests: associations })).kind).toBe(
      "ambiguous",
    );
  expect(
    matchSingleHead(
      run({
        pull_requests: [{ number: pull.number!, head: { repo: { id: 999 } } }],
      }),
    ).kind,
  ).toBe("none");
  const partial = {
    number: pull.number!,
    head: { repo: { id: pull.head.repositoryId } },
    base: { ref: pull.base.ref, repo: { id: pull.base.repositoryId } },
  };
  expect(matchSingleHead(run({ pull_requests: [partial] }))).toEqual({
    kind: "match",
    basis: "event_unique_head_ref_and_repository_id",
  });
  for (const base of [
    { ...partial.base, ref: "other-base" },
    { ...partial.base, repo: { id: 999 } },
  ]) {
    for (const association of [partial, exact]) {
      const conflicting = { ...association, base };
      expect(matchSingleHead(run({ pull_requests: [conflicting] })).kind).toBe(
        "none",
      );
    }
  }
  for (const association of [partial, exact]) {
    const withRef = (ref: string) => ({
      ...association,
      head: { ...association.head, ref },
    });
    expect(
      matchSingleHead(run({ pull_requests: [withRef("different-branch")] }))
        .kind,
    ).toBe("none");
    expect(
      matchSingleHead(run({ pull_requests: [withRef("feature")] })).kind,
    ).toBe("match");
  }
  const branchRun = run({ pull_requests: [] });
  expect(
    matchRunToPullRequest({
      run: branchRun,
      pull,
      identityCounts: new Map([["73\u0000feature", 1]]),
      inventoryComplete: false,
    }).kind,
  ).toBe("ambiguous");
  expect(matchSingleHead(branchRun)).toEqual({
    kind: "match",
    basis: "event_unique_head_ref_and_repository_id",
  });
  expect(
    matchSingleHead(run({ head_sha: mergeSha, pull_requests: [] })).kind,
  ).toBe("none");
  expect(
    matchSingleHead(
      run({
        pull_requests: [{ number: pull.number!, head: { sha: headSha } }],
      }),
    ).kind,
  ).toBe("ambiguous");
  expect(
    matchRunToPullRequest({
      run: branchRun,
      pull,
      identityCounts: new Map([["73\u0000feature", 2]]),
    }).kind,
  ).toBe("ambiguous");
  expect(matchSingleHead(run({ event: "workflow_dispatch" })).kind).toBe(
    "none",
  );
});

it("scans target-branch PRs through public gh GET requests and writes JSON and Markdown", async () => {
  const fixture = await createFixture();
  const calls: string[] = [];
  const apiRequest: NonNullable<
    Parameters<typeof collectPrCiHealth>[0]["apiRequest"]
  > = async (method, endpoint) => {
    calls.push(`${method} ${endpoint}`);
    if (method !== "GET") throw new Error("fixture rejected a non-GET request");
    if (endpoint.includes("/pulls?"))
      return [
        rawPull(42, { mergeable: true }),
        rawPull(43, { mergeable: false }),
        rawPull(44, {
          base: { ref: "release", repo: { id: 11 } },
          mergeable: true,
        }),
        rawPull(45, { draft: true, mergeable: true }),
      ];
    if (endpoint.includes("/actions/workflows/ci.yml/runs?"))
      return {
        total_count: 1,
        workflow_runs: [
          run({
            id: 9001,
            event: "pull_request",
            status: "completed",
            conclusion: "failure",
            head_sha: mergeSha,
            pull_requests: [
              {
                number: 42,
                head: { sha: headSha, repo: { id: 73 } },
              },
            ],
          }),
        ],
      };
    throw new Error(`unexpected GET endpoint: ${endpoint}`);
  };
  const report = await collectFixtureHealth(apiRequest);
  expect(calls).toHaveLength(2);
  expect(calls.every((call) => call.startsWith("GET "))).toBe(true);
  expect(calls[0]).toContain("state=open");
  expect(calls[0]).not.toContain("base=");
  expect(calls[1]).toContain("event=pull_request");
  expect(report.pullRequests).toHaveLength(2);
  expect(report.pullRequests.map(({ number }) => number)).toEqual([42, 43]);
  expect(report.pullRequests.map(({ ci }) => ci.category)).toEqual([
    "completed_failure",
    "merge_conflict",
  ]);
  expect(report.scan).toMatchObject({
    status: "complete",
    pullRequestInventoryComplete: true,
    workflowRunInventoryComplete: true,
    apiRequests: 2,
  });

  const output = join(fixture.directory, ".cache", "ci-pr-health");
  const paths = await writePrCiHealthReport(report, output);
  const written = JSON.parse(await readFile(paths.jsonPath, "utf8"));
  const markdown = await readFile(paths.markdownPath, "utf8");
  expect(written.counts.completed_failure).toBe(1);
  expect(markdown).toContain("# Pull request CI health snapshot");
  expect(markdown).toContain("#42");
  expect(markdown).toContain("completed_failure");
});

it.each([
  ["2026-10-13T17:59:59Z", "missing"],
  ["2026-10-13T18:00:00Z", "completed_success"],
  ["2026-10-13T18:00:01Z", "completed_success"],
])(
  "checks original run creation at %s before reusing a branch and commit",
  async (created, expected) => {
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [rawPull(62, { mergeable: true })];
      return {
        workflow_runs: [
          run({
            head_branch: "feature-62",
            created_at: created,
            run_attempt: 2,
            run_started_at: "2026-10-13T19:00:00Z",
          }),
        ],
      };
    });
    expect(report.pullRequests[0]?.ci.category).toBe(expected);
  },
);

it("counts older open PRs when deciding whether a branch/ref fallback is unique", async () => {
  const olderPull = rawPull(63, {
    created_at: "2026-09-01T00:00:00Z",
    head: { ...rawPull(63).head, ref: "shared-feature" },
  });
  const currentPull = rawPull(64, {
    mergeable: true,
    head: { ...olderPull.head },
  });
  const apiRequest: NonNullable<
    Parameters<typeof collectPrCiHealth>[0]["apiRequest"]
  > = async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [currentPull, olderPull];
    if (endpoint.includes("/actions/workflows/ci.yml/runs?"))
      return {
        workflow_runs: [
          run({
            head_branch: "shared-feature",
            created_at: currentPull.created_at,
            pull_requests: [],
          }),
        ],
      };
    throw new Error(`unexpected GET endpoint: ${endpoint}`);
  };
  const report = await collectFixtureHealth(apiRequest);
  expect(report.scan.pullRequestInventoryComplete).toBe(true);
  expect(report.pullRequests.map(({ number }) => number)).toEqual([64]);
  expect(report.pullRequests[0]?.ci).toMatchObject({
    category: "unknown",
    reason: "workflow_run_identity_ambiguous",
  });
});

it.each([false, true])(
  "keeps page-capped scans uncertain (observed success: %s)",
  async (observedSuccess) => {
    const pull = rawPull(62, { mergeable: true });
    const apiRequest: NonNullable<
      Parameters<typeof collectPrCiHealth>[0]["apiRequest"]
    > = async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) return [pull];
      const page = Number(
        new URL(`https://fixture.invalid/${endpoint}`).searchParams.get("page"),
      );
      return {
        workflow_runs: Array.from({ length: 100 }, (_item, index) =>
          observedSuccess && page === 1 && index === 0
            ? run({
                run_attempt: 1,
                pull_requests: [
                  { number: 62, head: { sha: headSha, repo: { id: 73 } } },
                ],
              })
            : run({
                id: page * 100 + index,
                head_branch: "different-branch",
                head_repository: { id: 999 },
                pull_requests: [],
              }),
        ),
      };
    };
    const report = await collectFixtureHealth(apiRequest);
    expect(report.scan.workflowRunPages).toBe(10);
    expect(report.scan.workflowRunInventoryComplete).toBe(false);
    expect(report.lookbackHours).toBe(12);
    const firstPull = report.pullRequests[0];
    if (firstPull === undefined) throw new Error("fixture PR was not scanned");
    expect(firstPull.ci).toMatchObject({
      category: observedSuccess ? "unknown" : "deferred",
      reason: observedSuccess
        ? "workflow_run_inventory_incomplete"
        : "lookup_inventory_incomplete",
    });
    expect(firstPull.ci.runs).toHaveLength(observedSuccess ? 1 : 0);
  },
);

it("bounds concurrent mergeability lookups and retains report order on mixed outcomes", async () => {
  const numbers = Array.from({ length: 42 }, (_, index) => 100 + index);
  const requested: number[] = [];
  let active = 0;
  let peak = 0;
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?"))
      return numbers.map((number) => rawPull(number));
    if (endpoint.includes("/actions/workflows/ci.yml/runs?"))
      return { workflow_runs: [] };
    const number = Number(endpoint.split("/").at(-1));
    requested.push(number);
    active += 1;
    peak = Math.max(peak, active);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (number === 100) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return rawPull(number, { draft: true });
      }
      if (number === 101) throw new Error("github_api_malformed_json");
      return rawPull(number, { mergeable: number !== 102 });
    } finally {
      active -= 1;
    }
  });

  expect(active).toBe(0);
  expect(peak).toBe(4);
  expect(requested).toEqual(numbers.slice(0, 40));
  expect(report.pullRequests.map(({ number }) => number)).toEqual(numbers);
  expect(report.pullRequests.slice(0, 3).map(({ ci }) => ci.category)).toEqual([
    "unknown",
    "unknown",
    "merge_conflict",
  ]);
  expect(report.scan).toMatchObject({
    status: "partial",
    apiRequests: 42,
    pullRequestDetailsFetched: 40,
    errors: [
      "pull_request_eligibility_changed_during_scan",
      "github_api_malformed_json",
      "pull_request_mergeability_lookup_budget_exhausted",
    ],
  });
});

it("keeps the result unknown when the head changes between API snapshots", async () => {
  const apiRequest: NonNullable<
    Parameters<typeof collectPrCiHealth>[0]["apiRequest"]
  > = async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [rawPull(63)];
    if (endpoint.includes("/actions/workflows/ci.yml/runs?"))
      return { workflow_runs: [] };
    return {
      ...rawPull(63, { mergeable: true }),
      head: {
        ...rawPull(63).head,
        sha: mergeSha,
      },
    };
  };
  const report = await collectFixtureHealth(apiRequest);
  expect(report.pullRequests[0]).toMatchObject({
    identityChangedDuringScan: true,
    ci: { category: "unknown", reason: "pull_request_head_identity_invalid" },
  });
  expect(report.scan).toMatchObject({
    status: "partial",
    errors: ["pull_request_identity_changed_during_scan"],
  });
});

it.each([
  { change: { state: "closed" }, hasRun: false },
  { change: { draft: true }, hasRun: false },
  { change: { state: "closed" }, hasRun: true },
  { change: { draft: true }, hasRun: true },
])(
  "does not diagnose missing CI after a pull request becomes ineligible: %j",
  async ({ change, hasRun }) => {
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) return [rawPull(63)];
      if (endpoint.includes("/actions/workflows/ci.yml/runs?"))
        return {
          workflow_runs: hasRun
            ? [
                run({
                  head_branch: "feature-63",
                  created_at: rawPull(63).created_at,
                }),
              ]
            : [],
        };
      return rawPull(63, { mergeable: true, ...change });
    });
    expect(report.pullRequests[0]).toMatchObject({
      eligibilityChangedDuringScan: true,
      ci: {
        category: "unknown",
        reason: "pull_request_eligibility_changed_during_scan",
        runs: hasRun
          ? [expect.objectContaining({ id: 77, conclusion: "success" })]
          : [],
      },
    });
    expect(report.counts.missing).toBe(0);
    expect(report.scan).toMatchObject({
      status: "partial",
      errors: ["pull_request_eligibility_changed_during_scan"],
    });
  },
);

it.each([
  { scenario: "complete", rateLimited: false, category: "missing" },
  { scenario: "rate limited", rateLimited: true, category: "deferred" },
])(
  "public CLI uses only GET and preserves the $scenario report",
  async ({ rateLimited, category }) => {
    const fixture = await createFixture();
    const ghCalls = join(fixture.directory, "gh-calls.jsonl");
    const ghResponse = join(fixture.directory, "gh-response.json");
    const fakeGh = join(fixture.fakeBin, "gh");
    const rateLimitReset = Math.floor(Date.now() / 1_000) + 60;
    await writeFile(
      ghResponse,
      JSON.stringify([
        {
          headers: ["HTTP/2.0 200 OK"],
          body: [
            rawPull(51, {
              mergeable: rateLimited ? null : true,
              created_at: new Date().toISOString(),
            }),
          ],
        },
        rateLimited
          ? {
              headers: [
                "HTTP/2.0 403 Forbidden",
                "X-RateLimit-Remaining: 0",
                "X-RateLimit-Reset: " + String(rateLimitReset),
              ],
              body: { message: "API rate limit exceeded for fixture" },
              exitCode: 1,
            }
          : {
              headers: ["HTTP/2.0 200 OK"],
              body: { total_count: 0, workflow_runs: [] },
            },
      ]),
    );
    await writeFile(
      fakeGh,
      `#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(process.env.CI_GH_CALLS, JSON.stringify(args) + "\\n");
if (args[0] !== "api" || args[1] !== "--method" || args[2] !== "GET") process.exit(41);
const endpoint = args.at(-1);
const page = Number(new URL("https://fixture.invalid/" + endpoint).searchParams.get("page"));
const responses = JSON.parse(readFileSync(process.env.CI_GH_RESPONSE, "utf8"));
const response = responses[page === 1 && endpoint.includes("/pulls?") ? 0 : 1];
if (args.includes("--include")) process.stdout.write(response.headers.join("\\r\\n") + "\\r\\n\\r\\n");
process.stdout.write(JSON.stringify(response.body));
process.exitCode = response.exitCode ?? 0;
`,
    );
    await chmod(fakeGh, 0o755);
    const outputDirectory = join(fixture.directory, ".cache", "ci-pr-health");
    await executeWorkflowFixture(process.execPath, [reporter], {
      cwd: fixture.directory,
      env: {
        ...process.env,
        PATH: `${fixture.fakeBin}${delimiter}${process.env.PATH ?? ""}`,
        CI_REPOSITORY: "owner/rea",
        CI_REPOSITORY_ID: "11",
        CI_DEFAULT_BRANCH: "main",
        CI_PR_HEALTH_DIRECTORY: outputDirectory,
        CI_GH_CALLS: ghCalls,
        CI_GH_RESPONSE: ghResponse,
      },
    });
    const calls = (await readFile(ghCalls, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls).toHaveLength(2);
    expect(
      calls.every(
        (args: string[]) => args[1] === "--method" && args[2] === "GET",
      ),
    ).toBe(true);
    const report = JSON.parse(
      await readFile(join(outputDirectory, "report.json"), "utf8"),
    );
    expect(report.pullRequests).toMatchObject([
      { number: 51, ci: { category } },
    ]);
    expect(report.scan.status).toBe(rateLimited ? "partial" : "complete");
    if (rateLimited) {
      expect(report.scan.errors).toContain("github_api_rate_limited");
      expect(report.counts.missing).toBe(0);
    }
    await expect(
      readFile(join(outputDirectory, "summary.md"), "utf8"),
    ).resolves.toContain(category);
  },
);

it("enforces the GitHub transport method and rate-limit cooldown", async () => {
  const fixture = await createFixture();
  const preload = join(fixture.directory, "watch-gh.cjs");
  await writeFile(
    preload,
    `const util = require("node:util");
const child = require("node:child_process");
globalThis.ghFixture = { requests: [], failure: null };
child.execFile = () => { throw new Error("Unexpected callback invocation"); };
child.execFile[util.promisify.custom] = async (command, args) => {
  const fixture = globalThis.ghFixture;
  fixture.requests.push([command, ...args]);
  if (fixture.failure) {
    const error = new Error("GitHub fixture rejected the request");
    error.stdout = fixture.failure;
    error.stderr = fixture.diagnostic;
    throw error;
  }
  if (fixture.success) return { stdout: fixture.success, stderr: "" };
  if (args[1] === "graphql") return { stdout: JSON.stringify(fixture.graphql ?? { data: {} }), stderr: "" };
  return { stdout: "HTTP/2.0 200 OK\\r\\n\\r\\n{\\"ok\\":true}", stderr: "" };
};
require("node:module").syncBuiltinESMExports();
`,
  );
  const transport = new URL(
    "../../../scripts/ci/github-api.mjs",
    import.meta.url,
  ).href;
  await executeWorkflowFixture(
    process.execPath,
    [
      "--require",
      preload,
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createGhApiRequest, createGhReportingClient } from ${JSON.stringify(transport)};
      const start = 100_000;
      const budget = { requests: 0, startedAt: start, limitMs: 120_000 };
      const endpoint = "repos/owner/rea/pulls";
      const gh = globalThis.ghFixture;
      await assert.rejects(createGhApiRequest({ now: () => start })("POST", endpoint, budget), /read-only GET/);
      assert.equal(gh.requests.length, 0);
      const scenarios = [
        ["secondary retry time", "429 Too Many Requests", ["Retry-After: 7"], "Slow down", 7_000],
        ["absolute retry time", "429 Too Many Requests", ["Retry-After: Thu, 01 Jan 1970 00:03:10 GMT"], "Slow down", 90_000],
        ["reset after absolute retry", "403 Forbidden", ["X-RateLimit-Remaining: 0", "X-RateLimit-Reset: 115", "Retry-After: Thu, 01 Jan 1970 00:01:50 GMT"], "Slow down", 15_000],
        ["primary reset", "403 Forbidden", ["X-RateLimit-Remaining: 0", "X-RateLimit-Reset: 105"], "API rate limit exceeded", 5_000],
        ["later of reset and retry", "403 Forbidden", ["X-RateLimit-Remaining: 0", "X-RateLimit-Reset: 105", "Retry-After: 3"], "API rate limit exceeded", 5_000],
        ["invalid headers", "403 Forbidden", ["Retry-After: soon", "X-RateLimit-Remaining: 0", "X-RateLimit-Reset: 99"], "API rate limit exceeded", 60_000],
        ["missing headers", "429 Too Many Requests", [], "Slow down", 60_000],
        ["ordinary forbidden", "403 Forbidden", ["X-RateLimit-Remaining: 9"], "Resource not accessible", 0],
      ];
      for (const [name, status, headers, message, delay] of scenarios) {
        let now = start;
        const request = createGhApiRequest({ now: () => now });
        gh.requests.length = 0;
        gh.failure = ["HTTP/2.0 " + status, ...headers, "", JSON.stringify({ message })].join("\\r\\n");
        await assert.rejects(
          request("GET", endpoint, budget),
          delay ? /github_api_rate_limited/ : /GitHub fixture rejected/,
          name,
        );
        gh.failure = null;
        if (delay) {
          now += delay - 1;
          await assert.rejects(request("GET", endpoint, budget), /github_api_rate_limited/, name);
          assert.equal(gh.requests.length, 1, name);
          now += 1;
        }
        assert.deepEqual(await request("GET", endpoint, budget), { ok: true }, name);
        const command = ["gh", "api", "--method", "GET", "--include", endpoint];
        assert.deepEqual(gh.requests, [command, command], name);
      }

      let now = start;
      for (const reset of [[], ["X-RateLimit-Reset: invalid"], ["X-RateLimit-Reset: 99"]]) {
        now = start;
        const exhausted = createGhReportingClient({ now: () => now });
        gh.requests.length = 0;
        gh.success = ["HTTP/2.0 200 OK", "X-RateLimit-Remaining: 0", ...reset, "", "[42]"].join("\\r\\n");
        assert.deepEqual(await exhausted.apiRequest("GET", endpoint, budget), [42]);
        gh.success = null;
        now += 59999;
        await assert.rejects(exhausted.apiRequest("GET", endpoint, budget), /github_api_rate_limited/);
        assert.equal(gh.requests.length, 1);
        assert.deepEqual(await exhausted.apiHeadLookup("owner/rea", ["topic"], budget), { data: {} });
        now += 1;
        assert.deepEqual(await exhausted.apiRequest("GET", endpoint, budget), { ok: true });
      }
      now = start;
      const quota = createGhReportingClient({ now: () => now });
      const last = quota.apiRequest;
      gh.requests.length = 0;
      gh.success = ["HTTP/2.0 200 OK", "X-RateLimit-Remaining: 0", "X-RateLimit-Reset: 105", "", "[42]"].join("\\r\\n");
      assert.deepEqual(await last("GET", endpoint, budget), [42]);
      gh.success = null;
      now = 104999;
      await assert.rejects(last("GET", endpoint, budget), /github_api_rate_limited/);
      assert.equal(gh.requests.length, 1);
      assert.deepEqual(await quota.apiHeadLookup("owner/rea", ["topic"], budget), { data: {} });
      await assert.rejects(last("GET", endpoint, budget), /github_api_rate_limited/);
      assert.equal(gh.requests.length, 2);
      now = 105000;
      assert.deepEqual(await last("GET", endpoint, budget), { ok: true });
      now = start;
      const client = createGhReportingClient({ now: () => now });
      const heads = () => client.apiHeadLookup("owner/rea", ["topic"], budget);
      const pulls = () => client.apiRequest("GET", endpoint, budget);
      gh.requests.length = 0;
      gh.failure = ["HTTP/2.0 429 Too Many Requests", "Retry-After: 2", "", "{}"].join("\\r\\n");
      await assert.rejects(pulls(), /github_api_rate_limited/);
      gh.failure = null;
      await assert.rejects(heads(), /github_api_rate_limited/);
      assert.equal(gh.requests.length, 1);
      now += 2_000;
      assert.deepEqual(await heads(), { data: {} });
      gh.failure = "{}";
      gh.diagnostic = "gh: API rate limit exceeded (HTTP 403)";
      await assert.rejects(heads(), /github_api_rate_limited/);
      gh.failure = null;
      await assert.rejects(pulls(), /github_api_rate_limited/);
      assert.equal(gh.requests.length, 3);
      assert.deepEqual(await createGhApiRequest({ now: () => now })("GET", endpoint, budget), { ok: true });
      now += 60_000;
      assert.deepEqual(await pulls(), { ok: true });

      now = start;
      const partial = createGhReportingClient({ now: () => now });
      gh.requests.length = 0;
      gh.graphql = { data: { repository: null }, errors: [{ type: "RATE_LIMITED" }] };
      await assert.rejects(partial.apiHeadLookup("owner/rea", ["topic"], budget), /github_api_rate_limited/);
      gh.graphql = undefined;
      await assert.rejects(partial.apiRequest("GET", endpoint, budget), /github_api_rate_limited/);
      assert.equal(gh.requests.length, 1);
      now += 60_000;
      assert.deepEqual(await partial.apiRequest("GET", endpoint, budget), { ok: true });

      for (const [error, throttled] of [
        [{ type: "RATE_LIMITED", message: "Request delayed" }, true],
        [{ message: "You have exceeded a secondary rate limit." }, true],
        [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }, false],
      ]) {
        now = start;
        const scoped = createGhReportingClient({ now: () => now });
        gh.requests.length = 0;
        gh.failure = JSON.stringify({ data: null, errors: [error] });
        gh.diagnostic = "gh: " + error.message;
        await assert.rejects(scoped.apiHeadLookup("owner/rea", ["topic"], budget),
          throttled ? /github_api_rate_limited/ : /GitHub fixture rejected/);
        gh.failure = null;
        if (throttled) {
          await assert.rejects(scoped.apiRequest("GET", endpoint, budget), /github_api_rate_limited/);
          assert.equal(gh.requests.length, 1);
          now += 60_000;
        }
        assert.deepEqual(await scoped.apiRequest("GET", endpoint, budget), { ok: true });
        assert.equal(gh.requests.length, 2);
      }
    `,
    ],
    { cwd: fixture.directory },
  );
});

function validPull(overrides: Partial<PrCiPullRequest> = {}): PrCiPullRequest {
  return {
    number: 42,
    identityValid: true,
    mergeable: true,
    head: { repositoryId: 73, ref: "feature", sha: headSha },
    ...overrides,
  };
}

it.each([
  ["newer run", { id: 78, created_at: "2026-10-13T01:00:00Z" }, "unknown"],
  [
    "older run",
    { id: 78, created_at: "2026-10-12T23:00:00Z" },
    "completed_success",
  ],
  ["equal timestamps", { id: 78 }, "unknown"],
  [
    "retry of an older run",
    { id: 78, created_at: "2026-10-12T23:00:00Z", run_attempt: 2 },
    "unknown",
  ],
  ["unknown timestamp", { id: 78, created_at: "invalid" }, "unknown"],
  ["newer attempt", { run_attempt: 3 }, "unknown"],
  ["older attempt", { run_attempt: 1 }, "completed_success"],
] as const)(
  "retains ambiguity evidence for a %s without reporting a stale completion",
  (_label, overrides, category) => {
    const currentAttempt = "id" in overrides ? 1 : 2;
    const result = classifyPrCi({
      pull: validPull(),
      runs: [
        {
          run: run({ run_attempt: currentAttempt }),
          basis: "event_pr_number_and_head_sha",
        },
      ],
      ambiguousRuns: [
        {
          run: run({ run_attempt: currentAttempt, ...overrides }),
          basis: "ambiguous_head_identity",
        },
      ],
      runsComplete: true,
      pullRequestInventoryComplete: true,
    });
    expect(result.category).toBe(category);
    expect(result.runs).toHaveLength(2);
  },
);

it.each([
  { created_at: { toString: null } },
  { run_attempt: 2, run_started_at: ["2026-10-13T20:00:00Z"] },
])(
  "keeps other PRs in the report when a run has malformed timing data %j",
  async (overrides) => {
    const first = run({
      head_branch: "feature-42",
      run_attempt: 1,
      created_at: "2026-10-13T19:00:00Z",
    });
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [
          rawPull(42, { mergeable: true }),
          rawPull(43, { mergeable: true }),
        ];
      return {
        workflow_runs: [
          first,
          { ...first, id: 78, conclusion: "failure", ...overrides },
          { ...first, id: 79, head_branch: "feature-43" },
        ],
      };
    });
    expect(report.pullRequests[0]?.ci).toMatchObject({
      category: "unknown",
      reason: "workflow_run_order_unknown",
      runs: [{ id: 77 }, { id: 78 }],
    });
    expect(report.pullRequests[1]?.ci.category).toBe("completed_success");
  },
);

it.each([
  ["2026-10-13T01:00:00Z", "completed_failure"],
  ["2026-10-12T20:30:00-04:00", "completed_failure"],
  ["2026-11-31T01:00:00Z", "unknown"],
  ["2026-10-12T23:30:00Z", "completed_success"],
  ["2026-10-13T00:00:00Z", "unknown"],
  ["2026-10-12T23:00:00Z", "unknown"],
  ["invalid", "unknown"],
  ["2026-10-13T01:00:00Z", "queued_pending_executing", "in_progress"],
  ["2026-10-13T01:00:00Z", "unknown", "queued"],
])(
  "uses the attempt start %s to order a retry and a separate run",
  (startedAt, category, status = "completed") => {
    const retried = run({
      id: 78,
      run_attempt: 2,
      created_at: "2026-10-12T23:00:00Z",
      run_started_at: startedAt,
      status,
      conclusion: "failure",
    });
    const fresh = run({ run_attempt: 1 });
    for (const candidates of [
      [fresh, retried],
      [retried, fresh],
    ]) {
      const report = classifyPrCi({
        pull: validPull(),
        runs: candidates.map((run) => ({
          run,
          basis: "event_pr_number_and_head_sha",
        })),
        ambiguousRuns: [],
        runsComplete: true,
        pullRequestInventoryComplete: true,
      });
      expect(report.category).toBe(category);
      expect(report.runs.find(({ id }) => id === 78)?.startedAt).toBe(
        startedAt,
      );
    }
  },
);

it("does not let an older proven run hide a newer run with an unverified repository ID", async () => {
  const pull = rawPull(42);
  const older = run({
    id: 70,
    created_at: "2026-10-13T00:00:00Z",
    pull_requests: [{ number: 42, head: { sha: headSha, repo: { id: 73 } } }],
  });
  const newer = run({
    id: 71,
    created_at: "2026-10-13T01:00:00Z",
    status: "in_progress",
    conclusion: null,
    pull_requests: [{ number: 42, head: { sha: headSha } }],
  });
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [pull];
    if (endpoint.endsWith("/pulls/42")) return { ...pull, mergeable: true };
    return { workflow_runs: [newer, older] };
  });
  expect(report.pullRequests[0]?.ci).toMatchObject({
    category: "unknown",
    reason: "workflow_run_identity_ambiguous",
  });
  expect(report.pullRequests[0]?.ci.runs).toHaveLength(2);
});

it("keeps a proven newest run even when two older matched runs have equal timestamps", () => {
  const result = classifyPrCi({
    pull: validPull(),
    runs: [
      run({ id: 70, run_attempt: 1 }),
      run({ id: 71, run_attempt: 1, conclusion: "failure" }),
      run({
        id: 72,
        run_attempt: 1,
        created_at: "2026-10-13T01:00:00Z",
        status: "in_progress",
        conclusion: null,
      }),
    ].map((run) => ({ run, basis: "event_pr_number_and_head_sha" })),
    ambiguousRuns: [],
    runsComplete: true,
    pullRequestInventoryComplete: true,
  });
  expect(result.category).toBe("queued_pending_executing");
  expect(result.runs).toHaveLength(3);
});

it("queries workflow runs with full ISO timestamp precision across the configured hour window", async () => {
  const endpoints: string[] = [];
  const midDay = Date.parse("2026-10-14T18:17:00Z");
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    endpoints.push(endpoint);
    if (endpoint.includes("/pulls?"))
      return [
        rawPull(91, { mergeable: true, created_at: "2026-10-14T12:00:00Z" }),
        rawPull(92, { mergeable: true, created_at: "2026-10-14T05:00:00Z" }),
      ];
    return { workflow_runs: [] };
  }, midDay);
  expect(report.lookbackHours).toBe(12);
  expect(report.scan.cutoff).toBe("2026-10-14T06:17:00.000Z");
  expect(report.pullRequests.map((pull) => pull.number)).toEqual([91]);
  expect(endpoints).toContain(
    "repos/owner/rea/actions/workflows/ci.yml/runs?event=pull_request&created=%3E%3D2026-10-14T06%3A17%3A00.000Z&per_page=100&page=1",
  );
});

it.each(["2026-09-31T00:00:00Z", "2026-10-13"])(
  "keeps observed pull requests when one creation time is invalid (%s)",
  async (created_at) => {
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (!endpoint.includes("/pulls?")) return { workflow_runs: [] };
      if (endpoint.endsWith("&page=2"))
        return [rawPull(64, { mergeable: true })];
      return [
        rawPull(62, { mergeable: true }),
        rawPull(63, { created_at, mergeable: true }),
        ...Array.from({ length: 98 }, (_, index) =>
          rawPull(1000 + index, { draft: true }),
        ),
      ];
    });
    expect(report.scan).toMatchObject({
      status: "partial",
      pullRequestInventoryComplete: false,
      pullRequestPages: 2,
      errors: ["pull_request_page_malformed"],
    });
    expect(report.pullRequests.map((pull) => pull.number)).toEqual([62, 64]);
    expect(report.pullRequests.map((pull) => pull.ci.category)).toEqual([
      "deferred",
      "deferred",
    ]);
  },
);

function run(overrides: Partial<PrCiWorkflowRun> = {}): PrCiWorkflowRun {
  return {
    id: 77,
    event: "pull_request",
    head_branch: "feature",
    head_repository: { id: 73 },
    head_sha: headSha,
    status: "completed",
    conclusion: "success",
    created_at: "2026-10-13T00:00:00Z",
    pull_requests: [],
    ...overrides,
  };
}

function rawPull(number: number, overrides: Record<string, unknown> = {}) {
  return {
    number,
    draft: false,
    created_at: "2026-10-13T18:00:00Z",
    html_url: `https://github.com/owner/rea/pull/${String(number)}`,
    base: { ref: "main", repo: { id: 11 } },
    head: {
      ref: `feature-${String(number)}`,
      sha: headSha,
      repo: { id: 73, full_name: "contributor/rea" },
    },
    ...overrides,
  };
}

async function createFixture() {
  const directory = await createTestTempDirectory("rea-ci-pr-health-");
  const fakeBin = join(directory, "bin");
  await mkdir(fakeBin);
  return { directory, fakeBin };
}

it("matches mixed-case explicit head evidence without relaxing repository identity", () => {
  const pull = validPull();
  const match = (id: number) =>
    matchRunToPullRequest({
      pull,
      identityCounts: new Map(),
      run: run({
        head_sha: mergeSha,
        pull_requests: [
          {
            number: pull.number!,
            head: { sha: headSha.toUpperCase(), repo: { id } },
          },
        ],
      }),
    });
  expect(match(73)).toEqual({
    kind: "match",
    basis: "event_pr_number_and_head_sha",
  });
  expect(match(74)).toEqual({ kind: "none" });
});

it("keeps a successful run uncertain when the API omits another run", async () => {
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [rawPull(62, { mergeable: true })];
    return {
      total_count: 2,
      workflow_runs: [
        run({
          run_attempt: 1,
          pull_requests: [
            { number: 62, head: { sha: headSha, repo: { id: 73 } } },
          ],
        }),
      ],
    };
  });
  expect(report.pullRequests[0]?.ci).toMatchObject({
    category: "unknown",
    reason: "workflow_run_inventory_incomplete",
    runs: [{ id: 77 }],
  });
  expect(report.scan.workflowRunInventoryComplete).toBe(false);
});

it.each([
  ["an unidentified run", 2, [{ status: "completed" }]],
  ["an uncoercible ID", 2, [{ id: { toString: null } }]],
  ["a boolean ID", 2, [{ id: true }]],
  ["an exponent ID", 2, [{ id: "8e1" }]],
  ["a hexadecimal ID", 2, [{ id: "0x50" }]],
  ["a whitespace-padded ID", 2, [{ id: " 80 " }]],
  ["a malformed total", null, []],
] as const)(
  "retains the observed run when the response has %s",
  async (_, total, other) => {
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [rawPull(62, { mergeable: true })];
      return {
        total_count: total,
        workflow_runs: [
          run({
            run_attempt: 1,
            pull_requests: [
              { number: 62, head: { sha: headSha, repo: { id: 73 } } },
            ],
          }),
          ...other,
        ],
      };
    });
    expect(report.pullRequests[0]?.ci).toMatchObject({
      category: "unknown",
      reason: "workflow_run_inventory_incomplete",
      runs: [{ id: 77 }],
    });
    expect(report.scan.workflowRunInventoryComplete).toBe(false);
  },
);

it.each([
  [
    "an exact association with an invalid base ID",
    { associatedSha: headSha, baseId: "0x47" },
  ],
  ["a partial association with an invalid base ID", { baseId: "0x47" }],
  ["a partial association with an invalid head ID", { headId: "0x47" }],
  [
    "a stale explicit head SHA",
    { associatedSha: mergeSha, baseId: "0x47", excluded: true },
  ],
  [
    "a stale head SHA and no usable PR number",
    { associatedSha: mergeSha, number: 0, excluded: true },
  ],
  [
    "the current head SHA and no usable PR number",
    { associatedSha: headSha, number: 0 },
  ],
  [
    "a foreign base and no usable PR number",
    { baseId: 11, baseRef: "release", number: 0, excluded: true },
  ],
  [
    "a known foreign exact run repository",
    { associatedSha: headSha, baseId: "0x47", runHeadId: 999, excluded: true },
  ],
  [
    "a known foreign fallback run repository",
    { baseId: "0x47", runHeadId: 999, excluded: true },
  ],
] as const)(
  "classifies a malformed association with %s",
  async (
    _,
    scenario: {
      associatedSha?: string;
      number?: number;
      baseRef?: string;
      baseId?: string | number;
      headId?: string | number;
      runHeadId?: number;
      excluded?: boolean;
    },
  ) => {
    const {
      associatedSha,
      number = 62,
      baseRef = "main",
      baseId = 11,
      headId = 73,
      runHeadId = 73,
      excluded = false,
    } = scenario;
    const previousFailure = {
      ...run({
        id: 76,
        run_attempt: 1,
        created_at: "2026-10-13T21:00:00Z",
        head_sha: mergeSha,
        conclusion: "failure",
      }),
      pull_requests: [
        {
          number: 62,
          head: { sha: headSha, repo: { id: 73 } },
          base: { ref: "main", repo: { id: 11 } },
        },
      ],
    };
    const latest = {
      ...run({
        run_attempt: 1,
        created_at: "2026-10-13T22:00:00Z",
        head_branch: "feature-62",
        head_sha: associatedSha === undefined ? headSha : mergeSha,
        head_repository: { id: runHeadId },
      }),
      pull_requests: [
        {
          number,
          head: { sha: associatedSha, repo: { id: headId } },
          base: { ref: baseRef, repo: { id: baseId } },
        },
      ],
    };
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [rawPull(62, { mergeable: true })];
      return { total_count: 2, workflow_runs: [latest, previousFailure] };
    });
    expect(report.scan.workflowRunInventoryComplete).toBe(true);
    expect(report.pullRequests[0]?.ci).toMatchObject({
      category: excluded ? "completed_failure" : "unknown",
      reason: excluded ? "workflow_failure" : "workflow_run_identity_ambiguous",
      runs: [
        { id: 76, identityBasis: "event_pr_number_and_head_sha" },
        ...(excluded
          ? []
          : [{ id: 77, identityBasis: "ambiguous_head_identity" }]),
      ],
    });
  },
);

it.each([
  ["the PR head", headSha],
  ["the synthetic merge head", mergeSha],
])(
  "keeps a malformed PR association uncertain for a run on %s",
  async (_, sha) => {
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [rawPull(62, { mergeable: true })];
      return {
        total_count: 1,
        workflow_runs: [
          run({
            id: 77,
            run_attempt: 1,
            head_branch: "feature-62",
            head_sha: sha,
            status: "completed",
            conclusion: "failure",
            created_at: "2026-10-13T22:00:00Z",
            pull_requests: [null as unknown as { number?: number }],
          }),
        ],
      };
    });
    expect(report.scan.workflowRunInventoryComplete).toBe(true);
    expect(report.pullRequests[0]?.ci).toMatchObject({
      category: "unknown",
      reason: "workflow_run_identity_ambiguous",
      runs: [{ id: 77, identityBasis: "ambiguous_head_identity" }],
    });
  },
);

it.each([
  [100, 1, true, false],
  [100, 1, false, true],
  [1_000, 10, true, false],
] as const)(
  "checks a full final page against %i advertised workflow runs (case %#)",
  async (total, pages, complete, duplicate) => {
    let requests = 0;
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [rawPull(62, { mergeable: true })];
      const offset = requests++ * 100;
      if (offset >= total) return { total_count: total, workflow_runs: [] };
      return {
        total_count: total,
        workflow_runs: Array.from({ length: 100 }, (_, index) =>
          run({
            id: duplicate && index === 99 ? 2 : offset + index + 1,
            created_at: "2026-10-13T19:00:00Z",
            head_branch: offset + index === 0 ? "feature-62" : "other",
          }),
        ),
      };
    });
    expect(requests).toBe(pages);
    expect(report.scan.workflowRunInventoryComplete).toBe(complete);
    expect(report.pullRequests[0]?.ci.category).toBe(
      complete ? "completed_success" : "unknown",
    );
  },
);

it.each([
  ["complete", null],
  ["changed first page", "workflow_run_inventory_incomplete"],
  ["duplicate runs", "workflow_run_inventory_incomplete"],
  ["missing count", "workflow_run_page_malformed"],
  ["foreign row", "workflow_run_page_malformed"],
] as const)(
  "splits capped workflow-run searches into bounded time windows (%s)",
  async (scenario, error) => {
    const current = run({
      id: 1,
      head_sha: mergeSha,
      head_branch: "feature-62",
      created_at: "2026-10-13T13:00:00Z",
      pull_requests: [{ number: 62, head: { sha: headSha, repo: { id: 73 } } }],
    });
    const rows = [
      ...Array.from({ length: 520 }, (_, index) =>
        run({
          id: 2_000 - index,
          head_branch: "other",
          created_at: "2026-10-13T23:00:00Z",
        }),
      ),
      ...Array.from({ length: 480 }, (_, index) =>
        run({
          id: 1_000 - index,
          head_branch: "other",
          created_at: "2026-10-13T17:30:00Z",
        }),
      ),
      current,
    ];
    const windows = new Set<string>();
    const report = await collectFixtureHealth(async (_method, endpoint) => {
      if (endpoint.includes("/pulls?"))
        return [
          rawPull(62, { mergeable: true, created_at: "2026-10-13T12:01:00Z" }),
        ];
      const query = new URL(endpoint, "https://fixture.invalid").searchParams;
      const window = query.get("created")!;
      windows.add(window);
      const offset = (Number(query.get("page")) - 1) * 100;
      const [start, end] = window.split("..");
      const filtered = end
        ? rows.filter(({ created_at }) => {
            const time = Date.parse(created_at!);
            return time >= Date.parse(start!) && time <= Date.parse(end);
          })
        : rows.slice(0, 1_000);
      const page = filtered.slice(offset, offset + 100);
      if (end && page[0]?.id === 2_000 && scenario === "changed first page")
        page[0] = { ...page[0], id: 2_001 };
      if (end && page.at(-1)?.id === 1 && scenario === "duplicate runs")
        page[page.length - 1] = { ...current, id: 2_000 };
      if (end && page.at(-1)?.id === 1 && scenario === "foreign row")
        page[0] = { ...page[0], created_at: "2026-10-13T23:30:00Z" };
      if (end && page[0]?.id === 1_000 && scenario === "missing count")
        return { workflow_runs: page };
      return {
        total_count: end ? filtered.length : rows.length,
        workflow_runs: page,
      };
    });
    const complete = error === null;
    expect([...windows]).toEqual([
      ">=2026-10-13T12:00:00.000Z",
      "2026-10-13T17:30:00.001Z..2026-10-13T23:00:00.000Z",
      "2026-10-13T12:00:00.000Z..2026-10-13T17:30:00.000Z",
    ]);
    expect(report.scan).toMatchObject({
      workflowRunInventoryComplete: complete,
      workflowRunPages: 12,
      apiRequests: 13,
    });
    expect(report.scan.errors).toEqual(error === null ? [] : [error]);
    expect(report.pullRequests[0]?.ci).toMatchObject({
      category: complete ? "completed_success" : "unknown",
      runs: [{ identityBasis: "event_pr_number_and_head_sha" }],
    });
  },
);

it("keeps workflow run pagination stable when a new run arrives after page one", async () => {
  const firstCreatedAt = "2026-10-13T23:00:00Z";
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    run({
      id: 1_000 - index,
      head_branch: "a-different-pr",
      created_at: firstCreatedAt,
    }),
  );
  const current = run({
    id: 900,
    head_branch: "feature-62",
    created_at: "2026-10-13T22:00:00Z",
  });
  const windows: (string | null)[] = [];
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [rawPull(62, { mergeable: true })];
    const query = new URL(endpoint, "https://fixture.invalid").searchParams;
    const window = query.get("created");
    windows.push(window);
    if (query.get("page") === "1")
      return { total_count: 101, workflow_runs: firstPage };
    const fixed = window?.endsWith("..2026-10-13T23:00:00.000Z");
    return fixed
      ? { total_count: 101, workflow_runs: [current] }
      : { total_count: 102, workflow_runs: [firstPage.at(-1), current] };
  });

  expect(windows).toEqual([
    ">=2026-10-13T12:00:00.000Z",
    "2026-10-13T12:00:00.000Z..2026-10-13T23:00:00.000Z",
  ]);
  expect(report.scan).toMatchObject({
    status: "complete",
    workflowRunInventoryComplete: true,
    workflowRunPages: 2,
  });
  expect(report.pullRequests[0]?.ci).toMatchObject({
    category: "completed_success",
    runs: [{ id: 900 }],
  });
});

it("retains runs from a fetched page when the advertised total changes", async () => {
  const associatedRun = (id: number, conclusion: string) =>
    run({
      id,
      conclusion,
      run_attempt: 1,
      pull_requests: [{ number: 62, head: { sha: headSha, repo: { id: 73 } } }],
    });
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [rawPull(62, { mergeable: true })];
    if (endpoint.endsWith("&page=1"))
      return {
        total_count: 101,
        workflow_runs: [
          associatedRun(77, "success"),
          ...Array.from({ length: 99 }, (_, index) => ({ id: 1000 + index })),
        ],
      };
    return { total_count: 102, workflow_runs: [associatedRun(78, "failure")] };
  });
  expect(report.pullRequests[0]?.ci).toMatchObject({
    category: "unknown",
    reason: "workflow_run_inventory_incomplete",
    runs: [
      { id: 77, conclusion: "success" },
      { id: 78, conclusion: "failure" },
    ],
  });
  expect(report.scan).toMatchObject({
    workflowRunInventoryComplete: false,
    workflowRunPages: 2,
  });
});

it("quarantines overlapping PR pages while retaining unrelated candidates", async () => {
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (!endpoint.includes("/pulls?")) return { workflow_runs: [] };
    if (endpoint.endsWith("&page=2"))
      return [rawPull(63, { draft: true }), rawPull(64, { mergeable: true })];
    return [
      rawPull(62, { mergeable: true }),
      rawPull(63, { mergeable: true }),
      ...Array.from({ length: 98 }, (_, i) =>
        rawPull(1000 + i, { draft: true }),
      ),
    ];
  });
  expect(report.scan).toMatchObject({
    status: "partial",
    pullRequestInventoryComplete: false,
    pullRequestPages: 2,
    errors: ["pull_request_page_malformed"],
  });
  expect(report.pullRequests.map((p) => p.number)).toEqual([62, 64]);
  expect(report.pullRequests.map((p) => p.ci.category)).toEqual([
    "deferred",
    "deferred",
  ]);
});

it("reserves mergeability lookups for PRs with a verifiable head", async () => {
  const requests: string[] = [];
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?"))
      return [
        rawPull(1, { head: { ...rawPull(1).head, repo: null } }),
        ...Array.from({ length: 40 }, (_, i) => rawPull(i + 2)),
      ];
    if (endpoint.includes("/actions/")) return { workflow_runs: [] };
    requests.push(endpoint);
    const id = Number(endpoint.split("/").at(-1));
    return rawPull(id, { mergeable: id !== 41 });
  });
  expect(report.pullRequests[40]?.ci.category).toBe("merge_conflict");
  expect(report.pullRequests[0]?.ci.category).toBe("unknown");
  expect(requests).toHaveLength(40);
  expect(requests).not.toContain("repos/owner/rea/pulls/1");
});

it("keeps PR observations with unknown numbers separate", async () => {
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (!endpoint.includes("/pulls?")) return { workflow_runs: [] };
    return [
      rawPull(65, { number: null, mergeable: true }),
      rawPull(66, { number: null, mergeable: true }),
    ];
  });
  expect(report.scan.pullRequestInventoryComplete).toBe(true);
  expect(report.pullRequests).toMatchObject([
    {
      number: null,
      head: { ref: "feature-65" },
      ci: { category: "unknown", reason: "pull_request_head_identity_invalid" },
    },
    {
      number: null,
      head: { ref: "feature-66" },
      ci: { category: "unknown", reason: "pull_request_head_identity_invalid" },
    },
  ]);
});

it("routes shared run evidence once per PR without scanning unrelated associations", async () => {
  const links = [1, 2, 2].map((number) => ({
    number,
    head: { sha: headSha, repo: { id: 73 } },
  }));
  let reads = 0;
  const shared = {
    ...run({ head_branch: "feature-3" }),
    get pull_requests() {
      reads++;
      return links;
    },
  };
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?"))
      return Array.from({ length: 80 }, (_, i) =>
        rawPull(i + 1, { mergeable: true }),
      );
    return {
      workflow_runs: [
        shared,
        run({
          id: 78,
          head_branch: "feature-4",
          created_at: "2026-10-13T19:00:00Z",
        }),
      ],
    };
  });
  expect(report.pullRequests.slice(0, 4).map((p) => p.ci.category)).toEqual([
    "completed_success",
    "unknown",
    "missing",
    "completed_success",
  ]);
  expect(report.pullRequests[1]?.ci.runs).toHaveLength(1);
  expect(reads).toBeLessThan(10);
});

it("recovers the oldest PR run in a dense burst within the page budget", async () => {
  const rows = Array.from({ length: 1050 }, (_, index) =>
    run({
      id: index + 1,
      head_branch: index === 1049 ? "feature-62" : "unrelated",
      created_at: new Date(observedAt - (index + 1) * 1000).toISOString(),
      pull_requests:
        index === 1049
          ? [{ number: 62, head: { sha: headSha, repo: { id: 73 } } }]
          : [],
    }),
  );
  const report = await collectFixtureHealth(async (_method, endpoint) => {
    if (endpoint.includes("/pulls?")) return [rawPull(62, { mergeable: true })];
    const query = new URL(endpoint, "https://fixture.invalid").searchParams;
    const [start, end] = query.get("created")!.split("..");
    const matching = end
      ? rows.filter((row) => {
          const time = Date.parse(row.created_at!);
          return time >= Date.parse(start!) && time <= Date.parse(end);
        })
      : rows;
    const offset = (Number(query.get("page")) - 1) * 100;
    return {
      total_count: matching.length,
      workflow_runs: matching.slice(offset, offset + 100),
    };
  });
  expect(report.scan.workflowRunInventoryComplete).toBe(true);
  expect(report.scan.workflowRunPages).toBe(12);
  expect(report.pullRequests[0]?.ci.category).toBe("completed_success");
});
