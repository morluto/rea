import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  writeFile,
} from "node:fs/promises";
import { delimiter, join, posix } from "node:path";
import { runInNewContext } from "node:vm";

import { beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { z } from "zod";

import { planChanges } from "../../../scripts/ci/change-plan.mjs";
import { gitRepository } from "../../../scripts/ci/git-repository.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  sparseCheckoutFiles,
  trackedWorkflowFiles,
} from "../../support/workflowGit.js";
import {
  conditionValue,
  packageScriptNames,
  packageVerificationCommand,
  stepConditionValue,
  workflowCheckoutRules,
} from "../../support/workflowSteps.js";

const policyExpression = (expression: string) =>
  expression
    .replace(/^\$\{\{\s*|\s*\}\}$/gu, "")
    .replace(
      /\b(steps|outputs)\.([a-z][a-z0-9]*(?:-[a-z0-9]+)+)/gu,
      (_reference, parent: string, key: string) =>
        `${parent}[${JSON.stringify(key)}]`,
    );

const evaluatePolicy = (
  expression: string,
  context: Record<string, unknown>,
): unknown =>
  runInNewContext(
    policyExpression(expression),
    {
      ...context,
      format: (template: string, value: string) =>
        template.replace("{0}", value),
    },
    { timeout: 100 },
  );

const assertRetentionPolicy = (expression: string): void => {
  for (const [currentRepository, defaultBranch] of [
    ["owner/repo", "main"],
    ["another/project", "stable"],
  ]) {
    for (const conclusion of [
      "success",
      "failure",
      "timed_out",
      "cancelled",
      "skipped",
      "action_required",
    ]) {
      for (const event of [
        "push",
        "schedule",
        "workflow_dispatch",
        "pull_request",
        "workflow_call",
        "deployment",
      ]) {
        for (const [repositoryName, branch] of [
          [currentRepository, defaultBranch],
          ["untrusted/fork", defaultBranch],
          [currentRepository, "feature"],
        ]) {
          const permitted =
            repositoryName === currentRepository &&
            branch === defaultBranch &&
            ["push", "schedule", "workflow_dispatch"].includes(event) &&
            ["success", "failure", "timed_out"].includes(conclusion);
          expect(
            evaluatePolicy(expression, {
              github: {
                repository: currentRepository,
                event: {
                  repository: { default_branch: defaultBranch },
                  workflow_run: {
                    conclusion,
                    event,
                    head_repository: { full_name: repositoryName },
                    head_branch: branch,
                  },
                },
              },
            }),
            `${currentRepository}:${defaultBranch}:${repositoryName}:${branch}:${event}:${conclusion}`,
          ).toBe(permitted);
        }
      }
    }
  }
};

const repository = process.cwd();
const actionPath = join(repository, ".github/actions/npm-cache/action.yml");
const readAction = async (path = actionPath) =>
  z
    .object({
      inputs: z
        .record(
          z.string(),
          z.object({ default: z.string().optional() }).passthrough(),
        )
        .optional(),
      outputs: z.record(z.string(), z.object({ value: z.string() })),
      runs: z.object({
        steps: z.array(
          z.object({
            id: z.string().optional(),
            if: z.string().optional(),
            uses: z.string().optional(),
            with: z.record(z.string(), z.string()).optional(),
            run: z.string().optional(),
            env: z.record(z.string(), z.string()).optional(),
          }),
        ),
      }),
    })
    .parse(parse(await readFile(path, "utf8")));

const readWorkflows = async () => {
  const directory = join(repository, ".github/workflows");
  const files = (await readdir(directory)).filter((file) =>
    /\.ya?ml$/u.test(file),
  );
  return Promise.all(
    files.map(async (file) => ({
      file,
      workflow: z
        .object({
          env: z.record(z.string(), z.unknown()).optional(),
          jobs: z
            .record(
              z.string(),
              z
                .object({
                  env: z.record(z.string(), z.unknown()).optional(),
                  steps: z
                    .array(
                      z
                        .object({
                          uses: z.string().optional(),
                          with: z.record(z.string(), z.unknown()).optional(),
                        })
                        .passthrough(),
                    )
                    .optional(),
                })
                .passthrough(),
            )
            .optional(),
        })
        .passthrough()
        .parse(parse(await readFile(join(directory, file), "utf8"))),
    })),
  );
};

let workflows: Awaited<ReturnType<typeof readWorkflows>>;
beforeAll(async () => {
  workflows = await readWorkflows();
});

function aggregateHashFilesContent(contents: Buffer[]) {
  const aggregate = createHash("sha256");
  for (const content of contents)
    aggregate.update(createHash("sha256").update(content).digest());
  return aggregate.digest("hex");
}

async function verifyPrefixedHashFiles(
  retentionEnv: Record<string, string>,
  runnerWorkspace: string,
  legacyRoot: string,
) {
  const keyExpressions = [
    retentionEnv.CACHE_KEEP_KEY,
    retentionEnv.CACHE_DEEP_KEEP_KEY,
  ];
  let targetHash: string | undefined;
  for (const expression of keyExpressions) {
    if (expression === undefined)
      throw new Error("Missing retention cache key");
    const paths = expression.match(/hashFiles\(([^)]*)\)/u)?.[1];
    expect(paths).toBeDefined();
    const targetPaths = paths!.split(", ").map((path) => path.slice(1, -1));
    expect(
      targetPaths.every((path) => path.startsWith("triggering-source/")),
    ).toBe(true);
    const fileNames = targetPaths.map((path) =>
      path.slice("triggering-source/".length),
    );
    expect(fileNames.every((name) => !name.includes("/"))).toBe(true);
    const nestedHash = aggregateHashFilesContent(
      await Promise.all(
        targetPaths.map((path) => readFile(join(runnerWorkspace, path))),
      ),
    );
    const flatHash = aggregateHashFilesContent(
      await Promise.all(
        fileNames.map((name) => readFile(join(legacyRoot, name))),
      ),
    );
    expect(nestedHash).toBe(flatHash);
    if (expression === retentionEnv.CACHE_KEEP_KEY) targetHash = nestedHash;
  }
  expect(targetHash).toBeDefined();
  return targetHash!;
}

const retentionKeyFiles = [".npmrc", ".nvmrc", "package-lock.json"];

