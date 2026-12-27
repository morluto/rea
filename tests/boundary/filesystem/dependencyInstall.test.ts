import { spawn, spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { asRecord } from "../../../src/kernel/isRecord.js";

import { linkFixtureNodeModules } from "../../fixtures/nodeModulesLinks.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { copyScriptsWithImports } from "../../support/scriptImportClosure.js";

const script = join(process.cwd(), "scripts", "check-dependency-install.mjs");
const sourceRoot = process.cwd();

const fixture = async (
  installedVersion?: string,
  omitDevDependency = false,
  integrities?: {
    readonly locked: string | undefined;
    readonly installed: string | undefined;
  },
) => {
  const root = await createTestTempDirectory("rea-deps-");
  await mkdir(join(root, "node_modules"));
  const manifest = {
    dependencies: { alpha: "1.0.0" },
    devDependencies: { beta: "2.0.0" },
  };
  await writeFile(join(root, "package.json"), JSON.stringify(manifest));
  await writeFile(
    join(root, "package-lock.json"),
    JSON.stringify({
      packages: {
        "": manifest,
        "node_modules/alpha": {
          version: "1.0.0",
          integrity: integrities?.locked,
        },
        "node_modules/beta": { version: "2.0.0" },
      },
    }),
  );
  await writeFile(
    join(root, "node_modules", ".package-lock.json"),
    JSON.stringify({
      packages: {
        "node_modules/alpha": {
          version: installedVersion ?? "1.0.0",
          integrity: integrities?.installed,
        },
        ...(omitDevDependency
          ? {}
          : { "node_modules/beta": { version: "2.0.0" } }),
        "node_modules/unrelated": { version: "9.0.0" },
      },
    }),
  );
  const installed: [string, string][] = [
    ["alpha", installedVersion ?? "1.0.0"],
  ];
  if (!omitDevDependency) installed.push(["beta", "2.0.0"]);
  for (const [name, version] of installed) {
    const directory = join(root, "node_modules", name);
    await mkdir(directory);
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify({ name, version }),
    );
  }
  return root;
};

