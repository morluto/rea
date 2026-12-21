import { execFileSync } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  listAllCaches,
  retainCaches,
  selectNpmDownloadDuplicateDeletions,
  selectPrefixDeletions,
} from "../../../scripts/ci/cache-retention.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const cache = (
  id: number,
  key: string,
  created: string,
  accessed = created,
  size = 100,
  version = "a".repeat(64),
  ref = "refs/heads/main",
) => ({
  id,
  key,
  version,
  ref,
  created_at: created,
  last_accessed_at: accessed,
  size_in_bytes: size,
});

it("keeps restorable generations across cache versions on the same ref", () => {
  const prefix = "rea-static-v1-Linux-X64-";
  const olderVersion = "a".repeat(64);
  const newerVersion = "b".repeat(64);
  const entries = [olderVersion, newerVersion].flatMap((version, index) =>
    [1, 2, 3].map((hour) => {
      const id = index * 3 + hour;
      return cache(
        id,
        `${prefix}${id}`,
        `2026-10-20T0${id}:00:00Z`,
        undefined,
        100,
        version,
      );
    }),
  );
  expect(
    selectPrefixDeletions(entries, { prefix }).map((entry) => entry.id),
  ).toEqual([1, 4]);
});

describe("Turbo snapshot retention", () => {
  const prefix = "rea-static-v1-Linux-X64-";

  it("keeps the two newest snapshots and the saved key", () => {
    const keepKey = `${prefix}saved`;
    const deletions = selectPrefixDeletions(
      [
        cache(1, `${prefix}old`, "2026-10-20T01:00:00Z", undefined, 10),
        cache(2, `${prefix}older`, "2026-10-20T02:00:00Z", undefined, 20),
        cache(
          3,
          `${prefix}recent`,
          "2026-10-20T04:00:00.125+01:00",
          undefined,
          30,
        ),
        cache(4, keepKey, "2026-10-20T00:00:00Z", undefined, 40),
      ],
      { prefix, keepKey },
    );
    expect(deletions.map((entry) => entry.id)).toEqual([1]);
    expect(deletions.reduce((sum, entry) => sum + entry.size, 0)).toBe(10);
  });

  it("keeps restorable generations when another ref has newer snapshots", () => {
    const rows = [
      cache(1, prefix + "old-main", "2026-10-20T01:00:00Z"),
      cache(2, prefix + "main-a", "2026-10-20T02:00:00Z"),
      cache(3, prefix + "main-b", "2026-10-20T03:00:00Z"),
      cache(
        4,
        prefix + "old-feature",
        "2026-10-20T04:00:00Z",
        undefined,
        100,
        undefined,
        "refs/heads/feature",
      ),
      cache(
        5,
        prefix + "feature-a",
        "2026-10-20T05:00:00Z",
        undefined,
        100,
        undefined,
        "refs/heads/feature",
      ),
      cache(
        6,
        prefix + "feature-b",
        "2026-10-20T06:00:00Z",
        undefined,
        100,
        undefined,
        "refs/heads/feature",
      ),
    ];

    expect(
      selectPrefixDeletions(rows, { prefix }).map((entry) => entry.id),
    ).toEqual([1, 4]);
  });

  it("keeps an in-flight generation when the saved key is already newest", () => {
    const keepKey = `${prefix}newest`;
    const deletions = selectPrefixDeletions(
      [
        cache(1, `${prefix}a`, "2026-10-20T01:00:00Z"),
        cache(2, `${prefix}b`, "2026-10-20T02:00:00Z"),
        cache(3, `${prefix}c`, "2026-10-20T03:00:00Z"),
        cache(4, keepKey, "2026-10-20T04:00:00Z"),
      ],
      { prefix, keepKey },
    );
    expect(
      deletions.map((entry) => entry.id).sort((left, right) => left - right),
    ).toEqual([1, 2]);
  });

  it.each([
    "knip-meta-v1-Linux-",
    "knip-meta-v2-Linux-X64-",
    "knip-meta-v2-Linux-ARM64-",
  ])("keeps two generations of deep and Knip snapshots for %s", (knip) => {
    const deep = "rea-static-deep-v1-Linux-X64-";
    expect(
      selectPrefixDeletions(
        [
          cache(1, `${deep}old`, "2026-10-20T01:00:00Z"),
          cache(2, `${deep}mid`, "2026-10-20T02:00:00Z"),
          cache(3, `${deep}new`, "2026-10-20T03:00:00Z"),
        ],
        { prefix: deep, keepKey: `${deep}new` },
      ).map((entry) => entry.id),
    ).toEqual([1]);
    expect(
      selectPrefixDeletions(
        [
          cache(4, `${knip}old`, "2026-10-20T01:00:00Z"),
          cache(5, `${knip}mid`, "2026-10-20T02:00:00Z"),
          cache(6, `${knip}new`, "2026-10-20T03:00:00Z"),
        ],
        { prefix: knip, keepKey: `${knip}new` },
      ).map((entry) => entry.id),
    ).toEqual([4]);
  });

  it("retains the newest portable and Windows build snapshots without a caller keep key", () => {
    const portable = "rea-portable-build-v2-Linux-X64-";
    const windowsBuild = "rea-windows-build-v1-Windows-X64-";
    const deletions = selectPrefixDeletions(
      [
        cache(7, `${portable}one`, "2026-10-20T01:00:00Z"),
        cache(8, `${portable}two`, "2026-10-20T02:00:00Z"),
        cache(9, `${portable}three`, "2026-10-20T03:00:00Z"),
      ],
      { prefix: portable },
    );
    expect(deletions.map((entry) => entry.id)).toEqual([7]);
    expect(
      selectPrefixDeletions(
        [
          cache(10, `${windowsBuild}one`, "2026-10-20T01:00:00Z"),
          cache(11, `${windowsBuild}two`, "2026-10-20T02:00:00Z"),
          cache(12, `${windowsBuild}three`, "2026-10-20T03:00:00Z"),
        ],
        { prefix: windowsBuild },
      ).map((entry) => entry.id),
    ).toEqual([10]);
  });

  it("refuses prefixes and lists that can reach download caches", () => {
    expect(() =>
      selectPrefixDeletions([], { prefix: "npm-download-Linux-x64-" }),
    ).toThrow(/one Turbo family/u);
    expect(() =>
      selectPrefixDeletions([], { prefix: "rea-static-v1-" }),
    ).toThrow(/one Turbo family/u);
    expect(() =>
      selectPrefixDeletions([], { prefix: "knip-meta-v1-" }),
    ).toThrow(/one Turbo family/u);
    expect(() =>
      selectPrefixDeletions([], { prefix: "knip-meta-v2-Linux-" }),
    ).toThrow(/one Turbo family/u);
    expect(() =>
      selectPrefixDeletions(
        [cache(1, "npm-download-Linux-x64-abc", "2026-10-20T01:00:00Z")],
        {
          prefix,
          keepKey: `${prefix}saved`,
        },
      ),
    ).toThrow(/outside/u);
    expect(() =>
      selectPrefixDeletions([], {
        prefix,
        keepKey: "rea-static-v1-Windows-X64-other",
      }),
    ).toThrow(/keep key/u);
  });
});

