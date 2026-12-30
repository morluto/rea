import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync } from "node:fs";
import { cp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { z } from "zod";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { scriptImportClosure } from "../../support/scriptImportClosure.js";
import {
  createTestWorkspace,
  removeTestWorkspace,
} from "../../support/workspace/workspaceFixture.js";
import { workflowGit } from "../../support/workflowGit.js";
import { resolveTypeScriptCompiler } from "../../../scripts/run-typescript.mjs";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const turbo = join(repository, "scripts/run-turbo.mjs");
const reportScript = join(repository, "scripts/ci/static-check-report.mjs");
const duplicateReportPathScript = join(
  repository,
  "scripts/ci/duplicate-report-path.mjs",
);
const rootConfigSchema = z.object({
  globalDependencies: z.array(z.string()).optional(),
  globalPassThroughEnv: z.array(z.string()).optional(),
  tasks: z.record(z.string(), z.record(z.string(), z.unknown())),
});
const dryRunSchema = z.object({
  tasks: z.array(z.object({ taskId: z.string(), hash: z.string() })),
});

const execute = (
  command: string,
  args: string[],
  cwd: string,
  env = process.env,
) =>
  spawnSync(process.execPath, [command, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env,
  });

const readRootConfig = async () =>
  rootConfigSchema.parse(
    JSON.parse(await readFile(join(repository, "turbo.json"), "utf8")),
  );

const writeTaskFixture = async (
  root: string,
  taskNames: string[],
  scripts: Record<string, string>,
  imports?: Record<string, string>,
) => {
  const config = await readRootConfig();
  const tasks = Object.fromEntries(
    taskNames.map((name) => {
      const task = config.tasks[name];
      if (task === undefined) throw new Error(`Missing Turbo task ${name}`);
      const { dependsOn: _dependsOn, ...definition } = task;
      return [name, definition];
    }),
  );
  await writeFile(
    join(root, "turbo.json"),
    JSON.stringify(
      {
        ...(config.globalDependencies === undefined
          ? {}
          : { globalDependencies: config.globalDependencies }),
        ...(config.globalPassThroughEnv === undefined
          ? {}
          : { globalPassThroughEnv: config.globalPassThroughEnv }),
        tasks,
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      name: "rea-static-task-cache-fixture",
      version: "1.0.0",
      private: true,
      type: "module",
      packageManager: "npm@11.16.0",
      scripts,
      ...(imports === undefined ? {} : { imports }),
    }),
  );
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({
      name: "rea-static-task-cache-fixture",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "rea-static-task-cache-fixture", version: "1.0.0" },
      },
    }),
  );
};

const runtimeEmit = async () => {
  const { scripts } = z
    .object({ scripts: z.object({ compile: z.string() }) })
    .parse(
      JSON.parse(await readFile(join(repository, "package.json"), "utf8")),
    );
  return z
    .string()
    .parse(
      scripts.compile
        .split(" && ")
        .find((part) => part.includes("tsconfig.build.json")),
    );
};

const runTurbo = (
  root: string,
  tasks: string | readonly string[],
  cacheDirectory: string,
  { dryRun, env }: { dryRun?: boolean; env?: NodeJS.ProcessEnv } = {},
) =>
  execute(
    turbo,
    [
      "run",
      ...(typeof tasks === "string" ? [tasks] : tasks),
      ...(dryRun
        ? ["--dry=json"]
        : typeof tasks === "string"
          ? ["--output-logs=errors-only"]
          : ["--output-logs=new-only", "--concurrency=1"]),
      "--cache=local:rw,remote:r",
      "--cache-dir",
      cacheDirectory,
    ],
    root,
    env,
  );

const taskHashes = (
  root: string,
  names: readonly string[],
  cacheDirectory: string,
) => {
  const result = runTurbo(root, names, cacheDirectory, { dryRun: true });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const { tasks } = dryRunSchema.parse(JSON.parse(result.stdout));
  expect(tasks.map(({ taskId }) => taskId).sort()).toEqual([...names].sort());
  return new Map(tasks.map(({ taskId, hash }) => [taskId, hash]));
};

