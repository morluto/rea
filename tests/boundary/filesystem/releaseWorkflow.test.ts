import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  conditionValue,
  stepConditionValue,
} from "../../support/workflowSteps.js";

const execFileAsync = promisify(execFile);
const stepSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  uses: z.string().optional(),
  run: z.string().optional(),
  if: z.string().optional(),
  "continue-on-error": z.union([z.boolean(), z.string()]).optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string(), z.unknown()).optional(),
});
const jobSchema = z.object({
  "continue-on-error": z.union([z.boolean(), z.string()]).optional(),
  if: z.string().optional(),
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  outputs: z.record(z.string(), z.string()).optional(),
  permissions: z.record(z.string(), z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  steps: z.array(stepSchema),
});

async function readReleaseWorkflow() {
  return z
    .object({
      on: z.record(z.string(), z.unknown()),
      concurrency: z.object({ group: z.string() }),
      jobs: z.object({
        "release-proposal": jobSchema,
        "release-please": jobSchema,
        "merged-release": jobSchema,
        qualification: z.object({
          if: z.string(),
          needs: z.array(z.string()),
          uses: z.string(),
          secrets: z.record(z.string(), z.string()),
          with: z.record(z.string(), z.union([z.string(), z.boolean()])),
        }),
        "authorize-npm": jobSchema,
        "tag-release": jobSchema,
        publish: jobSchema,
        "verify-npm": jobSchema,
        rehearsal: jobSchema.extend({
          permissions: z.record(z.string(), z.string()),
        }),
        "publish-mcp": jobSchema,
      }),
    })
    .parse(
      parse(
        await readFile(
          new URL("../../../.github/workflows/release.yml", import.meta.url),
          "utf8",
        ),
      ),
    );
}

const releaseStepCommand = (
  workflow: Awaited<ReturnType<typeof readReleaseWorkflow>>,
  name: string,
): string =>
  z
    .string()
    .parse(
      workflow.jobs["release-please"].steps.find((step) => step.name === name)
        ?.run,
    );

function stepEnvironment(
  step: z.infer<typeof stepSchema>,
  context: Record<string, unknown>,
) {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, raw] of Object.entries(step.env ?? {})) {
    const value = z.string().parse(raw);
    env[key] = value.startsWith("${{")
      ? z.string().parse(conditionValue(value, context))
      : value;
  }
  return env;
}

it("validates the proposed PR head before generating and checking release docs", async () => {
  const steps = (await readReleaseWorkflow()).jobs["release-please"].steps;
  const named = (name: string) => {
    const step = steps.find((entry) => entry.name === name);
    if (!step) throw new Error(`Missing release step: ${name}`);
    return step;
  };
  const source = named(
    "Validate checkpoint version and ancestry before release creation",
  );
  const proposal = steps.find((step) => step.id === "proposal");
  if (!proposal) throw new Error("Missing release proposal");
  const checkout = named("Check out release pull request");
  const candidate = named(
    "Validate prepared release version and migration notes",
  );
  const generate = named("Regenerate release documentation");
  const check = named("Validate generated release documentation");
  const preparation = [
    checkout,
    named("Set up Node.js for generated documentation"),
    named("Install dependencies"),
    candidate,
    generate,
    check,
  ];
  const sequence = [source, proposal, ...preparation];
  expect(steps.filter((step) => sequence.includes(step))).toEqual(sequence);
  expect(source.run).toContain("--source-sha");
  expect(candidate.run).toContain("--stage candidate");
  if (process.platform !== "win32") {
    const mock = `
      PATH=/dev/null
      npm() { printf '%s\\0' npm "$@"; return "$fixture_docs_exit"; }
      git() { printf '%s\\0' git "$@"; return "$fixture_diff_exit"; }
    `;
    const run = (docsExit: string, diffExit: string) =>
      execFileAsync(
        "bash",
        ["-e", "-o", "pipefail", "-c", mock + z.string().parse(check.run)],
        {
          env: { fixture_docs_exit: docsExit, fixture_diff_exit: diffExit },
        },
      );
    const docsCall = "npm\0run\0docs:check\0";
    const calls = docsCall + "git\0diff\0--exit-code\0";
    await expect(run("0", "0")).resolves.toMatchObject({ stdout: calls });
    await expect(run("17", "0")).rejects.toMatchObject({
      code: 17,
      stdout: docsCall,
    });
    await expect(run("0", "1")).rejects.toMatchObject({
      code: 1,
      stdout: calls,
    });
  }
  for (const step of [
    named("Check out release controller and Git history"),
    checkout,
  ])
    expect(step.with?.["fetch-depth"]).toBe(0);

  const headBranchName = "bot/release-candidate";
  const pr = JSON.stringify({ headBranchName });
  expect(checkout.uses).toMatch(/^actions\/checkout@/u);
  const ref = z.string().parse(checkout.with?.ref);
  expect(ref).toMatch(/^\$\{\{.*\}\}$/su);
  expect(
    conditionValue(ref, {
      fromJSON: JSON.parse,
      github: { sha: "1".repeat(40) },
      steps: { proposal: { outputs: { pr } } },
    }),
  ).toBe(headBranchName);

  for (const step of sequence)
    expect(step["continue-on-error"] ?? false, step.name).toBe(false);

  for (const [phase, created, success] of [
    ["prepare", "true", true],
    ["prepare", "false", true],
    ["publish", "", true],
    ["publish", "true", true],
    ["prepare", "true", false],
  ] as const) {
    const context = {
      inputs: { phase },
      always: () => true,
      success: () => success,
    };
    const proposing = success && phase === "prepare";
    expect(stepConditionValue(source.if ?? "true", context)).toBe(success);
    expect(stepConditionValue(proposal.if ?? "true", context)).toBe(proposing);
    const outputs = { prs_created: created, pr: created === "true" ? pr : "" };
    const result = { ...context, steps: { proposal: { outputs } } };
    for (const step of preparation) {
      expect(
        stepConditionValue(step.if ?? "true", result),
        `${step.name}: ${phase}, prs_created=${created}, success=${success}`,
      ).toBe(proposing && created === "true");
    }
  }
});