describe("npm download duplicate retention", () => {
  const key = "npm-download-Linux-x64-lock";

  it("deletes only an older copy of the same key, version, and ref", () => {
    const deletions = selectNpmDownloadDuplicateDeletions([
      cache(1, key, "2026-10-20T01:00:00Z", "2026-10-20T02:00:00Z", 179),
      cache(2, key, "2026-10-20T01:05:00Z", "2026-10-20T03:00:00Z", 199),
      cache(
        3,
        "npm-download-Windows-x64-lock",
        "2026-10-20T01:00:00Z",
        undefined,
        186,
      ),
    ]);
    expect(deletions.map((entry) => entry.id)).toEqual([1]);
  });

  it("keeps records that share a key but differ by version or ref", () => {
    const version = "a".repeat(64);
    const otherVersion = "b".repeat(64);
    const deletions = selectNpmDownloadDuplicateDeletions([
      cache(
        1,
        key,
        "2026-10-20T01:00:00Z",
        "2026-10-20T04:00:00Z",
        199,
        version,
        "refs/heads/main",
      ),
      cache(
        2,
        key,
        "2026-10-20T01:00:00Z",
        "2026-10-20T03:00:00Z",
        188,
        otherVersion,
        "refs/heads/main",
      ),
      cache(
        3,
        key,
        "2026-10-20T01:00:00Z",
        "2026-10-20T02:00:00Z",
        180,
        version,
        "refs/heads/feature",
      ),
    ]);
    expect(deletions).toEqual([]);
  });

  it("refuses a download record without a version or ref", () => {
    const { version: _version, ...withoutVersion } = cache(
      1,
      key,
      "2026-10-20T01:00:00Z",
    );
    expect(() => selectNpmDownloadDuplicateDeletions([withoutVersion])).toThrow(
      /version/u,
    );
    const { ref: _ref, ...withoutRef } = cache(2, key, "2026-10-20T01:00:00Z");
    expect(() => selectNpmDownloadDuplicateDeletions([withoutRef])).toThrow(
      /ref/u,
    );
  });

  it("does not delete the only copy when pagination repeats its id", () => {
    const deletions = selectNpmDownloadDuplicateDeletions([
      cache(5, key, "2026-10-20T01:00:00Z", "2026-10-20T02:00:00Z", 179),
      cache(5, key, "2026-10-20T01:00:00Z", "2026-10-20T04:00:00Z", 179),
    ]);
    expect(deletions).toEqual([]);
  });

  it("aborts when the same id is listed with a different version", () => {
    expect(() =>
      selectNpmDownloadDuplicateDeletions([
        cache(5, key, "2026-10-20T01:00:00Z", undefined, 179, "a".repeat(64)),
        cache(5, key, "2026-10-20T01:00:00Z", undefined, 179, "b".repeat(64)),
      ]),
    ).toThrow(/inconsistent/u);
  });

  it("refuses a Turbo snapshot in the download list", () => {
    expect(() =>
      selectNpmDownloadDuplicateDeletions([
        cache(1, "rea-static-v1-Linux-X64-sha", "2026-10-20T01:00:00Z"),
      ]),
    ).toThrow(/non-download/u);
  });
});

