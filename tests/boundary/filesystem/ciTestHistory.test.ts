import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

import { writeCommandStub } from "../../fixtures/shellStub.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { executeWorkflowFixture } from "../../support/workflowGit.js";

const script = fileURLToPath(
  new URL("../../../scripts/ci/test-history.mjs", import.meta.url),
);
const repository = "example/rea";
const repositoryId = 1;
const now = Date.now();
const headSha = "a".repeat(40);
const noHistorySelection = { run_ids: [], artifact_name: "" } as const;

function artifact(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id: id + 100,
    name: "test-timings-full",
    expired: false,
    created_at: new Date(now - 60_000).toISOString(),
    workflow_run: {
      id,
      repository_id: repositoryId,
      head_repository_id: repositoryId,
      head_branch: "main",
      head_sha: headSha,
    },
    ...overrides,
  };
}

function run(id: number, overrides: Record<string, unknown> = {}) {
  return {
    id,
    status: "completed",
    conclusion: "success",
    path: ".github/workflows/ci.yml@main",
    event: "schedule",
    created_at: new Date(now - 120_000).toISOString(),
    head_branch: "main",
    head_repository: { full_name: repository },
    head_sha: headSha,
    ...overrides,
  };
}

function portableJobs(
  id: number,
  attempt: number,
  overrides: Record<string, unknown> = {},
) {
  return {
    total_count: 1,
    jobs: [
      {
        id: 101,
        name: "Portable tests",
        run_id: id,
        run_attempt: attempt,
        head_sha: headSha,
        status: "completed",
        conclusion: "success",
        steps: [
          {
            name: "Publish successful timing history",
            started_at: new Date(now - 61_000).toISOString(),
            completed_at: new Date(now - 59_000).toISOString(),
            conclusion: "success",
          },
          { name: "Require successful test shards", conclusion: "success" },
        ],
        ...overrides,
      },
    ],
  };
}

type ArtifactPage = unknown[] | null | "rate-limited";

async function writeArtifactPages(directory: string, pages: ArtifactPage[]) {
  const total = pages.flat().length;
  await writeResponse(directory, "empty-artifacts", {
    total_count: total,
    artifacts: [],
  });
  for (const [index, page] of pages.entries()) {
    const name = `artifacts-${index + 1}`;
    if (page === "rate-limited")
      await writeFile(join(directory, name + ".limited"), "");
    else if (page === null)
      await writeFile(join(directory, name + ".failed"), "");
    else
      await writeResponse(directory, name, {
        total_count: total,
        artifacts: page,
      });
  }
}

function writeResponse(directory: string, name: string, value: unknown) {
  return writeFile(join(directory, name), JSON.stringify(value));
}

type HistoryOptions = {
  apiError?: boolean;
  limitedEndpoint?: string;
  repository?: string;
  repositoryId?: string;
  tier?: string;
  testMode?: string;
  scheduledRuns?: unknown[] | null;
  successfulRuns?: unknown[];
  successfulRunPages?: unknown[][];
  artifactPages?: ArtifactPage[];
  attemptJobs?: Record<string, unknown>;
};

async function writeResponses(
  directory: string,
  artifacts: unknown[],
  runs: Record<number, unknown>,
  options: HistoryOptions,
) {
  await writeArtifactPages(directory, options.artifactPages ?? [artifacts]);
  if (options.scheduledRuns !== null)
    await writeResponse(directory, "scheduled", {
      workflow_runs: options.scheduledRuns ?? [],
    });
  const successful = options.successfulRunPages ?? [
    options.successfulRuns ?? [],
  ];
  for (const [index, page] of successful.entries())
    await writeResponse(directory, `success-${index + 1}`, {
      workflow_runs: page ?? [],
    });
  for (const [id, run] of Object.entries(runs)) {
    if (run === null) await writeFile(join(directory, `run-${id}.missing`), "");
    else await writeResponse(directory, `run-${id}`, run);
  }
  for (const [key, jobs] of Object.entries(options.attemptJobs ?? {})) {
    const name = "jobs-" + key.replace("/", "-");
    const jobPages = [jobs ?? {}].flat();
    await writeResponse(directory, name, jobPages);
    await writeResponse(directory, name + "-first", jobPages.slice(0, 1));
    if (jobPages.length)
      await writeResponse(directory, name + "-single", jobPages[0]);
  }
}