it.skipIf(process.platform === "win32")(
  "reruns the debt scan when the host Python tokenizer stops working",
  async () => {
    const root = await createTestTempDirectory("rea-static-todo-");
    const host = await createTestTempDirectory("rea-static-todo-host-");
    const cache = join(host, "cache");
    const python = join(host, "python3");
    const env = {
      ...process.env,
      PATH: [host, process.env.PATH ?? ""].join(delimiter),
    };
    await writeTaskFixture(root, ["scan:todos"], {
      "scan:todos": "node scripts/scan-todos.mjs",
    });
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "bridge"));
    await symlink(
      join(repository, "node_modules"),
      join(root, "node_modules"),
      "junction",
    );
    await writeFile(
      join(root, "scripts/scan-todos.mjs"),
      await readFile(join(repository, "scripts/scan-todos.mjs"), "utf8"),
    );
    await writeFile(
      join(root, "bridge/sample.py"),
      'sample = "TODO: example text"\n',
    );
    await writeFile(python, "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
    const warm = runTurbo(root, "scan:todos", cache, { env });
    expect(warm.status, warm.stdout + warm.stderr).toBe(0);

    await writeFile(python, "#!/bin/sh\nexit 1\n");
    const degraded = runTurbo(root, "scan:todos", cache, { env });
    const output = degraded.stdout + degraded.stderr;
    expect(degraded.status, output).toBe(1);
    expect(output).toContain("bridge/sample.py:1");
  },
);

