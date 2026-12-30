import { mkdirSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { join, parse, relative, resolve, sep } from "node:path";
import { zstdDecompressSync } from "node:zlib";

import { createVitest, parseCLI } from "vitest/node";

import {
  BUILT_TEST_PROJECTS,
  LINUX_X64_BUILT_TEST_FILES,
} from "./lib/test-projects.mjs";

const args = process.argv.slice(2);
const ciWindowsCurated = args[0] === "ci-windows-curated";
const ciSelected = args[0] === "ci-selected" || ciWindowsCurated;
const ciFastBuilt = args[0] === "ci-fast-built";
const ciWindowsGated = args[0] === "ci-windows-gated";
const ciInventory = ciFastBuilt || ciWindowsGated;
const useFastTestData = process.env.REA_CI_FAST_TEST_DATA === "1";
delete process.env.REA_CI_FAST_TEST_DATA;
const builtProjectNames = new Set(BUILT_TEST_PROJECTS.map(({ name }) => name));
if (ciSelected || ciInventory) args[0] = "run";
const { filter, options } = parseCLI(["vitest", ...args]);
if (
  (ciSelected || ciInventory) &&
  (options.testNamePattern !== undefined || options.tagsFilter !== undefined)
)
  throw new Error("Selected test groups cannot filter cases by name or tag");
if (ciFastBuilt && filter.length > 0)
  throw new Error("Fast built test groups use the configured test inventory");
if (ciWindowsGated && filter.length > 0)
  throw new Error("Windows-gated test groups use the tracked test inventory");
let requested = ciWindowsGated
  ? (await import("./ci/darwin-gated-tests.mjs")).windowsX64GatedTests(
      process.cwd(),
    )
  : filter;
if (ciWindowsCurated && process.env.CI_CURATED_WINDOWS_SELECTION) {
  const { parseTestSelection } = await import("./ci/test-plan.mjs");
  const plan = parseTestSelection(process.env.CI_CURATED_WINDOWS_SELECTION);
  if (plan.mode === "selected" && plan.shards === 1)
    requested = [...new Set([...filter, ...plan.files])];
}
const vitest = await createVitest({ ...options, watch: false });
const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
let shutdownSignal;
let closePromise;
const close = () => (closePromise ??= vitest.close());
for (const signal of Object.keys(signalExitCodes))
  process.on(signal, () => {
    if (shutdownSignal !== undefined) return;
    shutdownSignal = signal;
    void close().catch((cause) => {
      console.error(cause instanceof Error ? cause.message : String(cause));
      process.exitCode = 1;
    });
  });
try {
  if (shutdownSignal === undefined) await vitest.standalone();
  if (shutdownSignal === undefined) {
    const discovered = new Map();
    for (const specification of await testInventory()) {
      const path = resolve(specification.moduleId);
      if (
        ciFastBuilt &&
        (!builtProjectNames.has(specification.project.name) ||
          LINUX_X64_BUILT_TEST_FILES.includes(relative(process.cwd(), path)))
      )
        continue;
      const specifications = discovered.get(path) ?? [];
      specifications.push(specification);
      discovered.set(path, specifications);
    }
    const selected = new Set();
    const missing = [];
    let discoveredByIdentity;
    for (const path of ciFastBuilt ? discovered.keys() : requested) {
      const absolute = resolve(path);
      let matches = discovered.get(absolute) ?? [];
      if (matches.length === 0) {
        try {
          await lstat(absolute);
        } catch (cause) {
          if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR") {
            missing.push(path);
            continue;
          }
          throw cause;
        }
        const [canonical, selectedIdentity] = await Promise.all([
          realpath(absolute),
          stat(absolute, { bigint: true }),
        ]);
        if (discoveredByIdentity === undefined) {
          discoveredByIdentity = new Map();
          for (const [candidate, specifications] of discovered) {
            try {
              const entry = await stat(candidate, { bigint: true });
              const identity = `${entry.dev}:${entry.ino}`;
              const entries = discoveredByIdentity.get(identity) ?? [];
              entries.push([candidate, specifications]);
              discoveredByIdentity.set(identity, entries);
            } catch (cause) {
              if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR")
                continue;
              throw cause;
            }
          }
        }
        const identity = `${selectedIdentity.dev}:${selectedIdentity.ino}`;
        for (const [candidate, specifications] of discoveredByIdentity.get(
          identity,
        ) ?? []) {
          try {
            await lstat(candidate);
          } catch (cause) {
            if (cause?.code === "ENOENT" || cause?.code === "ENOTDIR") continue;
            throw cause;
          }
          if (
            !(await hasMismatchedSymlinkComponent(absolute, candidate)) &&
            (await realpath(candidate)) === canonical
          )
            matches = [...matches, ...specifications];
        }
      }
      if (matches.length === 0) missing.push(path);
      for (const specification of matches) selected.add(specification);
    }
    if (missing.length > 0 || selected.size === 0)
      throw new Error(
        `Selected test files were not discovered: ${missing.join(", ")}`,
      );
    let specifications = [...selected];
    const { shard, sequence, passWithNoTests } = vitest.config;
    if (shard && shutdownSignal === undefined) {
      if (!passWithNoTests && shard.count > specifications.length)
        throw new Error(
          `Cannot run ${shard.count} shards for ${specifications.length} selected test specifications`,
        );
      specifications = await new sequence.sequencer(vitest).shard(
        specifications,
      );
    }
    if (
      (ciFastBuilt || (ciSelected && !vitest.config.coverage.enabled)) &&
      shutdownSignal === undefined &&
      specifications.some(
        ({ project, moduleId }) =>
          project.name === "acceptance" &&
          (ciFastBuilt || moduleId.endsWith("Cli.test.ts")),
      )
    )
      await provideBuiltTestData(specifications);
    if (shutdownSignal === undefined)
      await vitest.runTestSpecifications(specifications);
  }
} finally {
  await close();
}
if (shutdownSignal !== undefined)
  process.exitCode = signalExitCodes[shutdownSignal];

