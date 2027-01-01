import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  distinctAdvertisedSchemas,
  listAdvertisedCatalogs,
} from "./lib/advertised-catalog.mjs";
import {
  describeSummaryChanges,
  serializeToolSummary,
  summarizeAdvertisedCatalogs,
  toolSummaryFile,
} from "./lib/advertised-catalog-summary.mjs";
import { formatGeneratedFile } from "./lib/format-generated-file.mjs";
import {
  VerifierFixture,
  withVerifierFixture,
} from "./lib/verifier-fixture.mjs";
import { createVerifierCommands } from "./lib/verify-commands.mjs";
import { launcherFailureOf } from "../dist/process/launchFailure.js";

const directory = join(
  dirname(fileURLToPath(import.meta.url)),
  "verify/advertised-schemas",
);
const required = process.env.REA_REQUIRE_SCHEMA_ENGINES === "1";
const options = new Set();
let packageRoot;
for (const option of process.argv.slice(2))
  if (option.startsWith("--package-root="))
    packageRoot = resolve(option.slice("--package-root=".length));
  else if (option === "--complete" || option === "--update-summary")
    options.add(option);
  else throw new Error(`Unknown advertised schema check option: ${option}`);
const ENGINE_TIMEOUT_MS = 120_000;
const HELPER_OUTPUT_BYTES = 16 * 1024 * 1024;
const SHOWN_SITES = 3;

const runHelper = async (
  engines,
  { command, args, environment = {} },
  requestPath,
) => {
  try {
    const { stdout } = await commands.exec(command, [...args, requestPath], {
      env: { ...process.env, ...environment },
      timeout: ENGINE_TIMEOUT_MS,
      maxBuffer: HELPER_OUTPUT_BYTES,
    });
    try {
      return JSON.parse(stdout).results;
    } catch (error) {
      return engines.map((engine) => ({
        ...engine,
        broken: `${command} wrote unreadable output: ${String(error)}`,
      }));
    }
  } catch (error) {
    const launch = launcherFailureOf(error);
    if (launch?.kind === "missing" || launch?.kind === "not_executable")
      return engines.map((engine) => ({
        ...engine,
        unavailable: `${command} could not start (${launch.code})`,
      }));
    return engines.map((engine) => ({
      ...engine,
      broken: `${command} failed: ${error instanceof Error ? error.message.trim() : String(error)}`,
    }));
  }
};

const timed = async (run) => {
  const start = performance.now();
  const results = await run();
  const elapsed = Math.round(performance.now() - start);
  return results.map((result) => ({ elapsed, ...result }));
};

const v8Results = (patterns) =>
  ["", "u", "v"].map((flags) => {
    const start = performance.now();
    const failures = [];
    patterns.forEach((pattern, index) => {
      try {
        new RegExp(pattern, flags);
      } catch (error) {
        failures.push({ index, error: String(error) });
      }
    });
    return {
      engine: `v8 /${flags}`,
      kind: "pattern",
      version: process.versions.v8,
      elapsed: Math.round(performance.now() - start),
      failures,
    };
  });

const start = performance.now();
const catalogs = await listAdvertisedCatalogs(packageRoot);
const listed = Math.round(performance.now() - start);
const { advertisedSchemaPatterns } =
  await import("../dist/contracts/advertisedDialect.js");

const describeSite = (site) => `${site.tool} ${site.kind} (${site.profile})`;
const advertised = distinctAdvertisedSchemas(catalogs);
const patternSites = new Map();
for (const { schema, sites } of advertised)
  for (const { path, pattern } of advertisedSchemaPatterns(schema)) {
    if (!patternSites.has(pattern)) patternSites.set(pattern, []);
    patternSites.get(pattern).push(
      ...sites.map((site) => ({
        tool: site.tool,
        text: `${site.tool} ${site.kind} ${path} (${site.profile})`,
      })),
    );
  }
const patterns = [...patternSites.keys()];
if (patterns.length === 0)
  throw new Error("The packaged catalog advertised no patterns to check");
const checked = {
  pattern: {
    values: patterns,
    sites: (index) => patternSites.get(patterns[index]),
    describe: (indexes) =>
      indexes.map((index) => `/${patterns[index]}/`).join(", "),
  },
  schema: {
    values: advertised,
    sites: (index) =>
      advertised[index].sites.map((site) => ({
        tool: site.tool,
        text: describeSite(site),
      })),
    describe: (indexes) =>
      `${String(indexes.length)} schema${indexes.length === 1 ? "" : "s"}`,
  },
};
const input = JSON.stringify({
  patterns,
  schemas: advertised.map(({ schema }) => schema),
  complete: options.has("--complete"),
});

const fixture = await VerifierFixture.open({
  prefix: "rea-advertised-schemas-",
});
const commands = await createVerifierCommands();
fixture.releaseAfter(() => commands.close());
const results = await withVerifierFixture(fixture, async () => {
  const requestPath = join(fixture.path, "request.json");
  await writeFile(requestPath, input);
  return (
    await Promise.all([
      timed(async () => v8Results(patterns)),
      timed(() =>
        runHelper(
          [{ engine: "go regexp (RE2)", kind: "pattern" }],
          {
            command: "go",
            args: ["run", join(directory, "regexp.go")],
            environment: { GOTOOLCHAIN: "local", GOFLAGS: "" },
          },
          requestPath,
        ),
      ),
      timed(() =>
        runHelper(
          [
            { engine: "python re", kind: "pattern" },
            { engine: "re2 (C++)", kind: "pattern" },
            { engine: "rust regex", kind: "pattern" },
            { engine: "rust fancy-regex", kind: "pattern" },
            { engine: "rust jsonschema", kind: "schema" },
            ...(options.has("--complete")
              ? [{ engine: "python jsonschema", kind: "schema" }]
              : []),
          ],
          {
            command:
              process.env.REA_SCHEMA_ENGINES_PYTHON ??
              (process.platform === "win32" ? "python" : "python3"),
            args: ["-I", join(directory, "engines.py")],
          },
          requestPath,
        ),
      ),
    ])
  ).flat();
});