it("restores a real lint report across cold, warm, and fresh consumer checkouts", async () => {
  const producer = await createTestTempDirectory("rea-static-cache-producer-");
  const consumer = await createTestTempDirectory("rea-static-cache-consumer-");
  const cache = await createTestTempDirectory("rea-static-cache-store-");
  const script = "node scripts/ci/static-check-report.mjs lint";
  for (const root of [producer, consumer]) {
    await mkdir(join(root, "scripts/ci"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await symlink(
      join(repository, "node_modules"),
      join(root, "node_modules"),
      "junction",
    );
    await writeTaskFixture(root, ["lint:checks"], { "lint:checks": script });
    await writeFile(
      join(root, ".nvmrc"),
      await readFile(join(repository, ".nvmrc")),
    );
    await writeFile(join(root, ".gitignore"), ".cache/\nnode_modules/\n");
    await writeFile(
      join(root, ".oxlintrc.json"),
      JSON.stringify({ rules: { "no-debugger": "error" } }),
    );
    await writeFile(join(root, "src/check.js"), "export const ready = true;\n");
    await writeFile(
      join(root, "scripts/ci/static-check-report.mjs"),
      await readFile(reportScript, "utf8"),
    );
    await writeFile(
      join(root, "scripts/ci/duplicate-report-path.mjs"),
      await readFile(duplicateReportPathScript, "utf8"),
    );
    await workflowGit(root, ["init", "--initial-branch=main"]);
    await workflowGit(root, ["add", "."]);
    await workflowGit(root, ["commit", "-m", "test: seed static task cache"]);
  }

  const cold = runTurbo(producer, "lint:checks", cache);
  expect(cold.error).toBeUndefined();
  expect(cold.status, cold.stderr).toBe(0);
  expect(cold.stdout).toMatch(/Cached:\s+0 cached/u);
  const report = join(producer, ".cache/static-checks/oxlint.json");
  const cleanReport = await readFile(report, "utf8");

  await rm(join(producer, ".cache"), { recursive: true });
  const warm = runTurbo(producer, "lint:checks", cache);
  expect(warm.error).toBeUndefined();
  expect(warm.status, warm.stderr).toBe(0);
  expect(warm.stdout).toMatch(/Cached:\s+1 cached/u);
  expect(await readFile(report, "utf8")).toBe(cleanReport);

  const freshConsumer = runTurbo(consumer, "lint:checks", cache);
  expect(freshConsumer.error).toBeUndefined();
  expect(freshConsumer.status, freshConsumer.stderr).toBe(0);
  expect(freshConsumer.stdout).toMatch(/Cached:\s+1 cached/u);
  expect(
    await readFile(join(consumer, ".cache/static-checks/oxlint.json"), "utf8"),
  ).toBe(cleanReport);

  await writeFile(join(consumer, "src/check.js"), "debugger;\n");
  const invalid = runTurbo(consumer, "lint:checks", cache);
  expect(invalid.error).toBeUndefined();
  expect(invalid.status).not.toBe(0);
  expect(invalid.stdout).toMatch(/Cached:\s+0 cached/u);
  const { diagnostics } = z
    .object({
      diagnostics: z.array(
        z.object({ code: z.string().optional(), severity: z.string() }),
      ),
    })
    .parse(
      JSON.parse(
        await readFile(
          join(consumer, ".cache/static-checks/oxlint.json"),
          "utf8",
        ),
      ),
    );
  expect(diagnostics).toContainEqual(
    expect.objectContaining({
      code: "eslint(no-debugger)",
      severity: "error",
    }),
  );
});

it.each(["workflow", "action manifest"])(
  "invalidates Knip for GitHub %s entrypoints and module contents",
  async (kind) => {
    const root = await createTestTempDirectory("rea-knip-github-inputs-");
    const cache = await createTestTempDirectory("rea-knip-github-cache-");
    for (const directory of [
      "src",
      ".github/workflows",
      ".github/actions/probe",
    ])
      await mkdir(join(root, directory), { recursive: true });
    await symlink(
      join(repository, "node_modules"),
      join(root, "node_modules"),
      "junction",
    );
    await writeTaskFixture(root, ["knip"], {
      knip: "node node_modules/knip/bin/knip.js",
    });
    await writeFile(
      join(root, ".gitignore"),
      "node_modules/\n.cache/\n.turbo/\n",
    );
    await writeFile(
      join(root, "knip.json"),
      JSON.stringify({ entry: ["src/main.js"], project: ["src/**/*.js"] }),
    );
    await writeFile(join(root, "src/main.js"), 'console.log("ready");\n');
    const modulePath = join(root, ".github/actions/fault.mjs");
    const invalidModule = 'import "rea-ci-controlled-yaml-dependency";\n';
    await writeFile(modulePath, invalidModule);
    const workflow = (entry: string) =>
      JSON.stringify({
        name: "Probe",
        on: "workflow_dispatch",
        jobs: {
          probe: {
            "runs-on": "ubuntu-latest",
            steps: [{ run: `node ${entry}` }],
          },
        },
      });
    const action = (entry: string) =>
      JSON.stringify({
        name: "Probe",
        runs: { using: "node24", main: entry },
      });
    await writeFile(
      join(root, ".github/workflows/ci.yml"),
      workflow("src/main.js"),
    );
    if (kind === "action manifest")
      await writeFile(
        join(root, ".github/actions/probe/action.yml"),
        action("../../../src/main.js"),
      );
    await workflowGit(root, ["init", "--initial-branch=main"]);
    await workflowGit(root, ["add", "."]);
    await workflowGit(root, ["commit", "-m", "test: seed Knip GitHub inputs"]);
    const cold = runTurbo(root, "knip", cache);
    expect(cold.status, cold.stdout + cold.stderr).toBe(0);
    expect(cold.stdout).toMatch(/Cached:\s+0 cached/u);
    await writeFile(join(root, ".github/README.md"), "# Unrelated notes\n");
    await writeFile(
      join(root, ".github/actions/notes.yml"),
      "# Unrelated notes\n",
    );
    const warm = runTurbo(root, "knip", cache);
    expect(warm.status, warm.stdout + warm.stderr).toBe(0);
    expect(warm.stdout).toMatch(/Cached:\s+1 cached/u);
    await writeFile(
      join(
        root,
        kind === "workflow"
          ? ".github/workflows/ci.yml"
          : ".github/actions/probe/action.yml",
      ),
      kind === "workflow"
        ? workflow(".github/actions/fault.mjs")
        : action("../fault.mjs"),
    );
    const invalid = runTurbo(root, "knip", cache);
    expect(invalid.error).toBeUndefined();
    expect(invalid.status, invalid.stdout + invalid.stderr).not.toBe(0);
    expect(invalid.stdout).toMatch(/Cached:\s+0 cached/u);
    expect(invalid.stdout + invalid.stderr).toContain(
      "rea-ci-controlled-yaml-dependency",
    );

    await writeFile(modulePath, 'console.log("ready");\n');
    const reachable = runTurbo(root, "knip", cache);
    expect(reachable.status, reachable.stdout + reachable.stderr).toBe(0);
    const reused = runTurbo(root, "knip", cache);
    expect(reused.status, reused.stdout + reused.stderr).toBe(0);
    expect(reused.stdout).toMatch(/Cached:\s+1 cached/u);
    await writeFile(modulePath, invalidModule);
    const changedModule = runTurbo(root, "knip", cache);
    expect(changedModule.error).toBeUndefined();
    expect(
      changedModule.status,
      changedModule.stdout + changedModule.stderr,
    ).not.toBe(0);
    expect(changedModule.stdout).toMatch(/Cached:\s+0 cached/u);
    expect(changedModule.stdout + changedModule.stderr).toContain(
      "rea-ci-controlled-yaml-dependency",
    );
  },
);

const compilerCases = [
  {
    label: "imported documentation helper",
    path: "docs/.vitepress/helper.ts",
    content: 'export const value: number = "invalid";\n',
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "documentation package scope",
    path: "docs/package.json",
    content: '{"type":"commonjs"}\n',
    diagnostic: "CommonJS",
    invalidatesCompile: false,
  },
  {
    label: "source package scope",
    path: "src/package.json",
    content: '{"type":"commonjs"}\n',
    diagnostic: "CommonJS",
    invalidatesCompile: true,
  },
  {
    label: "test package scope",
    path: "tests/package.json",
    content: '{"type":"commonjs"}\n',
    diagnostic: "CommonJS",
    invalidatesCompile: false,
  },
  {
    label: "declaration package scope",
    path: "scripts/package.json",
    content: '{"imports":{"#compiler-scope":"./shadow-types.d.mts"}}\n',
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "compiler launcher",
    path: "scripts/run-typescript.mjs",
    content: 'throw new Error("compiler launcher changed");\n',
    diagnostic: "compiler launcher changed",
    invalidatesCompile: false,
  },
  {
    label: "source declaration",
    path: "src/types.d.mts",
    content: "export type SourceValue = 2;\n",
    diagnostic: "TS2322",
    invalidatesCompile: true,
  },
  {
    label: "test declaration",
    path: "tests/types.d.cts",
    content: 'export type TestValue = "shadow";\n',
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "script declaration",
    path: "scripts/value.d.cts",
    content: 'export type ScriptValue = "shadow";\n',
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "imported TypeScript script",
    path: "scripts/helper.mts",
    content: "export const scriptHelper = 2;\n",
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "imported JavaScript test helper",
    path: "tests/helper.mjs",
    content: "export const testHelper = 2;\n",
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "GitHub action source",
    path: ".github/actions/helper.ts",
    content: "export const githubValue = 2;\n",
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "GitHub action declaration",
    path: ".github/actions/api.d.mts",
    content: "export type GithubValue = 2;\n",
    diagnostic: "TS2322",
    invalidatesCompile: false,
  },
  {
    label: "GitHub action package scope",
    path: ".github/actions/package.json",
    content: '{"type":"commonjs"}\n',
    diagnostic: "CommonJS",
    invalidatesCompile: false,
  },
];

const compilerTasks = ["compile", "typecheck"];
const linkCompilerDependencies = (root: string) =>
  symlink(
    join(repository, "node_modules"),
    join(root, "node_modules"),
    "junction",
  );

const compilerTest = it.extend(
  "compilerBaseline",
  { scope: "file" },
  // oxlint-disable-next-line no-empty-pattern -- Vitest parses fixture dependencies from object destructuring.
  async ({}, { onCleanup }) => {
    const workspace = await createTestWorkspace("rea-compiler-baseline-");
    onCleanup(() => removeTestWorkspace(workspace.root));
    const root = await workspace.mkdir("project");
    const cache = await workspace.mkdir("cache");
    await mkdir(join(root, "docs/.vitepress"), { recursive: true });
    await mkdir(join(root, ".github/actions"), { recursive: true });
    for (const directory of ["src", "tests", "scripts"])
      await mkdir(join(root, directory));
    await linkCompilerDependencies(root);
    await writeTaskFixture(
      root,
      compilerTasks,
      {
        compile: await runtimeEmit(),
        typecheck: "node scripts/run-typescript.mjs --noEmit",
      },
      { "#compiler-scope": "./scripts/root-types.d.mts" },
    );
    await writeFile(
      join(root, "scripts/run-typescript.mjs"),
      await readFile(join(repository, "scripts/run-typescript.mjs")),
    );
    for (const name of [
      "tsconfig.json",
      "tsconfig.build.json",
      ".nvmrc",
      ".npmrc",
    ])
      await writeFile(join(root, name), await readFile(join(repository, name)));
    const sourceFiles = [
      [".gitignore", "node_modules/\n.cache/\n.turbo/\ndist/\n"],
      [
        "src/main.ts",
        'import type { SourceValue } from "./types.mjs";\nexport const value: SourceValue = 1;\n',
      ],
      ["src/types.d.mts", "export type SourceValue = 1;\n"],
      ["docs/.vitepress/helper.ts", "export const value: number = 1;\n"],
      [
        "docs/.vitepress/config.ts",
        'import { value } from "./helper.js";\nexport const configValue: number = value;\n',
      ],
      ["scripts/root-types.d.mts", 'export type Scope = "root";\n'],
      ["scripts/shadow-types.d.mts", 'export type Scope = "shadow";\n'],
      [
        "scripts/api.d.mts",
        'import type { Scope } from "#compiler-scope";\nexport type ApiScope = Scope;\n',
      ],
      ["scripts/helper.mts", "export const scriptHelper = 1;\n"],
      ["tests/helper.mjs", "export const testHelper = 1;\n"],
      [
        "tests/use-helpers.ts",
        'import { scriptHelper } from "../scripts/helper.mjs";\nimport { testHelper } from "./helper.mjs";\nexport const checkedScript: 1 = scriptHelper;\nexport const checkedTest: 1 = testHelper;\n',
      ],
      [
        "tests/use-script.ts",
        'import type { ApiScope } from "../scripts/api.mjs";\nimport type { TestValue } from "./types.cjs";\nimport type { ScriptValue } from "../scripts/value.cjs";\nexport const scope: ApiScope = "root";\nexport const testValue: TestValue = "root";\nexport const scriptValue: ScriptValue = "root";\n',
      ],
      [".github/actions/helper.ts", "export const githubValue = 1;\n"],
      [".github/actions/api.d.mts", "export type GithubValue = 1;\n"],
      [
        "tests/use-github.ts",
        'import { githubValue } from "../.github/actions/helper.js";\nimport type { GithubValue } from "../.github/actions/api.mjs";\nexport const actionValue: GithubValue = githubValue;\n',
      ],
      ["tests/types.d.cts", 'export type TestValue = "root";\n'],
      ["scripts/value.d.cts", 'export type ScriptValue = "root";\n'],
    ] as const;
    for (const [name, content] of sourceFiles)
      await writeFile(join(root, name), content);
    await workflowGit(root, ["init", "--initial-branch=main"]);
    await workflowGit(root, ["add", "."]);
    await workflowGit(root, ["commit", "-m", "test: seed compiler cache"]);
    for (const task of compilerTasks) {
      const cold = runTurbo(root, task, cache);
      expect(cold.error).toBeUndefined();
      expect(cold.status, cold.stdout + cold.stderr).toBe(0);
      expect(cold.stdout).toMatch(/Cached:\s+0 cached/u);
    }
    const hashes = taskHashes(root, compilerTasks, cache);
    await writeFile(
      join(root, "docs/guide.md"),
      "# Documentation-only change\n",
    );
    for (const directory of ["cache", "dist"]) {
      await mkdir(join(root, "docs/.vitepress", directory));
      await writeFile(
        join(root, "docs/.vitepress", directory, "generated.ts"),
        "export const generated = 1;\n",
      );
    }
    return { root, cache, hashes };
  },
);

compilerTest.for(compilerCases)(
  "rejects a changed $label after warming real compiler tasks",
  async (
    { path, content, diagnostic, invalidatesCompile },
    { compilerBaseline },
  ) => {
    const root = await createTestTempDirectory("rea-compiler-cache-inputs-");
    const cache = await createTestTempDirectory("rea-compiler-cache-store-");
    const { hashes } = compilerBaseline;
    cpSync(compilerBaseline.root, root, {
      recursive: true,
      filter: (source) =>
        source !== join(compilerBaseline.root, "node_modules"),
    });
    await linkCompilerDependencies(root);
    cpSync(compilerBaseline.cache, cache, { recursive: true });
    expect(taskHashes(root, compilerTasks, cache)).toEqual(hashes);
    const warm = runTurbo(root, compilerTasks, cache);
    expect(warm.status, warm.stdout + warm.stderr).toBe(0);
    expect(warm.stdout, warm.stderr).toMatch(
      /Cached:\s+2 cached,\s+2 total\b/u,
    );
    await writeFile(join(root, path), content);
    const changed = taskHashes(root, compilerTasks, cache);
    for (const task of compilerTasks) {
      const result = runTurbo(root, task, cache);
      expect(result.error).toBeUndefined();
      if (task === "typecheck") {
        expect(result.status, result.stdout + result.stderr).toBeGreaterThan(0);
        expect(result.stdout + result.stderr).toContain(diagnostic);
        expect(changed.get(task)).not.toBe(hashes.get(task));
      } else if (invalidatesCompile) {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toMatch(/Cached:\s+0 cached/u);
        expect(changed.get(task)).not.toBe(hashes.get(task));
      } else {
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toMatch(/Cached:\s+1 cached/u);
        expect(changed.get(task)).toBe(hashes.get(task));
      }
    }
  },
);

it("keys the product catalog on its generator imports and compiled sources", async () => {
  const config = await readRootConfig();
  const task = config.tasks["artifacts:product-catalog"];
  const sources = await scriptImportClosure([
    "scripts/generate-product-catalog.mjs",
  ]);
  expect(task?.dependsOn).toContain("compile");
  const inputs = z.array(z.string()).parse(task?.inputs);
  expect(inputs.toSorted()).toEqual(
    ["package.json", "package-lock.json", ...sources].toSorted(),
  );
});

it("invalidates checker task hashes for Node, ignore, and VitePress config changes", async () => {
  const root = await createTestTempDirectory("rea-static-cache-inputs-");
  const cache = await createTestTempDirectory("rea-static-cache-hashes-");
  await mkdir(join(root, "docs/.vitepress"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "tests"), { recursive: true });
  const otherTasks = ["jscpd", "metadata:check", "scan:todos"];
  const tasks = [...otherTasks, "knip"];
  await writeTaskFixture(
    root,
    tasks,
    Object.fromEntries(
      tasks.map((name) => [name, 'node -e "process.exit(0)"']),
    ),
  );
  await writeFile(join(root, ".nvmrc"), "24.18.0\n");
  await writeFile(join(root, ".npmrc"), "engine-strict=true\n");
  await writeFile(join(root, ".gitignore"), ".cache/\n");
  await writeFile(join(root, ".jscpd.json"), "{}\n");
  const vitePressEntry = 'export { value } from "./documentation.js";\n';
  const ownedHelpers = ["docs/.vitepress/documentation.ts", "tests/helper.mjs"];
  const initialHelper = "export const value = 1;\n";
  await writeFile(join(root, "docs/.vitepress/config.ts"), vitePressEntry);
  for (const helper of ownedHelpers)
    await writeFile(join(root, helper), initialHelper);
  await writeFile(
    join(root, "vitest.config.ts"),
    'import { CiTestSequencer } from "./tests/ciTestSequencer.js";\nexport const sequencer = CiTestSequencer;\n',
  );
  await writeFile(join(root, "src/input.ts"), "export {};\n");
  await writeFile(
    join(root, "tests/input.ts"),
    'export { value } from "./helper.mjs";\n',
  );

  const hashes = () => taskHashes(root, tasks, cache);
  const initial = hashes();

  await writeFile(join(root, ".nvmrc"), "24.19.0\n");
  const nodePin = hashes();
  for (const task of otherTasks)
    expect(nodePin.get(task), `${task} must hash the Node pin`).not.toBe(
      initial.get(task),
    );
  await writeFile(join(root, ".nvmrc"), "24.18.0\n");

  await writeFile(join(root, ".npmrc"), "engine-strict=false\n");
  const npmSettings = hashes();
  for (const task of tasks)
    expect(npmSettings.get(task), `${task} must hash npm settings`).not.toBe(
      initial.get(task),
    );
  await writeFile(join(root, ".npmrc"), "engine-strict=true\n");
  expect(hashes()).toEqual(initial);

  await writeFile(join(root, ".gitignore"), ".cache/\ncoverage/\n");
  const ignore = hashes();
  for (const task of ["jscpd", "knip"])
    expect(ignore.get(task), `${task} must hash gitignore`).not.toBe(
      initial.get(task),
    );
  await writeFile(join(root, ".gitignore"), ".cache/\n");
  expect(hashes()).toEqual(initial);

  await writeFile(
    join(root, "docs/.vitepress/config.ts"),
    "export const configRevision = 2;\n",
  );
  expect(
    hashes().get("knip"),
    "knip must hash its configured VitePress entry",
  ).not.toBe(initial.get("knip"));
  await writeFile(join(root, "docs/.vitepress/config.ts"), vitePressEntry);

  for (const helper of ownedHelpers) {
    await writeFile(join(root, helper), "export const value = 2;\n");
    expect(hashes().get("knip"), helper).not.toBe(initial.get("knip"));
    await writeFile(join(root, helper), initialHelper);
  }
  await mkdir(join(root, "docs/.vitepress/dist"), { recursive: true });
  await writeFile(
    join(root, "docs/.vitepress/dist/bundle.js"),
    "export const value = 1;\n",
  );
  expect(hashes().get("knip")).toBe(initial.get("knip"));

  await writeFile(join(root, "vitest.config.ts"), "export {};\n");
  const vitestConfig = hashes();
  expect(
    vitestConfig.get("knip"),
    "knip must hash vitest.config.ts so unused sequencer imports invalidate the cache",
  ).not.toBe(initial.get("knip"));
  for (const task of otherTasks)
    expect(vitestConfig.get(task), `${task} must ignore vitest.config.ts`).toBe(
      initial.get(task),
    );
});

it.skipIf(resolveTypeScriptCompiler().name !== "tsrs")(
  "reuses emitted JS across checkers without replaying their typecheck results",
  async () => {
    const root = await createTestTempDirectory("rea-cross-compiler-cache-");
    const cache = await createTestTempDirectory("rea-cross-compiler-store-");
    const require = createRequire(import.meta.url);
    await mkdir(join(root, "scripts"));
    await mkdir(join(root, "src"));
    await mkdir(join(root, "node_modules/tsrs"), { recursive: true });
    for (const name of ["typescript", "turbo"])
      await symlink(
        dirname(require.resolve(`${name}/package.json`)),
        join(root, "node_modules", name),
        "junction",
      );
    for (const name of ["run-typescript.mjs", "run-turbo.mjs"])
      await writeFile(
        join(root, "scripts", name),
        await readFile(join(repository, "scripts", name)),
      );
    await writeTaskFixture(root, ["compile", "typecheck"], {
      compile: await runtimeEmit(),
      typecheck:
        "node scripts/run-typescript.mjs --application-typecheck --noEmit",
    });
    const rustPath = require.resolve("tsrs/package.json");
    const rust = z
      .object({ version: z.string(), bin: z.object({ tsrs: z.string() }) })
      .parse(JSON.parse(await readFile(rustPath, "utf8")));
    const writeInventory = (supported: boolean) =>
      writeFile(
        join(root, "node_modules/tsrs/package.json"),
        JSON.stringify({
          name: "tsrs",
          version: rust.version,
          bin: { tsrs: resolve(dirname(rustPath), rust.bin.tsrs) },
          optionalDependencies: supported
            ? { [`@tsrs/${process.platform}-${process.arch}`]: rust.version }
            : {},
        }),
      );
    await writeInventory(false);
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          rootDir: "src",
          types: [],
          lib: ["ES2023", "DOM"],
          target: "ES2023",
          module: "NodeNext",
          outDir: "dist",
        },
        include: ["src/**/*.ts"],
      }),
    );
    await writeFile(
      join(root, "tsconfig.build.json"),
      '{"extends":"./tsconfig.json"}\n',
    );
    await writeFile(
      join(root, ".gitignore"),
      "node_modules/\ndist/\n.cache/\n.turbo/\n",
    );
    await writeFile(
      join(root, "src/repro.ts"),
      'export const cachedValue: string = "cached";\n',
    );
    await workflowGit(root, ["init", "--initial-branch=main"]);
    await workflowGit(root, ["add", "."]);
    await workflowGit(root, ["commit", "-m", "test: seed compiler isolation"]);
    const run = (task: string, dryRun = false, env = process.env) =>
      execute(
        join(root, "scripts/run-turbo.mjs"),
        [
          "run",
          task,
          ...(dryRun ? ["--dry=json"] : ["--output-logs=errors-only"]),
          "--cache=local:rw",
          "--cache-dir",
          cache,
        ],
        root,
        env,
      );
    const hash = (task: string) => {
      const result = run(task, true);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const entry = dryRunSchema
        .parse(JSON.parse(result.stdout))
        .tasks.find((value) => value.taskId === task);
      if (entry === undefined) throw new Error(`Missing compiler task ${task}`);
      return entry.hash;
    };
    const hashes = new Map<string, string>();
    for (const task of ["compile", "typecheck"]) {
      const cold = run(task);
      expect(cold.status, cold.stdout + cold.stderr).toBe(0);
      hashes.set(task, hash(task));
      const warm = run(task);
      expect(warm.status, warm.stdout + warm.stderr).toBe(0);
      expect(warm.stdout).toMatch(/Cached:\s+1 cached/u);
    }
    const output = join(root, "dist/repro.js");
    const emitted = await readFile(output, "utf8");
    expect(emitted).toContain("cachedValue");
    await rm(output);
    await writeInventory(true);
    const restored = run("compile");
    expect(restored.status, restored.stdout + restored.stderr).toBe(0);
    expect(restored.stdout).toMatch(/Cached:\s+1 cached/u);
    expect(hash("compile")).toBe(hashes.get("compile"));
    expect(await readFile(output, "utf8")).toBe(emitted);

    const checked = run("typecheck");
    expect(checked.status, checked.stdout + checked.stderr).toBe(0);
    expect(checked.stdout).toMatch(/Cached:\s+0 cached/u);
    expect(hash("typecheck")).not.toBe(hashes.get("typecheck"));
    const checkedAgain = run("typecheck");
    expect(checkedAgain.status, checkedAgain.stdout + checkedAgain.stderr).toBe(
      0,
    );
    expect(checkedAgain.stdout).toMatch(/Cached:\s+1 cached/u);

    const state = ".cache/ci-typecheck";
    const incremental = run("typecheck", false, {
      ...process.env,
      REA_TSRS_TYPECHECK_CACHE: state,
    });
    expect(incremental.status, incremental.stdout + incremental.stderr).toBe(0);
    expect(incremental.stdout).toMatch(/Cached:\s+0 cached/u);
    expect(
      (await readFile(join(root, state, "application.tsbuildinfo"))).length,
    ).toBeGreaterThan(0);

    const missingChecker = {
      ...process.env,
      TSRS_BINARY: join(root, "missing-tsrs"),
    };
    const rejected = run("typecheck", false, missingChecker);
    expect(rejected.status).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).toContain("TSRS_BINARY");
    const unchanged = run("compile", false, missingChecker);
    expect(unchanged.status, unchanged.stdout + unchanged.stderr).toBe(0);
    expect(unchanged.stdout).toMatch(/Cached:\s+1 cached/u);

    await writeFile(join(root, "src/repro.ts"), "export const broken = ;");
    const invalid = run("compile");
    expect(invalid.status, invalid.stdout + invalid.stderr).toBeGreaterThan(0);
    expect(invalid.stdout + invalid.stderr).toContain("TS1109");
  },
);

