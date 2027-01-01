import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";
import { z } from "zod";

import {
  resolveTypeScriptCompiler,
  selectTypeScriptCompiler,
} from "../../../scripts/run-typescript.mjs";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const repository = fileURLToPath(new URL("../../../", import.meta.url));
const launcher = join(repository, "scripts/run-typescript.mjs");
const require = createRequire(import.meta.url);
const rustPackage = z
  .object({
    version: z.string(),
    optionalDependencies: z.record(z.string(), z.string()),
  })
  .parse(
    JSON.parse(await readFile(require.resolve("tsrs/package.json"), "utf8")),
  );
const officialPackage = z
  .object({ version: z.string() })
  .parse(
    JSON.parse(
      await readFile(require.resolve("typescript/package.json"), "utf8"),
    ),
  );
const execute = (
  script: string,
  args: string[],
  environment: NodeJS.ProcessEnv = {},
) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    timeout: 15_000,
    env: { ...process.env, ...environment, TURBO_HASH: undefined },
  });

it.each([
  ["linux", "x64", "tsrs"],
  ["linux", "arm64", "tsrs"],
  ["darwin", "arm64", "tsrs"],
  ["darwin", "x64", "tsrs"],
  ["win32", "x64", "typescript"],
  ["win32", "arm64", "typescript"],
  ["android", "arm64", "typescript"],
  ["freebsd", "x64", "typescript"],
  ["freebsd", "arm64", "typescript"],
  ["linux", "riscv64", "typescript"],
])(
  "selects %s/%s compiler %s from the pinned inventory",
  (platform, arch, compiler) => {
    expect(
      selectTypeScriptCompiler(
        platform,
        arch,
        rustPackage.optionalDependencies,
      ),
    ).toBe(compiler);
  },
);

it("keeps Windows compiler state and CPU limits separate by project", async () => {
  const root = await createTestTempDirectory("rea-typescript-resource-limit-");
  const script = join(root, "run-typescript.mjs");
  await copyFile(launcher, script);
  const rust = join(root, "node_modules", "tsrs");
  const official = join(root, "node_modules", "typescript");
  await mkdir(rust, { recursive: true });
  await mkdir(official, { recursive: true });
  await writeFile(join(rust, "package.json"), '{"optionalDependencies":{}}');
  await writeFile(
    join(official, "package.json"),
    '{"version":"fixture","bin":{"tsc":"cli.mjs"}}',
  );
  await writeFile(
    join(official, "cli.mjs"),
    "console.log(JSON.stringify({ limit: process.env.GOMAXPROCS, args: process.argv.slice(4) }));\n",
  );
  const cache = join(root, "windows-typecheck");
  for (const [project, directory] of [
    ["application", cache],
    ["scripts", cache],
    ["application", undefined],
    ["scripts", undefined],
    [undefined, cache],
  ] as const) {
    const args =
      project === "scripts"
        ? ["--noEmit", "-p", "tsconfig.scripts.json"]
        : ["--noEmit"];
    const result = execute(
      script,
      [...(project ? [`--${project}-typecheck`] : []), ...args],
      {
        GOMAXPROCS: "2",
        REA_WINDOWS_APPLICATION_TYPECHECK_GOMAXPROCS: "4",
        REA_WINDOWS_TYPECHECK_CACHE: directory,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      limit:
        project === "application" && process.platform === "win32" ? "4" : "2",
      args:
        process.platform === "win32" && project && directory
          ? [
              ...args,
              "--incremental",
              "--tsBuildInfoFile",
              join(directory, `${project}.tsbuildinfo`),
            ]
          : args,
    });
  }
});