describe("retention orchestration", () => {
  const repository = "morluto/rea";
  const prefix = "rea-static-v1-Linux-X64-";

  it.each([
    { reason: "short page", count: { total_count: 4 }, error: /incomplete/u },
    { reason: "missing total", count: {}, error: /invalid total_count/u },
    {
      reason: "invalid total",
      count: { total_count: 3.5 },
      error: /invalid total_count/u,
    },
  ])("blocks deletion for $reason", async ({ count, error }) => {
    const deleted: number[] = [];
    await expect(
      retainCaches({
        repository,
        families: [{ prefix }],
        request: async () => ({
          ...count,
          actions_caches: [1, 2, 3].map((id) =>
            cache(id, prefix + String(id), "2026-10-20T01:00:00Z"),
          ),
        }),
        deleteCache: async (id) => {
          deleted.push(id);
        },
      }),
    ).rejects.toThrow(error);
    expect(deleted).toEqual([]);
  });

  it.each([
    {
      reason: "missing total",
      page: {
        actions_caches: [cache(101, prefix + "101", "2026-10-20T01:00:00Z")],
      },
      error: /invalid total_count/u,
    },
    {
      reason: "changed total",
      page: {
        total_count: 102,
        actions_caches: [cache(101, prefix + "101", "2026-10-20T01:00:00Z")],
      },
      error: /changed during pagination/u,
    },
    {
      reason: "empty page before the total is reached",
      page: { total_count: 0, actions_caches: [] },
      error: /incomplete/u,
    },
  ])(
    "blocks deletion when a later page has a $reason",
    async ({ page, error }) => {
      let requests = 0;
      const deleted: number[] = [];
      await expect(
        retainCaches({
          repository,
          families: [{ prefix }],
          request: async () => {
            requests += 1;
            if (requests === 1)
              return {
                total_count: 101,
                actions_caches: Array.from({ length: 100 }, (_, index) =>
                  cache(
                    index + 1,
                    prefix + String(index + 1),
                    "2026-10-20T01:00:00Z",
                  ),
                ),
              };
            return page;
          },
          deleteCache: async (id) => {
            deleted.push(id);
          },
        }),
      ).rejects.toThrow(error);
      expect(requests).toBe(2);
      expect(deleted).toEqual([]);
    },
  );

  it("stops at a full page containing the entire cache inventory", async () => {
    const page = Array.from({ length: 100 }, (_, index) =>
      cache(index + 1, prefix + String(index + 1), "2026-10-20T01:00:00Z"),
    );
    let requests = 0;
    const listed = await listAllCaches(
      async () => {
        requests += 1;
        return requests === 1
          ? { total_count: 100, actions_caches: page }
          : { total_count: 0, actions_caches: [] };
      },
      repository,
      prefix,
    );
    expect(requests).toBe(1);
    expect(listed).toEqual(page);
  });

  it("refuses an oversized cache page without deleting beyond the page cap", async () => {
    const page = Array.from({ length: 1_001 }, (_, index) =>
      cache(index + 1, `${prefix}${index + 1}`, "2026-10-20T01:00:00Z"),
    );
    const deleted: number[] = [];
    await expect(
      retainCaches({
        repository,
        families: [{ prefix }],
        request: async () => ({
          total_count: page.length,
          actions_caches: page,
        }),
        deleteCache: async (id) => {
          deleted.push(id);
        },
      }),
    ).rejects.toThrow(/page exceeds the requested page size/u);
    expect(deleted).toEqual([]);
  });

  it("deletes nothing when a later list is incomplete", async () => {
    const deleted: number[] = [];
    const requests: string[] = [];
    const page = [
      cache(1, `${prefix}old`, "2026-10-20T01:00:00Z"),
      cache(2, `${prefix}mid`, "2026-10-20T02:00:00Z"),
      cache(3, `${prefix}new`, "2026-10-20T03:00:00Z"),
    ];
    await expect(
      retainCaches({
        repository,
        request: async (_method, endpoint) => {
          requests.push(
            new URL(endpoint, "https://example.test").searchParams.get("key") ??
              "",
          );
          if (endpoint.includes("npm-download-"))
            throw new Error("list failed after the first family");
          return { total_count: page.length, actions_caches: page };
        },
        deleteCache: async (id) => {
          deleted.push(id);
        },
        families: [{ prefix, keepKey: `${prefix}new` }],
        dedupeNpmDownloads: true,
      }),
    ).rejects.toThrow("list failed after the first family");
    expect(requests).toEqual([prefix, "npm-download-"]);
    expect(deleted).toEqual([]);
  });
});

