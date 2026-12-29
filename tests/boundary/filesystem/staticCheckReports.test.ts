import { spawnSync } from "node:child_process";
import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, dirname, join, posix, sep, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { z } from "zod";

import { writeRepositoryOxlintConfiguration } from "../../fixtures/oxlintConfiguration.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const script = fileURLToPath(
  new URL("../../../scripts/ci/static-check-report.mjs", import.meta.url),
);
const repository = fileURLToPath(new URL("../../../", import.meta.url));
const fixture = async () => {
  const root = await createTestTempDirectory("rea-static-report-");
  await Promise.all([mkdir(join(root, "src")), mkdir(join(root, "tests"))]);
  await writeFile(
    join(root, ".oxlintrc.json"),
    JSON.stringify({
      rules: { "no-debugger": "error", "no-unused-vars": "warn" },
    }),
  );
  await writeFile(
    join(root, ".jscpd.json"),
    JSON.stringify({ threshold: 3, minLines: 5, minTokens: 50 }),
  );
  return root;
};
const invokeWithEnvironment = (
  root: string,
  mode: string,
  environment: NodeJS.ProcessEnv,
  ...arguments_: string[]
) =>
  spawnSync(process.execPath, [script, mode, ...arguments_], {
    cwd: root,
    encoding: "utf8",
    timeout: 15_000,
    env: environment,
  });
const invoke = (root: string, mode: string, ...arguments_: string[]) =>
  invokeWithEnvironment(root, mode, process.env, ...arguments_);
const lintDiagnostics = async (root: string) =>
  z
    .object({
      diagnostics: z.array(
        z.object({
          severity: z.string(),
          code: z.string().optional(),
          filename: z.string(),
        }),
      ),
    })
    .parse(
      JSON.parse(
        await readFile(join(root, ".cache/static-checks/oxlint.json"), "utf8"),
      ),
    ).diagnostics;