async function releaseNodeArgs(
  step: z.infer<typeof stepSchema>,
  env: NodeJS.ProcessEnv,
) {
  const mock = `
    PATH=/dev/null
    exec 3>&1 >/dev/null
    node() { printf '%s\\0' "$@" >&3; return "$fixture_exit"; }
  `;
  const command = z.string().parse(step.run);
  const run = (exit: number) =>
    execFileAsync("bash", ["-e", "-o", "pipefail", "-c", mock + command], {
      env: { ...env, fixture_exit: String(exit) },
    });
  const { stdout } = await run(0);
  await expect(run(17), step.name).rejects.toMatchObject({ code: 17, stdout });
  return stdout.split("\0").slice(0, -1);
}

async function expectProposal(
  step: z.infer<typeof stepSchema> | undefined,
  branch: string,
) {
  if (!step) throw new Error("Missing release proposal step");
  expect(step["continue-on-error"] ?? false).toBe(false);
  const push = branch === "main";
  const sha = "1".repeat(40);
  const source = push ? sha : "2".repeat(40);
  const environment = (token: string) =>
    stepEnvironment(step, {
      github: { sha },
      inputs: push ? {} : { phase: "prepare", release_branch: branch },
      steps: push ? {} : { branch: { outputs: { sha: source } } },
      secrets: {
        RELEASE_PLEASE_TOKEN: token,
        GITHUB_TOKEN: "fixture-built-in",
      },
    });
  const env = environment("");
  expect(env.GH_TOKEN).toBe("fixture-built-in");
  expect(environment("fixture-custom").GH_TOKEN).toBe("fixture-custom");
  expect(env.SOURCE_SHA).toBe(source);
  if (process.platform === "win32") return;
  const [script, ...args] = await releaseNodeArgs(step, {
    GITHUB_SHA: sha,
    ...env,
  });
  expect(script).toBe("scripts/release-proposal.mjs");
  const { values } = parseArgs({
    args,
    options: {
      "target-branch": { type: "string" },
      "source-sha": { type: "string" },
    },
  });
  expect(values).toEqual({
    "target-branch": branch,
    "source-sha": source,
  });
}

it("keeps main pushes proposal-only and gates merged-release automation", async () => {
  const workflow = await readReleaseWorkflow();
  expect(workflow.on.push).toEqual({ branches: ["main"] });
  expect(workflow.on.pull_request).toMatchObject({
    types: ["closed"],
    branches: ["main"],
  });
  const proposal = workflow.jobs["release-proposal"];
  expect(proposal.if).toBe(
    "github.event_name == 'push' && github.repository == 'morluto/rea'",
  );
  const controller = proposal.steps.find((step) =>
    step.run?.includes("scripts/release-proposal.mjs"),
  );
  const editorialIndex = proposal.steps.indexOf(editorialStep(proposal));
  for (const [index, step] of proposal.steps.entries()) {
    if (JSON.stringify(step).includes("steps.editorial.outputs.frozen"))
      expect(editorialIndex, step.name ?? step.uses ?? step.id).toBeLessThan(
        index,
      );
  }
  await expectProposal(controller, "main");
  expect(controller?.if).toBe("steps.editorial.outputs.frozen != 'true'");
  expect(
    proposal.steps.some((step) =>
      step.uses?.startsWith("googleapis/release-please-action@"),
    ),
  ).toBe(false);
  expect(
    proposal.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
      ?.with,
  ).toMatchObject({
    "fetch-depth": 0,
    "persist-credentials": false,
  });
  expect(workflow.concurrency.group).toBe(
    "release-${{ inputs.release_branch || github.event.pull_request.merge_commit_sha || github.ref_name }}",
  );
});

function editorialStep(proposal: z.infer<typeof jobSchema>) {
  const step = proposal.steps.find((step) => step.id === "editorial");
  if (!step) throw new Error("Missing editorial step in release-proposal");
  return step;
}