describe("cache listing and retention", () => {
  const repository = "morluto/rea";
  const prefix = "rea-static-v1-Linux-X64-";

  it("can plan retention for exactly ten full pages without exceeding the cap", async () => {
    let requests = 0;
    const result = await retainCaches({
      repository,
      request: async () => {
        const offset = requests++ * 100;
        return {
          total_count: 1_000,
          actions_caches: Array.from({ length: 100 }, (_, i) =>
            cache(
              offset + i + 1,
              prefix + String(offset + i + 1),
              "2026-10-20T01:00:00Z",
            ),
          ),
        };
      },
      deleteCache: async () => {
        throw new Error("unexpected delete");
      },
      families: [{ prefix, keepKey: prefix + "1" }],
      dryRun: true,
    });
    expect(requests).toBe(10);
    expect(result.plan[0]?.deletions).toHaveLength(997);
  });

  it("deletes nothing when the cache listing reaches the page cap", async () => {
    const deleted: number[] = [];
    let requests = 0;
    const page = Array.from({ length: 100 }, (_, index) =>
      cache(index + 1, `${prefix}${String(index)}`, "2026-10-20T01:00:00Z"),
    );
    await expect(
      retainCaches({
        repository,
        request: async () => {
          requests += 1;
          return { total_count: 1_001, actions_caches: page };
        },
        deleteCache: async (id) => {
          deleted.push(id);
        },
        families: [{ prefix, keepKey: `${prefix}0` }],
      }),
    ).rejects.toThrow(/exceeded.*pages/u);
    expect(requests).toBe(10);
    expect(deleted).toEqual([]);
  });

  it("keeps page boundaries stable across a cache restore", async () => {
    const requests: string[] = [];
    const caches = await listAllCaches(
      async (_method, endpoint) => {
        requests.push(endpoint);
        const query = new URL(endpoint, "https://example.test").searchParams;
        const page = query.get("page");
        return {
          total_count: 101,
          actions_caches:
            page === "1"
              ? Array.from({ length: 100 }, (_, index) =>
                  cache(
                    index + 1,
                    `${prefix}${String(index)}`,
                    "2026-10-20T01:00:00Z",
                  ),
                )
              : query.get("sort") === "created_at" &&
                  query.get("direction") === "desc"
                ? [cache(101, `${prefix}last`, "2026-10-20T00:00:00Z")]
                : [cache(100, `${prefix}99`, "2026-10-20T01:00:00Z")],
        };
      },
      repository,
      prefix,
    );
    expect(caches).toHaveLength(101);
    expect(caches.at(-1)?.id).toBe(101);
    expect(requests).toHaveLength(2);
  });

  it("applies every family only after both lists succeed", async () => {
    const deleted: number[] = [];
    const keepKey = `${prefix}saved`;
    const portable = "rea-portable-build-v2-Linux-X64-";
    const result = await retainCaches({
      repository,
      request: async (_method, endpoint) => {
        const key = new URL(endpoint, "https://example.test").searchParams.get(
          "key",
        );
        if (key === prefix)
          return {
            total_count: 3,
            actions_caches: [
              cache(1, `${prefix}old`, "2026-10-20T01:00:00Z"),
              cache(2, `${prefix}mid`, "2026-10-20T02:00:00Z"),
              cache(3, keepKey, "2026-10-20T03:00:00Z"),
            ],
          };
        if (key === portable)
          return {
            total_count: 2,
            actions_caches: [
              cache(4, `${portable}old`, "2026-10-20T01:00:00Z"),
              cache(5, `${portable}new`, "2026-10-20T02:00:00Z"),
            ],
          };
        return {
          total_count: 2,
          actions_caches: [
            cache(
              6,
              "npm-download-Linux-x64-lock",
              "2026-10-20T01:00:00Z",
              "2026-10-20T01:00:00Z",
            ),
            cache(
              7,
              "npm-download-Linux-x64-lock",
              "2026-10-20T02:00:00Z",
              "2026-10-20T03:00:00Z",
            ),
          ],
        };
      },
      deleteCache: async (id) => {
        deleted.push(id);
      },
      families: [{ prefix, keepKey }, { prefix: portable }],
      dedupeNpmDownloads: true,
    });
    expect(deleted).toEqual([1, 6]);
    expect(result.plan[0]?.deletions.map((entry) => entry.id)).toEqual([1]);
    expect(result.plan[1]?.deletions).toEqual([]);
    expect(result.npmDeletions.map((entry) => entry.id)).toEqual([6]);
  });

  it("dry-run reports the same deletions without calling delete", async () => {
    const result = await retainCaches({
      repository,
      request: async () => ({
        total_count: 3,
        actions_caches: [
          cache(1, `${prefix}old`, "2026-10-20T01:00:00Z", undefined, 50),
          cache(2, `${prefix}mid`, "2026-10-20T02:00:00Z", undefined, 60),
          cache(3, `${prefix}new`, "2026-10-20T03:00:00Z", undefined, 70),
        ],
      }),
      deleteCache: async () => {
        throw new Error("dry-run must not delete");
      },
      families: [{ prefix, keepKey: `${prefix}new` }],
      dryRun: true,
    });
    expect(result.dryRun).toBe(true);
    expect(result.plan[0]?.deletions.map((entry) => entry.id)).toEqual([1]);
  });
});