it("covers the lint inventory and root tool configs in resolved cache inputs", () => {
  const scan = spawnSync(
    process.execPath,
    [
      join(repository, "node_modules/oxlint/bin/oxlint"),
      "--threads=1",
      "--debug=files",
    ],
    { cwd: repository, encoding: "utf8", timeout: 15_000 },
  );
  expect(scan.error).toBeUndefined();
  expect(scan.status, scan.stderr).toBe(0);
  const files = scan.stdout
    .trim()
    .split(/\r?\n/u)
    .map((path) => path.split(sep).join("/"));
  expect(files.length).toBeGreaterThan(0);
  const dry = spawnSync(
    process.execPath,
    [
      join(repository, "node_modules/turbo/bin/turbo"),
      "run",
      "lint:checks",
      "verify:module-boundaries",
      "knip",
      "--dry=json",
    ],
    {
      cwd: repository,
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  expect(dry.error).toBeUndefined();
  expect(dry.status, dry.stderr).toBe(0);
  const { tasks } = z
    .object({
      tasks: z.array(
        z.object({
          task: z.string(),
          inputs: z.record(z.string(), z.string()),
        }),
      ),
    })
    .parse(JSON.parse(dry.stdout));
  const lint = tasks.find(({ task }) => task === "lint:checks");
  expect(lint).toBeDefined();
  expect(
    [...files, "bridge/hopper_bridge.py"].filter(
      (file) => !Object.hasOwn(lint!.inputs, file),
    ),
    "lint:checks omits actual checker inputs",
  ).toEqual([]);
  const boundaries = tasks.find(
    ({ task }) => task === "verify:module-boundaries",
  );
  expect(boundaries).toBeDefined();
  const sources = files.filter(
    (file) => file.startsWith("src/") && file.endsWith(".ts"),
  );
  expect(sources.length).toBeGreaterThan(0);
  expect(
    sources.filter((file) => !Object.hasOwn(boundaries!.inputs, file)),
    "module verification omits TypeScript sources",
  ).toEqual([]);
  const knip = tasks.find(({ task }) => task === "knip");
  expect(knip).toBeDefined();
  expect(
    files.filter(
      (file) => !file.includes("/") && !Object.hasOwn(knip!.inputs, file),
    ),
    "knip omits root tool configuration inputs",
  ).toEqual([]);
});

it.each(["lint", "typed-lint"])(
  "keeps the last %s diagnostics when Oxlint prints information",
  async (mode) => {
    const root = await fixture();
    await writeFile(join(root, "src/fault.js"), "debugger;\n");
    const reportPath = join(
      root,
      ".cache/static-checks",
      mode === "lint" ? "oxlint.json" : "typed-oxlint.json",
    );
    const checked = invoke(root, mode, "src/fault.js");
    expect(checked.error).toBeUndefined();
    expect(checked.status, checked.stderr).toBe(1);
    const before = await readFile(reportPath, "utf8");
    expect(before).toContain("eslint(no-debugger)");

    for (const args of [
      ["--help"],
      ["-h"],
      ["--version"],
      ["-V"],
      ["-hV"],
      ["--help=true"],
      ["--config", "--help"],
      ["--debug", "files", "src/fault.js"],
      ["--debug=files", "src/fault.js"],
      ["--rules"],
      ["--print-config"],
      ["--type-aware", "--print-config"],
      ["--print-config", "--config", "missing-config.json"],
    ]) {
      const native = spawnSync(
        process.execPath,
        [
          join(repository, "node_modules/oxlint/bin/oxlint"),
          ...(mode === "typed-lint" && !args.includes("--type-aware")
            ? ["--type-aware"]
            : []),
          ...args,
        ],
        { cwd: root, encoding: "utf8", timeout: 15_000 },
      );
      expect(native.error).toBeUndefined();
      expect(native.status).toBe(args.includes("missing-config.json") ? 1 : 0);
      const result = invoke(root, mode, ...args);
      expect(result.error).toBeUndefined();
      expect(result.status, result.stderr).toBe(native.status);
      expect(result.stdout).toBe(native.stdout);
      expect(result.stderr).toBe(native.stderr);
      expect(await readFile(reportPath, "utf8")).toBe(before);
    }
  },
);

it.each(["lint", "typed-lint"])(
  "retains diagnostics for %s paths after --",
  async (mode) => {
    const root = await fixture();
    await writeFile(join(root, "src/fault.js"), "debugger;\n");
    const reportPath = join(
      root,
      ".cache/static-checks",
      mode === "lint" ? "oxlint.json" : "typed-oxlint.json",
    );

    for (const format of [[], ["--format=json"]]) {
      const pathArgument = invoke(root, mode, ...format, "--", "src/fault.js");
      expect(pathArgument.error).toBeUndefined();
      expect(pathArgument.status, pathArgument.stderr).toBe(1);
      expect(pathArgument.stderr).toContain("eslint(no-debugger)");
      expect(pathArgument.stdout).toContain("Full diagnostics:");
    }

    await writeFile(join(root, "src/fault.js"), "console.log('ok');\n");
    const pathNamedHelp = invoke(root, mode, "--", "src/fault.js", "--help");
    expect(pathNamedHelp.error).toBeUndefined();
    expect(pathNamedHelp.status, pathNamedHelp.stderr).toBe(0);
    expect(pathNamedHelp.stdout).toContain("Full diagnostics:");
    expect(await readFile(reportPath, "utf8")).not.toContain(
      "eslint(no-debugger)",
    );
  },
);

it.each([
  { args: [], threads: 1 },
  { args: ["--threads=1"], threads: 1 },
  { args: ["--threads", "2"], threads: 2 },
  { args: ["--type-aware"], threads: 1 },
  { args: ["--type-aware", "--threads=2", "--format=json"], threads: 2 },
])("preserves typed lint options with $args", async ({ args, threads }) => {
  const root = await fixture();
  await writeFile(join(root, "src/example.js"), "export const example = 1;\n");
  const result = invoke(root, "typed-lint", ...args, "--", "src/example.js");
  expect(result.status, result.stderr).toBe(0);
  const report = await readFile(
    join(root, ".cache/static-checks/typed-oxlint.json"),
    "utf8",
  );
  expect(JSON.parse(report)).toMatchObject({
    number_of_files: 1,
    threads_count: threads,
  });
});

it("does not create a report for an Oxlint information query", async () => {
  const root = await fixture();
  const reportDirectory = join(root, ".cache/static-checks");
  const version = invoke(root, "lint", "--version");
  expect(version.error).toBeUndefined();
  expect(version.status, version.stderr).toBe(0);
  await expect(access(reportDirectory)).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("preserves the changed-file lint selection when passed --help", async () => {
  const root = await fixture();
  const ci = invokeWithEnvironment(
    root,
    "typed-lint-changed",
    { ...process.env, CI_TYPED_LINT_FILES: "[]" },
    "--help",
  );
  expect(ci.error).toBeUndefined();
  expect(ci.status, ci.stderr).toBe(0);
  expect(ci.stdout.trim()).toBe("Typed lint: 0 changed files to check.");
});

it.each([
  "--help",
  "-h",
  "--version",
  "-V",
  "--list",
  "--semantic-models",
  "--debug",
])(
  "leaves duplicate-check %s with jscpd without failing on a missing report",
  async (flag) => {
    const root = await fixture();
    const native = spawnSync(
      process.execPath,
      [join(repository, "node_modules/jscpd/run-jscpd.js"), flag],
      { cwd: root, encoding: "utf8", timeout: 15_000 },
    );
    expect(native.error).toBeUndefined();
    const result = invoke(root, "duplicates", flag);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(native.status);
    expect(result.stdout).toBe(native.stdout);
    expect(result.stderr).toBe(native.stderr);
    await expect(
      access(join(root, ".cache/static-checks")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
  },
);

it("keeps the last duplicate report when querying jscpd", async () => {
  const root = await fixture();
  const reportPath = join(root, ".cache/static-checks/jscpd/jscpd-report.json");
  const scanned = invoke(root, "duplicates");
  expect(scanned.error).toBeUndefined();
  expect(scanned.status, scanned.stderr).toBe(0);
  const before = await readFile(reportPath, "utf8");

  for (const flag of ["--list", "--semantic-models", "--debug"]) {
    const result = invoke(root, "duplicates", flag);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(await readFile(reportPath, "utf8")).toBe(before);
  }
});

it("summarizes warnings without losing their complete diagnostic records", async () => {
  const root = await fixture();
  await writeFile(join(root, "src/warning.js"), "const forgotten = 1;\n");
  const result = invoke(root, "lint");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("0 errors, 1 warnings");
  expect(result.stdout.split("\n").length).toBeLessThan(10);
  expect(await lintDiagnostics(root)).toEqual([
    expect.objectContaining({
      severity: "warning",
      code: "eslint(no-unused-vars)",
      filename: "src/warning.js",
    }),
  ]);
});

it("keeps lint errors failing and visible alongside the retained warnings", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "src/fault.js"),
    "const forgotten = 1;\ndebugger;\n",
  );
  const result = invoke(root, "lint");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("1 errors, 1 warnings");
  expect(result.stderr).toContain("src/fault.js:2:1");
  expect(result.stderr).toContain("eslint(no-debugger)");
  expect(await lintDiagnostics(root)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ severity: "warning" }),
      expect.objectContaining({ severity: "error" }),
    ]),
  );
});