const finalizedRelease = {
  number: 1399,
  headRefName: "release-please--branches--main--components--rea-agents",
  headRepository: { nameWithOwner: "fixture/rea" },
};

it("gates release validation and manual dispatch by event", async () => {
  const { jobs } = await readReleaseWorkflow();
  const entries = ["merged-release", "release-please"] as const;
  const repository = finalizedRelease.headRepository.nameWithOwner;
  const release = finalizedRelease.headRefName;
  for (const [event_name, merged, full_name, ref, expected] of [
    ["push", false, "", "", []],
    ["workflow_dispatch", false, "", "", ["release-please"]],
    ["pull_request", true, repository, release, ["merged-release"]],
    ["pull_request", false, repository, release, []],
    ["pull_request", true, "fork/rea", release, []],
    ["pull_request", true, repository, "topic", []],
    [
      "pull_request",
      true,
      repository,
      "release-please--branches--mainline--topic",
      [],
    ],
    ["pull_request", true, repository, `topic/${release}`, []],
    ["pull_request_target", true, repository, release, []],
  ] as const) {
    const pull_request = { merged, head: { repo: { full_name }, ref } };
    const selected = entries.filter((id) =>
      conditionValue(jobs[id].if, {
        github: { event_name, repository, event: { pull_request } },
        startsWith: (value: string, prefix: string) =>
          value.toLowerCase().startsWith(prefix.toLowerCase()),
      }),
    );
    expect(
      selected,
      `${event_name} ${full_name}:${ref} merged=${merged}`,
    ).toEqual(expected);
  }
});

function editorialPage(nodes: unknown[], hasNextPage = false) {
  return {
    data: {
      repository: {
        nameWithOwner: "fixture/rea",
        pullRequests: {
          nodes,
          pageInfo: { hasNextPage, endCursor: hasNextPage ? "next" : null },
        },
      },
    },
  };
}

it.each([
  {
    name: "finalized release",
    pages: [editorialPage([finalizedRelease])],
    frozen: true,
  },
  { name: "no finalized PR", pages: [editorialPage([])], frozen: false },
  {
    name: "fork and unrelated head branch",
    pages: [
      editorialPage([
        { ...finalizedRelease, headRepository: { nameWithOwner: "fork/rea" } },
        {
          ...finalizedRelease,
          headRefName: "release-please--branches--other--component",
        },
        { ...finalizedRelease, headRepository: null },
      ]),
    ],
    frozen: false,
  },
  {
    name: "finalized release on a later page",
    pages: [editorialPage([], true), editorialPage([finalizedRelease])],
    frozen: true,
  },
])("preserves the proposal freeze for $name", async ({ pages, frozen }) => {
  const step = editorialStep(
    (await readReleaseWorkflow()).jobs["release-proposal"],
  );
  const directory = await createTestTempDirectory("rea-release-editorial-");
  const output = join(directory, "output");
  const summary = join(directory, "summary");
  const args = join(directory, "args");
  await writeFile(output, "");
  await writeFile(summary, "");
  await writeFile(join(directory, "pages"), JSON.stringify(pages));
  await writeFile(
    join(directory, "gh"),
    '#!/bin/sh\nprintf "%s\n" "$@" > "$GH_ARGS"\ncat "$GH_PAGES"\n',
    { mode: 0o755 },
  );
  await execFileAsync(
    "bash",
    ["-e", "-o", "pipefail", "-c", z.string().parse(step.run)],
    {
      env: {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
        GH_REPO: "fixture/rea",
        GH_ARGS: args,
        GH_PAGES: join(directory, "pages"),
        GITHUB_OUTPUT: output,
        GITHUB_STEP_SUMMARY: summary,
      },
    },
  );
  const request = await readFile(args, "utf8");
  expect(request).toContain("api\ngraphql\n--paginate\n--slurp");
  expect(request).toContain("owner=fixture");
  expect(request).toContain("name=rea");
  expect(request).toContain(
    'states:OPEN,baseRefName:"main",labels:["rea:release-notes-finalized"]',
  );
  expect(request).toContain("after:$endCursor");
  expect(await readFile(output, "utf8")).toBe(frozen ? "frozen=true\n" : "");
  expect(await readFile(summary, "utf8")).toBe(
    frozen
      ? "Finalized release notes on PR 1399; automatic proposal refresh is paused.\n"
      : "",
  );
});