describe("repeated cache ids", () => {
  const repository = "morluto/rea";
  const prefix = "rea-static-v1-Linux-X64-";

  it("treats one cache id on two pages as a single snapshot", () => {
    const keepKey = `${prefix}saved`;
    const deletions = selectPrefixDeletions(
      [
        cache(1, `${prefix}old`, "2026-10-20T01:00:00Z"),
        cache(2, `${prefix}mid`, "2026-10-20T02:00:00Z"),
        cache(3, keepKey, "2026-10-20T03:00:00Z", "2026-10-20T03:00:00Z"),
        cache(3, keepKey, "2026-10-20T03:00:00Z", "2026-10-20T04:00:00Z"),
      ],
      { prefix, keepKey },
    );
    expect(deletions.map((entry) => entry.id)).toEqual([1]);
  });

  it("does not delete when one cache id is listed with inconsistent fields", async () => {
    const deleted: number[] = [];
    const repeated = cache(3, `${prefix}new`, "2026-10-20T03:00:00Z");
    await expect(
      retainCaches({
        repository,
        request: async () => ({
          total_count: 3,
          actions_caches: [
            cache(1, `${prefix}old`, "2026-10-20T01:00:00Z"),
            cache(2, `${prefix}mid`, "2026-10-20T02:00:00Z"),
            repeated,
            { ...repeated, version: "b".repeat(64) },
          ],
        }),
        deleteCache: async (id) => {
          deleted.push(id);
        },
        families: [{ prefix, keepKey: `${prefix}new` }],
      }),
    ).rejects.toThrow(/inconsistent/u);
    expect(deleted).toEqual([]);
  });
});

