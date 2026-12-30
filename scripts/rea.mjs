#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { unsupportedRuntimeMessage } from "./lib/runtime-admission.mjs";

const UNFINISHED_EXIT_STATUS = 13;
const packageJson = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
);
const unsupportedRuntime = unsupportedRuntimeMessage(
  packageJson.engines && packageJson.engines.node,
  process.versions.node,
  process.versions.bun,
);
if (unsupportedRuntime === undefined) {
  let settled = false;
  process.once("beforeExit", () => {
    if (settled || process.exitCode !== undefined) return;
    process.stderr.write("REA stopped before the command finished.\n");
    process.exitCode = UNFINISHED_EXIT_STATUS;
  });
  import("./lib/cli-dispatch.mjs")
    .then(({ dispatchCli }) =>
      dispatchCli(fileURLToPath(import.meta.url), packageJson),
    )
    .then(
      () => {
        settled = true;
      },
      (cause) => {
        settled = true;
        setImmediate(() => {
          throw cause;
        });
      },
    );
} else {
  process.stderr.write(`${unsupportedRuntime}\n`);
  process.exit(1);
}
