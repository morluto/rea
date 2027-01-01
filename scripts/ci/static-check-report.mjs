import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { parseArgs } from "node:util";

import { duplicateReportPath } from "./duplicate-report-path.mjs";

const require = createRequire(import.meta.url);
const mode = process.argv[2];
const reportRoot = join(".cache", "static-checks");
const extraArguments = process.argv.slice(3);

const run = (
  packageName,
  entrypoint,
  arguments_,
  environment = process.env,
) => {
  const executable = join(
    dirname(require.resolve(`${packageName}/package.json`)),
    entrypoint,
  );
  const result = spawnSync(process.execPath, [executable, ...arguments_], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: environment,
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error !== undefined) throw result.error;
  if (result.status === null)
    throw new Error(`${packageName} terminated by ${result.signal}`);
  return result;
};

const parseChangedLintFiles = async () => {
  const raw = process.env.CI_TYPED_LINT_FILES;
  if (raw === undefined)
    throw new Error("CI_TYPED_LINT_FILES is required for typed-lint-changed");
  const { z } = await import("zod");
  const files = z.array(z.string().min(1)).nullable().parse(JSON.parse(raw));
  if (files === null) return null;
  for (const file of files) {
    const normalized = normalize(file);
    if (
      file.includes("\0") ||
      isAbsolute(file) ||
      normalized === ".." ||
      normalized.startsWith(`..${sep}`)
    )
      throw new Error(`Invalid changed file path for typed lint: ${file}`);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile())
      throw new Error(
        `Changed file missing from the typed lint checkout: ${file}`,
      );
  }
  return files;
};

const oxlintOptionTypes = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  config: { type: "string", short: "c" },
  allow: { type: "string", short: "A" },
  deny: { type: "string", short: "D" },
  warn: { type: "string", short: "W" },
  format: { type: "string", short: "f" },
  debug: { type: "string" },
};
const informationFlags = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--rules",
  "--print-config",
]);
const duplicateInformationFlags = new Set([
  "--help",
  "-h",
  "--version",
  "-V",
  "--list",
  "--semantic-models",
  "--debug",
]);

