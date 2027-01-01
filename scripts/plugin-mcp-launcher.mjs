#!/usr/bin/env node

import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const [version, ...extra] = process.argv.slice(2);
try {
  if (
    extra.length !== 0 ||
    !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/u.test(version ?? "")
  )
    throw new Error("requires one exact rea-agents@VERSION pin");

  const bundledPackage = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    bundledPackage.name !== "rea-agents" ||
    bundledPackage.version !== version
  )
    throw new Error(
      "version pin does not match its installed rea-agents package; reinstall the plugin",
    );

  for (const path of ["./rea.mjs", "../dist/mcp/main.js"]) {
    const file = await stat(new URL(path, import.meta.url)).catch((cause) => {
      if (cause?.code !== "ENOENT" && cause?.code !== "ENOTDIR") throw cause;
      return undefined;
    });
    if (!file?.isFile())
      throw new Error(
        "runtime is missing; reinstall the plugin, or run npm ci && npm run build:cached in a source checkout",
      );
  }
} catch (cause) {
  process.stderr.write(`REA plugin ${cause.message}.\n`);
  process.exitCode = 1;
}

if (process.exitCode !== 1) {
  process.argv = [
    process.execPath,
    fileURLToPath(new URL("./rea.mjs", import.meta.url)),
    "mcp",
  ];
  await import("./rea.mjs");
}