async function invoke(
  artifacts: unknown[],
  runs: Record<number, unknown>,
  options: HistoryOptions = {},
) {
  const directory = await createTestTempDirectory("rea-ci-test-history-");
  const fakeBin = join(directory, "bin");
  await mkdir(fakeBin);
  const calls = join(directory, "api-calls");
  const output = join(directory, "github-output");
  await writeResponses(directory, artifacts, runs, options);
  await writeFile(output, "");
  await writeFile(calls, "");
  await writeCommandStub(
    join(fakeBin, "gh"),
    [
      "#!/bin/sh",
      'printf \'%s\\n\' "$*" >> "$GH_API_CALLS"',
      'if [ "$GH_API_ERROR" = "true" ]; then exit 1; fi',
      'limited() { echo "gh: Too Many Requests (HTTP 429)" >&2; exit 1; }',
      'if [ "$4" = "$GH_LIMITED_ENDPOINT" ]; then limited; fi',
      'case "$4" in',
      "  repos/example/rea/actions/artifacts)",
      '    page="${10:-page=1}"',
      '    file="artifacts-${page#page=}"',
      '    if [ -f "$file.limited" ]; then limited; fi',
      '    if [ -f "$file.failed" ]; then exit 1; fi',
      '    if [ -f "$file" ]; then cat "$file"; else cat empty-artifacts; fi ;;',
      "  repos/example/rea/actions/workflows/ci.yml/runs)",
      '    if [ "$8" = "event=schedule" ]; then [ -f scheduled ] || exit 1; exec cat scheduled; fi',
      '    page="${12:-page=1}"',
      '    file="success-${page#page=}"',
      '    if [ -f "$file" ]; then cat "$file"; else echo \'{"workflow_runs":[]}\'; fi ;;',
      "  */jobs)",
      '    run="${4%/attempts/*}"',
      '    attempt="${4%/jobs}"',
      '    file="jobs-${run##*/}-${attempt##*/}"',
      '    case " $* " in *" --paginate "*) suffix="" ;; *) suffix=-first ;; esac',
      '    case " $* " in',
      '      *" --slurp "*) if [ -f "$file" ]; then cat "$file$suffix"; else echo "[{}]"; fi ;;',
      '      *) if [ -f "$file" ]; then cat "$file-single"; else echo "{}"; fi ;;',
      "    esac ;;",
      "  *)",
      '    file="run-${4##*/}"',
      '    if [ -f "$file.missing" ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi',
      '    if [ -f "$file" ]; then cat "$file"; else echo "{}"; fi ;;',
      "esac",
      "",
    ].join("\n"),
  );
  const result = await executeWorkflowFixture(process.execPath, [script], {
    cwd: directory,
    env: {
      ...process.env,
      PATH: [fakeBin, process.env.PATH ?? ""].join(delimiter),
      GH_API_CALLS: calls,
      GH_API_ERROR: String(options.apiError ?? false),
      GH_LIMITED_ENDPOINT: options.limitedEndpoint ?? "",
      GH_TOKEN: "fixture-token",
      CI_REPOSITORY: options.repository ?? repository,
      CI_REPOSITORY_ID: options.repositoryId ?? String(repositoryId),
      CI_DEFAULT_BRANCH: "main",
      CI_TIMING_TIER: options.tier ?? "",
      CI_TEST_MODE: options.testMode ?? "",
      GITHUB_OUTPUT: output,
    },
  });
  return {
    result,
    output: await readFile(output, "utf8"),
    calls: await readFile(calls, "utf8"),
  };
}