it("reuses module checks across unrelated tests but rechecks source imports and the baseline", async () => {
  const root = await createTestTempDirectory("rea-module-check-inputs-");
  const cache = await createTestTempDirectory("rea-module-check-store-");
  const task = "verify:module-boundaries";
  const { scripts } = z
    .object({ scripts: z.record(z.string(), z.string()) })
    .parse(
      JSON.parse(await readFile(join(repository, "package.json"), "utf8")),
    );
  await writeTaskFixture(root, [task], {
    [task]: z.string().parse(scripts[task]),
  });
  await symlink(
    join(repository, "node_modules"),
    join(root, "node_modules"),
    "junction",
  );
  await writeFile(join(root, ".gitignore"), "node_modules/\n.turbo/\n");
  for (const dir of ["scripts/lib", "src/domain", "tests"])
    await mkdir(join(root, dir), { recursive: true });
  for (const path of [
    "scripts/verify-module-boundaries.mjs",
    "scripts/lib/module-boundaries.mjs",
    "scripts/lib/module-layers.mjs",
    "scripts/lib/import-specifiers.mjs",
  ])
    await cp(join(repository, path), join(root, path));
  const baseline = join(root, "scripts/lib/module-layers.baseline.json");
  await writeFile(
    baseline,
    JSON.stringify({ upward: {}, cycles: [], crossProvider: {}, entry: {} }),
  );
  const source = join(root, "src/domain/example.test.ts");
  await writeFile(source, "export {};\n");
  await workflowGit(root, ["init", "--initial-branch=main"]);
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-m", "test: seed module checks"]);
  const check = () => runTurbo(root, task, cache);
  const cold = check();
  expect(cold.status, cold.stdout + cold.stderr).toBe(0);
  expect(cold.stdout).toMatch(/Cached:\s+0 cached/u);
  await writeFile(join(root, "tests/unrelated.test.ts"), "export {};\n");
  const warm = check();
  expect(warm.status, warm.stdout + warm.stderr).toBe(0);
  expect(warm.stdout).toMatch(/Cached:\s+1 cached/u);
  await writeFile(source, 'import "../cli/run.js";\n');
  const rejected = check();
  expect(rejected.status).toBeGreaterThan(0);
  expect(rejected.stdout + rejected.stderr).toContain("pure-layer");
  await writeFile(source, "export {};\n");
  await writeFile(baseline, JSON.stringify({ cycles: ["missing"] }));
  const stale = check();
  expect(stale.status).toBeGreaterThan(0);
  expect(stale.stdout + stale.stderr).toContain(
    "recorded mutual import no longer present",
  );
});