it.each([
  { name: "transport quota failure", pages: [], status: 1 },
  {
    name: "partial GraphQL error",
    pages: [{ ...editorialPage([]), errors: [{ message: "quota exceeded" }] }],
    status: 0,
  },
  {
    name: "unavailable repository",
    pages: [{ data: { repository: null } }],
    status: 0,
  },
  {
    name: "missing nodes",
    pages: [
      {
        data: {
          repository: { nameWithOwner: "fixture/rea", pullRequests: {} },
        },
      },
    ],
    status: 0,
  },
  {
    name: "malformed PR",
    pages: [editorialPage([{ ...finalizedRelease, headRefName: null }])],
    status: 0,
  },
  {
    name: "missing head repository identity",
    pages: [
      editorialPage([
        {
          number: finalizedRelease.number,
          headRefName: finalizedRelease.headRefName,
        },
      ]),
    ],
    status: 0,
  },
  {
    name: "incomplete pagination",
    pages: [editorialPage([], true)],
    status: 0,
  },
  { name: "empty response", pages: [], status: 0 },
])("fails closed before release-please on $name", async ({ pages, status }) => {
  const step = editorialStep(
    (await readReleaseWorkflow()).jobs["release-proposal"],
  );
  const directory = await createTestTempDirectory(
    "rea-release-editorial-error-",
  );
  const output = join(directory, "output");
  await writeFile(output, "");
  await writeFile(join(directory, "pages"), JSON.stringify(pages));
  await writeFile(
    join(directory, "gh"),
    `#!/bin/sh\ncat "$GH_PAGES"\nexit ${status}\n`,
    { mode: 0o755 },
  );
  await expect(
    execFileAsync(
      "bash",
      [
        "-e",
        "-o",
        "pipefail",
        "-c",
        `${z.string().parse(step.run)}\nprintf 'action-ran\n' >> "$GITHUB_OUTPUT"`,
      ],
      {
        env: {
          ...process.env,
          PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
          GH_REPO: "fixture/rea",
          GH_PAGES: join(directory, "pages"),
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: join(directory, "summary"),
        },
      },
    ),
  ).rejects.toMatchObject({ code: expect.any(Number) });
  expect(await readFile(output, "utf8")).toBe("");
});

it("validates the reviewed merge before creating its release", async () => {
  const workflow = await readReleaseWorkflow();
  const job = workflow.jobs["merged-release"];
  expect(job["continue-on-error"] ?? false).toBe(false);
  const { steps } = job;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  expect(checkout?.with).toMatchObject({
    ref: "${{ github.event.pull_request.merge_commit_sha }}",
    "fetch-depth": 0,
  });
  const checkpoint = steps.find((step) =>
    step.run?.includes("verify-release-checkpoint.mjs"),
  );
  expect(checkpoint?.env?.SOURCE_SHA).toBe(checkout?.with?.ref);
  expect(checkpoint?.["continue-on-error"] ?? false).toBe(false);
  expect(stepConditionValue(checkpoint?.if ?? "true", {})).toBe(true);
});

it("keeps frozen candidate preparation and publication explicit", async () => {
  const workflow = await readReleaseWorkflow();
  expect(workflow.on.workflow_dispatch).toMatchObject({
    inputs: {
      release_branch: { required: true, type: "string" },
      phase: {
        required: true,
        type: "choice",
        default: "prepare",
        options: ["prepare", "publish"],
      },
    },
  });
  const steps = workflow.jobs["release-please"].steps;
  const proposal = steps.find((step) => step.id === "proposal");
  await expectProposal(proposal, "release/5.0.0");
});

it.skipIf(process.platform === "win32").each([
  { phase: "prepare", customToken: "", moved: true },
  { phase: "prepare", customToken: "fixture-custom-token", moved: false },
  { phase: "publish", customToken: "", moved: false },
  { phase: "publish", customToken: "fixture-custom-token", moved: false },
  { phase: "publish", customToken: "", moved: true },
])(
  "checks the $phase dispatch against the branch tip (moved=$moved, token='$customToken')",
  async ({ phase, customToken, moved }) => {
    const dispatchSha = "1".repeat(40);
    const tip = moved ? "2".repeat(40) : dispatchSha;
    const steps = (await readReleaseWorkflow()).jobs["release-please"].steps;
    const names = [
      "Validate release selection",
      "Resolve release branch tip",
      "Require the publish dispatch to match the branch tip",
    ];
    const preflight = steps.filter((step) => names.includes(step.name ?? ""));
    expect(preflight.map((step) => step.name)).toEqual(names);
    const [, resolver, compare] = preflight;
    const directory = await createTestTempDirectory("rea-release-dispatch-");
    const output = join(directory, "github-output");
    const branch = "release/5.0.0";
    await writeFile(
      join(directory, "gh"),
      `#!/bin/sh
[ "$1" = api ] && [ -n "$GH_TOKEN" ] || exit 1
printf '%s\\n' "$@" > gh-args
printf '%s\\n' '${tip}'
`,
      { mode: 0o755 },
    );
    const resolved: Record<string, { outputs: { sha: string } }> = {};
    const context = {
      inputs: { phase, release_branch: branch },
      github: { sha: dispatchSha, token: "fixture-built-in-token" },
      steps: resolved,
    };
    for (const step of preflight) {
      const enabled = stepConditionValue(step.if ?? "true", context);
      expect(enabled, step.name).toBe(step !== compare || phase === "publish");
      if (!enabled) continue;
      expect(step["continue-on-error"] ?? false).toBe(false);
      const env: NodeJS.ProcessEnv = {
        HOME: directory,
        PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
        RELEASE_PLEASE_TOKEN: customToken,
        GITHUB_REF:
          phase === "prepare" ? "refs/heads/main" : `refs/heads/${branch}`,
        GITHUB_REPOSITORY: "fixture/rea",
        GITHUB_SHA: dispatchSha,
        GITHUB_OUTPUT: output,
        ...stepEnvironment(step, context),
      };
      const result = execFileAsync(
        "bash",
        ["-e", "-o", "pipefail", "-c", z.string().parse(step.run)],
        { cwd: directory, env },
      );
      if (step === compare && moved) {
        await expect(result).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(
            "refusing to create a release for a moved source",
          ),
        });
      } else {
        await expect(result).resolves.toMatchObject({ stderr: "" });
      }
      if (step === resolver) {
        const args = await readFile(join(directory, "gh-args"), "utf8");
        expect(args.split("\n")).toContain(
          `repos/fixture/rea/git/ref/heads/${branch}`,
        );
        const emitted = await readFile(output, "utf8");
        const sha = z.string().parse(/^sha=(.+)\n$/u.exec(emitted)?.[1]);
        expect(sha).toBe(tip);
        resolved[z.string().parse(step.id)] = { outputs: { sha } };
      }
    }
  },
);

