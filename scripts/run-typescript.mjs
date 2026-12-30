#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const selectTypeScriptCompiler = (
  platform,
  arch,
  optionalDependencies,
) => {
  if (platform === "win32") return "typescript";
  const prefix = `@tsrs/${platform}-${arch}`;
  return Object.keys(optionalDependencies).some(
    (name) => name === prefix || name.startsWith(`${prefix}-`),
  )
    ? "tsrs"
    : "typescript";
};

export const resolveTypeScriptCompiler = () => {
  const require = createRequire(import.meta.url);
  const rustPackagePath = require.resolve("tsrs/package.json");
  const rustPackage = JSON.parse(readFileSync(rustPackagePath, "utf8"));
  const compiler = selectTypeScriptCompiler(
    process.platform,
    process.arch,
    rustPackage.optionalDependencies,
  );
  const packagePath =
    compiler === "tsrs"
      ? rustPackagePath
      : require.resolve("typescript/package.json");
  const metadata =
    compiler === "tsrs"
      ? rustPackage
      : JSON.parse(readFileSync(packagePath, "utf8"));
  const command = compiler === "tsrs" ? "tsrs" : "tsc";
  return {
    name: compiler,
    identity: `${compiler}@${metadata.version}`,
    launcher: resolve(dirname(packagePath), metadata.bin[command]),
  };
};

const main = async () => {
  const compiler = resolveTypeScriptCompiler();
  if (
    process.env.TURBO_HASH !== undefined &&
    process.env.REA_TYPESCRIPT_COMPILER !== compiler.identity
  )
    throw new Error(
      "Compiler identity is missing or stale. Run Turbo through scripts/run-turbo.mjs.",
    );
  const application = process.argv[2] === "--application-typecheck";
  if (application || process.argv[2] === "--scripts-typecheck") {
    process.argv.splice(2, 1);
    if (process.platform === "win32") {
      const limit = process.env.REA_WINDOWS_APPLICATION_TYPECHECK_GOMAXPROCS;
      if (application && limit) process.env.GOMAXPROCS = limit;
    }
    const cache =
      compiler.name === "tsrs"
        ? process.env.REA_TSRS_TYPECHECK_CACHE
        : process.platform === "win32"
          ? process.env.REA_WINDOWS_TYPECHECK_CACHE
          : undefined;
    if (cache)
      process.argv.push(
        "--incremental",
        "--tsBuildInfoFile",
        join(
          cache,
          application ? "application.tsbuildinfo" : "scripts.tsbuildinfo",
        ),
      );
  }
  const args = process.argv.slice(2);
  const buildMode = /^(?:--build|-b)$/iu.test(args[0] ?? "");
  const defaults = [
    ["--checkers", String(Math.min(2, availableParallelism()))],
    ...(compiler.name === "tsrs" && !buildMode ? [["--maxMemory", "3G"]] : []),
  ].flatMap(([option, value]) =>
    args.includes(option) ? [] : [option, value],
  );
  process.argv.splice(buildMode ? 3 : 2, 0, ...defaults);
  await import(pathToFileURL(compiler.launcher).href);
};

if (import.meta.main) await main();