it("passes REA_OXLINT_THREADS and GITHUB_ACTIONS through Turbo lint without changing its cache hash", async () => {
  const config = await readRootConfig();
  const lintTask = config.tasks["lint:checks"];
  expect(lintTask).toBeDefined();
  const passThroughEnv = z.array(z.string()).parse(lintTask?.passThroughEnv);
  expect(passThroughEnv).toEqual(
    expect.arrayContaining(["REA_OXLINT_THREADS", "GITHUB_ACTIONS"]),
  );
  const root = await createTestTempDirectory("rea-turbo-lint-env-");
  const cache = join(root, ".turbo-cache");
  const observed = join(root, "observed.json");
  await writeTaskFixture(root, ["lint:checks"], {
    "lint:checks": `node -e 'const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({threads: process.env.REA_OXLINT_THREADS ?? null, ci: process.env.GITHUB_ACTIONS ?? null})); fs.mkdirSync(".cache/static-checks", {recursive: true}); fs.writeFileSync(".cache/static-checks/oxlint.json", "{}");'`,
  });
  await writeFile(
    join(root, ".gitignore"),
    "node_modules/\n.cache/\n.turbo/\n.turbo-cache/\nobserved.json\n",
  );
  await workflowGit(root, ["init", "--initial-branch=main"]);
  await workflowGit(root, ["add", "."]);
  await workflowGit(root, ["commit", "-m", "test: seed lint passthrough"]);
  const runWithEnv = (envOverrides: Record<string, string>, dryRun = false) =>
    spawnSync(
      process.execPath,
      [
        turbo,
        "run",
        "lint:checks",
        ...(dryRun ? ["--dry=json"] : ["--output-logs=errors-only"]),
        "--cache=local:rw",
        "--cache-dir",
        cache,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, ...envOverrides },
      },
    );
  const hashOne = dryRunSchema
    .parse(JSON.parse(runWithEnv({ REA_OXLINT_THREADS: "1" }, true).stdout))
    .tasks.find((entry) => entry.taskId === "lint:checks")?.hash;
  const hashTwo = dryRunSchema
    .parse(JSON.parse(runWithEnv({ REA_OXLINT_THREADS: "3" }, true).stdout))
    .tasks.find((entry) => entry.taskId === "lint:checks")?.hash;
  expect(hashOne).toBeDefined();
  expect(hashTwo).toBe(hashOne);
  const executed = runWithEnv({
    REA_OXLINT_THREADS: "1",
    GITHUB_ACTIONS: "true",
  });
  expect(executed.status, executed.stdout + executed.stderr).toBe(0);
  expect(JSON.parse(await readFile(observed, "utf8"))).toEqual({
    threads: "1",
    ci: "true",
  });
});