it("preserves cross-file typed errors and explicit worker choices", async () => {
  const root = await fixture();
  await Promise.all([
    writeFile(join(root, "package.json"), '{"type":"module"}'),
    writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          target: "ES2023",
          lib: ["ES2023"],
          strict: true,
          types: [],
        },
        include: ["src/**/*.ts"],
      }),
    ),
    writeFile(
      join(root, ".oxlintrc.json"),
      JSON.stringify({
        plugins: ["typescript"],
        rules: {
          "no-unused-vars": "warn",
          "typescript/no-floating-promises": "error",
          "typescript/switch-exhaustiveness-check": "error",
        },
      }),
    ),
    writeFile(
      join(root, "src/types.ts"),
      'export type State = "ready" | "failed";\n' +
        "export function pending(): Promise<void> { return Promise.resolve(); }\n",
    ),
  ]);
  const caller = join(root, "src/caller.ts");
  const source =
    'import { pending, type State } from "./types.js";\n' +
    "const forgotten = 1;\n";
  await writeFile(
    caller,
    source +
      "pending();\n" +
      'export function inspect(state: State) { switch (state) { case "ready": return 1; } }\n',
  );
  const diagnostics: string[][] = [];
  const typedEnvironment = {
    ...process.env,
    OXLINT_TSGOLINT_PATH: undefined,
    PATH: [join(repository, "node_modules", ".bin"), process.env.PATH]
      .filter((path) => path !== undefined)
      .join(delimiter),
  };
  for (const workers of [undefined, "2"]) {
    const result = invokeWithEnvironment(root, "typed-lint", {
      ...typedEnvironment,
      GOMAXPROCS: workers,
      OXC_LOG: "debug",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain(
      `Starting linter with ${workers ?? "1"} workers`,
    );
    expect(result.stdout).toContain("2 errors, 1 warnings");
    const report = z
      .object({
        number_of_files: z.number(),
        diagnostics: z.array(
          z.object({ code: z.string(), severity: z.string() }).passthrough(),
        ),
      })
      .parse(
        JSON.parse(
          await readFile(
            join(root, ".cache/static-checks/typed-oxlint.json"),
            "utf8",
          ),
        ),
      );
    expect(report.number_of_files).toBe(2);
    expect(
      report.diagnostics
        .filter(({ severity }) => severity === "error")
        .map(({ code }) => code)
        .sort(),
    ).toEqual([
      "typescript(no-floating-promises)",
      "typescript(switch-exhaustiveness-check)",
    ]);
    diagnostics.push(
      report.diagnostics.map((item) => JSON.stringify(item)).sort(),
    );
  }
  expect(diagnostics[1]).toEqual(diagnostics[0]);
  await writeFile(
    caller,
    source +
      "await pending();\n" +
      'export function inspect(state: State) { switch (state) { case "ready": return 1; case "failed": return 0; } }\n',
  );
  const corrected = invokeWithEnvironment(root, "typed-lint", {
    ...typedEnvironment,
    GOMAXPROCS: undefined,
  });
  expect(corrected.error).toBeUndefined();
  expect(corrected.status, corrected.stderr).toBe(0);
  expect(corrected.stdout).toContain("0 errors, 1 warnings");

  const missingBackend = join(root, "missing-typed-lint-backend");
  const overridden = invokeWithEnvironment(root, "typed-lint", {
    ...typedEnvironment,
    OXLINT_TSGOLINT_PATH: missingBackend,
  });
  expect(overridden.error).toBeUndefined();
  expect(overridden.status).toBe(1);
  expect(overridden.stderr).toContain(missingBackend);
});