it.runIf(
  process.platform === "win32" || resolveTypeScriptCompiler().name === "tsrs",
)(
  "rechecks changed inputs with separate compiler state for each project",
  async () => {
    const root = await createTestTempDirectory("rea-typescript-incremental-");
    const cache = join(root, "state");
    const check = (project: string) =>
      execute(
        launcher,
        [
          `--${project}-typecheck`,
          "--noEmit",
          "-p",
          join(root, `${project}.json`),
        ],
        process.platform === "win32"
          ? { REA_WINDOWS_TYPECHECK_CACHE: cache }
          : { REA_TSRS_TYPECHECK_CACHE: cache },
      );
    const valid = "export const value: number = 1;\n";
    for (const project of ["application", "scripts"]) {
      await writeFile(join(root, `${project}.ts`), valid);
      await writeFile(
        join(root, `${project}.json`),
        JSON.stringify({
          compilerOptions: { types: [], lib: ["ES2023"], skipLibCheck: true },
          files: [`${project}.ts`],
        }),
      );
      const result = check(project);
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
    const state = (project: string) =>
      readFile(join(cache, `${project}.tsbuildinfo`));
    const application = await state("application");
    const scripts = await state("scripts");
    expect(application.length).toBeGreaterThan(0);
    expect(scripts.length).toBeGreaterThan(0);
    expect(scripts).not.toEqual(application);
    const input = join(root, "scripts.ts");
    await writeFile(input, 'export const value: number = "invalid";\n');
    const invalid = check("scripts");
    expect(invalid.status).toBeGreaterThan(0);
    expect(invalid.stdout + invalid.stderr).toContain("TS2322");
    await writeFile(input, valid);
    const repaired = check("scripts");
    expect(repaired.status, repaired.stdout + repaired.stderr).toBe(0);
    expect(await state("application")).toEqual(application);
  },
);

it("always retains the official compiler on Windows", () => {
  expect(
    selectTypeScriptCompiler("win32", "x64", { "@tsrs/win32-x64": "future" }),
  ).toBe("typescript");
});

it("runs the selected installed compiler", () => {
  const result = execute(launcher, ["--version"]);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  const compiler = selectTypeScriptCompiler(
    process.platform,
    process.arch,
    rustPackage.optionalDependencies,
  );
  expect(result.stdout).toContain(
    compiler === "tsrs"
      ? `tsrs ${rustPackage.version}`
      : `Version ${officialPackage.version}`,
  );
});

it("forwards build arguments and preserves real type errors and exit status", async () => {
  const root = await createTestTempDirectory("rea-typescript-compiler-");
  const input = join(root, "input.ts");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        target: "ES2023",
        types: [],
        outDir: "output",
      },
      files: ["input.ts"],
    }),
  );
  await writeFile(input, "export const value: number = 1;\n");
  const valid = execute(launcher, ["-p", root, "--pretty", "false"]);
  expect(valid.error).toBeUndefined();
  expect(valid.status, valid.stdout + valid.stderr).toBe(0);
  expect(await readFile(join(root, "output/input.js"), "utf8")).toContain(
    "value = 1",
  );
  const resourceArgs =
    resolveTypeScriptCompiler().name === "tsrs"
      ? ["--checkers", "1", "--maxMemory", "1G"]
      : ["--checkers", "1"];
  const checked = execute(launcher, ["-p", root, "--noEmit", ...resourceArgs]);
  expect(checked.error).toBeUndefined();
  expect(checked.status, checked.stdout + checked.stderr).toBe(0);
  await writeFile(input, 'export const value: number = "invalid";\n');
  const invalid = execute(launcher, [
    "-p",
    root,
    "--noEmit",
    "--pretty",
    "false",
  ]);
  const direct = execute(resolveTypeScriptCompiler().launcher, [
    "-p",
    root,
    "--noEmit",
    "--pretty",
    "false",
  ]);
  expect(direct.error).toBeUndefined();
  expect(direct.status, direct.stdout + direct.stderr).toBeGreaterThan(0);
  expect(direct.stdout + direct.stderr).toContain("TS2322");
  expect(invalid.error).toBeUndefined();
  expect(invalid.status, invalid.stdout + invalid.stderr).toBe(direct.status);
  expect(invalid.stdout + invalid.stderr).toContain("TS2322");
  expect(await readFile(join(root, "output/input.js"), "utf8")).toContain(
    "value = 1",
  );
});

it.each(["--build", "-B"])(
  "emits with the launcher in %s mode",
  async (flag) => {
    const root = await createTestTempDirectory("rea-typescript-build-mode-");
    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { outDir: "output", types: [] },
        files: ["input.ts"],
      }),
    );
    await writeFile(
      join(root, "input.ts"),
      "export const value: number = 1;\n",
    );

    const result = execute(launcher, [flag, root, "--pretty", "false"]);

    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(await readFile(join(root, "output/input.js"), "utf8")).toContain(
      "value = 1",
    );
  },
);

it("preserves type errors when the launcher is invoked through a linked checkout", async () => {
  const root = await createTestTempDirectory("rea-typescript-link-");
  const linked = join(root, "linked checkout");
  await symlink(
    repository,
    linked,
    process.platform === "win32" ? "junction" : "dir",
  );
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { types: [] },
      files: ["input.ts"],
    }),
  );
  await writeFile(
    join(root, "input.ts"),
    'export const value: number = "invalid";\n',
  );

  const result = execute(join(linked, "scripts/run-typescript.mjs"), [
    "-p",
    root,
    "--noEmit",
    "--pretty",
    "false",
  ]);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stdout + result.stderr).toBeGreaterThan(0);
  expect(result.stdout + result.stderr).toContain("TS2322");
});

it.skipIf(process.platform === "win32")(
  "does not retry failed supported compilers with the official compiler",
  async () => {
    const root = await createTestTempDirectory("rea-typescript-failure-");
    const script = join(root, "run-typescript.mjs");
    await copyFile(launcher, script);
    for (const name of ["tsrs", "typescript"]) {
      const directory = join(root, "node_modules", name);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "package.json"),
        JSON.stringify({
          name,
          type: "module",
          bin: { [name === "tsrs" ? "tsrs" : "tsc"]: "cli.mjs" },
          optionalDependencies: {
            [`@tsrs/${process.platform}-${process.arch}`]: "fixture",
          },
        }),
      );
      await writeFile(
        join(directory, "cli.mjs"),
        name === "tsrs"
          ? 'console.error("supported compiler failed"); process.exitCode = 42;\n'
          : 'console.log("unexpected fallback");\n',
      );
    }
    const result = execute(script, ["--noEmit"]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(42);
    expect(result.stderr).toContain("supported compiler failed");
    expect(result.stdout).not.toContain("unexpected fallback");
    await writeFile(
      join(root, "node_modules/tsrs/package.json"),
      JSON.stringify({
        name: "tsrs",
        bin: { tsrs: "missing.mjs" },
        optionalDependencies: {
          [`@tsrs/${process.platform}-${process.arch}`]: "fixture",
        },
      }),
    );
    const missing = execute(script, ["--noEmit"]);
    expect(missing.status, missing.stdout + missing.stderr).toBe(1);
    expect(missing.stderr).toContain("ERR_MODULE_NOT_FOUND");
    expect(missing.stdout).not.toContain("unexpected fallback");
  },
);

it.each([undefined, "typescript@stale"])(
  "rejects missing or stale compiler identity %s inside a Turbo task",
  (identity) => {
    const result = spawnSync(process.execPath, [launcher, "--version"], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        TURBO_HASH: "compiler-task",
        REA_TYPESCRIPT_COMPILER: identity,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toContain("Compiler identity is missing or stale");
  },
);
