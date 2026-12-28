import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { parse as parseToml } from "smol-toml";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { releaseProposalSearchDepth } from "../../../scripts/lib/release-proposal.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  commitWorkflowInputs,
  filteredWorkflowCheckout,
  sparseCheckoutFiles,
  workflowGit,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  readWorkflow,
  stepConditionValue,
} from "../../support/workflowSteps.js";
import { listFixtureFiles } from "../../support/workspace/listFixtureFiles.js";
import { writeFixtureFiles } from "../../support/workspace/writeFixtureFiles.js";

const execFileAsync = promisify(execFile);
const runStep = (
  script: string,
  options: { env: NodeJS.ProcessEnv; cwd?: string },
) => execFileAsync("bash", ["-e", "-o", "pipefail", "-c", script], options);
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
      runStep(mock + z.string().parse(check.run), {
        env: { fixture_docs_exit: docsExit, fixture_diff_exit: diffExit },
      });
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
    runStep(mock + command, {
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
  expect(workflow.concurrency.group).toBe(
    "release-${{ inputs.release_branch || github.event.pull_request.merge_commit_sha || github.ref_name }}",
  );
});

it("keeps verifier sources in both read-only package checkouts", async () => {
  const { jobs } = await readReleaseWorkflow();
  const checkouts = [jobs.rehearsal, jobs["verify-npm"]].map(
    (job) =>
      job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))
        ?.with,
  );
  const [checkout, verification] = checkouts;
  expect(verification).toEqual(checkout);
  expect(checkout).toMatchObject({
    ref: "${{ github.sha }}",
    "persist-credentials": false,
    "sparse-checkout-cone-mode": false,
  });
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const closure = await scriptImportClosure([
    "scripts/prepare.mjs",
    "scripts/ci/verified-package.mjs",
    "scripts/verify-release-artifact.mjs",
    "scripts/ci/npm-release.mjs",
    "scripts/verify-published-package.mjs",
  ]);
  expect(closure).toEqual(
    expect.arrayContaining([
      "scripts/release-npm-tag.mjs",
      "scripts/verify-package-home.mjs",
      "scripts/lib/package-command-owner.mts",
      "scripts/lib/verifier-command-owner.mts",
      "src/process/PrivateRuntimeRoot.ts",
      "src/process/OwnedMcpStdioTransport.ts",
      "src/providers/OwnedCommandCleanup.ts",
      "src/resources/ArtifactResourceScope.ts",
      "src/windows/WindowsOwnedProcess.ts",
    ]),
  );
  const inputs = [
    ...new Set([
      ".gitattributes",
      ".nvmrc",
      ".npmrc",
      "package.json",
      "package-lock.json",
      "tsconfig.json",
      ".github/actions/prepare-release-package/action.yml",
      "patches/release-please+17.11.2.patch",
      "scripts/verify-package-home.d.mts",
      "scripts/lib/verifier-artifact-scope.mjs",
      "src/main.ts",
      ...closure,
    ]),
  ];
  const contents = Object.fromEntries(
    await Promise.all(
      inputs.map(async (path) => [
        path,
        await readFile(new URL(`../../../${path}`, import.meta.url), "utf8"),
      ]),
    ),
  );
  const excluded = [
    "CHANGELOG.md",
    "src/application/InstalledReaPackage.ts",
    "src/cli/adbCommands.ts",
    "src/composition/binary.ts",
    "scripts/verify/architecture-guards.mjs",
    "scripts/fixtures/browser-module-site.mjs",
    "tests/support/workflowGit.ts",
    "native/windows/src/addon.cc",
    "bridge/hopper_bridge.py",
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    "docs/releases/notes.json",
    "website/worker.mjs",
    "src/domain/skillManifest.test.ts",
    "tests/example.test.ts",
  ];
  const source = await createTestTempDirectory("rea-verify-checkout-source-");
  await commitWorkflowInputs(source, {
    ...contents,
    ...Object.fromEntries(excluded.map((path) => [path, "excluded input"])),
  });
  const root = await createTestTempDirectory("rea-verify-checkout-");
  await filteredWorkflowCheckout(source, root, rules, [
    "--depth=1",
    "--filter=blob:none",
  ]);
  await workflowGit(root, ["config", "protocol.allow", "never"]);
  const head = await workflowGit(source, ["rev-parse", "HEAD"]);
  expect(await workflowGit(root, ["rev-parse", "HEAD"])).toBe(head);
  expect(
    (await listFixtureFiles(root)).filter((path) => !path.startsWith(".git/")),
  ).toEqual(inputs.toSorted());
  for (const [path, content] of Object.entries(contents))
    expect(await readFile(join(root, path), "utf8")).toBe(content);
  await verifySparseReleasePreparation(root);
  await rm(join(root, "node_modules"), { recursive: true });
  for (const directory of ["node_modules", "dist"])
    await symlink(
      fileURLToPath(new URL(`../../../${directory}`, import.meta.url)),
      join(root, directory),
      "junction",
    );
  await verifySparseReleaseProvenance(root, head);
  await verifySparseReleaseRuntime(root);
});