it("binds npm and MCP publication to the same immutable release SHA", async () => {
  const workflow = await readReleaseWorkflow();
  const {
    qualification,
    rehearsal,
    publish,
    "tag-release": tag,
  } = workflow.jobs;
  const source = "${{ github.sha }}";
  expect(qualification.needs.toSorted()).toEqual([
    "merged-release",
    "release-please",
  ]);
  expect(qualification.uses).toBe("./.github/workflows/ci.yml");
  expect(qualification.secrets).toEqual({
    TURBO_TOKEN: "${{ secrets.TURBO_TOKEN }}",
  });
  expect(qualification.with).toEqual({
    source_sha: source,
    remote_cache_write: true,
  });
  expect(rehearsal.needs).toBe("qualification");
  expect(rehearsal.steps[0]?.with?.ref).toBe(source);

  const releaseActions = Object.entries(workflow.jobs).flatMap(([id, job]) =>
    "steps" in job
      ? job.steps
          .filter((step) =>
            step.uses?.startsWith("googleapis/release-please-action@"),
          )
          .map((step) => ({ id, step }))
      : [],
  );
  expect(releaseActions).toEqual([
    {
      id: "tag-release",
      step: expect.objectContaining({
        if: "steps.github.outputs.published == 'false'",
        with: {
          token: "${{ secrets.RELEASE_PLEASE_TOKEN || secrets.GITHUB_TOKEN }}",
          "target-branch": "${{ inputs.release_branch || 'main' }}",
          "skip-github-release": false,
          "skip-github-pull-request": true,
        },
      }),
    },
  ]);
  const authorization = workflow.jobs["authorize-npm"];
  expect(authorization.needs).toContain("qualification");
  expect(authorization.needs).toContain("rehearsal");
  expect(authorization.steps.at(-1)).toMatchObject({
    run: "node scripts/ci/release-attempt.mjs publish",
    env: { RELEASE_BRANCH: "${{ inputs.release_branch }}" },
  });
  const notesIndex = tag.steps.findIndex((step) =>
    step.run?.includes("release-notes.mjs"),
  );
  const tagIndex = tag.steps.findIndex((step) => step.id === "release");
  const inspectIndex = tag.steps.findIndex((step) =>
    step.run?.includes("node scripts/ci/release-attempt.mjs inspect-github"),
  );
  expect(inspectIndex).toBeGreaterThanOrEqual(0);
  expect(inspectIndex).toBeLessThan(notesIndex);
  expect(tag.steps[inspectIndex]).toMatchObject({
    id: "github",
    env: { RELEASE_BRANCH: "${{ inputs.release_branch }}" },
  });
  expect(tag.steps[inspectIndex]?.run).toContain('>> "$GITHUB_OUTPUT"');
  expect(notesIndex).toBeLessThan(tagIndex);
  expect(tag.steps.at(-1)?.run).toContain(
    "node scripts/ci/release-attempt.mjs verify-github",
  );
  expect(publish.needs).toBe("authorize-npm");
  expect(workflow.jobs["verify-npm"].needs).toBe("publish");
  expect(tag.needs).toBe("verify-npm");
  expect(workflow.jobs["publish-mcp"].needs).toBe("tag-release");
  for (const job of [
    authorization,
    publish,
    workflow.jobs["verify-npm"],
    tag,
    workflow.jobs["publish-mcp"],
  ]) {
    const checkout = job.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkout?.with).toMatchObject({
      ref: "${{ github.sha }}",
      "persist-credentials": false,
    });
  }
  const publishCommand = workflow.jobs.publish.steps.find(
    (step) => step.name === "Publish",
  )?.run;
  expect(publishCommand).toContain("--ignore-scripts");
  expect(publishCommand).toContain(
    '--registry=https://registry.npmjs.org --access=public --tag="$NPM_RELEASE_TAG"',
  );
});

