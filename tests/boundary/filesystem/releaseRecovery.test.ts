import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import {
  parseRecoveryJobs,
  selectRecoveryRelease,
  verifyRecoveryPackage,
} from "../../../scripts/ci/release-recovery.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const sourceSha = "a".repeat(40);
const job = (name: string, conclusion = "success") => ({
  run_id: 123,
  name,
  status: "completed",
  conclusion,
  steps: [],
});
const selection = () => ({
  runId: 123,
  repository: "fixture/rea",
  version: "6.5.0",
  tagSha: sourceSha,
  run: {
    id: 123,
    run_attempt: 1,
    path: ".github/workflows/release.yml",
    event: "pull_request",
    status: "completed",
    repository: { full_name: "fixture/rea" },
    head_repository: { full_name: "fixture/rea" },
  },
  release: {
    tag_name: "rea-agents-6.5.0",
    draft: false,
    published_at: "2026-10-14T12:32:45Z",
  },
  jobs: [
    job("Release reviewed main merge"),
    job("Qualify exact release revision / CI required"),
    {
      ...job("Publish to npm", "failure"),
      steps: [{ name: "Publish", conclusion: "success" }],
    },
  ],
});

it("recovers a failed post-publication run using its successful original qualification", () => {
  expect(selectRecoveryRelease(selection())).toEqual({
    version: "6.5.0",
    source_sha: sourceSha,
    run_id: 123,
    run_attempt: 1,
  });
});

it("recovers after qualification precedes tagging and requires the tag job to pass", () => {
  const input = selection();
  input.jobs[0] = job("Create qualified GitHub release");
  expect(selectRecoveryRelease(input)).toMatchObject({ source_sha: sourceSha });
  input.jobs[0] = job("Create qualified GitHub release", "failure");
  expect(() => selectRecoveryRelease(input)).toThrow(
    "did not pass Create qualified GitHub release",
  );
});

it("recovers npm publication before GitHub tagging from the original qualified workflow revision", () => {
  const existing = selection();
  const input = {
    runId: existing.runId,
    repository: existing.repository,
    version: existing.version,
    run: {
      ...existing.run,
      run_attempt: 2,
      referenced_workflows: [
        {
          path: `fixture/rea/.github/workflows/ci.yml@${sourceSha}`,
          sha: sourceSha,
        },
      ],
    },
    jobs: [
      { ...job("Authorize qualified npm publication"), run_attempt: 1 },
      ...existing.jobs.slice(1).map((entry) => ({ ...entry, run_attempt: 1 })),
      { ...job("Verify published npm package", "failure"), run_attempt: 2 },
    ],
  };
  expect(selectRecoveryRelease(input)).toMatchObject({
    source_sha: sourceSha,
    run_attempt: 2,
  });
  expect(
    selectRecoveryRelease({
      ...input,
      release: existing.release,
      tagSha: sourceSha,
    }),
  ).toMatchObject({
    source_sha: sourceSha,
  });
  expect(() =>
    selectRecoveryRelease({
      ...input,
      release: existing.release,
      tagSha: "b".repeat(40),
    }),
  ).toThrow("differs");
  input.jobs[0]!.conclusion = "failure";
  expect(() => selectRecoveryRelease(input)).toThrow(
    "Authorize qualified npm publication",
  );
});

it("requires qualification and authorization to precede the selected publication", () => {
  const { run, jobs, repository, version, runId } = selection();
  const recover = (
    qualification: number,
    authorization: number,
    publication: number,
  ) =>
    selectRecoveryRelease({
      runId,
      repository,
      version,
      run: {
        ...run,
        run_attempt: 3,
        referenced_workflows: [
          {
            path: `fixture/rea/.github/workflows/ci.yml@${sourceSha}`,
            sha: sourceSha,
          },
        ],
      },
      jobs: [
        {
          ...job("Qualify exact release revision / CI required"),
          run_attempt: qualification,
        },
        {
          ...job("Authorize qualified npm publication"),
          run_attempt: authorization,
        },
        { ...jobs[2]!, run_attempt: publication },
      ],
    });
  expect(recover(1, 2, 3)).toMatchObject({ source_sha: sourceSha });
  expect(recover(2, 2, 2)).toMatchObject({ source_sha: sourceSha });
  expect(() => recover(1, 3, 2)).toThrow("authorization");
  expect(() => recover(2, 1, 3)).toThrow("qualification");
});