it("runs retention from the command line without deleting on an unsafe prefix", async () => {
  const root = await createTestTempDirectory("rea-cache-retention-");
  const log = join(root, "gh.log");
  const gh = join(root, "gh");
  await writeFile(
    gh,
    `#!/bin/sh
printf '%s\\n' "$@" >> "${log}"
exit 1
`,
  );
  await chmod(gh, 0o755);
  expect(() =>
    execFileSync("node", ["scripts/ci/cache-retention.mjs"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
        CI_REPOSITORY: "morluto/rea",
        CACHE_PREFIX: "npm-download-Linux-x64-",
        CACHE_KEEP_KEY: "npm-download-Linux-x64-lock",
      },
      encoding: "utf8",
    }),
  ).toThrow(/one Turbo family/u);
  await expect(readFile(log, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  { created_at: "2026-02-30T00:00:00Z" },
  { created_at: 0 },
  { last_accessed_at: ["2026-04-01T00:00:00Z"] },
])(
  "does not delete any cache when its timestamps are malformed: %j",
  async (override) => {
    const prefix = "rea-static-v1-Linux-X64-";
    const deleted: number[] = [];
    await expect(
      retainCaches({
        repository: "example/fixture",
        families: [{ prefix }],
        request: async () => ({
          total_count: 3,
          actions_caches: [
            {
              ...cache(1, prefix + "old", "2026-01-01T00:00:00Z"),
              ...override,
            },
            cache(2, prefix + "middle", "2026-04-01T00:00:00Z"),
            cache(3, prefix + "new", "2026-04-02T00:00:00Z"),
          ],
        }),
        deleteCache: async (id: number) => {
          deleted.push(id);
        },
      }),
    ).rejects.toThrow("invalid timestamp");
    expect(deleted).toEqual([]);
  },
);

it.each([
  ["conflicting", "1", "3"],
  ["identical", "3", "3"],
] as const)(
  "rejects duplicate cache families with %s keep keys before reads or deletes",
  async (_label, first, second) => {
    const family = "rea-static-v1-Linux-X64-";
    const page = [1, 2, 3].map((id) =>
      cache(id, family + id, "2026-10-20T0" + id + ":00:00Z"),
    );
    const removed: number[] = [];
    let reads = 0;
    await expect(
      retainCaches({
        repository: "fixture/rea",
        families: [
          { prefix: family, keepKey: family + first },
          { prefix: family, keepKey: family + second },
        ],
        request: async () => {
          reads++;
          return { total_count: page.length, actions_caches: page };
        },
        deleteCache: async (id) => {
          removed.push(id);
        },
      }),
    ).rejects.toThrow("Duplicate cache retention prefix");
    expect(removed).toEqual([]);
    expect(reads).toBe(0);
  },
);

it.each([
  {
    inventory: "another Turbo family",
    second: "rea-portable-build-v2-Linux-X64-",
    dedupeNpmDownloads: false,
  },
  {
    inventory: "the npm download inventory",
    second: "npm-download-",
    dedupeNpmDownloads: true,
  },
])(
  "aborts all retention when one cache ID also appears in $inventory",
  async ({ second, dedupeNpmDownloads }) => {
    const first = "rea-static-v1-Linux-X64-";
    const firstFamily = { prefix: first, keepKey: first + "1" };
    const inventories = new Map([
      [first, [cache(1, first + "1", "2026-10-20T01:00:00Z")]],
      [
        second,
        [1, 2, 3].map((id) =>
          cache(
            id,
            dedupeNpmDownloads ? second + "Linux-x64-lock" : second + id,
            "2026-10-20T0" + id + ":00:00Z",
          ),
        ),
      ],
    ]);
    const deleted: number[] = [];
    await expect(
      retainCaches({
        repository: "owner/rea",
        families: dedupeNpmDownloads
          ? [firstFamily]
          : [firstFamily, { prefix: second }],
        dedupeNpmDownloads,
        request: async (_method, endpoint) => {
          const prefix = new URL(
            endpoint,
            "https://example.test",
          ).searchParams.get("key");
          const actions_caches = inventories.get(prefix ?? "");
          if (!actions_caches) throw new Error("Unexpected cache inventory");
          return { total_count: actions_caches.length, actions_caches };
        },
        deleteCache: async (id) => {
          deleted.push(id);
        },
      }),
    ).rejects.toThrow("multiple cache families");
    expect(deleted).toEqual([]);
  },
);

it("distinguishes a cache ID containing 404 from an HTTP 404 on deletion", async () => {
  const root = await createTestTempDirectory("rea-cache-delete-");
  const gh = join(root, "gh");
  const prefix = "rea-static-v1-Linux-X64-";
  const entries = [14041, 2, 3].map((id, index) =>
    cache(
      id,
      prefix + String(id),
      new Date(Date.UTC(2026, 9, 20, index)).toISOString(),
    ),
  );
  await writeFile(
    gh,
    `#!/bin/sh
if [ "$3" = "GET" ]; then
  echo '${JSON.stringify({ total_count: entries.length, actions_caches: entries })}'
  exit 0
fi
echo "$GH_FAILURE" >&2
exit 1
`,
  );
  await chmod(gh, 0o755);
  const invoke = (failure: string, dryRun?: string) =>
    execFileSync("node", ["scripts/ci/cache-retention.mjs"], {
      env: {
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
        CI_REPOSITORY: "owner/rea",
        CACHE_PREFIX: prefix,
        CACHE_KEEP_KEY: prefix + "3",
        CACHE_RETENTION_DRY_RUN: dryRun,
        GH_FAILURE: failure,
      },
      encoding: "utf8",
      stdio: "pipe",
    });
  for (const value of ["TRUE", "1", "true ", ""]) {
    expect(() => invoke("unexpected deletion", value)).toThrow(
      /CACHE_RETENTION_DRY_RUN/u,
    );
  }
  expect(JSON.parse(invoke("unexpected deletion", "true"))).toMatchObject({
    dryRun: true,
    families: [{ deleteCount: 1 }],
  });
  expect(() => invoke("gh: Forbidden (HTTP 403)", "false")).toThrow(
    /Forbidden/u,
  );
  expect(() => invoke("gh: Host not found")).toThrow(/Host not found/u);
  expect(JSON.parse(invoke("gh: Not Found (HTTP 404)"))).toMatchObject({
    families: [{ deleteCount: 1 }],
  });
});

it("protects a distinct fallback when duplicate saves occupy both newest slots", () => {
  const prefix = "rea-static-v1-Linux-X64-";
  const keepKey = prefix + "current";
  const entries = [
    cache(1, prefix + "obsolete", "2026-10-20T01:00:00Z"),
    cache(2, prefix + "previous", "2026-10-20T02:00:00Z"),
    cache(3, keepKey, "2026-10-20T03:00:00Z"),
    cache(4, keepKey, "2026-10-20T04:00:00Z"),
  ];
  for (const family of [{ prefix, keepKey }, { prefix }]) {
    expect(
      selectPrefixDeletions(entries, family).map((entry) => entry.id),
    ).toEqual([1]);
  }
});

it("still expires surplus copies when no distinct fallback exists", () => {
  const prefix = "rea-static-v1-Linux-X64-";
  const entries = [1, 2, 3, 4].map((id) =>
    cache(id, prefix + "current", `2026-10-20T0${String(id)}:00:00Z`),
  );
  expect(
    selectPrefixDeletions(entries, { prefix }).map((entry) => entry.id),
  ).toEqual([1, 2]);
});
