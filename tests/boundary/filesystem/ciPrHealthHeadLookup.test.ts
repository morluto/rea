import { writeFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

import { expect, it } from "vitest";

import { createGhPullRequestHeadLookup } from "../../../scripts/ci/github-api.mjs";
import { collectPrCiHealth } from "../../../scripts/ci/pr-ci-health.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const observedAt = Date.parse("2026-12-16T20:00:00Z");
const createdAt = "2026-12-16T19:00:00Z";
const sha = "a".repeat(40);
const otherSha = "b".repeat(40);
const repositoryId = 11;
const forkId = 73;
const refs = ["exact", "duplicate", "moved", "partial", "deleted-fork"];

function pull(number: number, ref: string, draft = false) {
  return {
    number,
    draft,
    created_at: createdAt,
    mergeable: true,
    head: { ref, sha, repo: { id: forkId } },
    base: { ref: "main", repo: { id: repositoryId } },
  };
}

function graphHead(number: number, ref: string) {
  return {
    number,
    state: "OPEN",
    isDraft: false,
    headRefName: ref,
    headRefOid: sha,
    headRepository: { databaseId: forkId },
    baseRefName: "main",
  };
}

function connection(nodes: readonly unknown[], hasNextPage = false) {
  return {
    totalCount: nodes.length + (hasNextPage ? 1 : 0),
    pageInfo: { hasNextPage },
    nodes,
  };
}

it("proves only exact unique open heads from complete per-ref results", async () => {
  const pulls = refs.map((ref, i) => pull(i + 1, ref));
  const runs = refs.map((ref, i) => ({
    id: i + 10,
    event: "pull_request",
    head_branch: ref,
    head_repository: { id: forkId },
    head_sha: sha,
    status: "completed",
    conclusion: "failure",
    created_at: createdAt,
    pull_requests: [],
  }));
  const fixture = {
    repository: "owner/rea",
    repositoryId,
    defaultBranch: "main",
    now: observedAt,
    apiRequest: async (_method: string, endpoint: string) => {
      if (endpoint.includes("/pulls?")) {
        if (!endpoint.endsWith("&page=1"))
          throw new Error("fixture page unavailable");
        return [
          ...pulls,
          ...Array.from({ length: 100 - pulls.length }, (_, i) =>
            pull(i + 100, "unrelated", true),
          ),
        ];
      }
      return { total_count: runs.length, workflow_runs: runs };
    },
  };
  const baseline = await collectPrCiHealth(fixture);
  expect(baseline.counts.unknown).toBe(5);

  const lookups: Array<readonly string[]> = [];
  const result = await collectPrCiHealth({
    ...fixture,
    apiHeadLookup: async (repository, batch) => {
      expect(repository).toBe("owner/rea");
      lookups.push(batch);
      return {
        data: {
          repository: {
            databaseId: repositoryId,
            head0: connection([
              graphHead(1, "exact"),
              { ...graphHead(90, "exact"), headRepository: { databaseId: 74 } },
            ]),
            head1: connection([
              graphHead(2, "duplicate"),
              { ...graphHead(91, "duplicate"), baseRefName: "other" },
            ]),
            head2: connection([
              { ...graphHead(3, "moved"), headRefOid: otherSha },
            ]),
            head3: connection([graphHead(4, "partial")], true),
            head4: connection([
              graphHead(5, "deleted-fork"),
              { ...graphHead(92, "deleted-fork"), headRepository: null },
            ]),
          },
        },
      };
    },
  });
  expect(lookups).toEqual([refs]);
  expect(result.scan).toMatchObject({
    status: "partial",
    pullRequestInventoryComplete: false,
    workflowRunInventoryComplete: true,
    apiRequests: baseline.scan.apiRequests + 1,
    errors: expect.arrayContaining(["pull_request_head_lookup_incomplete"]),
  });
  expect(result.pullRequests.map(({ ci }) => ci.category)).toEqual([
    "completed_failure",
    "unknown",
    "unknown",
    "unknown",
    "unknown",
  ]);
  expect(result.pullRequests[0]?.ci.runs).toMatchObject([
    { id: 10, identityBasis: "event_unique_head_ref_and_repository_id" },
  ]);
});

it("sends open head queries and ref variables through the GitHub client", async ({
  skip,
}) => {
  skip(process.platform === "win32", "the fake gh uses a POSIX shebang");
  const directory = await createTestTempDirectory("rea-ci-head-lookup-");
  await writeFile(
    join(directory, "gh"),
    "#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
    { mode: 0o700 },
  );
  const refs = ["fix/count+docs.v2", "release/2026-12"];
  const lookup = createGhPullRequestHeadLookup({
    env: { PATH: [directory, dirname(process.execPath)].join(delimiter) },
    now: () => observedAt,
  });
  const response = await lookup("owner/rea", refs, {
    requests: 0,
    startedAt: observedAt,
    limitMs: 10_000,
  });
  const args: unknown[] = Array.isArray(response) ? response : [];
  const [command, endpoint, queryFlag, query, ...variables] = args;
  expect([command, endpoint, queryFlag, ...variables]).toEqual([
    "api",
    "graphql",
    "-f",
    "-f",
    "owner=owner",
    "-f",
    "name=rea",
    "-f",
    "head0=fix/count+docs.v2",
    "-f",
    "head1=release/2026-12",
  ]);
  expect(query).toContain(
    "query=query($owner:String!, $name:String!, $head0:String!, $head1:String!)",
  );
  expect(query).toContain("repository(owner: $owner, name: $name)");
  for (const [index, ref] of refs.entries()) {
    expect(query).toContain(
      `head${index}: pullRequests(headRefName: $head${index}, states: [OPEN], first: 12)`,
    );
    expect(query).not.toContain(ref);
  }
  expect(query).toContain("pageInfo { hasNextPage }");
  expect(query).toContain("mergeable");
  expect(query).toContain("headRepository { databaseId }");
});

it("uses confirmed head mergeability without spending the detail budget on the same pulls", async () => {
  const candidates = Array.from({ length: 41 }, (_, i) => ({
    ...pull(i + 1, "topic-" + String(i + 1)),
    mergeable: i === 1 ? true : null,
  }));
  const details: string[] = [];
  const result = await collectPrCiHealth({
    repository: "owner/rea",
    repositoryId,
    defaultBranch: "main",
    now: observedAt,
    apiRequest: async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) {
        if (!endpoint.endsWith("&page=1"))
          throw new Error("fixture page unavailable");
        return [
          ...candidates,
          ...Array.from({ length: 59 }, (_, i) => pull(100 + i, "other", true)),
        ];
      }
      if (endpoint.includes("/runs?"))
        return {
          total_count: candidates.length,
          workflow_runs: candidates.map(({ number, head }) => ({
            event: "pull_request",
            id: number,
            run_attempt: 1,
            head_branch: head.ref,
            head_sha: sha,
            head_repository: { id: forkId },
            status: "completed",
            conclusion: "success",
            created_at: createdAt,
            pull_requests: [],
          })),
        };
      details.push(endpoint);
      const number = Number(endpoint.split("/").at(-1));
      return {
        ...pull(number, "topic-" + String(number)),
        mergeable: number !== 1 && number !== 41,
      };
    },
    apiHeadLookup: async (_repository, batch) => ({
      data: {
        repository: {
          databaseId: repositoryId,
          ...Object.fromEntries(
            batch.map((ref, index) => {
              const number = Number(ref.slice("topic-".length));
              const mergeable =
                number === 41
                  ? "UNKNOWN"
                  : number <= 3
                    ? "CONFLICTING"
                    : "MERGEABLE";
              return [
                "head" + String(index),
                connection([
                  {
                    ...graphHead(number, ref),
                    mergeable,
                    headRefOid: number === 3 ? otherSha : sha,
                  },
                ]),
              ];
            }),
          ),
        },
      },
    }),
  });
  expect(details).toEqual([
    "repos/owner/rea/pulls/3",
    "repos/owner/rea/pulls/41",
  ]);
  expect(result.pullRequests[1]?.ci.category).toBe("completed_success");
  expect(result.pullRequests[2]?.ci.category).toBe("unknown");
  expect(result.scan.pullRequestDetailsFetched).toBe(2);
  expect(result.counts.merge_conflict).toBe(2);
  expect(result.counts.completed_success).toBe(38);
});