async function stageRetentionInputs(
  run: string,
  workspace: string,
  trustedSha: string,
  targetSha: string,
) {
  const bin = join(workspace, "bin");
  await mkdir(bin, { recursive: true });
  const inputs = [
    {
      commit: trustedSha,
      paths: [
        ".nvmrc",
        "scripts/ci/cache-retention.mjs",
        "scripts/ci/github-api.mjs",
      ],
      read: (path: string) => readFile(join(repository, path), "utf8"),
    },
    {
      commit: targetSha,
      paths: retentionKeyFiles,
      read: (path: string) => Promise.resolve("target-source:" + path + "\n"),
    },
  ];
  const objects = new Map<
    string,
    {
      oid: string;
      byteSize: number;
      text: string;
      isBinary: boolean;
      isTruncated: boolean;
    }
  >();
  const trees = new Map<
    string,
    { entries: { name: string; mode: number; oid: string }[] }
  >();
  for (const { commit, paths, read } of inputs) {
    for (const path of paths) {
      const text = await read(path);
      const byteSize = Buffer.byteLength(text);
      const oid = createHash("sha1")
        .update("blob " + byteSize + "\0")
        .update(text)
        .digest("hex");
      objects.set(commit + ":" + path, {
        oid,
        byteSize,
        text,
        isBinary: false,
        isTruncated: false,
      });
      const parent = posix.dirname(path);
      const key = commit + ":" + (parent === "." ? "" : parent);
      const tree = trees.get(key) ?? { entries: [] };
      tree.entries.push({ name: posix.basename(path), mode: 0o100644, oid });
      trees.set(key, tree);
    }
  }
  const withoutCheckout = join(workspace, "git-objects.json");
  await writeFile(
    withoutCheckout,
    JSON.stringify(Object.fromEntries([...objects, ...trees])),
  );
  const mockGh = join(bin, "gh");
  const executable = [
    "#!" + process.execPath,
    'const fs = require("node:fs");',
    "const [api, endpoint, methodFlag, method, inputFlag, input] = process.argv.slice(2);",
    'if (api !== "api" || endpoint !== "graphql" || methodFlag !== "--method" || method !== "POST" || inputFlag !== "--input") process.exit(2);',
    'const { variables } = JSON.parse(fs.readFileSync(input, "utf8"));',
    'const source = JSON.parse(fs.readFileSync(process.env.FAKE_GH_OBJECTS, "utf8"));',
    'const selected = Object.fromEntries(Object.entries(variables).filter(([key]) => key !== "owner" && key !== "repo").map(([key, ref]) => {',
    "  const object = source[ref];",
    '  if (process.env.FAKE_GH_CORRUPT === ref) object.text += " ";',
    "  return [key, object];",
    "}));",
    "process.stdout.write(JSON.stringify({ data: { repository: selected } }));",
  ].join("\n");
  await writeFile(mockGh, executable, { mode: 0o755 });
  const stage = (corrupt: string) =>
    execFileSync("/bin/bash", ["-c", run], {
      cwd: workspace,
      env: {
        PATH: bin + delimiter + (process.env.PATH ?? ""),
        GITHUB_REPOSITORY: "morluto/rea",
        RUNNER_TEMP: workspace,
        TRUSTED_SHA: trustedSha,
        TRIGGER_SHA: targetSha,
        FAKE_GH_OBJECTS: withoutCheckout,
        FAKE_GH_CORRUPT: corrupt,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  expect(() => stage(targetSha + ":package-lock.json")).toThrow(
    /did not match its Git object: package-lock.json/u,
  );
  for (const name of ["trusted-retention", "triggering-source"])
    await expect(access(join(workspace, name))).rejects.toMatchObject({
      code: "ENOENT",
    });
  stage("");
}

async function exerciseTrustedRetentionWithLegacyTarget(
  stagingRun: string,
  retentionRun: unknown,
  retentionEnv: Record<string, string>,
) {
  const runnerWorkspace = await createTestTempDirectory(
    "rea-ci-retention-trusted-inputs-",
  );
  const legacyTarget = join(runnerWorkspace, "triggering-source");
  const legacyRoot = join(runnerWorkspace, "legacy-root");
  const trustedSource = join(runnerWorkspace, "trusted-retention");
  const targetSha = "0123456789abcdef0123456789abcdef01234567";
  const trustedSha = "b".repeat(40);
  await stageRetentionInputs(
    stagingRun,
    runnerWorkspace,
    trustedSha,
    targetSha,
  );
  await mkdir(legacyRoot, { recursive: true });
  for (const name of retentionKeyFiles)
    await writeFile(join(legacyRoot, name), "target-source:" + name + "\n");
  const trustedHelperPath = join(
    trustedSource,
    "scripts/ci/cache-retention.mjs",
  );
  await expect(access(join(trustedSource, ".nvmrc"))).resolves.toBeUndefined();
  await expect(
    access(join(legacyTarget, "scripts/ci/cache-retention.mjs")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(trustedHelperPath)).resolves.toBeUndefined();

  const targetHash = await verifyPrefixedHashFiles(
    retentionEnv,
    runnerWorkspace,
    legacyRoot,
  );

  const prefix = z.string().min(1).parse(retentionEnv.CACHE_PREFIX);
  const keepKey = `${prefix}${targetHash}-${targetSha}`;
  const cacheFixture = {
    total_count: 4,
    actions_caches: [
      {
        id: 1,
        key: `${prefix}old`,
        created_at: "2026-10-01T00:00:00Z",
        last_accessed_at: "2026-10-01T00:00:00Z",
        size_in_bytes: 10,
        version: "a".repeat(64),
        ref: "refs/heads/main",
      },
      {
        id: 2,
        key: `${prefix}mid`,
        created_at: "2026-10-15T00:00:00Z",
        last_accessed_at: "2026-10-15T00:00:00Z",
        size_in_bytes: 20,
        version: "a".repeat(64),
        ref: "refs/heads/main",
      },
      {
        id: 3,
        key: `${prefix}new`,
        created_at: "2026-10-20T00:00:00Z",
        last_accessed_at: "2026-10-20T00:00:00Z",
        size_in_bytes: 30,
        version: "a".repeat(64),
        ref: "refs/heads/main",
      },
      {
        id: 4,
        key: keepKey,
        created_at: "2026-09-30T00:00:00Z",
        last_accessed_at: "2026-09-30T00:00:00Z",
        size_in_bytes: 40,
        version: "a".repeat(64),
        ref: "refs/heads/main",
      },
    ],
  };
  const ghPath = join(runnerWorkspace, "bin/gh");
  const ghLog = join(runnerWorkspace, "fake-gh.log");
  const cacheInput = join(runnerWorkspace, "cache-list.json");
  await mkdir(join(runnerWorkspace, "bin"), { recursive: true });
  await writeFile(cacheInput, JSON.stringify(cacheFixture));
  await writeFile(
    ghPath,
    `#!${process.execPath}\nconst fs = require("node:fs");\nconst [command, option, method, endpoint] = process.argv.slice(2);\nif (command !== "api" || option !== "--method") process.exit(2);\nfs.appendFileSync(process.env.FAKE_GH_LOG, method + " " + endpoint + "\\n");\nif (method === "GET") process.stdout.write(fs.readFileSync(process.env.FAKE_GH_CACHE_INPUT, "utf8"));\nelse if (method !== "DELETE") process.exit(2);\n`,
  );
  await chmod(ghPath, 0o755);
  expect(retentionRun).toBe(
    "node trusted-retention/scripts/ci/cache-retention.mjs",
  );
  const helperPath = join(
    runnerWorkspace,
    String(retentionRun).replace(/^node /u, ""),
  );
  const command = execFileSync(process.execPath, [helperPath], {
    cwd: runnerWorkspace,
    env: {
      PATH: join(runnerWorkspace, "bin"),
      CI_REPOSITORY: "morluto/rea",
      CACHE_PREFIX: prefix,
      CACHE_KEEP_KEY: keepKey,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_CACHE_INPUT: cacheInput,
    },
    encoding: "utf8",
  });
  const requests = await readFile(ghLog, "utf8");
  expect(JSON.parse(command)).toEqual({
    dryRun: false,
    families: [{ prefix, deleteCount: 1, deleteBytes: 10 }],
    npmDuplicateDeleteCount: 0,
    npmDuplicateDeleteBytes: 0,
  });
  const calls = requests.trim().split("\n");
  expect(calls).toHaveLength(2);
  const [listing, deletion] = calls;
  expect(listing).toMatch(/^GET /u);
  const endpoint = new URL(
    listing!.slice("GET ".length),
    "https://example.test",
  );
  expect(endpoint.pathname).toBe("/repos/morluto/rea/actions/caches");
  expect(Object.fromEntries(endpoint.searchParams)).toEqual({
    per_page: "100",
    page: "1",
    sort: "created_at",
    direction: "desc",
    key: prefix,
  });
  expect(deletion).toBe("DELETE repos/morluto/rea/actions/caches/1");
}

function expectNpmCacheRouting(action: Awaited<ReturnType<typeof readAction>>) {
  const { steps } = action.runs;
  const policy = steps.find((step) => step.id === "context");
  if (!policy) throw new Error("Missing npm cache context");
  expect(stepConditionValue(policy.if ?? "true", {})).toBe(true);
  const caches = steps.filter(
    ({ uses }) =>
      uses?.startsWith("actions/cache@") || uses?.startsWith("actions/cache/"),
  );
  expect(caches).toHaveLength(2);
  for (const cache of caches) {
    expect(steps.indexOf(cache)).toBeGreaterThan(steps.indexOf(policy));
    expect(cache.with).toMatchObject({
      path: "${{ steps.context.outputs.path }}",
      key: "${{ steps.context.outputs.key }}",
    });
    expect(cache.with?.["restore-keys"]).toBe(
      cache.uses?.startsWith("actions/cache/restore@")
        ? "${{ steps.context.outputs.restore-key }}"
        : undefined,
    );
  }
  const writer = caches.find(({ uses }) => uses?.startsWith("actions/cache@"));
  const revision = writer?.uses?.split("@")[1];
  expect(revision).toMatch(/^[0-9a-f]{40}$/u);

  for (const allowed of ["true", "false", ""]) {
    for (const save of ["true", "false", "", "yes"]) {
      const selected = (success: boolean) =>
        caches
          .filter((step) =>
            stepConditionValue(policyExpression(step.if ?? "true"), {
              steps: { context: { outputs: { "can-save": allowed } } },
              inputs: { save },
              success: () => success,
              always: () => true,
            }),
          )
          .map((step) => step.uses);
      const write = allowed === "true" && save === "true";
      const expected = write ? "actions/cache" : "actions/cache/restore";
      const label = `can-save=${allowed}, save=${save}`;
      expect(selected(true), label).toEqual([`${expected}@${revision}`]);
      expect(selected(false), label).toEqual([]);
    }
  }
  return policy;
}

describe("hosted npm download-cache policy", () => {
  it("only allows shared writes for trusted original default-branch events", async () => {
    const action = await readAction();
    const policy = action.runs.steps.find((step) => step.id === "context");
    const command = z.string().parse(policy?.run);

    const outputDirectory = await createTestTempDirectory(
      "rea-ci-cache-policy-",
    );
    const npmStub = join(outputDirectory, "npm");
    await writeFile(
      npmStub,
      String.raw`#!/bin/sh
printf '%s\n' 'C:\Users\runner with spaces\AppData\Local\npm-cache'
`,
    );
    await chmod(npmStub, 0o755);

    for (const [event, ref, defaultBranch, expected] of [
      ["push", "refs/heads/main", "main", "true"],
      ["schedule", "refs/heads/main", "main", "true"],
      ["workflow_dispatch", "refs/heads/main", "main", "true"],
      ["push", "refs/heads/stable", "stable", "true"],
      ["pull_request", "refs/heads/main", "main", "false"],
      ["pull_request_target", "refs/heads/main", "main", "false"],
      ["workflow_call", "refs/heads/main", "main", "false"],
      ["push", "refs/heads/feature/cache", "main", "false"],
      ["push", "refs/heads/main", "stable", "false"],
      ["push", "refs/heads/main", "", "false"],
    ]) {
      const outputPath = join(
        outputDirectory,
        `policy-${Date.now()}-${Math.random()}`,
      );
      execFileSync("bash", ["-euo", "pipefail", "-c", command], {
        env: {
          ...process.env,
          PATH: `${outputDirectory}${delimiter}${process.env.PATH ?? ""}`,
          GITHUB_EVENT_NAME: event,
          GITHUB_REF: ref,
          GITHUB_OUTPUT: outputPath,
          DEFAULT_BRANCH: defaultBranch,
          LOCKFILES_HASH: "lock-hash",
          RUNNER_OS: "Windows",
        },
      });
      const lines = (await readFile(outputPath, "utf8")).split(/\r?\n/u);
      for (const [name, value] of Object.entries({
        "can-save": expected,
        path: String.raw`C:\Users\runner with spaces\AppData\Local\npm-cache`,
        key: `npm-download-Windows-${process.arch}-locked-v1-lock-hash`,
        "restore-key": `npm-download-Windows-${process.arch}-`,
      })) {
        expect(lines.filter((line) => line.startsWith(`${name}=`))).toEqual([
          `${name}=${value}`,
        ]);
      }
    }
  });

  it("keeps platform fallback keys for readers except on macOS ARM64", async () => {
    const action = await readAction();
    const command = z
      .string()
      .parse(action.runs.steps.find((step) => step.id === "context")?.run);
    const outputDirectory = await createTestTempDirectory(
      "rea-ci-cache-platform-",
    );
    const npmStub = join(outputDirectory, "npm");
    const nodeStub = join(outputDirectory, "node");
    await writeFile(npmStub, "#!/bin/sh\nprintf '%s\\n' /npm-cache\n");
    await writeFile(
      nodeStub,
      "#!/bin/sh\nprintf '%s\\n' \"$TEST_CACHE_ARCH\"\n",
    );
    await chmod(npmStub, 0o755);
    await chmod(nodeStub, 0o755);
    for (const [platform, arch, key, restoreKey, reportsOnly = "false"] of [
      ["macOS", "arm64", "npm-download-macOS-arm64-locked-v1-lock-hash", ""],
      [
        "macOS",
        "x64",
        "npm-download-macOS-x64-locked-v1-lock-hash",
        "npm-download-macOS-x64-",
      ],
      [
        "Linux",
        "arm64",
        "npm-download-Linux-arm64-locked-v1-lock-hash",
        "npm-download-Linux-arm64-",
      ],
      [
        "Linux",
        "arm64",
        "npm-download-reports-Linux-arm64-locked-v1-lock-hash",
        "npm-download-reports-Linux-arm64-",
        "true",
      ],
      [
        "Linux",
        "x64",
        "npm-download-Linux-x64-locked-v1-lock-hash",
        "npm-download-Linux-x64-",
      ],
    ]) {
      const output = join(
        outputDirectory,
        `${platform}-${arch}-${reportsOnly}`,
      );
      execFileSync("bash", ["-euo", "pipefail", "-c", command], {
        env: {
          ...process.env,
          PATH: outputDirectory + delimiter + (process.env.PATH ?? ""),
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_REF: "refs/pull/1/merge",
          GITHUB_OUTPUT: output,
          DEFAULT_BRANCH: "main",
          LOCKFILES_HASH: "lock-hash",
          RUNNER_OS: platform,
          TEST_CACHE_ARCH: arch,
          REPORTS_ONLY: reportsOnly,
        },
      });
      const lines = (await readFile(output, "utf8")).trimEnd().split(/\r?\n/u);
      expect(lines).toEqual([
        "can-save=false",
        "path=/npm-cache",
        "key=" + key,
        "restore-key=" + restoreKey,
      ]);
    }
  });

  it("uses a lockfile-, npmrc-, OS-, and runtime-architecture-scoped download cache", async () => {
    const action = await readAction();
    const policy = expectNpmCacheRouting(action);
    expect(action.inputs?.save?.default).toBe("false");
    expect(action.inputs?.["reports-only"]?.default).toBe("false");
    expect(policy.env?.REPORTS_ONLY).toBe("${{ inputs.reports-only }}");
    expect(action.outputs["can-save"]?.value).toBe(
      "${{ steps.context.outputs.can-save }}",
    );
    expect(action.outputs.path?.value).toBe(
      "${{ steps.context.outputs.path }}",
    );
    expect(policy.env?.DEFAULT_BRANCH).toBe(
      "${{ github.event.repository.default_branch }}",
    );
    expect(policy.env?.LOCKFILES_HASH).toBe(
      "${{ hashFiles('package-lock.json', 'npm-shrinkwrap.json', '.npmrc') }}",
    );
  });

  it("pairs npm caches with preceding Node setup and preserves conditions", async () => {
    let npmCacheSteps = 0;

    for (const { file, workflow } of workflows) {
      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        const steps = job.steps ?? [];
        for (let index = 0; index < steps.length; index++) {
          const step = steps[index];
          if (
            typeof step?.uses === "string" &&
            step.uses.startsWith("actions/setup-node@")
          ) {
            expect(step.with).not.toHaveProperty("cache", "npm");
            expect(step.with).toMatchObject({ "package-manager-cache": false });
          }
          if (step?.uses !== "./.github/actions/npm-cache") continue;
          npmCacheSteps++;
          const setup = steps
            .slice(0, index)
            .findLast(
              (candidate) =>
                typeof candidate.uses === "string" &&
                candidate.uses.startsWith("actions/setup-node@"),
            );
          expect(
            setup,
            `${file}:${jobName} npm cache action requires preceding setup-node`,
          ).toBeDefined();
          expect(step.if).toBe(setup?.if);
          const npmCiIndex = steps.findIndex(
            (candidate, candidateIndex) =>
              candidateIndex > index &&
              typeof candidate.run === "string" &&
              candidate.run
                .split("\n")
                .some(
                  (line) => line === "npm ci" || line === "corepack npm ci",
                ),
          );
          expect(
            npmCiIndex,
            `${file}:${jobName} retains npm ci after cache`,
          ).toBeGreaterThan(index);
        }
      }
    }

    expect(npmCacheSteps).toBeGreaterThan(0);
  });
});

it("reports a cache hit only for an exact match of the selected cache", async () => {
  const action = await readAction();
  const hit = z.string().parse(action.outputs["cache-hit"]?.value);
  const caches = action.runs.steps.filter((step) =>
    step.uses?.startsWith("actions/cache"),
  );
  for (const selected of caches) {
    for (const value of ["true", "false", ""]) {
      const steps = Object.fromEntries(
        caches.map((step) => [
          z.string().parse(step.id),
          { outputs: { "cache-hit": step === selected ? value : "" } },
        ]),
      );
      expect(evaluatePolicy(hit, { steps })).toBe(value === "true");
    }
  }
});

it("keeps npm audits on the build and shards on other platforms", () => {
  const ci = workflows.find(({ file }) => file === "ci.yml")?.workflow;
  const jobs = ci?.jobs;
  const build = jobs?.build;
  const install = build?.steps?.find((step) => step.run === "npm ci");
  expect(install).toBeDefined();
  expect(install).not.toHaveProperty("env.npm_config_audit");
  const outputs = z
    .object({ npm_os: z.string(), npm_arch: z.string() })
    .parse(build?.outputs);
  const runner = { os: "Linux", arch: "ARM64" };
  const platform = {
    npm_os: evaluatePolicy(outputs.npm_os, { runner }),
    npm_arch: evaluatePolicy(outputs.npm_arch, { runner }),
  };
  for (const name of ["test-shard", "test-shard-broad"]) {
    const shard = jobs?.[name];
    expect(shard?.needs).toContain("build");
    const step = shard?.steps?.find((entry) => entry.run === "npm ci");
    const { npm_config_audit: audit } = z
      .object({ npm_config_audit: z.string() })
      .parse(step?.env);
    const enabled = (os: string, arch: string, buildOutputs = platform) =>
      evaluatePolicy(audit, {
        runner: { os, arch },
        needs: { build: { outputs: buildOutputs } },
      });
    expect(enabled("Linux", "ARM64")).toBe(false);
    expect(enabled("Linux", "X64")).toBe(true);
    expect(enabled("Windows", "ARM64")).toBe(true);
    expect(enabled("Linux", "ARM64", { npm_os: "", npm_arch: "" })).toBe(true);
  }
});

const expectSnapshotPolicy = (
  job: string,
  id: string,
  conditions: {
    restore: unknown;
    context: unknown;
    check: unknown;
    stage: unknown;
    save: unknown;
  },
) => {
  const stage = z.string().parse(conditions.stage);
  const save = z.string().parse(conditions.save);
  for (const outcome of ["success", "failure", "skipped"]) {
    const steps = { "stage-static": { outcome } };
    expect(evaluatePolicy(save, { steps, success: () => true })).toBe(
      outcome === "success",
    );
  }
  for (const [tier, code] of [
    ["full", true],
    ["fast", true],
    ["fast", false],
    ["warm", true],
  ] as const) {
    if (job === "static-deep" && tier !== "full") continue;
    const needs = { changes: { outputs: { tier, code: String(code) } } };
    for (const step of ["restore", "context", "check"] as const) {
      const condition = z.string().parse(conditions[step] ?? "true");
      expect(
        evaluatePolicy(condition, { needs, success: () => true }),
        `${step} with tier=${tier}, code=${code}`,
      ).toBe(code);
    }
    for (const [success, allowed, recorded] of [
      [true, true, true],
      [false, true, true],
      [true, false, true],
      [true, true, false],
    ] as const) {
      for (const hit of ["", "false", "true"]) {
        expect(
          evaluatePolicy(stage, {
            success: () => success,
            needs,
            steps: {
              "npm-cache": { outputs: { "can-save": String(allowed) } },
              "static-context": {
                outcome: !code ? "skipped" : recorded ? "success" : "failure",
              },
              [id]: { outputs: { "cache-hit": hit } },
            },
          }),
          `stage with tier=${tier}, code=${code}, success=${success}, allowed=${allowed}, recorded=${recorded}, hit=${JSON.stringify(hit)}`,
        ).toBe(code && success && allowed && recorded && hit !== "true");
      }
    }
  }
};

it.each([
  ["static", "npm run check:ci:fast"],
  ["static-deep", "npm run check:ci:deep:job"],
] as const)(
  "shares static task snapshots in %s only after successful validation",
  (job, command) => {
    const id = "static-cache";
    const ci = workflows.find(({ file }) => file === "ci.yml");
    const target = ci?.workflow.jobs?.[job];
    const steps = target?.steps ?? [];
    const taskCache = ".cache/ci-build-cache/";
    const path = taskCache + "\n${{ env.REA_TSRS_TYPECHECK_CACHE }}";
    expect(target?.env?.REA_TSRS_TYPECHECK_CACHE).toBe(
      job === "static" ? ".cache/ci-typecheck" : undefined,
    );
    const restore = steps.find((step) => step.id === id);
    if (!restore) throw new Error(`Missing ${id} restore in ${job}`);
    expect(restore.uses).toMatch(/^actions\/cache\/restore@/u);
    expect(restore.with?.path).toBe(path);
    const prefix = z.string().min(1).parse(restore.with?.["restore-keys"]);
    expect(prefix).not.toContain("github.sha");
    expect(restore.with?.key).toBe(prefix + "${{ github.sha }}");

    const saves = steps.filter(
      (step) =>
        step.uses?.startsWith("actions/cache/save@") &&
        step.with?.path === path,
    );
    expect(saves).toHaveLength(1);
    const save = saves[0]!;
    expect(save.with?.key).toBe(
      `\${{ steps.${id}.outputs.cache-primary-key }}`,
    );
    expect(
      steps.find((step) => step.uses === "./.github/actions/npm-cache")?.id,
    ).toBe("npm-cache");

    const check = steps.findIndex((step) => step.run === command);
    const hydrate = steps[steps.indexOf(restore) + 1];
    expect(hydrate?.if).toBe(
      "steps.static-cache.outputs.cache-matched-key != ''",
    );
    expect(hydrate?.run).toContain(`cp -R ${taskCache}. .turbo/cache/`);
    const context = steps.findIndex((step) => step.id === "static-context");
    expect(context).toBeGreaterThan(steps.indexOf(restore) + 1);
    expect(check).toBeGreaterThan(context);
    const stage = steps.findIndex((step) => step.id === "stage-static");
    expect(stage).toBeGreaterThan(check);
    expect(stage).toBeLessThan(steps.indexOf(save));
    expect(steps[stage]).toMatchObject({
      "continue-on-error": true,
      run: "node scripts/ci/portable-build-cache.mjs static .cache/static-checks/static-task-context.json",
    });
    expect(steps[check]?.["continue-on-error"] ?? false).toBe(false);
    expectSnapshotPolicy(job, id, {
      restore: restore.if,
      context: steps[context]?.if,
      check: steps[check]?.if,
      stage: steps[stage]?.if,
      save: save.if,
    });
    expect(
      steps.find((step) => step.run === "node scripts/ci/cache-retention.mjs"),
    ).toBeUndefined();
  },
);

it("prepares test artifacts once and checks unused code only for code builds", async () => {
  const ci = workflows.find(({ file }) => file === "ci.yml");
  const steps = ci?.workflow.jobs?.build?.steps ?? [];
  const prepare = "node --run test:prepare";
  const combined = prepare + " -- knip --continue=dependencies-successful";
  const builds = steps.filter(
    (step) =>
      typeof step.run === "string" &&
      (step.run.startsWith(prepare) || /\bknip\b/u.test(step.run)),
  );
  expect(builds.map((step) => step.run)).toEqual([combined, prepare]);
  for (const step of builds)
    expect(step["continue-on-error"] ?? false).toBe(false);
  for (const tier of ["fast", "warm", "full"]) {
    for (const code of [true, false]) {
      const needs = { changes: { outputs: { tier, code: String(code) } } };
      const selected = builds.filter((step) =>
        stepConditionValue(z.string().parse(step.if), { needs }),
      );
      expect(selected.map((step) => step.run)).toEqual([
        code ? combined : prepare,
      ]);
    }
  }
  expect(JSON.parse(await readFile("turbo.json", "utf8"))).toMatchObject({
    tasks: { knip: { dependsOn: expect.arrayContaining(["compile"]) } },
  });
  expect(
    steps.some((step) => step.with?.path === "node_modules/.cache/knip"),
  ).toBe(false);
  expect(
    steps.some((step) => step.run === "node scripts/ci/cache-retention.mjs"),
  ).toBe(false);
});

it("deletes superseded caches only from the trusted follow-up workflow", async () => {
  const workflow = z
    .object({
      on: z.object({
        workflow_run: z.object({
          workflows: z.array(z.literal("CI")),
          types: z.array(z.literal("completed")),
          branches: z.array(z.literal("main")),
        }),
        workflow_call: z.unknown().optional(),
        pull_request: z.unknown().optional(),
      }),
      permissions: z.record(z.string(), z.string()),
      jobs: z.record(
        z.string(),
        z.object({
          if: z.string(),
          "runs-on": z.literal("ubuntu-latest"),
          permissions: z.record(z.string(), z.string()).optional(),
          steps: z.array(z.record(z.string(), z.unknown())),
        }),
      ),
    })
    .parse(
      workflows.find(({ file }) => file === "cache-retention.yml")?.workflow,
    );
  expect(workflow.on.workflow_call).toBeUndefined();
  expect(workflow.on.pull_request).toBeUndefined();
  expect(workflow.permissions).toEqual({ contents: "read" });
  const job = workflow.jobs.retain;
  expect(job?.permissions).toEqual({
    contents: "read",
    actions: "write",
  });
  assertRetentionPolicy(z.string().parse(job?.if));
  const steps = job?.steps ?? [];
  expect(steps.some((step) => step.run === "npm ci")).toBe(false);
  const staging = steps.find(
    (step) => step.name === "Load and verify exact cache retention inputs",
  );
  expect(staging?.env).toEqual({
    GH_TOKEN: "${{ github.token }}",
    TRUSTED_SHA: "${{ github.workflow_sha }}",
    TRIGGER_SHA: "${{ github.event.workflow_run.head_sha }}",
  });
  const stagingRun = z.string().parse(staging?.run);
  expect(staging?.["continue-on-error"]).toBeUndefined();
  const setupNode = steps.find(
    (step) =>
      typeof step.uses === "string" &&
      step.uses.startsWith("actions/setup-node@"),
  );
  expect(setupNode?.with).toMatchObject({
    "node-version-file": "trusted-retention/.nvmrc",
  });
  const retention = steps.find(
    (step) =>
      step.run === "node trusted-retention/scripts/ci/cache-retention.mjs",
  );
  expect(retention).toBeDefined();
  const retentionEnv = z.record(z.string(), z.string()).parse(retention?.env);
  expect(retentionEnv.CACHE_PREFIX).toBe("rea-static-v1-Linux-ARM64-");
  expect(retentionEnv.CACHE_PORTABLE_PREFIX).toBe(
    "rea-portable-build-v2-${{ runner.os }}-${{ runner.arch }}-",
  );
  expect(retentionEnv.CACHE_PORTABLE_ARM64_PREFIX).toBe(
    "rea-portable-build-v2-${{ runner.os }}-ARM64-",
  );
  expect(retentionEnv.CACHE_WINDOWS_BUILD_PREFIX).toBe(
    "rea-windows-build-v1-Windows-X64-",
  );
  expect(retentionEnv.DEDUPE_NPM_DOWNLOADS).toBe("true");
  expect(retentionEnv.GH_TOKEN).toBe("${{ github.token }}");

  if (process.platform !== "win32")
    await exerciseTrustedRetentionWithLegacyTarget(
      stagingRun,
      retention?.run,
      retentionEnv,
    );
  const ci = workflows.find(({ file }) => file === "ci.yml")?.workflow;
  if (ci === undefined) throw new Error("Missing CI workflow");
  expect(ci.permissions).toMatchObject({ contents: "read" });
  for (const permissions of [
    ci.permissions,
    ...Object.values(ci.jobs ?? {}).map((job) => job.permissions),
  ]) {
    expect(permissions).not.toBe("write-all");
    expect(permissions ?? {}).not.toHaveProperty("actions", "write");
  }
  const staticSteps = ci.jobs?.static?.steps ?? [];
  const deepSteps = ci.jobs?.["static-deep"]?.steps ?? [];
  const publishedKey = (steps: typeof deepSteps, id: string) =>
    z
      .string()
      .parse(
        z
          .record(z.string(), z.unknown())
          .parse(steps.find((step) => step.id === id)?.with).key,
      );
  const savedOnThisRun = "${{ github.event.workflow_run.head_sha }}";
  const deepPrefix = "rea-static-deep-v1-${{ runner.os }}-${{ runner.arch }}-";
  const targetSourceKey = (steps: typeof deepSteps, id: string) =>
    publishedKey(steps, id)
      .replaceAll("${{ github.sha }}", savedOnThisRun)
      .replaceAll("hashFiles('", "hashFiles('triggering-source/")
      .replaceAll(", '", ", 'triggering-source/");
  const onStaticRunner = (key: string) =>
    key.replace("${{ runner.os }}-${{ runner.arch }}", "Linux-ARM64");
  const fastStaticKey = onStaticRunner(
    targetSourceKey(staticSteps, "static-cache"),
  );
  expect(retentionEnv.CACHE_KEEP_KEY).toBe(fastStaticKey);
  const staticPrefix = z.string().min(1).parse(retentionEnv.CACHE_PREFIX);
  expect(fastStaticKey.startsWith(staticPrefix)).toBe(true);
  expect(retentionEnv.CACHE_DEEP_PREFIX).toBe(onStaticRunner(deepPrefix));
  expect(retentionEnv.CACHE_DEEP_KEEP_KEY).toBe(
    onStaticRunner(targetSourceKey(deepSteps, "static-cache")),
  );
  expect(retentionEnv).not.toHaveProperty("CACHE_DEEP_ARM64_PREFIX");
  expect(retentionEnv).not.toHaveProperty("CACHE_DEEP_ARM64_KEEP_KEY");
  expect(publishedKey(deepSteps, "static-cache").startsWith(deepPrefix)).toBe(
    true,
  );
  expect(
    Object.keys(retentionEnv).some((key) => key.startsWith("CACHE_KNIP")),
  ).toBe(false);
  const inputs = "hashFiles('.nvmrc', '.npmrc', 'package-lock.json')";
  for (const steps of [staticSteps, deepSteps]) {
    const key = publishedKey(steps, "static-cache");
    expect(key).toContain(inputs);
    expect(key.endsWith("${{ github.sha }}")).toBe(true);
  }
  expect(ci.jobs?.["static-deep"]).toHaveProperty(
    "runs-on",
    "ubuntu-24.04-arm",
  );
});

const windowsNativeBuild = () =>
  workflows.find(({ file }) => file === "ci.yml")?.workflow.jobs?.[
    "windows-native-build"
  ];
const windowsNativeKey = () =>
  windowsNativeBuild()?.steps?.find((step) => step.id === "windows-native-key");

it("keys Windows native builds on their package inputs and the 23:23 UTC sweep", async () => {
  const run = z.string().parse(windowsNativeKey()?.run);
  const root = await createTestTempDirectory("rea-windows-cache-key-");
  const output = join(root, "output");
  const scripts = {
    "build:windows-native": "node scripts/build-windows-native.mjs",
    "verify:windows-native:artifact":
      "node scripts/verify-windows-native-artifact.mjs",
    lint: "first",
  };
  const manifest = { version: "1.0.0", scripts };
  const key = async (
    instant: string,
    overrides: NodeJS.ProcessEnv = {},
    pkg: unknown = manifest,
  ) => {
    await writeFile(join(root, "package.json"), JSON.stringify(pkg));
    await writeFile(output, "");
    const clock = 'date() { test "$*" = "-u +%s" && echo "$TEST_EPOCH"; }';
    execFileSync("bash", ["-euo", "pipefail", "-c", `${clock}\n${run}`], {
      cwd: root,
      env: {
        ...process.env,
        GITHUB_OUTPUT: output,
        TEST_EPOCH: String(Date.parse(instant) / 1000),
        RUNNER_OS: "Linux",
        RUNNER_ARCH: "ARM64",
        ImageOS: "ubuntu",
        ImageVersion: "1",
        SOURCE_HASH: "source",
        ...overrides,
      },
    });
    return (await readFile(output, "utf8")).trim();
  };
  const sweep = "2026-12-31T23:23:00Z";
  const current = await key(sweep);
  expect(current).toMatch(
    /^key=rea-windows-native-v5-Linux-ARM64-ubuntu-1-\d+-source-[0-9a-f]{64}$/u,
  );
  expect(await key("2026-12-31T23:22:59Z")).not.toBe(current);
  expect(await key("2027-01-01T00:00:00Z")).toBe(current);
  expect(await key("2027-01-01T23:22:59Z")).toBe(current);
  expect(await key("2027-01-01T23:23:00Z")).not.toBe(current);
  for (const input of ["ImageOS", "ImageVersion", "SOURCE_HASH"])
    expect(await key(sweep, { [input]: "changed" })).not.toBe(current);
  expect(await key(sweep, {}, { ...manifest, version: "1.0.1" })).not.toBe(
    current,
  );
  const withScript = (changes: Record<string, string>) =>
    key(sweep, {}, { ...manifest, scripts: { ...scripts, ...changes } });
  expect(await withScript({ lint: "second" })).toBe(current);
  for (const name of [
    "prebuild:windows-native",
    "build:windows-native",
    "postbuild:windows-native",
    "verify:windows-native:artifact",
  ]) {
    const custom = { [name]: "npm run lint" };
    const indirect = await withScript(custom);
    expect(indirect).not.toBe(current);
    expect(await withScript({ ...custom, lint: "second" })).not.toBe(indirect);
  }
});

it("stages only the current build plan once for a cross-run cache miss", async () => {
  const action = await readAction(
    join(repository, ".github/actions/portable-build-cache/action.yml"),
  );
  const caches = action.runs.steps.filter((step) =>
    step.uses?.startsWith("actions/cache"),
  );
  expect(caches.map((step) => step.with?.path)).toEqual([
    ".cache/ci-build-cache/",
    ".cache/ci-build-cache/",
  ]);
  const needsSnapshot = z
    .string()
    .parse(action.outputs["needs-snapshot"]?.value);
  const build = workflows.find(({ file }) => file === "ci.yml")?.workflow.jobs
    ?.build;
  const stages = build?.steps?.filter((step) =>
    String(step.run).includes("portable-build-cache.mjs snapshot"),
  );
  expect(stages).toHaveLength(2);
  expect(stages?.[1]?.run).toBe(stages?.[0]?.run);
  for (const [save, hit, artifact, expected] of [
    ["true", "", "", true],
    ["true", "false", "", true],
    ["true", "true", "", false],
    ["false", "", "", false],
    ["true", "", "rea-build-cache", false],
  ] as const) {
    const needed = evaluatePolicy(needsSnapshot, {
      inputs: { save, build_cache_artifact: artifact },
      steps: { shared: { outputs: { "cache-hit": hit } } },
    });
    for (const outcome of ["skipped", "success"]) {
      const steps = {
        "portable-cache": { outputs: { "needs-snapshot": String(needed) } },
        "stage-portable": { outcome },
      };
      expect(evaluatePolicy(String(stages?.[1]?.if), { steps })).toBe(
        expected && outcome === "skipped",
      );
    }
  }
});

it("shares the portable build cache for confirmed Windows tests", () => {
  const ci = workflows.find(({ file }) => file === "ci.yml");
  const jobs = ci?.workflow.jobs;
  const portableCache = jobs?.build?.steps?.filter(
    (step) =>
      step.name === "Stage current portable build task cache" ||
      step.with?.name === "rea-build-cache",
  );
  expect(portableCache).toHaveLength(2);
  for (const [selection, expected] of [
    ["", false],
    ["selected test inventory", true],
  ] as const) {
    const context = {
      needs: { changes: { outputs: { build_cache: "false", apple: "false" } } },
      steps: {
        "apple-tests": { outputs: { apple: "" } },
        "windows-tests": { outputs: { selection } },
      },
    };
    expect(
      portableCache?.map((step) => evaluatePolicy(String(step.if), context)),
    ).toEqual([expected, expected]);
  }
});

it("restores npm downloads in the Windows client checkout", async () => {
  const entry = workflows.find(
    (item) => item.file === "real-client-registration.yml",
  );
  const steps = entry?.workflow.jobs?.["opencode-windows"]?.steps ?? [];
  const checkout = steps.find((step) =>
    step.uses?.startsWith("actions/checkout@"),
  )?.with;
  const rules = z.string().parse(checkout?.["sparse-checkout"]);
  const root = await createTestTempDirectory("rea-windows-client-checkout-");
  const action = ".github/actions/npm-cache/action.yml";
  expect(
    await sparseCheckoutFiles(root, workflowCheckoutRules(rules, { env: {} }), [
      action,
    ]),
  ).toEqual([action]);
  expect(steps.map((step) => step.uses)).toContain(
    "./.github/actions/npm-cache",
  );
});

it("keeps the JVM build, Java fixtures and named suites in each matrix checkout", async () => {
  const patches = await trackedWorkflowFiles("patches");
  for (const [file, job] of [
    ["real-jvm-archives.yml", "archive-selection"],
    ["real-jvm-class-identity.yml", "class-identity"],
    ["real-jvm-source.yml", "source"],
  ] as const) {
    const entry = workflows.find((item) => item.file === file);
    const steps = entry?.workflow.jobs?.[job]?.steps ?? [];
    const checkout = steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )?.with;
    expect(checkout?.["sparse-checkout-cone-mode"], file).toBe(false);
    const rules = z.string().parse(checkout?.["sparse-checkout"]);
    const requested = new Set(
      steps.flatMap((step) =>
        typeof step.run === "string"
          ? (step.run.match(/\btests\/[\w./-]+\.(?:java|test\.ts)\b/gu) ?? [])
          : [],
      ),
    );
    expect(requested.size > 0, file).toBe(job !== "source");
    const inputs = [
      ".github/actions/npm-cache/action.yml",
      ".agents/skills/reverse-engineer-anything/SKILL.md",
      "package-lock.json",
      ...patches,
      "bridge/process/ProcessRunTokenReader.swift",
      "native/windows/src/addon.cc",
      "scripts/prepare.mjs",
      "scripts/lib/verifier-source-loader.mjs",
      "src/main.ts",
      "src/application/java/JvmDebugMetadataService.ts",
      "tsconfig.build.json",
      "turbo.json",
      ...requested,
    ];
    const verifiers = [
      "scripts/verify-jvm.mjs",
      "scripts/verify-windows-native-artifact.mjs",
    ];
    const fetcher = "scripts/verify/jvm/fetch-vineflower.sh";
    const support = [
      "src/domain/desktop/zipArchive.fixture.ts",
      "tests/ciTestSequencer.ts",
      "tests/processOwnershipRunner.ts",
      "tests/fixtures/javaClassFile.ts",
      "tests/fixtures/jvmDebugClass.ts",
      "tests/fixtures/localToolsMcp.ts",
      "tests/fixtures/shellStub.ts",
      "tests/support/cli/cliFixture.ts",
      "tests/support/testDeadlines.ts",
    ];
    const root = await createTestTempDirectory("rea-jvm-checkout-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...inputs,
      ...support,
      ...verifiers,
      fetcher,
      "scripts/verify-packet-capture.mjs",
      ".cursor-plugin/plugin.json",
      ".github/workflows/ci.yml",
      "licenses/npm-dependencies.txt",
      "tests/support/analysis-efficiency/corpus.json",
      "CHANGELOG.md",
      "assets/rea-plugin.png",
      "docs/releases/notes.json",
      "scripts/verify/advertised-schemas/tools/example.json",
      "scripts/ci/plan.mjs",
      "scripts/fixtures/browser-network-site.mjs",
      "scripts/verify/clients/workspace.mjs",
      "scripts/test-website.py",
      "tests/fixtures/pcap/example.ts",
      "tests/fixtures/javaClassFile.test.ts",
      "tests/support/cli/unrelated.test.ts",
      "tests/conformance/unrelated.ts",
      "website/worker.mjs",
      "src/adb/AdbCommand.test.ts",
      "tests/acceptance/applications/unrelated.test.ts",
    ]);
    inputs.push(...(job === "source" ? verifiers : support));
    if (job !== "archive-selection") inputs.push(fetcher);
    expect(selected, file).toEqual(inputs.toSorted());
  }
});

it("keeps Windows build and verifier inputs in every standalone native checkout", async () => {
  const nativeFiles = await trackedWorkflowFiles("native/windows");
  expect(nativeFiles.length).toBeGreaterThan(0);
  const inputs = [
    ".gitattributes",
    ".npmrc",
    ".nvmrc",
    "package.json",
    ".github/actions/windows-cross-compiler/action.yml",
    ".github/actions/ubuntu-archive/action.yml",
    ".github/actions/host-apt-packages/action.yml",
    ...nativeFiles,
    "src/domain/dosMz.test.ts",
    "src/domain/peCoffHeader.test.ts",
    "src/domain/peOptionalHeader.test.ts",
    "src/domain/peSectionHeader.test.ts",
    "src/domain/windowsNativeArtifact.test.ts",
    ...(await scriptImportClosure([
      "scripts/build-windows-native.mjs",
      "scripts/verify-windows-native-artifact.mjs",
    ])),
  ];
  const inspection = "tests/fixtures/windows-native-inspection-failure.cc";
  const boundary = "tests/fixtures/windows/processBoundary.cc";
  const { SOURCE_HASH } = z
    .object({ SOURCE_HASH: z.string() })
    .parse(windowsNativeKey()?.env);
  const patterns = Array.from(
    SOURCE_HASH.matchAll(/'([^']+)'/gu),
    (match) => match[1]!,
  );
  for (const path of [...inputs, inspection, boundary])
    expect(
      patterns.some((pattern) => posix.matchesGlob(path, pattern)),
      path,
    ).toBe(path !== "package.json");
  const sourceRules = patterns
    .filter((path) => path.startsWith("src/"))
    .map((path) => "/" + path)
    .toSorted();
  for (const [file, job, ...fixtures] of [
    ["ci.yml", "windows-native-build", inspection, boundary],
    ["real-android-metadata.yml", "windows-native"],
    ["real-client-registration.yml", "opencode-windows-native"],
    ["real-cutter.yml", "windows-native-artifact"],
    ["real-ghidra-windows.yml", "native-artifact", boundary],
    ["real-jvm-source.yml", "windows-native"],
  ] as const) {
    const entry = workflows.find((item) => item.file === file);
    const steps = entry?.workflow.jobs?.[job]?.steps;
    const checkout = steps?.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    )?.with;
    expect(checkout?.["sparse-checkout-cone-mode"], file).toBe(false);
    const rules = z.string().parse(checkout?.["sparse-checkout"]);
    expect(
      rules
        .split("\n")
        .filter((rule) => rule.startsWith("/src/"))
        .toSorted(),
      file,
    ).toEqual(sourceRules);
    const root = await createTestTempDirectory("rea-windows-checkout-");
    const selected = await sparseCheckoutFiles(root, rules, [
      ...inputs,
      inspection,
      boundary,
      "scripts/prepare.mjs",
      "scripts/lib/test-projects.mjs",
      ".github/actions/npm-cache/action.yml",
      "src/domain/unrelated.ts",
      "src/domain/unrelated.test.ts",
      "src/kernel/unrelated.ts",
      "src/domain/sqlite/other.ts",
      "tests/fixtures/temporaryDirectory.ts",
      "website/worker.mjs",
    ]);
    expect(selected, file).toEqual([...inputs, ...fixtures].toSorted());
  }
});

