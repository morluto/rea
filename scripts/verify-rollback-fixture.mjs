import { importVerifierSource } from "./lib/verifier-source-loader.mjs";

const { runRollbackFixtureControl } =
  /** @type {typeof import("./lib/rollback-fixture-control.mjs")} */ (
    await importVerifierSource(
      "./lib/rollback-fixture-control.mts",
      import.meta.url,
    )
  );
const manifest = await runRollbackFixtureControl();
process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
if (!manifest.passed) process.exitCode = 1;
