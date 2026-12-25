#!/usr/bin/env node
import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { withVerifierCleanup } from "./lib/verifier-cleanup.mjs";
import { createPackageVerifierCommands } from "./lib/verify-package-commands.mjs";
import { WASM_TOOLS_WORKFLOW_TIMEOUT_MS } from "./lib/wasm-tools-verifier-timeouts.mjs";
import { verifyPackagePack } from "./verify-package-pack.mjs";
import { VerifierFixture } from "./lib/verifier-fixture.mjs";

const root = await VerifierFixture.open({
  prefix: "rea-wasm-package-verifier-",
});
let commands;
const verifiedOutput = await withVerifierCleanup(async () => {
  commands = await createPackageVerifierCommands({
    workspace: { path: root.path, close: () => root.release() },
  });
  const { installSpec } = await verifyPackagePack({
    root: process.cwd(),
    workspace: root.path,
    commands,
  });
  const prefix = join(root.path, "prefix");
  const home = join(root.path, "home");
  await mkdir(home);
  const environment = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
  await commands.execNpm(
    [
      "install",
      "--global",
      "--ignore-scripts",
      "--omit=dev",
      "--install-strategy=nested",
      "--prefix",
      prefix,
      installSpec,
    ],
    { env: environment, timeout: 120_000, maxBuffer: 4 * 1024 * 1024 },
  );
  const entrypoint = join(
    prefix,
    ...(process.platform === "win32"
      ? ["node_modules"]
      : ["lib", "node_modules"]),
    "rea-agents",
    "scripts",
    "rea.mjs",
  );
  const verified = await commands.exec(
    process.execPath,
    [
      fileURLToPath(new URL("./verify-wasm-artifact.mjs", import.meta.url)),
      entrypoint,
      "--require-tools",
    ],
    {
      cwd: process.cwd(),
      env: environment,
      timeout: WASM_TOOLS_WORKFLOW_TIMEOUT_MS,
      diagnosticBytes: 4 * 1024 * 1024,
    },
  );
  return verified.stdout;
}, [() => (commands === undefined ? root.release() : commands.close())]);
process.stdout.write(verifiedOutput);