it("excludes translation staging while retaining authored website errors", async () => {
  const root = await fixture();
  await writeFile(
    join(root, ".gitignore"),
    await readFile(join(repository, ".gitignore")),
  );
  await writeRepositoryOxlintConfiguration(root);
  const authored = "website/public/assets/authored.js";
  const staged =
    "website/.i18n-regression/site/examples/notes-electron/main.js";
  for (const name of [authored, staged]) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(
      path,
      'const source = require("node:fs");\nconsole.log(source);\n',
    );
  }

  const result = invoke(root, "lint");
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("1 errors, 0 warnings");
  expect(result.stderr).toContain(authored);
  expect(await lintDiagnostics(root)).toEqual([
    expect.objectContaining({
      severity: "error",
      code: "typescript(no-var-requires)",
      filename: authored,
    }),
  ]);
});

it("keeps malformed source failing with its parser diagnostic", async () => {
  const root = await fixture();
  await writeFile(join(root, "src/malformed.js"), "const value = ;\n");
  const result = invoke(root, "lint");
  expect(result.error).toBeUndefined();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("src/malformed.js:1:");
  expect(await lintDiagnostics(root)).toContainEqual(
    expect.objectContaining({ severity: "error" }),
  );
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "retains location-free lint I/O errors without inventing a source location",
  async () => {
    const root = await fixture();
    const source = join(root, "src/unreadable.js");
    await writeFile(source, "debugger;\n");
    await chmod(source, 0);
    try {
      const result = invoke(root, "lint", source);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("1 files, 1 errors, 0 warnings");
      expect(result.stdout).toContain("Full diagnostics:");
      const report = JSON.parse(
        await readFile(join(root, ".cache/static-checks/oxlint.json"), "utf8"),
      );
      expect(report.diagnostics).toEqual([
        {
          message: expect.stringContaining("Permission denied"),
          severity: "error",
          labels: [],
        },
      ]);
      expect(report.diagnostics[0].message).toContain(source);
      expect(result.stderr).toBe(`lint: ${report.diagnostics[0].message}\n`);
    } finally {
      await chmod(source, 0o600);
    }
  },
);

it("uses repository paths on the same Windows volume without rewriting foreign paths or POSIX names", async () => {
  const { duplicateReportPath } =
    await import("../../../scripts/ci/duplicate-report-path.mjs");
  expect(duplicateReportPath("C:/repo", "//?/C:/repo/src/same.ts", win32)).toBe(
    "src/same.ts",
  );
  expect(
    duplicateReportPath(
      String.raw`\\host\share\repo`,
      String.raw`\\?\UNC\host\share\repo\tests\same.ts`,
      win32,
    ),
  ).toBe("tests/same.ts");
  expect(duplicateReportPath("e:/repo", "//?/E:/repo/src/same.ts", win32)).toBe(
    "src/same.ts",
  );
  expect(duplicateReportPath("C:/repo", "//?/D:/other/same.ts", win32)).toBe(
    "//?/D:/other/same.ts",
  );
  expect(
    duplicateReportPath(
      String.raw`\\host\share\repo`,
      "//?/UNC/host/other/same.ts",
      win32,
    ),
  ).toBe("//?/UNC/host/other/same.ts");
  expect(
    duplicateReportPath("/repo", String.raw`/repo/src/a\b.ts`, posix),
  ).toBe(String.raw`src/a\b.ts`);
});

it.each([
  { dir: "tests", args: [], status: 1 },
  {
    dir: "extra",
    args: ["--threshold", "100", "--", "extra"],
    status: 0,
  },
  { dir: "--list", args: ["--", "--list"], status: 1 },
])("checks clone paths for $dir", async ({ dir, args, status }) => {
  const root = await fixture();
  await mkdir(join(root, dir), { recursive: true });
  const source = [
    "export function calculate(value) {",
    ...Array.from({ length: 34 }, (_, index) => `  value += ${index + 1};`),
    "  return value;",
    "}",
  ].join("\n");
  await Promise.all([
    writeFile(join(root, "src/same.ts"), source),
    writeFile(join(root, dir, "same.ts"), source),
  ]);
  const result = invoke(root, "duplicates", ...args);
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(status);
  expect(result.stdout).toContain("Duplication:");
  expect(result.stdout.split("\n").length).toBeLessThan(15);
  const report = z
    .object({
      statistics: z.object({ total: z.object({ percentage: z.number() }) }),
      duplicates: z.array(
        z.object({
          firstFile: z.object({ name: z.string() }),
          secondFile: z.object({ name: z.string() }),
        }),
      ),
    })
    .parse(
      JSON.parse(
        await readFile(
          join(root, ".cache/static-checks/jscpd/jscpd-report.json"),
          "utf8",
        ),
      ),
    );
  expect(report.statistics.total.percentage).toBeGreaterThan(3);
  expect(report.duplicates).toHaveLength(1);
  expect(
    [
      report.duplicates[0]?.firstFile.name,
      report.duplicates[0]?.secondFile.name,
    ].sort(),
  ).toEqual(["src/same.ts", `${dir}/same.ts`].sort());
});

it.each([
  ["lint", "oxlint.json"],
  ["duplicates", "jscpd/jscpd-report.json"],
])(
  "removes stale %s evidence when the checker cannot run",
  async (mode, name) => {
    const root = await fixture();
    const reportPath = join(root, ".cache/static-checks", name);
    await mkdir(join(root, ".cache/static-checks/jscpd"), { recursive: true });
    await writeFile(reportPath, '{"previous_success":true}');
    const result = invoke(root, mode, "--rea-invalid-checker-option");
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("rea-invalid-checker-option");
    await expect(access(reportPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("limits typed diagnostics to selected files and runs full typed lint for oversized plans", async () => {
  const root = await fixture();
  const brokenSource =
    'import type { State } from "./state.js";\n' +
    'export function bad(s: State) { switch (s) { case "a": return 1; } return 0; }\n';
  await Promise.all([
    writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          types: [],
        },
        include: ["src/**/*.ts"],
      }),
    ),
    writeFile(
      join(root, ".oxlintrc.json"),
      JSON.stringify({
        rules: { "typescript/switch-exhaustiveness-check": "error" },
        ignorePatterns: ["src/ignored.ts"],
      }),
    ),
    writeFile(join(root, "src/state.ts"), 'export type State = "a" | "b";\n'),
    writeFile(join(root, "src/with spaces.ts"), "export const ok = 1;\n"),
    writeFile(join(root, "src/broken.ts"), brokenSource),
    writeFile(join(root, "src/ignored.ts"), brokenSource),
  ]);
  const runChanged = (files: readonly string[] | null) =>
    invokeWithEnvironment(root, "typed-lint-changed", {
      ...process.env,
      GITHUB_ACTIONS: "true",
      GOMAXPROCS: undefined,
      GOMEMLIMIT: undefined,
      OXC_LOG: "debug",
      CI_TYPED_LINT_FILES: JSON.stringify(files),
    });

  const clean = runChanged(["src/with spaces.ts"]);
  expect(clean.error).toBeUndefined();
  expect(clean.status, clean.stderr).toBe(0);
  expect(clean.stdout).toContain("Typed lint: 1 files, 0 errors");

  const ignored = runChanged(["src/ignored.ts"]);
  expect(ignored.error).toBeUndefined();
  expect(ignored.status, ignored.stderr).toBe(0);
  expect(ignored.stdout).toContain("Typed lint: 0 files, 0 errors");

  for (const files of [["src/broken.ts"], null]) {
    const broken = runChanged(files);
    expect(broken.error).toBeUndefined();
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain(
      `Starting linter with ${files === null ? 1 : 2} workers`,
    );
    expect(broken.stderr).toContain("typescript(switch-exhaustiveness-check)");
    expect(broken.stderr).toContain("src/broken.ts");
  }

  expect(runChanged([]).status).toBe(0);
  const missing = runChanged(["src/absent.ts"]);
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain("missing from the typed lint checkout");
  const traversal = runChanged(["../outside.ts"]);
  expect(traversal.status).toBe(1);
  expect(traversal.stderr).toContain("Invalid changed file path");
});

it("clears stale typed diagnostics when changed-file selection fails", async () => {
  const root = await fixture();
  const directory = join(root, ".cache/static-checks");
  await mkdir(directory, { recursive: true });
  const report = join(directory, "typed-oxlint.json");
  await writeFile(report, "{}");
  const result = invokeWithEnvironment(root, "typed-lint-changed", {
    ...process.env,
    CI_TYPED_LINT_FILES: JSON.stringify(["missing.ts"]),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("missing.ts");
  await expect(access(report)).rejects.toMatchObject({ code: "ENOENT" });
});