it("checks dependencies before locking and preserves the artifact command exit code", async () => {
  const run = (cwd: string) =>
    spawnSync(
      process.execPath,
      [
        join(sourceRoot, "scripts", "run-exclusive.mjs"),
        "--check-deps",
        "artifacts",
        process.execPath,
        "-e",
        "process.exitCode = 47",
      ],
      { cwd, encoding: "utf8" },
    );
  const stale = await fixture("0.0.0");
  const blocked = run(stale);
  expect(blocked.status).toBe(1);
  expect(blocked.stderr).toContain("alpha: installed 0.0.0, expected 1.0.0");
  await expect(
    readFile(join(stale, ".cache", "rea-command-locks", "artifacts.sqlite")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  const launched = run(await fixture());
  expect(launched.status, launched.stderr).toBe(47);
});

describe("dependency install freshness", () => {
  it("accepts matching direct packages and ignores extraneous packages", async () => {
    const result = spawnSync(process.execPath, [script], {
      cwd: await fixture(),
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    "package.json",
    "package-lock.json",
    "node_modules/.package-lock.json",
    "node_modules/alpha/package.json",
  ])("accepts a single leading UTF-8 BOM in %s", async (path) => {
    const root = await fixture();
    const file = join(root, path);
    await writeFile(file, "\uFEFF" + (await readFile(file, "utf8")));
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    [
      {
        dependencies: { alpha: "1.0.0" },
        devDependencies: { beta: "2.0.0", gamma: "3.0.0" },
      },
      "devDependencies.gamma",
    ],
    [
      { dependencies: { alpha: "2.0.0" }, devDependencies: { beta: "2.0.0" } },
      "dependencies.alpha",
    ],
    [{ dependencies: { alpha: "1.0.0" } }, "devDependencies.beta"],
  ])("rejects root declaration drift at %j", async (manifest, dependency) => {
    const root = await fixture();
    await writeFile(join(root, "package.json"), JSON.stringify(manifest));
    await rm(join(root, "node_modules", ".package-lock.json"));
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(dependency);
    expect(result.stderr).toContain("npm install --include=dev");
    expect(result.stderr).not.toContain("Run `npm ci --include=dev`");
  });

  it.each([
    ["3.0.0", undefined, 1],
    ["3.0.0", "2.0.0", 1],
    [undefined, "3.0.0", 1],
    ["3.0.0", "3.0.0", 0],
  ] as const)(
    "checks optional declarations (%s declared, %s locked) with the package omitted",
    async (declared, locked, status) => {
      const root = await fixture();
      const manifest = (gamma: string | undefined) => ({
        dependencies: { alpha: "1.0.0" },
        devDependencies: { beta: "2.0.0" },
        optionalDependencies: gamma === undefined ? undefined : { gamma },
      });
      await writeFile(
        join(root, "package.json"),
        JSON.stringify(manifest(declared)),
      );
      const lockPath = join(root, "package-lock.json");
      const lock = asRecord(JSON.parse(await readFile(lockPath, "utf8")));
      await writeFile(
        lockPath,
        JSON.stringify({
          packages: { ...asRecord(lock?.packages), "": manifest(locked) },
        }),
      );
      const result = spawnSync(process.execPath, [script], {
        cwd: root,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(status);
      if (status === 1) {
        expect(result.stderr).toContain("optionalDependencies.gamma");
        expect(result.stderr).toContain("npm install --include=dev");
      }
    },
  );

  it("reports a direct version mismatch with one remediation", async () => {
    const result = spawnSync(process.execPath, [script], {
      cwd: await fixture("0.9.0"),
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("alpha: installed 0.9.0, expected 1.0.0");
    expect(result.stderr).toContain("npm ci");
  });

  it("reports recovery that includes omitted development dependencies", async () => {
    const result = spawnSync(process.execPath, [script], {
      cwd: await fixture(undefined, true),
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "beta: missing from the installed dependency lockfile",
    );
    expect(result.stderr).toContain("Run `npm ci --include=dev`, then retry.");
  });

  it("reports a missing direct package even when both lockfiles agree", async () => {
    const root = await fixture();
    await rm(join(root, "node_modules", "alpha"), { recursive: true });
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("alpha: installed package.json is missing");
    expect(result.stderr).toContain("npm ci");
  });

  it("rejects a different package restored at the locked version", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "node_modules", "alpha", "package.json"),
      JSON.stringify({ name: "other", version: "1.0.0" }),
    );
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'alpha: installed package.json name "other", expected alpha',
    );
    expect(result.stderr).toContain("npm ci");
  });

  it.each([
    { label: "matching", name: "actual", status: 0 },
    { label: "wrong", name: "other", status: 1 },
    { label: "missing", name: undefined, status: 1 },
  ] as const)(
    "checks the $label installed package name behind an npm alias",
    async ({ name, status }) => {
      const root = await fixture();
      const manifest = {
        dependencies: { alpha: "npm:actual@1.0.0" },
        devDependencies: { beta: "2.0.0" },
      };
      await writeFile(join(root, "package.json"), JSON.stringify(manifest));
      await writeFile(
        join(root, "package-lock.json"),
        JSON.stringify({
          packages: {
            "": manifest,
            "node_modules/alpha": { name: "actual", version: "1.0.0" },
            "node_modules/beta": { version: "2.0.0" },
          },
        }),
      );
      await writeFile(
        join(root, "node_modules", "alpha", "package.json"),
        JSON.stringify({ name, version: "1.0.0" }),
      );
      const result = spawnSync(process.execPath, [script], {
        cwd: root,
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(status);
      if (status === 1)
        expect(result.stderr).toContain(
          `alpha: installed package.json name ${JSON.stringify(name) ?? "(missing)"}, expected actual`,
        );
    },
  );

  it("rejects a restored package version when both lockfiles agree", async () => {
    const root = await fixture();
    await writeFile(
      join(root, "node_modules", "alpha", "package.json"),
      JSON.stringify({ name: "alpha", version: "0.9.0" }),
    );
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'alpha: installed package.json version "0.9.0", expected 1.0.0',
    );
  });

  it.each([
    ['{"name":"alpha"}', "has no version"],
    ['{"name":', "is not valid JSON"],
    ['\uFEFF\uFEFF{"version":"1.0.0"}', "is not valid JSON"],
    [' \uFEFF{"version":"1.0.0"}', "is not valid JSON"],
    ['\uFEFF{"version":"0.9.0"}', 'version "0.9.0", expected 1.0.0'],
  ])(
    "rejects an unusable installed manifest (%s)",
    async (manifest, reason) => {
      const root = await fixture();
      await writeFile(
        join(root, "node_modules", "alpha", "package.json"),
        manifest,
      );
      const result = spawnSync(process.execPath, [script], {
        cwd: root,
        encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        `alpha: installed package.json ${reason}`,
      );
    },
  );

  it("runs from a script path containing URL-escaped characters", async () => {
    const root = await fixture("0.9.0");
    const scriptDirectory = join(root, "path with spaces");
    const copiedScript = join(scriptDirectory, "check-dependency-install.mjs");
    await mkdir(scriptDirectory);
    await copyFile(script, copiedScript);

    const result = spawnSync(process.execPath, [copiedScript], {
      cwd: root,
      encoding: "utf8",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("alpha: installed 0.9.0, expected 1.0.0");
  });

  it("rejects stale dependencies through a linked script directory", async () => {
    const root = await fixture("0.9.0");
    const linked = join(root, "linked scripts");
    await symlink(
      dirname(script),
      linked,
      process.platform === "win32" ? "junction" : "dir",
    );
    const result = spawnSync(
      process.execPath,
      [join(linked, "check-dependency-install.mjs")],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("alpha: installed 0.9.0, expected 1.0.0");
  });

  it("checks installed dependencies before restoring a cached build", async () => {
    const root = await createBuildCacheFixture();
    const seeded = await runNpm(root, ["run", "build:cached"]);
    expect(seeded.status, `${seeded.stdout}${seeded.stderr}`).toBe(0);

    const rootLock = asRecord(
      JSON.parse(await readFile(join(root, "package-lock.json"), "utf8")),
    );
    const lockPackages = asRecord(rootLock?.packages);
    const rootPackage = asRecord(lockPackages?.[""]);
    const directDependencies = {
      ...asRecord(rootPackage?.dependencies),
      ...asRecord(rootPackage?.devDependencies),
    };
    const dependencyName = Object.keys(directDependencies).sort()[0];
    if (dependencyName === undefined)
      throw new Error("fixture has no direct dependencies");
    const dependencyPath = `node_modules/${dependencyName}`;
    const expectedDependency = asRecord(lockPackages?.[dependencyPath]);
    if (typeof expectedDependency?.version !== "string")
      throw new Error(
        `fixture is missing the locked ${dependencyName} version`,
      );
    const installedLockPath = join(root, "node_modules", ".package-lock.json");
    const installedLock = asRecord(
      JSON.parse(await readFile(installedLockPath, "utf8")),
    );
    const packages = asRecord(installedLock?.packages);
    const installedDependency = asRecord(packages?.[dependencyPath]);
    if (installedDependency === undefined)
      throw new Error(`fixture is missing installed ${dependencyName}`);
    installedDependency.version = "0.0.0";
    await writeFile(installedLockPath, JSON.stringify(installedLock));

    const blocked = await runNpm(root, ["run", "build:cached"]);
    expect(blocked.status).toBe(1);
    expect(blocked.stderr).toContain(
      `${dependencyName}: installed 0.0.0, expected ${expectedDependency.version}`,
    );

    const cached = await runTurbo(root);
    expect(cached.status, cached.stderr).toBe(0);
    expect(`${cached.stdout}${cached.stderr}`).toMatch(/cache hit/u);
  });

  it("preserves caller resource controls in strict cached builds without hashing their values", async () => {
    const root = await createBuildCacheFixture();
    const environment = {
      ...process.env,
      TURBO_ENV_MODE: "strict",
      GOMAXPROCS: "1",
      GOMEMLIMIT: "384MiB",
      UV_THREADPOOL_SIZE: "2",
      REA_TEST_UNLISTED_ENV: "filtered",
    };

    const built = await runNpm(root, ["run", "build:cached"], environment);
    expect(built.status, `${built.stdout}${built.stderr}`).toBe(0);
    expect(
      JSON.parse(await readFile(join(root, "resource-controls.json"), "utf8")),
    ).toEqual({
      GOMAXPROCS: "1",
      GOMEMLIMIT: "384MiB",
      UV_THREADPOOL_SIZE: "2",
      REA_TEST_UNLISTED_ENV: null,
    });

    const cached = await runTurbo(root, {
      ...environment,
      GOMAXPROCS: "2",
      GOMEMLIMIT: "512MiB",
      UV_THREADPOOL_SIZE: "4",
    });
    expect(cached.status, `${cached.stdout}${cached.stderr}`).toBe(0);
    expect(`${cached.stdout}${cached.stderr}`).toMatch(/cache hit/u);
    expect(`${cached.stdout}${cached.stderr}`).not.toMatch(/cache miss/u);
  });
});

const createBuildCacheFixture = async (): Promise<string> => {
  const root = await createTestTempDirectory("rea-build-cache-guard-");
  const packageJson = asRecord(
    JSON.parse(await readFile(join(sourceRoot, "package.json"), "utf8")),
  );
  const scripts = asRecord(packageJson?.scripts);
  if (
    packageJson === undefined ||
    typeof packageJson.name !== "string" ||
    typeof packageJson.version !== "string" ||
    typeof scripts?.["build:cached"] !== "string"
  )
    throw new Error("package is missing its cached build command");
  const paths = [
    ".nvmrc",
    "package-lock.json",
    "turbo.json",
    "tsconfig.json",
    "tsconfig.build.json",
    ".agents/skills/reverse-engineer-anything/SKILL.md",
    "src/generatedPackageMetadata.ts",
  ];
  await Promise.all(
    paths.map(async (path) => {
      const destination = join(root, path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(sourceRoot, path), destination);
    }),
  );
  await copyScriptsWithImports(
    [
      "scripts/check-dependency-install.mjs",
      "scripts/run-turbo.mjs",
      "scripts/run-typescript.mjs",
      "scripts/run-exclusive.mjs",
      "scripts/run-exclusive-command.mjs",
      "scripts/generate-skill-metadata.mjs",
      "scripts/clean-build-output.mjs",
      "scripts/generate-package-metadata.mjs",
    ],
    root,
    sourceRoot,
  );
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({
      ...packageJson,
      scripts: {
        ...scripts,
        compile: "node scripts/cache-fixture-build.mjs",
      },
    }),
  );
  await writeFile(
    join(root, "scripts/cache-fixture-build.mjs"),
    `import { mkdir, writeFile } from "node:fs/promises";
await writeFile("resource-controls.json", JSON.stringify(Object.fromEntries(["GOMAXPROCS", "GOMEMLIMIT", "UV_THREADPOOL_SIZE", "REA_TEST_UNLISTED_ENV"].map((name) => [name, process.env[name] ?? null]))));
await mkdir("dist", { recursive: true });
await writeFile("dist/cache-fixture.js", "built");
await mkdir("dist/contracts/catalog", { recursive: true });
await writeFile("dist/contracts/catalog/catalogIdentity.js", "export const DEFAULT_CATALOG_IDENTITY = { counts: { mcp_tools: 1 } };\\n");
await writeFile("dist/identity.js", ${JSON.stringify(`export const PRODUCT_IDENTITY = ${JSON.stringify({ packageSpecifier: `${packageJson.name}@latest`, registrationPackageSpecifier: `${packageJson.name}@${packageJson.version}` })};\n`)});
`,
  );
  await linkFixtureNodeModules(sourceRoot, root);
  await writeFile(
    join(root, "node_modules", ".package-lock.json"),
    await readFile(join(sourceRoot, "node_modules", ".package-lock.json")),
  );
  return root;
};

const runNpm = (
  cwd: string,
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
) => run("npm", arguments_, cwd, environment);

const runTurbo = (cwd: string, environment: NodeJS.ProcessEnv = process.env) =>
  run(
    process.execPath,
    [
      join(cwd, "scripts", "run-turbo.mjs"),
      "run",
      "artifacts:skills",
      "--output-logs=full",
    ],
    cwd,
    environment,
  );

const run = (
  command: string,
  arguments_: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Promise<{
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, [...arguments_], {
      cwd,
      env: environment,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.once("error", reject);
    child.once("close", (status) =>
      resolve({ status: status ?? 1, stdout, stderr }),
    );
  });

it.each([
  ["matching", "sha512-YWJj", "sha512-YWJj", 0],
  ["source-only", "sha512-YWJj", undefined, 0],
  ["installed-only", undefined, "sha512-YWJj", 0],
  ["different", "sha512-YWJj", "sha512-ZGVm", 1],
] as const)(
  "checks %s direct archive integrity",
  async (_case, locked, installed, status) => {
    const root = await fixture(undefined, false, { locked, installed });
    const result = spawnSync(process.execPath, [script], {
      cwd: root,
      encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(status);
    expect(result.stderr).toMatch(
      status === 0 ? /^$/u : /alpha:[^\n]*integrity[\s\S]*npm ci/u,
    );
  },
);