try {
  const lintWithArguments = mode === "lint" || mode === "typed-lint";
  const separator = extraArguments.indexOf("--");
  const options =
    separator < 0 ? extraArguments : extraArguments.slice(0, separator);
  const paths = separator < 0 ? [] : extraArguments.slice(separator);
  const { values } = lintWithArguments
    ? parseArgs({ args: options, options: oxlintOptionTypes, strict: false })
    : { values: {} };
  const informationQuery =
    lintWithArguments &&
    (options.some((argument) => informationFlags.has(argument)) ||
      values.help !== undefined ||
      values.version !== undefined ||
      (typeof values.debug === "string" &&
        values.debug.split(",").includes("files")));
  const duplicateInformationQuery =
    mode === "duplicates" &&
    options.some((argument) => duplicateInformationFlags.has(argument));
  const query = informationQuery || duplicateInformationQuery;
  if (!query) await mkdir(reportRoot, { recursive: true });
  const changed = mode === "typed-lint-changed";
  const typeAwareFlags =
    changed || (mode === "typed-lint" && values["type-aware"] !== true)
      ? ["--type-aware"]
      : [];
  const typedReportPath = join(reportRoot, "typed-oxlint.json");
  if (changed) await rm(typedReportPath, { force: true });
  const changedFiles = changed ? await parseChangedLintFiles() : null;
  if (query) {
    const result = informationQuery
      ? run("oxlint", "bin/oxlint", [...typeAwareFlags, ...extraArguments])
      : run("jscpd", "run-jscpd.js", extraArguments);
    process.stdout.write(result.stdout);
    process.exitCode = result.status;
  } else if (changedFiles?.length === 0) {
    console.log("Typed lint: 0 changed files to check.");
  } else if (lintWithArguments || changed) {
    const { z } = await import("zod");
    const lintReport = z.object({
      number_of_files: z.number(),
      diagnostics: z.array(
        z.object({
          message: z.string(),
          code: z.string().optional(),
          severity: z.enum(["error", "warning", "advice"]),
          filename: z.string().optional(),
          labels: z.array(
            z.object({
              span: z.object({ line: z.number(), column: z.number() }),
            }),
          ),
        }),
      ),
    });
    const typed = mode !== "lint";
    const reportPath = join(
      reportRoot,
      typed ? "typed-oxlint.json" : "oxlint.json",
    );
    if (!changed) await rm(reportPath, { force: true });
    if (changedFiles === null && changed)
      console.log(
        "Changed file list exceeds the CI output limit. Running full typed lint.",
      );
    const configuredThreads = Number(process.env.REA_OXLINT_THREADS);
    const githubActions = process.env.GITHUB_ACTIONS === "true";
    const changedInActions = githubActions && changedFiles !== null;
    const defaultUntypedThreads = Math.min(
      githubActions ? 4 : 2,
      availableParallelism(),
    );
    const untypedThreads =
      Number.isSafeInteger(configuredThreads) && configuredThreads > 0
        ? configuredThreads
        : defaultUntypedThreads;
    const result = run(
      "oxlint",
      "bin/oxlint",
      [
        ...typeAwareFlags,
        ...(values.threads === undefined
          ? ["--threads", typed ? "1" : String(untypedThreads)]
          : []),
        ...(changed ? [] : options),
        ...(values.format === "json" ? [] : ["--format", "json"]),
        ...(changed ? [] : paths),
        ...(changedFiles === null
          ? []
          : [
              "--no-error-on-unmatched-pattern",
              "--",
              ...changedFiles.map((file) => `./${file}`),
            ]),
      ],
      typed
        ? {
            ...process.env,
            OXLINT_TSGOLINT_PATH:
              process.env.OXLINT_TSGOLINT_PATH ??
              join(
                import.meta.dirname,
                "../../node_modules/.bin",
                process.platform === "win32" ? "tsgolint.cmd" : "tsgolint",
              ),
            GOMAXPROCS:
              process.env.GOMAXPROCS ?? (changedInActions ? "2" : "1"),
            GOMEMLIMIT:
              process.env.GOMEMLIMIT ?? (changedInActions ? "3GiB" : "1024MiB"),
          }
        : process.env,
    );
    let report;
    try {
      report = lintReport.parse(JSON.parse(result.stdout));
    } catch (cause) {
      process.stderr.write(result.stdout);
      throw cause;
    }
    await writeFile(reportPath, result.stdout);
    const warnings = report.diagnostics.filter(
      ({ severity }) => severity === "warning",
    );
    const errors = report.diagnostics.filter(
      ({ severity }) => severity === "error",
    );
    console.log(
      `${typed ? "Typed lint" : "Lint"}: ${report.number_of_files} files, ${errors.length} errors, ${warnings.length} warnings.`,
    );
    for (const diagnostic of errors) {
      const location = diagnostic.labels[0]?.span;
      const source =
        diagnostic.filename === undefined
          ? ""
          : `${diagnostic.filename}${location === undefined ? "" : `:${location.line}:${location.column}`}: `;
      console.error(
        `${source}${diagnostic.code ?? "lint"}: ${diagnostic.message}`,
      );
    }
    const counts = new Map();
    for (const { code } of warnings)
      counts.set(code ?? "warning", (counts.get(code ?? "warning") ?? 0) + 1);
    for (const [rule, count] of [...counts]
      .sort(
        (left, right) => right[1] - left[1] || left[0].localeCompare(right[0]),
      )
      .slice(0, 8))
      console.log(`  ${rule}: ${count} warnings`);
    console.log(
      `Full diagnostics: ${reportPath}${typed ? "" : "; npm run lint:details"}`,
    );
    process.exitCode = result.status;
  } else if (mode === "duplicates") {
    const { z } = await import("zod");
    const cloneFile = z.looseObject({ name: z.string() });
    const duplicateReport = z.looseObject({
      duplicates: z.array(
        z.looseObject({ firstFile: cloneFile, secondFile: cloneFile }),
      ),
      statistics: z.looseObject({
        total: z.looseObject({
          sources: z.number(),
          clones: z.number(),
          percentage: z.number(),
        }),
      }),
    });
    const output = join(reportRoot, "jscpd");
    const reportPath = join(output, "jscpd-report.json");
    await rm(reportPath, { force: true });
    const result = run("jscpd", "run-jscpd.js", [
      "src/",
      "tests/",
      ...options,
      "--reporters",
      "json",
      "--output",
      output,
      "--no-colors",
      "--no-tips",
      "--absolute",
      ...paths,
    ]);
    if (result.stdout) process.stdout.write(result.stdout);
    const report = duplicateReport.parse(
      JSON.parse(await readFile(reportPath, "utf8")),
    );
    for (const clone of report.duplicates)
      for (const file of [clone.firstFile, clone.secondFile])
        file.name = duplicateReportPath(process.cwd(), file.name);
    report.reaCheck = { exitCode: result.status };
    await writeFile(reportPath, JSON.stringify(report, null, 2));
    const { sources, clones, percentage } = report.statistics.total;
    console.log(
      `Duplication: ${sources} files, ${clones} clones, ${percentage.toFixed(2)}% duplicated lines.`,
    );
    console.log(`Full diagnostics: ${reportPath}; npm run jscpd:details`);
    process.exitCode = result.status;
  } else {
    throw new Error(
      "Expected lint, typed-lint, typed-lint-changed or duplicates",
    );
  }
} catch (cause) {
  console.error(cause instanceof Error ? cause.message : String(cause));
  process.exitCode = 1;
}