it("skips unused Windows fixture builds only on selected PR cache misses", () => {
  const native = windowsNativeBuild();
  const steps = native?.steps ?? [];
  const controlsOnly = z.string().parse(native?.env?.WINDOWS_CONTROLS_ONLY);
  const builds = steps.filter(
    (step) =>
      step.run ===
        "node scripts/build-windows-native.mjs --inspection-fixture" ||
      step.name === "Build Windows process boundary fixture",
  );
  expect(builds).toHaveLength(2);
  const verify = steps.find(
    (step) => step.name === "Verify cross-built Windows test fixtures",
  );
  for (const [event, mode, curated, hit, build, check] of [
    ["pull_request", "selected", "false", "", false, false],
    ["pull_request", "selected", "false", "false", false, false],
    ["pull_request", "selected", "false", "true", false, true],
    ["pull_request", "selected", "true", "", true, true],
    ["pull_request", "selected", "true", "true", false, true],
    ["pull_request", "selected", "", "", true, true],
    ["pull_request", "full", "false", "", true, true],
    ["pull_request", "", "false", "", true, true],
    ["push", "selected", "false", "", true, true],
    ["schedule", "selected", "false", "", true, true],
    ["workflow_dispatch", "selected", "false", "", true, true],
  ] as const) {
    const only = evaluatePolicy(controlsOnly, {
      github: { event_name: event },
      needs: {
        changes: { outputs: { test_mode: mode } },
        build: { outputs: { windows_curated: curated } },
      },
    });
    const context = {
      env: { WINDOWS_CONTROLS_ONLY: String(only) },
      steps: { "windows-native-cache": { outputs: { "cache-hit": hit } } },
    };
    const runs = (condition: unknown) =>
      evaluatePolicy(z.string().parse(condition), context);
    const label = JSON.stringify({ event, mode, curated, hit });
    expect(
      builds.map((step) => runs(step.if)),
      label,
    ).toEqual([build, build]);
    expect(runs(verify?.if), label).toBe(check);
  }
});