it("selects the latest trusted full run that actually published timing history", async () => {
  const { result, output, calls } = await invoke(
    [
      artifact(15),
      artifact(14),
      artifact(13, {
        workflow_run: { ...artifact(13).workflow_run, head_repository_id: 2 },
      }),
      artifact(12, {
        workflow_run: { ...artifact(12).workflow_run, head_branch: "feature" },
      }),
      artifact(11),
    ],
    {
      15: run(15, { conclusion: "failure" }),
      14: run(14, { path: ".github/workflows/release.yml" }),
      11: run(11, { event: "workflow_dispatch" }),
    },
    { tier: "full" },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["11"],
    artifact_name: "test-timings-full",
  });
  expect(output).toBe('run-ids=["11"]\nartifact-name=test-timings-full\n');
  expect(calls).toContain("name=test-timings-full");
  expect(calls).toContain("per_page=100");
  expect(calls).not.toContain("actions/runs/13");
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(3);
  expect(calls.match(/event=schedule/gu)).toHaveLength(1);
  expect(calls).not.toContain("status=success");
});

it("verifies a portable upload beyond the first jobs page without accepting overlap", async () => {
  const first = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    name: `Shard ${index}`,
    status: "completed",
    run_id: 18,
    run_attempt: 2,
  }));
  const check = async (producerId: number) => {
    const { result, calls } = await invoke(
      [artifact(18)],
      {
        18: run(18, { conclusion: "failure", run_attempt: 2 }),
      },
      {
        tier: "full",
        attemptJobs: {
          "18/2": [
            { total_count: 101, jobs: first },
            { ...portableJobs(18, 2, { id: producerId }), total_count: 101 },
          ],
        },
      },
    );
    expect(calls).toContain("actions/runs/18/attempts/2/jobs");
    return JSON.parse(result.stdout);
  };
  expect(await check(101)).toEqual({
    run_ids: ["18"],
    artifact_name: "test-timings-full",
  });
  expect(await check(100)).toEqual(noHistorySelection);
});

it("uses timing history that passed the portable gate before the workflow stopped", async () => {
  const { result, calls } = await invoke(
    [
      artifact(18),
      artifact(17, { created_at: new Date(now - 60_500).toISOString() }),
      artifact(16, { created_at: new Date(now - 65_000).toISOString() }),
    ],
    {},
    {
      tier: "full",
      scheduledRuns: [
        run(16),
        run(17, { conclusion: "failure", run_attempt: 1 }),
        run(18, { conclusion: "cancelled", run_attempt: 2 }),
      ],
      attemptJobs: { "18/2": portableJobs(18, 2), "17/1": portableJobs(17, 1) },
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["18", "17", "16"],
    artifact_name: "test-timings-full",
  });
  expect(calls.trim().split("\n")).toHaveLength(4);
  expect(calls).toContain("event=schedule");
  expect(calls).toContain("actions/runs/18/attempts/2/jobs");
  expect(calls).toContain("actions/runs/17/attempts/1/jobs");
  expect(calls).not.toContain("actions/runs/16/attempts/");
});

it.each([
  [
    "the archive predates the upload",
    { created_at: new Date(now - 80_000).toISOString() },
    {},
  ],
  ["the job came from a different attempt", {}, { run_attempt: 1 }],
  ["the portable job failed", {}, { conclusion: "failure" }],
  ["the commit differs", {}, { head_sha: "b".repeat(40) }],
  ["the publishing or shard gate steps are missing", {}, { steps: [] }],
] as const)(
  "rejects timing history when %s",
  async (_, artifactFields, jobFields) => {
    const { result } = await invoke(
      [artifact(18, artifactFields)],
      { 18: run(18, { conclusion: "cancelled", run_attempt: 2 }) },
      { tier: "full", attemptJobs: { "18/2": portableJobs(18, 2, jobFields) } },
    );
    expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  },
);