it("finds conflicts beyond the REST detail cap with a complete PR inventory", async () => {
  const pulls = Array.from({ length: 45 }, (_, i) => ({
    ...pull(i + 1, "topic-" + String(i + 1)),
    mergeable: null,
  }));
  const otherBase = {
    ...pull(100, "topic-1"),
    base: { ref: "maintenance", repo: { id: repositoryId } },
  };
  const details: string[] = [];
  const batches: string[][] = [];
  const result = await collectPrCiHealth({
    repository: "owner/rea",
    repositoryId,
    defaultBranch: "main",
    now: observedAt,
    apiRequest: async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) return [...pulls, otherBase];
      if (endpoint.includes("/runs?"))
        return {
          total_count: 1,
          workflow_runs: [
            {
              id: 1,
              event: "pull_request",
              run_attempt: 1,
              head_branch: "topic-1",
              head_repository: { id: forkId },
              head_sha: sha,
              status: "completed",
              conclusion: "success",
              created_at: createdAt,
              pull_requests: [],
            },
          ],
        };
      details.push(endpoint);
      const number = Number(endpoint.split("/").at(-1));
      return pull(number, "topic-" + String(number));
    },
    apiHeadLookup: async (_repository, batch) => {
      batches.push([...batch]);
      return {
        data: {
          repository: {
            databaseId: repositoryId,
            ...Object.fromEntries(
              batch.map((ref, index) => {
                const number = Number(ref.slice("topic-".length));
                return [
                  "head" + String(index),
                  connection([
                    {
                      ...graphHead(number, ref),
                      headRefOid: number === 2 ? otherSha : sha,
                      mergeable: number === 45 ? "CONFLICTING" : "MERGEABLE",
                    },
                  ]),
                ];
              }),
            ),
          },
        },
      };
    },
  });
  expect(result.counts.merge_conflict).toBe(1);
  expect(result.pullRequests[44]?.ci.category).toBe("merge_conflict");
  expect(result.pullRequests[0]?.ci).toMatchObject({
    category: "unknown",
    reason: "workflow_run_identity_ambiguous",
    runs: [{ id: 1, identityBasis: "ambiguous_head_identity" }],
  });
  expect(batches.map((batch) => batch.length)).toEqual([16, 16, 13]);
  expect(details).toEqual(["repos/owner/rea/pulls/2"]);
});