async function verifySparseReleasePreparation(root: string) {
  const require = createRequire(import.meta.url);
  const upstream = dirname(require.resolve("release-please/package.json"));
  const dependency = join(root, "node_modules/release-please");
  const patch = join(root, "patches/release-please+17.11.2.patch");
  const members = [
    ...(await readFile(patch, "utf8")).matchAll(/^\+\+\+ b\/(.+)$/gmu),
  ].map((match) => z.string().parse(match[1]));
  for (const member of ["package.json", ...members]) {
    await mkdir(dirname(join(dependency, member)), { recursive: true });
    await copyFile(join(upstream, member), join(dependency, member));
  }
  await workflowGit(dependency, ["apply", "--reverse", patch]);
  const prepare = () =>
    execFileAsync(process.execPath, ["scripts/prepare.mjs"], {
      cwd: root,
      env: { ...process.env, HUSKY: "0", GIT_ALLOW_PROTOCOL: "" },
    });
  await prepare();
  await workflowGit(dependency, ["apply", "--check", "--reverse", patch]);
  await prepare();
  const metadata = join(dependency, "package.json");
  const original = await readFile(metadata, "utf8");
  await writeFile(metadata, JSON.stringify({ version: "0.0.0" }));
  await expect(prepare()).rejects.toMatchObject({
    stderr: expect.stringContaining("requires release-please 17.11.2"),
  });
  await writeFile(metadata, original);
  const member = z.string().parse(members[0]);
  await writeFile(join(dependency, member), "mismatched dependency\n");
  await expect(prepare()).rejects.toMatchObject({
    stderr: expect.stringContaining("does not match the installed source"),
  });
}

async function verifySparseReleaseProvenance(root: string, head: string) {
  const { version } = z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(join(root, "package.json"), "utf8")));
  const directory = join(root, ".cache/verified-package");
  const archive = "retained package fixture";
  const manifest = {
    schemaVersion: 2,
    sourceSha: head,
    runId: 123,
    runAttempt: 2,
    platform: "linux",
    architecture: "x64",
    packageVersion: version,
    nodeVersion: process.version,
    releaseTag: version.includes("-") ? "next" : "latest",
    sha256: createHash("sha256").update(archive).digest("hex"),
  };
  await writeFixtureFiles(directory, { "package.tgz": archive });
  const output = join(root, "github-output");
  const validate = () =>
    execFileAsync(
      process.execPath,
      ["scripts/ci/verified-package.mjs", "validate", directory],
      {
        cwd: root,
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: "",
          GITHUB_SHA: head,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "2",
          GITHUB_OUTPUT: output,
        },
      },
    );
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  await writeFile(output, "");
  expect((await validate()).stdout.trim()).toBe(join(directory, "package.tgz"));
  expect(await readFile(output, "utf8")).toBe(
    `tarball=${join(directory, "package.tgz")}\nversion=${version}\n`,
  );
  for (const [override, diagnostic] of [
    [{ sourceSha: "c".repeat(40) }, "source SHA mismatch"],
    [{ runId: 124 }, "workflow run ID mismatch"],
    [{ runAttempt: 3 }, "workflow run attempt is from the future"],
    [{ nodeVersion: "v0.0.0" }, "Node.js version mismatch"],
    [{ sha256: "c".repeat(64) }, "tarball SHA-256 mismatch"],
    [
      { releaseTag: manifest.releaseTag === "latest" ? "next" : "latest" },
      "release tag mismatch",
    ],
  ] as const) {
    await writeFile(
      join(directory, "manifest.json"),
      JSON.stringify({ ...manifest, ...override }),
    );
    await writeFile(output, "");
    await expect(validate()).rejects.toMatchObject({
      stderr: expect.stringContaining(diagnostic),
    });
    expect(await readFile(output, "utf8")).toBe("");
  }
}