it("checks missing and mismatched scheduled entries individually and keeps artifact order", async () => {
  const { result, calls } = await invoke(
    [54, 53, 52, 51].map((id) => artifact(id)),
    {
      53: run(53, { head_repository: { full_name: "fork/rea" } }),
      52: run(52, { event: "workflow_dispatch" }),
    },
    {
      tier: "full",
      scheduledRuns: [run(51), run(53, { head_sha: "b".repeat(40) }), run(54)],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["54", "52", "51"],
    artifact_name: "test-timings-full",
  });
  expect(calls.trim().split("\n")).toHaveLength(4);
  expect(calls).toContain("actions/runs/53");
  expect(calls).toContain("actions/runs/52");
});

it("checks a second artifact from the same run only if the first was outside the upload", async () => {
  const { result, calls } = await invoke(
    [
      artifact(18, {
        id: 200,
        created_at: new Date(now - 50_000).toISOString(),
      }),
      artifact(18),
      artifact(18, { id: 201 }),
      artifact(17),
      artifact(16),
    ],
    {},
    {
      tier: "full",
      scheduledRuns: [
        run(18, { conclusion: "failure", run_attempt: 1 }),
        run(17),
        run(16),
      ],
      attemptJobs: { "18/1": portableJobs(18, 1) },
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["18", "17", "16"],
    artifact_name: "test-timings-full",
  });
  expect(calls.match(/actions\/runs\/18\/attempts\/1\/jobs/gu)).toHaveLength(2);
});

it("keeps concurrent attempt proofs but starts no further lookups after a rate limit", async () => {
  const ids = [18, 17, 16, 15];
  const { result, calls } = await invoke(
    ids.map((id) => artifact(id)),
    {},
    {
      tier: "full",
      scheduledRuns: ids.map((id) =>
        run(id, { conclusion: "failure", run_attempt: 1 }),
      ),
      limitedEndpoint: "repos/example/rea/actions/runs/18/attempts/1/jobs",
      attemptJobs: { "17/1": portableJobs(17, 1), "16/1": portableJobs(16, 1) },
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["17", "16"],
    artifact_name: "test-timings-full",
  });
  expect(calls.trim().split("\n")).toHaveLength(5);
  expect(calls).toContain("actions/runs/18/attempts/1/jobs");
  expect(calls).not.toContain("actions/runs/15");
});

it.each(["artifacts", "workflows/ci.yml/runs"])(
  "starts both complete-suite listings but no further reads when %s is rate limited",
  async (endpoint) => {
    const { result, calls } = await invoke(
      [54, 53, 52].map((id) => artifact(id)),
      { 54: run(54) },
      {
        tier: "full",
        limitedEndpoint: `repos/example/rea/actions/${endpoint}`,
      },
    );
    expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
    expect(calls.trim().split("\n")).toHaveLength(2);
    expect(calls).toContain("name=test-timings-full");
    expect(calls).toContain("event=schedule");
  },
);

it("uses the schedule listing even when only one complete-suite sample exists", async () => {
  const { result, calls } = await invoke(
    [artifact(54)],
    {},
    {
      tier: "full",
      scheduledRuns: [run(54)],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["54"],
    artifact_name: "test-timings-full",
  });
  expect(calls.trim().split("\n")).toHaveLength(2);
  expect(calls).not.toContain("actions/runs/54");
});

it("uses the newest three distinct trusted full runs", async () => {
  const fullRunIds = [74, 75, 79, 77, 76, 78];
  const reports = fullRunIds.map((id) =>
    artifact(id, {
      created_at: new Date(now - (80 - id) * 1000).toISOString(),
    }),
  );
  const { result, output, calls } = await invoke(
    [reports[2], ...reports],
    Object.fromEntries(fullRunIds.map((id) => [id, run(id)])),
    { tier: "full", scheduledRuns: null },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["79", "78", "77"],
    artifact_name: "test-timings-full",
  });
  expect(output).toBe(
    'run-ids=["79","78","77"]\nartifact-name=test-timings-full\n',
  );
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(3);
  expect(calls.match(/event=schedule/gu)).toHaveLength(1);
  expect(calls).not.toContain("status=success");
});