it.each([true, false])(
  "checks pending REST mergeability against the exact head (moved=%s)",
  async (moved) => {
    const refsRead: string[][] = [];
    const result = await collectPrCiHealth({
      repository: "owner/rea",
      repositoryId,
      defaultBranch: "main",
      now: observedAt,
      apiRequest: async (_method, endpoint) => {
        if (endpoint.includes("/pulls?"))
          return ["first", "second", "known", "draft"].map((ref, i) => ({
            ...pull(i + 1, ref),
            mergeable: null,
          }));
        if (endpoint.includes("/runs?"))
          return { total_count: 0, workflow_runs: [] };
        const n = Number(endpoint.split("/").at(-1));
        return {
          ...pull(n, ["first", "second", "known", "draft"][n - 1]!, n === 4),
          mergeable: n === 3 ? true : null,
        };
      },
      apiHeadLookup: async (_repository, refs) => {
        refsRead.push([...refs]);
        return {
          data: {
            repository: {
              databaseId: repositoryId,
              head0: connection([
                {
                  ...graphHead(1, "first"),
                  headRefOid: moved ? otherSha : sha,
                  mergeable: "CONFLICTING",
                },
              ]),
              head1: connection([
                { ...graphHead(2, "second"), mergeable: "MERGEABLE" },
              ]),
            },
          },
        };
      },
    });
    expect(refsRead).toEqual([["first", "second"]]);
    expect(result.pullRequests.map(({ ci }) => ci.category)).toEqual([
      moved ? "unknown" : "merge_conflict",
      "missing",
      "missing",
      "unknown",
    ]);
    expect(
      result.scan.errors.includes("pull_request_mergeability_unknown"),
    ).toBe(moved);
  },
);