async function verifySparseReleaseRuntime(root: string) {
  await expect(
    execFileAsync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
const { PACKAGE_METADATA } = await import("#dist/generatedPackageMetadata.js");
const metadata = JSON.parse(await readFile("package.json", "utf8"));
assert.equal(PACKAGE_METADATA.version, metadata.version);
const { withVerifierArtifactScope } = await import("./scripts/lib/verifier-artifact-scope.mjs");
assert.equal(await withVerifierArtifactScope(async () => "restored runtime"), "restored runtime");
await import("./scripts/lib/release-package-canary.mjs");
const { VerifierFixture } = await import("./scripts/lib/verifier-fixture.mjs");
const fixture = await VerifierFixture.open({ parent: process.cwd(), prefix: "owned-source-" });
await fixture.release();
const { createOwnedMcpStdioTransport } = await import("./scripts/lib/owned-mcp-stdio.mjs");
const transport = await createOwnedMcpStdioTransport({ command: process.execPath, arguments: [] });
await transport.close();
const { withPackageVerifierCommands } = await import("./scripts/lib/verify-package-commands.mjs");
let released = false;
await withPackageVerifierCommands({ path: process.cwd(), close: async () => { released = true; } }, async (commands) => {
  const result = await commands.exec(process.execPath, ["-e", "process.stdout.write('loaded source owner')"]);
  assert.equal(result.stdout, "loaded source owner");
});
assert.equal(released, true);
`,
      ],
      { cwd: root, env: { ...process.env, GIT_ALLOW_PROTOCOL: "" } },
    ),
  ).resolves.toMatchObject({ stdout: "" });
}

it("sizes proposals offline without fetching historical trees", async () => {
  const { steps } = (await readReleaseWorkflow()).jobs["release-proposal"];
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  )?.with;
  expect(checkout).toMatchObject({
    "fetch-depth": 0,
    filter: "tree:0",
    "persist-credentials": false,
    "sparse-checkout-cone-mode": false,
  });
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const inputs = [
    ".nvmrc",
    ".npmrc",
    "package.json",
    "package-lock.json",
    "npm-shrinkwrap.json",
    ".github/actions/npm-cache/action.yml",
    "patches/release-please+17.11.2.patch",
    "src/main.ts",
    ...(await scriptImportClosure([
      "scripts/prepare.mjs",
      "scripts/release-proposal.mjs",
    ])),
  ];
  const excluded = [
    "docs/releases/notes.json",
    "website/worker.mjs",
    "src/application/InstalledReaPackage.ts",
    "tests/example.test.ts",
  ];
  const source = await createTestTempDirectory("rea-proposal-history-");
  await commitWorkflowInputs(
    source,
    Object.fromEntries([...inputs, ...excluded].map((path) => [path, path])),
  );
  const olderTree = await workflowGit(source, ["rev-parse", "HEAD^{tree}"]);
  await writeFile(join(source, "package.json"), "{}");
  await workflowGit(source, ["commit", "-qam", "new package"]);
  const head = await workflowGit(source, ["rev-parse", "HEAD"]);

  const root = await createTestTempDirectory("rea-proposal-checkout-");
  await filteredWorkflowCheckout(source, root, rules, [
    `--filter=${z.string().parse(checkout?.filter)}`,
  ]);
  await workflowGit(root, ["remote", "set-url", "origin", join(root, "gone")]);
  const run = async (command: string, args: string[]) =>
    (await execFileAsync(command, args, { cwd: root })).stdout;
  await expect(releaseProposalSearchDepth(run, head)).resolves.toBe(2);
  const selected = (await listFixtureFiles(root)).filter(
    (path) => !path.startsWith(".git/"),
  );
  expect(selected).toEqual(inputs.toSorted());
  expect(await readFile(join(root, "package.json"), "utf8")).toBe("{}");
  const missing = await workflowGit(root, [
    "rev-list",
    "--objects",
    "--missing=print",
    "HEAD",
  ]);
  expect(missing.split("\n")).toContain(`?${olderTree}`);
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

async function runEditorialStep(pages: unknown[], status: number) {
  const step = editorialStep(
    (await readReleaseWorkflow()).jobs["release-proposal"],
  );
  const directory = await createTestTempDirectory("rea-release-editorial-");
  const file = (name: string) => join(directory, name);
  for (const name of ["output", "summary"]) await writeFile(file(name), "");
  await writeFile(file("pages"), JSON.stringify(pages));
  await writeFile(
    file("gh"),
    `#!/bin/sh\nprintf "%s\\n" "$@" > "$GH_ARGS"\ncat "$GH_PAGES"\nexit ${status}\n`,
    { mode: 0o755 },
  );
  const code = await runStep(
    `${z.string().parse(step.run)}\nprintf 'action-ran\\n' >> "$GITHUB_OUTPUT"`,
    {
      env: {
        ...process.env,
        PATH: `${directory}${delimiter}${process.env.PATH ?? ""}`,
        GH_REPO: "fixture/rea",
        GH_ARGS: file("args"),
        GH_PAGES: file("pages"),
        GITHUB_OUTPUT: file("output"),
        GITHUB_STEP_SUMMARY: file("summary"),
      },
    },
  ).then(
    () => 0,
    (cause: { code: number }) => cause.code,
  );
  const [request, output, summary] = await Promise.all(
    ["args", "output", "summary"].map((name) => readFile(file(name), "utf8")),
  );
  return { code, request, output, summary };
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
  const { code, request, output, summary } = await runEditorialStep(pages, 0);
  expect(code).toBe(0);
  expect(request).toContain("api\ngraphql\n--paginate\n--slurp");
  expect(request).toContain("owner=fixture");
  expect(request).toContain("name=rea");
  expect(request).toContain(
    'states:OPEN,baseRefName:"main",labels:["rea:release-notes-finalized"]',
  );
  expect(request).toContain("after:$endCursor");
  expect(output).toBe(`${frozen ? "frozen=true\n" : ""}action-ran\n`);
  expect(summary).toBe(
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
  const { code, output } = await runEditorialStep(pages, status);
  expect(code).not.toBe(0);
  expect(output).toBe("");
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
      const result = runStep(z.string().parse(step.run), {
        cwd: directory,
        env,
      });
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

const releaseSelections: {
  branch?: string;
  phase?: string;
  ref?: string;
  refusal?: string;
}[] = [
  ...["main", "feature/new-work", "release/", "release/../main"].map(
    (branch) => ({ branch, refusal: "release_branch must select" }),
  ),
  { branch: "release/5..0", refusal: "Invalid release_branch: release/5..0" },
  {
    ref: "refs/heads/feature/unreviewed-workflow",
    refusal: "Run prepare from",
  },
  { phase: "publish", refusal: "Run publish from" },
  {
    phase: "publish",
    ref: "refs/heads/release/another-version",
    refusal: "Run publish from",
  },
  ...["", "release", "prepare ", "true"].map((phase) => ({
    phase,
    refusal: "phase must be prepare or publish",
  })),
  {},
  { branch: "release/5.0.0-rc.1" },
];

it.skipIf(process.platform === "win32").each(
  releaseSelections.map((selection) => ({
    branch: "release/5.0.0",
    phase: "prepare",
    ref: "refs/heads/main",
    refusal: undefined,
    ...selection,
  })),
)(
  "checks phase '$phase' for $branch from $ref without contacting GitHub (refusal: $refusal)",
  async ({ branch, phase, ref, refusal }) => {
    const command = z
      .string()
      .parse(
        (await readReleaseWorkflow()).jobs["release-please"].steps.find(
          (step) => step.name === "Validate release selection",
        )?.run,
      );
    expect(command).not.toMatch(/\bgh\b/u);
    const result = runStep(command, {
      env: {
        ...process.env,
        GITHUB_REF: ref,
        RELEASE_BRANCH: branch,
        RELEASE_PHASE: phase,
      },
    });
    if (refusal === undefined)
      await expect(result).resolves.toMatchObject({ stderr: "" });
    else
      await expect(result).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(refusal),
      });
  },
);