it("rejects expired, old, and pull-request candidates", async () => {
  const { result, output } = await invoke(
    [
      artifact(15, { expired: true }),
      artifact(13, {
        created_at: new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString(),
      }),
      artifact(12),
    ],
    {
      15: run(15),
      13: run(13),
      12: run(12, { event: "pull_request" }),
    },
    { tier: "full" },
  );

  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(output).toBe("run-ids=[]\nartifact-name=\n");
});

it("writes no run ids when GitHub history is unavailable", async () => {
  const { result, output } = await invoke(
    [],
    {},
    {
      apiError: true,
      tier: "full",
    },
  );
  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(output).toBe("run-ids=[]\nartifact-name=\n");
});

it("finds timing history beyond the first artifact page", async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    artifact(200 + index, {
      workflow_run: {
        ...artifact(200 + index).workflow_run,
        head_branch: "feature",
      },
    }),
  );
  const { result, calls } = await invoke(
    [],
    { 50: run(50) },
    {
      tier: "full",
      artifactPages: [firstPage, [artifact(50)]],
    },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["50"],
    artifact_name: "test-timings-full",
  });
  expect(calls).toContain("page=2");
});

it.each([null, "rate-limited"] as const)(
  "keeps verified timing history when a later artifact page fails (%s)",
  async (failedPage) => {
    const firstPage = [
      artifact(50),
      ...Array.from({ length: 99 }, (_, index) => {
        const entry = artifact(200 + index);
        return {
          ...entry,
          workflow_run: { ...entry.workflow_run, head_branch: "feature" },
        };
      }),
    ];
    const { result, calls } = await invoke(
      [],
      { 50: run(50) },
      { tier: "full", artifactPages: [firstPage, failedPage] },
    );

    expect(JSON.parse(result.stdout)).toEqual({
      run_ids: ["50"],
      artifact_name: "test-timings-full",
    });
    expect(calls).toContain("page=2");
    expect(calls.indexOf("/actions/runs/50")).toBeLessThan(
      calls.indexOf("page=2"),
    );
  },
);

it("stops paging artifacts once the tier has enough verified history", async () => {
  const firstPage = [
    artifact(50, { name: "test-timings-fast" }),
    ...Array.from({ length: 99 }, (_, index) => artifact(200 + index)),
  ];
  const { result, calls } = await invoke(
    [],
    { 50: run(50) },
    { tier: "fast", artifactPages: [firstPage, "rate-limited"] },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["50"],
    artifact_name: "test-timings-fast",
  });
  expect(calls).not.toContain("page=2");
});

it("bounds run lookups to five artifacts even when inventory has more", async () => {
  const ids = [25, 24, 23, 22, 21, 20, 19];
  const { result, calls } = await invoke(
    ids.map((id) => artifact(id)),
    Object.fromEntries(
      ids.map((id, index) => [
        id,
        run(id, index < 5 ? { conclusion: "failure" } : {}),
      ]),
    ),
    { tier: "full" },
  );

  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(5);
});

it.each([
  { repository: "owner/repo?per_page=100", repositoryId: "1" },
  { repository: "example/rea", repositoryId: "not-an-id" },
])(
  "returns empty history without querying for an invalid repository identity: %j",
  async (identity) => {
    const { result, output, calls } = await invoke(
      [],
      {},
      { ...identity, tier: "full" },
    );
    expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
    expect(output).toBe("run-ids=[]\nartifact-name=\n");
    expect(calls).toBe("");
  },
);