async function provideBuiltTestData(specifications) {
  const projects = new Set(
    specifications
      .map(({ project }) => project)
      .filter(({ name }) => builtProjectNames.has(name)),
  );
  if (!ciFastBuilt || vitest.config.coverage.enabled || !useFastTestData) {
    const { completeDetailCommands } =
      await import("./lib/complete-evidence.mjs");
    const commands = await completeDetailCommands();
    for (const project of projects)
      project.provide("cliDetailCommands", commands);
    return;
  }
  const { cliDetailCommands, schemas } = JSON.parse(
    zstdDecompressSync(
      await readFile(".cache/ci-fast-test-data.json.zst"),
    ).toString(),
  );
  if (shutdownSignal !== undefined) return;
  const directory = join(
    vitest.getProjectByName("acceptance").tmpDir,
    "canonical-schemas",
  );
  mkdirSync(directory, { recursive: true });
  const files = [];
  for (const { name, ...projection } of schemas) {
    const file = join(directory, files.length + ".json");
    writeFileSync(file, JSON.stringify(projection));
    files.push([name, file]);
  }
  for (const project of projects) {
    project.provide("cliDetailCommands", cliDetailCommands);
    project.provide("canonicalSchemaFiles", files);
  }
}

async function testInventory() {
  if (ciFastBuilt) return vitest.globTestSpecifications();

  const specifications = [];
  for (const path of requested) {
    const absolute = resolve(path);
    const matches = vitest.getModuleSpecifications(
      absolute.split(sep).join("/"),
    );
    if (matches.length !== 1 || resolve(matches[0].moduleId) !== absolute)
      return vitest.globTestSpecifications();
    specifications.push(matches[0]);
  }
  return specifications;
}

async function hasMismatchedSymlinkComponent(selected, candidate) {
  const selectedAbsolute = resolve(selected);
  const candidateAbsolute = resolve(candidate);
  const root = parse(selectedAbsolute).root;
  if (root !== parse(candidateAbsolute).root) return true;
  const selectedParts = relative(root, selectedAbsolute).split(sep);
  const candidateParts = relative(root, candidateAbsolute).split(sep);
  if (selectedParts.length !== candidateParts.length) return true;
  let selectedPath = root;
  let candidatePath = root;
  for (let index = 0; index < selectedParts.length; index += 1) {
    const selectedPart = selectedParts[index];
    const candidatePart = candidateParts[index];
    if (selectedPart === undefined || candidatePart === undefined) return true;
    selectedPath = selectedPath
      ? resolve(selectedPath, selectedPart)
      : selectedPart;
    candidatePath = candidatePath
      ? resolve(candidatePath, candidatePart)
      : candidatePart;
    if (selectedPart !== candidatePart) {
      const [selectedEntry, candidateEntry] = await Promise.all([
        lstat(selectedPath),
        lstat(candidatePath),
      ]);
      if (selectedEntry.isSymbolicLink() || candidateEntry.isSymbolicLink())
        return true;
    }
  }
  return false;
}
