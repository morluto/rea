import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import { unrelatedTestBaseMessage } from "../../../scripts/lib/development-tests.mjs";
import { npmInvocation } from "../../../scripts/lib/npm-invocation.mjs";
import { execFileOutput } from "../../../src/process/ExecFileOutput.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { copyScriptsWithImports } from "../../support/scriptImportClosure.js";

const run = (
  root: string,
  command: string,
  arguments_: readonly string[],
  env?: NodeJS.ProcessEnv,
) =>
  execFileOutput(command, arguments_, {
    cwd: root,
    stopSignal: "SIGTERM",
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
    ...(env === undefined ? {} : { env }),
  });

const git = (root: string, ...arguments_: string[]) =>
  run(root, "git", arguments_);

const commit = (root: string, message: string) =>
  git(
    root,
    "-c",
    "user.name=REA fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--quiet",
    "-m",
    message,
  );

const fixture = async () => {
  const root = await createTestTempDirectory("rea-development-tests-");
  await mkdir(join(root, "src"));
  await copyScriptsWithImports(
    [
      "scripts/run-development-tests.mjs",
      "scripts/run-exact-tests.mjs",
      "scripts/run-exclusive.mjs",
      "scripts/run-exclusive-command.mjs",
    ],
    root,
  );
  await symlink(
    join(process.cwd(), "node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : undefined,
  );
  await writeFile(join(root, "package.json"), '{"type":"module"}\n');
  await writeFile(join(root, ".gitignore"), "node_modules\nselected.txt\n");
  await writeFile(
    join(root, "vitest.config.mjs"),
    'export default { test: { fsModuleCache: false, projects: [{ test: { name: "domain", fsModuleCache: false, include: ["src/**/*.test.ts"] } }] } };\n',
  );
  await writeFile(join(root, "src/value.ts"), "export const value = 1;\n");
  await writeFile(
    join(root, "src/value.test.ts"),
    'import { expect, it } from "vitest"; import { writeFileSync } from "node:fs"; import { value } from "./value.js"; it("checks the selected source", () => { expect(value).toBe(1); writeFileSync("selected.txt", String(value)); });\n',
  );
  await git(root, "init", "--quiet", "-b", "main");
  await git(root, "add", ".");
  await commit(root, "fixture");
  return root;
};

const multiProjectFixture = async (shared: string) => {
  const root = await fixture();
  await writeFile(
    join(root, "scripts/lib/complete-evidence.mjs"),
    'export const completeDetailCommands = async () => ["inspect-example"];\n',
  );
  await writeFile(
    join(root, shared),
    `import { inject, it } from "vitest";
import { writeFileSync } from "node:fs";
it("records the project and its CLI metadata", () => {
  writeFileSync("selected-" + process.env.REA_TEST_PROJECT + ".json", JSON.stringify(inject("cliDetailCommands") ?? null));
});
`,
  );
  await writeFile(
    join(root, "vitest.config.mjs"),
    'export default { test: { fsModuleCache: false, projects: ["domain", "acceptance", "cli-boundary"].map(name => ({ test: { name, fsModuleCache: false, env: { REA_TEST_PROJECT: name }, include: name === "domain" ? ["src/*.test.ts"] : ["src/shared*.test.ts"] } })) } };\n',
  );
  return root;
};

const testCommand = (root: string, ...arguments_: string[]) =>
  run(
    root,
    process.execPath,
    ["scripts/run-development-tests.mjs", ...arguments_],
    { ...process.env, NO_COLOR: "1" },
  );

const tracedTestCommand = (root: string, ...arguments_: string[]) =>
  run(
    root,
    process.execPath,
    ["scripts/run-development-tests.mjs", ...arguments_],
    { ...process.env, GIT_TRACE: "1" },
  );

describe("development test runner comparison base", () => {
  it("forwards the comparison base and dry run through check:changed", async () => {
    const root = await fixture();
    const base = (await git(root, "rev-parse", "HEAD")).stdout.trim();
    await git(root, "branch", "comparison");
    await writeFile(join(root, "src/value.ts"), "export const value = 2;\n");
    await git(root, "add", "src/value.ts");
    await commit(root, "change dependency");
    const { scripts }: { scripts: Record<string, string> } = JSON.parse(
      await readFile("package.json", "utf8"),
    );
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({
        type: "module",
        scripts: {
          "check:changed": scripts["check:changed"],
          "test:changed": scripts["test:changed"],
          "check:fast": "node fast-check.mjs",
        },
      }),
    );
    await writeFile(
      join(root, "fast-check.mjs"),
      'import { writeFileSync } from "node:fs"; writeFileSync("checked.txt", "ran");',
    );

    const npm = npmInvocation(
      [
        "--silent",
        "run",
        "check:changed",
        "--",
        "--base",
        "comparison",
        "--dry-run",
      ],
      process.env,
    );
    const { stdout } = await run(root, npm.command, npm.arguments);
    expect(JSON.parse(stdout)).toMatchObject({
      base: "comparison",
      baseCommit: base,
      dryRun: true,
      vitestArguments: expect.arrayContaining([`--changed=${base}`]),
    });
    expect(await readFile(join(root, "checked.txt"), "utf8")).toBe("ran");
    await expect(lstat(join(root, "selected.txt"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("keeps Git diagnostics out of the changed-test revision", async () => {
    const root = await fixture();
    const head = (await git(root, "rev-parse", "HEAD")).stdout.trim();
    const plan = await tracedTestCommand(
      root,
      "changed",
      "--base",
      "HEAD",
      "--dry-run",
    );
    expect(JSON.parse(plan.stdout)).toMatchObject({
      baseCommit: head,
      vitestArguments: expect.arrayContaining([`--changed=${head}`]),
    });
    expect(plan.stderr).toContain("merge-base");
  });

  it("distinguishes unrelated history from an unresolved base ref", async () => {
    const root = await fixture();
    await git(root, "switch", "--orphan", "unrelated");
    await writeFile(join(root, "README.md"), "# Unrelated history\n");
    await git(root, "add", "README.md");
    await commit(root, "unrelated root");
    await git(root, "switch", "main");

    await expect(
      testCommand(root, "changed", "--base", "unrelated", "--dry-run"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(unrelatedTestBaseMessage("unrelated")),
    });

    const head = (await git(root, "rev-parse", "HEAD")).stdout.trim();
    const recovered = await testCommand(
      root,
      "changed",
      "--base",
      "main",
      "--dry-run",
    );
    expect(JSON.parse(recovered.stdout).baseCommit).toBe(head);
  });

  it("tells a shallow checkout to deepen history when the base ref exists", async () => {
    const upstream = await fixture();
    const ancestor = (await git(upstream, "rev-parse", "HEAD")).stdout.trim();
    await git(upstream, "switch", "-c", "feature");
    await writeFile(
      join(upstream, "src/value.ts"),
      "export const value = 2;\n",
    );
    await git(upstream, "add", "src/value.ts");
    await commit(upstream, "feature work");
    await git(upstream, "switch", "main");
    await writeFile(join(upstream, "README.md"), "# Main advanced\n");
    await git(upstream, "add", "README.md");
    await commit(upstream, "main work");

    const root = await createTestTempDirectory(
      "rea-shallow-development-tests-",
    );
    await git(
      root,
      "clone",
      "--quiet",
      "--depth=1",
      "--no-single-branch",
      "--branch",
      "feature",
      pathToFileURL(upstream).href,
      ".",
    );
    await git(root, "fetch", "origin", "main");
    expect(
      (await git(root, "rev-parse", "--is-shallow-repository")).stdout.trim(),
    ).toBe("true");
    await expect(
      git(root, "rev-parse", "--verify", "origin/main"),
    ).resolves.toBeDefined();
    await expect(
      tracedTestCommand(root, "changed", "--dry-run"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Deepen the history for both refs (for example, with git fetch --unshallow)",
      ),
    });

    await git(root, "fetch", "--unshallow", "origin");
    const result = await testCommand(root, "changed", "--dry-run");
    expect(JSON.parse(result.stdout)).toMatchObject({
      baseCommit: ancestor,
      vitestArguments: expect.arrayContaining([`--changed=${ancestor}`]),
    });
  });
});

describe("development test runner symlink aliases", () => {
  it("rejects excluded file and directory aliases without running their targets", async ({
    skip,
  }) => {
    for (const { kind, mode } of [
      { kind: "file", mode: "focused" },
      { kind: "directory", mode: "local" },
    ] as const) {
      const root = await fixture();
      const included =
        kind === "file" ? join(root, "src") : join(root, "src", "domain");
      const includedTest = join(included, "value.test.ts");
      const alias =
        kind === "file"
          ? join(root, "src", "excluded.test.ts")
          : join(root, "src", "contracts");
      if (kind === "directory") {
        await mkdir(included);
        for (const name of ["value.ts", "value.test.ts"])
          await copyFile(join(root, "src", name), join(included, name));
      }
      try {
        await symlink(
          kind === "file" ? includedTest : included,
          alias,
          kind === "directory"
            ? process.platform === "win32"
              ? "junction"
              : "dir"
            : undefined,
        );
      } catch (cause) {
        if (
          process.platform === "win32" &&
          cause instanceof Error &&
          "code" in cause &&
          (cause.code === "EPERM" || cause.code === "EACCES")
        )
          skip("Windows symlink creation requires unavailable privileges");
        throw cause;
      }
      const selectedAlias =
        kind === "file"
          ? "src/excluded.test.ts"
          : "src/contracts/value.test.ts";
      const includedSelection =
        kind === "file" ? "src/value.test.ts" : "src/domain/value.test.ts";
      await writeFile(
        join(root, "vitest.config.mjs"),
        `export default { test: { fsModuleCache: false, projects: [{ test: { name: "domain", fsModuleCache: false, include: ["${includedSelection}"] } }] } };\n`,
      );

      await expect(
        testCommand(root, mode, selectedAlias),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(
          `Selected test files were not discovered: ${selectedAlias}`,
        ),
      });
      await expect(
        readFile(join(root, "selected.txt"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await testCommand(root, mode, includedSelection);
      expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
    }
  });
});

describe("development test runner prerequisite ownership", () => {
  it("prepares artifacts for filesystem aliases without folding distinct filenames", async () => {
    const root = await fixture();
    const canonical = "tests/boundary/mcp/guidanceMcp.test.ts";
    const selected = "tests/boundary/mcp/GUIDANCEMcp.test.ts";
    await mkdir(join(root, "tests/boundary/mcp"), { recursive: true });
    await writeFile(
      join(root, canonical),
      "// Artifact-consuming test fixture\n",
    );
    let sameFile = true;
    try {
      await lstat(join(root, selected));
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        cause.code !== "ENOENT"
      )
        throw cause;
      sameFile = false;
      await writeFile(join(root, selected), "// Distinct test fixture\n");
    }
    for (const path of [canonical, selected]) {
      const result = await testCommand(root, "focused", path, "--dry-run");
      expect(JSON.parse(result.stdout)).toMatchObject({
        paths: [path],
        needsBuild: true,
        artifactTasks:
          path === canonical || sameFile ? ["artifacts:skills"] : [],
        vitestArguments: ["run", path],
      });
    }
  });

  it("retains built-project admission for an aliased provider conformance test", async ({
    skip,
  }) => {
    const root = await fixture();
    const directory = "tests/conformance/providers/hopper";
    const canonical = `${directory}/realHopperSearch.test.ts`;
    const selected = `${directory}/REALHopperSearch.test.ts`;
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, canonical), "// Built conformance fixture\n");
    try {
      await lstat(join(root, selected));
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
        skip("The host distinguishes the selected filename casing");
      throw cause;
    }
    const result = await testCommand(root, "focused", selected, "--dry-run");
    expect(JSON.parse(result.stdout)).toMatchObject({
      paths: [selected],
      needsBuild: true,
      vitestArguments: ["run", selected],
    });
    await expect(
      testCommand(root, "local", selected, "--dry-run"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        `Use test:focused for built test projects: ${selected}`,
      ),
    });
  });
});

describe("development test runner exact selection", () => {
  it("matches selected path casing to the host filesystem", async () => {
    const root = await fixture();
    try {
      await lstat(join(root, "src/VALUE.test.ts"));
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        cause.code !== "ENOENT"
      )
        throw cause;
      await expect(
        testCommand(root, "focused", "src/VALUE.test.ts"),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("ENOENT"),
      });
      return;
    }
    await testCommand(root, "focused", "src/VALUE.test.ts");
    expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
  });

  it("matches Unicode-normalized aliases by filesystem identity", async () => {
    const root = await fixture();
    const composed = "caf\u00e9.test.ts";
    const decomposed = composed.normalize("NFD");
    await writeFile(
      join(root, "src", composed),
      'import { it } from "vitest"; it("checks the selected Unicode path", () => {});\n',
    );
    const selected = join(root, "src", decomposed);
    try {
      await lstat(selected);
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        cause.code !== "ENOENT"
      )
        throw cause;
      await expect(
        testCommand(root, "focused", `src/${decomposed}`),
      ).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining("ENOENT"),
      });
      return;
    }
    const result = await testCommand(root, "focused", `src/${decomposed}`);
    expect(result.stdout).toContain("1 passed");
  });

  it.each(["local", "focused"])(
    "runs only the exact selected file in %s mode",
    async (mode) => {
      const root = await fixture();
      await mkdir(join(root, "src", "nested", "src"), { recursive: true });
      await writeFile(
        join(root, "src", "nested", "src", "value.test.ts"),
        'import { it } from "vitest"; it("must not run", () => { throw new Error("unselected nested test ran"); });\n',
      );
      const result = await testCommand(root, mode, "src/value.test.ts");
      expect(result.stdout).toContain("1 passed");
      expect(result.stdout).not.toContain("nested/src/value.test.ts");
      expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
    },
  );

  it("fails when any selected existing test file is excluded from discovery", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "src", "excluded.test.ts"),
      'import { it } from "vitest"; it("excluded", () => {});\n',
    );
    await writeFile(
      join(root, "vitest.config.mjs"),
      'export default { test: { fsModuleCache: false, projects: [{ test: { name: "domain", fsModuleCache: false, include: ["src/value.test.ts"] } }] } };\n',
    );
    await expect(
      testCommand(root, "focused", "src/value.test.ts", "src/excluded.test.ts"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Selected test files were not discovered: src/excluded.test.ts",
      ),
    });
  });

  it("runs every selected file and preserves selected test failures", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "src", "failure.test.ts"),
      'import { it } from "vitest"; it("selected failure", () => { throw new Error("selected regression"); });\n',
    );
    await expect(
      testCommand(root, "focused", "src/value.test.ts", "src/failure.test.ts"),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("1 failed | 1 passed"),
      stderr: expect.stringContaining("selected regression"),
    });
    expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
  });

  it.each([
    ["focused", "src/sharedCli.test.ts", null],
    ["ci-selected", "src/sharedMcp.test.ts", null],
    ["ci-selected", "src/sharedCli.test.ts", ["inspect-example"]],
  ] as const)(
    "keeps all selected projects and scopes built CLI metadata for %s %s",
    async (mode, shared, expected) => {
      const root = await multiProjectFixture(shared);
      const files = ["src/value.test.ts", shared];
      const result =
        mode === "focused"
          ? await testCommand(root, mode, ...files)
          : await run(
              root,
              process.execPath,
              ["scripts/run-exact-tests.mjs", mode, ...files],
              { ...process.env, NO_COLOR: "1" },
            );
      expect(result.stdout).toContain("4 passed");
      expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
      const metadata = async (name: string): Promise<unknown> =>
        JSON.parse(await readFile(join(root, `selected-${name}.json`), "utf8"));
      expect(await metadata("domain")).toBeNull();
      expect(await metadata("acceptance")).toEqual(expected);
      expect(await metadata("cli-boundary")).toEqual(expected);
    },
  );

  it("fails an exact file with no tests even when another selected file passes", async () => {
    const root = await fixture();
    await writeFile(join(root, "src", "empty.test.ts"), "export {};\n");
    await expect(
      testCommand(root, "focused", "src/value.test.ts", "src/empty.test.ts"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("No test suite found"),
    });
    expect(await readFile(join(root, "selected.txt"), "utf8")).toBe("1");
  });
});