it.each([
  { testMode: "full", expected: ["34", "33", "32"] },
  { testMode: "selected", expected: ["34"] },
])(
  "uses fast timing history for $testMode runs",
  async ({ testMode, expected }) => {
    const ids = [31, 32, 33, 34];
    const { result, calls } = await invoke(
      ids.map((id) =>
        artifact(id, {
          name: "test-timings-fast",
          created_at: new Date(now - (60 - id) * 1000).toISOString(),
        }),
      ),
      Object.fromEntries(ids.map((id) => [id, run(id)])),
      { tier: "fast", testMode, scheduledRuns: ids.map((id) => run(id)) },
    );
    expect(JSON.parse(result.stdout)).toEqual({
      run_ids: expected,
      artifact_name: "test-timings-fast",
    });
    expect(calls.trim().split("\n")).toHaveLength(2);
    expect(calls).toContain(
      testMode === "full" ? "event=schedule" : "actions/runs/34",
    );
  },
);

it("selects fast history without reading the full-tier artifact", async () => {
  const { result, calls } = await invoke(
    [
      artifact(32, {
        created_at: new Date(now - 30_000).toISOString(),
      }),
      artifact(31, {
        name: "test-timings-fast",
        created_at: new Date(now - 90_000).toISOString(),
      }),
      artifact(30, {
        name: "test-timings-fast",
        created_at: new Date(now - 20_000).toISOString(),
        workflow_run: {
          ...artifact(30).workflow_run,
          head_branch: "feature",
        },
      }),
    ],
    {
      32: run(32, { event: "schedule" }),
      31: run(31, { event: "push" }),
    },
    { tier: "fast" },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["31"],
    artifact_name: "test-timings-fast",
  });
  expect(calls).toContain("name=test-timings-fast");
  expect(calls).not.toContain("name=test-timings-full");
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(1);
});

it("ignores pull-request fast history instead of borrowing another artifact", async () => {
  const { result, calls } = await invoke(
    [artifact(41, { name: "test-timings-fast" }), artifact(40)],
    {
      41: run(41, { event: "pull_request" }),
      40: run(40, { event: "workflow_dispatch" }),
    },
    { tier: "fast" },
  );

  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(calls).toContain("name=test-timings-fast");
  expect(calls).not.toContain("name=test-timings-full");
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(1);
});

it("leaves fast history empty when only full-tier history was published", async () => {
  const { result, output, calls } = await invoke(
    [artifact(70)],
    { 70: run(70, { event: "schedule" }) },
    { tier: "fast" },
  );

  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(output).toBe("run-ids=[]\nartifact-name=\n");
  expect(calls).toContain("name=test-timings-fast");
  expect(calls).not.toContain("name=test-timings-full");
  expect(calls).not.toMatch(/actions\/runs\//u);
});

it("does not query when the tier has no timing artifact", async () => {
  const { result, output, calls } = await invoke([artifact(71)], {
    71: run(71, { event: "schedule" }),
  });

  expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
  expect(output).toBe("run-ids=[]\nartifact-name=\n");
  expect(calls).toBe("");
});

it("selects full-tier history without using a newer fast artifact", async () => {
  const { result } = await invoke(
    [
      artifact(61, {
        name: "test-timings-fast",
        created_at: new Date(now - 10_000).toISOString(),
      }),
      artifact(60, {
        name: "test-timings-full",
        created_at: new Date(now - 80_000).toISOString(),
      }),
    ],
    {
      61: run(61, { event: "push" }),
      60: run(60, { event: "schedule" }),
    },
    { tier: "full" },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["60"],
    artifact_name: "test-timings-full",
  });
});

it.each(["52", "52/attempts/1/jobs"])(
  "keeps verified history and stops after rate limiting at %s",
  async (endpoint) => {
    const ids = [53, 52, 51, 50, 49, 48];
    const { result, calls } = await invoke(
      ids.map((id) => artifact(id)),
      {
        53: run(53),
        52: run(52, { conclusion: "failure", run_attempt: 1 }),
        51: run(51),
      },
      {
        tier: "full",
        limitedEndpoint: `repos/example/rea/actions/runs/${endpoint}`,
      },
    );
    expect(calls).toContain(`actions/runs/${endpoint}`);
    expect(calls).not.toContain("actions/runs/51");
    expect(calls).not.toContain("status=success");
    expect(JSON.parse(result.stdout)).toEqual({
      run_ids: ["53"],
      artifact_name: "test-timings-full",
    });
  },
);