it.each([
  { branch: "main", pr: "1399" },
  { branch: "release/5.0.0", pr: "" },
])(
  "checks the reviewed notes before npm authorization and GitHub release on $branch",
  async ({ branch, pr }) => {
    const { jobs } = await readReleaseWorkflow();
    const repository = "fixture/rea";
    const source = "a".repeat(40);
    const context = {
      github: {
        repository,
        sha: source,
        event: { pull_request: { number: pr } },
      },
      inputs: { release_branch: pr ? "" : branch },
      secrets: { GITHUB_TOKEN: "fixture" },
    };
    for (const id of ["authorize-npm", "tag-release"] as const) {
      const notes = jobs[id].steps.find((step) =>
        step.run?.includes("release-notes.mjs"),
      );
      if (!notes) throw new Error(`Missing notes validation in ${id}`);
      const enabled = (published: boolean) =>
        stepConditionValue(notes.if ?? "true", {
          ...context,
          steps:
            id === "tag-release"
              ? { github: { outputs: { published: String(published) } } }
              : {},
        });
      expect(enabled(false), id).toBe(true);
      if (id === "tag-release") expect(enabled(true), id).toBe(false);
      expect(notes["continue-on-error"] ?? false, id).toBe(false);
      const env = stepEnvironment(notes, context);
      expect(env.RELEASE_TARGET_BRANCH, id).toBe(branch);
      if (process.platform === "win32") continue;

      const args = parseArgs({
        args: await releaseNodeArgs(notes, { GITHUB_SHA: source, ...env }),
        allowPositionals: true,
        options: {
          repository: { type: "string" },
          source: { type: "string" },
          "target-branch": { type: "string" },
          pr: { type: "string" },
        },
      });
      expect(args.positionals, id).toEqual([
        "scripts/release-notes.mjs",
        "publication",
      ]);
      expect(args.values, id).toEqual({
        repository,
        source,
        "target-branch": branch,
        ...(pr ? { pr } : {}),
      });
    }
  },
);

const releaseChain = [
  "qualification",
  "rehearsal",
  "authorize-npm",
  "publish",
  "verify-npm",
  "tag-release",
  "publish-mcp",
] as const;

type ReleaseJob = (typeof releaseChain)[number];
type JobResult = "success" | "failure" | "skipped" | "cancelled";