it.each(["legacy publisher", "separate verification"])(
  "recovers a byte-verified existing version from %s when the npm write was skipped",
  (location) => {
    const input = selection();
    input.jobs[2]!.steps[0]!.conclusion = "skipped";
    const verified = {
      name: "Verify published npm bytes and dist-tag",
      conclusion: "success",
    };
    if (location === "legacy publisher") input.jobs[2]!.steps.push(verified);
    else
      input.jobs.push({
        ...job("Verify published npm package", "failure"),
        steps: [verified],
      });
    expect(selectRecoveryRelease(input)).toMatchObject({
      version: "6.5.0",
      run_id: 123,
    });
  },
);

it.each(["failure", "skipped", "cancelled"])(
  "refuses recovery when original qualification was %s",
  (conclusion) => {
    const input = selection();
    input.jobs[1]!.conclusion = conclusion;
    expect(() => selectRecoveryRelease(input)).toThrow("did not pass");
  },
);

it("refuses absent or ambiguous qualification and unsuccessful npm publication", () => {
  const missing = selection();
  missing.jobs.splice(1, 1);
  expect(() => selectRecoveryRelease(missing)).toThrow(
    "Expected one completed",
  );
  const duplicate = selection();
  duplicate.jobs.push(job("Qualify exact release revision / CI required"));
  expect(() => selectRecoveryRelease(duplicate)).toThrow(
    "Expected one completed",
  );
  const unpublished = selection();
  unpublished.jobs[2]!.steps[0]!.conclusion = "failure";
  expect(() => selectRecoveryRelease(unpublished)).toThrow(
    "publication did not succeed",
  );
});

it.each(["duplicate", "running"])(
  "refuses %s original npm verification jobs",
  (condition) => {
    const input = selection();
    const verification = {
      ...job("Verify published npm package"),
      steps: [
        {
          name: "Verify published npm bytes and dist-tag",
          conclusion: "success",
        },
      ],
    };
    input.jobs.push(verification);
    if (condition === "duplicate") input.jobs.push(verification);
    else verification.status = "in_progress";
    expect(() => selectRecoveryRelease(input)).toThrow(
      "Expected at most one completed",
    );
  },
);

it.each([
  {
    name: "a foreign run",
    change: (input: ReturnType<typeof selection>) => {
      input.run.head_repository.full_name = "outside/rea";
    },
    path: ["head_repository", "full_name"],
  },
  {
    name: "an unrelated workflow",
    change: (input: ReturnType<typeof selection>) => {
      input.run.path = ".github/workflows/ci.yml";
    },
    path: ["path"],
  },
  {
    name: "a draft release",
    change: (input: ReturnType<typeof selection>) => {
      input.release.draft = true;
    },
    path: ["draft"],
  },
  {
    name: "another release tag",
    change: (input: ReturnType<typeof selection>) => {
      input.release.tag_name = "rea-agents-6.6.0";
    },
    path: ["tag_name"],
  },
])("refuses $name", ({ change, path }) => {
  const input = selection();
  change(input);
  expect(() => selectRecoveryRelease(input)).toThrow(
    expect.objectContaining({
      issues: [expect.objectContaining({ code: "invalid_value", path })],
    }),
  );
});