it("uses the next valid timing run when one listed run disappears", async () => {
  const { result, calls } = await invoke(
    [
      artifact(81, { created_at: new Date(now - 30_000).toISOString() }),
      artifact(80),
      artifact(79),
    ],
    { 81: null, 80: run(80), 79: run(79) },
    { tier: "full" },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["80", "79"],
    artifact_name: "test-timings-full",
  });
  expect(calls).toContain("actions/runs/81");
  expect(calls).toContain("actions/runs/80");
  expect(calls).toContain("actions/runs/79");
});

it("finds an older successful timing artifact beyond five unsuccessful runs", async () => {
  const newest = [107, 106, 105, 104, 103];
  const { result, calls } = await invoke(
    [...newest, 102, 101, 100].map((id) =>
      artifact(id, {
        created_at: new Date(now - (108 - id) * 1000).toISOString(),
      }),
    ),
    Object.fromEntries(
      newest.map((id) => [id, run(id, { conclusion: "failure" })]),
    ),
    {
      tier: "full",
      successfulRuns: [
        run(999),
        run(102, { head_repository: { full_name: "fork/rea" } }),
        run(100),
        run(101),
      ],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["101", "100"],
    artifact_name: "test-timings-full",
  });
  expect(calls.match(/actions\/runs\//gu)).toHaveLength(5);
  expect(calls.match(/status=success/gu)).toHaveLength(1);
  expect(calls).toContain("branch=main");
});

it("recovers older timing history beyond the first successful run page", async () => {
  const failed = [107, 106, 105, 104, 103];
  const { result, calls } = await invoke(
    [...failed, 102].map((id) => artifact(id)),
    Object.fromEntries(
      failed.map((id) => [id, run(id, { conclusion: "failure" })]),
    ),
    {
      tier: "full",
      successfulRunPages: [
        Array.from({ length: 100 }, (_, index) => run(400 - index)),
        [run(102)],
      ],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["102"],
    artifact_name: "test-timings-full",
  });
  expect(calls).toContain("page=2");
  expect(calls).not.toContain("page=3");
});

it("keeps a directly verified run when the paginated lookup is unavailable", async () => {
  const ids = [107, 106, 105, 104, 103, 102];
  const { result, calls } = await invoke(
    ids.map((id) => artifact(id)),
    Object.fromEntries(
      ids.map((id) => [
        id,
        run(id, id === 107 ? {} : { conclusion: "failure" }),
      ]),
    ),
    { tier: "full", successfulRunPages: [null as unknown as unknown[]] },
  );

  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["107"],
    artifact_name: "test-timings-full",
  });
  expect(calls).toContain("status=success");
});

it.each([
  [1, 2],
  [100, 4],
])(
  "stops at the page bound with %i unmatched runs per page",
  async (pageSize, nextPage) => {
    const failed = [107, 106, 105, 104, 103];
    const { result, calls } = await invoke(
      [...failed, 102].map((id) => artifact(id)),
      Object.fromEntries(
        failed.map((id) => [id, run(id, { conclusion: "failure" })]),
      ),
      {
        tier: "full",
        successfulRunPages: Array.from({ length: 4 }, (_, page) =>
          Array.from({ length: pageSize }, (_, index) =>
            run(1000 + page * 100 + index),
          ),
        ),
      },
    );
    expect(JSON.parse(result.stdout)).toEqual(noHistorySelection);
    expect(calls).toContain(`page=${nextPage - 1}`);
    expect(calls).not.toContain(`page=${nextPage}`);
  },
);