it("shares canonical schemas only for the lifetime of the fast built run", async () => {
  const root = await multiProjectFixture("src/sharedMcp.test.ts");
  await mkdir(join(root, "src/kernel"));
  await mkdir(join(root, "tests/fixtures"), { recursive: true });
  for (const file of [
    "src/kernel/isRecord.ts",
    "tests/fixtures/canonicalOutputSchema.ts",
  ])
    await copyFile(file, join(root, file));
  await mkdir(join(root, ".cache"), { recursive: true });
  await writeFile(
    join(root, ".cache/ci-fast-test-data.json.zst"),
    zstdCompressSync(
      JSON.stringify({
        cliDetailCommands: ["shared-example"],
        schemas: [
          { name: "discover", output: { type: "array" } },
          {
            name: "inspect",
            input: { type: "string" },
            output: { type: "object" },
          },
        ],
      }),
    ),
  );
  await writeFile(
    join(root, "src/sharedSchemas.test.ts"),
    `import { expect, inject, it } from "vitest";
import { writeFileSync } from "node:fs";
import { canonicalInputSchema, canonicalOutputSchema, lazyCanonicalToolDefinition } from "../tests/fixtures/canonicalOutputSchema.js";
it("resolves snapshots by tool name", () => {
  expect(process.env.REA_CI_FAST_TEST_DATA).toBeUndefined();
  expect(inject("cliDetailCommands")).toEqual(["shared-example"]);
  const definition = lazyCanonicalToolDefinition({ name: "inspect" });
  expect(definition().outputSchema).toEqual({ type: "object" });
  expect(definition()).toBe(definition());
  expect(canonicalInputSchema("inspect")).toEqual({ type: "string" });
  expect(canonicalOutputSchema("discover")).toEqual({ type: "array" });
  expect(() => canonicalInputSchema("discover")).toThrow("Missing canonical input schema for discover");
  expect(() => lazyCanonicalToolDefinition({ name: "absent" })).toThrow("No tool contract named absent");
  const path = new Map(inject("canonicalSchemaFiles")).get("inspect");
  writeFileSync("schema-" + process.env.REA_TEST_PROJECT, path);
});
`,
  );
  await run(
    root,
    process.execPath,
    ["scripts/run-exact-tests.mjs", "ci-fast-built", "--maxWorkers=1"],
    { ...process.env, REA_CI_FAST_TEST_DATA: "1" },
  );
  const path = await readFile(join(root, "schema-acceptance"), "utf8");
  expect(await readFile(join(root, "schema-cli-boundary"), "utf8")).toBe(path);
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(root, "schema-domain"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

describe("development test runner cancellation", () => {
  it.runIf(process.platform !== "win32")(
    "waits for the owned test process group on cancellation",
    async () => {
      const root = await fixture();
      const ready = join(root, "descendant-ready");
      const activity = join(root, "descendant-activity");
      const release = join(root, "descendant-release");
      await writeFile(
        join(root, "descendant.cjs"),
        `
        const fs = require("node:fs");
        process.on("SIGTERM", () => {});
        fs.writeFileSync("descendant-activity", "active\\n");
        fs.writeFileSync("descendant-ready", "ready");
        const timer = setInterval(() => {
          if (fs.existsSync("descendant-release")) { clearInterval(timer); clearTimeout(deadline); return; }
          fs.appendFileSync("descendant-activity", "active\\n");
        }, 20);
        const deadline = setTimeout(() => clearInterval(timer), 10000);
      `,
      );
      await writeFile(
        join(root, "src/value.test.ts"),
        'import { it } from "vitest"; import { spawn } from "node:child_process"; it("waits", async () => { spawn(process.execPath, ["descendant.cjs"], { stdio: "ignore" }); await new Promise(() => {}); }, 30000);',
      );
      const runner = spawn(
        process.execPath,
        ["scripts/run-development-tests.mjs", "local", "src/value.test.ts"],
        { cwd: root, stdio: "ignore" },
      );
      const closed = new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) =>
        runner.once("exit", (code, signal) => resolve({ code, signal })),
      );
      try {
        let started = false;
        for (let attempt = 0; attempt < 200; attempt += 1) {
          try {
            await readFile(ready);
            started = true;
            break;
          } catch (cause) {
            if (
              !(cause instanceof Error) ||
              !("code" in cause) ||
              cause.code !== "ENOENT"
            )
              throw cause;
            await delay(50);
          }
        }
        expect(started).toBe(true);
        runner.kill("SIGTERM");
        expect(await closed).toEqual({ code: 143, signal: null });
        const stopped = await readFile(activity, "utf8");
        await delay(100);
        expect(await readFile(activity, "utf8")).toBe(stopped);
      } finally {
        await writeFile(release, "stop");
        if (runner.exitCode === null && runner.signalCode === null)
          runner.kill("SIGTERM");
        await closed;
      }
    },
  );
});

describe("development test runner public CLI", () => {
  it("plans an exact local test without building", async () => {
    const root = await fixture();
    const { stdout } = await testCommand(
      root,
      "local",
      "src/value.test.ts",
      "--dry-run",
    );
    expect(JSON.parse(stdout)).toMatchObject({
      needsBuild: false,
      artifactTasks: [],
      vitestArguments: expect.arrayContaining([
        "run",
        "--project",
        "domain",
        "--project",
        "services",
        "--project",
        "adapters",
        "--project",
        "composition",
        "--project",
        "conformance",
        "--project",
        "evaluation",
        "src/value.test.ts",
      ]),
    });
  });

  it("uses committed dependency changes to select source tests and reports failures", async () => {
    const root = await fixture();
    const { stdout: base } = await git(root, "rev-parse", "HEAD");
    await writeFile(join(root, "src/value.ts"), "export const value = 2;\n");
    await git(root, "add", "src/value.ts");
    await commit(root, "change dependency");
    await expect(
      testCommand(root, "changed", "--base", base.trim()),
    ).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringContaining("src/value.test.ts"),
      stderr: expect.stringContaining("expected 2 to be 1"),
    });
  });

  it("compares with origin/main by default and passes a committed branch fix", async () => {
    const root = await fixture();
    const { stdout: baseline } = await git(root, "rev-parse", "HEAD");
    await git(root, "update-ref", "refs/remotes/origin/main", baseline.trim());
    await git(root, "switch", "--quiet", "-c", "regression");
    await writeFile(join(root, "src/value.ts"), "export const value = 2;\n");
    await writeFile(
      join(root, "src/value.test.ts"),
      'import { expect, it } from "vitest"; import { value } from "./value.js"; it("checks current source", () => expect(value).toBe(2));\n',
    );
    await git(root, "add", "src");
    await commit(root, "regression fix");
    expect((await git(root, "status", "--porcelain")).stdout).toBe("");

    const changed = await testCommand(root, "changed");
    expect(changed.stdout).toContain("1 passed");
  });

  it("reports a missing comparison base and rejects missing or compiled-boundary paths", async () => {
    const root = await fixture();
    await expect(
      testCommand(root, "changed", "--base", "missing-test-base", "--dry-run"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "Fetch origin/main or pass --base REVISION",
      ),
    });
    await expect(
      testCommand(root, "focused", "src/missing.test.ts"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("ENOENT"),
    });
    await expect(
      testCommand(root, "local", "tests/acceptance/runtime.test.ts"),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Use test:focused"),
    });
  });
});