async function readWebsiteWorkflow() {
  return z
    .object({
      on: z
        .object({ workflow_call: z.null(), workflow_dispatch: z.null() })
        .passthrough(),
      jobs: z.object({ check: jobSchema }),
    })
    .parse(await readWorkflow("website-check.yml"));
}

it("keeps site sources, link targets, publisher checks and skill discovery together", async () => {
  const options = (job: z.infer<typeof jobSchema>) =>
    job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with;
  const checkout = options((await readWebsiteWorkflow()).jobs.check);
  expect(checkout?.["sparse-checkout-cone-mode"]).toBe(false);
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const refresh = z
    .object({ jobs: z.object({ refresh: jobSchema }) })
    .parse(await readWorkflow("website-contributors.yml"));
  const publish = z
    .object({ jobs: z.object({ prepare: jobSchema, deploy: jobSchema }) })
    .parse(await readWorkflow("website-pages.yml"));
  for (const job of [refresh.jobs.refresh, publish.jobs.prepare])
    expect(options(job)).toMatchObject({
      "sparse-checkout-cone-mode": false,
      "sparse-checkout": rules,
    });
  const inputs = [
    ".nvmrc",
    ".npmrc",
    "package.json",
    "package-lock.json",
    "README.md",
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    ".agents/skills/reverse-engineer-anything/references/android-applications.md",
    ".github/workflows/website-pages.yml",
    ".github/workflows/website-contributors.yml",
    ".github/workflows/ci.yml",
    "docs/readme/README_fr.md",
    "docs/assets/rea-showcases.svg",
    "docs/getting-started/installation.md",
    "scripts/website.py",
    "scripts/website_agents.py",
    "scripts/website_contributor_grid.py",
    "scripts/website_i18n.py",
    "scripts/prepare-website.py",
    "scripts/test-website-links.py",
    "scripts/audit-website-links.py",
    "scripts/verify-website.py",
    "website/requirements.txt",
    "website/worker.mjs",
    "website/wrangler.toml",
    "website/locales/languages.json",
    "website/locales/fr/messages.po",
    "website/locales/messages.pot",
    "website/public/contributors/avatars.png",
    "website/public/contributors/index.html",
    "website/public/contributors/people.json",
    "website/templates/contributors.html.tmpl",
    "website/public/index.html",
    "website/artwork/rea-social-preview.png",
    "website/guide-search.test.mjs",
    ...(await scriptImportClosure([
      "scripts/read-authored-skill-manifest.mjs",
    ])),
  ];
  const root = await createTestTempDirectory("rea-website-checkout-");
  const selected = await sparseCheckoutFiles(root, rules, [
    ...inputs,
    "docs/releases/7.1.0.contributions.json",
    "scripts/prepare.mjs",
    "src/domain/skillManifest.test.ts",
    "src/application/InstalledReaPackage.ts",
    "tests/boundary/filesystem/releaseWorkflow.test.ts",
  ]);
  expect(selected).toEqual(inputs.toSorted());
});