it.each([
  ["the commit SHAs differ", headSha, "b".repeat(40)],
  ["both commit SHAs are omitted", undefined, undefined],
  ["both commit SHAs are malformed", "invalid-sha", "invalid-sha"],
])("skips newer timing history when %s", async (_, artifactSha, runSha) => {
  const unverifiedArtifact = artifact(51, {
    created_at: new Date(now - 30_000).toISOString(),
    workflow_run: { ...artifact(51).workflow_run, head_sha: artifactSha },
  });
  const unverifiedRun = run(51, { head_sha: runSha });
  const [fallback, empty] = await Promise.all([
    invoke(
      [unverifiedArtifact, artifact(50)],
      { 51: unverifiedRun, 50: run(50) },
      {
        tier: "full",
      },
    ),
    invoke([unverifiedArtifact], { 51: unverifiedRun }, { tier: "full" }),
  ]);

  expect(JSON.parse(fallback.result.stdout)).toEqual({
    run_ids: ["50"],
    artifact_name: "test-timings-full",
  });
  expect(fallback.output).toBe(
    'run-ids=["50"]\nartifact-name=test-timings-full\n',
  );
  expect(JSON.parse(empty.result.stdout)).toEqual(noHistorySelection);
  expect(empty.output).toBe("run-ids=[]\nartifact-name=\n");
});

it("reuses a same-repository timing artifact after a case-only name change", async () => {
  const { result } = await invoke(
    [artifact(11)],
    {
      11: run(11, { head_repository: { full_name: "Example/REA" } }),
    },
    { tier: "full" },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["11"],
    artifact_name: "test-timings-full",
  });
});

it("verifies a first-page fallback before requesting more timing artifacts", async () => {
  const ids = [107, 106, 105, 104, 103];
  const first = Array.from({ length: 100 }, (_, i) =>
    artifact(107 - i, { name: "test-timings-fast" }),
  );
  const { result, calls } = await invoke(
    [],
    Object.fromEntries(
      ids.map((id) => [id, run(id, { conclusion: "failure" })]),
    ),
    {
      tier: "fast",
      artifactPages: [first, "rate-limited"],
      successfulRuns: [run(102)],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["102"],
    artifact_name: "test-timings-fast",
  });
  expect(calls).not.toContain("page=2");
});

it("reuses verified run listings for later timing artifact pages", async () => {
  const name = "test-timings-fast";
  const first = Array.from({ length: 100 }, (_, index) =>
    artifact(107 - index, { name }),
  );
  const { result, calls } = await invoke(
    [],
    {},
    {
      tier: "fast",
      artifactPages: [first, [artifact(7, { name })]],
      successfulRuns: [run(7)],
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["7"],
    artifact_name: name,
  });
  const requests = calls.trim().split("\n");
  const successfulRunRequests = requests.filter((request) =>
    request.includes("status=success"),
  );
  const secondPage = requests.findIndex(
    (request) =>
      request.includes("actions/artifacts") && request.includes("page=2"),
  );
  expect(successfulRunRequests).toHaveLength(1);
  expect(requests.indexOf(successfulRunRequests[0]!)).toBeLessThan(secondPage);
});

it("keeps a direct attempt check available when timing artifact pages overlap", async () => {
  const first = [
    ...Array.from({ length: 96 }, (_, i) =>
      artifact(200 + i, { expired: true }),
    ),
    ...[54, 53, 52, 51].map((id) => artifact(id)),
  ];
  const { result, calls } = await invoke(
    [],
    {
      50: run(50, { conclusion: "cancelled", run_attempt: 2 }),
    },
    {
      tier: "full",
      artifactPages: [first, [artifact(51), artifact(50)]],
      attemptJobs: { "50/2": portableJobs(50, 2) },
    },
  );
  expect(JSON.parse(result.stdout)).toEqual({
    run_ids: ["50"],
    artifact_name: "test-timings-full",
  });
  expect(calls.match(/actions\/runs\/51\b/gu)).toHaveLength(1);
  expect(calls).toContain("actions/runs/50/attempts/2/jobs");
  expect(calls).not.toContain("status=success");
});