it("publishes verified Windows artifacts only for selected consumers", () => {
  const jobs = workflows.find(({ file }) => file === "ci.yml")?.workflow.jobs;
  if (!jobs) throw new Error("Missing CI jobs");
  const native = jobs["windows-native-build"];
  expect(native?.needs).toEqual(
    expect.arrayContaining(["changes", "static", "build"]),
  );
  const producer = native?.steps ?? [];
  const verifiedAt = producer.findIndex(
    (step) => step.name === "Verify cross-built Windows test fixtures",
  );
  expect(verifiedAt).toBeGreaterThanOrEqual(0);

  const uploads = producer.flatMap((step, index) =>
    step.uses?.startsWith("actions/upload-artifact@") ? [{ step, index }] : [],
  );
  const fixtures = new Set<string>();
  for (const { step, index } of uploads) {
    expect(index).toBeGreaterThan(verifiedAt);
    expect(step.with).toMatchObject({
      overwrite: true,
      "if-no-files-found": "error",
    });
    fixtures.add(z.string().min(1).parse(step.with?.name));
  }
  expect(fixtures.size).toBe(uploads.length);
  expect(fixtures).toEqual(
    new Set([
      "windows-native-inspection-fixture",
      "windows-process-boundary-fixture",
      "windows-native-controls",
    ]),
  );

  const controls = ["windows-native-controls"];
  const all = [...fixtures].sort();
  const consumers = ["package-e2e", "windows-curated"];
  for (const job of consumers) {
    const downloads = jobs[job]?.steps?.flatMap((step) => {
      const name = step.with?.name;
      return step.uses?.startsWith("actions/download-artifact@") &&
        typeof name === "string" &&
        fixtures.has(name)
        ? [name]
        : [];
    });
    expect(downloads?.sort()).toEqual(
      job === "windows-curated" ? all : controls,
    );
  }

  const curated = z
    .object({ windows_curated: z.string() })
    .parse(jobs.build?.outputs);
  for (const [runtime, packageScope, candidates, selection, expectWindows] of [
    ["false", "false", "", "", false],
    ["false", "false", "candidate", "", false],
    ["false", "false", "candidate", "confirmed", true],
    ["true", "false", "", "", false],
    ["true", "false", "candidate", "", false],
    ["true", "false", "candidate", "confirmed", true],
    ["true", "true", "", "", true],
  ] as const) {
    const changes = {
      outputs: {
        runtime,
        package: packageScope,
        windows_test_candidates: candidates,
      },
    };
    const windows = evaluatePolicy(curated.windows_curated, {
      needs: { changes },
      steps: { "windows-tests": { outputs: { selection } } },
    });
    const context = {
      needs: {
        changes,
        build: { outputs: { windows_curated: String(windows) } },
      },
    };
    const selected = consumers.filter((job) =>
      evaluatePolicy(z.string().parse(jobs[job]?.if), context),
    );
    expect(selected.includes("windows-curated")).toBe(expectWindows);
    expect(selected.includes("package-e2e")).toBe(runtime === "true");
    expect(evaluatePolicy(z.string().parse(native?.if), context)).toBe(
      selected.length > 0,
    );
    if (!selected.length) continue;
    const published = uploads
      .filter(({ step }) =>
        evaluatePolicy(z.string().parse(step.if ?? "true"), context),
      )
      .map(({ step }) => z.string().parse(step.with?.name));
    expect(published.sort()).toEqual(expectWindows ? all : controls);
  }
});

