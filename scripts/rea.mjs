#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { unsupportedRuntimeMessage } from "./lib/runtime-admission.mjs";

const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const unsupportedRuntime = unsupportedRuntimeMessage(
  packageJson.engines && packageJson.engines.node,
  process.versions.node,
);
if (unsupportedRuntime === undefined)
  void import("./lib/cli-dispatch.mjs").then(({ dispatchCli }) =>
    dispatchCli(fileURLToPath(import.meta.url), packageJson),
  );
else {
  process.stderr.write(`${unsupportedRuntime}\n`);
  process.exit(1);
}