it("recovers conflicts beyond 40 details when the open PR listing is partial and runs are absent", async () => {
  const pulls = Array.from({ length: 100 }, (_, index) => ({
    ...pull(index + 1, "topic-" + String(index + 1), index >= 45),
    mergeable: null,
  }));
  const details: string[] = [];
  const batches: number[] = [];
  const report = await collectPrCiHealth({
    repository: "owner/rea",
    repositoryId,
    defaultBranch: "main",
    now: observedAt,
    apiRequest: async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) {
        if (!endpoint.endsWith("&page=1")) throw new Error("page unavailable");
        return pulls;
      }
      if (endpoint.includes("/runs?"))
        return { total_count: 0, workflow_runs: [] };
      details.push(endpoint);
      const n = Number(endpoint.split("/").at(-1));
      return pull(n, "topic-" + String(n));
    },
    apiHeadLookup: async (_repository, refs) => {
      batches.push(refs.length);
      return {
        data: {
          repository: {
            databaseId: repositoryId,
            ...Object.fromEntries(
              refs.map((ref, index) => {
                const n = Number(ref.slice(6));
                return [
                  "head" + String(index),
                  connection([
                    {
                      ...graphHead(n, ref),
                      mergeable: n === 45 ? "CONFLICTING" : "MERGEABLE",
                    },
                  ]),
                ];
              }),
            ),
          },
        },
      };
    },
  });
  expect(report.counts.merge_conflict).toBe(1);
  expect(report.scan.pullRequestInventoryComplete).toBe(false);
  expect(report.counts.missing).toBe(0);
  expect(batches).toEqual([16, 16, 13]);
  expect(details).toEqual([]);
});

it("prioritizes exact run proof within four head batches during a partial PR listing", async () => {
  const pulls = Array.from({ length: 100 }, (_, i) => ({
    ...pull(i + 1, "topic-" + String(i + 1), i >= 66),
    mergeable: null,
  }));
  const runs = [
    { id: 1001, ref: "topic-1", headSha: otherSha },
    { id: 1002, ref: "topic-66", headSha: sha },
  ].map(({ id, ref, headSha }) => ({
    id,
    event: "pull_request",
    head_branch: ref,
    head_repository: { id: forkId },
    head_sha: headSha,
    status: "completed",
    conclusion: "success",
    created_at: createdAt,
    pull_requests: [],
  }));
  const batches: string[][] = [];
  const details: number[] = [];
  const report = await collectPrCiHealth({
    repository: "owner/rea",
    repositoryId,
    defaultBranch: "main",
    now: observedAt,
    apiRequest: async (_method, endpoint) => {
      if (endpoint.includes("/pulls?")) {
        if (!endpoint.endsWith("&page=1")) throw new Error("page unavailable");
        return pulls;
      }
      if (endpoint.includes("/runs?"))
        return { total_count: runs.length, workflow_runs: runs };
      const number = Number(endpoint.split("/").at(-1));
      details.push(number);
      return pull(number, "topic-" + String(number));
    },
    apiHeadLookup: async (_repository, refs) => {
      batches.push([...refs]);
      return {
        data: {
          repository: {
            databaseId: repositoryId,
            ...Object.fromEntries(
              refs.map((ref, index) => [
                "head" + String(index),
                connection([
                  {
                    ...graphHead(Number(ref.slice("topic-".length)), ref),
                    mergeable: "MERGEABLE",
                  },
                ]),
              ]),
            ),
          },
        },
      };
    },
  });

  expect(batches.map((batch) => batch.length)).toEqual([16, 16, 16, 16]);
  expect(batches[0]?.[0]).toBe("topic-66");
  expect(details).toEqual([64, 65]);
  expect(report.scan.pullRequestInventoryComplete).toBe(false);
  expect(report.counts.missing).toBe(0);
  expect(
    report.pullRequests.find(({ number }) => number === 66)?.ci,
  ).toMatchObject({
    category: "completed_success",
    runs: [
      { id: 1002, identityBasis: "event_unique_head_ref_and_repository_id" },
    ],
  });
  expect(
    report.pullRequests.find(({ number }) => number === 1)?.ci,
  ).toMatchObject({
    category: "unknown",
    reason: "workflow_run_identity_ambiguous",
    runs: [{ id: 1001, identityBasis: "ambiguous_head_identity" }],
  });
});