const problems = [];

const summaryDirectory = join(directory, "tools");
if (process.platform === "win32")
  console.log("Advertised catalog summary: not compared on Windows hosts.");
else {
  const current = summarizeAdvertisedCatalogs(
    catalogs,
    advertisedSchemaPatterns,
  );
  const recordedFiles = await readdir(summaryDirectory).catch((error) => {
    if (error?.code === "ENOENT") return [];
    throw error;
  });
  const recorded = {};
  const recordedText = new Map();
  for (const file of recordedFiles.filter((name) => name.endsWith(".json"))) {
    const text = await readFile(join(summaryDirectory, file), "utf8");
    recordedText.set(file, text);
    recorded[file.slice(0, -".json".length)] = JSON.parse(text);
  }
  const update = options.has("--update-summary");
  const changes = describeSummaryChanges(recorded, current);
  const expected = new Map(
    await Promise.all(
      Object.entries(current).map(async ([name, summary]) => {
        const file = toolSummaryFile(name);
        return [
          file,
          await formatGeneratedFile(
            join(summaryDirectory, file),
            serializeToolSummary(summary),
          ),
        ];
      }),
    ),
  );
  const stale = [...expected].filter(
    ([file, text]) => recordedText.get(file)?.replaceAll("\r\n", "\n") !== text,
  );
  const removed = [...recordedText.keys()].filter(
    (file) => !expected.has(file),
  );
  if (changes.length > 0)
    console.log(
      `Advertised catalog summary ${update ? "updated" : "differs"}:\n${changes.map((line) => `  ${line}`).join("\n")}`,
    );
  if (update) {
    await mkdir(summaryDirectory, { recursive: true });
    for (const [file, text] of stale)
      await writeFile(join(summaryDirectory, file), text, "utf8");
    for (const file of removed) await rm(join(summaryDirectory, file));
  } else if (stale.length > 0 || removed.length > 0) {
    const relative = (file) =>
      `scripts/verify/advertised-schemas/tools/${file}`;
    const expectedText = stale
      .map(([file, text]) => `--- ${relative(file)}\n${text}`)
      .join("");
    const removedText = removed
      .map((file) => `  delete ${relative(file)}\n`)
      .join("");
    console.log(
      `Expected advertised catalog summary files:\n${expectedText}${removedText}`,
    );
    problems.push(
      `${String(stale.length + removed.length)} advertised catalog summary file(s) are missing or stale. Commit the contents printed above, or run \`npm run verify:advertised-schemas -- --update-summary\`; a PR that changes advertised schemas commits the summary with them.`,
    );
  }
}
console.log(
  `Listed ${String(catalogs.length)} packaged catalogs in ${String(listed)} ms: ${String(advertised.length)} distinct schemas, ${String(patterns.length)} distinct patterns.`,
);
for (const result of results) {
  if (result.unavailable !== undefined) {
    console.log(`- ${result.engine}: not verified (${result.unavailable})`);
    if (required)
      problems.push(`${result.engine} is required but ${result.unavailable}`);
    continue;
  }
  if (result.broken !== undefined) {
    console.log(`- ${result.engine}: check failed (${result.broken})`);
    problems.push(`${result.engine} check failed: ${result.broken}`);
    continue;
  }
  const { values, sites, describe } = checked[result.kind];
  console.log(
    `- ${result.engine} ${result.version}: ${String(values.length - result.failures.length)}/${String(values.length)} ${result.kind}s accepted (${String(result.elapsed)} ms)`,
  );
  const refusals = new Map();
  for (const { index, error } of result.failures) {
    const [reason, ...explanation] = error.trim().split("\n");
    if (!refusals.has(reason))
      refusals.set(reason, { explanation, indexes: [] });
    refusals.get(reason).indexes.push(index);
  }
  for (const [reason, { explanation, indexes }] of refusals) {
    const where = indexes.flatMap(sites);
    const tools = [...new Set(where.map(({ tool }) => tool))].sort();
    const shown = where
      .slice(0, SHOWN_SITES)
      .map(({ text }) => text)
      .join("; ");
    const more =
      where.length > SHOWN_SITES
        ? ` and ${String(where.length - SHOWN_SITES)} more`
        : "";
    const detail = explanation
      .filter((line) => line.trim() !== "")
      .map((line) => `\n      ${line.trim()}`)
      .join("");
    problems.push(
      `${result.engine} refused ${describe(indexes)}: ${reason}${detail}\n    advertised by ${String(tools.length)} tools: ${tools.join(", ")}\n    at ${shown}${more}`,
    );
  }
}
if (problems.length > 0) {
  console.error(
    `\nAdvertised schema check failed (${String(problems.length)}):\n${problems.map((problem) => `  ${problem}`).join("\n")}`,
  );
  process.exitCode = 1;
}