it("checks out only the Worker and npm inputs when deploying prepared website assets", async () => {
  const { jobs } = z
    .object({ jobs: z.object({ prepare: jobSchema, deploy: jobSchema }) })
    .parse(await readWorkflow("website-pages.yml"));
  const steps = jobs.deploy.steps;
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  );
  expect(checkout?.with?.["sparse-checkout-cone-mode"]).toBe(false);
  const rules = z.string().parse(checkout?.with?.["sparse-checkout"]);
  const inputs = [
    ".gitattributes",
    ".npmrc",
    ".nvmrc",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "website/wrangler.toml",
    ...(await scriptImportClosure(["website/worker.mjs"])),
  ];
  const contents = Object.fromEntries(
    await Promise.all(
      inputs.map(async (path) => [
        path,
        await readFile(new URL(`../../../${path}`, import.meta.url), "utf8"),
      ]),
    ),
  );
  const source = await createTestTempDirectory("rea-website-deploy-source-");
  await commitWorkflowInputs(source, {
    ...contents,
    "scripts/prepare.mjs": "throw new Error('unexpected package preparation');",
    "scripts/website.py": "raise RuntimeError('unexpected website build')",
    "docs/getting-started/installation.md": "unused documentation",
    "website/public/index.html": "unprepared source",
    "nested/package.json": "{}",
    "nested/website/worker.mjs": "throw new Error('wrong Worker');",
  });
  const root = await createTestTempDirectory("rea-website-deploy-checkout-");
  await filteredWorkflowCheckout(source, root, rules, [
    "--depth=1",
    "--filter=blob:none",
  ]);
  await workflowGit(root, ["config", "protocol.allow", "never"]);
  const head = await workflowGit(source, ["rev-parse", "HEAD"]);
  expect(await workflowGit(root, ["rev-parse", "HEAD"])).toBe(head);
  expect(
    (await listFixtureFiles(root)).filter((path) => !path.startsWith(".git/")),
  ).toEqual(inputs.toSorted());
  for (const [path, content] of Object.entries(contents))
    expect(await readFile(join(root, path), "utf8")).toBe(content);
  const config = parseToml(
    await readFile(join(root, "website/wrangler.toml"), "utf8"),
  );
  expect(config).toMatchObject({
    main: "worker.mjs",
    assets: { directory: "./_site", binding: "ASSETS" },
    build: { cwd: "..", command: "python3 scripts/website.py check" },
    env: { production: { build: { command: "" } } },
  });
  const publish = steps.find((step) =>
    step.uses?.startsWith("cloudflare/wrangler-action@"),
  );
  expect(publish?.with).toMatchObject({
    packageManager: "npm",
    command:
      'deploy --cwd website --env production --assets "${{ runner.temp }}/rea-website-public"',
  });
  for (const name of [
    "Check out publishing configuration",
    "Set up Node.js for Wrangler",
    "Download the verified website",
    "Extract the shared publishing artifact",
    "Publish the website to Cloudflare",
  ]) {
    const condition = steps.find((step) => step.name === name)?.if;
    for (const target of ["both", "pages"])
      expect(stepConditionValue(condition, { inputs: { target } })).toBe(
        target === "both",
      );
  }
  expect(steps.find((step) => step.id === "deployment")?.if).toBeUndefined();
  expect(
    steps.find(
      (step) => step.name === "Verify the selected published revisions",
    )?.env?.PUBLISH_TARGET,
  ).toBe("${{ inputs.target }}");
  const prepared = await createTestTempDirectory("rea-website-prepared-");
  await writeFixtureFiles(prepared, {
    "website/_site/index.html": "<h1>Prepared website</h1>",
    "website/_site/index.md": "# Prepared website",
  });
  await runStep(
    z
      .string()
      .parse(
        jobs.prepare.steps.find(
          (step) => step.name === "Record the published commit",
        )?.run,
      ),
    { cwd: prepared, env: { ...process.env, GITHUB_SHA: head } },
  );
  const runner = await createTestTempDirectory("rea-website-deploy-runner-");
  const archive = join(runner, "website-archive");
  await mkdir(archive);
  await execFileAsync("tar", [
    "-cf",
    join(archive, "artifact.tar"),
    "-C",
    join(prepared, "website/_site"),
    ".",
  ]);
  await runStep(
    z
      .string()
      .parse(
        steps.find(
          (step) => step.name === "Extract the shared publishing artifact",
        )?.run,
      ),
    { cwd: root, env: { ...process.env, RUNNER_TEMP: runner } },
  );
  const assets = join(runner, "rea-website-public");
  expect(
    JSON.parse(await readFile(join(assets, "deployment.json"), "utf8")),
  ).toEqual({
    commit: head,
  });
  expect(await readFile(join(assets, "index.html"), "utf8")).toBe(
    "<h1>Prepared website</h1>",
  );
  await expect(
    readFile(join(root, "website/_site/index.html")),
  ).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("routes website and documentation checks independently through the central PR policy", async () => {
  const workflow = await readWebsiteWorkflow();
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