it.each([1, 2])(
  "requires npm bytes to match the original v%d archive/source/run",
  async (schemaVersion) => {
    const directory = await createTestTempDirectory("rea-release-recovery-");
    const archive = "original qualified archive";
    await writeFile(join(directory, "package.tgz"), archive);
    await writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({
        schemaVersion,
        ...(schemaVersion === 2 ? { releaseTag: "latest" } : {}),
        sourceSha,
        runId: 123,
        runAttempt: 1,
        platform: "linux",
        architecture: "x64",
        packageVersion: "6.5.0",
        nodeVersion: process.version,
        sha256: createHash("sha256").update(archive).digest("hex"),
      }),
    );
    const input = {
      directory,
      sourceSha,
      runId: 123,
      runAttempt: 1,
      version: "6.5.0",
      integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
    };
    await expect(verifyRecoveryPackage(input)).resolves.toMatchObject({
      version: "6.5.0",
      sourceSha,
    });
    await expect(
      verifyRecoveryPackage({ ...input, integrity: "sha512-wrong" }),
    ).rejects.toThrow("npm integrity differs");
    await expect(
      verifyRecoveryPackage({ ...input, sourceSha: "b".repeat(40) }),
    ).rejects.toThrow("source SHA mismatch");
    await expect(
      verifyRecoveryPackage({ ...input, runId: 456 }),
    ).rejects.toThrow("workflow run ID mismatch");
  },
);

it("limits recovery to verification and dependent MCP publication from the released source", async () => {
  const step = z.object({
    uses: z.string().optional(),
    run: z.string().optional(),
    with: z.record(z.string(), z.unknown()).optional(),
  });
  const workflow = z
    .object({
      on: z.record(z.string(), z.unknown()),
      jobs: z.object({
        verify: z.object({
          if: z.string(),
          permissions: z.record(z.string(), z.string()),
          steps: z.array(step),
        }),
        "tag-release": z.object({
          needs: z.string(),
          if: z.string(),
          steps: z.array(step),
        }),
        "publish-mcp": z.object({
          needs: z.array(z.string()),
          if: z.string(),
          permissions: z.record(z.string(), z.string()),
          steps: z.array(step),
        }),
      }),
    })
    .parse(
      parse(await readFile(".github/workflows/release-recovery.yml", "utf8")),
    );
  expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
  expect(workflow.jobs.verify.if).toBe("github.ref == 'refs/heads/main'");
  expect(workflow.jobs.verify.permissions).toEqual({
    contents: "read",
    actions: "read",
    "pull-requests": "read",
  });
  const steps = workflow.jobs.verify.steps;
  for (const name of ["verified-release-package", "rea-test-runtime"])
    expect(
      steps.find((candidate) => candidate.with?.name === name)?.with,
    ).toMatchObject({
      "run-id": "${{ steps.release.outputs.run_id }}",
      "github-token": "${{ github.token }}",
    });
  const digest = steps.findIndex(
    (candidate) =>
      candidate.run === "node scripts/ci/release-recovery.mjs verify",
  );
  const canary = steps.findIndex((candidate) =>
    candidate.run?.includes("verify-published-package.mjs"),
  );
  const rehearsal = steps.findIndex((candidate) =>
    candidate.run?.includes("verify-release-artifact.mjs"),
  );
  expect(digest).toBeGreaterThanOrEqual(0);
  expect(rehearsal).toBeGreaterThan(digest);
  expect(canary).toBeGreaterThan(rehearsal);
  expect(steps[canary]?.run).toBe(
    'node scripts/verify-published-package.mjs "$RECOVERY_VERSION" --recovery',
  );
  const publisher = workflow.jobs["publish-mcp"];
  const tag = workflow.jobs["tag-release"];
  expect(tag.needs).toBe("verify");
  expect(tag.if).toContain("github_published == 'false'");
  const tagIndex = tag.steps.findIndex(({ uses }) =>
    uses?.startsWith("googleapis/release-please-action@"),
  );
  const notesIndex = tag.steps.findIndex(({ run }) =>
    run?.includes("release-notes.mjs publication"),
  );
  expect(notesIndex).toBeGreaterThanOrEqual(0);
  expect(tagIndex).toBeGreaterThan(notesIndex);
  expect(tag.steps[tagIndex]?.with?.["target-branch"]).toBe("main");
  expect(tag.steps[notesIndex]?.run).toContain("--target-branch main");
  expect(tag.steps[notesIndex]?.run).toContain(
    '--source "$RELEASE_SOURCE" --pr "$RELEASE_PR"',
  );
  expect(tag.steps.at(-1)?.run).toBe(
    "node scripts/ci/release-attempt.mjs verify-github",
  );
  expect(publisher.needs).toEqual(["verify", "tag-release"]);
  expect(publisher.if).toContain("needs.tag-release.result == 'success'");
  expect(
    publisher.steps.find(
      (candidate) => candidate.with?.path === ".cache/release-source",
    )?.with?.ref,
  ).toBe("${{ needs.verify.outputs.source_sha }}");
  expect(
    publisher.steps.find(
      (candidate) => candidate.uses === "./.github/actions/publish-mcp",
    )?.with,
  ).toEqual({ directory: ".cache/release-source" });
  for (const candidate of [...steps, ...publisher.steps]) {
    expect(candidate.run ?? "").not.toMatch(
      /npm publish|git tag|gh release create/u,
    );
    expect(candidate.uses ?? "").not.toContain("release-please");
  }
});