const npmCacheWriters = () => {
  const writers = new Map<string, string>();
  for (const { file, workflow } of workflows)
    for (const [job, definition] of Object.entries(workflow.jobs ?? {}))
      for (const step of definition.steps ?? []) {
        if (step.uses !== "./.github/actions/npm-cache") continue;
        const { save, "reports-only": reportsOnly } = z
          .record(z.string(), z.string())
          .parse(step.with ?? {});
        if (save === undefined) continue;
        expect(file, job).toBe("ci.yml");
        expect(writers.has(job), job).toBe(false);
        if (job === "test") expect(reportsOnly).toBeTypeOf("string");
        else expect(reportsOnly, job).toBeUndefined();
        writers.set(job, save);
      }
  return writers;
};

it("publishes each hosted npm download cache from one writer", () => {
  const writers = npmCacheWriters();
  expect([...writers.keys()].sort()).toEqual([
    "build",
    "package-e2e",
    "static",
    "test",
    "windows-curated",
  ]);
  const jobs = workflows.find(({ file }) => file === "ci.yml")?.workflow.jobs;
  if (!jobs) throw new Error("Missing CI jobs");
  expect(jobs.static?.["runs-on"]).toBe("ubuntu-24.04-arm");
  const savesCache = (job: string, context: Record<string, unknown>) => {
    const input = writers.get(job);
    const value =
      input?.startsWith("${{") && input.endsWith("}}")
        ? conditionValue(input, context)
        : input;
    return z.enum(["true", "false"]).parse(String(value)) === "true";
  };
  expect(savesCache("static", {})).toBe(true);
  for (const [suite, selected] of [
    ["true", "false"],
    ["false", "true"],
    ["false", "false"],
  ] as const) {
    const env = { SUITE_PASSED: suite, SELECTED_PASSED: selected };
    expect(savesCache("test", { env })).toBe(suite === "true");
  }
  for (const [os, arch, saves] of [
    ["Linux", "X64", true],
    ["Linux", "ARM64", false],
    ["macOS", "X64", false],
    ["Windows", "X64", false],
  ] as const) {
    expect(savesCache("build", { runner: { os, arch } })).toBe(saves);
  }
  const { matrix, windowsSuites } = planChanges(
    {
      event: "schedule",
      full: true,
      skipFull: false,
      base: undefined,
      head: undefined,
    },
    gitRepository(repository),
  );
  const packages = matrix.include.filter((row) =>
    savesCache("package-e2e", { matrix: row }),
  );
  expect(
    packages
      .map(({ platform, architecture }) => `${platform}-${architecture}`)
      .sort(),
  ).toEqual(["darwin-arm64", "darwin-x64"]);

  const strategy = z
    .object({ matrix: z.object({ suite: z.string() }) })
    .parse(jobs["windows-curated"]?.strategy);
  for (const selection of [
    ["capabilities"],
    windowsSuites.filter((suite) => suite !== "portable"),
    windowsSuites,
  ]) {
    const suites = z.array(z.string()).parse(
      evaluatePolicy(strategy.matrix.suite, {
        fromJSON: JSON.parse,
        needs: {
          changes: { outputs: { windows_suites: JSON.stringify(selection) } },
        },
      }),
    );
    expect(
      suites.filter((suite) =>
        savesCache("windows-curated", { matrix: { suite } }),
      ),
    ).toEqual(["capabilities"]);
  }
  expect(jobs.static?.permissions).toBeUndefined();
  expect(jobs.build?.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
});

it("passes the npm cache owner's selected path to package installation", async () => {
  const ci = workflows.find(({ file }) => file === "ci.yml");
  const steps = ci?.workflow.jobs?.["package-e2e"]?.steps ?? [];
  const cacheIndex = steps.findIndex(
    (step) => step.uses === "./.github/actions/npm-cache",
  );
  expect(steps[cacheIndex]?.id).toBe("npm-cache");
  const consumerIndex = steps.findIndex(
    (step) => step.run === packageVerificationCommand,
  );
  expect(consumerIndex).toBeGreaterThan(cacheIndex);
  expect(
    z.record(z.string(), z.unknown()).parse(steps[consumerIndex]?.env)
      .npm_config_cache,
  ).toBe("${{ steps.npm-cache.outputs.path }}");
});

it("requires an explicit cache policy wherever a workflow runs Turbo", async () => {
  const packageScripts = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(await readFile(join(repository, "package.json"), "utf8")),
    ).scripts;
  const turboScripts = new Set<string>();
  const runsTurboCommand = (command: string): boolean => {
    if (/\bturbo\b/u.test(command)) return true;
    for (const name of packageScriptNames(command))
      if (turboScripts.has(name)) return true;
    return false;
  };
  let discovered = true;
  while (discovered) {
    discovered = false;
    for (const [scriptName, scriptCommand] of Object.entries(packageScripts)) {
      if (turboScripts.has(scriptName) || !runsTurboCommand(scriptCommand))
        continue;
      turboScripts.add(scriptName);
      discovered = true;
    }
  }
  expect(runsTurboCommand("node --run verify:package")).toBe(true);
  expect(runsTurboCommand(packageVerificationCommand)).toBe(true);
  expect(packageScripts["verify:package"]).toBe(
    packageVerificationCommand.replace("node --run", "npm run"),
  );
  const checkedPolicies = new Set<string>();
  const explicitGrant = z.object({
    workflow_call: z.object({
      inputs: z.object({
        remote_cache_write: z.object({ type: z.literal("boolean") }),
      }),
    }),
  });
  for (const { file, workflow } of workflows) {
    const grantsReleaseWrite = explicitGrant.safeParse(workflow.on).success;
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      const runsTurbo = job.steps?.some(
        (step) => typeof step.run === "string" && runsTurboCommand(step.run),
      );
      if (!runsTurbo) continue;
      const env = { ...workflow.env, ...job.env };
      const token = z.string().parse(env.TURBO_TOKEN);
      const cache = z.string().parse(env.TURBO_CACHE);
      if (token === "" && cache === "local:rw" && !grantsReleaseWrite) continue;
      expect(env.TURBO_TEAM, `${file}:${name}`).toBe("${{ vars.TURBO_TEAM }}");
      const policy = JSON.stringify([token, cache, grantsReleaseWrite]);
      if (checkedPolicies.has(policy)) continue;
      checkedPolicies.add(policy);
      for (const defaultBranch of ["main", "stable"]) {
        for (const event of [
          "push",
          "schedule",
          "workflow_dispatch",
          "pull_request",
          "workflow_call",
          "deployment",
        ]) {
          for (const ref of [
            `refs/heads/${defaultBranch}`,
            "refs/heads/feature",
          ]) {
            for (const grant of [false, true]) {
              const permitted =
                (grantsReleaseWrite && grant) ||
                (ref === `refs/heads/${defaultBranch}` &&
                  (["push", "schedule", "workflow_dispatch"].includes(event) ||
                    (!grantsReleaseWrite && event === "workflow_call")));
              const context = {
                github: {
                  ref,
                  event_name: event,
                  event: { repository: { default_branch: defaultBranch } },
                },
                inputs: { remote_cache_write: grant },
                secrets: { TURBO_TOKEN: "recording-token" },
              };
              const label = `${file}:${name}:${defaultBranch}:${event}:${ref}:${grant}`;
              expect(evaluatePolicy(token, context), label).toBe(
                permitted ? "recording-token" : "",
              );
              expect(evaluatePolicy(cache, context), label).toBe(
                permitted
                  ? "local:rw,remote:rw"
                  : grantsReleaseWrite
                    ? "local:rw"
                    : "local:rw,remote:r",
              );
            }
          }
        }
      }
    }
  }
});

it("bounds the rolling static snapshot with Turbo age and size eviction", async () => {
  const turbo = z
    .object({
      cacheMaxAge: z.string(),
      cacheMaxSize: z.string(),
    })
    .parse(JSON.parse(await readFile(join(repository, "turbo.json"), "utf8")));
  expect(turbo.cacheMaxAge).toMatch(/^[1-9]\d*(s|m|h|d|w)$/u);
  const size = /^(\d+(?:\.\d+)?)(MB|GB|TB)$/iu.exec(turbo.cacheMaxSize);
  expect(size, "cacheMaxSize must use an explicit MB/GB/TB budget").not.toBe(
    null,
  );
  const value = Number(size?.[1] ?? "0");
  const unit = (size?.[2] ?? "MB").toUpperCase();
  const megabytes =
    unit === "TB" ? value * 1024 * 1024 : unit === "GB" ? value * 1024 : value;
  expect(megabytes).toBeGreaterThan(0);
  expect(megabytes).toBeLessThanOrEqual(1024);
});