it.each([
  { route: "main", runs: releaseChain },
  { route: "publish", runs: releaseChain },
  { route: "prepare", runs: [] },
  { route: "push", runs: [] },
  { route: "main", stop: "qualification", runs: releaseChain.slice(0, 1) },
  { route: "main", stop: "rehearsal", runs: releaseChain.slice(0, 2) },
  { route: "main", stop: "authorize-npm", runs: releaseChain.slice(0, 3) },
  { route: "publish", stop: "publish", runs: releaseChain.slice(0, 4) },
  { route: "main", stop: "verify-npm", runs: releaseChain.slice(0, 5) },
  { route: "publish", stop: "tag-release", runs: releaseChain.slice(0, 6) },
  {
    route: "main",
    stop: "verify-npm",
    cancelled: true,
    runs: releaseChain.slice(0, 5),
  },
] satisfies {
  route: "main" | "publish" | "prepare" | "push";
  stop?: ReleaseJob;
  cancelled?: boolean;
  runs: readonly ReleaseJob[];
}[])(
  "selects the publishing jobs for $route with stop=$stop and cancelled=$cancelled",
  async (scenario) => {
    const { jobs } = await readReleaseWorkflow();
    const phase =
      scenario.route === "publish" || scenario.route === "prepare"
        ? scenario.route
        : "";
    const results = new Map<string, JobResult>([
      ["merged-release", scenario.route === "main" ? "success" : "skipped"],
      ["release-please", phase ? "success" : "skipped"],
    ]);
    const ancestry = new Map<string, Set<string>>();
    const ran: ReleaseJob[] = [];
    let cancelled = false;
    for (const id of releaseChain) {
      const job = jobs[id];
      const dependencies = [job.needs ?? []].flat();
      const ancestors = new Set(
        dependencies.flatMap((dependency) => [
          dependency,
          ...(ancestry.get(dependency) ?? []),
        ]),
      );
      ancestry.set(id, ancestors);
      const expression = (job.if ?? "success()")
        .replace(/^\s*\$\{\{([\s\S]*)\}\}\s*$/u, "$1")
        .replace(/needs\.([\w-]+)/gu, 'needs["$1"]');
      const condition = /\b(?:always|cancelled|failure|success)\(/u.test(
        expression,
      )
        ? expression
        : `success() && (${expression})`;
      const enabled = (isCancelled: boolean, outcomes = results) =>
        z.boolean().parse(
          runInNewContext(
            condition,
            {
              always: () => true,
              cancelled: () => isCancelled,
              success: () =>
                [...ancestors].every(
                  (dependency) => outcomes.get(dependency) === "success",
                ),
              failure: () =>
                [...ancestors].some(
                  (dependency) => outcomes.get(dependency) === "failure",
                ),
              inputs: { phase },
              needs: Object.fromEntries(
                dependencies.map((dependency) => [
                  dependency,
                  { result: outcomes.get(dependency) },
                ]),
              ),
            },
            { timeout: 1_000 },
          ),
        );
      if (!enabled(cancelled)) {
        results.set(id, "skipped");
        continue;
      }
      if (scenario.stop === undefined) {
        expect(enabled(true), `${id} after cancellation`).toBe(false);
        const passed = dependencies.filter(
          (key) => results.get(key) === "success",
        );
        expect(passed, id).not.toHaveLength(0);
        for (const dependency of passed) {
          for (const result of ["failure", "skipped", "cancelled"] as const) {
            const outcomes = new Map(results).set(dependency, result);
            expect(
              enabled(false, outcomes),
              `${id} after ${dependency}: ${result}`,
            ).toBe(false);
          }
        }
      }
      ran.push(id);
      cancelled ||= id === scenario.stop && scenario.cancelled === true;
      results.set(
        id,
        id === scenario.stop
          ? cancelled
            ? "cancelled"
            : "failure"
          : "success",
      );
    }
    expect(ran).toEqual(scenario.runs);
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["main", "feature/new-work", "release/", "release/../main"])(
  "rejects %s as a checkpoint before contacting GitHub",
  async (releaseBranch) => {
    const workflow = await readReleaseWorkflow();
    const command = releaseStepCommand(workflow, "Validate release selection");
    await expect(
      execFileAsync("bash", ["-e", "-o", "pipefail", "-c", command], {
        env: {
          ...process.env,
          GITHUB_REF: "refs/heads/main",
          RELEASE_BRANCH: releaseBranch,
          RELEASE_PHASE: "prepare",
        },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/release_branch/u),
    });
  },
);

it.skipIf(process.platform === "win32").each([
  { phase: "prepare", ref: "refs/heads/feature/unreviewed-workflow" },
  { phase: "publish", ref: "refs/heads/main" },
  { phase: "publish", ref: "refs/heads/release/another-version" },
])(
  "rejects $phase from $ref before contacting GitHub",
  async ({ phase, ref }) => {
    const workflow = await readReleaseWorkflow();
    const command = releaseStepCommand(workflow, "Validate release selection");
    await expect(
      execFileAsync("bash", ["-e", "-o", "pipefail", "-c", command], {
        env: {
          ...process.env,
          GITHUB_REF: ref,
          RELEASE_BRANCH: "release/5.0.0",
          RELEASE_PHASE: phase,
        },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(`Run ${phase} from`),
    });
  },
);

it.skipIf(process.platform === "win32")(
  "checks the checkpoint locally for stable and prerelease branches",
  async () => {
    const workflow = await readReleaseWorkflow();
    const validate = releaseStepCommand(workflow, "Validate release selection");
    expect(validate).not.toMatch(/\bgh\b/u);
    for (const releaseBranch of ["release/5.0.0", "release/5.0.0-rc.1"]) {
      await expect(
        execFileAsync("bash", ["-e", "-o", "pipefail", "-c", validate], {
          env: {
            ...process.env,
            GITHUB_REF: "refs/heads/main",
            RELEASE_BRANCH: releaseBranch,
            RELEASE_PHASE: "prepare",
          },
        }),
      ).resolves.toMatchObject({ stderr: "" });
    }
  },
);

it
  .skipIf(process.platform === "win32")
  .each(["", "release", "prepare ", "true"])(
  "rejects phase %j before contacting GitHub",
  async (phase) => {
    const workflow = await readReleaseWorkflow();
    const command = releaseStepCommand(workflow, "Validate release selection");
    await expect(
      execFileAsync("bash", ["-e", "-o", "pipefail", "-c", command], {
        env: {
          ...process.env,
          GITHUB_REF: "refs/heads/main",
          RELEASE_BRANCH: "release/5.0.0",
          RELEASE_PHASE: phase,
        },
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("phase must be prepare or publish"),
    });
  },
);

it("routes website and documentation checks independently through the central PR policy", async () => {
  const workflow = z
    .object({
      on: z
        .object({ workflow_call: z.null(), workflow_dispatch: z.null() })
        .passthrough(),
    })
    .parse(
      parse(
        await readFile(
          new URL(
            "../../../.github/workflows/website-check.yml",
            import.meta.url,
          ),
          "utf8",
        ),
      ),
    );
  expect(workflow.on).not.toHaveProperty("pull_request");
  const ci = z
    .object({
      jobs: z.object({
        docs: z.object({ if: z.string() }),
        website: z.object({
          uses: z.string(),
          if: z.string(),
        }),
      }),
    })
    .parse(
      parse(
        await readFile(
          new URL("../../../.github/workflows/ci.yml", import.meta.url),
          "utf8",
        ),
      ),
    );
  expect(ci.jobs.website.uses).toBe("./.github/workflows/website-check.yml");
  for (const website of ["true", "false"]) {
    for (const docs of ["true", "false"]) {
      const context = { needs: { changes: { outputs: { website, docs } } } };
      expect(conditionValue(ci.jobs.website.if, context)).toBe(
        website === "true",
      );
      expect(conditionValue(ci.jobs.docs.if, context)).toBe(docs === "true");
    }
  }
});

it("rehearses the qualified archive before npm authority and retains registry verification", async () => {
  const workflow = await readReleaseWorkflow();
  const rehearsal = workflow.jobs.rehearsal;
  expect(rehearsal.permissions).toEqual({ contents: "read", actions: "read" });
  expect(rehearsal["continue-on-error"]).toBeUndefined();
  expect(rehearsal.needs).toBe("qualification");
  const exerciseIndex = rehearsal.steps.findIndex((step) =>
    step.run?.includes("verify-release-artifact.mjs"),
  );
  const exercise = rehearsal.steps[exerciseIndex];
  expect(exercise?.env).toEqual({
    VERIFIED_PACKAGE_TARBALL: "${{ steps.package.outputs.tarball }}",
    VERIFIED_PACKAGE_VERSION: "${{ steps.package.outputs.version }}",
  });
  expect(exercise?.if).toBeUndefined();
  expect(exercise?.["continue-on-error"]).toBeUndefined();
  const publish = workflow.jobs.publish;
  expect(publish.needs).toBe("authorize-npm");
  expect(workflow.jobs["authorize-npm"].needs).toContain("rehearsal");
  const verification = workflow.jobs["verify-npm"];
  for (const job of [rehearsal, verification]) {
    const inputs = job.steps.findIndex(
      (step) => step.uses === "./.github/actions/prepare-release-package",
    );
    expect(inputs).toBeGreaterThanOrEqual(0);
    expect(job.steps[inputs]?.id).toBe("package");
    expect(job.steps[inputs]?.if).toBeUndefined();
    expect(job.steps[inputs]?.["continue-on-error"]).toBeUndefined();
    if (job === rehearsal) expect(exerciseIndex).toBeGreaterThan(inputs);
  }
  const action = z
    .object({
      outputs: z.object({
        tarball: z.object({ value: z.string() }),
        version: z.object({ value: z.string() }),
      }),
      runs: z.object({ steps: z.array(stepSchema) }),
    })
    .parse(
      parse(
        await readFile(
          ".github/actions/prepare-release-package/action.yml",
          "utf8",
        ),
      ),
    );
  expect(action.outputs.tarball.value).toBe(
    "${{ steps.package.outputs.tarball }}",
  );
  expect(action.outputs.version.value).toBe(
    "${{ steps.package.outputs.version }}",
  );
  const archive = action.runs.steps.findIndex(
    (step) => step.with?.name === "verified-release-package",
  );
  const validation = action.runs.steps.findIndex((step) =>
    step.run?.includes("scripts/ci/verified-package.mjs validate"),
  );
  const runtime = action.runs.steps.findIndex(
    (step) => step.with?.name === "rea-test-runtime",
  );
  expect(archive).toBeGreaterThanOrEqual(0);
  expect(validation).toBeGreaterThan(archive);
  expect(runtime).toBeGreaterThan(validation);
  for (const step of action.runs.steps) {
    expect(step.if).toBeUndefined();
    expect(step["continue-on-error"]).toBeUndefined();
  }
  expect(publish.permissions).toEqual({
    contents: "read",
    "id-token": "write",
  });
  expect(
    publish.steps.filter((step) => step.run).map((step) => step.run),
  ).toEqual([
    "node scripts/ci/prepare-npm-publication.mjs",
    expect.stringContaining(
      "npm publish .cache/verified-package/package.tgz --ignore-scripts",
    ),
  ]);
  expect(
    publish.steps
      .filter((step) => step.uses?.startsWith("actions/download-artifact@"))
      .map((step) => step.with?.name),
  ).toEqual(["verified-release-package"]);
  expect(publish.steps.find((step) => step.name === "Publish")?.if).toBe(
    "steps.package.outputs.published == 'false'",
  );
  expect(verification.needs).toContain("publish");
  expect(verification.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
  const commands = verification.steps.map((step) => step.run ?? "");
  const bytes = commands.findIndex((command) =>
    command.includes("npm-release.mjs verify"),
  );
  const canary = commands.findIndex((command) =>
    command.includes("verify-published-package.mjs"),
  );
  expect(bytes).toBeGreaterThanOrEqual(0);
  expect(canary).toBeGreaterThan(bytes);
  for (const index of [bytes, canary]) {
    expect(verification.steps[index]?.if).toBeUndefined();
    expect(verification.steps[index]?.["continue-on-error"]).toBeUndefined();
  }
  for (const job of [
    rehearsal,
    publish,
    verification,
    workflow.jobs["publish-mcp"],
  ]) {
    expect(job.env?.TURBO_TOKEN).toBe("");
    expect(job.env?.TURBO_CACHE).toBe("local:rw");
  }
});