it("requires the requested release run and its own publication evidence", () => {
  const input = selection();
  expect(() => selectRecoveryRelease({ ...input, runId: 456 })).toThrow("id");
  expect(() =>
    selectRecoveryRelease({
      ...input,
      jobs: input.jobs.map((entry) =>
        entry.name === "Publish to npm" ? { ...entry, run_id: 456 } : entry,
      ),
    }),
  ).toThrow("run_id");
});

it("requires a complete set of distinct job IDs before choosing the newest qualification", () => {
  const first = { total_count: 2, jobs: [{ id: 1, name: "qualify" }] };
  const last = { total_count: 2, jobs: [{ id: 2, name: "qualify" }] };
  expect(parseRecoveryJobs([first, last])).toEqual([
    ...first.jobs,
    ...last.jobs,
  ]);
  for (const pages of [
    [first],
    [first, first],
    [first, { ...last, total_count: 3 }],
  ])
    expect(() => parseRecoveryJobs(pages)).toThrow("recovery job pages");
});
it("does not assign unversioned qualification evidence to a rerun", () => {
  const input = selection();
  input.run.run_attempt = 2;
  expect(() => selectRecoveryRelease(input)).toThrow("Missing job attempt");
});

it("does not use earlier verification to prove a later failed publish", () => {
  const input = selection();
  const jobs = input.jobs.map((entry) => ({ ...entry, run_attempt: 1 }));
  const publish = {
    ...job("Publish to npm", "failure"),
    run_attempt: 2,
    steps: [{ name: "Publish", conclusion: "failure" }],
  };
  const verification = {
    ...job("Verify published npm package"),
    run_attempt: 1,
    steps: [
      {
        name: "Verify published npm bytes and dist-tag",
        conclusion: "success",
      },
    ],
  };
  const recover = (attempt: number) =>
    selectRecoveryRelease({
      ...input,
      run: { ...input.run, run_attempt: 2 },
      jobs: [...jobs, publish, { ...verification, run_attempt: attempt }],
    });
  expect(() => recover(1)).toThrow("Original npm publication");
  expect(recover(2)).toMatchObject({ source_sha: sourceSha });
});

it("rejects coerced run and job attempts before trusting publication evidence", () => {
  const input = selection();
  for (const attempt of [true, [1], "1e0", "01", " 1 "]) {
    expect(() =>
      selectRecoveryRelease({
        ...input,
        run: { ...input.run, run_attempt: attempt },
      }),
    ).toThrow('"run_attempt"');
    expect(() =>
      selectRecoveryRelease({
        ...input,
        jobs: input.jobs.map((job) => ({ ...job, run_attempt: attempt })),
      }),
    ).toThrow('"run_attempt"');
  }
});
