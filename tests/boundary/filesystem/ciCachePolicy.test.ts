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

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { stepConditionValue } from "../../support/workflowSteps.js";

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
const readAction = async () =>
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
    .parse(parse(await readFile(actionPath, "utf8")));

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
    retentionEnv.CACHE_KNIP_KEEP_KEY,
    retentionEnv.CACHE_KNIP_ARM64_KEEP_KEY,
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

const retentionKeyFiles = [
  ".npmrc",
  ".nvmrc",
  "knip.json",
  "package-lock.json",
  "package.json",
  "tsconfig.json",
];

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
  expect(() => stage(targetSha + ":tsconfig.json")).toThrow(
    /did not match its Git object: tsconfig.json/u,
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
    for (const [platform, arch, key, restoreKey] of [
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
        "x64",
        "npm-download-Linux-x64-locked-v1-lock-hash",
        "npm-download-Linux-x64-",
      ],
    ]) {
      const output = join(outputDirectory, platform + "-" + arch);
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
              candidateIndex > index && candidate.run === "npm ci",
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

const npmInstall = (name: string) => {
  const jobs = workflows.find(({ file }) => file === "ci.yml")?.workflow.jobs;
  const job = jobs?.[name];
  const cache = job?.steps?.find(
    (step) => step.uses === "./.github/actions/npm-cache",
  );
  const id = z.string().parse(cache?.id);
  const install = job?.steps?.find((step) => step.run === "npm ci");
  return { job, install, id };
};

it("limits npm workers to one only on exact Linux ARM64 cache hits", async () => {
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

  for (const name of [
    "static",
    "static-deep",
    "test-source",
    "test-shard",
    "test-shard-broad",
    "reverse-tools-quality",
    "build",
    "package-e2e",
    "reconstruction-readiness",
    "docs",
  ]) {
    const { job, install, id } = npmInstall(name);
    const { UV_THREADPOOL_SIZE: workers } = z
      .object({ UV_THREADPOOL_SIZE: z.string() })
      .parse(install?.env);
    expect(install).not.toHaveProperty("env.npm_config_ignore_scripts");
    if (name !== "test-shard" && name !== "test-shard-broad") {
      expect(install).not.toHaveProperty("env.npm_config_audit");
    }
    const pool = (arch: string, value: string, os = "Linux") =>
      evaluatePolicy(workers, {
        env: job?.env ?? {},
        runner: { os, arch },
        steps: { [id]: { outputs: { "cache-hit": value } } },
      });
    const fallback = name === "package-e2e" ? "2" : "4";
    expect(pool("ARM64", "true")).toBe("1");
    expect(pool("X64", "true")).toBe(fallback);
    expect(pool("ARM64", "true", "macOS")).toBe("4");
    expect(pool("X64", "", "macOS")).toBe("4");
    expect(pool("ARM64", "false")).toBe(fallback);
    expect(pool("ARM64", "")).toBe(fallback);
    if (name !== "package-e2e")
      expect(job).not.toHaveProperty("env.UV_THREADPOOL_SIZE");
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
  conditions: { restore: unknown; check: unknown; save: unknown },
) => {
  const save = z.string().parse(conditions.save);
  for (const [tier, code] of [
    ["full", true],
    ["fast", true],
    ["fast", false],
    ["warm", true],
  ] as const) {
    if (job === "static-deep" && tier !== "full") continue;
    const needs = { changes: { outputs: { tier, code: String(code) } } };
    for (const step of ["restore", "check"] as const) {
      const condition = z.string().parse(conditions[step] ?? "true");
      expect(
        evaluatePolicy(condition, { needs, success: () => true }),
        `${step} with tier=${tier}, code=${code}`,
      ).toBe(code);
    }
    for (const [success, allowed] of [
      [true, true],
      [false, true],
      [true, false],
    ] as const) {
      for (const hit of ["", "false", "true"]) {
        expect(
          evaluatePolicy(save, {
            success: () => success,
            needs,
            steps: {
              "npm-cache": { outputs: { "can-save": String(allowed) } },
              [id]: { outputs: { "cache-hit": hit } },
            },
          }),
          `save with tier=${tier}, code=${code}, success=${success}, allowed=${allowed}, hit=${JSON.stringify(hit)}`,
        ).toBe(code && success && allowed && hit !== "true");
      }
    }
  }
};

it.each([
  ["static", "static-cache", "npm run check:ci:fast"],
  ["static-deep", "static-cache", "npm run check:ci:deep:job"],
  ["build", "knip-cache", "node scripts/run-turbo.mjs run knip"],
] as const)(
  "shares static task snapshots in %s only after successful validation",
  (job, id, command) => {
    const ci = workflows.find(({ file }) => file === "ci.yml");
    const steps = ci?.workflow.jobs?.[job]?.steps ?? [];
    const path =
      id === "knip-cache" ? "node_modules/.cache/knip" : ".turbo/cache/";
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
    expect(check).toBeGreaterThan(steps.indexOf(restore));
    expect(check).toBeLessThan(steps.indexOf(save));
    expect(steps[check]?.["continue-on-error"] ?? false).toBe(false);
    expectSnapshotPolicy(job, id, {
      restore: restore.if,
      check: steps[check]?.if,
      save: save.if,
    });
    if (job === "build") {
      const prepare = steps.findIndex(
        (step) => step.run === "npm run test:prepare",
      );
      expect(prepare).toBeGreaterThanOrEqual(0);
      expect(prepare).toBeLessThan(check);
    }
    expect(
      steps.find((step) => step.run === "node scripts/ci/cache-retention.mjs"),
    ).toBeUndefined();
  },
);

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
  const buildSteps = ci.jobs?.build?.steps ?? [];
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
  const knipPrefix = "knip-meta-v2-${{ runner.os }}-${{ runner.arch }}-";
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
  expect(retentionEnv.CACHE_KNIP_PREFIX).toBe(knipPrefix);
  const knipKey = targetSourceKey(buildSteps, "knip-cache");
  expect(retentionEnv.CACHE_KNIP_KEEP_KEY).toBe(knipKey);
  expect(retentionEnv.CACHE_KNIP_ARM64_PREFIX).toBe(
    knipPrefix.replace("${{ runner.arch }}", "ARM64"),
  );
  expect(retentionEnv.CACHE_KNIP_ARM64_KEEP_KEY).toBe(
    knipKey.replace("${{ runner.arch }}", "ARM64"),
  );
  expect(publishedKey(buildSteps, "knip-cache").startsWith(knipPrefix)).toBe(
    true,
  );
  const toolchain = "hashFiles('.nvmrc', '.npmrc', 'package-lock.json')";
  for (const [steps, id, inputs] of [
    [staticSteps, "static-cache", toolchain],
    [deepSteps, "static-cache", toolchain],
    [
      buildSteps,
      "knip-cache",
      "hashFiles('knip.json', 'tsconfig.json', 'package.json', 'package-lock.json')",
    ],
  ] as const) {
    const key = publishedKey(steps, id);
    expect(key).toContain(inputs);
    expect(key.endsWith("${{ github.sha }}")).toBe(true);
  }
  expect(ci.jobs?.["static-deep"]).toHaveProperty(
    "runs-on",
    "ubuntu-24.04-arm",
  );
  const windowsNativeSteps = ci.jobs?.["windows-native-build"]?.steps ?? [];
  const windowsNativeKey = windowsNativeSteps.find(
    (step) => step.id === "windows-native-key",
  );
  expect(String(windowsNativeKey?.run)).toContain("ImageOS");
  expect(String(windowsNativeKey?.run)).toContain("ImageVersion");
  expect(String(windowsNativeKey?.run)).toContain("date -u +%Y-%m-%d");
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

it("publishes each hosted npm download cache from one writer", async () => {
  const writers: { file: string; job: string; save: string }[] = [];
  for (const { file, workflow } of workflows)
    for (const [job, definition] of Object.entries(workflow.jobs ?? {}))
      for (const step of definition.steps ?? []) {
        if (step.uses !== "./.github/actions/npm-cache") continue;
        const save = z
          .record(z.string(), z.unknown())
          .parse(step.with ?? {}).save;
        if (save === undefined) continue;
        writers.push({ file, job, save: z.string().parse(save) });
      }
  expect(writers).toEqual([
    { file: "ci.yml", job: "static", save: "true" },
    { file: "ci.yml", job: "build", save: expect.any(String) },
    {
      file: "ci.yml",
      job: "package-e2e",
      save: "${{ matrix.platform == 'darwin' }}",
    },
    {
      file: "ci.yml",
      job: "windows-curated",
      save: "${{ matrix.suite == 'capabilities' }}",
    },
  ]);
  const ci = workflows.find(({ file }) => file === "ci.yml");
  expect(ci?.workflow.jobs?.static?.["runs-on"]).toBe("ubuntu-24.04-arm");
  const buildWriter = writers.find(({ job }) => job === "build");
  for (const [os, arch, saves] of [
    ["Linux", "X64", true],
    ["Linux", "ARM64", false],
    ["macOS", "X64", false],
    ["Windows", "X64", false],
  ] as const) {
    expect(
      stepConditionValue(buildWriter?.save, { runner: { os, arch } }),
    ).toBe(saves);
  }
  expect(ci?.workflow.jobs?.static?.permissions).toBeUndefined();
  expect(ci?.workflow.jobs?.build?.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
});

it("limits the portable report install heap only on exact cache hits", () => {
  const { job, install, id } = npmInstall("test");
  expect(job?.["runs-on"]).toBe("ubuntu-24.04-arm");
  expect(job?.env?.NODE_OPTIONS).toBeUndefined();
  const { NODE_OPTIONS: expression } = z
    .object({ NODE_OPTIONS: z.string() })
    .parse(install?.env);
  const options = (hit: string) =>
    evaluatePolicy(expression, {
      steps: { [id]: { outputs: { "cache-hit": hit } } },
    });
  expect(options("true")).toBe("--max-semi-space-size=16");
  expect(options("false")).toBe("");
  expect(options("")).toBe("");
});

it("limits the npm heap only on exact macOS download cache hits", () => {
  for (const name of ["package-e2e", "apple-artifacts"]) {
    const { job, install, id } = npmInstall(name);
    const { NODE_OPTIONS: expression } = z
      .object({ NODE_OPTIONS: z.string() })
      .parse(install?.env);
    const inherited = name === "package-e2e" ? "--max-old-space-size=1024" : "";
    expect(job?.env?.NODE_OPTIONS ?? "").toBe(inherited);
    const options = (os: string, hit: string) =>
      evaluatePolicy(expression, {
        env: { NODE_OPTIONS: inherited },
        runner: { os },
        steps: { [id]: { outputs: { "cache-hit": hit } } },
      });
    expect(options("macOS", "true")).toBe(
      name === "package-e2e"
        ? "--max-semi-space-size=16 --max-old-space-size=1024"
        : "--max-semi-space-size=16",
    );
    expect(options("macOS", "false")).toBe(inherited);
    expect(options("macOS", "")).toBe(inherited);
    expect(options("Linux", "true")).toBe(inherited);
  }
});

it("keeps the package verifier's worker pool independent of npm ci", () => {
  const ci = workflows.find(({ file }) => file === "ci.yml");
  const job = ci?.workflow.jobs?.["package-e2e"];
  expect(job?.env?.UV_THREADPOOL_SIZE).toBe("2");
  const verify = job?.steps?.find(
    (step) => step.run === "npm run verify:package",
  );
  expect(verify).not.toHaveProperty("env.UV_THREADPOOL_SIZE");
  expect(verify).not.toHaveProperty("env.NODE_OPTIONS");
});

it("passes the npm cache owner's selected path to package installation", async () => {
  const ci = workflows.find(({ file }) => file === "ci.yml");
  const steps = ci?.workflow.jobs?.["package-e2e"]?.steps ?? [];
  const cacheIndex = steps.findIndex(
    (step) => step.uses === "./.github/actions/npm-cache",
  );
  expect(steps[cacheIndex]?.id).toBe("npm-cache");
  const consumerIndex = steps.findIndex(
    (step) => step.run === "npm run verify:package",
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
  let discovered = true;
  while (discovered) {
    discovered = false;
    for (const [scriptName, scriptCommand] of Object.entries(packageScripts)) {
      if (turboScripts.has(scriptName)) continue;
      if (/\bturbo\b|run-turbo\.mjs/u.test(scriptCommand)) {
        turboScripts.add(scriptName);
        discovered = true;
        continue;
      }
      for (const match of scriptCommand.matchAll(/\bnpm run ([\w:-]+)/gu))
        if (match[1] !== undefined && turboScripts.has(match[1])) {
          turboScripts.add(scriptName);
          discovered = true;
          break;
        }
    }
  }
  const runsTurboCommand = (command: string): boolean => {
    if (/\bturbo\b/u.test(command)) return true;
    for (const match of command.matchAll(
      /\bnpm run (?:--silent\s+)?(?!--)([\w:-]+)/gu,
    ))
      if (match[1] !== undefined && turboScripts.has(match[1])) return true;
    return false;
  };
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
